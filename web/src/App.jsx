import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  checkCoverage,
  comparePois,
  compareRoutes,
  getHealth,
  getScenarios,
  reverseLocation,
} from './api/client.js';
import { buildExportGeoJson } from './utils/geometry.js';
import TelemetryBar from './components/TelemetryBar.jsx';
import ControlRail from './components/ControlRail.jsx';
import MapViewport from './components/MapViewport.jsx';
import CuesDrawer from './components/CuesDrawer.jsx';
import ElevationDock from './components/ElevationDock.jsx';

const SAVED_ORIGIN_STORAGE_KEY = 'jaunt_saved_origin_v1';

function loadSavedOrigin() {
  try {
    const raw = localStorage.getItem(SAVED_ORIGIN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Number.isFinite(parsed.lat) && Number.isFinite(parsed.lng)) {
      return parsed;
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function saveManualOrigin(pt) {
  try {
    if (pt && Number.isFinite(pt.lat) && Number.isFinite(pt.lng)) {
      localStorage.setItem(
        SAVED_ORIGIN_STORAGE_KEY,
        JSON.stringify({
          lat: pt.lat,
          lng: pt.lng,
          label: pt.label || null,
        })
      );
    }
  } catch {
    // Ignore storage errors
  }
}

export default function App() {
  const [health, setHealth] = useState(null);
  const [isConnected, setIsConnected] = useState(false);

  const [scenarios, setScenarios] = useState([]);
  const [activeScenarioId, setActiveScenarioId] = useState(null);
  const [lastScenario, setLastScenario] = useState(null);
  const [activeLandmark, setActiveLandmark] = useState('highline');

  const [origin, setOrigin] = useState(null);
  const [destination, setDestination] = useState(null);
  const [pendingOriginLayer, setPendingOriginLayer] = useState(null);
  const [pendingDestLayer, setPendingDestLayer] = useState(null);
  const [comparison, setComparison] = useState(null);

  const [routeKey, setRouteKey] = useState(0);
  const [fitVersion, setFitVersion] = useState(0);

  const [pinMode, setPinMode] = useState(false);
  const [pinScope, setPinScope] = useState('sequence');
  const [nextPinTarget, setNextPinTarget] = useState('A');
  const [locatingRole, setLocatingRole] = useState(null);
  const [geoStatus, setGeoStatus] = useState({ state: 'idle' });

  const [show3d, setShow3d] = useState(true);
  const [show2d, setShow2d] = useState(true);

  const [drawerOpen, setDrawerOpen] = useState(true);
  const [dockOpen, setDockOpen] = useState(true);

  const [hoverDistanceM, setHoverDistanceM] = useState(null);
  const [routeError, setRouteError] = useState(null);
  const [loadingRoute, setLoadingRoute] = useState(false);
  const [poiComparison, setPoiComparison] = useState(null);
  const [loadingPois, setLoadingPois] = useState(false);

  const initializedRef = useRef(false);
  const requestSeqRef = useRef(0);
  const requestMyLocationRef = useRef(null);

  const runCompare = useCallback(async (orig, dest, options = {}) => {
      const {
        scenarioId = null,
        landmark = 'custom',
        fitMap = true,
        destinationName = null,
      } = options;

      const seq = ++requestSeqRef.current;
      setLoadingRoute(true);
      setRouteError(null);

      try {
        const data = await compareRoutes(orig, dest, destinationName);
      if (seq !== requestSeqRef.current) return;

      setComparison(data);
      setActiveScenarioId(scenarioId);
      setActiveLandmark(landmark);
      setHoverDistanceM(null);
      setRouteKey((k) => k + 1);
      if (!scenarioId) {
        setDrawerOpen(true);
      }
      if (fitMap) {
        setFitVersion((v) => v + 1);
      }
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setRouteError(err?.message || 'Failed to compute route comparison.');
    } finally {
      if (seq === requestSeqRef.current) {
        setLoadingRoute(false);
      }
    }
  }, []);

  const handleRunPoiCompare = useCallback(async () => {
    setLoadingPois(true);
    try {
      const data = await comparePois();
      setPoiComparison(data);
    } catch {
      // Ignore transient errors during initial poll
    } finally {
      setLoadingPois(false);
    }
  }, []);

  const handleSelectPoi = useCallback(
    (poi) => {
      if (!poi || !poiComparison?.origin) return;
      const orig = {
        lat: poiComparison.origin.lat,
        lng: poiComparison.origin.lng,
        layer: poiComparison.origin.layer ?? 1,
        label: poiComparison.origin.label || 'High Line W 18th St (L1)',
      };
      const dest = {
        lat: poi.point.lat,
        lng: poi.point.lng,
        layer: poi.point.layer ?? null,
        label: poi.name,
      };
      setPinMode(false);
      setNextPinTarget('A');
      setOrigin(orig);
      setDestination(dest);
      setPendingOriginLayer(null);
      setPendingDestLayer(null);
      runCompare(orig, dest, {
        scenarioId: null,
        landmark: 'highline',
        fitMap: true,
        destinationName: poi.name,
      });
    },
    [poiComparison, runCompare]
  );

  const handleSelectScenario = useCallback(
    (scenario) => {
      if (!scenario) return;
      const nextOrigin = {
        lat: scenario.origin.lat,
        lng: scenario.origin.lng,
        layer: scenario.origin.layer ?? null,
      };
      const nextDest = {
        lat: scenario.destination.lat,
        lng: scenario.destination.lng,
        layer: scenario.destination.layer ?? null,
      };
      setPinMode(false);
      setNextPinTarget('A');
      setOrigin(nextOrigin);
      setDestination(nextDest);
      setPendingOriginLayer(null);
      setPendingDestLayer(null);
      setLastScenario(scenario);
      runCompare(nextOrigin, nextDest, {
        scenarioId: scenario.id,
        landmark: scenario.landmark,
        fitMap: true,
      });
    },
    [runCompare]
  );

  // Cold-start /api/health polling + automatic scenario bootstrap
  useEffect(() => {
    let cancelled = false;
    let pollTimer = null;

    async function pollHealthAndBootstrap() {
      try {
        const h = await getHealth();
        if (cancelled) return;

        const ok = h && h.status === 'ok';
        setHealth(h);
        setIsConnected(Boolean(ok));

        if (ok && !initializedRef.current) {
          initializedRef.current = true;
          try {
            const res = await getScenarios();
            if (cancelled) return;
            const list = Array.isArray(res?.scenarios) ? res.scenarios : [];
            setScenarios(list);
            handleRunPoiCompare();
            requestMyLocationRef.current?.({
              autoMode: true,
              role: 'A',
              fallbackScenario: list[0] || null,
            });
          } catch (err) {
            initializedRef.current = false;
            setRouteError(err?.message || 'Failed to load scenario presets.');
          }
        }
      } catch {
        if (cancelled) return;
        setIsConnected(false);
      }
    }

    pollHealthAndBootstrap();
    pollTimer = setInterval(() => {
      if (!initializedRef.current) {
        pollHealthAndBootstrap();
      }
    }, 2000);

    return () => {
      cancelled = true;
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [handleSelectScenario]);

  const applyLocationPoint = useCallback(
    (role, { lat, lng, label = null }, options = {}) => {
      const { fitMap = true, clearOtherIfSequence = false } = options;
      setRouteError(null);
      setActiveScenarioId(null);
      setActiveLandmark('custom');

      if (role === 'A') {
        const nextOrigin = {
          lat,
          lng,
          layer: origin ? (origin.layer ?? null) : pendingOriginLayer,
          ...(label ? { label } : {}),
        };
        setOrigin(nextOrigin);
        setPendingOriginLayer(null);
        saveManualOrigin(nextOrigin);

        if (!label) {
          reverseLocation(lat, lng)
            .then((rev) => {
              if (rev?.label) {
                setOrigin((cur) => {
                  if (
                    cur &&
                    Math.abs(cur.lat - lat) < 1e-6 &&
                    Math.abs(cur.lng - lng) < 1e-6 &&
                    !cur.label
                  ) {
                    const updated = { ...cur, label: rev.label };
                    saveManualOrigin(updated);
                    return updated;
                  }
                  return cur;
                });
              }
            })
            .catch(() => {});
        }

        if (clearOtherIfSequence) {
          setDestination(null);
          return;
        }
        if (destination) {
          runCompare(nextOrigin, destination, {
            scenarioId: null,
            landmark: 'custom',
            fitMap,
          });
        }
      } else {
        const nextDest = {
          lat,
          lng,
          layer: destination ? (destination.layer ?? null) : pendingDestLayer,
          ...(label ? { label } : {}),
        };
        setDestination(nextDest);
        setPendingDestLayer(null);

        if (!label) {
          reverseLocation(lat, lng)
            .then((rev) => {
              if (rev?.label) {
                setDestination((cur) =>
                  cur && Math.abs(cur.lat - lat) < 1e-6 && Math.abs(cur.lng - lng) < 1e-6 && !cur.label
                    ? { ...cur, label: rev.label }
                    : cur
                );
              }
            })
            .catch(() => {});
        }

        const effectiveOrigin =
          origin ||
          (geoStatus?.nearestNode
            ? {
                lat: geoStatus.nearestNode.lat,
                lng: geoStatus.nearestNode.lng,
                layer: pendingOriginLayer,
                label: 'Nearest NYC Corridor Entry',
              }
            : null);

        if (!origin && effectiveOrigin) {
          setOrigin(effectiveOrigin);
        }

        if (effectiveOrigin) {
          runCompare(effectiveOrigin, nextDest, {
            scenarioId: null,
            landmark: 'custom',
            fitMap,
          });
        }
      }
    },
    [origin, destination, pendingOriginLayer, pendingDestLayer, geoStatus, runCompare]
  );

  const requestMyLocation = useCallback(
    ({ autoMode = false, role = 'A', fallbackScenario = null } = {}) => {
      const applyResolvedPosition = async (lat, lng, baseLabel, meta = {}) => {
        const { accuracy_m = null, locationSource = 'gps' } = meta;
        const isCoarseFix =
          locationSource === 'ip' || (accuracy_m != null && accuracy_m > 500);
        const savedOrigin = autoMode && role === 'A' && isCoarseFix ? loadSavedOrigin() : null;

        if (savedOrigin) {
          setLocatingRole(null);
          const covSaved = await checkCoverage(savedOrigin.lat, savedOrigin.lng).catch(() => null);
          const savedInNyc = Boolean(covSaved?.inCoverage);
          setGeoStatus({
            state: savedInNyc ? 'in-coverage' : 'global-ready',
            lat: savedOrigin.lat,
            lng: savedOrigin.lng,
            accuracy_m: 15,
            locationSource: 'saved',
            nearestDistance_m: covSaved?.nearestDistance_m ?? null,
            nearestNode: covSaved?.nearestNode ?? null,
          });
          setPinMode(false);
          requestSeqRef.current += 1;
          setLoadingRoute(false);
          setRouteError(null);
          setActiveScenarioId(null);
          setActiveLandmark('custom');
          setOrigin({
            lat: savedOrigin.lat,
            lng: savedOrigin.lng,
            layer: null,
            label: savedOrigin.label || 'Saved Location',
          });
          setDestination(null);
          setComparison(null);
          setFitVersion((v) => v + 1);
          return;
        }

        const [cov, rev] = await Promise.all([
          checkCoverage(lat, lng).catch(() => null),
          reverseLocation(lat, lng).catch(() => null),
        ]);
        setLocatingRole(null);

        const resolvedLabel = rev?.label
          ? `${rev.label} (${locationSource === 'ip' ? 'Approx. IP' : 'GPS'})`
          : baseLabel;

        const inNyc = Boolean(cov?.inCoverage);
        setGeoStatus({
          state: inNyc ? 'in-coverage' : 'global-ready',
          lat,
          lng,
          accuracy_m: accuracy_m != null ? Math.round(accuracy_m) : null,
          locationSource,
          nearestDistance_m: cov?.nearestDistance_m ?? null,
          nearestNode: cov?.nearestNode ?? null,
        });
        setPinMode(false);

        if (autoMode && role === 'A') {
          requestSeqRef.current += 1;
          setLoadingRoute(false);
          setRouteError(null);
          setActiveScenarioId(null);
          setActiveLandmark('custom');
          setOrigin({
            lat,
            lng,
            layer: null,
            label: resolvedLabel,
          });
          setDestination(null);
          setComparison(null);
          setFitVersion((v) => v + 1);
        } else {
          applyLocationPoint(role, { lat, lng, label: resolvedLabel }, { fitMap: true });
        }
      };

      const tryIpFallback = async (reasonMsg) => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3500);
          const res = await fetch('https://ipwho.is/', { signal: controller.signal });
          clearTimeout(timer);
          if (res.ok) {
            const data = await res.json();
            if (
              data?.success &&
              Number.isFinite(Number(data.latitude)) &&
              Number.isFinite(Number(data.longitude))
            ) {
              await applyResolvedPosition(
                Number(data.latitude),
                Number(data.longitude),
                data.city ? `My Location (${data.city})` : 'My Approx. Location',
                { accuracy_m: 3500, locationSource: 'ip' }
              );
              return true;
            }
          }
        } catch {
          // Ignore IP fallback failure
        }

        setLocatingRole(null);
        setGeoStatus({
          state: 'denied',
          message: reasonMsg || 'Location unavailable.',
        });
        if (autoMode && fallbackScenario) {
          handleSelectScenario(fallbackScenario);
        } else if (!autoMode) {
          setRouteError(reasonMsg || 'Unable to read GPS location.');
        }
        return false;
      };

      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        setGeoStatus({ state: 'requesting' });
        setLocatingRole(role);
        tryIpFallback('Geolocation is not supported in this browser.');
        return;
      }

      setLocatingRole(role);
      setGeoStatus((prev) => ({ ...prev, state: 'requesting' }));
      if (!autoMode) setRouteError(null);

      const handleSuccessWithRefinement = (initialPos) => {
        let bestPos = initialPos;
        const initialAcc = initialPos?.coords?.accuracy ?? 9999;
        if (initialAcc <= 120 || typeof navigator.geolocation.watchPosition !== 'function') {
          applyResolvedPosition(
            bestPos.coords.latitude,
            bestPos.coords.longitude,
            'My GPS Location',
            { accuracy_m: bestPos.coords.accuracy, locationSource: 'gps' }
          );
          return;
        }

        let settled = false;
        let watchId = null;
        let refineTimer = null;

        const finish = () => {
          if (settled) return;
          settled = true;
          if (watchId !== null) navigator.geolocation.clearWatch(watchId);
          if (refineTimer !== null) clearTimeout(refineTimer);
          applyResolvedPosition(
            bestPos.coords.latitude,
            bestPos.coords.longitude,
            'My GPS Location',
            { accuracy_m: bestPos.coords.accuracy, locationSource: 'gps' }
          );
        };

        watchId = navigator.geolocation.watchPosition(
          (pos) => {
            if (
              Number.isFinite(pos?.coords?.accuracy) &&
              pos.coords.accuracy < (bestPos?.coords?.accuracy ?? Infinity)
            ) {
              bestPos = pos;
            }
            if ((bestPos?.coords?.accuracy ?? Infinity) <= 60) {
              finish();
            }
          },
          () => {
            finish();
          },
          { enableHighAccuracy: true, maximumAge: 0, timeout: 4000 }
        );

        refineTimer = setTimeout(finish, 3200);
      };

      // 1. Try high-accuracy Wi-Fi/GPS positioning first (Google Maps-style precision)
      navigator.geolocation.getCurrentPosition(
        handleSuccessWithRefinement,
        (err) => {
          if (err && err.code === 1) {
            setLocatingRole(null);
            setGeoStatus({
              state: 'denied',
              message: err.message || 'Location permission denied.',
            });
            if (autoMode && fallbackScenario) {
              handleSelectScenario(fallbackScenario);
            } else if (!autoMode) {
              setRouteError(
                'Location permission denied in browser. Allow location access or enter your coordinates/city.'
              );
            }
            return;
          }

          // 2. Fallback to standard network accuracy before IP lookup
          navigator.geolocation.getCurrentPosition(
            handleSuccessWithRefinement,
            (err2) => {
              if (err2 && err2.code === 1) {
                setLocatingRole(null);
                setGeoStatus({
                  state: 'denied',
                  message: err2.message || 'Location permission denied.',
                });
                if (autoMode && fallbackScenario) {
                  handleSelectScenario(fallbackScenario);
                }
                return;
              }
              const msg = err2?.message
                ? `Browser GPS unavailable (${err2.message})`
                : 'Browser GPS unavailable';
              tryIpFallback(msg);
            },
            { enableHighAccuracy: false, timeout: 10000, maximumAge: 30000 }
          );
        },
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
      );
    },
    [applyLocationPoint, handleSelectScenario]
  );

  const handleUseGps = useCallback(
    (role) => {
      requestMyLocation({ autoMode: false, role });
    },
    [requestMyLocation]
  );

  const handleDragPin = useCallback(
    (role, { lat, lng }) => {
      if (role === 'A') {
        setGeoStatus((prev) =>
          prev && (prev.state === 'global-ready' || prev.state === 'in-coverage')
            ? { ...prev, lat, lng, accuracy_m: 15, locationSource: 'manual' }
            : prev
        );
      }
      applyLocationPoint(role, { lat, lng }, { fitMap: false });
    },
    [applyLocationPoint]
  );

  requestMyLocationRef.current = requestMyLocation;

  const handleSnapToNearestNyc = useCallback(() => {
    if (!geoStatus?.nearestNode) return;
    const n = geoStatus.nearestNode;
    applyLocationPoint(
      'A',
      {
        lat: n.lat,
        lng: n.lng,
        label: `Nearest NYC Entry (${n.landmark === 'brooklyn_bridge' ? 'Brooklyn Bridge' : 'High Line'})`,
      },
      { fitMap: true }
    );
  }, [geoStatus, applyLocationPoint]);

  const handleTogglePinMode = useCallback(() => {
    setPinMode((prev) => {
      const next = !(prev && pinScope === 'sequence');
      if (next) {
        setPinScope('sequence');
        setNextPinTarget('A');
      }
      return next;
    });
  }, [pinScope]);

  const handleToggleSinglePinMode = useCallback(
    (role) => {
      setPinMode((prev) => {
        if (prev && pinScope === 'single' && nextPinTarget === role) {
          return false;
        }
        setPinScope('single');
        setNextPinTarget(role);
        return true;
      });
    },
    [pinScope, nextPinTarget]
  );

  const handleMapClick = useCallback(
    ({ lat, lng }) => {
      if (!pinMode) return;

      if (pinScope === 'single') {
        setPinMode(false);
        applyLocationPoint(nextPinTarget, { lat, lng }, { fitMap: false });
        return;
      }

      if (nextPinTarget === 'A') {
        applyLocationPoint(
          'A',
          { lat, lng },
          { fitMap: false, clearOtherIfSequence: true }
        );
        setNextPinTarget('B');
      } else {
        applyLocationPoint('B', { lat, lng }, { fitMap: false });
        setNextPinTarget('A');
      }
    },
    [pinMode, pinScope, nextPinTarget, applyLocationPoint]
  );

  const handleChangeOriginLayer = useCallback(
    (layerValue) => {
      if (!origin) {
        setPendingOriginLayer(layerValue);
        return;
      }
      const nextOrigin = { ...origin, layer: layerValue };
      setOrigin(nextOrigin);

      if (destination) {
        runCompare(nextOrigin, destination, {
          scenarioId: null,
          landmark: activeScenarioId ? activeLandmark : 'custom',
          fitMap: false,
        });
      }
    },
    [origin, destination, activeScenarioId, activeLandmark, runCompare]
  );

  const handleChangeDestinationLayer = useCallback(
    (layerValue) => {
      if (!destination) {
        setPendingDestLayer(layerValue);
        return;
      }
      const nextDest = { ...destination, layer: layerValue };
      setDestination(nextDest);

      if (origin) {
        runCompare(origin, nextDest, {
          scenarioId: null,
          landmark: activeScenarioId ? activeLandmark : 'custom',
          fitMap: false,
        });
      }
    },
    [origin, destination, activeScenarioId, activeLandmark, runCompare]
  );

  const handleSwapPins = useCallback(() => {
    if (!origin || !destination) return;
    const swappedOrigin = { ...destination };
    const swappedDest = { ...origin };
    setOrigin(swappedOrigin);
    setDestination(swappedDest);
    runCompare(swappedOrigin, swappedDest, {
      scenarioId: null,
      landmark: activeLandmark,
      fitMap: true,
    });
  }, [origin, destination, activeLandmark, runCompare]);

  const handleResetToScenario = useCallback(() => {
    const target = lastScenario || scenarios[0];
    if (target) {
      handleSelectScenario(target);
    }
  }, [lastScenario, scenarios, handleSelectScenario]);

  const handleDownloadGeoJson = useCallback(() => {
    if (!comparison) return;
    const fc = buildExportGeoJson(comparison, {
      scenarioId: activeScenarioId || 'custom',
      landmark: activeLandmark,
      origin,
      destination,
    });
    const blob = new Blob([JSON.stringify(fc, null, 2)], {
      type: 'application/geo+json',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `jaunt-route-${activeScenarioId || 'custom'}.geojson`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [comparison, activeScenarioId, activeLandmark, origin, destination]);

  return (
    <div className="workbench-shell">
      <TelemetryBar
        activeLandmark={activeLandmark}
        health={health}
        isConnected={isConnected}
        hasComparison={Boolean(comparison)}
        onDownloadGeoJson={handleDownloadGeoJson}
      />

      <div className="workbench-body">
        <ControlRail
          scenarios={scenarios}
          activeScenarioId={activeScenarioId}
          onSelectScenario={handleSelectScenario}
          pinMode={pinMode}
          pinScope={pinScope}
          onTogglePinMode={handleTogglePinMode}
          onToggleSinglePinMode={handleToggleSinglePinMode}
          nextPinTarget={nextPinTarget}
          origin={origin}
          destination={destination}
          originLayer={origin ? (origin.layer ?? null) : pendingOriginLayer}
          destLayer={destination ? (destination.layer ?? null) : pendingDestLayer}
          locatingRole={locatingRole}
          geoStatus={geoStatus}
          onSnapToNearestNyc={handleSnapToNearestNyc}
          onSelectLocation={applyLocationPoint}
          onUseGps={handleUseGps}
          onChangeOriginLayer={handleChangeOriginLayer}
          onChangeDestinationLayer={handleChangeDestinationLayer}
          onSwapPins={handleSwapPins}
          onResetToScenario={handleResetToScenario}
          show3d={show3d}
          onToggleShow3d={setShow3d}
          show2d={show2d}
          onToggleShow2d={setShow2d}
          routeError={routeError}
          onValidationError={setRouteError}
          onDismissError={() => setRouteError(null)}
          loadingRoute={loadingRoute}
          poiComparison={poiComparison}
          loadingPois={loadingPois}
          onRunPoiCompare={handleRunPoiCompare}
          onSelectPoi={handleSelectPoi}
        />

        <main className="center-stage">
          <MapViewport
            comparison={comparison}
            routeKey={routeKey}
            fitVersion={fitVersion}
            origin={origin}
            destination={destination}
            pinMode={pinMode}
            nextPinTarget={nextPinTarget}
            onMapClick={handleMapClick}
            onDragPin={handleDragPin}
            onLocateMe={() => handleUseGps('A')}
            geoAccuracyM={geoStatus?.accuracy_m ?? null}
            show3d={show3d}
            show2d={show2d}
            hoverDistanceM={hoverDistanceM}
            drawerOpen={drawerOpen}
            dockOpen={dockOpen}
          />

          <ElevationDock
            comparison={comparison}
            open={dockOpen}
            onToggleOpen={() => setDockOpen((o) => !o)}
            onHoverDistanceChange={setHoverDistanceM}
          />
        </main>

        <CuesDrawer
          comparison={comparison}
          open={drawerOpen}
          onToggleOpen={() => setDrawerOpen((o) => !o)}
        />
      </div>
    </div>
  );
}
