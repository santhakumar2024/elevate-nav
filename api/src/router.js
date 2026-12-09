import { query } from './db.js';

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

export class RouteNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RouteNotFoundError';
    this.statusCode = 404;
  }
}

export class UnprocessableRouteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnprocessableRouteError';
    this.statusCode = 422;
  }
}

const VALID_MODES = new Set(['standard-2d', 'elevation-aware']);
const MAX_SEARCH_RADIUS_M = 1000.0;
const LAYER_SEARCH_RADIUS_M = 150.0;
const ELEVATED_DIRECT_RADIUS_M = 15.0;
const STREET_AWAY_RADIUS_M = 35.0;
const CANDIDATE_LIMIT = 5;

function validatePoint(point, label) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) {
    throw new ValidationError(`${label} must be an object with lat and lng.`);
  }
  const { lat, lng, layer } = point;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new ValidationError(`${label}.lat must be a finite number between -90 and 90.`);
  }
  if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw new ValidationError(`${label}.lng must be a finite number between -180 and 180.`);
  }
  if (layer !== undefined && layer !== null) {
    if (typeof layer !== 'number' || !Number.isInteger(layer)) {
      throw new ValidationError(`${label}.layer must be an integer when provided.`);
    }
  }
  return {
    lat,
    lng,
    layer: layer !== undefined && layer !== null ? layer : null,
  };
}

function validateInput({ origin, destination, mode, strictLayer = false }) {
  if (!VALID_MODES.has(mode)) {
    throw new ValidationError(
      `Invalid mode "${mode}". Must be "standard-2d" or "elevation-aware".`
    );
  }
  return {
    origin: validatePoint(origin, 'origin'),
    destination: validatePoint(destination, 'destination'),
    mode,
    strictLayer: Boolean(strictLayer),
  };
}

function mapCandidateRow(row) {
  return {
    nodeId: Number(row.id),
    osmId: row.osm_id != null ? Number(row.osm_id) : null,
    layer: Number(row.layer),
    elevation_m: Number(row.elevation_m),
    isVerticalConnector: Boolean(row.is_vertical_connector),
    landmark: row.landmark || null,
    lat: Number(row.lat),
    lng: Number(row.lng),
    distance_m: Math.round(Number(row.distance_m) * 10) / 10,
  };
}

async function queryCandidates2d(point) {
  const sql = `
    WITH pt AS (
      SELECT ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326) AS geom
    )
    SELECT n.id, n.osm_id, n.layer, n.elevation_m, n.is_vertical_connector, n.landmark,
           ST_Y(n.geom) AS lat, ST_X(n.geom) AS lng,
           ST_Distance(n.geom::geography, pt.geom::geography) AS distance_m
    FROM nodes n, pt
    WHERE ST_DWithin(n.geom::geography, pt.geom::geography, $3::double precision)
      AND EXISTS (
        SELECT 1 FROM edges_2d e WHERE e.source = n.id OR e.target = n.id
      )
    ORDER BY distance_m ASC
    LIMIT $4::int;
  `;
  const res = await query(sql, [point.lat, point.lng, MAX_SEARCH_RADIUS_M, CANDIDATE_LIMIT]);
  return res.rows.map(mapCandidateRow);
}

async function queryCandidates3dByLayer(point, layer, radiusMeters) {
  const sql = `
    WITH pt AS (
      SELECT ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326) AS geom
    )
    SELECT n.id, n.osm_id, n.layer, n.elevation_m, n.is_vertical_connector, n.landmark,
           ST_Y(n.geom) AS lat, ST_X(n.geom) AS lng,
           ST_Distance(n.geom::geography, pt.geom::geography) AS distance_m
    FROM nodes n, pt
    WHERE n.layer = $3::int
      AND ST_DWithin(n.geom::geography, pt.geom::geography, $4::double precision)
      AND EXISTS (
        SELECT 1 FROM edges_3d e WHERE e.source = n.id OR e.target = n.id
      )
    ORDER BY distance_m ASC
    LIMIT $5::int;
  `;
  const res = await query(sql, [point.lat, point.lng, layer, radiusMeters, CANDIDATE_LIMIT]);
  return res.rows.map(mapCandidateRow);
}

