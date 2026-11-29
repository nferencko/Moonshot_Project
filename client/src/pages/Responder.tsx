import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post } from '../api';
import { useAuth } from '../auth';
import { telHref, useToast } from '../components/common';
import { useCalls } from '../calls';
import { NotifyBanner } from '../notifications';
import { attentionAlert, dispatchAlert } from '../sound';
import { clock, formatPhone, mmss, PRIORITY, STATUS_LABEL, yn } from '../format';
import { useConnection, useLive } from '../live';
import type { Assignment, Incident, UnitStatus } from '../types';

interface Current {
  unit: { id: number; name: string; kind: string; station: number; radioChannel: string; status: UnitStatus; statusAt: number; crew: string };
  assignment: { acknowledged_at: number | null; enroute_at: number | null; on_scene_at: number | null; transporting_at: number | null; at_hospital_at: number | null; assigned_at: number } | null;
  incident: Incident | null;
  eta: { distanceMiles: number; etaSeconds: number } | null;
  hospitals: { id: number; name: string; status: string }[];
  dispatchPhone: string;
}

function navUrl(address: string) {
  // Hands the address to the device's own maps app.
  const q = encodeURIComponent(address);
  return /iPhone|iPad|iPod/.test(navigator.userAgent) ? `maps://?daddr=${q}` : `geo:0,0?q=${q}`;
}

function PatientCard({ inc }: { inc: Incident }) {
  const pts = inc.patients.filter((p) => p.name || p.age || p.complaint || p.conscious !== undefined);
  if (!pts.length) return null;
  return (
    <div className="card">
      <h3>Patient{pts.length > 1 ? `s (${pts.length})` : ''}</h3>
      {pts.map((p, i) => (
        <div key={i} style={{ marginBottom: 8 }}>
          <div className="row">
            <b>{p.name || 'Unknown'}</b>
            <span className="spacer" />
            <span className="muted">
              {p.age || '?'} · {p.sex || '?'}
            </span>
          </div>
          <div>Chief complaint: {p.complaint || 'not given'}</div>
          <div className="yn-boxes">
            <div>Conscious: {yn(p.conscious)}</div>
            <div>Breathing: {yn(p.breathing)}</div>
            <div>Bleeding: {yn(p.bleeding)}</div>
          </div>
          <div className="muted">Allergies / meds / history: {p.history || 'not provided'}</div>
        </div>
      ))}
    </div>
  );
}

function FullDetails({ inc, me, others }: { inc: Incident; me: number; others: Assignment[] }) {
  const notes = inc.timeline.filter((t) => t.type === 'note' || t.type === 'caller_added' || t.type === 'hospital_destination');
  const hazards = [...inc.hazards, inc.accessNotes].filter(Boolean);
  return (
    <>
      <div className="card">
        <h3>Nature of call</h3>
        <div className="big">{inc.nature}</div>
        <h3 style={{ marginTop: 12 }}>Address</h3>
        <div className="big">
          {inc.address}
          {inc.addressDetail ? `, ${inc.addressDetail}` : ''}
        </div>
        {inc.address && (
          <a className="btn primary block lg" style={{ display: 'block', textAlign: 'center', marginTop: 12, textDecoration: 'none' }} href={navUrl(inc.address)}>
            Navigate to scene
          </a>
        )}
      </div>
      <PatientCard inc={inc} />
      {(inc.resources.items.length > 0 || inc.resources.other) && (
        <div className="card">
          <h3>Materials / resources requested</h3>
          {inc.resources.items.map((r) => (
            <span key={r} className="chip">
              {r}
            </span>
          ))}
          {inc.resources.other && <div>Other: {inc.resources.other}</div>}
        </div>
      )}
      {inc.callType === 'FIRE' && (
        <div className="card">
          <h3>Fire details</h3>
          {[inc.fireDetails.structureType, inc.fireDetails.floors, inc.fireDetails.hydrant && `Hydrant: ${inc.fireDetails.hydrant}`].filter(Boolean).join(' · ') || 'None recorded'}
          {inc.fireDetails.personsTrapped && <div style={{ color: 'var(--red)', fontWeight: 700 }}>PERSONS TRAPPED</div>}
        </div>
      )}
      {hazards.length > 0 && (
        <div className="card safety">
          <h3>⚠ Scene safety</h3>
          {hazards.join(' · ')}
        </div>
      )}
      <div className="card">
        <h3>Dispatch notes</h3>
        {notes.length === 0 && <div className="muted">None</div>}
        {notes.map((n) => (
          <div key={n.id}>
            <span className="muted mono">{clock(n.at)}</span> {n.text ?? n.label}
          </div>
        ))}
        {inc.caller?.callback && (
          <div style={{ marginTop: 6 }}>
            Caller callback: <a href={telHref(inc.caller.callback)}>{inc.caller.callback}</a>
          </div>
        )}
        {inc.hospital && <div style={{ marginTop: 6 }}>Destination: {inc.hospital.name}</div>}
      </div>
      {others.filter((a) => a.unitId !== me).length > 0 && (
        <div className="card">
          <h3>Also responding</h3>
          {others
            .filter((a) => a.unitId !== me && !a.clearedAt)
            .map((a) => (
              <div key={a.id} className="row">
                <b>{a.unitName}</b>
                <span className="spacer" />
                <span className="muted">{a.onSceneAt ? 'On scene' : a.etaSeconds !== null ? `ETA ${mmss(a.etaSeconds)}` : STATUS_LABEL[a.unitStatus]}</span>
              </div>
            ))}
        </div>
      )}
    </>
  );
}

