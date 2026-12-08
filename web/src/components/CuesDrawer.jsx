import React, { useState } from 'react';
import {
  PanelRightClose,
  PanelRightOpen,
  AlertTriangle,
  Info,
} from 'lucide-react';
import { CATEGORY_COLORS } from '../constants/theme.js';

function formatSignedDelta(val) {
  const num = Number(val) || 0;
  if (Math.abs(num) < 0.05) {
    return { text: '0.0m', cls: 'ele-pill--flat' };
  }
  if (num > 0) {
    return { text: `+${num.toFixed(1)}m`, cls: 'ele-pill--up' };
  }
  return { text: `${num.toFixed(1)}m`, cls: 'ele-pill--down' };
}

function CueTimeline({ cues }) {
  if (!Array.isArray(cues) || cues.length === 0) {
    return <div className="empty-state">No navigation cues available for this route.</div>;
  }

  return (
    <div className="cue-timeline">
      {cues.map((cue, idx) => {
        const borderColor = cue.warning
          ? '#DC2626'
          : CATEGORY_COLORS[cue.category] || '#64748B';
        const delta = formatSignedDelta(cue.elevationChange_m);
        const step = String(idx + 1).padStart(2, '0');

        return (
          <div
            key={`${cue.index}-${idx}`}
            className={`cue-item ${cue.warning ? 'cue-item--warning' : ''}`}
            style={{ borderLeftColor: borderColor }}
            data-testid={`cue-item-${idx}`}
          >
            <div className="cue-item-top">
              <div className="cue-meta-left">
                <span className="cue-step">{step}</span>
                <span className="cue-cat-badge">{cue.category}</span>
                <span className="cue-layer-badge">L{cue.layer}</span>
              </div>
              <div className="cue-meta-right">
                <span className="cue-dist">{Number(cue.distance_m).toFixed(1)}m</span>
                <span className={`ele-pill ${delta.cls}`}>{delta.text}</span>
              </div>
            </div>
            <div className="cue-text">{cue.text}</div>
          </div>
        );
      })}
    </div>
  );
}

