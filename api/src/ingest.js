import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getClient, query } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DATA_DIR = path.resolve(__dirname, '../../data');

const PEDESTRIAN_HIGHWAYS = new Set([
  'footway',
  'path',
  'pedestrian',
  'steps',
  'living_street',
]);

const DENIED_FOOT_VALUES = new Set(['no', 'private', 'prohibited', 'use_sidepath']);
const DENIED_ACCESS_VALUES = new Set([
  'no',
  'private',
  'customers',
  'permit',
  'delivery',
  'military',
  'agricultural',
]);
const EXPLICIT_FOOT_ALLOWED = new Set(['yes', 'designated', 'permissive']);

export function isWayPedestrianAccessible(tags = {}, highway = '') {
  const hw = highway || tags.highway || '';
  if (!hw) return false;

  if (DENIED_FOOT_VALUES.has(tags.foot)) return false;

  if (DENIED_ACCESS_VALUES.has(tags.access) && !EXPLICIT_FOOT_ALLOWED.has(tags.foot)) {
    return false;
  }

  if (hw === 'cycleway') {
    if (EXPLICIT_FOOT_ALLOWED.has(tags.foot)) return true;
    if (tags.segregated === 'yes' && tags.foot !== 'no') return true;
    return false;
  }

  return true;
}

export function isNodePedestrianBlocked(tags = {}) {
  if (!tags || typeof tags !== 'object') return false;
  if (tags.locked === 'yes' && !EXPLICIT_FOOT_ALLOWED.has(tags.foot)) return true;
  if (DENIED_FOOT_VALUES.has(tags.foot)) return true;
  if (
    tags.barrier &&
    DENIED_ACCESS_VALUES.has(tags.access) &&
    !EXPLICIT_FOOT_ALLOWED.has(tags.foot)
  ) {
    return true;
  }
  return false;
}

const VEHICULAR_HIGHWAYS = new Set([
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'residential',
  'unclassified',
  'service',
  'living_street',
]);

