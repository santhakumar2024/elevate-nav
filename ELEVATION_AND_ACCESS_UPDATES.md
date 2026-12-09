# Pedestrian access, vertical transitions, POIs, cues, and validation

This document covers the five updates made to `jaunt-elevation-router`: strict pedestrian access filtering, verified vertical layer transitions, elevation-aware POI accessibility comparisons, walking-time and POI-aware navigation cues, and the automated test suite.

## 1. Pedestrian access validation

### What broke in the earlier filter

The initial filter in `api/src/ingest.js` checked only `tags.foot === 'no' || tags.access === 'no'`, and then allowed `PEDESTRIAN_HIGHWAYS.has(highway)` (`footway`, `path`, `pedestrian`, `steps`, `living_street`) to override that check. That let two kinds of closed paths slip into `edges_3d`:

1. Ways explicitly closed to pedestrians (`foot=no` or `access=no` on `footway` and `pedestrian`), such as OSM ways `1023877019` and `1023877021` (closed footways near the High Line), `1239145223` (closed pedestrian plaza), and `5676929` (Anchorage Place, `pedestrian` with `access=no`).
2. Ways carrying `access=private`, `foot=private`, `access=customers`, `access=permit`, bike-only `highway=cycleway` segments without pedestrian permission (such as `440268553` on the Hudson River Greenway), private `steps` (`1015670169`), private elevator `11136536202`, and locked/private barrier nodes.

### Fix and rules

`isWayPedestrianAccessible(tags, highway)` and `isNodePedestrianBlocked(tags)` in `api/src/ingest.js` now enforce explicit pedestrian access rules in priority order:

- Reject any way with `foot` in `no`, `private`, `prohibited`, or `use_sidepath`, regardless of `highway` class.
- Reject any way with `access` in `no`, `private`, `customers`, `permit`, `delivery`, `military`, or `agricultural`, unless `foot` is explicitly `yes`, `designated`, or `permissive`. That keeps legitimate pedestrianized streets like Park Row (OSM way `46116332`, `highway=residential`, `access=no`, `foot=yes`) open for walking.
- Allow `highway=cycleway` only when `foot` is `yes`, `designated`, or `permissive`, or when `segregated=yes` with `foot !== 'no'`.
- During edge splitting in Step D, split at any node where `isNodePedestrianBlocked(tags)` is true (`locked=yes`, `foot` denied, or `barrier` with restricted `access` and no explicit `foot` permission) and skip edges incident to blocked endpoints.
- During elevator discovery in Step E, reject elevators tagged `access=private`, restricted `access`, denied `foot`, or `locked=yes`, while retaining public High Line elevators `5208498559` and `5208498560`.

Across the bundled OSM extracts, this excludes `108` of `2,318` highway ways and `7` blocked nodes in `data/highline.json`, and `312` of `4,727` highway ways and `12` blocked nodes in `data/brooklyn_bridge.json`.

## 2. Elevation transitions

### Verified layer separation

Every node in the 3D graph is keyed by `(osm_id, layer)`. Horizontal paths at `layer = 0` (street level) and `layer = 1` (High Line deck or Brooklyn Bridge promenade) do not connect simply because they cross or lie close in XY space. Edges can cross between `L0` and `L1` only through `stairs`, `ramp`, or `elevator`, and between `L0` and `L-1` only through `stairs`, `ramp`, `elevator`, or `underpass` portals.

Running an automated invariant check over the built `edges_3d` graph uncovered three cross-layer edges with `category = 'street'` between `L0` and `L1`: OSM ways `32922945`, `46177118`, and `111768307` on the Brooklyn Bridge Promenade approaches. Because OSM tagged those approach footways without `bridge=yes` or `ramp=yes`, they were classified as `street` even though they climb continuously from street grade onto `bridgeDeckOsm` nodes at `L1`.

`api/src/ingest.js` now reclassifies any `street` edge crossing layers where either endpoint is in `bridgeDeckOsm` to `ramp`. After this change, the in-memory graph built from both NYC extracts (`10,610` nodes, `14,498` `edges_3d` edges) has zero `street` edges crossing layers:

| Cross-layer transition | Count in `edges_3d` | Allowed connectors |
| :--- | :---: | :--- |
| `L0 <-> L1` stairs | 46 (`27` up, `19` down) | `stairs` |
| `L0 <-> L1` ramps | 5 (`2` up, `3` down) | `ramp` |
| `L0 <-> L1` elevators | 6 | `elevator` |
| `L0 <-> L-1` portals | 24 (`18` `underpass`, `5` `stairs`, `1` `ramp`) | `underpass`, `stairs`, `ramp` |
| `L0 <-> L1` flat street | 0 | Blocked |

### Handling unavailable connections

`computeRoute()` in `api/src/router.js` supports a `strictLayer` boolean (exposed on `POST /api/route` and `POST /api/compare`):

- When `strictLayer` is `true` and a caller requests a layer that does not exist within `150m` of the coordinate (for example, asking for `layer: 1` at 9th Ave & W 20th St at `40.7448, -74.0015`) or cannot reach the target layer without falling back, `router.js` throws `RouteNotFoundError` (`HTTP 404`) explaining that no verified `stairs`, `ramp`, or `elevator` connects those layers.
- When `strictLayer` is `false` (the default used by Scenario 06 `missing-osm-fallback`), the router falls back cleanly to the nearest routable layer within `1000m` and records the exact fallback distance in `warnings[]`.

## 3. Elevation-aware POIs

In a layered city, straight-line 2D proximity often mispredicts which destination is easier to reach on foot. `api/src/pois.js` and `POST /api/pois/compare` benchmark three real NYC POIs starting from `High Line Deck at W 19th St (L1)` (`40.7455, -74.0063`), where there is no direct stair or elevator exit at W 19th St:

| Destination POI | Level | 2D straight-line | 2D rank | 3D walk distance | 3D walk time | 3D rank | Vertical transition |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| 10th Ave & W 19th St Corner | Street level (`L0`) | `35.5m` | `#1` | `202.4m` (`5.7x` detour) | `190s` (`3.2 min`) | `#2` | `stairs` (`-8.2m` via W 20th St) |
| High Line W 18th St Deck | Elevated deck (`L1`) | `81.8m` | `#2` | `78.9m` (`0.96x`) | `58s` (`1.0 min`) | `#1` | None (same deck) |
| High Line W 23rd St Lawn | Elevated deck (`L1`) | `291.8m` | `#3` | `333.4m` (`1.14x`) | `247s` (`4.1 min`) | `#3` | None (same deck) |

Standard 2D straight-line ranking puts the `10th Ave & W 19th St Corner` first (`35.5m`). On the real 3D pedestrian network, reaching that street corner takes `202.4m` and `190s` because a walker must leave W 19th St along the deck, climb down the W 20th St stairs (`-8.2m`), and double back along West 20th Street and 10th Avenue. Meanwhile, `High Line W 18th St Deck` is more than twice as far in 2D (`81.8m`), yet stays on `L1` and arrives in `78.9m` (`58s`), more than three times faster. Standard 2D routing also hits `1` impossible grade-crossing shortcut in all three POI checks (`189.5m` vs. `202.4m` for the corner, `103.7m` vs. `78.9m` for W 18th St).

The React workbench surfaces this comparison in `web/src/components/ControlRail.jsx` under `Elevation-Aware POIs`, and clicking any POI plots the 2D vs. 3D route comparison and walking cues on the map.

## 4. Human-friendly navigation cues

`api/src/postprocess.js` converts merged graph segments into plain walking cues with distances, elevation changes, and walking-time estimates (`estimateSegmentTimeSec`):

- Walking time starts from a `1.35 m/s` urban base speed, adds `10s` per vertical meter climbed, adds `5s` per vertical meter descended on `stairs`, and assigns `22s` for an elevator wait and ride. Totals appear as `walkingTime_s` and `walkingTime_min` in `summary`, per segment, per cue, and in the UI `Walk Time` KPI in `web/src/components/ElevationDock.jsx`.
- `postprocessRoute(routeResult, { destinationName })` accepts the target POI or scenario name so arrival cues name the destination (`Arrive at 10th Ave & W 19th St Corner.`) instead of stopping at a generic label.

For example, routing from `High Line Deck at W 19th St (L1)` down to `10th Ave & W 19th St Corner (L0)` emits:

