import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { del, post, put } from '../api';
import { clock } from '../format';
import type { DuplicateMatch, FireDetails, Incident, Patient, Recommendation, Reference } from '../types';

interface Form {
  caller: { name: string; callback: string; relation: string };
  address: string;
  addressDetail: string;
  nature: string;
  priority: number | null;
  fireDetails: FireDetails;
  resources: { items: string[]; other: string };
  hazards: string[];
  accessNotes: string;
  patients: Patient[];
}

function fromIncident(i: Incident): Form {
  return {
    caller: { name: i.caller?.name ?? '', callback: i.caller?.callback ?? '', relation: i.caller?.relation ?? 'Unknown' },
    address: i.address ?? '',
    addressDetail: i.addressDetail ?? '',
    nature: i.nature ?? '',
    priority: i.priority,
    fireDetails: i.fireDetails ?? {},
    resources: { items: i.resources?.items ?? [], other: i.resources?.other ?? '' },
    hazards: i.hazards ?? [],
    accessNotes: i.accessNotes ?? '',
    patients: i.patients.length ? i.patients : [{ sex: 'Unknown' }],
  };
}

function toPayload(f: Form) {
  return {
    caller: { name: f.caller.name, callback: f.caller.callback, relation: f.caller.relation },
    address: f.address,
    addressDetail: f.addressDetail,
    nature: f.nature || null,
    priority: f.priority,
    fireDetails: f.fireDetails,
    resources: f.resources,
    hazards: f.hazards,
    accessNotes: f.accessNotes,
    patients: f.patients.filter((p) => Object.entries(p).some(([k, v]) => k !== 'sex' && k !== 'id' && v !== undefined && v !== '' && v !== null) || p.id),
  };
}

interface Props {
  incident: Incident;
  reference: Reference;
  canEdit: boolean;
  onChanged: (i: Incident) => void;
  onSubmitted: (recommended: Recommendation[]) => void;
  onClosed: () => void;
  run: <T>(fn: () => Promise<T>, ok?: string) => Promise<T | undefined>;
}

