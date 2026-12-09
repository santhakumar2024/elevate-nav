import express from 'express';
import cors from 'cors';
import { query, waitForDb } from './db.js';
import { seedDatabaseIfEmpty } from './ingest.js';
import {
  computeRoute,
  ValidationError,
  RouteNotFoundError,
  UnprocessableRouteError,
} from './router.js';
import { postprocessRoute } from './postprocess.js';
import { SCENARIOS } from './scenarios.js';
import {
  DEFAULT_POI_ORIGIN,
  ELEVATION_POIS,
  computePoiAccessibilityComparison,
} from './pois.js';
import {
  ensureCorridorLoaded,
  fetchOsrmFallbackRoutes,
  isInsideSeededNycBbox,
  OverpassUnavailableError,
  reverseGeocode,
  searchGlobalPlaces,
} from './dynamicOsm.js';

const PORT = Number.parseInt(process.env.PORT ?? '4000', 10) || 4000;
const VALID_MODES = new Set(['standard-2d', 'elevation-aware']);

function round1(value) {
  return Math.round(value * 10) / 10;
}

function validateCoordinatePoint(point, label) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) {
    throw new ValidationError(`${label} must be an object with numeric lat and lng`);
  }
  const { lat, lng, layer } = point;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new ValidationError(`${label}.lat must be a finite number between -90 and 90`);
  }
  if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw new ValidationError(`${label}.lng must be a finite number between -180 and 180`);
  }
  if (layer !== undefined && layer !== null) {
    if (typeof layer !== 'number' || !Number.isInteger(layer)) {
      throw new ValidationError(`${label}.layer must be an integer when provided`);
    }
    return { lat, lng, layer };
  }
  return { lat, lng };
}

function validateRouteBody(body, requireMode) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object');
  }
  const origin = validateCoordinatePoint(body.origin, 'origin');
  const destination = validateCoordinatePoint(body.destination, 'destination');

  const strictLayer = Boolean(body.strictLayer);
  const destinationName =
    typeof body.destinationName === 'string' && body.destinationName.trim()
      ? body.destinationName.trim()
      : null;

  if (requireMode) {
    if (typeof body.mode !== 'string' || !VALID_MODES.has(body.mode)) {
      throw new ValidationError(
        "mode must be one of 'standard-2d' or 'elevation-aware'"
      );
    }
    return { origin, destination, mode: body.mode, strictLayer, destinationName };
  }

  return { origin, destination, strictLayer, destinationName };
}

function formatRouteResponse(routeResult, processed) {
  return {
    mode: processed.mode ?? routeResult.mode,
    snappedOrigin: routeResult.snappedOrigin || null,
    snappedDestination: routeResult.snappedDestination || null,
    summary: processed.summary,
    geometry: processed.geometry,
    elevationProfile: processed.elevationProfile,
    segments: processed.segments,
    cues: processed.cues,
    warnings: processed.warnings ?? routeResult.warnings ?? [],
  };
}

