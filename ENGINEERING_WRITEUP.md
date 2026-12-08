# Engineering writeup: elevation and layer aware pedestrian routing (`elevate-nav`)

## 1. Problem understanding and assumptions

Standard pedestrian routers project streets and paths onto a 2D planar graph. That works on flat street grids, but it breaks on grade-separated corridors like New York City's High Line (a continuous `~13.5m` elevated viaduct above 10th Avenue and Chelsea cross streets) and the Brooklyn Bridge (a `~1.8 km` pedestrian promenade arching up to `~39.0m` over the East River and Manhattan/Brooklyn street approaches).

Planar projection creates four distinct failure modes on these structures:

1. False 2D links: wherever an elevated deck crosses over a street in `(lat, lng)` space without a staircase, ramp, or elevator, planar proximity or intersection snapping creates a zero-cost jump between `layer >= 1` and `layer = 0`.
2. Snapping ambiguity: a GPS point `(lat, lng)` along 10th Avenue sits within meters of both a ground sidewalk (`L0`) and the High Line deck (`L1`). Without layer context or proximity rules, the router cannot tell whether the pedestrian is on the viaduct or below it.
3. Bare-earth DEM error: routers that pull heights from SRTM or USGS 3DEP query the terrain under bridges and viaducts. A walk along the High Line or across the Brooklyn Bridge looks flat at `~4 to 6m` ground or river level instead of climbing stairs (`4.5m` to `13.5m`) or crossing the bridge arch (`5.1m` to `39.0m` to `5.3m`).
4. Missing vertical cues: without connector categories (`stairs`, `ramp`, `elevator`) and structural deck heights, turn instructions skip climbs and descents, leaving walkers underneath an elevated deck with no directions up.

This prototype relies on three working assumptions. First, pedestrian ways belong to canonical vertical layers (`L-1` underpasses and tunnels, `L0` street level, `L1` elevated walkways and pedestrian bridges), and transitions between layers happen only on `stairs`, `ramp`, `elevator`, or bridge/underpass portals. Second, vehicular overpasses (`primary`, `secondary`, `residential`, and similar road classes) tagged `bridge=yes` or `layer=1` in OSM, such as West 34th St and West 38th St, are kept at street grade so walkers do not inherit fake elevation cliffs. Third, structural deck height models anchored to OSM topology and a `4.0 to 6.0m` ground baseline produce cleaner vertical profiles for these corridors than 30m bare-earth DEMs or noisy urban-canyon DSMs.

## 2. Research findings and sources (Part 1)

### 2.1 OSM tag audit (`data/highline.json` and `data/brooklyn_bridge.json`)

The two Overpass snapshots show thorough vertical tagging on main spans alongside widespread missing tags on access ramps and connectors:

| Metric | `data/highline.json` | `data/brooklyn_bridge.json` |
| --- | --- | --- |
| File size / elements | 1,904,487 bytes / 10,070 (2,318 ways, 7,752 nodes) | 4,036,178 bytes / 20,430 (4,727 ways, 15,703 nodes) |
| Ways with `highway` | 2,318 | 4,727 |
| Ways with `layer` | 216 (2,102 missing = 90.7%) | 158 (4,569 missing = 96.7%) |
| Way `layer` distribution | `1`:101, `2`:81, `3`:4, `-1`:23, `-2`:2, `-3`:4, `-5`:1 | `0`:4, `1`:41, `2`:9, `3`:14, `4`:7, `-1`:67, `-2`:16 |
| Ways with `level` / `bridge` | `level`: 2 / `bridge`: 118 | `level`: 54 / `bridge`: 54 |
| Ways with `ele` | 0 (100% missing) | 4 (99.9% missing; only `ele=3` / `ele=1`) |
| Ways with `incline` | 96 | 248 |
| Ways with `highway=steps` | 98 | 267 |
| Ways with `ramp` / `footway=ramp` | 26 | 48 |
| Ways with `embankment` / `tunnel` | `embankment`: 0 / `tunnel`: 48 | `embankment`: 13 / `tunnel`: 76 |
| Nodes with `highway=elevator` | 8 (`ele`: 0, `level`: 12 across extract, `layer`: 0) | 4 (`ele`: 37 across extract, `level`: 48 across extract, `layer`: 0) |

