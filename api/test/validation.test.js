import './register-db-mock.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  buildGraphFromOsm,
  isWayPedestrianAccessible,
  isNodePedestrianBlocked,
} = await import('../src/ingest.js');
const { computeRoute, RouteNotFoundError } = await import('../src/router.js');
const { postprocessRoute } = await import('../src/postprocess.js');
const { SCENARIOS } = await import('../src/scenarios.js');
const { computePoiAccessibilityComparison, ELEVATION_POIS } = await import('../src/pois.js');
const { ensureSeeded } = await import('./in-memory-db.js');

let graphState;

test.before(async () => {
  graphState = await ensureSeeded(buildGraphFromOsm);
});

test('1a. isWayPedestrianAccessible and isNodePedestrianBlocked rules', () => {
  assert.equal(isWayPedestrianAccessible({ highway: 'footway', foot: 'no' }), false);
  assert.equal(isWayPedestrianAccessible({ highway: 'pedestrian', access: 'no' }), false);
  assert.equal(isWayPedestrianAccessible({ highway: 'steps', access: 'private' }), false);
  assert.equal(isWayPedestrianAccessible({ highway: 'footway', foot: 'private' }), false);
  assert.equal(isWayPedestrianAccessible({ highway: 'service', access: 'customers' }), false);
  assert.equal(isWayPedestrianAccessible({ highway: 'cycleway' }), false);
  assert.equal(isWayPedestrianAccessible({ highway: 'cycleway', foot: 'no' }), false);

  // Valid pedestrian overrides & corridors
  assert.equal(
    isWayPedestrianAccessible({ highway: 'residential', access: 'no', foot: 'yes' }),
    true
  );
  assert.equal(
    isWayPedestrianAccessible({ highway: 'cycleway', segregated: 'yes' }),
    true
  );
  assert.equal(
    isWayPedestrianAccessible({ highway: 'footway', bridge: 'yes', layer: '1' }),
    true
  );

  // Blocked barrier nodes
  assert.equal(isNodePedestrianBlocked({ barrier: 'gate', access: 'private' }), true);
  assert.equal(isNodePedestrianBlocked({ barrier: 'gate', locked: 'yes' }), true);
  assert.equal(isNodePedestrianBlocked({ barrier: 'lift_gate', access: 'no', foot: 'yes' }), false);
  assert.equal(isNodePedestrianBlocked({ highway: 'elevator', access: 'yes' }), false);
});

test('1b. Restricted real NYC OSM ways & private elevators excluded from edges_3d', () => {
  const includedWayIds = new Set(
    Array.from(graphState.edges3dById.values())
      .map((e) => e.osm_way_id)
      .filter((id) => id !== null)
  );

  // Real restricted OSM way IDs verified in High Line & Brooklyn Bridge extracts
  const excludedIds = [
    1023877019, // High Line extract: footway foot=no access=private
    1023877021, // High Line extract: footway foot=no access=private
    1239145223, // High Line extract: pedestrian access=no
    888695623, // High Line extract: foot=private
    1217245478, // High Line extract: foot=private
    440268553, // Hudson River Greenway: cycleway foot=no
    5676929, // Brooklyn Bridge extract: Anchorage Place pedestrian access=no
    1015670169, // Brooklyn Bridge extract: steps access=private
  ];

  for (const wayId of excludedIds) {
    assert.equal(
      includedWayIds.has(wayId),
      false,
      `Restricted OSM way ${wayId} must not be present in edges_3d`
    );
  }

  // Park Row (access=no, foot=yes) in Brooklyn Bridge extract should stay walkable
  assert.equal(
    includedWayIds.has(46116332),
    true,
    'Park Row (way 46116332, access=no + foot=yes) must remain walkable'
  );

  // Private elevator 11136536202 must not have any elevator edge
  const elevatorOsmIds = new Set(
    Array.from(graphState.edges3dById.values())
      .filter((e) => e.category === 'elevator')
      .flatMap((e) => [
        graphState.nodesById.get(e.source)?.osm_id,
        graphState.nodesById.get(e.target)?.osm_id,
      ])
  );
  assert.equal(elevatorOsmIds.has(11136536202), false, 'Private elevator 11136536202 excluded');
  assert.equal(elevatorOsmIds.has(5208498559), true, 'Public High Line elevator 5208498559 included');
  assert.equal(elevatorOsmIds.has(5208498560), true, 'Public High Line elevator 5208498560 included');
});

test('2. Strict 3D vertical transitions only connect layers via stairs, ramp, elevator, or underpass portals', async () => {
  const elevatedConnectorCategories = new Set(['stairs', 'ramp', 'elevator']);
  const undergroundConnectorCategories = new Set(['stairs', 'ramp', 'elevator', 'underpass']);

  for (const edge of graphState.edges3dById.values()) {
    const src = graphState.nodesById.get(edge.source);
    const dst = graphState.nodesById.get(edge.target);
    assert.ok(src && dst, 'Edge endpoints must exist in nodes');
    if (src.layer !== dst.layer) {
      const touchesElevated = src.layer >= 1 || dst.layer >= 1;
      const allowed = touchesElevated ? elevatedConnectorCategories : undergroundConnectorCategories;
      assert.equal(
        allowed.has(edge.category),
        true,
        `Cross-layer 3D edge ${edge.id} (${edge.name || edge.highway}, layer ${src.layer}->${dst.layer}) must have valid connector category, got "${edge.category}"`
      );
    }
  }

  // Unavailable layer with strictLayer=true rejects gracefully instead of fake snapping
  await assert.rejects(
    () =>
      computeRoute({
        origin: { lat: 40.7448, lng: -74.0015, layer: 1 }, // 9th Ave & W 20th St: ground-only street intersection (>450m from High Line)
        destination: { lat: 40.7444, lng: -74.0065, layer: 0 },
        mode: 'elevation-aware',
        strictLayer: true,
      }),
    RouteNotFoundError
  );
});

