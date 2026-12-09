# GitHub push, email reply, and 1-hour technical discussion prep

## 1. Push the latest changes to GitHub

Your code changes from the video (`api/src/*`, `api/test/*`, `api/package.json`, `web/src/*`) are already committed locally on `main` in commit `1a562f6` (`feat: add routing API, and elevation-aware web UI`). Run these commands in PowerShell (`E:\jaunt\elevate-nav`) to include the updated docs and push to `origin/main`:

```powershell
git add README.md ELEVATION_AND_ACCESS_UPDATES.md
git commit -m "docs: add update notes, POI endpoints, and automated test docs"
git push origin main
```

Optional: if you also want `PROJECT_WALKTHROUGH.md` on GitHub, include it in `git add`. You can keep `DEMO_SCRIPT.md`, `DEMO2_SCRIPT.md`, and this prep file local.

---

## 2. Email reply draft (send after `git push origin main`)

Subject: Re: Updated demo video and repository - jaunt-elevation-router

Hi [Team/Reviewer Name],

I've pushed the latest updates from the demo video to GitHub (`https://github.com/santhakumar2024/elevate-nav`, `main` branch).

Most of the work went into tightening what actually counts as walkable in OpenStreetMap. Before this pass, `footway` and `pedestrian` tags in `api/src/ingest.js` were overriding explicit `foot=no` and `access=no` denials. Private walkways, locked barrier nodes, bike-only cycleways along the Hudson River Greenway, and private elevator `11136536202` were all getting pulled into the graph. I added explicit access checks so those get filtered out cleanly (`108` ways and `7` nodes dropped in the High Line extract; `312` ways and `12` nodes around the Brooklyn Bridge). But streets closed to cars that still allow walking, like Park Row (`access=no` with `foot=yes`), stay open. After rebuilding Postgres, the graph size dropped from `12,628` nodes and `17,896` 3D edges down to `10,610` nodes and `14,498` 3D edges (with `953` false-2D links).

Writing an automated invariant check for layer crossings paid off right away. It caught three Brooklyn Bridge Promenade approach footways (`32922945`, `46177118`, `111768307`) crossing between street level (`L0`) and the bridge deck (`L1`) while tagged as flat streets because OSM left off `ramp=yes`. Those now classify as ramps, bringing flat cross-layer street edges down to zero. For missing connections, Scenario 6 still falls back with a warning banner by default so the UI doesn't silently fail, and clients can pass `strictLayer: true` to `/api/route` or `/api/compare` if they want a strict HTTP `404` when no stairs or elevators connect the requested layers.

On the POI side (`api/src/pois.js` and the left sidebar in the UI), I set up a three-way check starting mid-block on the High Line at West 19th St (`L1`), where there's no stair exit right beside you. A flat 2D lookup picks `10th Ave & W 19th St Corner` down at street level as #1 because it sits `35.5m` away horizontally, and Standard 2D tries to send you straight off the viaduct in `47.7m` (`35s`). On foot in 3D, you actually have to walk north to the West 20th St stairs (`-8.2m`) and loop back along 10th Ave (`202.4m`, taking `3.2 min`). By contrast, `High Line W 18th St Deck` is `81.8m` away in straight-line distance, yet takes `78.9m` (`58s`) along the same deck with zero stairs, making it over three times faster to reach. I also added segment walking-time estimates (`1.35 m/s` base speed plus climb/descent effort and `22s` elevator waits), the `Walk Time` readout in the bottom dock, and POI names in arrival cues.

Running `npm --prefix api test` (`api/test/validation.test.js`) runs 6 automated tests directly against our ingestion, routing, POI, and cue code over the bundled OSM extracts. All 6 pass with zero failures. Full notes on the assumptions and limitations are in `ELEVATION_AND_ACCESS_UPDATES.md` at the repo root.

For tomorrow's 1-hour technical discussion on December 10, I'm free during **[pick: 12 PM - 2 PM IST / 3 PM - 5 PM IST]**. Let me know which window works best for you.

Best,
Santhakumar

---

## 3. 1-hour technical discussion walkthrough plan

