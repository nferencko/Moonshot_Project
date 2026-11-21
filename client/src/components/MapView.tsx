import { useState } from 'react';
import type { QueueItem, Unit } from '../types';

interface Props {
  center: { lat: number; lng: number };
  units: Unit[];
  incidents: QueueItem[];
  selected?: { lat: number | null; lng: number | null; number: string } | null;
  highlightUnitIds?: number[];
  height?: number;
}

const STATUS_COLOR: Record<string, string> = {
  AVAIL: '#067647',
  DISP: '#b54708',
  ACK: '#b54708',
  ENRT: '#b54708',
  ONSC: '#1d4ed8',
  TRAN: '#1d4ed8',
  ATHOS: '#6941c6',
  OOS: '#667085',
};

/**
 * Schematic map: plots units and incidents by coordinates with no external
 * tiles, so no location data leaves the system. Replace with the agency's
 * GIS / map service (self-hosted tiles keep the same guarantee).
 */
export default function MapView({ center, units, incidents, selected, highlightUnitIds = [], height = 260 }: Props) {
  const [layers, setLayers] = useState({ units: true, incidents: true });
  const W = 600;
  const H = 300;
  const pts = [
    ...units.map((u) => ({ lat: u.lat, lng: u.lng })),
    ...incidents.filter((i) => i.lat !== null).map((i) => ({ lat: i.lat!, lng: i.lng! })),
    center,
  ];
  if (selected?.lat != null) pts.push({ lat: selected.lat, lng: selected.lng! });
  const lats = pts.map((p) => p.lat);
  const lngs = pts.map((p) => p.lng);
  const pad = 0.01;
  const minLat = Math.min(...lats) - pad;
  const maxLat = Math.max(...lats) + pad;
  const minLng = Math.min(...lngs) - pad;
  const maxLng = Math.max(...lngs) + pad;
  const x = (lng: number) => ((lng - minLng) / (maxLng - minLng || 1)) * W;
  const y = (lat: number) => H - ((lat - minLat) / (maxLat - minLat || 1)) * H;

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Map</h2>
        <div className="row small">
          Layers:
          <label className="check" style={{ margin: 0 }}>
            <input type="checkbox" checked={layers.units} onChange={(e) => setLayers({ ...layers, units: e.target.checked })} /> Units
          </label>
          <label className="check" style={{ margin: 0 }}>
            <input
              type="checkbox"
              checked={layers.incidents}
              onChange={(e) => setLayers({ ...layers, incidents: e.target.checked })}
            />{' '}
            Incidents
          </label>
        </div>
      </div>
      <div className="panel-body">
        <div className="map" style={{ height }}>
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label="Map of units and incidents">
            {selected?.lat != null &&
              units
                .filter((u) => highlightUnitIds.includes(u.id))
                .map((u) => (
                  <line
                    key={'l' + u.id}
                    x1={x(u.lng)}
                    y1={y(u.lat)}
                    x2={x(selected.lng!)}
                    y2={y(selected.lat!)}
                    stroke="#1e3a5f"
                    strokeDasharray="4 3"
                    strokeWidth={1.5}
                  />
                ))}
            {layers.incidents &&
              incidents
                .filter((i) => i.lat !== null)
                .map((i) => (
                  <g key={'i' + i.id}>
                    <rect x={x(i.lng!) - 5} y={y(i.lat!) - 5} width={10} height={10} fill="#b42318" opacity={0.6} transform={`rotate(45 ${x(i.lng!)} ${y(i.lat!)})`} />
                    <title>Inc #{i.number}</title>
                  </g>
                ))}
            {layers.units &&
              units.map((u) => {
                // Units parked at the same station share a point: stack their labels.
                const key = `${Math.round(x(u.lng))},${Math.round(y(u.lat))}`;
                const stackIdx = units.filter((o) => `${Math.round(x(o.lng))},${Math.round(y(o.lat))}` === key).indexOf(u);
                return (
                  <g key={'u' + u.id}>
                    <circle cx={x(u.lng) + stackIdx * 3} cy={y(u.lat)} r={highlightUnitIds.includes(u.id) ? 7 : 5} fill={STATUS_COLOR[u.status]} stroke="#fff" strokeWidth={1.5} />
                    <text x={x(u.lng) + 10 + stackIdx * 3} y={y(u.lat) + 4 + stackIdx * 11} fontSize={10} fill="#344054">
                      {u.name}
                    </text>
                  </g>
                );
              })}
            {selected?.lat != null && (
              <g>
                <path
                  d={`M ${x(selected.lng!)} ${y(selected.lat)} l -8 -16 a 8 8 0 1 1 16 0 z`}
                  fill="#b42318"
                  stroke="#fff"
                  strokeWidth={1.5}
                />
                <text x={x(selected.lng!) + 10} y={y(selected.lat) - 10} fontSize={11} fontWeight={700} fill="#b42318">
                  #{selected.number}
                </text>
              </g>
            )}
          </svg>
        </div>
        <p className="small muted" style={{ margin: '6px 0 0' }}>
          Schematic view (positions from unit GPS or home station). Connect the agency's GIS for streets, boundaries and hydrants.
        </p>
      </div>
    </div>
  );
}