Several concrete OSM tagging patterns in these extracts drove the ingestion rules:

- Core High Line deck ways carry `bridge=yes, layer=2` (way `277885758`, `name="High Line"`), `bridge=covered, layer=1` (way `277885765`), or `bridge=viaduct, incline=up, layer=2` (way `1239166217`), while contiguous High Line ways `277885768` (`highway=footway, foot=yes, name="High Line"`) and `1021760834` (`highway=footway, name="High Line", railway=adjacent`) omit both `layer` and `bridge`.
- At W 18th St, stair flights (`277945785` with `layer=1`, `277945788` and `277945792` with `incline=up`) are broken up by an intermediate landing `277945786` (`highway=footway, layer=1`) and a short top bridge stub `277945787` (`highway=footway, bridge=yes, layer=2`). Gansevoort St has the same landing pattern on ways `277885760` and `277885762` (`highway=footway, layer=1`).
- Out of 8 `highway=elevator` nodes in `highline.json`, four are actual High Line lifts (`2823300832`, `2823833584`, `5208498559`, `5208498560`). The others are subway station elevators (`402612886`, `7668123468` with `railway=subway_entrance, level=-1;0`), a private lift (`11136536202`, `access=private`), and a distant non-deck lift (`11002532986`, `> 35m` from any elevated deck). The 4 `highway=elevator` nodes in `brooklyn_bridge.json` are subway elevators (`5008036404`, `5008036510`, `6946758690`) and a distant non-deck lift (`6562836986`, `source=Mapbox`, `> 35m` from the bridge deck).
- Brooklyn Bridge main span ways (`375157261`, `439842769`, `439842776`, `439842780`, `439842783`, `439842787`, `439842790` at `layer=4`) and approaches (`808611022` `layer=3`, `808611023`, `808611024`, `808611029`, `808611039`, `1228693967` `layer=1`) meet un-layered `embankment=yes` Promenade connectors (`40534362`, `432550260`, `808611019`, `808611028`, `808611040`, `808611045`, `1256165015`) and an un-layered `<= 60m` footway `439842773`. Meanwhile, ground waterfront paths (`225523572`, `460581659`, `1257921507`, `1257995236`, `1369409669`) have `"Brooklyn Bridge Park Greenway"` in `name`.

### 2.2 Routing engine and elevation data trade-offs

OpenRouteService (ORS) ships with pedestrian profiles and SRTM elevation lookups, but its default graph builder uses a planar, bare-earth model. Adding `(osm_id, layer)` node duplication, multi-segment stair interpolation, and a dual-graph (`edges_3d` vs. `edges_2d`) comparison would require invasive Java changes. PostgreSQL/PostGIS with pgRouting (`pgr_dijkstra`) gives direct relational control over `(osm_id, layer)` node keys, spatial snapping (`ST_DWithin`, `ST_Intersects`), edge weights, and repeatable 2D vs. 3D diffs.

For elevation data, SRTM (~30m) and USGS 3DEP bare-earth DTMs remove elevated structures, placing the Brooklyn Bridge at `0m` river level and the High Line near `~5m`. Raw LiDAR DSMs retain bridge decks, though skyscraper overhangs and street trees add noise in Midtown and Lower Manhattan. We chose analytical structural deck modeling: ground nodes sit on a `4.0 to 6.0m` baseline (`groundEle`), underpasses at `groundEle - 3.5m`, High Line `layer >= 1` decks at `13.5m` ASL, other pedestrian bridges at `groundEle + 3.0m`, and the Brooklyn Bridge Promenade along a linear approach (`5.0m` to `10.0m`) plus a parabolic main span (`10.0 + 29.0 * 4u(1-u)`, peaking at `39.0m` ASL).

## 3. Architecture and technical decisions (Part 2)

### 3.1 Selected hybrid architecture and rejected alternatives

`elevate-nav` pairs PostGIS/pgRouting (`db/init.sql`, `api/src/ingest.js`, `api/src/router.js`) with a Node.js postprocessing layer (`api/src/postprocess.js`) and a React + Vite + Leaflet/Recharts frontend (`web/`).

