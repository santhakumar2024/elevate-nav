function round1(value) {
  return Math.round(value * 10) / 10;
}

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function computeBearingDeg(coordA, coordB) {
  if (!coordA || !coordB) return null;
  const [lng1, lat1] = coordA;
  const [lng2, lat2] = coordB;
  if (Math.abs(lng2 - lng1) < 1e-9 && Math.abs(lat2 - lat1) < 1e-9) {
    return null;
  }
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lng2 - lng1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function getEntryBearing(coords) {
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const start = coords[0];
  for (let i = 1; i < coords.length; i++) {
    const b = computeBearingDeg(start, coords[i]);
    if (b !== null) return b;
  }
  return null;
}

function getExitBearing(coords) {
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const end = coords[coords.length - 1];
  for (let i = coords.length - 2; i >= 0; i--) {
    const b = computeBearingDeg(coords[i], end);
    if (b !== null) return b;
  }
  return null;
}

function compassDirection(deg) {
  if (deg === null || !Number.isFinite(deg)) return '';
  const dirs = [
    'north',
    'northeast',
    'east',
    'southeast',
    'south',
    'southwest',
    'west',
    'northwest',
  ];
  const idx = Math.round(deg / 45) % 8;
  return dirs[idx];
}

function getTurnAction(prevSeg, currSeg) {
  const exitB = getExitBearing(prevSeg?.coordinates);
  const entryB = getEntryBearing(currSeg?.coordinates);
  if (exitB === null || entryB === null) {
    return 'Continue';
  }
  const delta = ((entryB - exitB + 540) % 360) - 180;
  if (delta >= 30 && delta < 150) {
    return 'Turn right';
  }
  if (delta <= -30 && delta > -150) {
    return 'Turn left';
  }
  return 'Continue';
}

function isElevatedCategory(category, layer) {
  return layer >= 1 || category === 'elevated-path' || category === 'bridge';
}

function isVerticalConnector(category) {
  return category === 'stairs' || category === 'ramp' || category === 'elevator';
}

function formatName(name, fallback) {
  return name && name.trim().length > 0 ? name.trim() : fallback;
}

function buildElevationProfile(edges) {
  if (!edges || edges.length === 0) return [];
  const profile = [
    {
      distance_m: 0,
      elevation_m: round1(edges[0].ele_start_m),
      layer: edges[0].layer,
      category: edges[0].category,
    },
  ];
  let cumDist = 0;
  for (const edge of edges) {
    cumDist += edge.length_m;
    profile.push({
      distance_m: round1(cumDist),
      elevation_m: round1(edge.ele_end_m),
      layer: edge.layer,
      category: edge.category,
    });
  }
  return profile;
}

function mergeSegments(edges) {
  if (!edges || edges.length === 0) return [];

  const segments = [];
  let currentGroup = null;

  for (const edge of edges) {
    const keyName = edge.name || '';
    const isFalse = Boolean(edge.is_false_2d_link);
    const matchesCurrent =
      currentGroup &&
      currentGroup.category === edge.category &&
      currentGroup.layer === edge.layer &&
      currentGroup.keyName === keyName &&
      currentGroup.isFalse2dLink === isFalse;

    const delta = edge.ele_end_m - edge.ele_start_m;
    const edgeAscent = delta > 0 ? delta : 0;
    const edgeDescent = delta < 0 ? -delta : 0;

    if (!matchesCurrent) {
      if (currentGroup) {
        segments.push(finalizeSegment(currentGroup, segments.length));
      }
      currentGroup = {
        category: edge.category,
        layer: edge.layer,
        keyName,
        name: edge.name || null,
        distance_m: edge.length_m,
        eleStart_m: edge.ele_start_m,
        eleEnd_m: edge.ele_end_m,
        ascent_m: edgeAscent,
        descent_m: edgeDescent,
        isFalse2dLink: isFalse,
        coordinates: Array.isArray(edge.coordinates) ? [...edge.coordinates] : [],
      };
    } else {
      currentGroup.distance_m += edge.length_m;
      currentGroup.eleEnd_m = edge.ele_end_m;
      currentGroup.ascent_m += edgeAscent;
      currentGroup.descent_m += edgeDescent;
      if (Array.isArray(edge.coordinates) && edge.coordinates.length > 0) {
        if (currentGroup.coordinates.length > 0 && edge.coordinates.length > 1) {
          currentGroup.coordinates.push(...edge.coordinates.slice(1));
        } else {
          currentGroup.coordinates.push(...edge.coordinates);
        }
      }
    }
  }

  if (currentGroup) {
    segments.push(finalizeSegment(currentGroup, segments.length));
  }

  return segments;
}

export function estimateSegmentTimeSec(seg) {
  const dist = Number(seg?.distance_m) || 0;
  const ascent = Number(seg?.ascent_m) || 0;
  const descent = Number(seg?.descent_m) || 0;
  const horizontalSec = dist / 1.35;
  let verticalPenalty = ascent * 10;
  if (seg?.category === 'stairs') {
    verticalPenalty += descent * 5;
  } else if (seg?.category === 'elevator') {
    verticalPenalty = 22;
  }
  return Math.max(0, Math.round(horizontalSec + verticalPenalty));
}

function finalizeSegment(group, index) {
  const distance_m = round1(group.distance_m);
  const ascent_m = round1(group.ascent_m);
  const descent_m = round1(group.descent_m);
  const walkingTime_s = estimateSegmentTimeSec({
    category: group.category,
    distance_m,
    ascent_m,
    descent_m,
  });
  return {
    index,
    category: group.category,
    layer: group.layer,
    name: group.name,
    distance_m,
    walkingTime_s,
    eleStart_m: round1(group.eleStart_m),
    eleEnd_m: round1(group.eleEnd_m),
    ascent_m,
    descent_m,
    isFalse2dLink: group.isFalse2dLink,
    coordinates: group.coordinates,
  };
}

function buildSummary(edges, segments, elevationProfile) {
  let totalDistance = 0;
  let totalAscent = 0;
  let totalDescent = 0;
  let false2dJumpsDetected = 0;

  for (const edge of edges) {
    totalDistance += edge.length_m;
    const delta = edge.ele_end_m - edge.ele_start_m;
    if (delta > 0) totalAscent += delta;
    else if (delta < 0) totalDescent += -delta;
    if (edge.is_false_2d_link) false2dJumpsDetected += 1;
  }

  let minElevation = Infinity;
  let maxElevation = -Infinity;
  for (const pt of elevationProfile) {
    if (pt.elevation_m < minElevation) minElevation = pt.elevation_m;
    if (pt.elevation_m > maxElevation) maxElevation = pt.elevation_m;
  }
  if (!Number.isFinite(minElevation)) minElevation = 0;
  if (!Number.isFinite(maxElevation)) maxElevation = 0;

  const usesElevatedStructure = segments.some((seg) =>
    isElevatedCategory(seg.category, seg.layer)
  );
  const walkingTime_s = segments.reduce(
    (acc, seg) => acc + (Number(seg.walkingTime_s) || 0),
    0
  );
  const walkingTime_min = round1(walkingTime_s / 60);

  return {
    totalDistance_m: round1(totalDistance),
    walkingTime_s,
    walkingTime_min,
    totalAscent_m: round1(totalAscent),
    totalDescent_m: round1(totalDescent),
    minElevation_m: round1(minElevation),
    maxElevation_m: round1(maxElevation),
    usesElevatedStructure,
    false2dJumpsDetected,
  };
}

function buildCues(segments, warnings = [], options = {}) {
  const destinationName =
    typeof options?.destinationName === 'string' && options.destinationName.trim().length > 0
      ? options.destinationName.trim()
      : null;
  const arriveLabel = destinationName || 'destination';

  if (!segments || segments.length === 0) {
    const hasWarning = Array.isArray(warnings) && warnings.length > 0;
    return [
      {
        index: 0,
        type: 'arrive',
        category: 'street',
        layer: 0,
        distance_m: 0,
        walkingTime_s: 0,
        elevationChange_m: 0,
        text: hasWarning
          ? `Arrive at ${arriveLabel} (${warnings[0]})`
          : `Arrive at ${arriveLabel}.`,
        warning: hasWarning,
      },
    ];
  }

  const cues = [];
  let levelState = isElevatedCategory(segments[0].category, segments[0].layer)
    ? 'elevated'
    : segments[0].category === 'underpass'
      ? 'underpass'
      : 'street';

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const prev = i > 0 ? segments[i - 1] : null;
    const next = i < segments.length - 1 ? segments[i + 1] : null;
    const eleChange = round1(seg.eleEnd_m - seg.eleStart_m);

    if (seg.isFalse2dLink) {
      cues.push({
        index: cues.length,
        type: 'false-2d-jump',
        category: seg.category,
        layer: seg.layer,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        elevationChange_m: eleChange,
        text: `Warning: Impossible 2D jump (${seg.distance_m}m) — standard 2D routing assumes a direct street-level crossing between grade-separated paths.`,
        warning: true,
      });
      continue;
    }

    if (isVerticalConnector(seg.category)) {
      const nextTargetName = next?.name ? ` toward ${next.name}` : '';
      const goingUp = eleChange >= 0.3;
      const goingDown = eleChange <= -0.3;
      const showEleDelta = Math.round(eleChange) !== 0;
      const nextIsElevated = next ? isElevatedCategory(next.category, next.layer) : false;
      const prevWasElevated = prev ? isElevatedCategory(prev.category, prev.layer) : false;

      let text;
      if (seg.category === 'stairs') {
        if (goingUp) {
          const deltaSuffix = showEleDelta && seg.ascent_m > 0 ? `, +${seg.ascent_m}m` : '';
          text = `Take the stairs up${nextTargetName} (${seg.distance_m}m${deltaSuffix}).`;
        } else if (goingDown) {
          const destHint = next?.category === 'street' ? ' to street level' : '';
          const deltaSuffix = showEleDelta && seg.descent_m > 0 ? `, -${seg.descent_m}m` : '';
          text = `Take the stairs down${destHint}${nextTargetName} (${seg.distance_m}m${deltaSuffix}).`;
        } else {
          text = `Continue along the stairs${seg.name ? ' on ' + seg.name : ''} (${seg.distance_m}m).`;
        }
      } else if (seg.category === 'ramp') {
        if (goingUp) {
          const deltaSuffix = showEleDelta && seg.ascent_m > 0 ? `, +${seg.ascent_m}m` : '';
          text = `Take the step-free ramp up${nextTargetName} (${seg.distance_m}m${deltaSuffix}).`;
        } else if (goingDown) {
          const destHint = next?.category === 'street' ? ' to street level' : '';
          const deltaSuffix = showEleDelta && seg.descent_m > 0 ? `, -${seg.descent_m}m` : '';
          text = `Take the step-free ramp down${destHint}${nextTargetName} (${seg.distance_m}m${deltaSuffix}).`;
        } else {
          text = `Follow the ramp${seg.name ? ' on ' + seg.name : ''} (${seg.distance_m}m).`;
        }
      } else {
        // elevator
        const deltaSuffix = showEleDelta
          ? ` (${eleChange >= 0 ? '+' : ''}${eleChange}m)`
          : ` (${seg.distance_m}m)`;
        if (goingUp || (!goingDown && nextIsElevated && !prevWasElevated)) {
          text = `Take the elevator up to the elevated level${deltaSuffix}.`;
        } else if (goingDown || (!goingUp && prevWasElevated && !nextIsElevated)) {
          text = `Take the elevator down to street level${deltaSuffix}.`;
        } else {
          text = `Take the elevator${deltaSuffix}.`;
        }
      }

      cues.push({
        index: cues.length,
        type: 'vertical-transition',
        category: seg.category,
        layer: seg.layer,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        elevationChange_m: eleChange,
        text,
        warning: false,
      });

      if (goingUp || nextIsElevated) levelState = 'elevated';
      else if (goingDown) levelState = 'street';
      continue;
    }

    if (seg.category === 'bridge') {
      const bridgeName = formatName(seg.name, 'the bridge');
      let text;
      if (seg.ascent_m > 2.0 && seg.descent_m > 2.0) {
        text = `Cross ${bridgeName} (${seg.distance_m}m, ascending +${seg.ascent_m}m up the span and descending -${seg.descent_m}m).`;
      } else if (eleChange > 1.0) {
        text = `Ascend onto ${bridgeName} (${seg.distance_m}m, +${seg.ascent_m}m grade).`;
      } else if (eleChange < -1.0) {
        text = `Descend along ${bridgeName} (${seg.distance_m}m, -${seg.descent_m}m grade).`;
      } else {
        text = `Cross ${bridgeName} (${seg.distance_m}m).`;
      }

      cues.push({
        index: cues.length,
        type: 'bridge',
        category: seg.category,
        layer: seg.layer,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        elevationChange_m: eleChange,
        text,
        warning: false,
      });
      levelState = 'elevated';
      continue;
    }

    if (seg.category === 'elevated-path') {
      const hasName = Boolean(seg.name && seg.name.trim().length > 0);
      const pathPhrase = hasName ? `elevated ${seg.name.trim()}` : 'the elevated walkway';
      let text;
      if (!prev || levelState !== 'elevated' || isVerticalConnector(prev.category)) {
        text = `Continue along ${pathPhrase} (${seg.distance_m}m at ~${round1(seg.eleStart_m)}m elevation).`;
      } else {
        const turn = getTurnAction(prev, seg);
        text = `${turn} onto ${pathPhrase} (${seg.distance_m}m).`;
      }

      cues.push({
        index: cues.length,
        type: 'elevated-path',
        category: seg.category,
        layer: seg.layer,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        elevationChange_m: eleChange,
        text,
        warning: false,
      });
      levelState = 'elevated';
      continue;
    }

    if (seg.category === 'underpass') {
      const passName = seg.name ? ` ${seg.name}` : '';
      const deltaSuffix =
        Math.round(eleChange) !== 0
          ? `, ${eleChange >= 0 ? '+' : ''}${eleChange}m`
          : '';
      cues.push({
        index: cues.length,
        type: 'underpass',
        category: seg.category,
        layer: seg.layer,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        elevationChange_m: eleChange,
        text: `Enter underpass${passName} (${seg.distance_m}m${deltaSuffix}).`,
        warning: false,
      });
      levelState = 'underpass';
      continue;
    }

    // Standard street (or fallback) segment
    const streetName = formatName(seg.name, 'street path');
    if (prev && prev.category === 'underpass') {
      const turn = getTurnAction(prev, seg);
      cues.push({
        index: cues.length,
        type: 'turn',
        category: seg.category,
        layer: seg.layer,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        elevationChange_m: eleChange,
        text: `Exit underpass and ${turn.toLowerCase()} onto ${streetName} (${seg.distance_m}m).`,
        warning: false,
      });
    } else if (!prev) {
      const dir = compassDirection(getEntryBearing(seg.coordinates));
      const dirPhrase = dir ? ` ${dir}` : '';
      cues.push({
        index: cues.length,
        type: 'depart',
        category: seg.category,
        layer: seg.layer,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        elevationChange_m: eleChange,
        text: `Head${dirPhrase} on ${streetName} (${seg.distance_m}m).`,
        warning: false,
      });
    } else if (isVerticalConnector(prev.category) || prev.isFalse2dLink) {
      const turn = getTurnAction(prev, seg);
      cues.push({
        index: cues.length,
        type: turn === 'Continue' ? 'continue' : 'turn',
        category: seg.category,
        layer: seg.layer,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        elevationChange_m: eleChange,
        text: `${turn} onto ${streetName} (${seg.distance_m}m).`,
        warning: false,
      });
    } else {
      const turn = getTurnAction(prev, seg);
      cues.push({
        index: cues.length,
        type: turn === 'Continue' ? 'continue' : 'turn',
        category: seg.category,
        layer: seg.layer,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        elevationChange_m: eleChange,
        text: `${turn} onto ${streetName} (${seg.distance_m}m).`,
        warning: false,
      });
    }
    levelState = 'street';
  }

  const lastSeg = segments[segments.length - 1];
  cues.push({
    index: cues.length,
    type: 'arrive',
    category: lastSeg.category,
    layer: lastSeg.layer,
    distance_m: 0,
    walkingTime_s: 0,
    elevationChange_m: 0,
    text: `Arrive at ${arriveLabel}.`,
    warning: false,
  });

  return cues;
}

function buildFeatureCollection(segments) {
  return {
    type: 'FeatureCollection',
    features: segments.map((seg) => ({
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: seg.coordinates,
      },
      properties: {
        segmentIndex: seg.index,
        category: seg.category,
        layer: seg.layer,
        name: seg.name,
        distance_m: seg.distance_m,
        walkingTime_s: seg.walkingTime_s,
        eleStart_m: seg.eleStart_m,
        eleEnd_m: seg.eleEnd_m,
        isFalse2dLink: seg.isFalse2dLink,
      },
    })),
  };
}

export function postprocessRoute(routeResult, options = {}) {
  const edges = Array.isArray(routeResult?.edges) ? routeResult.edges : [];
  const warnings = Array.isArray(routeResult?.warnings) ? routeResult.warnings : [];
  const elevationProfile = buildElevationProfile(edges);
  const segments = mergeSegments(edges);
  const summary = buildSummary(edges, segments, elevationProfile);
  const cues = buildCues(segments, warnings, options);
  const geometry = buildFeatureCollection(segments);

  return {
    mode: routeResult.mode,
    summary,
    geometry,
    elevationProfile,
    segments,
    cues,
    warnings,
  };
}