const BROOKLYN_BRIDGE_P0 = { lat: 40.7122, lon: -74.0044 };
const BROOKLYN_BRIDGE_P1 = { lat: 40.7005, lon: -73.9899 };

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function parseLayer(layerTag) {
  if (layerTag === undefined || layerTag === null || layerTag === '') return 0;
  const parsed = parseInt(String(layerTag), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function polylineLengthMeters(coords) {
  let total = 0;
  for (let i = 1; i < coords.length; i += 1) {
    const [lon1, lat1] = coords[i - 1];
    const [lon2, lat2] = coords[i];
    total += haversineMeters(lat1, lon1, lat2, lon2);
  }
  return total;
}

function groundEle(lat, lon) {
  const raw =
    4.5 +
    1.5 * Math.sin((lat - 40.7) * 180) * 0.5 +
    (lon + 74.01) * 40;
  return clamp(raw, 4.0, 6.0);
}

function underpassEle(lat, lon) {
  return groundEle(lat, lon) - 3.5;
}

function brooklynBridgeEle(lat, lon) {
  const dLat = BROOKLYN_BRIDGE_P1.lat - BROOKLYN_BRIDGE_P0.lat;
  const dLon = BROOKLYN_BRIDGE_P1.lon - BROOKLYN_BRIDGE_P0.lon;
  const lenSq = dLat * dLat + dLon * dLon;
  const t = clamp(
    ((lat - BROOKLYN_BRIDGE_P0.lat) * dLat +
      (lon - BROOKLYN_BRIDGE_P0.lon) * dLon) /
      lenSq,
    0,
    1
  );

  if (t >= 0.15 && t <= 0.85) {
    const u = (t - 0.15) / 0.7;
    return 10.0 + 29.0 * 4 * u * (1 - u);
  }
  if (t < 0.15) {
    return 5.0 + (t / 0.15) * 5.0;
  }
  return 5.0 + ((1.0 - t) / 0.15) * 5.0;
}

function structuralElevation(lat, lon, layer, structureType, groundEleFn = groundEle, osmEleM = null) {
  const baseGround =
    osmEleM !== null && Number.isFinite(osmEleM) ? osmEleM : groundEleFn(lat, lon);
  if (layer < 0) {
    return baseGround - 3.5;
  }
  if (layer >= 1) {
    if (structureType === 'highline') return 13.5;
    if (structureType === 'brooklyn_bridge') return brooklynBridgeEle(lat, lon);
    // Non-landmark pedestrian bridge/overpass: height above ground
    return baseGround + (groundEleFn === groundEle ? 3.0 : 4.5);
  }
  return baseGround;
}

export function nodeKey(osmId, layer) {
  return `${osmId}:${layer}`;
}

function classifyWayInitial(way) {
  const tags = way.tags || {};
  const highway = tags.highway || '';
  const name = tags.name || '';
  const rawLayer = parseLayer(tags.layer);

  if (highway === 'steps') {
    return { category: 'stairs', rawLayer, isHighLineStructure: false, isBrooklynBridgeDeck: false };
  }
  if (highway === 'elevator') {
    return { category: 'elevator', rawLayer, isHighLineStructure: false, isBrooklynBridgeDeck: false };
  }

  // Explicit ramps (exclude High Line viaduct deck segments that happen to carry incline + layer=2)
  const isHighLineDeck =
    way.landmark === 'highline' &&
    (/high\s*line/i.test(name) ||
      tags.railway === 'adjacent' ||
      tags.railway === 'abandoned' ||
      tags.bridge === 'viaduct');

  if (
    tags.ramp === 'yes' ||
    (highway === 'footway' && tags.footway === 'ramp') ||
    ((highway === 'footway' || highway === 'path') &&
      Boolean(tags.incline) &&
      rawLayer !== 0 &&
      !isHighLineDeck)
  ) {
    return { category: 'ramp', rawLayer, isHighLineStructure: false, isBrooklynBridgeDeck: false };
  }

  if (tags.tunnel === 'yes' || rawLayer < 0) {
    return { category: 'underpass', rawLayer, isHighLineStructure: false, isBrooklynBridgeDeck: false };
  }

  // High Line elevated viaduct / walkways (exclude vehicular streets)
  const isHighLineMatch =
    way.landmark === 'highline' &&
    !VEHICULAR_HIGHWAYS.has(highway) &&
    (/high\s*line/i.test(name) ||
      (['footway', 'path', 'pedestrian', 'cycleway'].includes(highway) &&
        (rawLayer >= 1 ||
          tags.location === 'elevated' ||
          tags.bridge === 'yes' ||
          tags.bridge === 'viaduct')));

  if (isHighLineMatch) {
    return {
      category: 'elevated-path',
      rawLayer,
      isHighLineStructure: true,
      isBrooklynBridgeDeck: false,
    };
  }

  // Brooklyn Bridge promenade / deck (exclude Brooklyn Bridge Park Greenway)
  const isBrooklynBridgeName =
    way.landmark === 'brooklyn_bridge' &&
    /brooklyn\s*bridge/i.test(name) &&
    !/park|greenway/i.test(name);

  const isBrooklynBridgeDeck =
    isBrooklynBridgeName &&
    (tags.bridge === 'yes' ||
      tags.man_made === 'bridge' ||
      tags.embankment === 'yes' ||
      rawLayer >= 1);

  if (isBrooklynBridgeDeck) {
    return {
      category: 'bridge',
      rawLayer,
      isHighLineStructure: false,
      isBrooklynBridgeDeck: true,
    };
  }

  // Non-landmark pedestrian bridges (e.g., Manhattan Bridge footway, Squibb Park Bridge)
  if (
    (tags.bridge === 'yes' || tags.bridge === 'viaduct' || tags.man_made === 'bridge') &&
    !VEHICULAR_HIGHWAYS.has(highway)
  ) {
    return {
      category: 'bridge',
      rawLayer,
      isHighLineStructure: false,
      isBrooklynBridgeDeck: false,
    };
  }

  // Non-landmark elevated pedestrian walkways
  if (
    ['footway', 'path', 'pedestrian', 'cycleway'].includes(highway) &&
    (rawLayer >= 1 || tags.location === 'elevated')
  ) {
    return {
      category: 'elevated-path',
      rawLayer,
      isHighLineStructure: way.landmark === 'highline',
      isBrooklynBridgeDeck: false,
    };
  }

  // Street-level roadways (including vehicular bridge=yes overpasses like W 34th / W 38th St)
  return {
    category: 'street',
    rawLayer: VEHICULAR_HIGHWAYS.has(highway) && rawLayer >= 1 ? 0 : rawLayer,
    isHighLineStructure: false,
    isBrooklynBridgeDeck: false,
  };
}

function assignWayLayer(category, rawLayer, tags, isBrooklynBridgeDeck = false) {
  if (category === 'elevated-path') {
    return 1;
  }
  if (category === 'bridge') {
    if (isBrooklynBridgeDeck || rawLayer >= 1 || tags.bridge === 'yes' || tags.man_made === 'bridge') {
      return 1;
    }
    return 0;
  }
  if (category === 'underpass') {
    return -1;
  }
  if (category === 'stairs' || category === 'ramp' || category === 'elevator') {
    return rawLayer >= 1 ? 1 : rawLayer < 0 ? -1 : 0;
  }
  return rawLayer < 0 ? -1 : 0;
}

function computeEdgeCost(category, lengthM, eleStartM, eleEndM) {
  const safeLen = Math.max(lengthM, 0.1);
  switch (category) {
    case 'stairs':
      return safeLen * 1.6;
    case 'ramp':
      return safeLen * 1.15;
    case 'elevator':
      return Math.max(safeLen, 15.0);
    case 'underpass':
      return safeLen * 1.1;
    case 'elevated-path':
      return safeLen * 0.72;
    case 'bridge': {
      const slopeFactor = Math.min(
        0.25,
        (Math.abs(eleEndM - eleStartM) / Math.max(safeLen, 1.0)) * 2.0
      );
      return safeLen * (1.0 + slopeFactor);
    }
    case 'street':
    default:
      return safeLen;
  }
}

export function parseOverpassElements(elements, landmark = 'dynamic', targetNodes = new Map(), targetWaysMap = new Map()) {
  for (const el of elements) {
    if (el.type === 'node' && Number.isFinite(el.lat) && Number.isFinite(el.lon)) {
      if (!targetNodes.has(el.id)) {
        targetNodes.set(el.id, {
          id: el.id,
          lat: el.lat,
          lon: el.lon,
          tags: el.tags || {},
          landmark,
        });
      } else {
        const existing = targetNodes.get(el.id);
        if (el.tags && Object.keys(el.tags).length > 0) {
          existing.tags = { ...existing.tags, ...el.tags };
        }
      }
    } else if (el.type === 'way' && Array.isArray(el.nodes)) {
      if (!targetWaysMap.has(el.id)) {
        targetWaysMap.set(el.id, {
          id: el.id,
          nodes: el.nodes,
          tags: el.tags || {},
          landmark,
        });
      }
    }
  }
  return { osmNodes: targetNodes, osmWays: Array.from(targetWaysMap.values()) };
}

async function loadOsmDatasets(dataDir) {
  const sources = [
    { file: path.join(dataDir, 'highline.json'), landmark: 'highline' },
    {
      file: path.join(dataDir, 'brooklyn_bridge.json'),
      landmark: 'brooklyn_bridge',
    },
  ];

  const osmNodes = new Map();
  const osmWaysMap = new Map();

  for (const src of sources) {
    let raw;
    try {
      raw = await readFile(src.file, 'utf8');
    } catch (err) {
      throw new Error(
        `Missing or unreadable OSM dataset ${src.file} (${err.message}). Run "node scripts/fetch-osm.js" first.`
      );
    }

    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.elements)) {
      throw new Error(`Invalid OSM JSON structure in ${src.file}`);
    }

    parseOverpassElements(parsed.elements, src.landmark, osmNodes, osmWaysMap);
  }

  return { osmNodes, osmWays: Array.from(osmWaysMap.values()) };
}

