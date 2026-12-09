# JAUNT // ELEVATION ROUTER (`elevate-nav`)

An elevation and layer aware pedestrian routing workbench comparing 3D multi-level routing against flattened 2D planar routing across two New York City landmarks: the High Line (elevated viaduct park in Chelsea) and the Brooklyn Bridge (East River pedestrian promenade).

Standard 2D routing engines flatten overpasses, viaducts, and street grids onto one plane. That causes routes to snap onto the wrong vertical level, jump off elevated decks onto cross streets without stairs, and omit climb or descent instructions. `elevate-nav` stores vertical topology explicitly in PostGIS/pgRouting and displays route divergences, elevation profiles, and turn-by-turn cues side by side.

## Architecture overview

`elevate-nav` uses a hybrid setup: a Node.js OSM ingestion step builds both a 3D multi-layer graph and a flattened 2D baseline graph inside PostgreSQL/PostGIS + pgRouting, and a Node.js postprocessing step generates elevation profiles, merged segments, and navigation cues for the React + Vite workbench.

```text
  OSM Extracts (data/)
  ├── highline.json         (10,070 elements: 2,318 ways, 7,752 nodes)
  └── brooklyn_bridge.json  (20,430 elements: 4,727 ways, 15,703 nodes)
           │
           ▼
  [ api/src/ingest.js ]  (Auto-seeded on API startup if DB is empty)
  ├── Pass 1: Walkability filter, tag normalization & structure matching
  ├── Pass 2a/2b/2c: Promenade connectors, ramps & mid-stair landing detection
  ├── Vertex splitting on elevated-path / bridge / stairs / ramp ways
  ├── Multi-source BFS interpolation across vertical-connector chains
  ├── Standalone elevator filtering & shaft edge synthesis (L0 <-> L1)
  └── Synthetic false-2D link detection (Rules H2a <=10m node, H2b <=8m/intersect)
           │
           ▼
  [ PostgreSQL 17 + PostGIS + pgRouting ]  (db:5432)
  ├── nodes     (keyed by (osm_id, layer), structural elevation_m)
  ├── edges_3d  (layer-isolated graph, calibrated 3D traversal costs)
  └── edges_2d  (flattened 5.0m elevation, unit-length cost, is_false_2d_link)
           │
           ▼
  [ Express API + Postprocessing ]  (api:4000)
  ├── router.js       (layer-aware snapping, strictLayer option & pgr_dijkstra)
  ├── postprocess.js  (segment merging, walkingTime_s, elevationProfile, cues, GeoJSON)
  ├── pois.js         (2D proximity vs. 3D elevation-aware POI comparison)
  └── index.js        (/api/health, /api/scenarios, /api/pois, /api/route, /api/compare)
           │
           ▼
  [ React + Vite Cartographic Workbench ]  (web:5173)
  ├── Leaflet map (OSM basemap, 3D category polylines, 2D dashed baseline, hazard pins)
  ├── Recharts elevation cross-section (proportional distance axis + map hover sync)
  └── Architectural control rail, cues drawer, and GeoJSON export
```

## Quick start (Docker Compose)

You need Docker with `docker compose` and free local ports `5173`, `4000`, and `5432`.

```bash
docker compose up --build
```

This starts three services:
- Cartographic workbench (`web`): `http://localhost:5173`
- Routing API (`api`): `http://localhost:4000`
- PostgreSQL / PostGIS / pgRouting (`db`): `localhost:5432` (`jaunt_routing`, user `jaunt`, password `jaunt_secret`)

On an empty Postgres volume, `api` waits for `db` health, ingests `data/highline.json` and `data/brooklyn_bridge.json`, builds `nodes`, `edges_3d`, and `edges_2d`, and listens on port `4000`. The frontend polls `GET /api/health` every `2000ms` until the API transitions from `Offline` to `Connected`.

If your Docker daemon builds behind a proxy, pass `HTTP_PROXY` and `HTTPS_PROXY` build arguments or configure Docker's proxy settings so `apk` and `npm install` inside `api/Dockerfile` and `web/Dockerfile` can reach the npm registry. Keep `NO_PROXY=localhost,127.0.0.1,db,api` set so container-to-container and browser-to-localhost traffic stays direct.

To wipe the database volume and re-run ingestion:

```bash
docker compose down -v && docker compose up --build
```

## API reference

Base URL: `http://localhost:4000`

### 1. `GET /api/health`

Returns database connectivity and live graph counts, or `503` if PostgreSQL is unreachable.

```bash
curl -s http://localhost:4000/api/health
```

Example response (`200 OK`):
```json
{
  "status": "ok",
  "db": "connected",
  "nodes": 12345,
  "edges_3d": 12345,
  "edges_2d": 12345,
  "false_2d_links": 123
}
```
Exact integer counts reflect the live PostgreSQL tables.

### 2. `GET /api/scenarios`

Returns the 6 validation scenarios (`id`, `name`, `description`, `landmark`, `expectedBehavior`, `origin`, `destination`).

