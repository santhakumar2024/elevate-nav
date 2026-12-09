import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../../data');

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Fast grid spatial index for ~10m-1000m proximity lookups
const CELL_DEG = 0.001; // ~111m
function cellKey(lat, lon) {
  return `${Math.floor(lat / CELL_DEG)}:${Math.floor(lon / CELL_DEG)}`;
}

class MinHeap {
  constructor() {
    this.items = [];
  }
  get size() {
    return this.items.length;
  }
  push(item) {
    this.items.push(item);
    let idx = this.items.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.items[parent].cost <= this.items[idx].cost) break;
      [this.items[parent], this.items[idx]] = [this.items[idx], this.items[parent]];
      idx = parent;
    }
  }
  pop() {
    if (this.items.length === 0) return null;
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0) {
      this.items[0] = last;
      let idx = 0;
      const len = this.items.length;
      while (true) {
        let smallest = idx;
        const left = idx * 2 + 1;
        const right = idx * 2 + 2;
        if (left < len && this.items[left].cost < this.items[smallest].cost) smallest = left;
        if (right < len && this.items[right].cost < this.items[smallest].cost) smallest = right;
        if (smallest === idx) break;
        [this.items[idx], this.items[smallest]] = [this.items[smallest], this.items[idx]];
        idx = smallest;
      }
    }
    return top;
  }
}

const state = {
  seeded: false,
  nodesById: new Map(),
  allNodes: [],
  nodeGrid: new Map(),
  edges3dById: new Map(),
  edges2dById: new Map(),
  deg3d: new Set(),
  deg2d: new Set(),
  adj3d: new Map(),
  adj2d: new Map(),
  rawStats: {
    osmWays: [],
    osmNodes: new Map(),
    graphNodes: null,
    finalEdges: null,
  },
};

function addGridNode(node) {
  const k = cellKey(node.lat, node.lng);
  if (!state.nodeGrid.has(k)) state.nodeGrid.set(k, []);
  state.nodeGrid.get(k).push(node);
}

function findNodesNear(lat, lng, radiusM) {
  const cellSpan = Math.ceil(radiusM / 80) + 1;
  const cLat = Math.floor(lat / CELL_DEG);
  const cLng = Math.floor(lng / CELL_DEG);
  const matches = [];
  for (let dLat = -cellSpan; dLat <= cellSpan; dLat++) {
    for (let dLng = -cellSpan; dLng <= cellSpan; dLng++) {
      const bucket = state.nodeGrid.get(`${cLat + dLat}:${cLng + dLng}`);
      if (!bucket) continue;
      for (const n of bucket) {
        const d = haversineMeters(lat, lng, n.lat, n.lng);
        if (d <= radiusM) {
          matches.push({ node: n, distance_m: d });
        }
      }
    }
  }
  return matches;
}

function addAdj(adj, from, to, edgeId, cost) {
  if (!adj.has(from)) adj.set(from, []);
  adj.get(from).push({ to, edgeId, cost });
}

function registerEdge(targetMap, adj, degSet, edge) {
  targetMap.set(edge.id, edge);
  degSet.add(edge.source);
  degSet.add(edge.target);
  if (edge.cost >= 0) addAdj(adj, edge.source, edge.target, edge.id, edge.cost);
  if (edge.reverse_cost >= 0) addAdj(adj, edge.target, edge.source, edge.id, edge.reverse_cost);
}