1. `Continue along elevated High Line (63.5m at ~13.5m elevation).`
2. `Take the stairs down to street level (27m, -8.2m).`
3. `Turn left onto street path (7.3m).`
4. `Turn right onto West 20th Street (26.5m).`
5. `Turn right onto street path (34.2m).`
6. `Turn right onto 10th Avenue (43.8m).`
7. `Arrive at 10th Ave & W 19th St Corner.`

## 5. Validation, corrections, assumptions, and limitations

### Automated test suite

`api/test/validation.test.js` runs via Node 22's built-in test runner (`npm --prefix api test`) using a `node:module` loader hook (`api/test/register-db-mock.mjs`) and an in-memory PostGIS/Dijkstra adapter (`api/test/in-memory-db.js`). That runs the unmodified application code (`ingest.js`, `router.js`, `postprocess.js`, `scenarios.js`, `pois.js`) directly over `data/highline.json` and `data/brooklyn_bridge.json` without needing a live database on the host.

All `6` tests pass after the final edits (`0` failed, `0` skipped):

1. `1a. isWayPedestrianAccessible and isNodePedestrianBlocked rules`: unit coverage of `foot`/`access` denials, `access=no + foot=yes` overrides, cycleways, and blocked barriers.
2. `1b. Restricted real NYC OSM ways & private elevators excluded from edges_3d`: checks real excluded OSM IDs (`1023877019`, `1023877021`, `1239145223`, `888695623`, `1217245478`, `440268553`, `5676929`, `1015670169`, `11136536202`), plus retention of `46116332`, `5208498559`, and `5208498560`.
3. `2. Strict 3D vertical transitions only connect layers via stairs, ramp, elevator, or underpass portals`: scans every cross-layer edge in `edges_3d` and confirms `strictLayer: true` throws `RouteNotFoundError` when `layer: 1` does not exist within `150m`.
4. `3. Elevation-aware POIs demonstrate 2D proximity vs real 3D pedestrian accessibility`: asserts `rankDiverged === true` and verifies detour factor, `stairs` descent (`8.2m`), and zero descent on same-deck High Line POIs.
5. `4. Human-friendly cues include vertical transitions, walking times, and POI destination`: verifies stair/elevator wording, positive `walkingTime_s`/`walkingTime_min`, and POI arrival text.
6. `5. All 6 NYC scenarios pass in both standard-2d and elevation-aware without regressions`: checks all 6 preset scenarios, including false-2D shortcut detection in `highline-vs-street`, Brooklyn Bridge mid-span height (`>= 35m`), street-only behavior in `tenth-ave-street-short`, and fallback warnings in `missing-osm-fallback`.

### Corrections made during validation

- Restricted OSM path filtering was tightened so `PEDESTRIAN_HIGHWAYS` no longer overrides explicit `foot=no` or `access=no`, private/customers/permit ways and private elevators are filtered out, and blocked barrier nodes cannot be traversed.
- Cross-layer Brooklyn Bridge approach edges (`32922945`, `46177118`, `111768307`) that previously entered `edges_3d` as `street` across `L0 <-> L1` were reclassified as `ramp`.

### Assumptions and limitations

- Test adapter vs. live PostGIS: `validation.test.js` runs against an in-memory spatial index and min-heap Dijkstra adapter that simulates PostGIS Rule H2a (`<= 10m` node proximity) false-2D links. Geometric edge-to-edge proximity and segment crossings (Rule H2b) run inside PostgreSQL/PostGIS (`populateEdges2d`) when deployed in Docker. Because Postgres skips re-seeding an already populated volume, running `docker compose down -v` and `docker compose up --build` is required when updating an existing local container database.
- Static OSM snapshot tags: access rules depend on OSM contributors tagging private gates or seasonal closures (`foot`, `access`, `locked`). Real-time elevator outages or temporary construction closures are not queried from live feeds.
- Analytical walking speed model: walking time uses fixed horizontal and vertical cost rates (`1.35 m/s` flat, `+10 s/m` climb, `+5 s/m` stair descent, `22s` elevator transition) without live crowd density or traffic signal wait times.
- Host frontend toolchain: `web/node_modules` is installed inside the Docker `web` image instead of on the Windows host, so JSX changes in `web/` were syntax-checked in `client.js` and are built when `docker compose up --build` builds the `web` container.
