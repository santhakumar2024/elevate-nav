import React from 'react';
import { Compass, Download, Database } from 'lucide-react';
import { formatLandmarkLabel } from '../constants/theme.js';

export default function TelemetryBar({
  activeLandmark,
  health,
  isConnected,
  hasComparison,
  onDownloadGeoJson,
}) {
  return (
    <header className="telemetry-bar">
      <div className="telemetry-left">
        <Compass size={16} strokeWidth={1.5} aria-hidden="true" />
        <span className="wordmark">JAUNT // ELEVATION ROUTER</span>
        <span className="landmark-pill" data-testid="active-landmark-pill">
          {formatLandmarkLabel(activeLandmark)}
        </span>
      </div>

      <div className="telemetry-right">
        <div className="health-badge" data-testid="health-status-badge">
          <span
            className={`health-dot ${isConnected ? 'health-dot--ok' : 'health-dot--err'}`}
            aria-hidden="true"
          />
          <Database size={13} strokeWidth={1.5} aria-hidden="true" />
          <span style={{ fontWeight: 600, color: '#141413' }}>
            {isConnected ? 'Connected' : 'Offline'}
          </span>
          {isConnected && health && (
            <span className="mono">
              {health.nodes?.toLocaleString()} nodes / {health.edges_3d?.toLocaleString()} 3D edges /{' '}
              {health.false_2d_links?.toLocaleString()} false-2D links
            </span>
          )}
        </div>

        <button
          type="button"
          className="btn-architectural"
          onClick={onDownloadGeoJson}
          disabled={!hasComparison}
          data-testid="download-geojson-btn"
        >
          <Download size={14} strokeWidth={1.5} aria-hidden="true" />
          <span>Download GeoJSON</span>
        </button>
      </div>
    </header>
  );
}