```bash
curl -s http://localhost:4000/api/scenarios
```

### 3. `POST /api/route`

Computes one route in `'elevation-aware'` (3D) or `'standard-2d'` mode.

- `origin` and `destination` take `{ "lat": number, "lng": number, "layer"?: integer | null }`. Omit `layer` or pass `null` for `Auto` snapping, which prefers `layer = 0` within `150m` unless the point sits `<= 15m` from an elevated node and `> 35m` from street nodes. Pass `0` (`L0 Street`), `1` (`L1 Elevated`), or `-1` (`L-1 Underpass`) to target a specific layer within `150m` (falling back within `1000m` with a `warnings[]` note if none exist).
- `mode` is `"elevation-aware"` or `"standard-2d"`.

```bash
curl -s -X POST http://localhost:4000/api/route \
  -H "Content-Type: application/json" \
  -d '{
    "origin": { "lat": 40.7446, "lng": -74.0068, "layer": 1 },
    "destination": { "lat": 40.7458, "lng": -74.0059, "layer": 0 },
    "mode": "elevation-aware"
  }'
```

Response fields (`RouteResponse`):
- `mode`: `'elevation-aware' | 'standard-2d'`
- `summary`: `{ totalDistance_m, walkingTime_s, walkingTime_min, totalAscent_m, totalDescent_m, minElevation_m, maxElevation_m, usesElevatedStructure, false2dJumpsDetected }`
- `geometry`: GeoJSON `FeatureCollection` of `LineString` features, each with `properties`: `{ segmentIndex, category, layer, name, distance_m, walkingTime_s, eleStart_m, eleEnd_m, isFalse2dLink }`
- `elevationProfile`: array of `{ distance_m, elevation_m, layer, category }`
- `segments`: array of merged route segments `{ index, category, layer, name, distance_m, walkingTime_s, eleStart_m, eleEnd_m, ascent_m, descent_m, isFalse2dLink, coordinates }`, where `category` is one of `'street' | 'stairs' | 'ramp' | 'elevator' | 'elevated-path' | 'bridge' | 'underpass'`
- `cues`: array of `{ index, type, category, layer, distance_m, walkingTime_s, elevationChange_m, text, warning }`, where `type` is one of `'depart' | 'turn' | 'continue' | 'vertical-transition' | 'bridge' | 'elevated-path' | 'underpass' | 'false-2d-jump' | 'arrive'`
- `warnings`: array of snapping and collapse notices (`string[]`)

Optional fields on `/api/route` and `/api/compare`: `strictLayer` (`boolean`, returns `404` when requested elevation layer or vertical connector is unavailable within `150m`) and `destinationName` (`string`, included in arrival cues).

### 4. `POST /api/compare`

Computes `standard-2d` and `elevation-aware` routes in parallel for the same `origin` and `destination`, returning both `RouteResponse` objects and a `diff` summary.

```bash
curl -s -X POST http://localhost:4000/api/compare \
  -H "Content-Type: application/json" \
  -d '{
    "origin": { "lat": 40.7124, "lng": -74.0048, "layer": 0 },
    "destination": { "lat": 40.7004, "lng": -73.9901, "layer": 0 }
  }'
```

Response schema (`200 OK`):
```json
{
  "standard2d": { "mode": "standard-2d", "summary": {}, "geometry": {}, "elevationProfile": [], "segments": [], "cues": [], "warnings": [] },
  "elevationAware": { "mode": "elevation-aware", "summary": {}, "geometry": {}, "elevationProfile": [], "segments": [], "cues": [], "warnings": [] },
  "diff": {
    "distanceDelta_m": 0.0,
    "walkingTimeDelta_s": 0,
    "ascentDelta_m": 0.0,
    "descentDelta_m": 0.0,
    "false2dJumpsAvoided": 0,
    "elevationAwareUsesElevated": true,
    "standard2dUsesElevated": true,
    "summaryNote": "..."
  }
}
```

Error responses:
- `400` (`ValidationError`): missing or invalid `lat`, `lng`, `layer`, or `mode` (`{ "error": "..." }`)
- `404` (`RouteNotFoundError`): outside `1000m` snapping radius, disconnected graph, or missing requested layer with `strictLayer: true` (`{ "error": "..." }`)
- `422` (`UnprocessableRouteError`): identical coordinates with same or omitted layer, or malformed JSON (`{ "error": "..." }`)
- `503`: database unavailable (`{ "error": "Database service unavailable" }`)

### 5. `GET /api/pois` & `POST /api/pois/compare`

Returns curated NYC POIs (`High Line Deck at W 19th St (L1)` origin vs. `10th Ave & W 19th St Corner (L0)`, `High Line W 18th St Deck (L1)`, and `High Line W 23rd St Lawn (L1)`) and compares 2D straight-line proximity against real 3D walking routes, distances, walking times, vertical transitions, and rank reversals.