export function buildGraphFromOsm(osmNodes, osmWays, options = {}) {
  const groundEleFn = typeof options.groundEleFn === 'function' ? options.groundEleFn : groundEle;
  const allowNodeEleTag = Boolean(options.allowNodeEleTag);
  const splitDynamicStreets = Boolean(options.splitDynamicStreets);
  // Step B: Pedestrian Walkability Filter
  const walkableWays = [];
  for (const way of osmWays) {
    const tags = way.tags || {};
    const highway = tags.highway || '';
    if (!highway) continue;

    if (!isWayPedestrianAccessible(tags, highway)) continue;

    const validNodes = way.nodes.filter((nid) => osmNodes.has(nid));
    if (validNodes.length < 2) continue;

    const initial = classifyWayInitial(way);
    const coords = validNodes.map((nid) => {
      const n = osmNodes.get(nid);
      return [n.lon, n.lat];
    });
    const wayLengthM = polylineLengthMeters(coords);

    walkableWays.push({
      id: way.id,
      nodes: validNodes,
      tags,
      highway,
      landmark: way.landmark,
      category: initial.category,
      rawLayer: initial.rawLayer,
      wayLayer: assignWayLayer(
        initial.category,
        initial.rawLayer,
        tags,
        initial.isBrooklynBridgeDeck
      ),
      isHighLineStructure: initial.isHighLineStructure,
      isBrooklynBridgeDeck: initial.isBrooklynBridgeDeck,
      wayLengthM,
      isLandingStub: false,
    });
  }

  // Pass 2a: Upgrade Brooklyn Bridge Promenade short ramp segments (e.g. 439842773) directly touching L1 bridge deck
  const bbDeckOsmNodes = new Set();
  for (const w of walkableWays) {
    if (w.isBrooklynBridgeDeck && w.wayLayer >= 1) {
      for (const nid of w.nodes) bbDeckOsmNodes.add(nid);
    }
  }
  for (const w of walkableWays) {
    const name = w.tags.name || '';
    if (
      w.landmark === 'brooklyn_bridge' &&
      !w.isBrooklynBridgeDeck &&
      /brooklyn\s*bridge/i.test(name) &&
      !/park|greenway/i.test(name) &&
      w.wayLengthM <= 60.0 &&
      w.category === 'street' &&
      w.nodes.some((nid) => bbDeckOsmNodes.has(nid))
    ) {
      w.category = 'bridge';
      w.isBrooklynBridgeDeck = true;
      w.wayLayer = 1;
    }
  }

  // Pass 2b: Upgrade layer=0 footway/path with incline touching elevated deck to ramp
  const elevatedOsmNodes = new Set();
  for (const w of walkableWays) {
    if (
      (w.category === 'elevated-path' || w.category === 'bridge') &&
      w.wayLayer >= 1
    ) {
      for (const nid of w.nodes) elevatedOsmNodes.add(nid);
    }
  }

  for (const w of walkableWays) {
    if (
      w.category === 'street' &&
      (w.highway === 'footway' || w.highway === 'path') &&
      Boolean(w.tags.incline) &&
      w.nodes.some((nid) => elevatedOsmNodes.has(nid))
    ) {
      w.category = 'ramp';
      w.wayLayer = assignWayLayer('ramp', w.rawLayer, w.tags, false);
    }
  }

  // Pass 2c: Iteratively classify short <=30m footway/path stair/ramp landings (including layer>=1 mid-stair landings & <=10m top stubs)
  let changedLanding = true;
  while (changedLanding) {
    changedLanding = false;
    const vcNodes = new Set();
    const rampNodes = new Set();
    const stairNodes = new Set();
    const nonVcHorizNodes = new Set();
    const elevatedPathNodes = new Set();

    for (const w of walkableWays) {
      if (w.category === 'stairs' || w.category === 'ramp' || w.isLandingStub) {
        for (const nid of w.nodes) {
          vcNodes.add(nid);
          if (w.category === 'ramp') rampNodes.add(nid);
          if (w.category === 'stairs') stairNodes.add(nid);
        }
      } else if (w.category !== 'elevator') {
        // Check if this way could still be a mid-stair landing candidate
        const name = w.tags.name || '';
        const isPotentialMidLanding =
          (w.highway === 'footway' || w.highway === 'path') &&
          w.category !== 'underpass' &&
          !/high\s*line|brooklyn\s*bridge/i.test(name) &&
          w.wayLengthM <= 30.0;
        if (!isPotentialMidLanding) {
          for (const nid of w.nodes) {
            nonVcHorizNodes.add(nid);
            if (w.category === 'elevated-path' && w.wayLayer >= 1) {
              elevatedPathNodes.add(nid);
            }
          }
        }
      }
    }

    for (const w of walkableWays) {
      if (w.isLandingStub) continue;
      if (
        w.category === 'stairs' ||
        w.category === 'ramp' ||
        w.category === 'elevator' ||
        w.category === 'underpass'
      ) {
        continue;
      }
      if (w.highway !== 'footway' && w.highway !== 'path') continue;
      const name = w.tags.name || '';
      if (/high\s*line|brooklyn\s*bridge/i.test(name)) continue;
      if (w.wayLengthM > 30.0) continue;
      if (!w.nodes.some((nid) => vcNodes.has(nid))) continue;

      const touchesNonVcHoriz = w.nodes.some((nid) => nonVcHorizNodes.has(nid));
      const startNid = w.nodes[0];
      const endNid = w.nodes[w.nodes.length - 1];
      const isTopDeckBridgeStub =
        !name &&
        w.wayLengthM <= 10.0 &&
        ((vcNodes.has(startNid) &&
          !nonVcHorizNodes.has(startNid) &&
          elevatedPathNodes.has(endNid)) ||
          (vcNodes.has(endNid) &&
            !nonVcHorizNodes.has(endNid) &&
            elevatedPathNodes.has(startNid)));

      if (!touchesNonVcHoriz || isTopDeckBridgeStub) {
        const adjRamp = w.nodes.some((nid) => rampNodes.has(nid));
        const adjStair = w.nodes.some((nid) => stairNodes.has(nid));
        w.isLandingStub = true;
        w.category = adjRamp && !adjStair ? 'ramp' : 'stairs';
        w.wayLayer = 0;
        w.isHighLineStructure = false;
        w.isBrooklynBridgeDeck = false;
        changedLanding = true;
      }
    }
  }

  // Step D: Graph Topology Splitting (nodeUseCount across included ways)
  const nodeUseCount = new Map();
  for (const w of walkableWays) {
    for (const nid of w.nodes) {
      nodeUseCount.set(nid, (nodeUseCount.get(nid) || 0) + 1);
    }
  }

  const splitEdges = [];
  for (const w of walkableWays) {
    const splitEveryVertex =
      w.category === 'elevated-path' ||
      w.category === 'bridge' ||
      w.category === 'stairs' ||
      w.category === 'ramp';
    let segStart = 0;
    let accLen = 0;

    for (let i = 1; i < w.nodes.length; i += 1) {
      const nid = w.nodes[i];
      const prevNid = w.nodes[i - 1];
      const nPrev = osmNodes.get(prevNid);
      const nCurr = osmNodes.get(nid);
      if (nPrev && nCurr) {
        accLen += haversineMeters(nPrev.lat, nPrev.lon, nCurr.lat, nCurr.lon);
      }
      const isEnd = i === w.nodes.length - 1;
      const isJunction = (nodeUseCount.get(nid) || 0) >= 2;
      const isElevator = osmNodes.get(nid)?.tags?.highway === 'elevator';
      const isBlockedBarrier = isNodePedestrianBlocked(osmNodes.get(nid)?.tags);
      const isDynamicChunk = splitDynamicStreets && accLen >= 40.0;

      if (splitEveryVertex || isEnd || isJunction || isElevator || isBlockedBarrier || isDynamicChunk) {
        const sliceNodeIds = w.nodes.slice(segStart, i + 1);
        const srcOsmId = sliceNodeIds[0];
        const dstOsmId = sliceNodeIds[sliceNodeIds.length - 1];
        const endpointBlocked =
          isNodePedestrianBlocked(osmNodes.get(srcOsmId)?.tags) ||
          isNodePedestrianBlocked(osmNodes.get(dstOsmId)?.tags);
        if (sliceNodeIds.length >= 2 && srcOsmId !== dstOsmId && !endpointBlocked) {
          const coords = sliceNodeIds.map((id) => {
            const n = osmNodes.get(id);
            return [n.lon, n.lat];
          });
          const lengthM = Math.max(polylineLengthMeters(coords), 0.1);
          splitEdges.push({
            wayId: w.id,
            srcOsmId,
            dstOsmId,
            coords,
            lengthM,
            name: w.tags.name || null,
            highway: w.highway,
            category: w.category,
            wayLayer: w.wayLayer,
            rawLayer: w.rawLayer,
            incline: w.tags.incline || null,
            onewayFoot: w.tags['oneway:foot'] === 'yes',
            landmark: w.landmark,
            isHighLineStructure: w.isHighLineStructure,
            isBrooklynBridgeDeck: w.isBrooklynBridgeDeck,
            isVcEdge:
              w.category === 'stairs' ||
              w.category === 'ramp' ||
              w.isLandingStub,
          });
        }
        segStart = i;
        accLen = 0;
      }
    }
  }

  // Step E: Track horizontal layers & landmark structure membership per OSM ID
  const horizLayersByOsm = new Map(); // osmId -> Set<layer>
  const bridgeDeckOsm = new Set(); // Brooklyn Bridge transition nodes
  const highLineOsm = new Set();
  const brooklynBridgeOsm = new Set();
  const elevatedCoordsForElevatorCheck = [];

  for (const edge of splitEdges) {
    if (
      edge.category === 'stairs' ||
      edge.category === 'ramp' ||
      edge.category === 'elevator' ||
      edge.isVcEdge
    ) {
      continue;
    }
    for (const osmId of [edge.srcOsmId, edge.dstOsmId]) {
      if (!horizLayersByOsm.has(osmId)) {
        horizLayersByOsm.set(osmId, new Set());
      }
      horizLayersByOsm.get(osmId).add(edge.wayLayer);
      if (edge.isBrooklynBridgeDeck && edge.wayLayer >= 1) {
        bridgeDeckOsm.add(osmId);
        brooklynBridgeOsm.add(osmId);
      }
      if (edge.isHighLineStructure && edge.wayLayer >= 1) {
        highLineOsm.add(osmId);
      }
      if (edge.wayLayer >= 1) {
        const n = osmNodes.get(osmId);
        if (n) elevatedCoordsForElevatorCheck.push({ osmId, lat: n.lat, lon: n.lon });
      }
    }
  }

  // Filter elevator OSM IDs: exclude subway entrances, negative levels, private/restricted access, and elevators >35m from any elevated deck
  const elevatorOsmIds = new Set();
  const candidateElevators = new Set();
  for (const [osmId, node] of osmNodes.entries()) {
    const tags = node.tags || {};
    if (tags.highway !== 'elevator') continue;
    if (tags.railway === 'subway_entrance') continue;
    if (String(tags.level || '').includes('-')) continue;
    if (DENIED_ACCESS_VALUES.has(tags.access) && !EXPLICIT_FOOT_ALLOWED.has(tags.foot)) continue;
    if (DENIED_FOOT_VALUES.has(tags.foot) || tags.locked === 'yes') continue;
    candidateElevators.add(osmId);
  }
  for (const edge of splitEdges) {
    if (edge.category === 'elevator') {
      candidateElevators.add(edge.srcOsmId);
      candidateElevators.add(edge.dstOsmId);
    }
  }

  for (const osmId of candidateElevators) {
    const node = osmNodes.get(osmId);
    if (!node) continue;
    const horiz = horizLayersByOsm.get(osmId);
    const alreadyOnElevated = Boolean(horiz && horiz.has(1));
    const nearElevatedDeck =
      alreadyOnElevated ||
      elevatedCoordsForElevatorCheck.some(
        (el) => haversineMeters(node.lat, node.lon, el.lat, el.lon) <= 35.0
      );
    if (nearElevatedDeck) {
      elevatorOsmIds.add(osmId);
    }
  }

  function getStructureType(osmId, layer) {
    if (layer < 1) return 'ground';
    if (highLineOsm.has(osmId)) return 'highline';
    if (brooklynBridgeOsm.has(osmId)) return 'brooklyn_bridge';
    // For elevated elevators, inherit structure type from nearest elevated deck node within 35m
    const node = osmNodes.get(osmId);
    if (elevatorOsmIds.has(osmId) && node) {
      let bestDist = 35.0;
      let bestType = 'other_bridge';
      for (const el of elevatedCoordsForElevatorCheck) {
        const d = haversineMeters(node.lat, node.lon, el.lat, el.lon);
        if (d <= bestDist) {
          bestDist = d;
          if (highLineOsm.has(el.osmId)) bestType = 'highline';
          else if (brooklynBridgeOsm.has(el.osmId)) bestType = 'brooklyn_bridge';
          else bestType = 'other_bridge';
        }
      }
      return bestType;
    }
    return 'other_bridge';
  }

  // Node registry keyed by `${osmId}:${layer}`
  const graphNodes = new Map();
  function ensureGraphNode(osmId, layer, isVerticalConnector = false) {
    const k = nodeKey(osmId, layer);
    if (!graphNodes.has(k)) {
      const osmNode = osmNodes.get(osmId);
      const structureType = getStructureType(osmId, layer);
      let osmEleM = null;
      if (allowNodeEleTag && osmNode.tags && osmNode.tags.ele !== undefined) {
        const parsedEle = parseFloat(String(osmNode.tags.ele));
        if (Number.isFinite(parsedEle) && parsedEle > -100 && parsedEle < 6000) {
          osmEleM = parsedEle;
        }
      }
      graphNodes.set(k, {
        key: k,
        osmId,
        layer,
        lat: osmNode.lat,
        lon: osmNode.lon,
        landmark: osmNode.landmark,
        isVerticalConnector,
        elevationM: structuralElevation(
          osmNode.lat,
          osmNode.lon,
          layer,
          structureType,
          groundEleFn,
          osmEleM
        ),
        isHorizontalAnchor: false,
      });
    } else if (isVerticalConnector) {
      graphNodes.get(k).isVerticalConnector = true;
    }
    return graphNodes.get(k);
  }

  // Helper to resolve which layer an OSM node gets for a given edge
  function resolveEndpointLayer(osmId, edge) {
    if (elevatorOsmIds.has(osmId)) {
      ensureGraphNode(osmId, 0, true);
      ensureGraphNode(osmId, 1, true);
      if (edge.wayLayer >= 1) return 1;
      if (edge.wayLayer < 0) return -1;
      return 0;
    }

    const horiz = horizLayersByOsm.get(osmId);
    // Brooklyn Bridge approach meeting layer=1 bridge deck resolves to canonical transition node (osm_id, 1)
    if (horiz && horiz.has(1) && horiz.has(0) && bridgeDeckOsm.has(osmId)) {
      return 1;
    }
    // Underpass portal meeting layer=0 street shares canonical node (osm_id, 0)
    if (horiz && horiz.has(0) && horiz.has(-1)) {
      return 0;
    }

    if (
      edge.category === 'stairs' ||
      edge.category === 'ramp' ||
      edge.isVcEdge
    ) {
      if (!horiz || horiz.size === 0) {
        return 0; // Intermediate landing / isolated VC node -> canonical layer 0
      }
      if (horiz.size === 1) {
        return horiz.values().next().value;
      }
      // Touches both 0 and 1 (non-bridge): choose based on edge rawLayer
      return edge.rawLayer >= 1 ? 1 : 0;
    }

    if (edge.category === 'elevator') {
      return edge.wayLayer >= 1 ? 1 : 0;
    }

    return edge.wayLayer;
  }

  // Resolve endpoints for every split edge and populate graphNodes
  for (const edge of splitEdges) {
    const srcLayer = resolveEndpointLayer(edge.srcOsmId, edge);
    const dstLayer = resolveEndpointLayer(edge.dstOsmId, edge);

    if (
      edge.category === 'street' &&
      srcLayer !== dstLayer &&
      (bridgeDeckOsm.has(edge.srcOsmId) || bridgeDeckOsm.has(edge.dstOsmId))
    ) {
      edge.category = 'ramp';
    }

    const isVcWay =
      edge.category === 'stairs' ||
      edge.category === 'ramp' ||
      edge.category === 'elevator' ||
      edge.isVcEdge;

    const srcHoriz = horizLayersByOsm.get(edge.srcOsmId);
    const dstHoriz = horizLayersByOsm.get(edge.dstOsmId);

    const srcIsIntermediateVc =
      isVcWay && (!srcHoriz || srcHoriz.size === 0) && !elevatorOsmIds.has(edge.srcOsmId);
    const dstIsIntermediateVc =
      isVcWay && (!dstHoriz || dstHoriz.size === 0) && !elevatorOsmIds.has(edge.dstOsmId);

    const srcNode = ensureGraphNode(
      edge.srcOsmId,
      srcLayer,
      srcIsIntermediateVc || elevatorOsmIds.has(edge.srcOsmId)
    );
    const dstNode = ensureGraphNode(
      edge.dstOsmId,
      dstLayer,
      dstIsIntermediateVc || elevatorOsmIds.has(edge.dstOsmId)
    );

    if (!isVcWay) {
      srcNode.isHorizontalAnchor = true;
      dstNode.isHorizontalAnchor = true;
    }

    edge.srcKey = srcNode.key;
    edge.dstKey = dstNode.key;
    if (edge.category === 'stairs' || edge.category === 'ramp') {
      edge.edgeLayer = srcLayer >= 1 && dstLayer >= 1 ? 1 : 0;
    } else if (edge.category === 'elevator') {
      edge.edgeLayer = 0;
    } else if (edge.isBrooklynBridgeDeck) {
      edge.edgeLayer = 1;
    } else {
      edge.edgeLayer = edge.wayLayer;
    }
  }

  // Step E.6: Multi-Segment Vertical-Connector Chain BFS Elevation Interpolation
  const vcAdj = new Map();
  for (const edge of splitEdges) {
    if (!edge.isVcEdge) continue;
    if (!vcAdj.has(edge.srcKey)) vcAdj.set(edge.srcKey, []);
    if (!vcAdj.has(edge.dstKey)) vcAdj.set(edge.dstKey, []);
    vcAdj.get(edge.srcKey).push({ to: edge.dstKey, len: edge.lengthM });
    vcAdj.get(edge.dstKey).push({ to: edge.srcKey, len: edge.lengthM });
  }

  const visitedVcIntermediate = new Set();
  for (const [k, node] of graphNodes.entries()) {
    if (node.isHorizontalAnchor || !vcAdj.has(k) || visitedVcIntermediate.has(k)) {
      continue;
    }

    // BFS over intermediate (non-anchor) nodes in this vertical-connector chain
    const intermediateKeys = [];
    const lowAnchors = new Set(); // layer <= 0 anchors
    const highAnchors = new Set(); // layer >= 1 anchors
    const queue = [k];
    visitedVcIntermediate.add(k);

    while (queue.length > 0) {
      const curr = queue.shift();
      intermediateKeys.push(curr);
      const neighbors = vcAdj.get(curr) || [];
      for (const { to } of neighbors) {
        const toNode = graphNodes.get(to);
        if (toNode.isHorizontalAnchor) {
          if (toNode.layer >= 1) highAnchors.add(to);
          else lowAnchors.add(to);
        } else if (!visitedVcIntermediate.has(to)) {
          visitedVcIntermediate.add(to);
          queue.push(to);
        }
      }
    }

    if (lowAnchors.size > 0 && highAnchors.size > 0) {
      const multiSourceDijkstra = (seeds) => {
        const dist = new Map();
        const nearestEle = new Map();
        const pq = [];
        for (const s of seeds) {
          dist.set(s, 0);
          nearestEle.set(s, graphNodes.get(s).elevationM);
          pq.push({ key: s, d: 0 });
        }
        while (pq.length > 0) {
          pq.sort((a, b) => a.d - b.d);
          const { key: u, d } = pq.shift();
          if (d > (dist.get(u) ?? Infinity)) continue;
          if (u !== undefined && graphNodes.get(u).isHorizontalAnchor && d > 0) continue;
          for (const { to, len } of vcAdj.get(u) || []) {
            const nd = d + len;
            if (nd < (dist.get(to) ?? Infinity)) {
              dist.set(to, nd);
              nearestEle.set(to, nearestEle.get(u));
              if (!graphNodes.get(to).isHorizontalAnchor) {
                pq.push({ key: to, d: nd });
              }
            }
          }
        }
        return { dist, nearestEle };
      };

      const fromLow = multiSourceDijkstra(lowAnchors);
      const fromHigh = multiSourceDijkstra(highAnchors);

      for (const ik of intermediateKeys) {
        const dLow = fromLow.dist.get(ik);
        const dHigh = fromHigh.dist.get(ik);
        if (Number.isFinite(dLow) && Number.isFinite(dHigh)) {
          const eleLow = fromLow.nearestEle.get(ik);
          const eleHigh = fromHigh.nearestEle.get(ik);
          const ratio = dLow / Math.max(dLow + dHigh, 0.001);
          graphNodes.get(ik).elevationM = eleLow + ratio * (eleHigh - eleLow);
        }
      }
    } else if (highAnchors.size > 0 && lowAnchors.size === 0) {
      const sampleHighEle = graphNodes.get(highAnchors.values().next().value).elevationM;
      for (const ik of intermediateKeys) {
        graphNodes.get(ik).elevationM = sampleHighEle;
      }
    } else {
      for (const ik of intermediateKeys) {
        const n = graphNodes.get(ik);
        n.elevationM = groundEle(n.lat, n.lon);
      }
    }
  }

  // Step F (part 1): Elevator shaft node creation & vertical shaft edges (only for valid elevated elevators)
  const elevatorShaftEdges = [];
  for (const osmId of elevatorOsmIds) {
    const n0 = ensureGraphNode(osmId, 0, true);
    const n1 = ensureGraphNode(osmId, 1, true);
    const eleDiff = Math.abs(n1.elevationM - n0.elevationM);
    elevatorShaftEdges.push({
      wayId: null,
      srcKey: n0.key,
      dstKey: n1.key,
      coords: [
        [n0.lon, n0.lat],
        [n1.lon, n1.lat],
      ],
      lengthM: eleDiff,
      name: osmNodes.get(osmId)?.tags?.name || 'Elevator',
      highway: 'elevator',
      category: 'elevator',
      edgeLayer: 0,
      incline: null,
      onewayFoot: false,
      landmark: n0.landmark,
      cost: 15.0,
      reverseCost: 15.0,
    });
  }

  // Finalize edge elevations and calibrated 3D costs (Step G)
  const finalEdges = [];
  for (const edge of splitEdges) {
    const srcNode = graphNodes.get(edge.srcKey);
    const dstNode = graphNodes.get(edge.dstKey);
    const eleStartM = srcNode.elevationM;
    const eleEndM = dstNode.elevationM;
    const cost = computeEdgeCost(edge.category, edge.lengthM, eleStartM, eleEndM);
    const reverseCost = edge.onewayFoot ? -1 : cost;
    finalEdges.push({
      wayId: edge.wayId,
      srcKey: edge.srcKey,
      dstKey: edge.dstKey,
      coords: edge.coords,
      lengthM: edge.lengthM,
      name: edge.name,
      highway: edge.highway,
      category: edge.category,
      edgeLayer: edge.edgeLayer,
      incline: edge.incline,
      landmark: edge.landmark,
      eleStartM,
      eleEndM,
      cost,
      reverseCost,
    });
  }

  for (const sEdge of elevatorShaftEdges) {
    const srcNode = graphNodes.get(sEdge.srcKey);
    const dstNode = graphNodes.get(sEdge.dstKey);
    finalEdges.push({
      ...sEdge,
      eleStartM: srcNode.elevationM,
      eleEndM: dstNode.elevationM,
    });
  }

  return { graphNodes, finalEdges, elevatorOsmIds };
}

