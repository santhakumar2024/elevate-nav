import React, { useMemo } from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from 'recharts';
import { ChevronDown, ChevronUp, Activity } from 'lucide-react';
import { buildUnifiedElevationSeries } from '../utils/geometry.js';

function ChartTooltip({ active, payload }) {
  if (!active || !payload || payload.length === 0) return null;
  const pt = payload[0]?.payload;
  if (!pt) return null;

  return (
    <div className="chart-tooltip">
      <div style={{ fontWeight: 600, marginBottom: '2px' }}>
        Distance: {Number(pt.distance_m).toFixed(1)} m
      </div>
      {pt.ele3d !== null && pt.ele3d !== undefined && (
        <div className="chart-tooltip-row" style={{ color: '#1F7A4C' }}>
          <span>3D Elevation</span>
          <span>
            {Number(pt.ele3d).toFixed(1)}m (L{pt.layer3d ?? 0} / {pt.category3d || 'street'})
          </span>
        </div>
      )}
      {pt.ele2d !== null && pt.ele2d !== undefined && (
        <div className="chart-tooltip-row" style={{ color: '#DC2626' }}>
          <span>2D Baseline</span>
          <span>
            {Number(pt.ele2d).toFixed(1)}m (L{pt.layer2d ?? 0} / {pt.category2d || 'street'})
          </span>
        </div>
      )}
    </div>
  );
}