function buildCompareDiff(standard2d, elevationAware) {
  const s2d = standard2d.summary;
  const e3d = elevationAware.summary;

  const distanceDelta_m = round1((e3d.totalDistance_m ?? 0) - (s2d.totalDistance_m ?? 0));
  const walkingTimeDelta_s = Math.round((e3d.walkingTime_s ?? 0) - (s2d.walkingTime_s ?? 0));
  const ascentDelta_m = round1((e3d.totalAscent_m ?? 0) - (s2d.totalAscent_m ?? 0));
  const descentDelta_m = round1((e3d.totalDescent_m ?? 0) - (s2d.totalDescent_m ?? 0));
  const false2dJumpsAvoided = Math.max(
    0,
    (s2d.false2dJumpsDetected ?? 0) - (e3d.false2dJumpsDetected ?? 0)
  );
  const elevationAwareUsesElevated = Boolean(e3d.usesElevatedStructure);
  const standard2dUsesElevated = Boolean(s2d.usesElevatedStructure);

  const notes = [];
  if (false2dJumpsAvoided > 0) {
    notes.push(
      `Elevation-aware routing avoided ${false2dJumpsAvoided} impossible 2D grade-separated jump(s).`
    );
  }
  if (elevationAwareUsesElevated && !standard2dUsesElevated) {
    notes.push('Elevation-aware route utilizes elevated infrastructure while standard-2D stays flattened.');
  } else if (elevationAwareUsesElevated && standard2dUsesElevated) {
    notes.push('Both modes traverse elevated infrastructure, with 3D elevation modeling applied in elevation-aware mode.');
  } else if (!elevationAwareUsesElevated && standard2dUsesElevated) {
    notes.push('Elevation-aware route stays at street level while standard-2D falsely crosses onto elevated geometry.');
  } else {
    notes.push('Both routes remain at street level.');
  }

  if (distanceDelta_m !== 0) {
    const dir = distanceDelta_m > 0 ? `+${distanceDelta_m}m` : `${distanceDelta_m}m`;
    notes.push(`Distance delta: ${dir}.`);
  }
  if (ascentDelta_m !== 0 || descentDelta_m !== 0) {
    notes.push(
      `Captured vertical profile delta: +${ascentDelta_m}m ascent / +${descentDelta_m}m descent.`
    );
  }

  return {
    distanceDelta_m,
    walkingTimeDelta_s,
    ascentDelta_m,
    descentDelta_m,
    false2dJumpsAvoided,
    elevationAwareUsesElevated,
    standard2dUsesElevated,
    summaryNote: notes.join(' '),
  };
}

function isPgConnectionError(err) {
  if (!err || typeof err !== 'object') return false;
  const code = typeof err.code === 'string' ? err.code : '';
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'EHOSTUNREACH' ||
    code === 'EPIPE' ||
    code.startsWith('08') ||
    code === '57P01' ||
    code === '57P02' ||
    code === '57P03' ||
    code === '53300'
  ) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message : '';
  return (
    msg.includes('Connection terminated') ||
    msg.includes('Client has encountered a connection error') ||
    msg.includes('timeout exceeded when trying to connect')
  );
}

const app = express();

app.use(cors());
app.use(express.json());

app.use((err, _req, res, next) => {
  if (err instanceof SyntaxError && (err.status === 400 || err.type === 'entity.parse.failed')) {
    return res.status(422).json({ error: 'Malformed JSON request body' });
  }
  return next(err);
});

app.get('/api/health', async (_req, res) => {
  try {
    const result = await query(`
      SELECT
        (SELECT COUNT(*)::int FROM nodes) AS nodes,
        (SELECT COUNT(*)::int FROM edges_3d) AS edges_3d,
        (SELECT COUNT(*)::int FROM edges_2d) AS edges_2d,
        (SELECT COUNT(*)::int FROM edges_2d WHERE is_false_2d_link = TRUE) AS false_2d_links
    `);
    const row = result.rows[0] ?? {
      nodes: 0,
      edges_3d: 0,
      edges_2d: 0,
      false_2d_links: 0,
    };
    return res.status(200).json({
      status: 'ok',
      db: 'connected',
      nodes: row.nodes,
      edges_3d: row.edges_3d,
      edges_2d: row.edges_2d,
      false_2d_links: row.false_2d_links,
    });
  } catch (err) {
    console.error('[health] DB check failed:', err.message);
    return res.status(503).json({ status: 'error', db: 'disconnected' });
  }
});

app.get('/api/scenarios', (_req, res) => {
  return res.status(200).json({ scenarios: SCENARIOS });
});

app.get('/api/pois', (_req, res) => {
  return res.status(200).json({
    defaultOrigin: DEFAULT_POI_ORIGIN,
    pois: ELEVATION_POIS,
  });
});

app.post('/api/pois/compare', async (req, res, next) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const origin = body.origin
      ? validateCoordinatePoint(body.origin, 'origin')
      : DEFAULT_POI_ORIGIN;
    const comparison = await computePoiAccessibilityComparison({ origin });
    return res.status(200).json(comparison);
  } catch (err) {
    return next(err);
  }
});