function runDijkstraInMemory(modeTable, sourceId, targetId) {
  const adj = modeTable === 'edges_2d' ? state.adj2d : state.adj3d;
  const edgesMap = modeTable === 'edges_2d' ? state.edges2dById : state.edges3dById;

  const dist = new Map([[sourceId, 0]]);
  const prev = new Map(); // nodeId -> { fromNode, edgeId, stepCost }
  const heap = new MinHeap();
  heap.push({ node: sourceId, cost: 0 });

  while (heap.size > 0) {
    const cur = heap.pop();
    if (cur.cost > (dist.get(cur.node) ?? Infinity)) continue;
    if (cur.node === targetId) break;
    const neighbors = adj.get(cur.node);
    if (!neighbors) continue;
    for (const next of neighbors) {
      const alt = cur.cost + next.cost;
      if (alt < (dist.get(next.to) ?? Infinity)) {
        dist.set(next.to, alt);
        prev.set(next.to, { fromNode: cur.node, edgeId: next.edgeId, stepCost: next.cost });
        heap.push({ node: next.to, cost: alt });
      }
    }
  }

  if (!prev.has(targetId) && sourceId !== targetId) return [];

  const pathSteps = [];
  let cursor = targetId;
  while (cursor !== sourceId) {
    const step = prev.get(cursor);
    if (!step) break;
    pathSteps.push({ node: step.fromNode, edgeId: step.edgeId, stepCost: step.stepCost });
    cursor = step.fromNode;
  }
  pathSteps.reverse();

  return pathSteps.map((st, idx) => {
    const e = edgesMap.get(st.edgeId);
    const forward = st.node === e.source;
    const coords = forward ? e.coords : [...e.coords].reverse();
    return {
      seq: idx + 1,
      path_seq: idx + 1,
      node: st.node,
      edge: e.id,
      step_cost: st.stepCost,
      edge_id: e.id,
      osm_way_id: e.osm_way_id,
      source: e.source,
      target: e.target,
      name: e.name,
      highway: e.highway,
      category: e.category,
      layer: e.layer,
      incline: e.incline,
      length_m: e.length_m,
      ele_start_m: forward ? e.ele_start_m : e.ele_end_m,
      ele_end_m: forward ? e.ele_end_m : e.ele_start_m,
      is_false_2d_link: e.is_false_2d_link,
      landmark: e.landmark,
      geojson: { type: 'LineString', coordinates: coords },
    };
  });
}