async function queryCandidates3dElevated(point, radiusMeters) {
  const sql = `
    WITH pt AS (
      SELECT ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326) AS geom
    )
    SELECT n.id, n.osm_id, n.layer, n.elevation_m, n.is_vertical_connector, n.landmark,
           ST_Y(n.geom) AS lat, ST_X(n.geom) AS lng,
           ST_Distance(n.geom::geography, pt.geom::geography) AS distance_m
    FROM nodes n, pt
    WHERE n.layer >= 1
      AND ST_DWithin(n.geom::geography, pt.geom::geography, $3::double precision)
      AND EXISTS (
        SELECT 1 FROM edges_3d e WHERE e.source = n.id OR e.target = n.id
      )
    ORDER BY distance_m ASC
    LIMIT $4::int;
  `;
  const res = await query(sql, [point.lat, point.lng, radiusMeters, CANDIDATE_LIMIT]);
  return res.rows.map(mapCandidateRow);
}

async function queryCandidates3dAnyPreferStreet(point, radiusMeters) {
  const sql = `
    WITH pt AS (
      SELECT ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326) AS geom
    )
    SELECT n.id, n.osm_id, n.layer, n.elevation_m, n.is_vertical_connector, n.landmark,
           ST_Y(n.geom) AS lat, ST_X(n.geom) AS lng,
           ST_Distance(n.geom::geography, pt.geom::geography) AS distance_m
    FROM nodes n, pt
    WHERE ST_DWithin(n.geom::geography, pt.geom::geography, $3::double precision)
      AND EXISTS (
        SELECT 1 FROM edges_3d e WHERE e.source = n.id OR e.target = n.id
      )
    ORDER BY (CASE WHEN n.layer = 0 THEN 0 ELSE 1 END) ASC, distance_m ASC
    LIMIT $4::int;
  `;
  const res = await query(sql, [point.lat, point.lng, radiusMeters, CANDIDATE_LIMIT]);
  return res.rows.map(mapCandidateRow);
}

async function snapPoint3d(point, roleLabel, warnings, strictLayer = false) {
  if (point.layer !== null) {
    const exactLayerMatches = await queryCandidates3dByLayer(
      point,
      point.layer,
      LAYER_SEARCH_RADIUS_M
    );
    if (exactLayerMatches.length > 0) {
      return { primary: exactLayerMatches, fallback: [] };
    }
    if (strictLayer) {
      throw new RouteNotFoundError(
        `No routable nodes on requested layer ${point.layer} found within ${LAYER_SEARCH_RADIUS_M}m of ${roleLabel} (${point.lat}, ${point.lng}).`
      );
    }
    const fallbackMatches = await queryCandidates3dAnyPreferStreet(point, MAX_SEARCH_RADIUS_M);
    if (fallbackMatches.length === 0) {
      throw new RouteNotFoundError(
        `No routable nodes found within ${MAX_SEARCH_RADIUS_M}m of ${roleLabel} (${point.lat}, ${point.lng}).`
      );
    }
    const best = fallbackMatches[0];
    warnings.push(
      `Requested layer ${point.layer} not found within ${LAYER_SEARCH_RADIUS_M}m of ${roleLabel} (${point.lat}, ${point.lng}); fell back to layer ${best.layer} (${best.distance_m}m away).`
    );
    return { primary: fallbackMatches, fallback: [] };
  }

  // Layer omitted: prefer layer = 0 within 150m unless directly on an elevated node (<= 15m)
  // and far from street nodes (> 35m).
  const [streetWithin1000, elevatedWithin150] = await Promise.all([
    queryCandidates3dByLayer(point, 0, MAX_SEARCH_RADIUS_M),
    queryCandidates3dElevated(point, LAYER_SEARCH_RADIUS_M),
  ]);

  const nearestStreet = streetWithin1000[0] || null;
  const nearestElevated = elevatedWithin150[0] || null;

  if (
    nearestElevated &&
    nearestElevated.distance_m <= ELEVATED_DIRECT_RADIUS_M &&
    (!nearestStreet || nearestStreet.distance_m > STREET_AWAY_RADIUS_M)
  ) {
    const fallback = streetWithin1000.filter((c) => c.distance_m <= MAX_SEARCH_RADIUS_M);
    return { primary: elevatedWithin150, fallback };
  }

  const streetWithin150 = streetWithin1000.filter(
    (c) => c.distance_m <= LAYER_SEARCH_RADIUS_M
  );
  if (streetWithin150.length > 0) {
    return { primary: streetWithin150, fallback: elevatedWithin150 };
  }

  const anyWithin1000 = await queryCandidates3dAnyPreferStreet(point, MAX_SEARCH_RADIUS_M);
  if (anyWithin1000.length === 0) {
    throw new RouteNotFoundError(
      `No routable nodes found within ${MAX_SEARCH_RADIUS_M}m of ${roleLabel} (${point.lat}, ${point.lng}).`
    );
  }
  const best = anyWithin1000[0];
  warnings.push(
    `No street-level (layer 0) nodes found within ${LAYER_SEARCH_RADIUS_M}m of ${roleLabel} (${point.lat}, ${point.lng}); fell back to layer ${best.layer} (${best.distance_m}m away).`
  );
  return { primary: anyWithin1000, fallback: [] };
}