app.get('/api/locations', async (req, res, next) => {
  try {
    const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const biasLat = req.query.lat !== undefined ? Number(req.query.lat) : null;
    const biasLng = req.query.lng !== undefined ? Number(req.query.lng) : null;
    const hasBias =
      Number.isFinite(biasLat) &&
      biasLat >= -90 &&
      biasLat <= 90 &&
      Number.isFinite(biasLng) &&
      biasLng >= -180 &&
      biasLng <= 180;

    const tokens = rawQ
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 4);

    if (tokens.length === 0) {
      const sql = hasBias
        ? `
          SELECT
            name,
            category,
            layer,
            landmark,
            ROUND(ST_Y(ST_ClosestPoint(ST_Collect(geom), ST_Centroid(ST_Collect(geom))))::numeric, 6)::double precision AS lat,
            ROUND(ST_X(ST_ClosestPoint(ST_Collect(geom), ST_Centroid(ST_Collect(geom))))::numeric, 6)::double precision AS lng,
            COUNT(*)::int AS edge_count
          FROM edges_3d
          WHERE name IS NOT NULL
            AND category IN ('elevated-path', 'bridge', 'stairs', 'ramp', 'elevator', 'street')
            AND ST_DWithin(
              geom::geography,
              ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
              25000
            )
          GROUP BY name, category, layer, landmark
          ORDER BY
            ST_Distance(
              ST_Centroid(ST_Collect(geom))::geography,
              ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography
            ) ASC,
            edge_count DESC
          LIMIT 12;
        `
        : `
          SELECT
            name,
            category,
            layer,
            landmark,
            ROUND(ST_Y(ST_ClosestPoint(ST_Collect(geom), ST_Centroid(ST_Collect(geom))))::numeric, 6)::double precision AS lat,
            ROUND(ST_X(ST_ClosestPoint(ST_Collect(geom), ST_Centroid(ST_Collect(geom))))::numeric, 6)::double precision AS lng,
            COUNT(*)::int AS edge_count
          FROM edges_3d
          WHERE name IS NOT NULL
            AND category IN ('elevated-path', 'bridge', 'stairs', 'ramp', 'elevator', 'street')
          GROUP BY name, category, layer, landmark
          ORDER BY
            CASE category
              WHEN 'elevated-path' THEN 0
              WHEN 'bridge' THEN 1
              WHEN 'stairs' THEN 2
              ELSE 3
            END,
            edge_count DESC,
            name ASC
          LIMIT 12;
        `;
      const result = hasBias ? await query(sql, [biasLat, biasLng]) : await query(sql);
      return res.status(200).json({ locations: result.rows });
    }

    const params = [];
    const conditions = tokens.map((tok) => {
      params.push(`%${tok}%`);
      const idx = params.length;
      return `(name ILIKE $${idx} OR COALESCE(landmark, '') ILIKE $${idx})`;
    });
    if (hasBias) {
      params.push(biasLat);
      const latIdx = params.length;
      params.push(biasLng);
      const lngIdx = params.length;
      conditions.push(
        `ST_DWithin(geom::geography, ST_SetSRID(ST_MakePoint($${lngIdx}::double precision, $${latIdx}::double precision), 4326)::geography, 25000)`
      );
    }
    params.push(rawQ);
    const exactIdx = params.length;
    params.push(`${rawQ}%`);
    const prefixIdx = params.length;

    const sql = `
      SELECT
        name,
        category,
        layer,
        landmark,
        ROUND(ST_Y(ST_ClosestPoint(ST_Collect(geom), ST_Centroid(ST_Collect(geom))))::numeric, 6)::double precision AS lat,
        ROUND(ST_X(ST_ClosestPoint(ST_Collect(geom), ST_Centroid(ST_Collect(geom))))::numeric, 6)::double precision AS lng,
        COUNT(*)::int AS edge_count
      FROM edges_3d
      WHERE name IS NOT NULL
        AND ${conditions.join(' AND ')}
      GROUP BY name, category, layer, landmark
      ORDER BY
        CASE
          WHEN LOWER(name) = LOWER($${exactIdx}) THEN 0
          WHEN name ILIKE $${prefixIdx} THEN 1
          ELSE 2
        END,
        edge_count DESC,
        name ASC
      LIMIT 12;
    `;
    const result = await query(sql, params);
    let locations = result.rows;

    if (rawQ.length >= 2 && locations.length < 6) {
      const globalHits = await searchGlobalPlaces(
        rawQ,
        hasBias ? biasLat : null,
        hasBias ? biasLng : null
      );
      const seen = new Set(locations.map((l) => `${l.name}|${l.lat.toFixed(4)}|${l.lng.toFixed(4)}`));
      for (const hit of globalHits) {
        const key = `${hit.name}|${hit.lat.toFixed(4)}|${hit.lng.toFixed(4)}`;
        if (!seen.has(key)) {
          seen.add(key);
          locations.push(hit);
        }
        if (locations.length >= 12) break;
      }
    }

    return res.status(200).json({ locations });
  } catch (err) {
    return next(err);
  }
});