export async function ensureSeeded(buildGraphFromOsm) {
  if (state.seeded) return state;

  const files = [
    { filename: 'highline.json', landmark: 'highline' },
    { filename: 'brooklyn_bridge.json', landmark: 'brooklyn_bridge' },
  ];

  const osmNodes = new Map();
  const osmWays = [];

  for (const spec of files) {
    const raw = await readFile(path.join(DATA_DIR, spec.filename), 'utf8');
    const data = JSON.parse(raw);
    for (const el of data.elements || []) {
      if (el.type === 'node') {
        if (!osmNodes.has(el.id)) {
          osmNodes.set(el.id, {
            id: el.id,
            lat: el.lat,
            lon: el.lon,
            tags: el.tags || {},
            landmark: spec.landmark,
          });
        }
      } else if (el.type === 'way' && Array.isArray(el.nodes) && el.nodes.length >= 2) {
        osmWays.push({
          id: el.id,
          nodes: el.nodes,
          tags: el.tags || {},
          landmark: spec.landmark,
        });
      }
    }
  }

  const { graphNodes, finalEdges, elevatorOsmIds } = buildGraphFromOsm(osmNodes, osmWays);
  state.rawStats = { osmNodes, osmWays, graphNodes, finalEdges };

  let nextNodeId = 1;
  const keyToDbId = new Map();
  for (const [k, gn] of graphNodes.entries()) {
    const id = nextNodeId++;
    const nodeObj = {
      id,
      osm_id: gn.osmId,
      layer: gn.layer,
      elevation_m: gn.elevationM,
      is_vertical_connector: gn.isVerticalConnector,
      landmark: gn.landmark,
      lat: gn.lat,
      lng: gn.lon,
    };
    keyToDbId.set(k, id);
    state.nodesById.set(id, nodeObj);
    state.allNodes.push(nodeObj);
    addGridNode(nodeObj);
  }

  let nextEdge3dId = 1;
  for (const e of finalEdges) {
    const source = keyToDbId.get(e.srcKey);
    const target = keyToDbId.get(e.dstKey);
    if (!source || !target || source === target) continue;
    registerEdge(state.edges3dById, state.adj3d, state.deg3d, {
      id: nextEdge3dId++,
      osm_way_id: e.wayId,
      source,
      target,
      name: e.name,
      highway: e.highway,
      category: e.category,
      layer: e.edgeLayer,
      incline: e.incline,
      length_m: e.lengthM,
      cost: e.cost,
      reverse_cost: e.reverseCost,
      ele_start_m: e.eleStartM,
      ele_end_m: e.eleEndM,
      is_false_2d_link: false,
      landmark: e.landmark,
      coords: e.coords,
    });
  }

  // Attach isolated elevator ends (matching attachIsolatedElevators in ingest.js)
  for (const osmId of elevatorOsmIds) {
    const id0 = keyToDbId.get(`${osmId}:0`);
    const id1 = keyToDbId.get(`${osmId}:1`);

    if (id0) {
      const hasNonElev0 = (state.adj3d.get(id0) || []).some(
        (x) => state.edges3dById.get(x.edgeId)?.category !== 'elevator'
      );
      if (!hasNonElev0) {
        const eNode = state.nodesById.get(id0);
        const candidates = findNodesNear(eNode.lat, eNode.lng, 35.0)
          .filter((m) => m.node.layer === 0 && m.node.id !== id0 && state.deg3d.has(m.node.id))
          .sort((a, b) => Number(a.node.is_vertical_connector) - Number(b.node.is_vertical_connector) || a.distance_m - b.distance_m);
        if (candidates[0]) {
          const s = candidates[0].node;
          const dist = Math.max(candidates[0].distance_m, 1.0);
          registerEdge(state.edges3dById, state.adj3d, state.deg3d, {
            id: nextEdge3dId++,
            osm_way_id: null,
            source: eNode.id,
            target: s.id,
            name: 'Elevator Street Access',
            highway: 'footway',
            category: 'street',
            layer: 0,
            incline: null,
            length_m: dist,
            cost: dist,
            reverse_cost: dist,
            ele_start_m: eNode.elevation_m,
            ele_end_m: s.elevation_m,
            is_false_2d_link: false,
            landmark: eNode.landmark,
            coords: [
              [eNode.lng, eNode.lat],
              [s.lng, s.lat],
            ],
          });
        }
      }
    }

    if (id1) {
      const hasNonElev1 = (state.adj3d.get(id1) || []).some(
        (x) => state.edges3dById.get(x.edgeId)?.category !== 'elevator'
      );
      if (!hasNonElev1) {
        const eNode = state.nodesById.get(id1);
        const candidates = findNodesNear(eNode.lat, eNode.lng, 35.0)
          .filter((m) => {
            if (m.node.layer < 1 || m.node.id === id1) return false;
            return (state.adj3d.get(m.node.id) || []).some((x) => {
              const cat = state.edges3dById.get(x.edgeId)?.category;
              return cat === 'elevated-path' || cat === 'bridge';
            });
          })
          .sort((a, b) => a.distance_m - b.distance_m);
        if (candidates[0]) {
          const el = candidates[0].node;
          const dist = Math.max(candidates[0].distance_m, 1.0);
          registerEdge(state.edges3dById, state.adj3d, state.deg3d, {
            id: nextEdge3dId++,
            osm_way_id: null,
            source: eNode.id,
            target: el.id,
            name: 'Elevator Elevated Access',
            highway: 'footway',
            category: eNode.landmark === 'brooklyn_bridge' ? 'bridge' : 'elevated-path',
            layer: 1,
            incline: null,
            length_m: dist,
            cost: dist * 0.72,
            reverse_cost: dist * 0.72,
            ele_start_m: eNode.elevation_m,
            ele_end_m: el.elevation_m,
            is_false_2d_link: false,
            landmark: eNode.landmark,
            coords: [
              [eNode.lng, eNode.lat],
              [el.lng, el.lat],
            ],
          });
        }
      }
    }
  }

  // Populate edges_2d: flattened copy + synthetic Rule H2a 10m false-2D links
  let nextEdge2dId = 1;
  for (const e of state.edges3dById.values()) {
    registerEdge(state.edges2dById, state.adj2d, state.deg2d, {
      ...e,
      id: nextEdge2dId++,
      cost: e.length_m,
      reverse_cost: e.reverse_cost < 0 ? -1 : e.length_m,
      ele_start_m: 5.0,
      ele_end_m: 5.0,
      is_false_2d_link: false,
    });
  }

  // False 2D crossing links between elevated nodes (layer >= 1) and ground nodes (layer <= 0) within 10m
  const seenPairs = new Set();
  for (const n1 of state.allNodes) {
    if (n1.layer < 1 || !state.deg3d.has(n1.id)) continue;
    const nearby = findNodesNear(n1.lat, n1.lng, 10.0);
    for (const m of nearby) {
      const n2 = m.node;
      if (n2.layer > 0 || !state.deg3d.has(n2.id)) continue;
      if (n1.osm_id === n2.osm_id) continue;
      const pairKey = `${n1.id}:${n2.id}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      const dist = Math.max(m.distance_m, 1.0);
      registerEdge(state.edges2dById, state.adj2d, state.deg2d, {
        id: nextEdge2dId++,
        osm_way_id: null,
        source: n1.id,
        target: n2.id,
        name: 'Simulated 2D Grade-Crossing',
        highway: 'footway',
        category: 'street',
        layer: 0,
        incline: null,
        length_m: dist,
        cost: dist,
        reverse_cost: dist,
        ele_start_m: 5.0,
        ele_end_m: 5.0,
        is_false_2d_link: true,
        landmark: n1.landmark || n2.landmark,
        coords: [
          [n1.lng, n1.lat],
          [n2.lng, n2.lat],
        ],
      });
    }
  }

  state.seeded = true;
  return state;
}

export function getGraphState() {
  return state;
}

export async function query(sql, params = []) {
  const s = String(sql);

  if (s.includes('FROM pgr_dijkstra')) {
    const modeTable = s.includes('edges_2d') ? 'edges_2d' : 'edges_3d';
    const [srcId, dstId] = params;
    return { rows: runDijkstraInMemory(modeTable, Number(srcId), Number(dstId)) };
  }

  if (s.includes('FROM edges_2d')) {
    const [lat, lng, radiusM, limit] = params;
    const rows = findNodesNear(Number(lat), Number(lng), Number(radiusM))
      .filter((m) => state.deg2d.has(m.node.id))
      .sort((a, b) => a.distance_m - b.distance_m)
      .slice(0, Number(limit))
      .map((m) => ({ ...m.node, distance_m: m.distance_m }));
    return { rows };
  }

  if (s.includes('WHERE n.layer = $3::int')) {
    const [lat, lng, layer, radiusM, limit] = params;
    const rows = findNodesNear(Number(lat), Number(lng), Number(radiusM))
      .filter((m) => m.node.layer === Number(layer) && state.deg3d.has(m.node.id))
      .sort((a, b) => a.distance_m - b.distance_m)
      .slice(0, Number(limit))
      .map((m) => ({ ...m.node, distance_m: m.distance_m }));
    return { rows };
  }

  if (s.includes('WHERE n.layer >= 1')) {
    const [lat, lng, radiusM, limit] = params;
    const rows = findNodesNear(Number(lat), Number(lng), Number(radiusM))
      .filter((m) => m.node.layer >= 1 && state.deg3d.has(m.node.id))
      .sort((a, b) => a.distance_m - b.distance_m)
      .slice(0, Number(limit))
      .map((m) => ({ ...m.node, distance_m: m.distance_m }));
    return { rows };
  }

  if (s.includes('ORDER BY (CASE WHEN n.layer = 0 THEN 0 ELSE 1 END)')) {
    const [lat, lng, radiusM, limit] = params;
    const rows = findNodesNear(Number(lat), Number(lng), Number(radiusM))
      .filter((m) => state.deg3d.has(m.node.id))
      .sort(
        (a, b) =>
          (a.node.layer === 0 ? 0 : 1) - (b.node.layer === 0 ? 0 : 1) ||
          a.distance_m - b.distance_m
      )
      .slice(0, Number(limit))
      .map((m) => ({ ...m.node, distance_m: m.distance_m }));
    return { rows };
  }

  return { rows: [] };
}

export async function getClient() {
  return { query, release() {} };
}

export async function waitForDb() {
  return true;
}

export const pool = { query };