export default function Responder() {
  const { me, logout } = useAuth();
  const { toast, run } = useToast();
  const connected = useConnection();
  const [cur, setCur] = useState<Current | null>(null);
  const [ping, setPing] = useState(false);
  const [showFull, setShowFull] = useState(false);
  const [note, setNote] = useState('');
  const [hospitalId, setHospitalId] = useState<number | null>(null);
  const lastIncident = useRef<number | null>(null);
  const calls = useCalls();

  const load = useCallback(async () => {
    const c = await get<Current>('/api/responder/current');
    setCur(c);
    const incId = c.incident?.id ?? null;
    if (incId && incId !== lastIncident.current) {
      if (lastIncident.current !== null || document.visibilityState === 'visible') dispatchAlert();
      setShowFull(false);
      setHospitalId(c.incident?.hospital?.id ?? null);
    }
    lastIncident.current = incId;
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 30_000); // fallback if the live connection drops
    return () => clearInterval(t);
  }, [load]);

  useLive((e) => {
    if (e.type === 'unit' && e.ping) {
      setPing(true);
      attentionAlert();
    }
    load();
  });

  // Share GPS position with dispatch while the app is open (only if allowed by the user).
  useEffect(() => {
    if (!navigator.geolocation) return;
    let lastSent = 0;
    const watch = navigator.geolocation.watchPosition(
      (pos) => {
        if (Date.now() - lastSent < 30_000) return;
        lastSent = Date.now();
        post('/api/responder/position', { lat: pos.coords.latitude, lng: pos.coords.longitude }).catch(() => {});
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 15_000 },
    );
    return () => navigator.geolocation.clearWatch(watch);
  }, []);

  if (!cur) return <div className="loading">Loading…</div>;

  // Record phone attempts on the timeline; don't block the dialer from opening.
  const logPhone = () => {
    post('/api/responder/contact-dispatch', { method: 'phone' }).catch(() => {});
  };

  const setStatus = (status: string, extra: Record<string, unknown> = {}) =>
    run(async () => {
      await post('/api/responder/status', { status, ...extra });
      setPing(false);
      await load();
    }, `Status: ${STATUS_LABEL[status as UnitStatus]}`);

  const inc = cur.incident;
  const a = cur.assignment;
  const prio = inc?.priority ? PRIORITY[inc.priority] : null;
  const isAlert = inc && a && !a.enroute_at && !showFull;

  const header = (
    <div className="phone-head">
      <div>
        <h1>{cur.unit.name}</h1>
        <div className="small">
          {inc ? `Incident #${inc.number} · P${inc.priority} ${prio?.symbol} ${inc.nature}` : `Crew: ${cur.unit.crew || '—'} · Station ${cur.unit.station}`}
        </div>
      </div>
      <span className={`status ${cur.unit.status}`} style={{ fontSize: 13, padding: '4px 10px' }}>
        {STATUS_LABEL[cur.unit.status].toUpperCase()}
      </span>
    </div>
  );

  const pingBanner = ping && (
    <div className="ping" role="alert">
      Dispatch is trying to reach you. Update your status or call dispatch.
      <button className="btn sm" style={{ marginLeft: 8 }} onClick={() => setPing(false)}>
        OK
      </button>
    </div>
  );

  const footer = (
    <div className="phone-foot">
      <div className="row">
        {calls?.supported ? (
          <button className="btn primary block lg" onClick={() => calls.callDispatch()} disabled={calls.state.kind !== 'idle'}>
            Call dispatch (in app)
          </button>
        ) : (
          <a className="btn primary block lg" style={{ textAlign: 'center', textDecoration: 'none' }} href={telHref(cur.dispatchPhone)} onClick={logPhone}>
            Call dispatch
          </a>
        )}
        {inc && (
          <button
            className="btn danger lg"
            onClick={() => {
              if (confirm('Send EMERGENCY alert to dispatch?')) run(() => post('/api/responder/emergency'), 'EMERGENCY sent to dispatch');
            }}
          >
            Emergency
          </button>
        )}
      </div>
      <div className="contact-dispatch">
        <a className="opt" href={telHref(cur.dispatchPhone)} onClick={logPhone} style={{ textDecoration: 'none', color: 'inherit' }}>
          <span className="muted">Phone (any phone)</span>
          <b className="mono">{formatPhone(cur.dispatchPhone)}</b>
        </a>
        <div className="opt">
          <span className="muted">No signal? Radio</span>
          <b>{cur.unit.radioChannel}</b>
          <button className="link-btn small" style={{ textAlign: 'left' }} onClick={() => run(() => post('/api/responder/contact-dispatch', { method: 'radio' }), 'Radio hail logged')}>
            Log radio hail
          </button>
        </div>
      </div>
      <div className="row small muted">
        <span className={connected ? '' : 'error'}>{connected ? 'Live' : 'Reconnecting…'}</span>
        <span className="spacer" />
        <Link to="/account">Account</Link>
        <button className="link-btn" onClick={() => logout()}>
          End shift / sign out
        </button>
      </div>
    </div>
  );

  // --- No incident: standing by ---
  if (!inc || !a) {
    return (
      <div className="phone">
        {header}
        <NotifyBanner />
        {pingBanner}
        <div className="phone-body">
          <div className="card">
            <h3>Standing by</h3>
            <p>
              Signed in as {me?.user.displayName}. Crew: {cur.unit.crew || '—'}.
            </p>
            <p className="muted">New dispatches appear here automatically and the device vibrates.</p>
            {cur.unit.status === 'OOS' ? (
              <button className="btn primary block lg" onClick={() => setStatus('AVAIL')}>
                Back in service (available)
              </button>
            ) : (
              <button
                className="btn block"
                onClick={() => {
                  const reason = prompt('Out of service reason (e.g. restocking, fuel):');
                  if (reason !== null) setStatus('OOS', { reason: reason || 'Out of service' });
                }}
              >
                Go out of service
              </button>
            )}
          </div>
        </div>
        {footer}
        {toast}
      </div>
    );
  }

  // --- Alert view (dispatched, not yet en route) ---
  if (isAlert) {
    return (
      <div className="phone">
        {header}
        <NotifyBanner />
        <div className={`phone-prio ${prio?.cls ?? ''}`}>
          <div>
            <div className="big">
              {prio?.symbol} P{inc.priority} {prio?.label}
            </div>
            <div className="small">
              Incident #{inc.number} · Dispatched {clock(a.assigned_at)}
            </div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div className="big">{mmss(cur.eta?.etaSeconds)}</div>
            <div className="small">{cur.eta ? `${cur.eta.distanceMiles} mi` : ''}</div>
          </div>
        </div>
        {pingBanner}
        <div className="phone-body">
          <FullDetails inc={inc} me={cur.unit.id} others={inc.assignments} />
        </div>
        <div className="phone-foot">
          <div className="row">
            <button className="btn block lg" disabled={!!a.acknowledged_at} onClick={() => setStatus('ACK')}>
              {a.acknowledged_at ? 'Acknowledged ✓' : 'Acknowledge'}
            </button>
            <button className="btn primary block lg" onClick={() => setStatus('ENRT')}>
              En route
            </button>
          </div>
          <div className="small muted">Acknowledge confirms you received the call. Tap En route when the unit is moving.</div>
        </div>
        {footer}
        {toast}
      </div>
    );
  }

  // --- Active view ---
  const steps: [string, number | null][] = [
    ['Dispatched', a.assigned_at],
    ['Acknowledged', a.acknowledged_at],
    ['En route', a.enroute_at],
    ['On scene', a.on_scene_at],
    ['Transporting', a.transporting_at],
    ['At hospital', a.at_hospital_at],
  ];
  const done = steps.filter(([, t]) => t);
  const hospitalName = cur.hospitals.find((h) => h.id === hospitalId)?.name ?? inc.hospital?.name;
  const first = inc.patients[0];

  return (
    <div className="phone">
      {header}
      <NotifyBanner />
      {pingBanner}
      <div className="phone-body">
        <div className="card">
          <h3>Update status (tap to notify dispatch)</h3>
          {done.map(([label, t], i) => (
            <div key={label} className="step">
              <span className="num">{i + 1}</span>
              {label} · {clock(t)} ✓
            </div>
          ))}
          <div className="stack">
            {!a.on_scene_at && (
              <button className="btn primary block lg" onClick={() => setStatus('ONSC')}>
                On scene
              </button>
            )}
            {!a.transporting_at && (
              <div className="row">
                <select value={hospitalId ?? ''} onChange={(e) => setHospitalId(Number(e.target.value) || null)} aria-label="Destination hospital">
                  <option value="">Choose hospital…</option>
                  {cur.hospitals.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name}
                      {h.status === 'DIVERSION' ? ' (DIVERSION)' : ''}
                    </option>
                  ))}
                </select>
                <button className={`btn lg ${a.on_scene_at ? 'primary' : ''}`} disabled={!hospitalId} onClick={() => setStatus('TRAN', { hospitalId })}>
                  Transporting
                </button>
              </div>
            )}
            {a.transporting_at && !a.at_hospital_at && (
              <button className="btn primary block lg" onClick={() => setStatus('ATHOS')}>
                At hospital{hospitalName ? ` (${hospitalName})` : ''}
              </button>
            )}
            <button className="btn block lg" onClick={() => confirm('Clear this incident and become available?') && setStatus('AVAIL')}>
              Clear &amp; available
            </button>
          </div>
        </div>

        {!a.on_scene_at && (
          <div className="card">
            <div className="row">
              <h3>Route</h3>
              <span className="spacer" />
              <span className="muted">
                ETA {mmss(cur.eta?.etaSeconds)} · {cur.eta?.distanceMiles ?? '?'} mi
              </span>
            </div>
            {inc.address && (
              <a className="btn block" style={{ display: 'block', textAlign: 'center', textDecoration: 'none' }} href={navUrl(inc.address)}>
                Open turn-by-turn navigation
              </a>
            )}
          </div>
        )}

        {showFull ? (
          <>
            <FullDetails inc={inc} me={cur.unit.id} others={inc.assignments} />
            <button className="link-btn" onClick={() => setShowFull(false)}>
              Hide full details
            </button>
          </>
        ) : (
          <div className="card">
            <h3>Incident summary</h3>
            <div className="big">{inc.address}</div>
            {first && (
              <div>
                {first.age || '?'} {first.sex || ''} · {first.complaint || 'no complaint recorded'}
              </div>
            )}
            {(inc.hazards.length > 0 || inc.accessNotes) && (
              <div style={{ color: 'var(--orange)', fontWeight: 600 }}>⚠ {[...inc.hazards, inc.accessNotes].filter(Boolean).join(' · ')}</div>
            )}
            {inc.resources.items.length > 0 && <div>Materials requested: {inc.resources.items.join(', ')}</div>}
            <button className="link-btn" style={{ marginTop: 8 }} onClick={() => setShowFull(true)}>
              View full dispatch details
            </button>
          </div>
        )}

        <div className="card">
          <h3>Notes to dispatch</h3>
          <label className="field">
            Add update (backup request, patient count, access issue)
            <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Type or dictate a note" maxLength={2000} rows={2} />
          </label>
          <div className="row" style={{ marginTop: 8 }}>
            <button
              className="btn block"
              onClick={() =>
                run(async () => {
                  await post('/api/responder/notes', { kind: 'backup', text: note.trim() });
                  setNote('');
                }, 'Backup requested')
              }
            >
              Request backup
            </button>
            <button
              className="btn primary block"
              disabled={!note.trim()}
              onClick={() =>
                run(async () => {
                  await post('/api/responder/notes', { kind: 'note', text: note.trim() });
                  setNote('');
                }, 'Note sent')
              }
            >
              Send note
            </button>
          </div>
        </div>
      </div>
      {footer}
      {toast}
    </div>
  );
}
