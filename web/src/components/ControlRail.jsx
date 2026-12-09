import React from 'react';
import {
  ArrowUpDown,
  RotateCcw,
  AlertCircle,
  X,
  Layers,
  Crosshair,
  LocateFixed,
} from 'lucide-react';
import {
  LEGEND_ITEMS,
  formatLandmarkLabel,
} from '../constants/theme.js';
import LocationField from './LocationField.jsx';

function renderGeoBanner(geoStatus, onUseGps, onSnapToNearestNyc) {
  if (!geoStatus || geoStatus.state === 'idle') return null;

  if (geoStatus.state === 'requesting') {
    return (
      <div className="geo-status-strip" data-testid="geo-status-strip">
        <LocateFixed size={12} strokeWidth={1.5} aria-hidden="true" />
        <span>Requesting your GPS location...</span>
      </div>
    );
  }

  if (geoStatus.state === 'in-coverage') {
    return (
      <div className="geo-status-strip geo-status-strip--ok" data-testid="geo-status-strip">
        <LocateFixed size={12} strokeWidth={1.5} aria-hidden="true" />
        <span>
          GPS active in NYC corridor. Enter or pick Destination (B) for shortest route.
        </span>
      </div>
    );
  }

  if (geoStatus.state === 'global-ready') {
    const isSaved = geoStatus.locationSource === 'saved';
    const isCoarse =
      !isSaved &&
      (geoStatus.locationSource === 'ip' ||
        (geoStatus.accuracy_m != null && geoStatus.accuracy_m > 500));
    const accLabel =
      geoStatus.accuracy_m != null
        ? geoStatus.accuracy_m >= 1000
          ? `±${(geoStatus.accuracy_m / 1000).toFixed(1)} km`
          : `±${geoStatus.accuracy_m}m`
        : '';
    return (
      <div
        className={`geo-status-strip ${isCoarse ? 'geo-status-strip--warn' : 'geo-status-strip--ok'}`}
        data-testid="geo-status-strip"
      >
        <div className="geo-status-row">
          <LocateFixed size={12} strokeWidth={1.5} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
          <span>
            {isSaved
              ? `Saved Origin (A) active at ${geoStatus.lat.toFixed(5)}, ${geoStatus.lng.toFixed(5)}. Enter Destination (B) for shortest route.`
              : isCoarse
                ? `Coarse ISP/IP location (${accLabel}) — your ISP routes via another city. Type your city/street (e.g. Dindigul) in Origin A (saved automatically), or enable Wi-Fi + Windows Location.`
                : `Precise GPS active (${accLabel}) at ${geoStatus.lat.toFixed(5)}, ${geoStatus.lng.toFixed(5)}. Enter Destination (B) for shortest route.`}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="geo-status-strip" data-testid="geo-status-strip">
      <div className="geo-status-row">
        <LocateFixed size={12} strokeWidth={1.5} style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
        <span>
          {geoStatus.message || 'Location access unavailable'} — using NYC Origin (A). Enter your city/coords or retry GPS.
        </span>
      </div>
      <button
        type="button"
        className="geo-action-link"
        onClick={() => onUseGps('A')}
      >
        Retry My Location
      </button>
    </div>
  );
}

export default function ControlRail({
  scenarios,
  activeScenarioId,
  onSelectScenario,
  pinMode,
  pinScope,
  onTogglePinMode,
  onToggleSinglePinMode,
  nextPinTarget,
  origin,
  destination,
  originLayer,
  destLayer,
  locatingRole,
  geoStatus,
  onSnapToNearestNyc,
  onSelectLocation,
  onUseGps,
  onChangeOriginLayer,
  onChangeDestinationLayer,
  onSwapPins,
  onResetToScenario,
  show3d,
  onToggleShow3d,
  show2d,
  onToggleShow2d,
  routeError,
  onValidationError,
  onDismissError,
  loadingRoute,
  poiComparison,
  loadingPois,
  onRunPoiCompare,
  onSelectPoi,
}) {
  const waitingForDestination = Boolean(origin && !destination);

  return (
    <aside className="control-rail" aria-label="Route Controls">
      {/* 1. My Location -> Destination Route Builder */}
      <section className="rail-section">
        <div className="rail-section-header">
          <span className="rail-section-title">My Location &amp; Destination</span>
          {loadingRoute && (
            <span className="mono" style={{ fontSize: '10.5px', color: '#5C5A54' }}>
              Routing...
            </span>
          )}
        </div>

        {renderGeoBanner(geoStatus, onUseGps, onSnapToNearestNyc)}

        <div className="pin-status-row">
          <button
            type="button"
            className={`btn-secondary ${pinMode && pinScope === 'sequence' ? 'btn-secondary--active' : ''}`}
            onClick={onTogglePinMode}
            style={{ flex: 1 }}
            data-testid="custom-pin-mode-btn"
          >
            <Crosshair size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>
              {pinMode && pinScope === 'sequence'
                ? `Pin Mode On (Click ${nextPinTarget})`
                : 'Custom A/B Pin Mode'}
            </span>
          </button>

          <button
            type="button"
            className="btn-secondary"
            onClick={onSwapPins}
            disabled={!origin || !destination}
            title="Swap Origin A and Destination B"
            aria-label="Swap Origin A and Destination B"
          >
            <ArrowUpDown size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="btn-secondary"
            onClick={onResetToScenario}
            title="Reset to active scenario"
            aria-label="Reset to active scenario"
          >
            <RotateCcw size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>

        <LocationField
          role="A"
          title="My Location / Origin (A)"
          pinColor="#1F7A4C"
          point={origin}
          biasPoint={origin}
          layerValue={originLayer}
          isPickingThisPin={pinMode && pinScope === 'single' && nextPinTarget === 'A'}
          locatingRole={locatingRole}
          onSelectLocation={onSelectLocation}
          onChangeLayer={onChangeOriginLayer}
          onTogglePickPin={onToggleSinglePinMode}
          onUseGps={onUseGps}
          onValidationError={onValidationError}
        />

        <LocationField
          role="B"
          title={waitingForDestination ? 'Destination (B) — Enter to Route' : 'Destination (B)'}
          pinColor="#141413"
          point={destination}
          biasPoint={origin}
          layerValue={destLayer}
          isPickingThisPin={pinMode && pinScope === 'single' && nextPinTarget === 'B'}
          locatingRole={locatingRole}
          highlightPrompt={waitingForDestination}
          onSelectLocation={onSelectLocation}
          onChangeLayer={onChangeDestinationLayer}
          onTogglePickPin={onToggleSinglePinMode}
          onUseGps={onUseGps}
          onValidationError={onValidationError}
        />

        {routeError && (
          <div className="error-banner" role="alert" data-testid="route-error-banner">
            <div style={{ display: 'flex', gap: '6px', alignItems: 'flex-start' }}>
              <AlertCircle
                size={14}
                strokeWidth={1.5}
                style={{ flexShrink: 0, marginTop: '1px' }}
                aria-hidden="true"
              />
              <span>{routeError}</span>
            </div>
            <button
              type="button"
              className="error-banner-close"
              onClick={onDismissError}
              aria-label="Dismiss error"
            >
              <X size={13} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </div>
        )}
      </section>

      {/* 2. Scenario Picker */}
      <section className="rail-section">
        <div className="rail-section-header">
          <span className="rail-section-title">Validation Scenarios</span>
          <span className="mono" style={{ fontSize: '11px', color: '#5C5A54' }}>
            {scenarios.length} presets
          </span>
        </div>

        <div className="scenario-list">
          {scenarios.length === 0 ? (
            <div className="empty-state">
              Waiting for scenario presets from API...
            </div>
          ) : (
            scenarios.map((scenario, idx) => {
              const num = String(idx + 1).padStart(2, '0');
              const isActive = activeScenarioId === scenario.id;
              return (
                <button
                  key={scenario.id}
                  type="button"
                  className={`scenario-card ${isActive ? 'scenario-card--active' : ''}`}
                  onClick={() => onSelectScenario(scenario)}
                  data-testid={`scenario-card-${scenario.id}`}
                >
                  <div className="scenario-card-top">
                    <span className="scenario-num">{num}</span>
                    <span className="scenario-tag">
                      {formatLandmarkLabel(scenario.landmark)}
                    </span>
                  </div>
                  <div className="scenario-title">{scenario.name}</div>
                  <div className="scenario-desc">{scenario.description}</div>
                </button>
              );
            })
          )}
        </div>
      </section>

      {/* 3. Elevation-Aware POIs */}
      <section className="rail-section">
        <div className="rail-section-header">
          <span className="rail-section-title">Elevation-Aware POIs</span>
          <button
            type="button"
            className="btn-secondary"
            style={{ padding: '2px 7px', fontSize: '10px' }}
            onClick={onRunPoiCompare}
            disabled={loadingPois}
            data-testid="run-poi-compare-btn"
          >
            {loadingPois ? 'Loading...' : 'Refresh'}
          </button>
        </div>

        {poiComparison?.proximityVsAccessInsight && (
          <div
            style={{
              fontSize: '11px',
              lineHeight: 1.4,
              color: '#5C5A54',
              marginBottom: '8px',
              padding: '6px 8px',
              background: '#FFFFFF',
              border: '1px solid #DCDAD2',
              borderRadius: '2px',
            }}
          >
            {poiComparison.proximityVsAccessInsight}
          </div>
        )}

        <div className="scenario-list">
          {!poiComparison?.comparisons?.length ? (
            <div className="empty-state">
              Compare 2D proximity vs. 3D pedestrian access from High Line W 18th St (L1).
            </div>
          ) : (
            poiComparison.comparisons.map((poi) => {
              const distM = poi.elevationAware?.walkingDistance_m;
              const walkS = poi.elevationAware?.walkingTime_s;
              return (
                <button
                  key={poi.id}
                  type="button"
                  className="scenario-card"
                  onClick={() => onSelectPoi(poi)}
                  data-testid={`poi-card-${poi.id}`}
                >
                  <div className="scenario-card-top">
                    <span className="scenario-num mono">
                      2D #{poi.proximityRank} -&gt; 3D #{poi.accessibilityRank}
                    </span>
                    <span className="scenario-tag">{poi.levelLabel}</span>
                  </div>
                  <div className="scenario-title">{poi.name}</div>
                  <div className="scenario-desc mono" style={{ fontSize: '10.5px' }}>
                    2D: {poi.straightLineDistance_m}m | Walk: {distM}m ({walkS}s)
                  </div>
                </button>
              );
            })
          )}
        </div>
      </section>

      {/* 4. Layer Visibility & Legend */}
      <section className="rail-section" style={{ borderBottom: 'none' }}>
        <div className="rail-section-header">
          <span className="rail-section-title">Layer Visibility &amp; Legend</span>
          <Layers size={13} strokeWidth={1.5} color="#5C5A54" aria-hidden="true" />
        </div>

        <div className="layer-toggle-list">
          <label className="layer-toggle-item">
            <input
              type="checkbox"
              checked={show3d}
              onChange={(e) => onToggleShow3d(e.target.checked)}
              data-testid="toggle-3d-layer"
            />
            <span>Elevation-Aware (3D)</span>
          </label>
          <label className="layer-toggle-item">
            <input
              type="checkbox"
              checked={show2d}
              onChange={(e) => onToggleShow2d(e.target.checked)}
              data-testid="toggle-2d-layer"
            />
            <span>Standard 2D Baseline</span>
          </label>
        </div>

        <div className="legend-grid">
          {LEGEND_ITEMS.map((item) => (
            <div key={item.key} className="legend-item">
              <span
                className={`legend-swatch ${item.dashed ? 'legend-swatch--dashed' : ''}`}
                style={item.dashed ? undefined : { backgroundColor: item.color }}
                aria-hidden="true"
              />
              <span>{item.label}</span>
            </div>
          ))}
        </div>
      </section>
    </aside>
  );
}