async function insertNodesBatched(client, graphNodes) {
  const nodeList = Array.from(graphNodes.values());
  const keyToDbId = new Map();
  const BATCH_SIZE = 500;

  for (let i = 0; i < nodeList.length; i += BATCH_SIZE) {
    const batch = nodeList.slice(i, i + BATCH_SIZE);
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

    const sql = `
      INSERT INTO nodes (osm_id, layer, elevation_m, is_vertical_connector, landmark, geom)
      VALUES ${values.join(', ')}
      RETURNING id, osm_id, layer;
    `;
    const res = await client.query(sql, params);
    for (const row of res.rows) {
      keyToDbId.set(nodeKey(row.osm_id, row.layer), Number(row.id));
    }
  }

  return keyToDbId;
}

async function insertEdges3dBatched(client, finalEdges, keyToDbId) {
  const BATCH_SIZE = 400;

  for (let i = 0; i < finalEdges.length; i += BATCH_SIZE) {
    const batch = finalEdges.slice(i, i + BATCH_SIZE);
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

    const sql = `
      INSERT INTO edges_3d (
        osm_way_id, source, target, name, highway, category, layer,
        incline, length_m, cost, reverse_cost, ele_start_m, ele_end_m, landmark, geom
      )
      VALUES ${values.join(', ')};
    `;
    await client.query(sql, params);
  }
}

