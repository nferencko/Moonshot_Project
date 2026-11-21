import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { download, get } from '../api';
import { useAuth } from '../auth';
import AlertStrip from '../components/AlertStrip';
import { Modal, useToast } from '../components/common';
import { clock, mmss } from '../format';
import { useLive } from '../live';
import type { Alert } from '../types';

interface Dashboard {
  tiles: { calls: number; avgCallToDispatch: number | null; avgResponse: number | null; activeIncidents: number; unitsAvailable: number; unitsTotal: number };
  responseTarget: number;
  retentionDays: number;
  alerts: Alert[];
  responseByPriority: { priority: number; count: number; avgSeconds: number | null }[];
  volumeByHour: { hour: number; EMS: number; FIRE: number; OTHER: number }[];
  utilization: { unitId: number; name: string; calls: number; busySeconds: number }[];
  system: { primary: string; backup: string; liveClients: number; unitsReportingGps: number; unitsOnShift: number; offlineMode: string };
}

const SERIES = { EMS: '#2a78d6', FIRE: '#eb6834' };

/** Response time by priority: one series, so one hue; target as a dashed reference line. */
function ResponseChart({ data, target }: { data: Dashboard['responseByPriority']; target: number }) {
  const W = 420;
  const H = 180;
  const left = 40;
  const bottom = 24;
  const raw = Math.max(target * 1.15, ...data.map((d) => d.avgSeconds ?? 0), 60);
  const max = Math.ceil(raw / 120) * 120; // round axis to whole 2-minute steps
  const y = (v: number) => H - bottom - (v / max) * (H - bottom - 22);
  const bw = 34;
  const slot = (W - left) / data.length;
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Average response time by priority versus target">
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line x1={left} x2={W} y1={y(max * f)} y2={y(max * f)} stroke="#e4e7ec" />
          <text x={left - 6} y={y(max * f) + 4} textAnchor="end">
            {mmss(max * f)}
          </text>
        </g>
      ))}
      {data.map((d, i) => {
        const x = left + slot * i + slot / 2 - bw / 2;
        const v = d.avgSeconds ?? 0;
        return (
          <g key={d.priority}>
            <rect x={x} y={y(v)} width={bw} height={Math.max(0, y(0) - y(v))} rx={4} fill={SERIES.EMS}>
              <title>
                P{d.priority}: {d.avgSeconds === null ? 'no data' : `avg ${mmss(d.avgSeconds)} over ${d.count} calls`}
              </title>
            </rect>
            <rect x={x} y={y(v) + 4} width={bw} height={Math.max(0, y(0) - y(v) - 4)} fill={SERIES.EMS} pointerEvents="none" />
            <text x={x + bw / 2} y={H - 8} textAnchor="middle">
              P{d.priority}
            </text>
            {d.avgSeconds !== null && (
              <text x={x + bw / 2} y={y(v) - 4} textAnchor="middle" style={{ fill: '#1d2433' }}>
                {mmss(d.avgSeconds)}
              </text>
            )}
          </g>
        );
      })}
      <line x1={left} x2={W} y1={y(target)} y2={y(target)} stroke="#475467" strokeDasharray="5 4" strokeWidth={1.5} />
      <text x={W - 2} y={y(target) - 4} textAnchor="end">
        target {mmss(target)}
      </text>
    </svg>
  );
}