export default function CuesDrawer({ comparison, open, onToggleOpen }) {
  const [activeTab, setActiveTab] = useState('3d');

  const route3d = comparison?.elevationAware;
  const route2d = comparison?.standard2d;
  const diff = comparison?.diff;

  if (!open) {
    return (
      <aside className="cues-drawer cues-drawer--collapsed" aria-label="Navigation Cues Drawer">
        <div className="drawer-header">
          <button
            type="button"
            className="btn-secondary"
            onClick={onToggleOpen}
            title="Expand Navigation Cues"
            aria-label="Expand Navigation Cues"
            data-testid="toggle-cues-drawer-btn"
          >
            <PanelRightOpen size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <span className="drawer-collapsed-label">Navigation Cues</span>
        </div>
      </aside>
    );
  }

  const s2dWarnings = route2d?.warnings || [];
  const s2dJumpCount = route2d?.summary?.false2dJumpsDetected ?? 0;
  const has2dViolation = s2dJumpCount > 0 || s2dWarnings.length > 0;
  const e3dWarnings = route3d?.warnings || [];

  return (
    <aside className="cues-drawer" aria-label="Navigation Cues Drawer">
      <div className="drawer-header">
        <span className="rail-section-title" style={{ color: '#141413' }}>
          Navigation Cues &amp; Diff
        </span>
        <button
          type="button"
          className="btn-secondary"
          onClick={onToggleOpen}
          title="Collapse Navigation Cues"
          aria-label="Collapse Navigation Cues"
          data-testid="toggle-cues-drawer-btn"
        >
          <PanelRightClose size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>

      <div className="drawer-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === '3d'}
          className={`drawer-tab ${activeTab === '3d' ? 'drawer-tab--active' : ''}`}
          onClick={() => setActiveTab('3d')}
          data-testid="tab-cues-3d"
        >
          Elevation-Aware Cues
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === '2d'}
          className={`drawer-tab ${activeTab === '2d' ? 'drawer-tab--active' : ''}`}
          onClick={() => setActiveTab('2d')}
          data-testid="tab-cues-2d"
        >
          Standard 2D Cues
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'diff'}
          className={`drawer-tab ${activeTab === 'diff' ? 'drawer-tab--active' : ''}`}
          onClick={() => setActiveTab('diff')}
          data-testid="tab-cues-diff"
        >
          Side-by-Side Diff
        </button>
      </div>

      <div className="drawer-scroll">
        {!comparison ? (
          <div className="empty-state">Select a scenario or place A/B pins to inspect cues.</div>
        ) : activeTab === '3d' ? (
          <>
            {e3dWarnings.length > 0 && (
              <div className="amber-callout" data-testid="warnings-3d-banner">
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, marginBottom: '4px' }}>
                  <Info size={14} strokeWidth={1.5} aria-hidden="true" />
                  <span>Layer Snapping &amp; Data Notices</span>
                </div>
                {e3dWarnings.map((w, i) => (
                  <div key={i}>{w}</div>
                ))}
              </div>
            )}
            <CueTimeline cues={route3d?.cues} />
          </>
        ) : activeTab === '2d' ? (
          <>
            {has2dViolation && (
              <div className="violation-callout" data-testid="violation-2d-banner">
                <div className="violation-callout-title">
                  <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />
                  <span>
                    Vertical Topology Violation ({s2dJumpCount} False 2D Jump
                    {s2dJumpCount === 1 ? '' : 's'})
                  </span>
                </div>
                <div className="violation-callout-body">
                  {s2dJumpCount > 0 && (
                    <div style={{ marginBottom: s2dWarnings.length > 0 ? '4px' : 0 }}>
                      Flattened 2D graph connected grade-separated layers directly without stairs,
                      ramps, or elevators.
                    </div>
                  )}
                  {s2dWarnings.map((w, i) => (
                    <div key={i}>{w}</div>
                  ))}
                </div>
              </div>
            )}
            <CueTimeline cues={route2d?.cues} />
          </>
        ) : (
          <div>
            <div className="diff-card">
              <div className="rail-section-title" style={{ marginBottom: '5px' }}>
                Comparison Summary
              </div>
              <div className="diff-note">{diff?.summaryNote || 'No diff summary available.'}</div>
            </div>

            <div className="diff-card" style={{ padding: 0 }}>
              <table className="diff-table">
                <thead>
                  <tr>
                    <th>Metric</th>
                    <th style={{ textAlign: 'right' }}>3D</th>
                    <th style={{ textAlign: 'right' }}>2D</th>
                    <th style={{ textAlign: 'right' }}>Delta</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Distance</td>
                    <td className="mono">{route3d?.summary?.totalDistance_m?.toFixed(1)}m</td>
                    <td className="mono">{route2d?.summary?.totalDistance_m?.toFixed(1)}m</td>
                    <td className="mono">
                      {diff?.distanceDelta_m > 0 ? '+' : ''}
                      {diff?.distanceDelta_m?.toFixed(1)}m
                    </td>
                  </tr>
                  <tr>
                    <td>Total Ascent</td>
                    <td className="mono">{route3d?.summary?.totalAscent_m?.toFixed(1)}m</td>
                    <td className="mono">{route2d?.summary?.totalAscent_m?.toFixed(1)}m</td>
                    <td className="mono">
                      {diff?.ascentDelta_m > 0 ? '+' : ''}
                      {diff?.ascentDelta_m?.toFixed(1)}m
                    </td>
                  </tr>
                  <tr>
                    <td>Total Descent</td>
                    <td className="mono">{route3d?.summary?.totalDescent_m?.toFixed(1)}m</td>
                    <td className="mono">{route2d?.summary?.totalDescent_m?.toFixed(1)}m</td>
                    <td className="mono">
                      {diff?.descentDelta_m > 0 ? '+' : ''}
                      {diff?.descentDelta_m?.toFixed(1)}m
                    </td>
                  </tr>
                  <tr>
                    <td>Max Elevation</td>
                    <td className="mono">{route3d?.summary?.maxElevation_m?.toFixed(1)}m</td>
                    <td className="mono">{route2d?.summary?.maxElevation_m?.toFixed(1)}m</td>
                    <td className="mono">
                      {(
                        (route3d?.summary?.maxElevation_m ?? 0) -
                        (route2d?.summary?.maxElevation_m ?? 0)
                      ).toFixed(1)}
                      m
                    </td>
                  </tr>
                  <tr>
                    <td>False 2D Jumps</td>
                    <td className="mono">{route3d?.summary?.false2dJumpsDetected ?? 0}</td>
                    <td className="mono" style={{ color: s2dJumpCount > 0 ? '#DC2626' : undefined }}>
                      {s2dJumpCount}
                    </td>
                    <td className="mono" style={{ color: '#1F7A4C' }}>
                      {diff?.false2dJumpsAvoided ?? 0} avoided
                    </td>
                  </tr>
                  <tr>
                    <td>Uses Elevated</td>
                    <td className="mono">{diff?.elevationAwareUsesElevated ? 'Yes' : 'No'}</td>
                    <td className="mono">{diff?.standard2dUsesElevated ? 'Yes' : 'No'}</td>
                    <td className="mono">-</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