export async function linkStandaloneElevators(client, elevatorOsmIds, keyToDbId) {
  if (elevatorOsmIds.size === 0) return 0;

  let attachedCount = 0;
  for (const osmId of elevatorOsmIds) {
    const id0 = keyToDbId.get(nodeKey(osmId, 0));
    const id1 = keyToDbId.get(nodeKey(osmId, 1));

    if (id0) {
      const deg0Res = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM edges_3d WHERE (source = $1 OR target = $1) AND category <> 'elevator'`,
        [id0]
      );
      if (deg0Res.rows[0].cnt === 0) {
        const attach0 = await client.query(
          `
          INSERT INTO edges_3d (
            osm_way_id, source, target, name, highway, category, layer,
            incline, length_m, cost, reverse_cost, ele_start_m, ele_end_m, landmark, geom
          )
          SELECT
            NULL,
            e_node.id,
            s_node.id,
            'Elevator Street Access',
            'footway',
            'street',
            0,
            NULL,
            GREATEST(ST_Distance(e_node.geom::geography, s_node.geom::geography), 1.0),
            GREATEST(ST_Distance(e_node.geom::geography, s_node.geom::geography), 1.0),
            GREATEST(ST_Distance(e_node.geom::geography, s_node.geom::geography), 1.0),
            e_node.elevation_m,
            s_node.elevation_m,
            e_node.landmark,
            ST_MakeLine(e_node.geom, s_node.geom)
          FROM nodes e_node
          CROSS JOIN LATERAL (
            SELECT n.id, n.geom, n.elevation_m
            FROM nodes n
            WHERE n.layer = 0
              AND n.id <> e_node.id
              AND ST_DWithin(e_node.geom::geography, n.geom::geography, 35.0)
              AND EXISTS (
                SELECT 1 FROM edges_3d ex
                WHERE (ex.source = n.id OR ex.target = n.id)
                  AND ex.category <> 'elevator'
              )
            ORDER BY n.is_vertical_connector ASC, ST_Distance(e_node.geom::geography, n.geom::geography) ASC
            LIMIT 1
          ) s_node
          WHERE e_node.id = $1
          RETURNING id;
          `,
          [id0]
        );
        attachedCount += attach0.rowCount;
      }
    }

    if (id1) {
      const deg1Res = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM edges_3d WHERE (source = $1 OR target = $1) AND category <> 'elevator'`,
        [id1]
      );
      if (deg1Res.rows[0].cnt === 0) {
        const attach1 = await client.query(
          `
          INSERT INTO edges_3d (
            osm_way_id, source, target, name, highway, category, layer,
            incline, length_m, cost, reverse_cost, ele_start_m, ele_end_m, landmark, geom
          )
          SELECT
            NULL,
            e_node.id,
            el_node.id,
            'Elevator Elevated Access',
            'footway',
            CASE WHEN e_node.landmark = 'brooklyn_bridge' THEN 'bridge' ELSE 'elevated-path' END,
            1,
            NULL,
            GREATEST(ST_Distance(e_node.geom::geography, el_node.geom::geography), 1.0),
            GREATEST(ST_Distance(e_node.geom::geography, el_node.geom::geography), 1.0) * 0.72,
            GREATEST(ST_Distance(e_node.geom::geography, el_node.geom::geography), 1.0) * 0.72,
            e_node.elevation_m,
            el_node.elevation_m,
            e_node.landmark,
            ST_MakeLine(e_node.geom, el_node.geom)
          FROM nodes e_node
          CROSS JOIN LATERAL (
            SELECT n.id, n.geom, n.elevation_m
            FROM nodes n
            WHERE n.layer >= 1
              AND n.id <> e_node.id
              AND ST_DWithin(e_node.geom::geography, n.geom::geography, 35.0)
              AND EXISTS (
                SELECT 1 FROM edges_3d ex
                WHERE (ex.source = n.id OR ex.target = n.id)
                  AND ex.category IN ('elevated-path', 'bridge')
              )
            ORDER BY n.is_vertical_connector ASC, ST_Distance(e_node.geom::geography, n.geom::geography) ASC
            LIMIT 1
          ) el_node
          WHERE e_node.id = $1
          RETURNING id;
          `,
          [id1]
        );
        attachedCount += attach1.rowCount;
      }
    }
  }

  return attachedCount;
}

