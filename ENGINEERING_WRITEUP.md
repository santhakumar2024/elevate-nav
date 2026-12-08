# Engineering writeup: elevation- and layer-aware pedestrian routing (`elevate-nav`)

## 1. Problem understanding and assumptions

Standard pedestrian routers flatten streets and walkways onto a 2D graph. That model holds up on normal city grids, but it breaks on grade-separated structures like the High Line (a continuous `~13.5m` elevated park running above 10th Avenue in Chelsea) and the Brooklyn Bridge (a `~1.8 km` pedestrian promenade arching up to `~39.0m` over the East River).

Four things go wrong when you route across these corridors in 2D:

- **False crossings:** Where an elevated deck passes over a street without stairs, a ramp, or an elevator, proximity snapping or planar intersections create an impossible zero-cost jump between `layer >= 1` and `layer = 0`.
- **Snapping ambiguity:** A GPS coordinate along 10th Avenue sits within a few meters of both the ground sidewalk (`L0`) and the High Line deck (`L1`). Without layer context, the router guesses blindly.
- **Bare-earth DEM errors:** Elevation datasets like SRTM and USGS 3DEP strip away bridges and viaducts. A walk on the High Line or across the Brooklyn Bridge looks flat at `~4` to `6m` ground or river level instead of climbing `4.5m` to `13.5m` on stairs or crossing a `39.0m` arch.
- **Missing vertical cues:** Without stair, ramp, and elevator tags plus structural deck heights, navigation instructions skip level changes and leave walkers stranded below an overhead path.

Three assumptions shape this prototype. Pedestrian ways belong to three canonical layers (`L-1` for underpasses, `L0` for street level, and `L1` for elevated decks and bridges), and switching layers is allowed only via `stairs`, `ramp`, `elevator`, or explicit portals. Road overpasses (`primary`, `secondary`, `residential`, and similar classes tagged `bridge=yes` or `layer=1`, such as West 34th St and West 38th St) stay at `L0` street grade so walkers do not inherit fake elevation spikes. Finally, analytical deck models anchored to a `4.0` to `6.0m` ground baseline give cleaner vertical profiles for these two corridors than 30m DEMs or noisy Manhattan LiDAR DSMs.

## 2. Research findings and sources (Part 1)

### 2.1 OSM tag audit (`data/highline.json` and `data/brooklyn_bridge.json`)

Inspecting the two Overpass extracts shows heavy vertical tagging on main spans alongside missing tags on many approaches and connectors:

| Metric                        | `data/highline.json`                                             | `data/brooklyn_bridge.json`                                      |
| :---------------------------- | :--------------------------------------------------------------- | :--------------------------------------------------------------- |
| File size / elements          | 1,904,487 bytes / 10,070 (2,318 ways, 7,752 nodes)               | 4,036,178 bytes / 20,430 (4,727 ways, 15,703 nodes)              |
| Ways with `highway`           | 2,318                                                            | 4,727                                                            |
| Ways with `layer`             | 216 (2,102 missing = 90.7%)                                      | 158 (4,569 missing = 96.7%)                                      |
| Way `layer` distribution      | `1`:101, `2`:81, `3`:4, `-1`:23, `-2`:2, `-3`:4, `-5`:1          | `0`:4, `1`:41, `2`:9, `3`:14, `4`:7, `-1`:67, `-2`:16            |
| Ways with `level` / `bridge`  | `level`: 2 / `bridge`: 118                                       | `level`: 54 / `bridge`: 54                                       |
| Ways with `ele`               | 0 (100% missing)                                                 | 4 (99.9% missing; only `ele=3` / `ele=1`)                        |
| Ways with `incline`           | 96                                                               | 248                                                              |
| Ways with `highway=steps`     | 98                                                               | 267                                                              |
| Ways with `ramp` / `footway`  | 26 (`ramp` or `footway=ramp`)                                    | 48 (`ramp` or `footway=ramp`)                                    |
| Ways with `embankment`/`tunnel`| `embankment`: 0 / `tunnel`: 48                                  | `embankment`: 13 / `tunnel`: 76                                  |
| Nodes with `highway=elevator` | 8 (`ele`: 0, `level`: 12 across extract, `layer`: 0)             | 4 (`ele`: 37 across extract, `level`: 48 across extract, `layer`: 0) |