/** Calls per hour, EMS vs fire, as grouped thin bars. */
function VolumeChart({ data }: { data: Dashboard['volumeByHour'] }) {
  const W = 420;
  const H = 180;
  const left = 24;
  const bottom = 22;
  const max = Math.max(2, ...data.map((d) => Math.max(d.EMS, d.FIRE + d.OTHER)));
  const slot = (W - left) / 24;
  const bw = Math.max(3, slot / 2 - 2);
  const y = (v: number) => H - bottom - (v / max) * (H - bottom - 8);
  return (
    <div>
      <div className="row small" style={{ marginBottom: 4 }}>
        <span style={{ display: 'inline-block', width: 10, height: 10, background: SERIES.EMS, borderRadius: 2 }} /> EMS
        <span style={{ display: 'inline-block', width: 10, height: 10, background: SERIES.FIRE, borderRadius: 2, marginLeft: 10 }} /> Fire / other
      </div>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Calls per hour, EMS versus fire">
        <line x1={left} x2={W} y1={y(0)} y2={y(0)} stroke="#d0d5dd" />
        <line x1={left} x2={W} y1={y(max)} y2={y(max)} stroke="#e4e7ec" />
        <text x={left - 4} y={y(max) + 4} textAnchor="end">
          {max}
        </text>
        {data.map((d) => {
          const x = left + slot * d.hour + 1;
          const fire = d.FIRE + d.OTHER;
          return (
            <g key={d.hour}>
              <rect x={x} y={y(0) - (d.EMS ? y(0) - y(d.EMS) : 0)} width={bw} height={d.EMS ? y(0) - y(d.EMS) : 0} rx={2} fill={SERIES.EMS} />
              <rect x={x + bw + 2} y={y(fire)} width={bw} height={fire ? y(0) - y(fire) : 0} rx={2} fill={SERIES.FIRE} />
              <rect x={x - 1} y={0} width={slot} height={H - bottom} fill="transparent">
                <title>
                  {String(d.hour).padStart(2, '0')}:00 · EMS {d.EMS} · Fire/other {fire}
                </title>
              </rect>
              {d.hour % 3 === 0 && (
                <text x={x + bw} y={H - 6} textAnchor="middle">
                  {String(d.hour).padStart(2, '0')}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

interface AuditHit {
  id: number;
  ts: number;
  username: string | null;
  role: string | null;
  action: string;
  detail: string | null;
  ip: string | null;
  incident_number: string | null;
  incident_id: number | null;
}

function AuditSearch({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState({ q: '', user: '', incident: '' });
  const [rows, setRows] = useState<AuditHit[] | null>(null);
  const [verify, setVerify] = useState<{ ok: boolean; checked: number; brokenAtId?: number } | null>(null);
  const { run } = useToast();
  const search = () =>
    run(async () => {
      const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v));
      setRows(await get<AuditHit[]>(`/api/supervisor/audit?${p}`));
    });
  return (
    <Modal title="Search audit log" onClose={onClose}>
      <div className="grid3">
        <label className="field">
          Action contains
          <input value={q.q} onChange={(e) => setQ({ ...q, q: e.target.value })} placeholder="e.g. patient" />
        </label>
        <label className="field">
          User
          <input value={q.user} onChange={(e) => setQ({ ...q, user: e.target.value })} />
        </label>
        <label className="field">
          Incident #
          <input value={q.incident} onChange={(e) => setQ({ ...q, incident: e.target.value })} />
        </label>
      </div>
      <div className="row" style={{ margin: '10px 0' }}>
        <button className="btn primary" onClick={search}>
          Search
        </button>
        <button className="btn" onClick={() => run(async () => setVerify(await get('/api/supervisor/audit/verify')))}>
          Verify log integrity
        </button>
      </div>
      {verify && (
        <div className={verify.ok ? 'notice' : 'error'}>
          {verify.ok ? `Intact: all ${verify.checked} entries chain correctly.` : `TAMPERING DETECTED at entry ${verify.brokenAtId}. Escalate immediately.`}
        </div>
      )}
      {rows && (
        <table className="tbl" style={{ marginTop: 8 }}>
          <thead>
            <tr>
              <th>Time</th>
              <th>User</th>
              <th>Action</th>
              <th>Inc</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="mono small">
                  {new Date(r.ts).toLocaleDateString()} {clock(r.ts)}
                </td>
                <td>
                  {r.username}
                  <div className="small muted">{r.role}</div>
                </td>
                <td>
                  {r.action}
                  {r.detail && <div className="small muted">{r.detail}</div>}
                </td>
                <td>{r.incident_id ? <Link to={`/incidents/${r.incident_id}`}>{r.incident_number}</Link> : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}

export default function Supervisor() {
  const { me, logout } = useAuth();
  const nav = useNavigate();
  const { toast, run } = useToast();
  const [period, setPeriod] = useState('today');
  const [d, setD] = useState<Dashboard | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);

  const load = useCallback(() => get<Dashboard>(`/api/supervisor/dashboard?period=${period}`).then(setD), [period]);
  useEffect(() => {
    load();
    const t = setInterval(load, 20_000);
    return () => clearInterval(t);
  }, [load]);
  useLive(() => load());

  if (!d) return <div className="loading">Loading…</div>;
  const maxBusy = Math.max(1, ...d.utilization.map((u) => u.busySeconds));

  return (
    <div>
      <header className="topbar">
        <h1>{me?.agencyName} Supervisor</h1>
        <select value={period} onChange={(e) => setPeriod(e.target.value)} style={{ width: 'auto', padding: '2px 8px' }} aria-label="Period">
          <option value="today">Period: Today</option>
          <option value="week">Period: Last 7 days</option>
          <option value="month">Period: Last 30 days</option>
        </select>
        <span className="spacer" />
        <span>Supervisor: {me?.user.displayName}</span>
        <Link to="/console">Open dispatch console</Link>
        <Link to="/settings">Settings</Link>
        <Link to="/account">Account</Link>
        <button className="link-btn" onClick={() => logout()}>
          Sign out
        </button>
      </header>
      <AlertStrip alerts={d.alerts.filter((a) => a.level === 'EMERGENCY')} canAck run={run} />

      <div className="tiles">
        {[
          ['Calls', String(d.tiles.calls)],
          ['Avg call-to-dispatch', mmss(d.tiles.avgCallToDispatch)],
          ['Avg response time', mmss(d.tiles.avgResponse)],
          ['Active incidents', String(d.tiles.activeIncidents)],
          ['Units available', `${d.tiles.unitsAvailable} of ${d.tiles.unitsTotal}`],
        ].map(([k, v]) => (
          <div key={k} className="tile">
            <div className="k">{k}</div>
            <div className="v">{v}</div>
          </div>
        ))}
      </div>

      <div className="sup">
        <div className="panel">
          <div className="panel-head">
            <h2>Alerts</h2>
            <span className="small muted">Most urgent first</span>
          </div>
          {d.alerts.length === 0 && <div className="panel-body muted">No active alerts.</div>}
          {d.alerts.map((a, i) => (
            <div className="rec" key={i}>
              <div className="info">
                <span className={`level ${a.level}`}>
                  {a.level === 'HIGH' || a.level === 'EMERGENCY' ? '▲' : a.level === 'MED' ? '■' : '◇'} {a.level}
                </span>{' '}
                <b style={{ display: 'inline' }}>{a.title}</b>
                <div className="small muted">{a.detail}</div>
              </div>
              {a.incidentId ? (
                <button className="btn sm" onClick={() => nav(`/incidents/${a.incidentId}`)}>
                  Open
                </button>
              ) : a.unitId ? (
                <button className="btn sm" onClick={() => nav('/console')}>
                  Contact
                </button>
              ) : null}
            </div>
          ))}
          <div className="panel-body small muted">
            Alert thresholds are set in <Link to="/settings">Settings</Link>.
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="panel">
            <div className="panel-head">
              <h2>Response time by priority</h2>
              <span className="small muted">Target: {mmss(d.responseTarget)}</span>
            </div>
            <div className="panel-body">
              <ResponseChart data={d.responseByPriority} target={d.responseTarget} />
            </div>
          </div>
          <div className="panel">
            <div className="panel-head">
              <h2>Call volume by hour</h2>
              <span className="small muted">EMS vs fire</span>
            </div>
            <div className="panel-body">
              <VolumeChart data={d.volumeByHour} />
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <h2>Unit utilization</h2>
          </div>
          {d.utilization.map((u) => (
            <div className="unit-row" key={u.unitId} style={{ flexWrap: 'wrap' }}>
              <span className="name">{u.name}</span>
              <span className="small muted spacer" style={{ textAlign: 'right' }}>
                {u.calls} {u.calls === 1 ? 'call' : 'calls'} · {mmss(u.busySeconds)} busy
              </span>
              <div style={{ width: '100%', height: 4, background: '#f2f4f7', borderRadius: 2 }}>
                <div style={{ width: `${(u.busySeconds / maxBusy) * 100}%`, height: 4, background: SERIES.EMS, borderRadius: 2 }} />
              </div>
            </div>
          ))}
          <div className="panel-body small muted">Helps spot overworked units and uneven coverage between stations.</div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <h2>System status and failover</h2>
          </div>
          <div className="panel-body">
            {[
              ['Primary system', d.system.primary],
              ['Backup system', d.system.backup],
              ['Live connected screens', String(d.system.liveClients)],
              ['Units reporting GPS', `${d.system.unitsReportingGps} of ${d.system.unitsOnShift} on shift`],
              ['Offline mode', d.system.offlineMode],
            ].map(([k, v]) => (
              <div className="row" key={k} style={{ padding: '3px 0' }}>
                <span>{k}</span>
                <span className="spacer" />
                <b>{v}</b>
              </div>
            ))}
            <p className="small muted">
              If the connection drops, screens show "Reconnecting" and refresh automatically when it returns. Keep a manual log and radio procedures for outages.
            </p>
          </div>
        </div>

        <div className="panel wide2">
          <div className="panel-head">
            <h2>Reports and compliance</h2>
          </div>
          <div className="panel-body">
            <div className="row wrap">
              <button className="btn" onClick={() => run(() => download(`/api/supervisor/export/response-times.csv?period=${period}`, 'response-times.csv'), 'Exported')}>
                Export response times
              </button>
              <button className="btn" onClick={() => run(() => download(`/api/supervisor/export/incidents.csv?period=${period}`, 'incident-report.csv'), 'Exported')}>
                Export incident report
              </button>
              <button className="btn" onClick={() => setAuditOpen(true)}>
                Search audit log
              </button>
            </div>
            <p>Data retention: protected details are removed from closed incidents after {d.retentionDays} days (change in Settings).</p>
            <p className="small muted">
              Exports contain times, codes and units only, no patient or caller details. Who viewed or changed patient details is recorded. Patient information is only shown to
              roles that need it.
            </p>
          </div>
        </div>
      </div>
      {auditOpen && <AuditSearch onClose={() => setAuditOpen(false)} />}
      {toast}
    </div>
  );
}