Keep `http://localhost:5173`, `api/src/ingest.js`, `api/src/router.js`, `api/src/pois.js`, and `api/test/validation.test.js` open on your screen.

### Suggested agenda

1. **Minutes 0 to 10: Hybrid architecture and graph schema**
   - Why we kept `edges_3d` (keyed by `(osm_id, layer)`) and `edges_2d` (flattened `5.0m` elevation + Rules H2a/H2b false-2D links) side by side in PostgreSQL 17 + PostGIS 3.5 + pgRouting 4.0.
   - Explain why bare-earth DEMs fail on elevated structures (`5m` water level under Brooklyn Bridge vs. our parabolic `39m` arch model and `13.5m` High Line deck).

2. **Minutes 10 to 25: Pedestrian access fixes and vertical transitions**
   - Walk through `isWayPedestrianAccessible` and `isNodePedestrianBlocked` in `api/src/ingest.js`.
   - Show the difference between `foot=no` on a `footway` vs. `access=no` + `foot=yes` on Park Row (`46116332`).
   - Explain Step D vertex splitting at blocked barriers and Step E elevator filtering (`<= 35m` from elevated deck, excluding subway and `access=private` elevators).
   - Explain the cross-layer Brooklyn Bridge Promenade `ramp` fix (`32922945`, `46177118`, `111768307`) caught by automated testing, and how `strictLayer: true` vs. Scenario 06 fallback works in `api/src/router.js`.

3. **Minutes 25 to 40: Elevation-aware POIs and walking cues**
   - Click `10th Ave & W 19th St Corner` in the live UI to show how straight-line proximity (`35.5m`) disagrees with 3D accessibility (`202.4m` / `3.2 min` vs. `High Line W 18th St Deck` at `78.9m` / `58s`).
   - Show `api/src/postprocess.js`: `mergeSegments`, `estimateSegmentTimeSec`, `buildCues` state machine (`street -> stairs -> elevated-path`, `bridge` climb/descent, `Arrive at <POI>`).

4. **Minutes 40 to 55: Automated testing, trade-offs, and scaling**
   - Run `npm --prefix api test` live and explain `api/test/register-db-mock.mjs` + `api/test/in-memory-db.js` (testing unmodified routing/ingestion code without requiring a live Postgres daemon on CI).
   - Cover honest limitations: static OSM access tags vs. live elevator outage feeds (like MTA/NYC Parks accessibility feeds), fixed `1.35 m/s` + climb/stair/elevator penalties vs. traffic signals, and scaling via regional tiled OSM extracts + LiDAR DSMs outside NYC.

### Likely reviewer questions and concise answers

- **Why keep `access=no` + `foot=yes` roads instead of dropping every `access=no` way?**
  In OpenStreetMap, pedestrian plazas or car-free streets like Park Row are often tagged `access=no` (no general motor traffic) alongside `foot=yes`. Checking `foot` precedence keeps real walking corridors connected while blocking genuinely closed paths.
- **Why did the Brooklyn Bridge approaches get classified as `street` before?**
  OSM contributors tagged the mid-span as `bridge=yes` and `layer=1`, while leaving the sloped concrete ramps leading up from Manhattan/Brooklyn tagged simply as `highway=footway` without `ramp=yes`. Because one endpoint touches `bridgeDeckOsm` at `L1` and the other sits at `L0`, our cross-layer check caught them and reclassified those segments as `ramp`.
- **Why does your POI example flip rankings?**
  Because accessibility depends on where stairs, ramps, and elevators actually exist. Mid-block at W 19th St on the High Line, a horizontal gap of `35.5m` requires walking to W 20th St stairs, descending `8.2m`, and looping back (`202.4m`, `190s`), so staying on `L1` for `High Line W 18th St Deck` (`78.9m`, `58s`) is over three times faster.
- **How do you guarantee tests stay accurate if the SQL queries in `router.js` change?**
  The host test harness intercepts `db.js` SQL shapes for fast CI runs (<1s), and we also run live checks against `jaunt-elevation-db` (`PostgreSQL 17 + PostGIS + pgRouting`) for full Rule H2b geometry verification. Running integration tests against an ephemeral Testcontainers Postgres instance is the natural next step for CI.
