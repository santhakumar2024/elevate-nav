# Design approach and architectural Q&A

## 1. How we represent pedestrian paths across multiple elevations

Every vertex in the network lives in the `nodes` table ([db/init.sql](db/init.sql)) with a composite unique key on `(osm_id, layer)`:

- `L0` is street level.
- `L1` is for elevated walkways and pedestrian bridges, like the High Line and the Brooklyn Bridge promenade.
- `L-1` is for tunnels and underpasses.

Because `layer` sits inside the unique key, a street corner and an elevated path directly above it become two separate database rows (`(osm_id, 0)` and `(osm_id, 1)`). They cannot accidentally merge even when they share coordinates or an OSM node ID.

Segments live in `edges_3d` ([db/init.sql](db/init.sql)). Each directed row connects a `source` node ID to a `target` node ID and stores `category`, `layer`, `length_m`, `cost`, `reverse_cost`, `ele_start_m`, `ele_end_m`, and a PostGIS `LineString`. A second table, `edges_2d`, holds the same ways flattened to `5.0m` with plain distance costs and synthetic shortcuts so we can measure where 2D routing breaks.

## 2. How we prevent invalid connections between vertically separated paths

We enforce vertical separation during graph ingestion in [api/src/ingest.js](api/src/ingest.js). A `street` (`L0`) edge only links `L0` nodes, an `elevated-path` or `bridge` (`L1`) edge only links `L1` nodes, and an `underpass` (`L-1`) edge only links `L-1` nodes.

Unlike a planar 2D graph, `edges_3d` never snaps or connects two paths just because they cross on the map or pass within a few meters of each other. We only generate those horizontal shortcuts inside `edges_2d` (marked `is_false_2d_link = TRUE`) to show what goes wrong in standard 2D routing.

We also clamp road bridges (`primary`, `secondary`, `residential`, and other `VEHICULAR_HIGHWAYS` tagged `bridge=yes` or `layer=1`) down to `layer=0` `street`. Otherwise, walking across an ordinary road overpass would look like climbing onto a pedestrian skywalk.

## 3. How we identify legitimate entry and exit points

Walkers can only switch layers along `stairs` (`highway=steps`), `ramp` (`ramp=yes`, `footway=ramp`, or `footway`/`path` with `incline` bridging layers), `elevator` (`highway=elevator`), or explicit bridge and underpass portals.

Two real-world OSM quirks required extra cleanup in [api/src/ingest.js](api/src/ingest.js). First, multi-flight staircases often contain short `highway=footway, layer=1` landings between flights, such as way `277945786` at W 18th St and `277885760` at Gansevoort St. Pass 2c catches `<= 30m` stubs bridging `stairs` or `ramp` ways (plus `<= 10m` unnamed top bridge stubs like `277945787`) so the whole staircase stays connected from street to deck.

Second, `highway=elevator` nodes in NYC include underground subway lifts (`railway=subway_entrance` or negative `level`), private building lifts (`access=private`), and standalone lifts `> 35m` away from any deck. We filter those out, build vertical shaft edges (`L0 <-> L1`, cost `15.0`) on the remaining lifts, and let `linkStandaloneElevators()` attach each shaft to the nearest street node (`L0`) and deck node (`L1`) within `35m`. Bridge approaches (`embankment=yes` and `<= 60m` Promenade connectors) join `L1` at shared portal nodes, while `L-1` underpasses join `L0` at their portal nodes.

## 4. How we calculate or approximate elevation profiles

Bare-earth DEMs like SRTM and USGS 3DEP strip out bridges and viaducts, which puts the High Line down at street grade (`~5m`) and drops the Brooklyn Bridge onto the water (`0m`). Raw LiDAR DSMs keep the decks, but Manhattan skyscrapers and street trees create artificial height spikes.

In [api/src/ingest.js](api/src/ingest.js), we use structural height rules anchored to OSM topology instead. Ground streets follow a `4.0` to `6.0m` baseline (`groundEle`), and underpasses sit `3.5m` below that. High Line `layer >= 1` decks sit at `13.5m` ASL (`~9m` above the street). Other pedestrian bridges sit `3.0m` above ground (`4.5m` outside NYC). For the Brooklyn Bridge promenade, the Manhattan and Brooklyn approaches climb linearly from `5.0m` to `10.0m`, then the main span arches along `10.0 + 29.0 * 4u(1-u)` up to `39.0m` ASL in the middle.

On stairs and ramps, Step E.6 runs multi-source Dijkstra BFS between `L0` and `L1` horizontal anchors and interpolates node heights linearly by path distance (`~4.5m` to `13.5m`). Outside NYC, [api/src/dynamicOsm.js](api/src/dynamicOsm.js) queries a 4x4 grid from Open-Meteo's elevation API (and reads OSM node `ele` tags when present), falling back to a local baseline if offline.

Once `pgr_dijkstra` returns the route edges, `buildElevationProfile()` in [api/src/postprocess.js](api/src/postprocess.js) walks them in order to produce `{ distance_m, elevation_m, layer, category }` points along with total ascent, total descent, and min/max elevation.

## 5. How we classify individual route segments

`classifyWayInitial()` and Passes 2a to 2c in [api/src/ingest.js](api/src/ingest.js) sort every OSM way into one of seven categories:

1. `stairs` for `highway=steps` and detected mid-stair landing stubs.
2. `elevator` for filtered `highway=elevator` nodes and vertical shafts.
3. `ramp` for `ramp=yes`, `footway=ramp`, or inclined paths connecting layers (with an `isHighLineDeck` check so `incline=up` viaduct segments like `1239166217` stay `elevated-path`).
4. `underpass` for `tunnel=yes` or `layer < 0`.
5. `bridge` for Brooklyn Bridge promenade ways (`bridge=yes`, `man_made=bridge`, `embankment=yes`, or `layer >= 1` matching `/brooklyn\s*bridge/i` without `/park|greenway/i`) plus non-road bridges.
6. `elevated-path` for High Line deck ways and other `layer >= 1` or `location=elevated` footways, paths, and cycleways.
7. `street` for everything else walkable, including clamped road overpasses.