async function snapPoint(point, mode, roleLabel, warnings, strictLayer = false) {
  if (mode === 'standard-2d') {
    const candidates = await queryCandidates2d(point);
    if (candidates.length === 0) {
      throw new RouteNotFoundError(
        `No routable 2D nodes found within ${MAX_SEARCH_RADIUS_M}m of ${roleLabel} (${point.lat}, ${point.lng}).`
      );
    }
    return { primary: candidates, fallback: [] };
  }
  return snapPoint3d(point, roleLabel, warnings, strictLayer);
}

async function runDijkstra(sourceNodeId, targetNodeId, mode) {
  const is2d = mode === 'standard-2d';
  const tableName = is2d ? 'edges_2d' : 'edges_3d';
  const falseLinkSelect = is2d ? 'e.is_false_2d_link' : 'FALSE AS is_false_2d_link';

  const sql = `
    SELECT d.seq, d.path_seq, d.node, d.edge, d.cost AS step_cost,
           e.id AS edge_id, e.osm_way_id, e.source, e.target, e.name, e.highway,
           e.category, e.layer, e.incline, e.length_m,
           CASE WHEN d.node = e.source THEN e.ele_start_m ELSE e.ele_end_m END AS ele_start_m,
           CASE WHEN d.node = e.source THEN e.ele_end_m ELSE e.ele_start_m END AS ele_end_m,
           ${falseLinkSelect}, e.landmark,
           ST_AsGeoJSON(
             CASE WHEN d.node = e.source THEN e.geom ELSE ST_Reverse(e.geom) END
           )::json AS geojson
    FROM pgr_dijkstra(
      'SELECT id, source, target, cost, reverse_cost FROM ${tableName}',
      $1::bigint, $2::bigint, true
    ) AS d
    JOIN ${tableName} e ON d.edge = e.id
    WHERE d.edge <> -1
    ORDER BY d.seq;
  `;

  const res = await query(sql, [sourceNodeId, targetNodeId]);
  return res.rows.map((row) => ({
    seq: Number(row.seq),
    edgeId: Number(row.edge_id),
    osmWayId: row.osm_way_id != null ? Number(row.osm_way_id) : null,
    source: Number(row.source),
    target: Number(row.target),
    traversedFrom: Number(row.node),
    name: row.name || null,
    highway: row.highway || null,
    category: row.category,
    layer: Number(row.layer),
    incline: row.incline || null,
    length_m: Number(row.length_m),
    cost: Number(row.step_cost),
    ele_start_m: Number(row.ele_start_m),
    ele_end_m: Number(row.ele_end_m),
    is_false_2d_link: Boolean(row.is_false_2d_link),
    landmark: row.landmark || null,
    coordinates: Array.isArray(row.geojson?.coordinates) ? row.geojson.coordinates : [],
  }));
}

function sameCoordinates(a, b) {
  return Math.abs(a.lat - b.lat) < 1e-7 && Math.abs(a.lng - b.lng) < 1e-7;
}

function hasDistinctNonNullLayers(a, b) {
  return a.layer !== null && b.layer !== null && a.layer !== b.layer;
}