test('3. Elevation-aware POIs demonstrate 2D proximity vs real 3D pedestrian accessibility', async () => {
  const result = await computePoiAccessibilityComparison();
  assert.equal(result.comparisons.length, ELEVATION_POIS.length);

  const corner = result.comparisons.find((p) => p.id === 'tenth-ave-19th-corner');
  const w18 = result.comparisons.find((p) => p.id === 'highline-w18th-terrace');
  const w23 = result.comparisons.find((p) => p.id === 'highline-w23rd-lawn');
  assert.ok(corner && w18 && w23);

  // Corner directly beside W 19th St (no stair access there) is closest in 2D straight-line!
  assert.ok(
    corner.straightLineDistance_m < w18.straightLineDistance_m,
    '2D straight-line puts 10th Ave & W 19th St corner closer than High Line W 18th St deck'
  );
  assert.equal(corner.proximityRank, 1);

  // Actual 3D walking flips the ranking: W 18th St on the High Line is faster & shorter to walk!
  assert.equal(result.rankDiverged, true);
  assert.equal(w18.accessibilityRank, 1);
  assert.ok(
    w18.elevationAware.walkingTime_s < corner.elevationAware.walkingTime_s,
    `Same-level High Line POI (${w18.elevationAware.walkingTime_s}s) must be faster to reach than street-level W 19th (${corner.elevationAware.walkingTime_s}s)`
  );
  assert.ok(
    corner.elevationAware.walkingDistance_m > corner.straightLineDistance_m * 3.0,
    `Expected major pedestrian detour via W 18th St stairs (walk=${corner.elevationAware.walkingDistance_m}m vs 2D=${corner.straightLineDistance_m}m)`
  );
  assert.ok(
    corner.elevationAware.verticalTransitions.length > 0,
    'Reaching L0 street POI from L1 High Line must traverse a verified vertical transition'
  );
  assert.ok(corner.elevationAware.descent_m >= 7.0, 'Must descend ~9m from High Line to street');

  // Same-level L1 Overlook has zero stairs/descent and arrives directly on High Line
  assert.equal(w18.elevationAware.descent_m, 0);
  assert.ok(result.proximityVsAccessInsight.length > 20);
});

test('4. Human-friendly cues include vertical transitions, walking times, and POI destination', async () => {
  const result = await computePoiAccessibilityComparison();
  const corner = result.comparisons.find((p) => p.id === 'tenth-ave-19th-corner');

  const cueTexts = corner.elevationAware.cues.map((c) => c.text);
  assert.ok(
    cueTexts.some((t) => /stairs|elevator|ramp/i.test(t)),
    `Expected cue describing stairs/elevator transition, got: ${cueTexts.join(' | ')}`
  );
  assert.ok(
    cueTexts[cueTexts.length - 1].includes('10th Ave & W 19th St Corner'),
    `Expected arrival cue to include POI name, got: ${cueTexts[cueTexts.length - 1]}`
  );
  assert.ok(corner.elevationAware.summary.walkingTime_s > 0);
  assert.ok(corner.elevationAware.summary.walkingTime_min > 0);
});

test('5. All 6 NYC scenarios pass in both standard-2d and elevation-aware without regressions', async () => {
  assert.equal(SCENARIOS.length, 6);

  for (const scenario of SCENARIOS) {
    const [raw2d, raw3d] = await Promise.all([
      computeRoute({ origin: scenario.origin, destination: scenario.destination, mode: 'standard-2d' }),
      computeRoute({ origin: scenario.origin, destination: scenario.destination, mode: 'elevation-aware' }),
    ]);

    const res2d = postprocessRoute(raw2d, { destinationName: scenario.name });
    const res3d = postprocessRoute(raw3d, { destinationName: scenario.name });

    assert.ok(res3d.geometry.features.length > 0, `${scenario.id}: 3D geometry must be non-empty`);
    assert.ok(res3d.elevationProfile.length >= 2, `${scenario.id}: 3D profile must exist`);
    assert.ok(res3d.cues.length >= 2, `${scenario.id}: 3D cues must exist`);
    assert.ok(res3d.summary.walkingTime_s > 0, `${scenario.id}: walkingTime_s > 0`);

    if (scenario.id === 'highline-vs-street') {
      assert.ok(
        res2d.summary.false2dJumpsDetected >= 1,
        'highline-vs-street 2D baseline must show false 2D shortcut warning'
      );
      assert.equal(res3d.summary.false2dJumpsDetected, 0);
      assert.ok(
        res3d.summary.totalDistance_m > res2d.summary.totalDistance_m,
        'highline-vs-street 3D walk must take real stair/elevator exit rather than false 2D jump'
      );
    }

    if (scenario.id === 'brooklyn-bridge-crossing') {
      assert.ok(
        res3d.summary.maxElevation_m >= 35.0,
        `Brooklyn Bridge mid-span should reach ~39m, got ${res3d.summary.maxElevation_m}`
      );
    }

    if (scenario.id === 'tenth-ave-street-short') {
      assert.equal(
        res3d.summary.usesElevatedStructure,
        false,
        'Short street-level trip must NOT detour up onto the High Line'
      );
    }

    if (scenario.id === 'missing-osm-fallback') {
      assert.ok(
        res3d.warnings.length > 0,
        'missing-osm-fallback must emit a transparent layer fallback warning'
      );
    }
  }
});