export async function populateEdges2d(client, scopedEdgeIds = null) {
  const hasScope = Array.isArray(scopedEdgeIds);
  if (hasScope && scopedEdgeIds.length === 0) return 0;

  // Step H.1: Copy real OSM edges into edges_2d with flattened 5.0m elevation & unit-length costs
  if (hasScope) {
    await client.query(
      `
      INSERT INTO edges_2d (
        osm_way_id, source, target, name, highway, category, layer,
        incline, length_m, cost, reverse_cost, ele_start_m, ele_end_m,
        is_false_2d_link, landmark, geom
      )
      SELECT
        osm_way_id, source, target, name, highway, category, layer,
        incline, length_m,
        length_m AS cost,
        CASE WHEN reverse_cost < 0 THEN -1 ELSE length_m END AS reverse_cost,
        5.0 AS ele_start_m,
        5.0 AS ele_end_m,
        FALSE AS is_false_2d_link,
        landmark,
        geom
      FROM edges_3d
      WHERE id = ANY($1::bigint[]);
      `,
      [scopedEdgeIds]
    );
  } else {
    await client.query(`
      INSERT INTO edges_2d (
        osm_way_id, source, target, name, highway, category, layer,
        incline, length_m, cost, reverse_cost, ele_start_m, ele_end_m,
        is_false_2d_link, landmark, geom
      )
      SELECT
        osm_way_id,
        source,
        target,
        name,
        highway,
        category,
        layer,
        incline,
        length_m,
        length_m AS cost,
        CASE WHEN reverse_cost < 0 THEN -1 ELSE length_m END AS reverse_cost,
        5.0 AS ele_start_m,
        5.0 AS ele_end_m,
        FALSE AS is_false_2d_link,
        landmark,
        geom
      FROM edges_3d;
    `);
  }

  // Step H.2: Insert synthetic false-crossing links (Rule H2a: 10m node-to-node + Rule H2b: edge crossing / 8m edge proximity)
  const edgeScopeFilter1 = hasScope ? 'AND e1.id = ANY($1::bigint[])' : '';
  const edgeScopeFilterElev = hasScope ? 'AND e_elev.id = ANY($1::bigint[])' : '';
  const sql = `
    WITH h2a_pairs AS (
      SELECT
        n1.id AS elev_id,
        n2.id AS street_id
      FROM nodes n1
      CROSS JOIN LATERAL (
        SELECT n2.id
        FROM nodes n2
        WHERE n2.layer = 0
          AND n2.id <> n1.id
          AND ST_DWithin(n1.geom::geography, n2.geom::geography, 10.0)
          AND EXISTS (
            SELECT 1 FROM edges_3d e2
            WHERE (e2.source = n2.id OR e2.target = n2.id)
              AND e2.category IN ('street', 'underpass')
          )
          AND NOT EXISTS (
            SELECT 1 FROM edges_3d ex
            WHERE (ex.source = n1.id AND ex.target = n2.id)
               OR (ex.source = n2.id AND ex.target = n1.id)
          )
        ORDER BY ST_Distance(n1.geom::geography, n2.geom::geography) ASC
        LIMIT 1
      ) n2
      WHERE n1.layer >= 1
        AND EXISTS (
          SELECT 1 FROM edges_3d e1
          WHERE (e1.source = n1.id OR e1.target = n1.id)
            AND e1.category IN ('elevated-path', 'bridge')
            ${edgeScopeFilter1}
        )
    ),
    h2b_pairs AS (
      SELECT
        best_pair.elev_id,
        best_pair.street_id
      FROM edges_3d e_elev
      JOIN edges_3d e_street
        ON e_elev.layer >= 1
       ${edgeScopeFilterElev}
       AND e_elev.category IN ('elevated-path', 'bridge')
       AND e_street.layer = 0
       AND e_street.category IN ('street', 'underpass')
       AND e_elev.source NOT IN (e_street.source, e_street.target)
       AND e_elev.target NOT IN (e_street.source, e_street.target)
       AND (
         ST_Intersects(e_elev.geom, e_street.geom)
         OR ST_DWithin(e_elev.geom::geography, e_street.geom::geography, 8.0)
       )
       AND NOT EXISTS (
         SELECT 1 FROM edges_3d ex
         WHERE (ex.source IN (e_elev.source, e_elev.target) AND ex.target IN (e_street.source, e_street.target))
            OR (ex.target IN (e_elev.source, e_elev.target) AND ex.source IN (e_street.source, e_street.target))
       )
      CROSS JOIN LATERAL (
        SELECT cand.elev_id, cand.street_id
        FROM (
          VALUES
            (e_elev.source, e_street.source),
            (e_elev.source, e_street.target),
            (e_elev.target, e_street.source),
            (e_elev.target, e_street.target)
        ) AS cand(elev_id, street_id)
        JOIN nodes ne ON ne.id = cand.elev_id
        JOIN nodes ns ON ns.id = cand.street_id
        WHERE ne.layer >= 1 AND ns.layer = 0
        ORDER BY ST_Distance(ne.geom::geography, ns.geom::geography) ASC
        LIMIT 1
      ) best_pair
    ),
    combined_pairs AS (
      SELECT DISTINCT
        LEAST(elev_id, street_id) AS node_a,
        GREATEST(elev_id, street_id) AS node_b
      FROM (
        SELECT elev_id, street_id FROM h2a_pairs
        UNION ALL
        SELECT elev_id, street_id FROM h2b_pairs
      ) raw_pairs
    )
    INSERT INTO edges_2d (
      osm_way_id, source, target, name, highway, category, layer,
      incline, length_m, cost, reverse_cost, ele_start_m, ele_end_m,
      is_false_2d_link, landmark, geom
    )
    SELECT
      NULL,
      n1.id,
      n2.id,
      'Synthetic 2D Crossing (Grade-Separated Gap)',
      'synthetic_2d_crossing',
      'street',
      0,
      NULL,
      GREATEST(ST_Distance(n1.geom::geography, n2.geom::geography), 1.0) AS length_m,
      GREATEST(ST_Distance(n1.geom::geography, n2.geom::geography), 1.0) AS cost,
      GREATEST(ST_Distance(n1.geom::geography, n2.geom::geography), 1.0) AS reverse_cost,
      5.0,
      5.0,
      TRUE,
      COALESCE(n1.landmark, n2.landmark),
      ST_MakeLine(n1.geom, n2.geom)
    FROM combined_pairs cp
    JOIN nodes n1 ON n1.id = cp.node_a
    JOIN nodes n2 ON n2.id = cp.node_b
    RETURNING id;
  `;
  const falseLinksRes = hasScope
    ? await client.query(sql, [scopedEdgeIds])
    : await client.query(sql);

  return falseLinksRes.rowCount;
}

