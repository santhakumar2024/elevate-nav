import React, { useEffect, useMemo, useRef } from 'react';
import L from 'leaflet';
import {
  MapContainer,
  TileLayer,
  Polyline,
  Marker,
  Circle,
  Popup,
  Tooltip,
  useMap,
  useMapEvents,
} from 'react-leaflet';
import { Crosshair, LocateFixed } from 'lucide-react';
import { CATEGORY_COLORS } from '../constants/theme.js';
import {
  getRouteBounds,
  getSegmentMidpoint,
  haversineMeters,
  interpolateRoutePoint,
  toLatLngPath,
} from '../utils/geometry.js';

function createPinDivIcon(label, bgColor) {
  const html = `
    <svg width="28" height="36" viewBox="0 0 28 36" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M14 1C6.82 1 1 6.82 1 14c0 9.75 13 21 13 21s13-11.25 13-21C27 6.82 21.18 1 14 1z"
            fill="${bgColor}" stroke="#FFFFFF" stroke-width="2" />
      <text x="14" y="18" text-anchor="middle"
            font-family="'JetBrains Mono', monospace" font-size="12" font-weight="700" fill="#FFFFFF">${label}</text>
    </svg>
  `;
  return L.divIcon({
    html,
    className: 'jaunt-pin-icon',
    iconSize: [28, 36],
    iconAnchor: [14, 35],
    popupAnchor: [0, -32],
  });
}

function createHazardDivIcon() {
  const html = `
    <svg width="26" height="26" viewBox="0 0 26 26" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <polygon points="13,2 24,22 2,22" fill="#DC2626" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round" />
      <rect x="12" y="9" width="2" height="6" fill="#FFFFFF" />
      <rect x="12" y="17" width="2" height="2" fill="#FFFFFF" />
    </svg>
  `;
  return L.divIcon({
    html,
    className: 'jaunt-hazard-icon',
    iconSize: [26, 26],
    iconAnchor: [13, 15],
    popupAnchor: [0, -14],
  });
}

function createHoverSyncIcon() {
  const html = `
    <div class="hover-sync-marker">
      <div class="hover-sync-ring"></div>
      <div class="hover-sync-core"></div>
    </div>
  `;
  return L.divIcon({
    html,
    className: 'jaunt-hover-sync-icon',
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });
}

function MapController({
  bounds,
  fitVersion,
  drawerOpen,
  dockOpen,
  pinMode,
  onMapClick,
  containerRef,
}) {
  const map = useMap();
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const lastFitVersionRef = useRef(0);

  useMapEvents({
    click(e) {
      if (pinMode && onMapClick) {
        onMapClick({ lat: e.latlng.lat, lng: e.latlng.lng });
      }
    },
  });

  useEffect(() => {
    if (fitVersion <= 0 || fitVersion === lastFitVersionRef.current) return;
    const currentBounds = boundsRef.current;
    if (!currentBounds) return;
    lastFitVersionRef.current = fitVersion;
    map.fitBounds(currentBounds, {
      padding: [36, 36],
      maxZoom: 17,
      animate: true,
    });
  }, [map, fitVersion]);

  useEffect(() => {
    const rafId = requestAnimationFrame(() => {
      map.invalidateSize({ animate: false });
    });
    const timerId = setTimeout(() => {
      map.invalidateSize({ animate: false });
    }, 80);
    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(timerId);
    };
  }, [map, drawerOpen, dockOpen]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      map.invalidateSize({ animate: false });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [map, containerRef]);

  return null;
}

