import { useEffect, useState } from 'react';
import { get, post } from '../api';
import { useCalls } from '../calls';
import { mmss, since } from '../format';
import { useNow } from '../live';
import type { Recommendation, Unit } from '../types';
import { Modal, StatusTag, telHref } from './common';

type Run = <T>(fn: () => Promise<T>, ok?: string) => Promise<T | undefined>;

export function RecommendedUnits({
  incidentNumber,
  incidentId,
  recommended,
  units,
  canAssign,
  run,
}: {
  incidentNumber: string | null;
  incidentId: number | null;
  recommended: Recommendation[];
  units: Unit[];
  canAssign: boolean;
  run: Run;
}) {
  const [picker, setPicker] = useState(false);
  const available = units.filter((u) => u.status === 'AVAIL').sort((a, b) => (a.distanceMiles ?? 0) - (b.distanceMiles ?? 0));
  const assign = (unitId: number, name: string) => run(() => post(`/api/incidents/${incidentId}/assign`, { unitId }), `${name} assigned`);

  return (
    <div className="panel">
      <div className="panel-head" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
        <h2>Recommended units</h2>
        <span className="small muted">
          {incidentNumber ? `For Incident #${incidentNumber}, ranked by closest available unit that fits the call type` : 'Select or create an incident'}
        </span>
        {canAssign && incidentId && (
          <button className="btn" onClick={() => setPicker(true)}>
            Choose a different unit / reassign
          </button>
        )}
      </div>
      {incidentId && recommended.length === 0 && <div className="panel-body small muted">No further units recommended. Use "Choose a different unit" to add more.</div>}
      {recommended.map((r, i) => (
        <div className="rec" key={r.unitId}>
          <div className="info">
            <b>
              {r.name} · {r.kind}
            </b>
            <span className="small muted">
              {r.reason} · Station {r.station} · ETA {mmss(r.etaSeconds)} · {r.distanceMiles} mi
            </span>
          </div>
          {canAssign && (
            <button className={`btn ${i === 0 ? 'primary' : ''}`} onClick={() => assign(r.unitId, r.name)}>
              Assign
            </button>
          )}
        </div>
      ))}
      {picker && (
        <Modal title={`Assign a unit to #${incidentNumber}`} onClose={() => setPicker(false)}>
          <p className="small muted" style={{ marginTop: 0 }}>
            Available units, closest first. To swap a unit already on the call, use Reassign on the incident detail page.
          </p>
          {available.length === 0 && <p>No units available. Consider a mutual aid request.</p>}
          {available.map((u) => (
            <div className="rec" key={u.id}>
              <div className="info">
                <b>
                  {u.name} · {u.kind}
                </b>
                <span className="small muted">
                  Station {u.station} · {u.distanceMiles ?? '?'} mi · ETA {mmss(u.etaSeconds)}
                </span>
              </div>
              <button
                className="btn"
                onClick={async () => {
                  await assign(u.id, u.name);
                  setPicker(false);
                }}
              >
                Assign
              </button>
            </div>
          ))}
        </Modal>
      )}
    </div>
  );
}

const GROUPS: { title: string; statuses: string[] }[] = [
  { title: 'Available', statuses: ['AVAIL'] },
  { title: 'Dispatched / en route', statuses: ['DISP', 'ACK', 'ENRT'] },
  { title: 'On scene / transporting', statuses: ['ONSC', 'TRAN'] },
  { title: 'At hospital / out of service', statuses: ['ATHOS', 'OOS'] },
];

export function UnitBoard({
  units,
  selectedUnitId,
  onSelect,
  hasIncident,
}: {
  units: Unit[];
  selectedUnitId: number | null;
  onSelect: (id: number) => void;
  hasIncident: boolean;
}) {
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Unit status board</h2>
        <span className="small muted">All units · click to contact</span>
      </div>
      {GROUPS.map((g) => {
        let list = units.filter((u) => g.statuses.includes(u.status));
        if (g.statuses[0] === 'AVAIL') list = list.sort((a, b) => (a.distanceMiles ?? 1e9) - (b.distanceMiles ?? 1e9));
        return (
          <div key={g.title}>
            <div className="group-head">
              {g.title} [{list.length}]{g.statuses[0] === 'AVAIL' && hasIncident ? ' · closest to incident first' : ''}
            </div>
            {list.map((u, i) => (
              <button key={u.id} className={`unit-row clickable ${selectedUnitId === u.id ? 'selected' : ''}`} onClick={() => onSelect(u.id)}>
                <span className="name">
                  {g.statuses[0] === 'AVAIL' && hasIncident ? `${i + 1} · ` : ''}
                  {u.name}
                </span>
                <span className="small muted spacer">
                  {u.status === 'AVAIL'
                    ? u.distanceMiles !== null
                      ? `${u.distanceMiles} mi · ETA ${mmss(u.etaSeconds)}`
                      : `Station ${u.station}`
                    : u.incidentNumber
                      ? `Inc #${u.incidentNumber}`
                      : u.statusReason ?? ''}
                </span>
                <StatusTag s={u.status} />
              </button>
            ))}
          </div>
        );
      })}
      <div className="panel-body small muted">Units update status from the field app or MDT: dispatched, acknowledged, en route, on scene, transporting, at hospital, available.</div>
    </div>
  );
}