A few specific OSM patterns in these snapshots required explicit handling during ingestion:

- **High Line viaduct gaps:** Core deck ways carry `bridge=yes, layer=2` (`277885758`, `name="High Line"`), `bridge=covered, layer=1` (`277885765`), or `bridge=viaduct, incline=up, layer=2` (`1239166217`), while adjoining High Line segments `277885768` (`highway=footway, foot=yes`) and `1021760834` (`highway=footway, railway=adjacent`) omit both `layer` and `bridge`.
- **Mid-stair landings:** At W 18th St, stair flights (`277945785` at `layer=1`, plus `277945788` and `277945792` with `incline=up`) are separated by an intermediate landing `277945786` (`highway=footway, layer=1`) and a short top bridge stub `277945787` (`highway=footway, bridge=yes, layer=2`). Gansevoort St repeats this pattern on `277885760` and `277885762` (`highway=footway, layer=1`).
- **Non-deck elevators:** Only four of the 8 `highway=elevator` nodes in `highline.json` serve the High Line (`2823300832`, `2823833584`, `5208498559`, `5208498560`). The rest are subway station lifts (`402612886`, `7668123468` tagged `railway=subway_entrance, level=-1;0`), a private lift (`11136536202`, `access=private`), and an unrelated lift `> 35m` from any deck (`11002532986`). All 4 `highway=elevator` nodes in `brooklyn_bridge.json` are subway lifts (`5008036404`, `5008036510`, `6946758690`) or `> 35m` off the bridge (`6562836986`, `source=Mapbox`).
- **Brooklyn Bridge approaches and name collisions:** Main span ways (`375157261`, `439842769`, `439842776`, `439842780`, `439842783`, `439842787`, `439842790` at `layer=4`) and approaches (`808611022` at `layer=3`; `808611023`, `808611024`, `808611029`, `808611039`, `1228693967` at `layer=1`) connect to un-layered `embankment=yes` Promenade links (`40534362`, `432550260`, `808611019`, `808611028`, `808611040`, `808611045`, `1256165015`) and a `<= 60m` footway `439842773`. Meanwhile, ground paths along the waterfront (`225523572`, `460581659`, `1257921507`, `1257995236`, `1369409669`) carry `"Brooklyn Bridge Park Greenway"` in `name`.

### 2.2 Routing engine and elevation data trade-offs

OpenRouteService (ORS) ships with pedestrian profiles and SRTM lookups, but its graph builder is planar and bare-earth. Supporting `(osm_id, layer)` node duplication, stair-chain interpolation, and a dual-graph (`edges_3d` vs. `edges_2d`) comparison would mean rewriting core Java graph-building code. PostgreSQL/PostGIS with pgRouting (`pgr_dijkstra`) gives direct relational control over `(osm_id, layer)` keys, spatial snapping (`ST_DWithin`, `ST_Intersects`), edge weights, and repeatable 2D vs. 3D diffs.

For heights, SRTM (~30m) and USGS 3DEP bare-earth DTMs drop the Brooklyn Bridge onto the river (`0m`) and the High Line onto 10th Avenue (`~5m`). Raw LiDAR DSMs retain bridge decks, though Midtown skyscrapers and street trees add spikes. Using analytical deck models avoids both problems: ground nodes follow a `4.0` to `6.0m` baseline (`groundEle`), underpasses sit at `groundEle - 3.5m`, High Line `layer >= 1` decks sit at `13.5m` ASL, non-landmark pedestrian bridges sit at `groundEle + 3.0m`, and the Brooklyn Bridge Promenade climbs linearly from `5.0m` to `10.0m` on its approaches before arching along `10.0 + 29.0 * 4u(1-u)` to `39.0m` ASL at mid-span.

## 3. Architecture and technical decisions (Part 2)

### 3.1 Selected hybrid architecture and rejected alternatives

`elevate-nav` splits the work between PostGIS/pgRouting (`db/init.sql`, `api/src/ingest.js`, `api/src/router.js`), a Node.js postprocessor (`api/src/postprocess.js`), and a React + Vite + Leaflet/Recharts frontend (`web/`).

