import { getClient, query } from './db.js';
import {
  buildGraphFromOsm,
  haversineMeters,
  linkStandaloneElevators,
  nodeKey,
  parseOverpassElements,
  populateEdges2d,
} from './ingest.js';
import { RouteNotFoundError, ValidationError } from './router.js';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const MAX_DYNAMIC_SPAN_M = 15000;
const COVERAGE_CHECK_RADIUS_M = 120;
const MIDPOINT_CHECK_RADIUS_M = 300;
const OVERPASS_TIMEOUT_MS = 12000;
const ELEVATION_TIMEOUT_MS = 2500;
const NOMINATIM_TIMEOUT_MS = 3500;
const OSRM_TIMEOUT_MS = 6000;

export class OverpassUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OverpassUnavailableError';
  }
}

export function isInsideSeededNycBbox(pt) {
  if (!pt) return false;
  const inHighline =
    pt.lat >= 40.737 && pt.lat <= 40.759 && pt.lng >= -74.012 && pt.lng <= -73.997;
  const inBrooklynBridge =
    pt.lat >= 40.697 && pt.lat <= 40.716 && pt.lng >= -74.010 && pt.lng <= -73.987;
  return inHighline || inBrooklynBridge;
}

let corridorQueue = Promise.resolve();

function withCorridorLock(fn) {
  const run = corridorQueue.then(fn, fn);
  corridorQueue = run.catch(() => {});
  return run;
}

export async function hasRoutableNodesNear(point, radiusM = COVERAGE_CHECK_RADIUS_M) {
  const res = await query(
    `
    WITH pt AS (
      SELECT ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326) AS geom
    )
    SELECT EXISTS (
      SELECT 1
      FROM nodes n, pt
      WHERE ST_DWithin(n.geom::geography, pt.geom::geography, $3::double precision)
        AND EXISTS (
          SELECT 1 FROM edges_3d e WHERE e.source = n.id OR e.target = n.id
        )
    ) AS covered;
    `,
    [point.lat, point.lng, radiusM]
  );
  return Boolean(res.rows[0]?.covered);
}

function buildDynamicBbox(origin, destination) {
  const padLat = 0.0035;
  const padLng = 0.004;
  let south = Math.min(origin.lat, destination.lat) - padLat;
  let north = Math.max(origin.lat, destination.lat) + padLat;
  let west = Math.min(origin.lng, destination.lng) - padLng;
  let east = Math.max(origin.lng, destination.lng) + padLng;

  if (north - south < 0.008) {
    const mid = (north + south) / 2;
    south = mid - 0.004;
    north = mid + 0.004;
  }
  if (east - west < 0.008) {
    const mid = (east + west) / 2;
    west = mid - 0.004;
    east = mid + 0.004;
  }

  return {
    south: Math.max(-85, south),
    west: Math.max(-180, west),
    north: Math.min(85, north),
    east: Math.min(180, east),
  };
}

function buildOverpassQuery(origin, destination, bbox, distM) {
  if (distM > 2500) {
    const count = Math.max(4, Math.min(12, Math.ceil(distM / 1200) + 1));
    const coords = [];
    for (let i = 0; i < count; i += 1) {
      const t = i / (count - 1);
      const lat = origin.lat + (destination.lat - origin.lat) * t;
      const lng = origin.lng + (destination.lng - origin.lng) * t;
      coords.push(`${lat.toFixed(5)},${lng.toFixed(5)}`);
    }
    const coordList = coords.join(',');
    return `[out:json][timeout:30];
(
  way["highway"~"footway|path|pedestrian|steps|cycleway|residential|secondary|tertiary|primary|trunk|trunk_link|primary_link|secondary_link|tertiary_link|unclassified|living_street"](around:750,${coordList});
  node["highway"="elevator"](around:750,${coordList});
);
(._;>;);
out body;`;
  }

  const b = `${bbox.south.toFixed(5)},${bbox.west.toFixed(5)},${bbox.north.toFixed(5)},${bbox.east.toFixed(5)}`;
  return `[out:json][timeout:30];
(
  way["highway"~"footway|path|pedestrian|steps|cycleway|residential|secondary|tertiary|primary|trunk|trunk_link|primary_link|secondary_link|tertiary_link|unclassified|service|living_street"](${b});
  node["highway"="elevator"](${b});
);
(._;>;);
out body;`;
}