export default function IntakeForm({ incident, reference, canEdit, onChanged, onSubmitted, onClosed, run }: Props) {
  const [form, setForm] = useState<Form>(() => fromIncident(incident));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [priorityTouched, setPriorityTouched] = useState(incident.priority !== null);
  const [dupes, setDupes] = useState<DuplicateMatch[]>([]);
  const [dupDismissed, setDupDismissed] = useState(!!incident.duplicateOverride);
  const [note, setNote] = useState('');
  const loadedId = useRef(incident.id);
  const editVersion = useRef(0); // bumps on every keystroke so a save never clears newer edits

  // Load a different incident into the form, or pick up remote changes when
  // this user has no unsaved edits.
  useEffect(() => {
    if (incident.id !== loadedId.current) {
      loadedId.current = incident.id;
      setForm(fromIncident(incident));
      setDirty(false);
      setDupes([]);
      setDupDismissed(!!incident.duplicateOverride);
      setPriorityTouched(incident.priority !== null);
    } else if (!dirty && !saving) {
      setForm(fromIncident(incident));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incident]);

  const nature = reference.natures.find((n) => n.label === form.nature);
  const isFire = nature?.callType === 'FIRE';
  const readOnly = !canEdit || incident.status === 'closed';

  const suggested = useMemo(() => {
    if (!nature) return null;
    let p: number = nature.defaultPriority;
    if (form.patients.some((x) => x.breathing === false || x.conscious === false)) p = 1;
    if (form.fireDetails.personsTrapped) p = 1;
    if (form.patients.some((x) => x.bleeding === true)) p = Math.min(p, 2);
    return p;
  }, [nature, form.patients, form.fireDetails.personsTrapped]);

  useEffect(() => {
    if (!priorityTouched && suggested && form.priority !== suggested) {
      editVersion.current++;
      setForm((f) => ({ ...f, priority: suggested }));
      setDirty(true);
    }
  }, [suggested, priorityTouched, form.priority]);

  function update(patch: Partial<Form>) {
    editVersion.current++;
    setForm((f) => ({ ...f, ...patch }));
    setDirty(true);
  }

  const save = useCallback(async () => {
    setSaving(true);
    const version = editVersion.current;
    try {
      const inc = await put<Incident>(`/api/incidents/${incident.id}`, toPayload(form));
      setSavedAt(Date.now());
      if (version === editVersion.current) {
        setDirty(false);
        onChanged(inc);
      }
      return inc;
    } finally {
      setSaving(false);
    }
  }, [form, incident.id, onChanged]);

  // Auto-save a few seconds after the last edit.
  useEffect(() => {
    if (!dirty || readOnly) return;
    const t = setTimeout(() => {
      save().catch(() => {});
    }, 4000);
    return () => clearTimeout(t);
  }, [dirty, form, readOnly, save]);

  const checkDuplicates = useCallback(async () => {
    if (incident.status !== 'draft' || dupDismissed || form.address.trim().length < 3) return;
    const r = await post<{ matches: DuplicateMatch[] }>('/api/incidents/check-duplicate', {
      address: form.address,
      nature: form.nature || null,
      excludeId: incident.id,
    }).catch(() => ({ matches: [] }));
    setDupes(r.matches);
  }, [incident.status, incident.id, dupDismissed, form.address, form.nature]);

  useEffect(() => {
    checkDuplicates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.nature]);

  async function create() {
    await run(async () => {
      await save();
      const r = await post<{ incident: Incident; recommended: Recommendation[] }>(`/api/incidents/${incident.id}/submit`);
      onChanged(r.incident);
      onSubmitted(r.recommended);
    }, 'Incident created');
  }

  async function addNote() {
    if (!note.trim()) return;
    await run(async () => {
      await post(`/api/incidents/${incident.id}/notes`, { text: note.trim() });
      setNote('');
    });
  }

  const notes = incident.timeline.filter((t) => t.type === 'note' || t.type === 'caller_added' || t.type === 'field_note' || t.type === 'backup_request');

  const setPatient = (i: number, p: Partial<Patient>) =>
    update({ patients: form.patients.map((x, j) => (j === i ? { ...x, ...p } : x)) });

  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Call intake · Incident #{incident.number}</h2>
        <div className="row small muted">
          Call received {clock(incident.callReceivedAt)} · {saving ? 'saving…' : dirty ? 'unsaved' : savedAt ? `auto-saved ${clock(savedAt)}` : 'saved'}
          {incident.status !== 'draft' && <Link to={`/incidents/${incident.id}`}>Open incident detail</Link>}
        </div>
      </div>
      <div className="panel-body">
        {incident.phiPurged && <div className="notice">Protected details for this incident were removed under the data retention policy.</div>}

        {dupes.length > 0 && !dupDismissed && (
          <div className="dup-banner" role="alert">
            <h3>⚠ Incident already reported</h3>
            {dupes.map((d) => (
              <p key={d.id} style={{ margin: '4px 0 8px', fontSize: 13 }}>
                Matches Incident #{d.number} ({d.nature}) at {d.address}, opened {clock(d.openedAt)}
                {d.units.length ? `, ${d.units.join(', ')} assigned` : ', no units assigned yet'}. No new incident is created.
              </p>
            ))}
            <div className="row wrap">
              <Link className="btn" to={`/incidents/${dupes[0].id}`}>
                View existing incident
              </Link>
              <button
                className="btn"
                onClick={() =>
                  run(async () => {
                    await save();
                    await post(`/api/incidents/${incident.id}/merge-into/${dupes[0].id}`);
                    onClosed();
                  }, `Caller info added to #${dupes[0].number}`)
                }
              >
                Add caller info to it
              </button>
              <button
                className="btn"
                onClick={() =>
                  run(async () => {
                    await post(`/api/incidents/${incident.id}/not-duplicate`);
                    setDupDismissed(true);
                  })
                }
              >
                This is a different incident
              </button>
            </div>
          </div>
        )}

        <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="section-title">Caller and location</div>
          <div className="grid3">
            <label className="field">
              Caller name
              <input value={form.caller.name} onChange={(e) => update({ caller: { ...form.caller, name: e.target.value } })} placeholder="Name" maxLength={120} autoComplete="off" />
            </label>
            <label className="field">
              Callback number
              <input type="tel" value={form.caller.callback} onChange={(e) => update({ caller: { ...form.caller, callback: e.target.value } })} placeholder="Phone" maxLength={32} autoComplete="off" />
            </label>
            <label className="field">
              Caller is
              <select value={form.caller.relation} onChange={(e) => update({ caller: { ...form.caller, relation: e.target.value } })}>
                {reference.callerRelations.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
          </div>
          <div className="row" style={{ marginTop: 10, alignItems: 'flex-end' }}>
            <label className="field" style={{ flex: 2 }}>
              Incident address
              <input value={form.address} onChange={(e) => update({ address: e.target.value })} onBlur={checkDuplicates} placeholder="Street address, city" maxLength={200} autoComplete="off" />
            </label>
            <label className="field" style={{ flex: 1.4 }}>
              Apt / cross street / landmark
              <input value={form.addressDetail} onChange={(e) => update({ addressDetail: e.target.value })} placeholder="Optional" maxLength={200} autoComplete="off" />
            </label>
            <button type="button" className="btn" onClick={() => run(save, 'Address located on map')} disabled={!form.address}>
              Verify on map
            </button>
          </div>

          <div className="section-title">Nature and priority</div>
          <div className="grid2" style={{ alignItems: 'end' }}>
            <label className="field">
              Nature of call (type code)
              <select value={form.nature} onChange={(e) => update({ nature: e.target.value })}>
                <option value="">Choose…</option>
                {(['EMS', 'FIRE', 'OTHER'] as const).map((t) => (
                  <optgroup key={t} label={t === 'EMS' ? 'Medical' : t === 'FIRE' ? 'Fire / rescue' : 'Other'}>
                    {reference.natures
                      .filter((n) => n.callType === t)
                      .map((n) => (
                        <option key={n.code} value={n.label}>
                          {n.label}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <div className="field" role="radiogroup" aria-label="Priority">
              <span className="small muted">Priority (suggested from answers{suggested ? `: P${suggested}` : ''}, dispatcher can override)</span>
              <div className="prio-group">
                {[1, 2, 3, 4].map((p) => (
                  <label key={p} className={`prio-option ${form.priority === p ? 'selected' : ''} ${suggested === p ? 'suggested' : ''}`}>
                    <input
                      type="radio"
                      name="priority"
                      checked={form.priority === p}
                      onChange={() => {
                        setPriorityTouched(true);
                        update({ priority: p });
                      }}
                    />
                    P{p}
                  </label>
                ))}
              </div>
            </div>
          </div>

          {isFire && (
            <>
              <div className="section-title">Fire details</div>
              <div className="grid3">
                <label className="field">
                  Structure type
                  <select
                    value={form.fireDetails.structureType ?? ''}
                    onChange={(e) => update({ fireDetails: { ...form.fireDetails, structureType: e.target.value || undefined } })}
                  >
                    <option value="">Choose…</option>
                    {reference.structureTypes.map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  Floors / occupancy
                  <input value={form.fireDetails.floors ?? ''} onChange={(e) => update({ fireDetails: { ...form.fireDetails, floors: e.target.value } })} placeholder="e.g. 2 floors, occupied" maxLength={100} />
                </label>
                <label className="field">
                  Water source / hydrant
                  <input value={form.fireDetails.hydrant ?? ''} onChange={(e) => update({ fireDetails: { ...form.fireDetails, hydrant: e.target.value } })} placeholder="Nearest hydrant" maxLength={100} />
                </label>
              </div>
              <div style={{ marginTop: 10 }}>
                {(
                  [
                    ['personsTrapped', 'Persons trapped'],
                    ['smoke', 'Smoke visible'],
                    ['flames', 'Flames visible'],
                    ['gasElectric', 'Gas / electric hazard'],
                  ] as const
                ).map(([k, label]) => (
                  <label key={k} className="check">
                    <input type="checkbox" checked={!!form.fireDetails[k]} onChange={(e) => update({ fireDetails: { ...form.fireDetails, [k]: e.target.checked } })} />
                    {label}
                  </label>
                ))}
              </div>
            </>
          )}

          <div className="section-title">Resources and materials needed</div>
          <div>
            {reference.resources.map((r) => (
              <label key={r} className="check">
                <input type="checkbox" checked={form.resources.items.includes(r)} onChange={() => update({ resources: { ...form.resources, items: toggle(form.resources.items, r) } })} />
                {r}
              </label>
            ))}
          </div>
          <label className="field" style={{ marginTop: 6 }}>
            Other materials needed
            <input value={form.resources.other} onChange={(e) => update({ resources: { ...form.resources, other: e.target.value } })} placeholder="Anything not listed above" maxLength={500} />
          </label>

          {form.patients.map((p, i) => (
            <div key={p.id ?? `new-${i}`}>
              <div className="section-title row">
                Patient {form.patients.length > 1 ? i + 1 : ''}
                {form.patients.length > 1 && (
                  <button type="button" className="link-btn small" onClick={() => update({ patients: form.patients.filter((_, j) => j !== i) })}>
                    remove
                  </button>
                )}
              </div>
              <div className="grid3">
                <label className="field">
                  Patient name
                  <input value={p.name ?? ''} onChange={(e) => setPatient(i, { name: e.target.value })} placeholder="Name or Unknown" maxLength={120} autoComplete="off" />
                </label>
                <label className="field">
                  Age
                  <input value={p.age ?? ''} onChange={(e) => setPatient(i, { age: e.target.value })} placeholder="Age" maxLength={10} autoComplete="off" />
                </label>
                <label className="field">
                  Sex
                  <select value={p.sex ?? 'Unknown'} onChange={(e) => setPatient(i, { sex: e.target.value })}>
                    {reference.sexes.map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="row wrap" style={{ marginTop: 10 }}>
                {(['conscious', 'breathing', 'bleeding'] as const).map((k) => (
                  <label key={k} className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <span style={{ textTransform: 'capitalize' }}>{k}</span>
                    <select
                      value={p[k] === true ? 'Y' : p[k] === false ? 'N' : ''}
                      onChange={(e) => setPatient(i, { [k]: e.target.value === '' ? null : e.target.value === 'Y' })}
                      style={{ width: 70 }}
                    >
                      <option value="">?</option>
                      <option value="Y">Yes</option>
                      <option value="N">No</option>
                    </select>
                  </label>
                ))}
              </div>
              <div className="grid2" style={{ marginTop: 10 }}>
                <label className="field">
                  Chief complaint
                  <input value={p.complaint ?? ''} onChange={(e) => setPatient(i, { complaint: e.target.value })} maxLength={500} autoComplete="off" />
                </label>
                <label className="field">
                  Allergies / meds / history
                  <input value={p.history ?? ''} onChange={(e) => setPatient(i, { history: e.target.value })} placeholder="If provided by caller" maxLength={1000} autoComplete="off" />
                </label>
              </div>
            </div>
          ))}
          <button type="button" className="link-btn small" style={{ marginTop: 8 }} onClick={() => update({ patients: [...form.patients, { sex: 'Unknown' }] })}>
            + Add another patient
          </button>

          <div className="section-title">Scene hazards and access</div>
          <div>
            {reference.hazards.map((h) => (
              <label key={h} className="check">
                <input type="checkbox" checked={form.hazards.includes(h)} onChange={() => update({ hazards: toggle(form.hazards, h) })} />
                {h}
              </label>
            ))}
          </div>
          <label className="field">
            Gate code / access / other hazards
            <input value={form.accessNotes} onChange={(e) => update({ accessNotes: e.target.value })} maxLength={500} autoComplete="off" />
          </label>
        </fieldset>

        <div className="section-title">Narrative (timestamped notes)</div>
        <div className="stack">
          {notes.map((n) => (
            <div key={n.id} className="small">
              <span className="muted mono">{clock(n.at)}</span> <b>{n.label}</b> {n.text && <span style={{ whiteSpace: 'pre-wrap' }}>· {n.text}</span>}
            </div>
          ))}
          {!readOnly && (
            <div className="row">
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="What happened, medical history, pre-arrival instructions given…"
                maxLength={2000}
                rows={2}
              />
              <button type="button" className="btn" onClick={addNote} disabled={!note.trim()}>
                Add note
              </button>
            </div>
          )}
        </div>
      </div>
      {!readOnly && (
        <div className="panel-head" style={{ borderTop: '1px solid var(--border-soft)', borderBottom: 0, justifyContent: 'flex-end' }}>
          {incident.status === 'draft' ? (
            <>
              <button
                className="btn ghost"
                onClick={() => {
                  if (confirm('Discard this call? It will be deleted.')) run(() => del(`/api/incidents/${incident.id}`).then(onClosed), 'Draft discarded');
                }}
              >
                Discard
              </button>
              <span className="spacer" />
              <button className="btn" onClick={() => run(save, 'Draft saved')} disabled={saving}>
                Save draft
              </button>
              <button className="btn primary" onClick={create} disabled={saving || (dupes.length > 0 && !dupDismissed)}>
                Create incident &amp; recommend units
              </button>
            </>
          ) : (
            <button className="btn primary" onClick={() => run(save, 'Saved')} disabled={saving || !dirty}>
              Save changes
            </button>
          )}
        </div>
      )}
    </div>
  );
}