app.get('/api/reverse', async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      throw new ValidationError('lat and lng query parameters must be valid coordinates');
    }

    let label = await reverseGeocode(lat, lng);
    if (!label) {
      const dbRes = await query(
        `
        WITH pt AS (
          SELECT ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326) AS geom
        )
        SELECT name, layer
        FROM edges_3d, pt
        WHERE name IS NOT NULL
          AND ST_DWithin(geom::geography, pt.geom::geography, 150)
        ORDER BY geom::geography <-> pt.geom::geography
        LIMIT 1;
        `,
        [lat, lng]
      );
      if (dbRes.rows[0]?.name) {
        label = `${dbRes.rows[0].name} (L${dbRes.rows[0].layer})`;
      }
    }

    return res.status(200).json({ label: label || null });
  } catch (err) {
    return next(err);
  }
});

app.get('/api/coverage', async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      throw new ValidationError('lat and lng query parameters must be valid coordinates');
    }

    const result = await query(
      `
      WITH pt AS (
        SELECT ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326) AS geom
      )
      SELECT
        n.id,
        n.layer,
        n.landmark,
        ST_Y(n.geom) AS lat,
        ST_X(n.geom) AS lng,
        ROUND(ST_Distance(n.geom::geography, pt.geom::geography)::numeric, 1)::double precision AS distance_m
      FROM nodes n, pt
      WHERE n.landmark IN ('highline', 'brooklyn_bridge')
        AND EXISTS (SELECT 1 FROM edges_3d e WHERE e.source = n.id OR e.target = n.id)
      ORDER BY n.geom::geography <-> pt.geom::geography
      LIMIT 1;
      `,
      [lat, lng]
    );

    const nearest = result.rows[0] ?? null;
    const distance_m = nearest ? Number(nearest.distance_m) : null;
    const inNyc = distance_m !== null && distance_m <= 1000;
    return res.status(200).json({
      inCoverage: inNyc,
      inNycCorridor: inNyc,
      nearestDistance_m: distance_m,
      nearestNode: nearest
        ? {
            lat: Number(nearest.lat),
            lng: Number(nearest.lng),
            layer: Number(nearest.layer),
            landmark: nearest.landmark || null,
          }
        : null,
    });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/route', async (req, res, next) => {
  try {
    const { origin, destination, mode, strictLayer, destinationName } = validateRouteBody(
      req.body,
      true
    );
    let routeResult = null;
    try {
      await ensureCorridorLoaded(origin, destination);
      routeResult = await computeRoute({ origin, destination, mode, strictLayer });
      const outsideNyc = !(isInsideSeededNycBbox(origin) && isInsideSeededNycBbox(destination));
      const largeSnapGap =
        (routeResult?.snappedOrigin?.distance_m ?? 0) > 150 ||
        (routeResult?.snappedDestination?.distance_m ?? 0) > 150;
      if (outsideNyc && largeSnapGap) {
        const fallback = await fetchOsrmFallbackRoutes(origin, destination);
        if (fallback) {
          routeResult = mode === 'standard-2d' ? fallback.raw2d : fallback.raw3d;
        }
      }
    } catch (err) {
      if (
        !strictLayer &&
        !(isInsideSeededNycBbox(origin) && isInsideSeededNycBbox(destination)) &&
        (err instanceof OverpassUnavailableError || err instanceof RouteNotFoundError)
      ) {
        const fallback = await fetchOsrmFallbackRoutes(origin, destination);
        if (fallback) {
          routeResult = mode === 'standard-2d' ? fallback.raw2d : fallback.raw3d;
        }
      }
      if (!routeResult) throw err;
    }
    const processed = postprocessRoute(routeResult, { destinationName });
    return res.status(200).json(formatRouteResponse(routeResult, processed));
  } catch (err) {
    return next(err);
  }
});

