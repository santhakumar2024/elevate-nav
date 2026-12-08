const EARTH_RADIUS_M = 6371000;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

/**
 * Convert GeoJSON [lng, lat] pairs to Leaflet [lat, lng] pairs.
 */
export function toLatLngPath(coordinates) {
  if (!Array.isArray(coordinates)) return [];
  return coordinates
    .filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
    .map(([lng, lat]) => [lat, lng]);
}

/**
 * Compute geometric midpoint along a GeoJSON [lng, lat][] polyline, returned as [lat, lng].
 */
export function getSegmentMidpoint(coordinates) {
  const pts = toLatLngPath(coordinates);
  if (pts.length === 0) return null;
  if (pts.length === 1) return pts[0];

  let total = 0;
  const segLens = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const d = haversineMeters(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
    segLens.push(d);
    total += d;
  }

  if (total <= 0) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    return [(first[0] + last[0]) / 2, (first[1] + last[1]) / 2];
  }

  const half = total / 2;
  let acc = 0;
  for (let i = 0; i < segLens.length; i++) {
    const len = segLens[i];
    if (acc + len >= half) {
      const t = len > 0 ? (half - acc) / len : 0;
      const lat = pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t;
      const lng = pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t;
      return [lat, lng];
    }
    acc += len;
  }

  return pts[pts.length - 1];
}

/**
 * Compute Leaflet LatLngBounds tuple [[minLat, minLng], [maxLat, maxLng]]
 * guarded against empty segment arrays.
 */
export function getRouteBounds(elevationAware, standard2d, origin, destination) {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;

  const includeLatLng = (lat, lng) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  };

  const scanRoute = (route) => {
    if (!route || !Array.isArray(route.segments)) return;
    for (const seg of route.segments) {
      if (!Array.isArray(seg.coordinates)) continue;
      for (const coord of seg.coordinates) {
        if (Array.isArray(coord) && coord.length >= 2) {
          includeLatLng(coord[1], coord[0]);
        }
      }
    }
  };

  scanRoute(elevationAware);
  scanRoute(standard2d);

  if (origin) includeLatLng(origin.lat, origin.lng);
  if (destination) includeLatLng(destination.lat, destination.lng);

  if (!Number.isFinite(minLat) || !Number.isFinite(maxLat)) {
    return null;
  }

  if (Math.abs(maxLat - minLat) < 1e-5 && Math.abs(maxLng - minLng) < 1e-5) {
    const pad = 0.0012;
    return [
      [minLat - pad, minLng - pad],
      [maxLat + pad, maxLng + pad],
    ];
  }

  return [
    [minLat, minLng],
    [maxLat, maxLng],
  ];
}

/**
 * Interpolate geographic coordinate, layer, category, and elevation at `targetDistanceM`
 * along `route.segments`.
 */
export function interpolateRoutePoint(segments, targetDistanceM) {
  if (!Array.isArray(segments) || segments.length === 0 || !Number.isFinite(targetDistanceM)) {
    return null;
  }

  const clampedTarget = Math.max(0, targetDistanceM);
  let cumDist = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const segLen = Math.max(0, Number(seg.distance_m) || 0);
    const nextCum = cumDist + segLen;
    const isLast = i === segments.length - 1;

    if (clampedTarget <= nextCum || isLast) {
      const frac = segLen > 0 ? Math.min(1, Math.max(0, (clampedTarget - cumDist) / segLen)) : 0;
      const pts = toLatLngPath(seg.coordinates);
      let lat = 0;
      let lng = 0;

      if (pts.length === 0) {
        return null;
      } else if (pts.length === 1) {
        [lat, lng] = pts[0];
      } else {
        let polyLen = 0;
        const subLens = [];
        for (let j = 0; j < pts.length - 1; j++) {
          const d = haversineMeters(pts[j][0], pts[j][1], pts[j + 1][0], pts[j + 1][1]);
          subLens.push(d);
          polyLen += d;
        }
        if (polyLen <= 0) {
          [lat, lng] = pts[0];
        } else {
          const targetPoly = frac * polyLen;
          let polyAcc = 0;
          let placed = false;
          for (let j = 0; j < subLens.length; j++) {
            const sub = subLens[j];
            if (polyAcc + sub >= targetPoly || j === subLens.length - 1) {
              const localT = sub > 0 ? Math.min(1, Math.max(0, (targetPoly - polyAcc) / sub)) : 0;
              lat = pts[j][0] + (pts[j + 1][0] - pts[j][0]) * localT;
              lng = pts[j][1] + (pts[j + 1][1] - pts[j][1]) * localT;
              placed = true;
              break;
            }
            polyAcc += sub;
          }
          if (!placed) {
            [lat, lng] = pts[pts.length - 1];
          }
        }
      }

      const eleStart = Number(seg.eleStart_m) || 0;
      const eleEnd = Number(seg.eleEnd_m) || 0;
      const elevation_m = Math.round((eleStart + (eleEnd - eleStart) * frac) * 10) / 10;

      return {
        lat,
        lng,
        layer: seg.layer,
        category: seg.category,
        elevation_m,
        distance_m: Math.round(clampedTarget * 10) / 10,
      };
    }

    cumDist = nextCum;
  }

  return null;
}