interface Contact {
  unitId: number;
  unitName: string;
  status: string;
  statusAt: number;
  radioChannel: string;
  mdtLastSeenAt: number | null;
  station: { number: number; phone: string };
  crew: { shiftId: number; name: string; phoneMasked: string | null }[];
}

export function ContactPanel({ unitId, run, canChangeStatus }: { unitId: number; run: Run; canChangeStatus: boolean }) {
  const [c, setC] = useState<Contact | null>(null);
  const now = useNow();
  const calls = useCalls();
  useEffect(() => {
    setC(null);
    get<Contact>(`/api/units/${unitId}/contact`).then(setC).catch(() => setC(null));
  }, [unitId]);
  if (!c) return null;

  const attempt = (method: string, extra: Record<string, unknown> = {}, ok?: string) =>
    run(async () => {
      const r = await post<{ tel: string | null }>(`/api/units/${unitId}/contact-attempt`, { method, ...extra });
      // Opens the phone app / softphone. The number is not kept in page state.
      if (r.tel) window.location.href = telHref(r.tel);
    }, ok);

  const mdtSilent = !c.mdtLastSeenAt || now - c.mdtLastSeenAt > 120_000;

  return (
    <div className="panel contact">
      <div className="panel-head">
        <h2>Contact unit: {c.unitName}</h2>
        <span className="small" style={{ color: 'var(--red)', fontWeight: 600 }}>
          Last status {since(c.statusAt, now)} ago
        </span>
      </div>
      <div className="panel-body">
        <p className="small muted" style={{ marginTop: 0 }}>
          Try in this order. Each attempt is logged to the incident.
        </p>
        <div className="contact-step">
          <div className="info">
            <b>1. Radio hail</b>
            <div className="small muted">Channel {c.radioChannel}</div>
          </div>
          <button className="btn sm" onClick={() => attempt('radio', {}, 'Radio hail logged')}>
            Log hail
          </button>
        </div>
        <div className="contact-step">
          <div className="info">
            <b>2. Unit tablet / MDT</b>
            <div className="small muted">{mdtSilent ? 'Not responding' : `Connected (seen ${since(c.mdtLastSeenAt, now)} ago)`}</div>
          </div>
          <button className="btn sm" onClick={() => attempt('mdt', {}, 'Alert sent to unit tablet')}>
            Send alert
          </button>
        </div>
        {calls?.supported && (
          <div className="contact-step">
            <div className="info">
              <b>3. In-app voice call</b>
              <div className="small muted">{mdtSilent ? 'App not connected; may not ring' : 'Rings the crew’s app, encrypted, not recorded'}</div>
            </div>
            <button className="btn primary sm" disabled={calls.state.kind !== 'idle'} onClick={() => calls.callUnit(c.unitId, c.unitName)}>
              Call in app
            </button>
          </div>
        )}
        {c.crew.map((m, i) => (
          <div className="contact-step" key={m.shiftId}>
            <div className="info">
              <b>
                {(calls?.supported ? 4 : 3) + i}. {m.name} (personal phone)
              </b>
              <div className="small muted mono">{m.phoneMasked ?? 'Not provided'}</div>
            </div>
            <button className="btn primary sm" disabled={!m.phoneMasked} onClick={() => attempt('phone', { shiftId: m.shiftId })}>
              Call
            </button>
          </div>
        ))}
        <div className="contact-step">
          <div className="info">
            <b>{(calls?.supported ? 4 : 3) + c.crew.length}. Home station {c.station.number}</b>
            <div className="small muted mono">{c.station.phone}</div>
          </div>
          <button className="btn sm" onClick={() => attempt('station')}>
            Call
          </button>
        </div>
        <p className="small muted">Personal numbers are visible to dispatchers and supervisors only. The full number is revealed only when you press Call, and that is logged.</p>
        {canChangeStatus && (
          <div className="row wrap">
            <span className="small muted">Set status for unit:</span>
            {c.status === 'OOS' ? (
              <button className="btn sm" onClick={() => run(() => post(`/api/units/${unitId}/status`, { status: 'AVAIL' }), 'Unit available')}>
                In service
              </button>
            ) : (
              <button
                className="btn sm"
                onClick={() => {
                  const reason = prompt('Out of service reason (no patient details):');
                  if (reason !== null) run(() => post(`/api/units/${unitId}/status`, { status: 'OOS', reason: reason || 'Out of service' }), 'Unit out of service');
                }}
              >
                Out of service
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