We rejected pure postprocessing on ORS output because postprocessing a 2D route cannot undo an illegal mid-block cliff jump or a wrong-layer snap already baked into the shortest path. We also skipped forking ORS or GraphHopper to avoid a heavy JVM build and custom Java `FlagEncoder` maintenance when the task needs fast iteration on multi-layer OSM heuristics and 2D/3D comparisons.

In the dual-graph PostGIS + Node.js setup:
- `nodes` keys every physical point by `(osm_id, layer)`, keeping `L-1`, `L0`, and `L1` isolated except at `stairs`, `ramp`, and `elevator` shafts.
- `edges_3d` weights edges by pedestrian preference (`elevated-path: 0.72x`, `street: 1.0x`, `underpass: 1.1x`, `ramp: 1.15x`, `bridge: 1.0x + min(0.25, 2|Δele|/len)`, `stairs: 1.6x`, `elevator: max(len, 15.0m)`).
- `edges_2d` clones all edges flattened to `5.0m` with unit-length cost and adds synthetic `is_false_2d_link = TRUE` crossings wherever an `L >= 1` node or edge comes within `10m` (Rule H2a) or intersects / passes within `8m` (Rule H2b) of an `L0` street or underpass without a real 3D link.
- `postprocess.js` merges consecutive edges sharing category, layer, and name, builds `elevationProfile`, computes summary deltas, and produces turn-by-turn `cues` (flagging `"Warning: Impossible 2D jump..."` on false-2D links).

### 3.2 Missing OSM tags, snapping ambiguity, and elevation continuity

`ingest.js` recovers un-layered High Line ways (`277885768`, `1021760834`) via `/high\s*line/i` matching, with an `isHighLineDeck` guard so `incline=up + layer=2` viaduct way `1239166217` is not misclassified as a ramp. It recovers un-layered Brooklyn Bridge Promenade connectors (`40534362`, `439842773`) via `embankment=yes` and Pass 2a (`<= 60m` Promenade footways touching the `L1` deck).

When `origin.layer` or `destination.layer` is omitted (`Auto`), `snapPoint3d` in `router.js` prefers `L0` within `150m` unless the point sits `<= 15m` from an `L >= 1` node and `> 35m` from any `L0` street node. Explicit `L0`, `L1`, and `L-1` requests search within `150m`, fall back across layers within `1000m`, and record any fallback in `warnings[]`. Querying up to `LIMIT 5` origin and destination candidates handles disconnected sub-components.

Multi-segment stair and ramp chains (including `<= 30m` mid-stair landings) are solved in `ingest.js` Step E.6 via multi-source Dijkstra BFS between `L0` and `L1` horizontal anchors, linearly interpolating intermediate node heights by cumulative distance (`~4.5m` to `13.5m`).

## 4. Validation and failure analysis (Part 4)

### 4.1 Validation scenarios summary (`api/src/scenarios.js`)

The 6 presets exercise each elevation-aware rule and edge case via `POST /api/compare`:

| # | Scenario ID | Origin to Dest layers | Observed behavior (3D vs. 2D) |
| --- | --- | --- | --- |
| **01** | `highline-full-walk` | `L0` (Gansevoort) to `L1` (W 23rd) | 3D (`1078.2m`) climbs Gansevoort stairs (`+8.4m`) to `13.5m` ASL on `elevated-path \| L1`; 2D (`1047.9m`) flattens to `5.0m` with `2` 2D violations. |
| **02** | `highline-vs-street` | `L1` (W 18th HL) to `L0` (10th Ave & W 20th) | 2D (`192.8m`) drops off the viaduct via `1` false 2D link (`32.7m` jump); 3D (`211.4m`) walks to a real stair exit (`-8.1m` descent). |
| **03** | `highline-midroute-enter-exit` | `L0` (W 14th) to `L0` (W 23rd & 10th) | 3D (`836.7m`) ascends via elevator (`+8.2m`) onto the `13.5m` deck and descends (`-8.3m`) back to `L0`; 2D (`793.8m`) stays at `5.0m` with `2` 2D violations. |
| **04** | `brooklyn-bridge-crossing` | `L0` (City Hall) to `L0` (Cadman Plaza) | 3D (`1847.3m`) crosses one `1767.7m` `bridge \| L1` segment (`5.1m` to `39.0m` mid-span to `5.3m`, `+34.0m / -34.0m`); 2D flattens to `5.0m`. |
| **05** | `tenth-ave-street-short` | `L0` (10th Ave) to `L0` (10th Ave) | 3D (`182.9m`) stays on `L0` (`~5.4m`, 0 elevated segments); 2D (`171.1m`) takes `1` synthetic hop onto the overhead viaduct. |
| **06** | `missing-osm-fallback` | `L1` (off-corridor) to `L0` | Both modes route `151.5m`; 3D finds no `L1` node within `150m`, falls back to `L0` (`115.2m` away), and emits a notice in `warnings[]`. |