export default function ElevationDock({
  comparison,
  open,
  onToggleOpen,
  onHoverDistanceChange,
}) {
  const s3d = comparison?.elevationAware?.summary;
  const s2d = comparison?.standard2d?.summary;

  const series = useMemo(() => {
    return buildUnifiedElevationSeries(
      comparison?.elevationAware?.elevationProfile || [],
      comparison?.standard2d?.elevationProfile || []
    );
  }, [comparison]);

  const false2dJumps = s2d?.false2dJumpsDetected ?? 0;

  const handleMouseMove = (state) => {
    if (!onHoverDistanceChange) return;
    const dist = state?.activePayload?.[0]?.payload?.distance_m;
    if (Number.isFinite(dist)) {
      onHoverDistanceChange(dist);
    } else if (
      state?.activeLabel !== undefined &&
      state?.activeLabel !== null &&
      state?.activeLabel !== '' &&
      Number.isFinite(Number(state.activeLabel))
    ) {
      onHoverDistanceChange(Number(state.activeLabel));
    }
  };

  const handleMouseLeave = () => {
    if (onHoverDistanceChange) {
      onHoverDistanceChange(null);
    }
  };

  return (
    <section
      className={`elevation-dock ${open ? '' : 'elevation-dock--collapsed'}`}
      aria-label="Elevation Cross-Section Dock"
      data-testid="elevation-dock"
    >
      <div className="dock-header">
        <div className="dock-title-group">
          <Activity size={13} strokeWidth={1.5} aria-hidden="true" />
          <span className="dock-title">Elevation Profile</span>
        </div>

        {comparison && (
          <div className="kpi-strip" data-testid="kpi-strip">
            <div className="kpi-item">
              <span className="kpi-label">Distance</span>
              <span className="kpi-value">
                <span className="kpi-3d">{s3d?.totalDistance_m?.toFixed(1)}m</span>
                <span className="kpi-sep"> / </span>
                <span className="kpi-2d">{s2d?.totalDistance_m?.toFixed(1)}m</span>
              </span>
            </div>

            <div className="kpi-item">
              <span className="kpi-label">Walk Time</span>
              <span className="kpi-value">
                <span className="kpi-3d">
                  {s3d?.walkingTime_s != null
                    ? s3d.walkingTime_s < 60
                      ? `${s3d.walkingTime_s}s`
                      : `${s3d.walkingTime_min?.toFixed(1)}m`
                    : '--'}
                </span>
                <span className="kpi-sep"> / </span>
                <span className="kpi-2d">
                  {s2d?.walkingTime_s != null
                    ? s2d.walkingTime_s < 60
                      ? `${s2d.walkingTime_s}s`
                      : `${s2d.walkingTime_min?.toFixed(1)}m`
                    : '--'}
                </span>
              </span>
            </div>

            <div className="kpi-item">
              <span className="kpi-label">Ascent</span>
              <span className="kpi-value">
                <span className="kpi-3d">+{s3d?.totalAscent_m?.toFixed(1)}m</span>
                <span className="kpi-sep"> / </span>
                <span className="kpi-2d">+{s2d?.totalAscent_m?.toFixed(1)}m</span>
              </span>
            </div>

            <div className="kpi-item">
              <span className="kpi-label">Descent</span>
              <span className="kpi-value">
                <span className="kpi-3d">-{s3d?.totalDescent_m?.toFixed(1)}m</span>
                <span className="kpi-sep"> / </span>
                <span className="kpi-2d">-{s2d?.totalDescent_m?.toFixed(1)}m</span>
              </span>
            </div>

            <div className="kpi-item">
              <span className="kpi-label">Max Ele</span>
              <span className="kpi-value">
                <span className="kpi-3d">{s3d?.maxElevation_m?.toFixed(1)}m</span>
                <span className="kpi-sep"> / </span>
                <span className="kpi-2d">{s2d?.maxElevation_m?.toFixed(1)}m</span>
              </span>
            </div>

            <div className="kpi-item">
              <span className="kpi-label">Topology</span>
              <span
                className={`topology-pill ${
                  false2dJumps > 0 ? 'topology-pill--violation' : 'topology-pill--valid'
                }`}
                data-testid="topology-status-pill"
              >
                {false2dJumps > 0
                  ? `${false2dJumps} 2D Violation${false2dJumps === 1 ? '' : 's'}`
                  : 'Valid Access'}
              </span>
            </div>
          </div>
        )}

        <button
          type="button"
          className="btn-secondary"
          onClick={onToggleOpen}
          title={open ? 'Collapse Elevation Profile' : 'Expand Elevation Profile'}
          aria-label={open ? 'Collapse Elevation Profile' : 'Expand Elevation Profile'}
          data-testid="toggle-elevation-dock-btn"
        >
          {open ? (
            <ChevronDown size={14} strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <ChevronUp size={14} strokeWidth={1.5} aria-hidden="true" />
          )}
        </button>
      </div>

      {open && (
        <div className="dock-chart-body">
          {series.length === 0 ? (
            <div className="empty-state" style={{ margin: '16px' }}>
              No elevation profile data for the current selection.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={series}
                margin={{ top: 8, right: 16, left: 0, bottom: 2 }}
                onMouseMove={handleMouseMove}
                onMouseLeave={handleMouseLeave}
              >
                <defs>
                  <linearGradient id="jauntEle3dGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#1F7A4C" stopOpacity={0.22} />
                    <stop offset="95%" stopColor="#1F7A4C" stopOpacity={0.03} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#DCDAD2" />
                <XAxis
                  dataKey="distance_m"
                  type="number"
                  domain={[0, 'dataMax']}
                  tickFormatter={(val) => `${Math.round(val)}m`}
                  tick={{ fontSize: 10.5, fontFamily: 'JetBrains Mono, monospace', fill: '#5C5A54' }}
                  stroke="#C5C2B8"
                />
                <YAxis
                  domain={[
                    (dataMin) => Math.floor(dataMin - 2),
                    (dataMax) => Math.ceil(dataMax + 2),
                  ]}
                  tickFormatter={(val) => `${Math.round(val)}m`}
                  width={44}
                  tick={{ fontSize: 10.5, fontFamily: 'JetBrains Mono, monospace', fill: '#5C5A54' }}
                  stroke="#C5C2B8"
                />
                <Tooltip content={<ChartTooltip />} />
                <Area
                  type="linear"
                  dataKey="ele2d"
                  name="Standard 2D Baseline"
                  stroke="#DC2626"
                  strokeWidth={2}
                  strokeDasharray="6 6"
                  fill="none"
                  connectNulls={false}
                  isAnimationActive={false}
                />
                <Area
                  type="linear"
                  dataKey="ele3d"
                  name="Elevation-Aware (3D)"
                  stroke="#1F7A4C"
                  strokeWidth={2}
                  fill="url(#jauntEle3dGrad)"
                  connectNulls={false}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>
      )}
    </section>
  );
}