We rejected pure postprocessing on ORS output because once a 2D search snaps onto the wrong layer or jumps off a viaduct mid-block, postprocessing cannot reconstruct a legal stair route. We also passed on forking ORS or GraphHopper, since maintaining custom Java `FlagEncoder` builds slows down iteration on OSM heuristics and makes side-by-side 2D/3D comparisons awkward.

The dual-graph PostGIS + Node.js setup handles each piece cleanly:

- `nodes` keys every physical vertex by `(osm_id, layer)`, keeping `L-1`, `L0`, and `L1` disconnected except along `stairs`, `ramp`, and `elevator` shafts.
- `edges_3d` applies calibrated pedestrian weights (`elevated-path: 0.72x`, `street: 1.0x`, `underpass: 1.1x`, `ramp: 1.15x`, `bridge: 1.0x + min(0.25, 2|Δele|/len)`, `stairs: 1.6x`, `elevator: max(len, 15.0m)`).
- `edges_2d` clones the same ways flattened to `5.0m` with unit-length cost and adds `is_false_2d_link = TRUE` shortcuts wherever an `L >= 1` node or edge passes within `10m` (Rule H2a) or crosses / passes within `8m` (Rule H2b) of an `L0` street or underpass without a real 3D link.
- `postprocess.js` merges consecutive segments sharing category, layer, and name, builds `elevationProfile`, summarizes ascent/descent deltas, and emits turn-by-turn `cues` (flagging `"Warning: Impossible 2D jump..."` on false-2D links).

### 3.2 Missing OSM tags, snapping ambiguity, and elevation continuity

`ingest.js` rescues un-layered High Line ways (`277885768`, `1021760834`) via `/high\s*line/i` matching, paired with an `isHighLineDeck` guard so `incline=up + layer=2` viaduct way `1239166217` stays `elevated-path` rather than turning into a ramp. Un-layered Brooklyn Bridge Promenade connectors (`40534362`, `439842773`) are recovered via `embankment=yes` and Pass 2a (`<= 60m` Promenade footways touching the `L1` deck).

When `origin.layer` or `destination.layer` is omitted (`Auto`), `snapPoint3d` in `router.js` prefers `L0` within `150m`, switching to `L >= 1` only if the coordinate lies `<= 15m` from an elevated node and `> 35m` from any street node. Explicit `L0`, `L1`, and `L-1` requests search within `150m`, fall back across layers within `1000m`, and append a notice to `warnings[]`. Fetching `LIMIT 5` candidates per endpoint routes around tiny disconnected OSM stubs.

Multi-segment stair and ramp chains (including `<= 30m` landings) are solved in `ingest.js` Step E.6 with multi-source Dijkstra BFS between `L0` and `L1` horizontal anchors, interpolating intermediate heights linearly by cumulative path distance (`~4.5m` to `13.5m`).

## 4. Validation and failure analysis (Part 4)

### 4.1 Validation scenarios summary (`api/src/scenarios.js`)

All 6 presets were run through `POST /api/compare` against the live PostGIS graph:

| #  | Scenario ID                   | Origin to Dest layers                  | Observed 3D vs. 2D behavior                                                                                                                  |
| :- | :---------------------------- | :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| 01 | `highline-full-walk`          | `L0` (Gansevoort) to `L1` (W 23rd)     | 3D (`1078.2m`) climbs Gansevoort stairs (`+8.4m`) to `13.5m` on `elevated-path \| L1`; 2D (`1047.9m`) stays flat at `5.0m` (`2` violations). |
| 02 | `highline-vs-street`          | `L1` (W 18th HL) to `L0` (10th & 20th) | 2D (`192.8m`) drops off the viaduct via `1` false link (`32.7m` jump); 3D (`211.4m`) stays on deck until real stairs (`-8.1m` descent).      |
| 03 | `highline-midroute-enter-exit`| `L0` (W 14th) to `L0` (W 23rd & 10th)  | 3D (`836.7m`) rides an elevator up (`+8.2m`) onto the `13.5m` deck and down (`-8.3m`) to `L0`; 2D (`793.8m`) stays at `5.0m` (`2` violations).|
| 04 | `brooklyn-bridge-crossing`    | `L0` (City Hall) to `L0` (Cadman)      | 3D (`1847.3m`) crosses one `1767.7m` `bridge \| L1` span (`5.1m` to `39.0m` to `5.3m`, `+34.0m / -34.0m`); 2D flattens to `5.0m`.             |
| 05 | `tenth-ave-street-short`      | `L0` (10th Ave) to `L0` (10th Ave)     | 3D (`182.9m`) stays strictly at `L0` (`~5.4m`, 0 elevated segments); 2D (`171.1m`) takes `1` synthetic hop onto the overhead viaduct.        |
| 06 | `missing-osm-fallback`        | `L1` (off-corridor) to `L0`            | Both route `151.5m`; 3D finds no `L1` node within `150m`, falls back to `L0` (`115.2m` away), and returns a notice in `warnings[]`.          |