### 4.2 Concrete bugs discovered and fixed during backend verification

1. Un-layered Brooklyn Bridge embankment ways and park/greenway name collision: Scenario `04` initially split across `L0` and `L1` Promenade segments while ground paths named `"Brooklyn Bridge Park Greenway"` (`225523572`, `460581659`, `1257921507`, `1257995236`, `1369409669`) matched `/brooklyn\s*bridge/i`. Approaches `40534362`, `432550260`, `808611019`, and `1256165015` had `embankment=yes` without `layer` or `bridge` tags, and connector `439842773` had neither tag. Excluding `!/park|greenway/i.test(name)`, including `tags.embankment === 'yes'` in `isBrooklynBridgeDeck`, and adding Pass 2a (`<= 60m` Promenade connectors touching `L1` deck) merged Scenario `04` into one `1767.7m` `bridge|L1` segment (`5.1m` to `39.0m` to `5.3m`).
2. High Line mid-stair `layer=1` landings breaking elevation interpolation: stair climbs at W 18th St (`277945785`, `277945788`, `277945792`) and Gansevoort St jumped to `13.5m` or dropped to `L0` mid-flight because intermediate landings (`277945786`, `277885760`, `277885762`) carry `highway=footway, layer=1`, making them look like horizontal anchors. Classifying short (`<= 30m`) footway/path stubs between `stairs`/`ramp` ways (plus `<= 10m` unnamed top bridge stubs like `277945787`) as landing stubs regardless of `layer` let multi-source BFS interpolate `~4.5m` to `13.5m`.
3. Subway and private `highway=elevator` pollution and vehicular overpass cliffs: underground subway lifts (`402612886`, `7668123468`, `5008036404`), private lifts (`11136536202`), and distant non-deck lifts (`11002532986` in `highline.json`, `6562836986` in `brooklyn_bridge.json`) bridged unrelated layers, while vehicular `bridge=yes, layer=1` overpasses (`46481740`, `273019807`) created pedestrian height spikes. Filtering out `railway=subway_entrance`, negative `level`, `access=private`, and elevators `> 35m` from any elevated deck, clamping `VEHICULAR_HIGHWAYS` to `layer=0` `street`, and isolating `structuralElevation` by structure resolved both.
4. High Line viaduct vertex splitting for 2D snapping: long unsplit High Line ways only exposed junction endpoints in `nodes`, blocking `standard-2d` from snapping onto mid-block overhead coordinates. Enabling `splitEveryVertex` on `elevated-path`, `bridge`, `stairs`, and `ramp` ways turned consecutive shape vertices into routable nodes so `edges_2d` exposes overhead snapping targets while `edges_3d` preserves vertical isolation.

### 4.3 Remaining limitations and production scaling path

Ground elevation (`groundEle`) and bridge decks rely on analytical structural models rather than survey-grade LiDAR. `edges_3d` assumes every elevator is working and applies one pedestrian cost profile (stairs penalized at `1.6x`).

Scaling this design to city or global coverage involves three changes: partitioning OSM ingestion into PostGIS spatial tiles with contraction hierarchies (`CH` or `MML` in pgRouting/Valhalla) instead of loading a full extract into Node.js memory; adding accessibility profiles (for example, `step-free` with `stairs` `cost = -1` and live GTFS-RT / NYC Parks elevator outage feeds); and calibrating `structuralElevation` against a 1m LiDAR DSM masked by OSM building and bridge footprints.
