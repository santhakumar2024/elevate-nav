# Approach and architectural decisions

Standard pedestrian routers flatten streets, viaducts, and underpasses onto a 2D graph and read heights from bare-earth Digital Elevation Models (DEMs). On multi-level NYC corridors like the High Line (`~13.5m` above 10th Avenue) and the Brooklyn Bridge (`~39.0m` over the East River), that causes four failures:

1. Elevated decks and ground streets intersect in 2D `(lat, lng)` space, so a 2D router jumps straight off a viaduct onto a cross street with no stairs.
2. A coordinate along 10th Avenue sits close to both the sidewalk (`L0`) and the High Line (`L1`), so the router needs layer context.
3. SRTM and USGS 3DEP strip away bridges and viaducts, reporting the Brooklyn Bridge at river height and the High Line at street grade.
4. Walkers need stair, ramp, elevator, and bridge directions whenever a route changes level.

## Our hybrid dual-graph setup

`jaunt-elevation-router` splits the pipeline across three parts:

- [api/src/ingest.js](api/src/ingest.js) and [api/src/dynamicOsm.js](api/src/dynamicOsm.js) parse OpenStreetMap (OSM) tags, keep vertical layers separated, model structural deck heights, and seed PostgreSQL.
- [db/init.sql](db/init.sql) and [api/src/router.js](api/src/router.js) store both a layer-isolated 3D graph (`edges_3d`) and a flattened 2D baseline (`edges_2d`) in PostGIS + pgRouting, running shortest-path searches via `pgr_dijkstra`.
- [api/src/postprocess.js](api/src/postprocess.js) and `/web/` merge tiny OSM segments, build the elevation profile, run a cue state machine, and compare 3D vs. 2D side by side on Leaflet and Recharts.

## Why we chose each piece (and what we rejected)

### PostGIS + pgRouting over OpenRouteService or GraphHopper

We looked at three ways to build the routing engine:

- Pure postprocessing on OpenRouteService (ORS) output (rejected): ORS routes on a 2D, bare-earth graph. Once its shortest-path search snaps to the wrong layer or jumps off a viaduct mid-block, postprocessing the path afterward cannot recover a real stair route.
- Forking ORS or GraphHopper (rejected): both run on the JVM and would mean maintaining custom Java `FlagEncoder` and edge-weighting code. That adds heavy build overhead when you want to iterate quickly on OSM tag heuristics and run an intentionally broken 2D graph next to a 3D graph.
- PostgreSQL 17 + PostGIS 3.5 + pgRouting 4.0 (chosen): gives direct SQL control over node identity, spatial snapping (`ST_DWithin`, `ST_Intersects`), tunable traversal weights, and parallel 2D vs. 3D `pgr_dijkstra` queries inside one container.

### Composite `(osm_id, layer)` node keys

In [db/init.sql](db/init.sql), `nodes` enforces `UNIQUE (osm_id, layer)`. Keeping `layer` inside the unique key splits overlapping geometry into separate database rows: `(osm_id, 0)` on the street and `(osm_id, 1)` on the viaduct. Moving between them is only possible through `stairs`, `ramp`, `elevator`, or explicit portals.

### Maintaining two graphs (`edges_3d` and `edges_2d`)

Instead of only computing the 3D route, [api/src/ingest.js](api/src/ingest.js) also builds `edges_2d` from the same ways, flattens every height to `5.0m`, sets cost equal to length, and injects `is_false_2d_link = TRUE` edges wherever an elevated node or edge passes within `8` to `10m` of a street without a 3D connection. `POST /api/compare` queries both graphs in parallel so the map can pinpoint the exact crossing where 2D routing fails.

### Analytical structural heights over bare-earth DEMs or raw LiDAR

Bare-earth DEMs (SRTM, USGS 3DEP) ignore man-made bridges and viaducts. Raw LiDAR DSMs keep bridge decks, but in Midtown and Lower Manhattan they also pick up building overhang spikes and street trees.

