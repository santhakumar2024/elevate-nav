import React, { useEffect, useRef, useState } from 'react';
import { MapPin, LocateFixed, Crosshair, Search } from 'lucide-react';
import { searchLocations } from '../api/client.js';
import {
  LAYER_OPTIONS,
  CATEGORY_COLORS,
  formatLandmarkLabel,
} from '../constants/theme.js';
import { parseCoordinateInput } from '../utils/geometry.js';

function formatCoord(pt) {
  if (!pt || !Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) {
    return 'Not set';
  }
  return `${pt.lat.toFixed(5)}, ${pt.lng.toFixed(5)}`;
}

export default function LocationField({
  role,
  title,
  pinColor,
  point,
  biasPoint = null,
  layerValue,
  isPickingThisPin,
  locatingRole,
  highlightPrompt = false,
  onSelectLocation,
  onChangeLayer,
  onTogglePickPin,
  onUseGps,
  onValidationError,
}) {
  const isOrigin = role === 'A';
  const rolePrefix = isOrigin ? 'origin' : 'dest';

  const [inputText, setInputText] = useState('');
  const [results, setResults] = useState([]);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [searching, setSearching] = useState(false);

  const containerRef = useRef(null);
  const debounceRef = useRef(null);

  // Sync displayed input hint when external point changes (scenario click, map click, swap, GPS)
  useEffect(() => {
    if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) {
      setInputText('');
      return;
    }
    if (point.label) {
      setInputText(point.label);
    } else {
      setInputText(`${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}`);
    }
  }, [point]);

  // Close dropdown on outside click
  useEffect(() => {
    function handleOutside(e) {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const runSearch = async (q) => {
    setSearching(true);
    try {
      const res = await searchLocations(q, biasPoint || point);
      setResults(Array.isArray(res?.locations) ? res.locations : []);
    } catch {
      setResults([]);
    } finally {
      setSearching(false);
    }
  };

  const handleInputChange = (e) => {
    const val = e.target.value;
    setInputText(val);

    if (debounceRef.current) clearTimeout(debounceRef.current);

    // If it already parses as coordinates, keep dropdown closed
    if (parseCoordinateInput(val)) {
      setDropdownOpen(false);
      return;
    }

    setDropdownOpen(true);
    debounceRef.current = setTimeout(() => {
      runSearch(val.trim());
    }, 200);
  };

  const handleInputFocus = () => {
    const parsed = parseCoordinateInput(inputText);
    if (!parsed) {
      setDropdownOpen(true);
      runSearch(inputText.trim() === formatCoord(point) ? '' : inputText.trim());
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    const trimmed = inputText.trim();
    if (!trimmed) return;

    const coords = parseCoordinateInput(trimmed);
    if (coords) {
      setDropdownOpen(false);
      onSelectLocation(role, {
        lat: coords.lat,
        lng: coords.lng,
        label: `${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`,
      });
      return;
    }

    if (results.length > 0) {
      handlePickResult(results[0]);
      return;
    }

    if (onValidationError) {
      onValidationError(
        `No matching street or coordinates for "${trimmed}". Try a NYC street/landmark (e.g. "High Line", "10th Ave", "Brooklyn Bridge") or "lat, lng".`
      );
    }
  };

  const handlePickResult = (loc) => {
    setDropdownOpen(false);
    const label = loc.name
      ? `${loc.name} (L${loc.layer})`
      : `${Number(loc.lat).toFixed(5)}, ${Number(loc.lng).toFixed(5)}`;
    setInputText(label);
    onSelectLocation(role, {
      lat: Number(loc.lat),
      lng: Number(loc.lng),
      label,
    });
  };

  const activeLayer =
    layerValue !== undefined ? layerValue : (point?.layer ?? null);
  const isLocatingThis = locatingRole === role;

  return (
    <div
      className={`pin-box ${highlightPrompt ? 'pin-box--prompt' : ''}`}
      ref={containerRef}
      style={isOrigin ? undefined : { marginBottom: 0 }}
    >
      <div className="pin-box-header">
        <span className="pin-badge">
          <MapPin size={12} strokeWidth={1.5} color={pinColor} aria-hidden="true" />
          <span>{title}</span>
        </span>
        <span className="pin-coords">{formatCoord(point)}</span>
      </div>

      <form className="location-input-row" onSubmit={handleSubmit}>
        <div className="location-search-wrap">
          <Search
            size={12}
            strokeWidth={1.5}
            className="location-search-icon"
            aria-hidden="true"
          />
          <input
            id={`${rolePrefix}-location-input`}
            name={`${rolePrefix}-location`}
            type="text"
            className="location-input"
            value={inputText}
            onChange={handleInputChange}
            onFocus={handleInputFocus}
            placeholder={
              highlightPrompt
                ? 'Where to? Search place, street, or lat, lng'
                : 'Place, street, or lat, lng'
            }
            aria-label={`${title} location`}
            data-testid={`${rolePrefix}-location-input`}
          />
        </div>

        <button
          type="button"
          className={`btn-icon-sq ${isLocatingThis ? 'btn-icon-sq--busy' : ''}`}
          onClick={() => onUseGps(role)}
          disabled={isLocatingThis}
          title={`Use current GPS location for ${title}`}
          aria-label={`Use current GPS location for ${title}`}
          data-testid={`locate-${rolePrefix}-btn`}
        >
          <LocateFixed size={13} strokeWidth={1.5} aria-hidden="true" />
        </button>

        <button
          type="button"
          className={`btn-icon-sq ${isPickingThisPin ? 'btn-icon-sq--active' : ''}`}
          onClick={() => onTogglePickPin(role)}
          title={`Pick ${title} on map`}
          aria-label={`Pick ${title} on map`}
          data-testid={`pick-${rolePrefix}-btn`}
        >
          <Crosshair size={13} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </form>

      {dropdownOpen && (
        <div
          className="location-dropdown"
          role="listbox"
          aria-label={`${title} search suggestions`}
        >
          {searching ? (
            <div className="location-dropdown-empty">Searching NYC graph...</div>
          ) : results.length === 0 ? (
            <div className="location-dropdown-empty">
              No matches yet. Type a place/street name, &quot;lat, lng&quot;, or pick on map.
            </div>
          ) : (
            results.map((loc, idx) => {
              const catColor = CATEGORY_COLORS[loc.category] || '#64748B';
              return (
                <button
                  key={`${loc.name}-${loc.layer}-${loc.category}-${idx}`}
                  type="button"
                  className="location-option"
                  onClick={() => handlePickResult(loc)}
                >
                  <span
                    className="location-option-dot"
                    style={{ backgroundColor: catColor }}
                    aria-hidden="true"
                  />
                  <span className="location-option-main">
                    <span className="location-option-name">{loc.name}</span>
                    <span className="location-option-meta">
                      {loc.category} · L{loc.layer} · {formatLandmarkLabel(loc.landmark)}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}

      <div
        className="segmented-control"
        role="group"
        aria-label={`${title} Layer`}
      >
        {LAYER_OPTIONS.map((opt) => {
          const active = activeLayer === opt.value;
          return (
            <button
              key={`${rolePrefix}-layer-${String(opt.value)}`}
              type="button"
              className={`segmented-btn ${active ? 'segmented-btn--active' : ''}`}
              onClick={() => onChangeLayer(opt.value)}
              data-testid={`${rolePrefix}-layer-${opt.value === null ? 'auto' : opt.value}`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