### 4.2 Concrete bugs discovered and fixed during verification

#### 1. Brooklyn Bridge un-layered embankments and greenway collision

Scenario `04` initially broke into `L0` and `L1` fragments along the Promenade, while ground paths named `"Brooklyn Bridge Park Greenway"` (`225523572`, `460581659`, `1257921507`, `1257995236`, `1369409669`) matched `/brooklyn\s*bridge/i`. Approaches `40534362`, `432550260`, `808611019`, and `1256165015` carried `embankment=yes` without `layer` or `bridge` tags, and connector `439842773` had neither tag.

Excluding `!/park|greenway/i.test(name)`, treating `tags.embankment === 'yes'` as `isBrooklynBridgeDeck`, and adding Pass 2a (`<= 60m` Promenade connectors touching the `L1` deck) merged Scenario `04` into a single `1767.7m` `bridge|L1` segment (`5.1m` to `39.0m` to `5.3m`).

#### 2. High Line mid-stair `layer=1` landings

Stair climbs at W 18th St (`277945785`, `277945788`, `277945792`) and Gansevoort St jumped straight to `13.5m` or dropped to `L0` mid-flight because intermediate landings (`277945786`, `277885760`, `277885762`) are tagged `highway=footway, layer=1`, making them look like horizontal anchors.

Classifying short (`<= 30m`) footway/path stubs between `stairs`/`ramp` ways (plus `<= 10m` unnamed top bridge stubs like `277945787`) as landing stubs regardless of `layer` let multi-source BFS interpolate `~4.5m` to `13.5m` across the full staircase.

#### 3. Subway/private elevators and vehicular overpass cliffs

Underground subway lifts (`402612886`, `7668123468`, `5008036404`), private lifts (`11136536202`), and distant non-deck lifts (`11002532986` in `highline.json`, `6562836986` in `brooklyn_bridge.json`) falsely bridged unrelated layers, while vehicular `bridge=yes, layer=1` overpasses (`46481740`, `273019807`) created pedestrian height spikes.

Filtering out `railway=subway_entrance`, negative `level`, `access=private`, and elevators `> 35m` from any elevated deck, clamping `VEHICULAR_HIGHWAYS` to `layer=0` `street`, and isolating `structuralElevation` by structure resolved both.

#### 4. High Line viaduct vertex splitting for 2D snapping

Long unsplit High Line ways only exposed junction endpoints in `nodes`, so `standard-2d` could not snap onto mid-block overhead coordinates for comparison tests. Enabling `splitEveryVertex` on `elevated-path`, `bridge`, `stairs`, and `ramp` ways turned consecutive shape vertices into routable nodes, exposing realistic 2D snapping targets while `edges_3d` kept vertical isolation intact.

### 4.3 Remaining limitations and production scaling path

Ground elevation (`groundEle`) and bridge decks rely on analytical formulas rather than survey-grade LiDAR. In addition, `edges_3d` assumes every mapped elevator is working and applies one pedestrian cost profile (`stairs` penalized at `1.6x`).

Scaling to city or global production requires three upgrades: partitioning OSM ingestion into PostGIS spatial tiles with contraction hierarchies (`CH` or `MML` in pgRouting/Valhalla) instead of loading full extracts in Node.js memory; adding accessibility profiles (`step-free` with `stairs` `cost = -1` backed by live GTFS-RT or NYC Parks elevator outage feeds); and calibrating `structuralElevation` against a 1m LiDAR DSM masked by OSM building and bridge footprints.