async function querySingleOverpassEndpoint(endpoint, overpassQuery) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OVERPASS_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'jaunt-elevation-router/1.0',
      },
      body: `data=${encodeURIComponent(overpassQuery)}`,
      signal: controller.signal,
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${endpoint}: HTTP ${response.status}`);
    }

    if (!text || !text.trim().startsWith('{')) {
      const remarkMatch = text.match(/<remark>([\s\S]*?)<\/remark>/i);
      const snippet = remarkMatch ? remarkMatch[1].trim() : text.trim().slice(0, 60);
      throw new Error(`${endpoint}: non-JSON (${snippet})`);
    }

    const json = JSON.parse(text);
    if (!json || !Array.isArray(json.elements) || json.elements.length === 0) {
      throw new Error(`${endpoint}: empty elements`);
    }
    return json;
  } catch (err) {
    throw new Error(err.name === 'AbortError' ? `${endpoint}: timeout` : err.message);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOverpassCorridor(origin, destination, bbox, distM) {
  const overpassQuery = buildOverpassQuery(origin, destination, bbox, distM).replace(
    '[timeout:30]',
    '[timeout:10]'
  );

  try {
    return await Promise.any(
      OVERPASS_ENDPOINTS.map((endpoint) => querySingleOverpassEndpoint(endpoint, overpassQuery))
    );
  } catch (aggErr) {
    const msgs = Array.isArray(aggErr?.errors)
      ? aggErr.errors.map((e) => e.message)
      : [aggErr?.message || 'Overpass unreachable'];
    throw new OverpassUnavailableError(
      `Live Overpass mirrors unavailable (${msgs.join('; ')})`
    );
  }
}

async function buildTerrainGroundEleFn(bbox) {
  const rows = 4;
  const cols = 4;
  const lats = [];
  const lons = [];
  const sampleLats = [];
  const sampleLons = [];

  for (let r = 0; r < rows; r += 1) {
    lats.push(bbox.south + ((bbox.north - bbox.south) * r) / (rows - 1));
  }
  for (let c = 0; c < cols; c += 1) {
    lons.push(bbox.west + ((bbox.east - bbox.west) * c) / (cols - 1));
  }
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      sampleLats.push(lats[r].toFixed(5));
      sampleLons.push(lons[c].toFixed(5));
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ELEVATION_TIMEOUT_MS);
  try {
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${sampleLats.join(',')}&longitude=${sampleLons.join(',')}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'jaunt-elevation-router/1.0' },
      signal: controller.signal,
    });
    if (res.ok) {
      const data = await res.json();
      const elevs = Array.isArray(data?.elevation) ? data.elevation : null;
      if (elevs && elevs.length === rows * cols && elevs.every((v) => Number.isFinite(Number(v)))) {
        const grid = [];
        for (let r = 0; r < rows; r += 1) {
          grid.push(elevs.slice(r * cols, (r + 1) * cols).map(Number));
        }
        return (lat, lon) => {
          const u = Math.max(0, Math.min(1, (lat - bbox.south) / Math.max(1e-6, bbox.north - bbox.south)));
          const v = Math.max(0, Math.min(1, (lon - bbox.west) / Math.max(1e-6, bbox.east - bbox.west)));
          const rf = u * (rows - 1);
          const cf = v * (cols - 1);
          const r0 = Math.floor(rf);
          const r1 = Math.min(rows - 1, r0 + 1);
          const c0 = Math.floor(cf);
          const c1 = Math.min(cols - 1, c0 + 1);
          const dr = rf - r0;
          const dc = cf - c0;
          const e00 = grid[r0][c0];
          const e01 = grid[r0][c1];
          const e10 = grid[r1][c0];
          const e11 = grid[r1][c1];
          const e0 = e00 + (e01 - e00) * dc;
          const e1 = e10 + (e11 - e10) * dc;
          return Math.round((e0 + (e1 - e0) * dr) * 10) / 10;
        };
      }
    }
  } catch {
    // Fall through to deterministic terrain baseline
  } finally {
    clearTimeout(timer);
  }

  return (lat, lon) => {
    const raw = 5.0 + 1.4 * Math.sin(lat * 200) * Math.cos(lon * 200);
    return Math.round(Math.max(2.0, Math.min(8.0, raw)) * 10) / 10;
  };
}

async function upsertDynamicGraph(graphNodes, finalEdges, elevatorOsmIds) {
  const client = await getClient();
  try {
    await client.query('BEGIN');

    // 1. Upsert nodes cleanly on UNIQUE (osm_id, layer)
    const nodeList = Array.from(graphNodes.values());
    const BATCH_NODES = 500;
    for (let i = 0; i < nodeList.length; i += BATCH_NODES) {
      const batch = nodeList.slice(i, i + BATCH_NODES);
      const values = [];
      const params = [];
      let pIdx = 1;
      for (const n of batch) {
        values.push(
          `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, ST_SetSRID(ST_MakePoint($${pIdx++}, $${pIdx++}), 4326))`
        );
        params.push(
          n.osmId,
          n.layer,
          n.elevationM,
          n.isVerticalConnector,
          n.landmark,
          n.lon,
          n.lat
        );
      }
      await client.query(
        `
        INSERT INTO nodes (osm_id, layer, elevation_m, is_vertical_connector, landmark, geom)
        VALUES ${values.join(', ')}
        ON CONFLICT (osm_id, layer) DO NOTHING;
        `,
        params
      );
    }

    // 2. Fetch DB IDs for all (osm_id, layer) pairs in this corridor
    const uniqueOsmIds = Array.from(new Set(nodeList.map((n) => n.osmId)));
    const keyToDbId = new Map();
    if (uniqueOsmIds.length > 0) {
      const idRes = await client.query(
        `SELECT id, osm_id, layer FROM nodes WHERE osm_id = ANY($1::bigint[]);`,
        [uniqueOsmIds]
      );
      for (const row of idRes.rows) {
        keyToDbId.set(nodeKey(row.osm_id, row.layer), Number(row.id));
      }
    }

    // 3. Skip osm_way_id already present in edges_3d so overlapping regions stay duplicate-free
    const wayIds = Array.from(
      new Set(finalEdges.map((e) => e.wayId).filter((id) => id !== null && id !== undefined))
    );
    const existingWayIds = new Set();
    if (wayIds.length > 0) {
      const existingRes = await client.query(
        `SELECT DISTINCT osm_way_id FROM edges_3d WHERE osm_way_id = ANY($1::bigint[]);`,
        [wayIds]
      );
      for (const row of existingRes.rows) {
        existingWayIds.add(Number(row.osm_way_id));
      }
    }

    const edgesToInsert = finalEdges.filter(
      (e) =>
        (e.wayId === null || e.wayId === undefined || !existingWayIds.has(Number(e.wayId))) &&
        keyToDbId.has(e.srcKey) &&
        keyToDbId.has(e.dstKey)
    );

    const newEdgeIds = [];
    const BATCH_EDGES = 400;
    for (let i = 0; i < edgesToInsert.length; i += BATCH_EDGES) {
      const batch = edgesToInsert.slice(i, i + BATCH_EDGES);
      const values = [];
      const params = [];
      let pIdx = 1;
      for (const e of batch) {
        const srcId = keyToDbId.get(e.srcKey);
        const dstId = keyToDbId.get(e.dstKey);
        const wkt = `LINESTRING(${e.coords.map(([lon, lat]) => `${lon} ${lat}`).join(', ')})`;
        values.push(
          `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, ST_GeomFromText($${pIdx++}, 4326))`
        );
        params.push(
          e.wayId,
          srcId,
          dstId,
          e.name,
          e.highway,
          e.category,
          e.edgeLayer,
          e.incline,
          e.lengthM,
          e.cost,
          e.reverseCost,
          e.eleStartM,
          e.eleEndM,
          e.landmark,
          wkt
        );
      }
      const insRes = await client.query(
        `
        INSERT INTO edges_3d (
          osm_way_id, source, target, name, highway, category, layer,
          incline, length_m, cost, reverse_cost, ele_start_m, ele_end_m, landmark, geom
        )
        VALUES ${values.join(', ')}
        RETURNING id;
        `,
        params
      );
      for (const row of insRes.rows) {
        newEdgeIds.push(Number(row.id));
      }
    }

    await linkStandaloneElevators(client, elevatorOsmIds, keyToDbId);
    const false2dCount = await populateEdges2d(client, newEdgeIds);

    await client.query('COMMIT');
    return {
      nodesProcessed: nodeList.length,
      edgesInserted: newEdgeIds.length,
      false2dLinksAdded: false2dCount,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function ensureCorridorLoaded(origin, destination) {
  if (isInsideSeededNycBbox(origin) && isInsideSeededNycBbox(destination)) {
    return { fetched: false };
  }

  const distM = haversineMeters(origin.lat, origin.lng, destination.lat, destination.lng);
  if (distM < 1.0) {
    return { fetched: false };
  }

  const midpoint =
    distM > 500
      ? {
          lat: (origin.lat + destination.lat) / 2,
          lng: (origin.lng + destination.lng) / 2,
        }
      : null;

  const checkAllCovered = async () => {
    const checks = [
      hasRoutableNodesNear(origin, COVERAGE_CHECK_RADIUS_M),
      hasRoutableNodesNear(destination, COVERAGE_CHECK_RADIUS_M),
    ];
    if (midpoint) {
      checks.push(hasRoutableNodesNear(midpoint, MIDPOINT_CHECK_RADIUS_M));
    }
    const results = await Promise.all(checks);
    return results.every(Boolean);
  };

  if (await checkAllCovered()) {
    return { fetched: false };
  }

  if (distM > MAX_DYNAMIC_SPAN_M) {
    throw new ValidationError(
      `Pedestrian corridor routing supports trips up to ${(MAX_DYNAMIC_SPAN_M / 1000).toFixed(0)} km; your Origin and Destination are ${(distM / 1000).toFixed(1)} km apart.`
    );
  }

  return withCorridorLock(async () => {
    if (await checkAllCovered()) {
      return { fetched: false };
    }

    const bbox = buildDynamicBbox(origin, destination);
    console.log(
      `[dynamicOsm] Fetching live Overpass corridor for (${bbox.south.toFixed(4)},${bbox.west.toFixed(4)}) -> (${bbox.north.toFixed(4)},${bbox.east.toFixed(4)})...`
    );

    let overpassJson;
    let groundEleFn;
    try {
      [overpassJson, groundEleFn] = await Promise.all([
        fetchOverpassCorridor(origin, destination, bbox, distM),
        buildTerrainGroundEleFn(bbox),
      ]);
    } catch (err) {
      if (err instanceof OverpassUnavailableError) {
        const [origClose, destClose] = await Promise.all([
          hasRoutableNodesNear(origin, 150),
          hasRoutableNodesNear(destination, 150),
        ]);
        const midClose = midpoint
          ? await hasRoutableNodesNear(midpoint, MIDPOINT_CHECK_RADIUS_M)
          : true;
        if (origClose && destClose && midClose) {
          return { fetched: false, overpassFallback: true };
        }
      }
      throw err;
    }

    const { osmNodes, osmWays } = parseOverpassElements(overpassJson.elements, 'dynamic');
    const { graphNodes, finalEdges, elevatorOsmIds } = buildGraphFromOsm(osmNodes, osmWays, {
      groundEleFn,
      allowNodeEleTag: true,
      splitDynamicStreets: true,
    });

    if (finalEdges.length === 0) {
      throw new RouteNotFoundError(
        'No walkable OpenStreetMap pedestrian ways found around these coordinates.'
      );
    }

    const stats = await upsertDynamicGraph(graphNodes, finalEdges, elevatorOsmIds);
    console.log(
      `[dynamicOsm] Ingested nodes=${stats.nodesProcessed}, new_edges_3d=${stats.edgesInserted}, false_2d_links=${stats.false2dLinksAdded}`
    );

    return { fetched: true, ...stats };
  });
}

async function searchPhotonPlaces(q, biasLat = null, biasLng = null) {
  if (!q || q.trim().length < 2) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOMINATIM_TIMEOUT_MS);
  try {
    const params = new URLSearchParams({
      q: q.trim(),
      limit: '8',
    });
    if (Number.isFinite(biasLat) && Number.isFinite(biasLng)) {
      params.set('lat', String(biasLat));
      params.set('lon', String(biasLng));
    }
    const res = await fetch(`https://photon.komoot.io/api/?${params.toString()}`, {
      method: 'GET',
      headers: {
        'User-Agent': 'jaunt-elevation-router/1.0',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = await res.json();
    const features = Array.isArray(data?.features) ? data.features : [];
    return features
      .filter((f) => Array.isArray(f?.geometry?.coordinates) && f.geometry.coordinates.length >= 2)
      .map((f) => {
        const [lon, lat] = f.geometry.coordinates;
        const p = f.properties || {};
        const nameParts = [
          p.name,
          p.street && p.housenumber ? `${p.housenumber} ${p.street}` : p.street,
          p.district || p.suburb || p.locality,
          p.city || p.town || p.village,
        ].filter(Boolean);
        const deduped = [];
        for (const part of nameParts) {
          if (!deduped.includes(part)) deduped.push(part);
        }
        const label = deduped.slice(0, 3).join(', ') || 'OSM Place';
        return {
          name: label,
          category: 'street',
          layer: 0,
          landmark: p.osm_value || 'osm-place',
          lat: Math.round(Number(lat) * 1e6) / 1e6,
          lng: Math.round(Number(lon) * 1e6) / 1e6,
          source: 'photon',
        };
      });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function searchNominatimPlaces(q, biasLat = null, biasLng = null) {
  if (!q || q.trim().length < 2) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOMINATIM_TIMEOUT_MS);
  try {
    const params = new URLSearchParams({
      q: q.trim(),
      format: 'jsonv2',
      limit: '6',
      addressdetails: '0',
    });
    if (Number.isFinite(biasLat) && Number.isFinite(biasLng)) {
      const dLat = 0.15;
      const dLng = 0.15;
      params.set(
        'viewbox',
        `${(biasLng - dLng).toFixed(4)},${(biasLat + dLat).toFixed(4)},${(biasLng + dLng).toFixed(4)},${(biasLat - dLat).toFixed(4)}`
      );
    }
    const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
      method: 'GET',
      headers: {
        'User-Agent': 'jaunt-elevation-router/1.0',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data
      .filter((item) => Number.isFinite(Number(item.lat)) && Number.isFinite(Number(item.lon)))
      .map((item) => {
        const parts = String(item.display_name || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const shortName = parts.slice(0, 3).join(', ') || item.name || 'OSM Location';
        return {
          name: shortName,
          category: 'street',
          layer: 0,
          landmark: 'osm-geocode',
          lat: Math.round(Number(item.lat) * 1e6) / 1e6,
          lng: Math.round(Number(item.lon) * 1e6) / 1e6,
          source: 'nominatim',
        };
      });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function searchGlobalPlaces(q, biasLat = null, biasLng = null) {
  if (!q || q.trim().length < 2) return [];
  const [photonHits, nominatimHits] = await Promise.all([
    searchPhotonPlaces(q, biasLat, biasLng),
    searchNominatimPlaces(q, biasLat, biasLng),
  ]);
  const combined = [...photonHits, ...nominatimHits];
  const seen = new Set();
  const out = [];
  for (const item of combined) {
    const key = `${item.name.toLowerCase()}|${item.lat.toFixed(4)}|${item.lng.toFixed(4)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
    if (out.length >= 10) break;
  }
  return out;
}

export async function reverseGeocode(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOMINATIM_TIMEOUT_MS);
  try {
    const params = new URLSearchParams({
      lat: String(lat),
      lon: String(lng),
      format: 'jsonv2',
      zoom: '18',
    });
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?${params.toString()}`, {
      method: 'GET',
      headers: {
        'User-Agent': 'jaunt-elevation-router/1.0',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (res.ok) {
      const data = await res.json();
      const addr = data?.address || {};
      const parts = [
        data?.name || addr.amenity || addr.building || addr.road || addr.pedestrian || addr.footway,
        addr.road && data?.name && data.name !== addr.road ? addr.road : null,
        addr.suburb || addr.neighbourhood || addr.city_district || addr.town || addr.city,
      ].filter(Boolean);
      if (parts.length > 0) return parts.slice(0, 2).join(', ');
      if (data?.display_name) {
        return String(data.display_name).split(',').slice(0, 2).map((s) => s.trim()).join(', ');
      }
    }
  } catch {
    // Ignore reverse geocode errors
  } finally {
    clearTimeout(timer);
  }
  return null;
}

export async function fetchOsrmFallbackRoutes(origin, destination) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OSRM_TIMEOUT_MS);
  try {
    const url = `https://router.project-osrm.org/route/v1/foot/${origin.lng},${origin.lat};${destination.lng},${destination.lat}?overview=full&geometries=geojson&steps=true`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'jaunt-elevation-router/1.0' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const route = Array.isArray(data?.routes) ? data.routes[0] : null;
    const steps = route?.legs?.[0]?.steps;
    if (!Array.isArray(steps) || steps.length === 0) return null;

    const validSteps = steps.filter(
      (s) => Array.isArray(s?.geometry?.coordinates) && s.geometry.coordinates.length >= 2 && (s.distance || 0) > 0.5
    );
    if (validSteps.length === 0) return null;

    // Sample Open-Meteo terrain elevations at step endpoints (up to 40 points)
    const samplePts = [];
    for (let i = 0; i < validSteps.length; i += 1) {
      const coords = validSteps[i].geometry.coordinates;
      if (i === 0) samplePts.push(coords[0]);
      samplePts.push(coords[coords.length - 1]);
    }

    let stepElevations = samplePts.map(() => 5.0);
    if (samplePts.length <= 80) {
      const elevCtrl = new AbortController();
      const elevTimer = setTimeout(() => elevCtrl.abort(), ELEVATION_TIMEOUT_MS);
      try {
        const lats = samplePts.map(([_, lat]) => Number(lat).toFixed(5)).join(',');
        const lons = samplePts.map(([lon]) => Number(lon).toFixed(5)).join(',');
        const elevRes = await fetch(
          `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`,
          { signal: elevCtrl.signal }
        );
        if (elevRes.ok) {
          const elevJson = await elevRes.json();
          if (
            Array.isArray(elevJson?.elevation) &&
            elevJson.elevation.length === samplePts.length &&
            elevJson.elevation.every((v) => Number.isFinite(Number(v)))
          ) {
            stepElevations = elevJson.elevation.map((v) => Math.round(Number(v) * 10) / 10);
          }
        }
      } catch {
        // Keep default 5.0m if Open-Meteo unreachable
      } finally {
        clearTimeout(elevTimer);
      }
    }

    const edges3d = validSteps.map((s, idx) => {
      const coords = s.geometry.coordinates;
      const lenM = Math.max(0.1, Number(s.distance) || 1);
      const eleStart = stepElevations[idx] ?? 5.0;
      const eleEnd = stepElevations[idx + 1] ?? eleStart;
      return {
        seq: idx + 1,
        edgeId: idx + 1,
        osmWayId: null,
        source: idx + 1,
        target: idx + 2,
        traversedFrom: idx + 1,
        name: s.name || null,
        highway: 'footway',
        category: 'street',
        layer: 0,
        incline: null,
        length_m: Math.round(lenM * 10) / 10,
        cost: Math.round(lenM * 10) / 10,
        ele_start_m: eleStart,
        ele_end_m: eleEnd,
        is_false_2d_link: false,
        landmark: 'dynamic',
        coordinates: coords,
      };
    });

    const edges2d = edges3d.map((e) => ({
      ...e,
      ele_start_m: 5.0,
      ele_end_m: 5.0,
    }));

    const firstCoord = edges3d[0].coordinates[0];
    const lastCoords = edges3d[edges3d.length - 1].coordinates;
    const lastCoord = lastCoords[lastCoords.length - 1];
    const snappedOrigin = {
      nodeId: 1,
      osmId: null,
      layer: 0,
      elevation_m: edges3d[0].ele_start_m,
      isVerticalConnector: false,
      landmark: 'dynamic',
      lat: firstCoord[1],
      lng: firstCoord[0],
      distance_m: Math.round(haversineMeters(origin.lat, origin.lng, firstCoord[1], firstCoord[0]) * 10) / 10,
    };
    const snappedDestination = {
      nodeId: edges3d.length + 1,
      osmId: null,
      layer: 0,
      elevation_m: edges3d[edges3d.length - 1].ele_end_m,
      isVerticalConnector: false,
      landmark: 'dynamic',
      lat: lastCoord[1],
      lng: lastCoord[0],
      distance_m: Math.round(haversineMeters(destination.lat, destination.lng, lastCoord[1], lastCoord[0]) * 10) / 10,
    };

    const notice =
      'Live Overpass 3D mirrors were temporarily overloaded; routed via OSRM foot network fallback with Open-Meteo terrain elevation.';

    return {
      raw2d: {
        mode: 'standard-2d',
        snappedOrigin: { ...snappedOrigin, elevation_m: 5.0 },
        snappedDestination: { ...snappedDestination, elevation_m: 5.0 },
        edges: edges2d,
        usesFalse2dLink: false,
        false2dLinkCount: 0,
        warnings: [notice],
      },
      raw3d: {
        mode: 'elevation-aware',
        snappedOrigin,
        snappedDestination,
        edges: edges3d,
        usesFalse2dLink: false,
        false2dLinkCount: 0,
        warnings: [notice],
      },
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
