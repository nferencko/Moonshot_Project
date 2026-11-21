import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { get, patch, post, put } from '../api';
import { useAuth } from '../auth';
import { Modal, PriorityBadge, StatusTag, useToast } from '../components/common';
import { ContactPanel } from '../components/UnitPanels';
import { clock, dateShort, mmss, since, STATUS_LABEL } from '../format';
import { useLive, useNow } from '../live';
import type { Hospital, Incident, Reference, Unit } from '../types';

interface AuditRow {
  id: number;
  ts: number;
  username: string | null;
  role: string | null;
  action: string;
  detail: string | null;
}

export default function IncidentDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const { can } = useAuth();
  const { toast, run } = useToast();
  const now = useNow();
  const [inc, setInc] = useState<Incident | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hospitals, setHospitals] = useState<Hospital[]>([]);
  const [hospitalChoice, setHospitalChoice] = useState<number | null>(null);
  const [auditRows, setAuditRows] = useState<AuditRow[]>([]);
  const [reference, setReference] = useState<Reference | null>(null);
  const [note, setNote] = useState('');
  const [aid, setAid] = useState({ agency: '', need: '' });
  const [reassignFrom, setReassignFrom] = useState<number | null>(null);
  const [addUnit, setAddUnit] = useState(false);
  const [units, setUnits] = useState<Unit[]>([]);
  const [contactUnit, setContactUnit] = useState<number | null>(null);
  const [premiseEdit, setPremiseEdit] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const i = await get<Incident>(`/api/incidents/${id}`);
      setInc(i);
      setHospitalChoice((h) => h ?? i.hospital?.id ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load incident');
    }
  }, [id]);
  const loadHospitals = useCallback(() => get<Hospital[]>(`/api/hospitals?incidentId=${id}`).then(setHospitals), [id]);
  const loadAudit = useCallback(() => {
    if (can('view_reports')) get<AuditRow[]>(`/api/incidents/${id}/audit`).then(setAuditRows).catch(() => {});
  }, [id, can]);
  const loadUnits = useCallback(() => get<Unit[]>(`/api/units?incidentId=${id}`).then(setUnits), [id]);

  useEffect(() => {
    load();
    loadHospitals();
    loadAudit();
    loadUnits();
    get<Reference>('/api/reference').then((r) => {
      setReference(r);
      setAid((a) => ({ ...a, agency: a.agency || r.mutualAidAgencies[0] }));
    });
  }, [load, loadHospitals, loadAudit, loadUnits]);

  useLive((e) => {
    if (e.type === 'incident' && String(e.id) === id) {
      load();
      loadAudit();
    }
    if (e.type === 'hospital') loadHospitals();
    if (e.type === 'unit') loadUnits();
  });

  if (error) {
    return (
      <div className="panel" style={{ margin: 24, padding: 24 }}>
        <p>{error}</p>
        <Link to="/console">← Back to console</Link>
      </div>
    );
  }
  if (!inc) return <div className="loading">Loading…</div>;

  const live = inc.assignments.filter((a) => !a.clearedAt);
  const statusText = inc.status === 'closed' ? 'Closed' : live.length ? STATUS_LABEL[live[0].unitStatus] : inc.status === 'pending' ? 'Unassigned' : inc.status;
  const open = inc.status !== 'closed';
  const available = units.filter((u) => u.status === 'AVAIL').sort((a, b) => (a.distanceMiles ?? 0) - (b.distanceMiles ?? 0));
  const patients = inc.patients.filter((p) => p.name || p.age || p.complaint);
  const fire = inc.fireDetails;

  return (
    <div>
      <header className="topbar">
        <Link to="/console">← Back to console</Link>
        <h1>Incident #{inc.number}</h1>
        <PriorityBadge p={inc.priority} />
        <span>
          {inc.nature} · {inc.address}
        </span>
        <span className="spacer" />
        <span className="pill">STATUS: {statusText}</span>
        {can('close_incident') && open && inc.status !== 'draft' && (
          <button
            className="btn sm"
            style={{ background: 'transparent', color: '#fff', borderColor: '#fff' }}
            onClick={() => {
              if (confirm('Close this incident? Any units still assigned will be cleared.')) run(() => post(`/api/incidents/${inc.id}/close`), 'Incident closed');
            }}
          >
            Close incident
          </button>
        )}
      </header>

      <div className="detail">
        {/* Timeline */}
        <div className="panel">
          <div className="panel-head">
            <h2>Timeline</h2>
            <span className="small muted">Elapsed {inc.closedAt ? mmss((inc.closedAt - inc.callReceivedAt) / 1000) : since(inc.callReceivedAt, now)}</span>
          </div>
          <div className="panel-body" style={{ paddingTop: 0 }}>
            {inc.timeline.map((t) => (
              <div key={t.id} className={`tl-item ${t.type === 'backup_request' ? 'alert' : ''}`}>
                <span className="t mono">{clock(t.at)}</span>
                <div>
                  <div className="l">{t.label}</div>
                  {t.sub && <div className="s">{t.sub}</div>}
                  {t.text && <div className="x">{t.text}</div>}
                </div>
              </div>
            ))}
          </div>
          {open && can('enter_call') && (
            <div className="panel-body" style={{ borderTop: '1px solid var(--border-soft)' }}>
              <label className="field">
                Add dispatcher note (timestamped automatically)
                <div className="row">
                  <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} placeholder="Note" />
                  <button
                    className="btn primary"
                    disabled={!note.trim()}
                    onClick={() =>
                      run(async () => {
                        await post(`/api/incidents/${inc.id}/notes`, { text: note.trim() });
                        setNote('');
                      })
                    }
                  >
                    Add
                  </button>
                </div>
              </label>
            </div>
          )}
        </div>

        {/* Middle column */}
        <div className="stack" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="panel">
            <div className="panel-head">
              <h2>Incident info</h2>
              {open && can('enter_call') && (
                <button className="btn sm ghost" onClick={() => nav('/console', { state: { select: inc.id } })}>
                  Edit in console
                </button>
              )}
            </div>
            <div className="panel-body">
              {inc.phiPurged && <div className="notice">Protected details were removed under the data retention policy.</div>}
              <dl className="kv">
                <div>
                  <dt>Address</dt>
                  <dd>
                    {inc.address}
                    {inc.addressDetail ? `, ${inc.addressDetail}` : ''}
                  </dd>
                </div>
                <div>
                  <dt>Caller</dt>
                  <dd>
                    {inc.caller?.name || 'Unknown'} · {inc.caller?.callback || 'no callback'}
                    {inc.caller?.relation ? ` (${inc.caller.relation})` : ''}
                  </dd>
                </div>
                <div>
                  <dt>Patient(s)</dt>
                  <dd>
                    {patients.length
                      ? patients.map((p, i) => (
                          <div key={i}>
                            {p.name || 'Unknown'}, {p.age || '?'}, {p.sex || '?'} · {p.complaint || 'no complaint recorded'}
                          </div>
                        ))
                      : 'None recorded'}
                  </dd>
                </div>
                <div>
                  <dt>Scene hazards</dt>
                  <dd>{[...inc.hazards, inc.accessNotes].filter(Boolean).join(' · ') || 'None flagged'}</dd>
                </div>
                <div>
                  <dt>Materials needed</dt>
                  <dd>{[...inc.resources.items, inc.resources.other].filter(Boolean).join(', ') || 'None'}</dd>
                </div>
                {inc.callType === 'FIRE' && (
                  <div>
                    <dt>Fire details</dt>
                    <dd>
                      {[fire.structureType, fire.floors, fire.hydrant && `hydrant: ${fire.hydrant}`, fire.personsTrapped && 'PERSONS TRAPPED', fire.flames && 'flames', fire.smoke && 'smoke', fire.gasElectric && 'gas/electric']
                        .filter(Boolean)
                        .join(', ') || 'None recorded'}
                    </dd>
                  </div>
                )}
              </dl>
            </div>
          </div>

          <div className="panel">
            <div className="panel-head">
              <h2>Assigned units</h2>
            </div>
            {inc.assignments.map((a) => (
              <div key={a.id} className="unit-row">
                <span className="name">{a.unitName}</span>
                <span className="small muted spacer">
                  {a.unitKind} · {STATUS_LABEL[a.unitStatus]}
                  {a.crew ? ` · ${a.crew}` : ''}
                  {a.etaSeconds !== null && !a.onSceneAt ? ` · ETA ${mmss(a.etaSeconds)}` : ''}
                </span>
                <StatusTag s={a.unitStatus} />
                {!a.clearedAt && can('view_personal_phones') && (
                  <button className="btn sm" onClick={() => setContactUnit(a.unitId)}>
                    Call crew
                  </button>
                )}
                {!a.clearedAt && can('assign_units') && (
                  <button className="btn sm" onClick={() => setReassignFrom(a.unitId)}>
                    Reassign
                  </button>
                )}
                {!a.clearedAt && can('assign_units') && (
                  <button
                    className="btn sm ghost"
                    onClick={() => confirm(`Release ${a.unitName} from this incident?`) && run(() => post(`/api/incidents/${inc.id}/release`, { unitId: a.unitId }), 'Unit released')}
                  >
                    Release
                  </button>
                )}
              </div>
            ))}
            {open && can('assign_units') && inc.status !== 'draft' && (
              <div className="panel-body">
                <button className="btn" onClick={() => setAddUnit(true)}>
                  + Add another unit
                </button>
              </div>
            )}
          </div>

          {contactUnit && (
            <div>
              <ContactPanel unitId={contactUnit} run={run} canChangeStatus={can('assign_units')} />
            </div>
          )}

          <div className="panel">
            <div className="panel-head">
              <h2>Premise and address history</h2>
              {can('enter_call') && premiseEdit === null && (
                <button className="btn sm ghost" onClick={() => setPremiseEdit(inc.premise?.notes?.trim() ?? '')}>
                  Edit hazards
                </button>
              )}
            </div>
            <div className="panel-body">
              {premiseEdit !== null ? (
                <div className="row">
                  <input value={premiseEdit} onChange={(e) => setPremiseEdit(e.target.value)} maxLength={1000} placeholder="Gate code, dangerous dog, prior hazmat, locked entry" />
                  <button
                    className="btn primary"
                    onClick={() =>
                      run(async () => {
                        await put(`/api/incidents/${inc.id}/premise`, { notes: premiseEdit });
                        setPremiseEdit(null);
                      }, 'Premise notes saved')
                    }
                  >
                    Save
                  </button>
                </div>
              ) : (
                <p style={{ marginTop: 0 }}>
                  <b>Known hazards / access:</b> {inc.premise?.notes?.trim() || 'None on file'}
                </p>
              )}
              <p>
                <b>Prior calls at this address:</b> {inc.premise?.priorCalls.length ?? 0}
              </p>
              {inc.premise?.priorCalls.map((p) => (
                <div key={p.id} className="row small" style={{ borderTop: '1px solid var(--border-soft)', padding: '6px 0' }}>
                  <span className="muted">
                    {dateShort(p.call_received_at)} · {p.nature}
                  </span>
                  <span className="spacer" />
                  <Link to={`/incidents/${p.id}`}>Inc #{p.number}</Link>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Right column */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="panel">
            <div className="panel-head" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
              <h2>Hospital destination</h2>
              <span className="small muted">Nearest first, with ER status and capability</span>
            </div>
            {hospitals.map((h) => (
              <label key={h.id} className="rec" style={{ cursor: 'pointer' }}>
                <input type="radio" name="hospital" checked={hospitalChoice === h.id} onChange={() => setHospitalChoice(h.id)} disabled={!can('assign_units')} />
                <div className="info">
                  <b>{h.name}</b>
                  <span className="small muted">
                    {h.distanceMiles ?? '?'} mi · {h.capabilities}
                  </span>
                </div>
                <button
                  className={`status ${h.status === 'OPEN' ? '' : 'DISP'}`}
                  style={{ cursor: can('assign_units') ? 'pointer' : 'default' }}
                  title={can('assign_units') ? 'Toggle diversion status' : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    if (can('assign_units'))
                      run(() => post(`/api/hospitals/${h.id}/status`, { status: h.status === 'OPEN' ? 'DIVERSION' : 'OPEN' }), 'Hospital status updated');
                  }}
                >
                  {h.status}
                </button>
              </label>
            ))}
            {can('assign_units') && open && (
              <div className="panel-body">
                {inc.hospital && <p className="small muted" style={{ marginTop: 0 }}>Current destination: {inc.hospital.name}</p>}
                <button
                  className="btn primary block"
                  disabled={!hospitalChoice}
                  onClick={() => run(() => post(`/api/incidents/${inc.id}/hospital`, { hospitalId: hospitalChoice }), 'Destination sent to unit')}
                >
                  Send destination to unit
                </button>
              </div>
            )}
          </div>

          {can('assign_units') && reference && (
            <div className="panel">
              <div className="panel-head">
                <h2>Mutual aid request</h2>
              </div>
              <div className="panel-body stack">
                {open && (
                  <>
                    <label className="field">
                      Neighboring agency
                      <select value={aid.agency} onChange={(e) => setAid({ ...aid, agency: e.target.value })}>
                        {reference.mutualAidAgencies.map((a) => (
                          <option key={a}>{a}</option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      What you need
                      <input value={aid.need} onChange={(e) => setAid({ ...aid, need: e.target.value })} placeholder="e.g. 1 engine, 1 ladder, 1 medic" maxLength={300} />
                    </label>
                    <button
                      className="btn block"
                      disabled={!aid.need.trim()}
                      onClick={() =>
                        run(async () => {
                          await post(`/api/incidents/${inc.id}/mutual-aid`, aid);
                          setAid({ ...aid, need: '' });
                        }, 'Mutual aid request sent')
                      }
                    >
                      Send mutual aid request
                    </button>
                  </>
                )}
                {inc.mutualAid?.map((m) => (
                  <div key={m.id} className="small" style={{ borderTop: '1px solid var(--border-soft)', paddingTop: 6 }}>
                    <b>{m.agency}</b>: {m.need}
                    <div className="row" style={{ marginTop: 4 }}>
                      <span className="muted">
                        {m.status}
                        {m.eta_minutes !== null ? ` · ETA ${m.eta_minutes} min` : ''}
                      </span>
                      <span className="spacer" />
                      {m.status === 'SENT' && open && (
                        <>
                          <button
                            className="btn sm"
                            onClick={() => {
                              const eta = prompt('ETA in minutes?');
                              if (eta !== null) run(() => patch(`/api/incidents/${inc.id}/mutual-aid/${m.id}`, { status: 'ACCEPTED', etaMinutes: Number(eta) || null }));
                            }}
                          >
                            Accepted
                          </button>
                          <button className="btn sm ghost" onClick={() => run(() => patch(`/api/incidents/${inc.id}/mutual-aid/${m.id}`, { status: 'DECLINED' }))}>
                            Declined
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Audit log */}
        <div className="panel full">
          <div className="panel-head">
            <h2>Audit log</h2>
            <span className="small muted">Every view and change to this incident is recorded. Entries can't be edited or deleted.</span>
          </div>
          {can('view_reports') ? (
            <div style={{ overflowX: 'auto' }}>
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>User</th>
                    <th>Action</th>
                    <th>Role</th>
                  </tr>
                </thead>
                <tbody>
                  {auditRows.map((r) => (
                    <tr key={r.id}>
                      <td className="mono">{clock(r.ts)}</td>
                      <td>{r.username}</td>
                      <td>{r.action}</td>
                      <td>{r.role}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="panel-body small muted">Only supervisors can read the audit log.</div>
          )}
        </div>
      </div>

      {(reassignFrom !== null || addUnit) && (
        <Modal
          title={reassignFrom !== null ? `Reassign ${units.find((u) => u.id === reassignFrom)?.name} to…` : 'Add a unit'}
          onClose={() => {
            setReassignFrom(null);
            setAddUnit(false);
          }}
        >
          {available.length === 0 && <p>No units available.</p>}
          {available.map((u) => (
            <div className="rec" key={u.id}>
              <div className="info">
                <b>
                  {u.name} · {u.kind}
                </b>
                <span className="small muted">
                  {u.distanceMiles ?? '?'} mi · ETA {mmss(u.etaSeconds)}
                </span>
              </div>
              <button
                className="btn"
                onClick={async () => {
                  if (reassignFrom !== null) await run(() => post(`/api/incidents/${inc.id}/reassign`, { fromUnitId: reassignFrom, toUnitId: u.id }), 'Unit reassigned');
                  else await run(() => post(`/api/incidents/${inc.id}/assign`, { unitId: u.id }), `${u.name} assigned`);
                  setReassignFrom(null);
                  setAddUnit(false);
                }}
              >
                {reassignFrom !== null ? 'Reassign' : 'Assign'}
              </button>
            </div>
          ))}
        </Modal>
      )}
      {toast}
    </div>
  );
}