export async function computeRoute({ origin, destination, mode, strictLayer = false }) {
  const validated = validateInput({ origin, destination, mode, strictLayer });
  const warnings = [];
  const identicalCoords = sameCoordinates(validated.origin, validated.destination);
  const crossLayerSameCoords =
    identicalCoords && hasDistinctNonNullLayers(validated.origin, validated.destination);

  if (identicalCoords && !crossLayerSameCoords) {
    throw new UnprocessableRouteError(
      'Origin and destination have identical coordinates and same or omitted layer, resulting in a zero-edge route.'
    );
  }

  const [originSnap, destSnap] = await Promise.all([
    snapPoint(validated.origin, validated.mode, 'origin', warnings, validated.strictLayer),
    snapPoint(validated.destination, validated.mode, 'destination', warnings, validated.strictLayer),
  ]);

  const primaryOrigin = originSnap.primary[0];
  const primaryDest = destSnap.primary[0];

  if (validated.mode === 'standard-2d' && crossLayerSameCoords && primaryOrigin.nodeId === primaryDest.nodeId) {
    return {
      mode: validated.mode,
      snappedOrigin: primaryOrigin,
      snappedDestination: primaryDest,
      edges: [],
      usesFalse2dLink: false,
      false2dLinkCount: 0,
      warnings: [
        ...warnings,
        'Origin and destination collapse to the same 2D node when elevation layers are ignored.',
      ],
    };
  }

  if (primaryOrigin.nodeId === primaryDest.nodeId && identicalCoords) {
    throw new UnprocessableRouteError(
      'Origin and destination snapped to the same graph node with identical coordinates and zero route edges.'
    );
  }

  let matchedOrigin = null;
  let matchedDest = null;
  let edges = [];
  let hadZeroEdgeSameNode = false;
  let primaryPairAttemptedAndFailed = false;

  // Try primary candidate pairs first
  for (let i = 0; i < originSnap.primary.length && edges.length === 0; i++) {
    for (let j = 0; j < destSnap.primary.length && edges.length === 0; j++) {
      const candO = originSnap.primary[i];
      const candD = destSnap.primary[j];
      if (candO.nodeId === candD.nodeId) {
        hadZeroEdgeSameNode = true;
        continue;
      }
      const rows = await runDijkstra(candO.nodeId, candD.nodeId, validated.mode);
      if (rows.length > 0) {
        edges = rows;
        matchedOrigin = candO;
        matchedDest = candD;
        if ((i > 0 || j > 0) && primaryPairAttemptedAndFailed) {
          warnings.push(
            `Primary snapped node pair had no connected path; fell back to candidate pair (origin #${i + 1}, destination #${j + 1}).`
          );
        }
      } else if (i === 0 && j === 0) {
        primaryPairAttemptedAndFailed = true;
      }
    }
  }

  // If primary layer candidates failed, try combining with fallback candidates (unless strictLayer is requested)
  if (!validated.strictLayer && edges.length === 0 && (originSnap.fallback.length > 0 || destSnap.fallback.length > 0)) {
    const allOrigins = [...originSnap.primary, ...originSnap.fallback];
    const allDests = [...destSnap.primary, ...destSnap.fallback];
    for (let i = 0; i < allOrigins.length && edges.length === 0; i++) {
      for (let j = 0; j < allDests.length && edges.length === 0; j++) {
        if (i < originSnap.primary.length && j < destSnap.primary.length) {
          continue;
        }
        const candO = allOrigins[i];
        const candD = allDests[j];
        if (candO.nodeId === candD.nodeId) {
          hadZeroEdgeSameNode = true;
          continue;
        }
        const rows = await runDijkstra(candO.nodeId, candD.nodeId, validated.mode);
        if (rows.length > 0) {
          edges = rows;
          matchedOrigin = candO;
          matchedDest = candD;
          warnings.push(
            `Primary layer candidates could not connect; routed via fallback node pair (origin layer ${candO.layer}, destination layer ${candD.layer}).`
          );
        }
      }
    }
  }

  if (edges.length === 0) {
    if (
      hadZeroEdgeSameNode &&
      primaryOrigin.nodeId === primaryDest.nodeId &&
      sameCoordinates(validated.origin, validated.destination)
    ) {
      throw new UnprocessableRouteError(
        'Snapped origin and destination are identical with zero route edges.'
      );
    }
    if (hadZeroEdgeSameNode && originSnap.primary.length === 1 && destSnap.primary.length === 1) {
      throw new UnprocessableRouteError(
        'Snapped origin and destination resolved to the same node with zero route edges.'
      );
    }
    const layerNote = validated.strictLayer
      ? ' No verified vertical transition (stairs, ramp, or elevator) connects the requested elevation layers.'
      : '';
    throw new RouteNotFoundError(
      `No connected ${validated.mode} pedestrian path found between (${validated.origin.lat}, ${validated.origin.lng}) and (${validated.destination.lat}, ${validated.destination.lng}).${layerNote}`
    );
  }

  const false2dLinkCount = edges.reduce(
    (count, e) => count + (e.is_false_2d_link ? 1 : 0),
    0
  );

  return {
    mode: validated.mode,
    snappedOrigin: matchedOrigin,
    snappedDestination: matchedDest,
    edges,
    usesFalse2dLink: false2dLinkCount > 0,
    false2dLinkCount,
    warnings,
  };
}