export async function seedDatabaseIfEmpty() {
  const { rows } = await query('SELECT COUNT(*)::int AS cnt FROM edges_3d;');
  if (rows[0].cnt > 0) {
    const counts = await query(`
      SELECT
        (SELECT COUNT(*)::int FROM nodes) AS nodes,
        (SELECT COUNT(*)::int FROM edges_3d) AS edges_3d,
        (SELECT COUNT(*)::int FROM edges_2d) AS edges_2d,
        (SELECT COUNT(*)::int FROM edges_2d WHERE is_false_2d_link = TRUE) AS false_2d_links;
    `);
    const c = counts.rows[0];
    console.log(
      `[ingest] Database already seeded (nodes=${c.nodes}, edges_3d=${c.edges_3d}, edges_2d=${c.edges_2d}, false_2d_links=${c.false_2d_links}). Skipping.`
    );
    return;
  }

  const dataDir = process.env.DATA_DIR || DEFAULT_DATA_DIR;
  console.log(`[ingest] Seeding database from OSM snapshots in ${dataDir}...`);

  const { osmNodes, osmWays } = await loadOsmDatasets(dataDir);
  const { graphNodes, finalEdges, elevatorOsmIds } = buildGraphFromOsm(
    osmNodes,
    osmWays
  );

  const client = await getClient();
  try {
    await client.query('BEGIN');

    const keyToDbId = await insertNodesBatched(client, graphNodes);
    await insertEdges3dBatched(client, finalEdges, keyToDbId);
    const attachedElevEdges = await linkStandaloneElevators(
      client,
      elevatorOsmIds,
      keyToDbId
    );
    const false2dCount = await populateEdges2d(client);

    await client.query('COMMIT');

    console.log(
      `[ingest] Seeded nodes=${graphNodes.size}, edges_3d=${finalEdges.length + attachedElevEdges} (elevator_links=${attachedElevEdges}), false_2d_links=${false2dCount}`
    );
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[ingest] Seeding failed, rolled back transaction:', err.message);
    throw err;
  } finally {
    client.release();
  }
}