```bash
curl -s -X POST http://localhost:4000/api/pois/compare -H "Content-Type: application/json" -d '{}'
```

## Automated tests

Run the automated validation suite (covering pedestrian access exclusions, cross-layer vertical transitions, `strictLayer` rejections, POI rank divergence, walking cues, and all 6 NYC scenarios):

```bash
npm --prefix api test
```

See [ELEVATION_AND_ACCESS_UPDATES.md](ELEVATION_AND_ACCESS_UPDATES.md) for detailed test results, assumptions, and limitations.

## Validation scenarios and workbench walkthrough

Open `http://localhost:5173` to view the `JAUNT // ELEVATION ROUTER` workbench.

### The 6 built-in validation scenarios

| # | Scenario ID | Title | 2D vs. 3D comparison |
| --- | --- | --- | --- |
| **01** | `highline-full-walk` | High Line Full Walk (Elevated) | Street `L0` at Gansevoort St to High Line `L1` at W 23rd St. `elevation-aware` climbs vertical access (`~4.5m` to `13.5m` ASL) and stays on the deck; `standard-2d` flattens the walk to `5.0m` and can cross synthetic 2D links. |
| **02** | `highline-vs-street` | High Line vs. Street Below along 10th Ave | Starts on High Line `L1` at W 18th St and goes to 10th Ave & W 20th St `L0`. `standard-2d` jumps straight off the viaduct via a synthetic 2D crossing (`isFalse2dLink: true`), while `elevation-aware` stays on the deck until a stair, ramp, or elevator exit. |
| **03** | `highline-midroute-enter-exit` | Enter & Exit High Line Mid-Route | Street-to-street (`L0` to `L0`) from W 14th St to W 23rd St & 10th Ave. `elevation-aware` climbs onto the High Line via vertical connectors (`0.72x` park weight), follows the `13.5m` deck, and descends back to street level. |
| **04** | `brooklyn-bridge-crossing` | Brooklyn Bridge Crossing (Manhattan to Brooklyn) | City Hall Park (`L0`) to Cadman Plaza (`L0`). `elevation-aware` crosses one `1767.7m` `bridge \| L1` Promenade segment modeled with a linear approach and parabolic arch (`5.1m` to `39.0m` mid-span to `5.3m`); `standard-2d` flattens the crossing to `5.0m`. |
| **05** | `tenth-ave-street-short` | Short Street-Level Trip along 10th Ave | Short `L0` to `L0` walk along 10th Ave directly under the High Line. `elevation-aware` stays at street level (`usesElevatedStructure: false`, `4.0 to 6.0m`), while `standard-2d` can hop onto overhead viaduct nodes via synthetic 2D links. |
| **06** | `missing-osm-fallback` | Incomplete/Missing OSM Data Edge Case | Requests `origin` at `layer: 1` away from any elevated structure. `elevation-aware` finds no `L1` nodes within `150m`, falls back to the nearest `L0` node within `1000m`, and returns a notice in `warnings[]`. |

### Inspecting 2D vs. 3D differences in the UI

The top telemetry bar (`48px`) displays the active corridor pill (`High Line`, `Brooklyn Bridge`, or `Custom Corridor`), live `/api/health` graph counts (`nodes`, `3D edges`, `false-2D links`), and `Download GeoJSON`, which exports both `elevation-aware` and `standard-2d` geometries into one `jaunt-route-<id>.geojson` `FeatureCollection`.

On the left control rail, click any scenario card (`01` to `06`) to run `/api/compare` and fit the map bounds, or use `Custom A/B Pin Mode`, place/search Origin (`A`) and Destination (`B`), and switch `Auto`, `L0 Street`, or `L1 Elevated` layers. Independent checkboxes toggle `Elevation-Aware (3D)` and `Standard 2D Baseline`.

On the map, 3D segments are colored by category (`elevated-path`, `bridge`, `stairs`, `ramp`, `elevator`, `underpass`, `street`), and the 2D baseline draws as a dashed vermilion line (`#DC2626`). Clicking any polyline outside pin mode opens a popup with `name`, `category`, `layer`, `distance_m`, and `eleStart_m` to `eleEnd_m`. Wherever `standard-2d` traverses a synthetic grade-separated shortcut (`isFalse2dLink: true`), a vermilion triangle marker marks the jump midpoint with a popup explaining why it is impossible.

The right drawer switches between `Elevation-Aware Cues`, `Standard 2D Cues`, and `Side-by-Side Diff`. Routes with `false2dJumpsDetected > 0` display a vermilion Vertical Topology Violation banner at the top of `Standard 2D Cues`, and non-empty `elevationAware.warnings` (as in Scenario `06`) appear in an amber notice banner. At the bottom, the Elevation Profile dock compares `Distance`, `Ascent`, `Descent`, `Max Ele`, and `Topology` (`Valid Access` vs. `N 2D Violations`), and hovering along the Recharts `AreaChart` moves a sync marker along the 3D path on the map.