After routing, `mergeSegments()` in [api/src/postprocess.js](api/src/postprocess.js) groups back-to-back edges that share the same `category`, `layer`, `name`, and `isFalse2dLink` flag so the UI shows whole street blocks and bridge spans rather than dozens of short OSM fragments.

## 6. How we transform route information into audio-ready cues

The prototype generates short text instructions in `cues[]` ([api/src/postprocess.js](api/src/postprocess.js)) written to read well aloud, leaving actual text-to-speech playback to the client app.

`buildCues()` walks the merged segments while tracking whether the pedestrian is currently on `street`, `elevated`, or `underpass`. On the first segment it computes a compass heading (`"Head north on ..."`). Between same-level segments, `getTurnAction()` compares the outgoing and incoming bearings to pick `Turn left` (`-30` to `-150` degrees), `Turn right` (`+30` to `+150` degrees), or `Continue`.

When a walker hits stairs, a ramp, an elevator, a bridge, or an underpass, the state machine swaps in level-change phrasing with the distance and height difference, such as `"Take the stairs up toward High Line (42m, +9.0m)."`, `"Take the stairs down to street level (38m, -8.1m)."`, or `"Cross Brooklyn Bridge Promenade (1767.7m, ascending +33.9m up the span and descending -33.7m)."`. In `standard-2d` mode, any `isFalse2dLink` edge triggers a `"Warning: Impossible 2D jump..."` cue.

## 7. How we integrate with an existing routing engine and why we chose a hybrid approach

We went with a hybrid setup: preprocess OSM data into `nodes`, `edges_3d`, and `edges_2d` inside PostgreSQL/PostGIS + pgRouting (`pgr_dijkstra`), run shortest-path queries in SQL, and postprocess the edge list in Node.js.

Working in Postgres gave us full control over `(osm_id, layer)` isolation, spatial snapping (`ST_DWithin`, `ST_Intersects`), and edge penalties (`1.6x` on `stairs`, `0.72x` on `elevated-path`, `15.0` minimum on `elevator`) without fighting a 2D router's assumptions. It also let `POST /api/compare` run the exact same `pgr_dijkstra` call against both `edges_3d` and `edges_2d` in parallel, while keeping segment merging and cue formatting in fast-to-edit Node.js code.

We rejected three alternatives:
- **Postprocessing OpenRouteService (ORS) output** cannot fix an illegal jump or wrong-layer snap after the 2D shortest-path search already chose it.
- **Forking ORS or GraphHopper** means maintaining custom Java `FlagEncoder` forks for two JVM codebases, slowing down work on OSM heuristics and side-by-side 2D/3D comparisons.
- **Routing in browser JavaScript** would duplicate spatial indexes and Dijkstra across thousands of ways on the client instead of using PostGIS spatial queries.

## 8. Data quality, missing OSM tags, inaccurate elevations, and limitations

In our Overpass snapshots, `90.7%` of ways in `data/highline.json` and `96.7%` in `data/brooklyn_bridge.json` have no `layer` tag, while `100%` and `99.9%` have no `ele` tag. That missing metadata showed up in several concrete ways during testing:

- High Line ways `277885768` and `1021760834` had neither `layer` nor `bridge`, so we rescue them by matching `/high\s*line/i` while keeping viaduct way `1239166217` (`incline=up, layer=2`) from turning into a ramp.
- Brooklyn Bridge Promenade links (`40534362`, `432550260`, `808611019`, `1256165015`) carried `embankment=yes` without `layer` or `bridge` tags, and `439842773` had neither, while ground waterfront paths (`225523572`, `460581659`, etc.) carried `"Brooklyn Bridge Park Greenway"` in their name. Excluding `/park|greenway/i` and rescuing `embankment=yes` plus `<= 60m` Promenade connectors merged the crossing into one `1767.7m` `L1` span.
- Underground subway lifts (`402612886`, `7668123468`, `5008036404`), private lifts (`11136536202`), and distant lifts (`11002532986`, `6562836986`) had to be filtered out so they would not connect unrelated layers.
- Long unsplit High Line ways only had nodes at their endpoints, so we split `elevated-path`, `bridge`, `stairs`, and `ramp` ways at every shape vertex to allow realistic mid-block snapping in 2D comparisons.

When coordinates miss the requested layer within `150m`, `snapPoint3d()` in [api/src/router.js](api/src/router.js) falls back across layers up to `1000m` and writes a notice to `warnings[]`, while checking up to `LIMIT 5` candidates per endpoint to route around isolated sidewalk stubs. Outside the two seeded NYC boxes, [api/src/dynamicOsm.js](api/src/dynamicOsm.js) pulls live Overpass corridors and falls back to OSRM foot routing plus Open-Meteo elevation if Overpass mirrors return `502` or leave a `> 150m` snap gap.

Three limitations remain. First, our ground baseline (`4.0` to `6.0m`) and bridge equations are analytical approximations rather than survey-grade 1m LiDAR DSMs. Second, `edges_3d` assumes every elevator works and uses one pedestrian profile (`1.6x` stair cost); production use needs a `step-free` wheelchair profile (`stairs` `cost = -1`) tied to live elevator outage feeds like GTFS-RT or NYC Parks alerts. Third, loading extracts into Node.js memory works for corridor slices (`~11k` to `20k` nodes), whereas city-wide routing would need PostGIS spatial tiling and contraction hierarchies (`CH`) to stay fast.