In [api/src/ingest.js](api/src/ingest.js), we compute heights directly from structure type and topology:
- Ground streets follow a `4.0` to `6.0m` baseline (`groundEle`), with underpasses `3.5m` lower.
- High Line `layer >= 1` decks sit at `13.5m` ASL (`~9m` above street grade).
- The Brooklyn Bridge promenade climbs linearly from `5.0m` to `10.0m` on its approaches, then arches along `10.0 + 29.0 * 4u(1-u)` up to `39.0m` ASL over the river.
- Multi-segment stairs and ramps (including `<= 30m` `layer=1` landings) interpolate heights linearly between `L0` and `L1` anchors via multi-source Dijkstra BFS (`~4.5m` to `13.5m`), preventing sudden mid-stair jumps.

### Pedestrian effort weights

In `edges_3d`, costs reflect walking effort rather than raw distance. `stairs` (`1.6x` length) and `elevator` (`max(length_m, 15.0)`) carry mild penalties so short street trips (like Scenario `05` along 10th Ave) do not waste effort climbing up and down stairs. Meanwhile, `elevated-path` (`0.72x` length) gives a slight nudge toward the car-free High Line on longer trips along that corridor (Scenario `03`). `bridge` adds a small slope penalty (`min(0.25, 2|Δele|/len)`), while `street` stays at `1.0x`.

### Asymmetric `Auto` snapping and multi-candidate fallback

When `layer` is omitted (`Auto`), [api/src/router.js](api/src/router.js) assumes a GPS pin is at street level (`layer = 0` within `150m`), switching to `layer >= 1` only if the point lands right on an elevated deck (`<= 15m`) and away from streets (`> 35m`). Fetching `LIMIT 5` candidates per endpoint avoids getting stuck on isolated sidewalk stubs, and falling back across layers within `1000m` logs a notice in `warnings[]` (Scenario `06`).

### Bundled NYC extracts plus on-demand global fallback

Bundling [data/highline.json](data/highline.json) and [data/brooklyn_bridge.json](data/brooklyn_bridge.json) guarantees `docker compose up` works offline and keeps the 6 NYC validation scenarios repeatable.

To let browser geolocation and custom routing work outside NYC as well, [api/src/dynamicOsm.js](api/src/dynamicOsm.js) fetches live Overpass corridors and Open-Meteo terrain heights whenever coordinates fall outside the seeded NYC boxes (using narrow `around:750` strips on longer trips). Because public Overpass mirrors sometimes return `HTTP 502` or XML rate-limit pages, `/api/route` and `/api/compare` fall back to OSRM foot routing plus Open-Meteo elevation if Overpass fails or leaves a `> 150m` snap gap outside NYC.

### Keyless OSM tiles and inline SVG markers

CARTO's free basemaps now watermark keyless requests, so `/web/` uses standard OpenStreetMap tiles (`https://tile.openstreetmap.org/{z}/{x}/{y}.png`) muted with a CSS grayscale/sepia filter on `.leaflet-tile-pane` so colored 3D segments pop cleanly. Pins and hazard triangles use inline SVG `L.divIcon` markers instead of Leaflet's default PNG icons to avoid Vite asset-path issues.

## Trade-offs and scaling to production

This prototype trades global scale and survey-grade LiDAR precision for fast local iteration and transparent 2D vs. 3D comparison. Loading extracts in Node.js memory fits corridor slices (`~11k` to `20k` nodes), whereas city-wide routing would partition OSM into PostGIS spatial tiles and use contraction hierarchies (`CH`) for millisecond queries. Likewise, `edges_3d` assumes every elevator works and uses one pedestrian profile (`1.6x` stairs); production would add a `step-free` wheelchair profile (`stairs` `cost = -1`) paired with live GTFS-RT or NYC Parks elevator outage feeds, and calibrate `structuralElevation` against a 1m LiDAR DSM masked by OSM building and bridge footprints.