app.post('/api/compare', async (req, res, next) => {
  try {
    const { origin, destination, strictLayer, destinationName } = validateRouteBody(
      req.body,
      false
    );
    let raw2d = null;
    let raw3d = null;
    try {
      await ensureCorridorLoaded(origin, destination);
      [raw2d, raw3d] = await Promise.all([
        computeRoute({ origin, destination, mode: 'standard-2d', strictLayer }),
        computeRoute({ origin, destination, mode: 'elevation-aware', strictLayer }),
      ]);
      const outsideNyc = !(isInsideSeededNycBbox(origin) && isInsideSeededNycBbox(destination));
      const largeSnapGap =
        (raw3d?.snappedOrigin?.distance_m ?? 0) > 150 ||
        (raw3d?.snappedDestination?.distance_m ?? 0) > 150;
      if (outsideNyc && largeSnapGap) {
        const fallback = await fetchOsrmFallbackRoutes(origin, destination);
        if (fallback) {
          raw2d = fallback.raw2d;
          raw3d = fallback.raw3d;
        }
      }
    } catch (err) {
      if (
        !strictLayer &&
        !(isInsideSeededNycBbox(origin) && isInsideSeededNycBbox(destination)) &&
        (err instanceof OverpassUnavailableError || err instanceof RouteNotFoundError)
      ) {
        const fallback = await fetchOsrmFallbackRoutes(origin, destination);
        if (fallback) {
          raw2d = fallback.raw2d;
          raw3d = fallback.raw3d;
        }
      }
      if (!raw2d || !raw3d) throw err;
    }
    const standard2d = formatRouteResponse(raw2d, postprocessRoute(raw2d, { destinationName }));
    const elevationAware = formatRouteResponse(raw3d, postprocessRoute(raw3d, { destinationName }));
    const diff = buildCompareDiff(standard2d, elevationAware);
    return res.status(200).json({ standard2d, elevationAware, diff });
  } catch (err) {
    return next(err);
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof ValidationError || err?.name === 'ValidationError') {
    return res.status(400).json({ error: err.message });
  }
  if (err instanceof RouteNotFoundError || err?.name === 'RouteNotFoundError') {
    return res.status(404).json({ error: err.message });
  }
  if (err instanceof UnprocessableRouteError || err?.name === 'UnprocessableRouteError') {
    return res.status(422).json({ error: err.message });
  }
  if (isPgConnectionError(err)) {
    console.error('[api] Database connection error:', err);
    return res.status(503).json({ error: 'Database service unavailable' });
  }
  console.error('[api] Unexpected error:', err);
  return res.status(500).json({ error: 'Internal server error' });
});

async function startServer() {
  try {
    await waitForDb();
    await seedDatabaseIfEmpty();
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`[api] jaunt-elevation-router listening on http://0.0.0.0:${PORT}`);
    });
  } catch (err) {
    console.error('[api] Failed to start server:', err);
    process.exit(1);
  }
}

startServer();
