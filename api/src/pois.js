import { computeRoute } from './router.js';
import { postprocessRoute } from './postprocess.js';

export const DEFAULT_POI_ORIGIN = {
  lat: 40.7455,
  lng: -74.0063,
  layer: 1,
  label: 'High Line Deck at W 19th St (L1)',
};

export const ELEVATION_POIS = [
  {
    id: 'tenth-ave-19th-corner',
    name: '10th Ave & W 19th St Corner',
    levelLabel: 'Street Level (L0)',
    landmark: 'High Line / Chelsea',
    description:
      'Street-level corner directly beside the High Line at W 19th St (where no stair exit exists). Closest in 2D proximity (~35m), yet requires detouring to W 18th St stairs and descending ~9m.',
    point: { lat: 40.7454, lng: -74.0059, layer: 0 },
  },
  {
    id: 'highline-w18th-terrace',
    name: 'High Line W 18th St Deck',
    levelLabel: 'Elevated Deck (L1)',
    landmark: 'High Line',
    description:
      'Elevated seating terrace one block south on the continuous High Line viaduct—more than 2x farther in 2D straight-line distance than the W 19th St sidewalk, yet faster on foot with zero stairs.',
    point: { lat: 40.7448, lng: -74.0066, layer: 1 },
  },
  {
    id: 'highline-w23rd-lawn',
    name: 'High Line W 23rd St Lawn',
    levelLabel: 'Elevated Deck (L1)',
    landmark: 'High Line',
    description:
      'Elevated lawn four blocks north along the High Line deck, illustrating continuous same-layer traversal without dropping to street grade.',
    point: { lat: 40.7479, lng: -74.0049, layer: 1 },
  },
];

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

export async function computePoiAccessibilityComparison({
  origin = DEFAULT_POI_ORIGIN,
  pois = ELEVATION_POIS,
} = {}) {
  const results = [];

  for (const poi of pois) {
    const straightLineDistance_m = round1(
      haversineMeters(origin.lat, origin.lng, poi.point.lat, poi.point.lng)
    );

    const [raw3d, raw2d] = await Promise.all([
      computeRoute({ origin, destination: poi.point, mode: 'elevation-aware' }),
      computeRoute({ origin, destination: poi.point, mode: 'standard-2d' }),
    ]);

    const processed3d = postprocessRoute(raw3d, { destinationName: poi.name });
    const processed2d = postprocessRoute(raw2d, { destinationName: poi.name });

    const verticalTransitions = processed3d.segments
      .filter((s) => s.category === 'stairs' || s.category === 'ramp' || s.category === 'elevator')
      .map((s) => s.category);

    const walkingDistance_m = processed3d.summary.totalDistance_m;
    const detourFactor =
      straightLineDistance_m > 0
        ? Math.round((walkingDistance_m / straightLineDistance_m) * 100) / 100
        : 1;

    results.push({
      id: poi.id,
      name: poi.name,
      levelLabel: poi.levelLabel,
      landmark: poi.landmark,
      description: poi.description,
      point: poi.point,
      straightLineDistance_m,
      elevationAware: {
        walkingDistance_m,
        walkingTime_s: processed3d.summary.walkingTime_s,
        walkingTime_min: processed3d.summary.walkingTime_min,
        ascent_m: processed3d.summary.totalAscent_m,
        descent_m: processed3d.summary.totalDescent_m,
        detourFactor,
        verticalTransitions,
        cues: processed3d.cues,
        summary: processed3d.summary,
        geometry: processed3d.geometry,
        elevationProfile: processed3d.elevationProfile,
        segments: processed3d.segments,
      },
      standard2d: {
        walkingDistance_m: processed2d.summary.totalDistance_m,
        walkingTime_s: processed2d.summary.walkingTime_s,
        walkingTime_min: processed2d.summary.walkingTime_min,
        false2dJumpsDetected: processed2d.summary.false2dJumpsDetected,
        summary: processed2d.summary,
        cues: processed2d.cues,
      },
    });
  }

  const byProximity = [...results].sort(
    (a, b) => a.straightLineDistance_m - b.straightLineDistance_m
  );
  const byAccess = [...results].sort(
    (a, b) =>
      a.elevationAware.walkingTime_s - b.elevationAware.walkingTime_s ||
      a.elevationAware.walkingDistance_m - b.elevationAware.walkingDistance_m
  );

  for (const item of results) {
    item.proximityRank = byProximity.findIndex((p) => p.id === item.id) + 1;
    item.accessibilityRank = byAccess.findIndex((p) => p.id === item.id) + 1;
    item.rankChanged = item.proximityRank !== item.accessibilityRank;
  }

  const closest2d = byProximity[0] || null;
  const fastest3d = byAccess[0] || null;
  const rankDiverged =
    Boolean(closest2d && fastest3d && closest2d.id !== fastest3d.id) ||
    results.some((r) => r.rankChanged);

  const proximityVsAccessInsight =
    closest2d && fastest3d && closest2d.id !== fastest3d.id
      ? `2D proximity ranks "${closest2d.name}" closest (${closest2d.straightLineDistance_m}m straight-line), but real 3D pedestrian routing reaches "${fastest3d.name}" faster (${fastest3d.elevationAware.walkingTime_s}s / ${fastest3d.elevationAware.walkingDistance_m}m on same level vs. ${closest2d.elevationAware.walkingTime_s}s / ${closest2d.elevationAware.walkingDistance_m}m with vertical transition).`
      : 'Elevation-aware POI distances, walking times, and level transitions computed across the 3D pedestrian graph.';

  return {
    origin,
    comparisons: results,
    rankDiverged,
    proximityVsAccessInsight,
  };
}