function sampleProfileAtDistance(profile, distance) {
  if (!Array.isArray(profile) || profile.length === 0) return null;
  const maxD = profile[profile.length - 1].distance_m;
  if (distance < 0 || distance > maxD + 0.05) return null;

  const clamped = Math.min(distance, maxD);

  if (clamped <= profile[0].distance_m) {
    return {
      elevation_m: profile[0].elevation_m,
      layer: profile[0].layer,
      category: profile[0].category,
    };
  }

  for (let i = 0; i < profile.length - 1; i++) {
    const a = profile[i];
    const b = profile[i + 1];
    if (clamped >= a.distance_m && clamped <= b.distance_m) {
      const span = b.distance_m - a.distance_m;
      if (span <= 0) {
        return {
          elevation_m: b.elevation_m,
          layer: b.layer,
          category: b.category,
        };
      }
      const t = (clamped - a.distance_m) / span;
      const ele = Math.round((a.elevation_m + (b.elevation_m - a.elevation_m) * t) * 10) / 10;
      return {
        elevation_m: ele,
        layer: t >= 0.5 ? b.layer : a.layer,
        category: t >= 0.5 ? b.category : a.category,
      };
    }
  }

  const last = profile[profile.length - 1];
  return {
    elevation_m: last.elevation_m,
    layer: last.layer,
    category: last.category,
  };
}

/**
 * Build unified linear-distance series over [0, max(totalDist3d, totalDist2d)]
 * with `null` past each route's own domain so Recharts `connectNulls={false}`
 * never truncates or stretches the shorter route.
 */
export function buildUnifiedElevationSeries(profile3d = [], profile2d = []) {
  const p3 = Array.isArray(profile3d) ? profile3d : [];
  const p2 = Array.isArray(profile2d) ? profile2d : [];
  if (p3.length === 0 && p2.length === 0) return [];

  const distSet = new Set();
  for (const pt of p3) {
    if (Number.isFinite(pt.distance_m)) distSet.add(Math.round(pt.distance_m * 10) / 10);
  }
  for (const pt of p2) {
    if (Number.isFinite(pt.distance_m)) distSet.add(Math.round(pt.distance_m * 10) / 10);
  }

  const sortedDistances = Array.from(distSet).sort((a, b) => a - b);

  return sortedDistances.map((distance_m) => {
    const s3 = sampleProfileAtDistance(p3, distance_m);
    const s2 = sampleProfileAtDistance(p2, distance_m);
    return {
      distance_m,
      ele3d: s3 ? s3.elevation_m : null,
      layer3d: s3 ? s3.layer : null,
      category3d: s3 ? s3.category : null,
      ele2d: s2 ? s2.elevation_m : null,
      layer2d: s2 ? s2.layer : null,
      category2d: s2 ? s2.category : null,
    };
  });
}

/**
 * Build a single GeoJSON FeatureCollection exporting both elevation-aware (3D)
 * and standard-2d features plus origin/destination Point features.
 */
export function buildExportGeoJson(comparison, meta = {}) {
  const features = [];

  const e3dFeatures = comparison?.elevationAware?.geometry?.features || [];
  for (const f of e3dFeatures) {
    features.push({
      type: 'Feature',
      geometry: f.geometry,
      properties: {
        ...f.properties,
        routeMode: 'elevation-aware',
      },
    });
  }

  const s2dFeatures = comparison?.standard2d?.geometry?.features || [];
  for (const f of s2dFeatures) {
    features.push({
      type: 'Feature',
      geometry: f.geometry,
      properties: {
        ...f.properties,
        routeMode: 'standard-2d',
      },
    });
  }

  if (meta.origin && Number.isFinite(meta.origin.lat) && Number.isFinite(meta.origin.lng)) {
    features.push({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [meta.origin.lng, meta.origin.lat],
      },
      properties: {
        featureRole: 'origin',
        label: 'A',
        requestedLayer: meta.origin.layer ?? 'auto',
      },
    });
  }

  if (meta.destination && Number.isFinite(meta.destination.lat) && Number.isFinite(meta.destination.lng)) {
    features.push({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [meta.destination.lng, meta.destination.lat],
      },
      properties: {
        featureRole: 'destination',
        label: 'B',
        requestedLayer: meta.destination.layer ?? 'auto',
      },
    });
  }

  return {
    type: 'FeatureCollection',
    metadata: {
      exportedAt: new Date().toISOString(),
      scenarioId: meta.scenarioId || 'custom',
      landmark: meta.landmark || 'custom',
      diff: comparison?.diff || null,
    },
    features,
  };
}

/**
 * Parse "lat, lng" or "lat lng" text into validated { lat, lng } or null.
 */
export function parseCoordinateInput(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return null;
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) return null;
  return { lat, lng };
}