function SegmentPopupContent({ segment, modeLabel }) {
  return (
    <div>
      <div className="segment-popup-title">
        {segment.name || 'Unnamed segment'}
      </div>
      <div className="segment-popup-meta">
        <span className="segment-popup-key">Mode</span>
        <span className="segment-popup-val">{modeLabel}</span>

        <span className="segment-popup-key">Category</span>
        <span className="segment-popup-val">{segment.category}</span>

        <span className="segment-popup-key">Layer</span>
        <span className="segment-popup-val">L{segment.layer}</span>

        <span className="segment-popup-key">Length</span>
        <span className="segment-popup-val">{Number(segment.distance_m).toFixed(1)} m</span>

        <span className="segment-popup-key">Elevation</span>
        <span className="segment-popup-val">
          {Number(segment.eleStart_m).toFixed(1)}m -&gt; {Number(segment.eleEnd_m).toFixed(1)}m
        </span>
      </div>
      {segment.isFalse2dLink && (
        <div className="segment-popup-warn">
          False 2D link: spans grade-separated infrastructure without stairs, ramp, or elevator access.
        </div>
      )}
    </div>
  );
}

export default function MapViewport({
  comparison,
  routeKey,
  fitVersion,
  origin,
  destination,
  pinMode,
  nextPinTarget,
  onMapClick,
  onDragPin,
  onLocateMe,
  geoAccuracyM,
  show3d,
  show2d,
  hoverDistanceM,
  drawerOpen,
  dockOpen,
}) {
  const containerRef = useRef(null);

  const iconA = useMemo(() => createPinDivIcon('A', '#1F7A4C'), []);
  const iconB = useMemo(() => createPinDivIcon('B', '#141413'), []);
  const hazardIcon = useMemo(() => createHazardDivIcon(), []);
  const hoverIcon = useMemo(() => createHoverSyncIcon(), []);

  const bounds = useMemo(
    () =>
      getRouteBounds(
        comparison?.elevationAware,
        comparison?.standard2d,
        origin,
        destination
      ),
    [comparison, origin, destination]
  );

  const segments2d = useMemo(
    () => comparison?.standard2d?.segments || [],
    [comparison]
  );

  const segments3d = useMemo(
    () => comparison?.elevationAware?.segments || [],
    [comparison]
  );

  const false2dHazards = useMemo(() => {
    return segments2d
      .filter((seg) => seg.isFalse2dLink)
      .map((seg) => ({
        seg,
        midpoint: getSegmentMidpoint(seg.coordinates),
      }))
      .filter((item) => item.midpoint !== null);
  }, [segments2d]);

  const hoverPoint = useMemo(() => {
    if (hoverDistanceM === null || hoverDistanceM === undefined) return null;
    return interpolateRoutePoint(segments3d, hoverDistanceM);
  }, [segments3d, hoverDistanceM]);

  const snapConnectors = useMemo(() => {
    if (!show3d || segments3d.length === 0) return [];
    const lines = [];
    const snappedOrig = comparison?.elevationAware?.snappedOrigin;
    const firstSegCoords = segments3d[0]?.coordinates;
    const startPt =
      snappedOrig && Number.isFinite(snappedOrig.lat) && Number.isFinite(snappedOrig.lng)
        ? [snappedOrig.lat, snappedOrig.lng]
        : Array.isArray(firstSegCoords) && firstSegCoords.length > 0
          ? [firstSegCoords[0][1], firstSegCoords[0][0]]
          : null;

    if (origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lng) && startPt) {
      const gap = haversineMeters(origin.lat, origin.lng, startPt[0], startPt[1]);
      if (gap > 12) {
        lines.push({
          key: 'origin-snap-connector',
          positions: [[origin.lat, origin.lng], startPt],
        });
      }
    }

    const snappedDest = comparison?.elevationAware?.snappedDestination;
    const lastSegCoords = segments3d[segments3d.length - 1]?.coordinates;
    const endPt =
      snappedDest && Number.isFinite(snappedDest.lat) && Number.isFinite(snappedDest.lng)
        ? [snappedDest.lat, snappedDest.lng]
        : Array.isArray(lastSegCoords) && lastSegCoords.length > 0
          ? [
              lastSegCoords[lastSegCoords.length - 1][1],
              lastSegCoords[lastSegCoords.length - 1][0],
            ]
          : null;

    if (
      destination &&
      Number.isFinite(destination.lat) &&
      Number.isFinite(destination.lng) &&
      endPt
    ) {
      const gap = haversineMeters(destination.lat, destination.lng, endPt[0], endPt[1]);
      if (gap > 12) {
        lines.push({
          key: 'dest-snap-connector',
          positions: [endPt, [destination.lat, destination.lng]],
        });
      }
    }

    return lines;
  }, [show3d, segments3d, comparison, origin, destination]);

  return (
    <div
      ref={containerRef}
      className={`map-container-wrap ${pinMode ? 'pin-mode-active' : ''}`}
      data-testid="map-viewport"
    >
      {pinMode && (
        <div className="pin-mode-hud">
          <Crosshair size={13} strokeWidth={1.5} aria-hidden="true" />
          <span>
            Click map to place {nextPinTarget === 'A' ? 'Origin (A)' : 'Destination (B)'}
          </span>
        </div>
      )}

      {onLocateMe && (
        <button
          type="button"
          className="map-locate-btn"
          onClick={onLocateMe}
          title="Center on my precise GPS location"
          aria-label="Center on my precise GPS location"
          data-testid="map-locate-btn"
        >
          <LocateFixed size={15} strokeWidth={1.5} aria-hidden="true" />
        </button>
      )}

      <MapContainer
        center={[40.744, -74.006]}
        zoom={15}
        zoomControl={true}
        style={{ width: '100%', height: '100%' }}
      >
        <TileLayer
          url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
          attribution="&copy; OpenStreetMap contributors"
          maxZoom={19}
        />

        <MapController
          bounds={bounds}
          fitVersion={fitVersion}
          drawerOpen={drawerOpen}
          dockOpen={dockOpen}
          pinMode={pinMode}
          onMapClick={onMapClick}
          containerRef={containerRef}
        />

        {/* Standard 2D Baseline Polylines (rendered beneath 3D) */}
        {show2d &&
          segments2d.map((seg) => {
            const positions = toLatLngPath(seg.coordinates);
            if (positions.length < 2) return null;
            return (
              <Polyline
                key={`2d-${routeKey}-${seg.index}-${pinMode ? 'pin' : 'int'}`}
                positions={positions}
                pathOptions={{
                  color: '#DC2626',
                  dashArray: '6, 6',
                  weight: 3,
                  opacity: 0.85,
                }}
                interactive={!pinMode}
              >
                {!pinMode && (
                  <Popup>
                    <SegmentPopupContent segment={seg} modeLabel="Standard 2D" />
                  </Popup>
                )}
              </Polyline>
            );
          })}

        {/* Elevation-Aware 3D Polylines */}
        {show3d &&
          segments3d.map((seg) => {
            const positions = toLatLngPath(seg.coordinates);
            if (positions.length < 2) return null;
            const color = CATEGORY_COLORS[seg.category] || '#64748B';
            return (
              <Polyline
                key={`3d-${routeKey}-${seg.index}-${pinMode ? 'pin' : 'int'}`}
                positions={positions}
                pathOptions={{
                  color,
                  weight: 5,
                  opacity: 0.95,
                }}
                interactive={!pinMode}
              >
                {!pinMode && (
                  <Popup>
                    <SegmentPopupContent segment={seg} modeLabel="Elevation-Aware 3D" />
                  </Popup>
                )}
              </Polyline>
            );
          })}

        {/* Walking Access Connectors (Origin/Dest pin to snapped graph node if >12m) */}
        {snapConnectors.map((conn) => (
          <Polyline
            key={`${conn.key}-${routeKey}`}
            positions={conn.positions}
            pathOptions={{
              color: '#5C5A54',
              dashArray: '3, 5',
              weight: 2.5,
              opacity: 0.75,
            }}
            interactive={false}
          />
        ))}

        {/* False-2D Topological Hazard Markers */}
        {show2d &&
          false2dHazards.map(({ seg, midpoint }) => (
            <Marker
              key={`hazard-${routeKey}-${seg.index}-${pinMode ? 'pin' : 'int'}`}
              position={midpoint}
              icon={hazardIcon}
              interactive={!pinMode}
            >
              {!pinMode && (
                <>
                  <Tooltip direction="top" offset={[0, -12]}>
                    <span className="mono" style={{ fontSize: '11px' }}>
                      Impossible 2D Jump ({Number(seg.distance_m).toFixed(1)}m): grade-separated gap
                    </span>
                  </Tooltip>
                  <Popup>
                    <div className="segment-popup-title" style={{ color: '#991B1B' }}>
                      Grade-Separated 2D Violation
                    </div>
                    <div style={{ fontSize: '11.5px', lineHeight: 1.4 }}>
                      Standard 2D routing inserts a synthetic {Number(seg.distance_m).toFixed(1)}m
                      crossing directly between street level and elevated deck without stairs,
                      ramp, or elevator access.
                    </div>
                  </Popup>
                </>
              )}
            </Marker>
          ))}

        {/* GPS Accuracy Halo around Origin (A) (only when street/Wi-Fi level <= 500m) */}
        {origin &&
          Number.isFinite(origin.lat) &&
          Number.isFinite(origin.lng) &&
          Number.isFinite(geoAccuracyM) &&
          geoAccuracyM > 0 &&
          geoAccuracyM <= 500 && (
            <Circle
              center={[origin.lat, origin.lng]}
              radius={geoAccuracyM}
              pathOptions={{
                color: '#1D4ED8',
                fillColor: '#1D4ED8',
                fillOpacity: 0.1,
                weight: 1,
                dashArray: geoAccuracyM > 250 ? '4, 4' : undefined,
              }}
              interactive={false}
            />
          )}

        {/* Origin (A) & Destination (B) Draggable SVG Markers */}
        {origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lng) && (
          <Marker
            key={`origin-pin-${pinMode ? 'pin' : 'int'}`}
            position={[origin.lat, origin.lng]}
            icon={iconA}
            interactive={!pinMode}
            draggable={!pinMode && Boolean(onDragPin)}
            eventHandlers={{
              dragend(e) {
                const ll = e.target.getLatLng();
                if (onDragPin) onDragPin('A', { lat: ll.lat, lng: ll.lng });
              },
            }}
          >
            {!pinMode && (
              <Tooltip direction="top" offset={[0, -30]}>
                <span className="mono" style={{ fontSize: '11px' }}>
                  Origin A ({origin.layer !== null && origin.layer !== undefined ? `L${origin.layer}` : 'Auto'}) · Drag to adjust
                </span>
              </Tooltip>
            )}
          </Marker>
        )}

        {destination &&
          Number.isFinite(destination.lat) &&
          Number.isFinite(destination.lng) && (
            <Marker
              key={`dest-pin-${pinMode ? 'pin' : 'int'}`}
              position={[destination.lat, destination.lng]}
              icon={iconB}
              interactive={!pinMode}
              draggable={!pinMode && Boolean(onDragPin)}
              eventHandlers={{
                dragend(e) {
                  const ll = e.target.getLatLng();
                  if (onDragPin) onDragPin('B', { lat: ll.lat, lng: ll.lng });
                },
              }}
            >
              {!pinMode && (
                <Tooltip direction="top" offset={[0, -30]}>
                  <span className="mono" style={{ fontSize: '11px' }}>
                    Destination B ({destination.layer !== null && destination.layer !== undefined ? `L${destination.layer}` : 'Auto'}) · Drag to adjust
                  </span>
                </Tooltip>
              )}
            </Marker>
          )}

        {/* Chart-to-Map Pulsing Hover Sync Marker */}
        {hoverPoint && (
          <Marker
            position={[hoverPoint.lat, hoverPoint.lng]}
            icon={hoverIcon}
            interactive={false}
          >
            <Tooltip permanent direction="top" offset={[0, -12]}>
              <span className="mono" style={{ fontSize: '11px' }}>
                {hoverPoint.distance_m.toFixed(1)}m | {hoverPoint.elevation_m.toFixed(1)}m | L
                {hoverPoint.layer} ({hoverPoint.category})
              </span>
            </Tooltip>
          </Marker>
        )}
      </MapContainer>
    </div>
  );
}
