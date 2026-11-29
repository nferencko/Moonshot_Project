import type { Ctx } from './context.ts';
import type { Role } from './rbac.ts';
import {
  allUnits,
  distanceTo,
  type AssignmentRow,
  type IncidentRow,
  type Patient,
  type UnitRow,
} from './services.ts';

export interface Caller {
  name?: string;
  callback?: string;
  relation?: string;
}

function json<T>(s: string | null, fallback: T): T {
  return s ? (JSON.parse(s) as T) : fallback;
}

export function decryptAddress(ctx: Ctx, inc: Pick<IncidentRow, 'address_enc' | 'address_detail_enc'>) {
  return {
    address: ctx.cipher.decrypt(inc.address_enc, 'incidents.address'),
    addressDetail: ctx.cipher.decrypt(inc.address_detail_enc, 'incidents.address_detail'),
  };
}

const fmtSecs = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

function timelineLabel(type: string, unitName: string | null, meta: Record<string, unknown>, userName: string | null) {
  const u = unitName ?? 'Unit';
  const by = userName ?? (meta.by as string | undefined) ?? '';
  switch (type) {
    case 'call_received':
      return { label: 'Call received', sub: by };
    case 'created':
      return { label: `Incident created, priority set to P${meta.priority ?? '?'}`, sub: `${by} · call-to-create ${fmtSecs(Number(meta.callToCreate ?? 0))}` };
    case 'priority_changed':
      return { label: `Priority changed from P${meta.from} to P${meta.to}`, sub: by };
    case 'dispatched':
      return { label: `${u} dispatched`, sub: meta.callToDispatch !== undefined ? `${by} · call-to-dispatch ${fmtSecs(Number(meta.callToDispatch))}` : by };
    case 'acknowledged':
      return { label: `${u} acknowledged`, sub: by };
    case 'enroute':
      return { label: `${u} en route`, sub: by };
    case 'on_scene':
      return { label: `${u} on scene`, sub: meta.responseTime !== undefined ? `Response time ${fmtSecs(Number(meta.responseTime))}` : by };
    case 'transporting':
      return { label: `Transporting to ${meta.hospital ?? 'hospital'}`, sub: u };
    case 'at_hospital':
      return { label: `${u} at hospital`, sub: by };
    case 'cleared':
      return { label: `${u} cleared and available`, sub: meta.totalSeconds !== undefined ? `total time on incident ${fmtSecs(Number(meta.totalSeconds))}` : by };
    case 'out_of_service':
      return { label: `${u} out of service`, sub: by };
    case 'released':
      return { label: `${u} released from incident`, sub: String(meta.reason ?? '') };
    case 'note':
      return { label: 'Dispatcher note', sub: by };
    case 'field_note':
      return { label: 'Field note', sub: `From ${u}` };
    case 'backup_request':
      return { label: 'BACKUP REQUESTED', sub: `From ${u}` };
    case 'contact_attempt':
      return { label: `Contact attempt: ${meta.method}`, sub: `${u} · ${by}` };
    case 'dispatch_contact':
      return { label: `${u} ${meta.method}`, sub: by };
    case 'voice_call': {
      const dir = meta.direction === 'dispatch' ? `${u} → dispatch` : `Dispatch → ${u}`;
      if (meta.outcome === 'completed') return { label: `In-app call: ${dir} (${meta.duration})`, sub: String(meta.by ?? '') };
      return { label: `${meta.outcome === 'declined' ? 'Declined' : 'Missed'} in-app call: ${dir}`, sub: '' };
    }
    case 'hospital_destination':
      return { label: `Destination sent: ${meta.hospital}`, sub: by };
    case 'mutual_aid':
      return { label: `Mutual aid ${String(meta.status ?? 'requested').toLowerCase()}: ${meta.agency}`, sub: by };
    case 'caller_added':
      return { label: 'Additional caller added', sub: by };
    case 'duplicate_override':
      return { label: 'Marked as a different incident (not a duplicate)', sub: by };
    case 'closed':
      return { label: 'Incident closed', sub: by };
    default:
      return { label: type, sub: by };
  }
}

export function timeline(ctx: Ctx, incidentId: number) {
  const rows = ctx.db
    .prepare(
      `SELECT e.*, u.name AS unit_name, us.display_name AS user_name
       FROM incident_events e LEFT JOIN units u ON u.id = e.unit_id LEFT JOIN users us ON us.id = e.user_id
       WHERE e.incident_id = ? ORDER BY e.created_at, e.id`,
    )
    .all(incidentId) as {
    id: number;
    type: string;
    unit_name: string | null;
    user_name: string | null;
    text_enc: string | null;
    meta: string | null;
    created_at: number;
  }[];
  return rows.map((r) => {
    const meta = json<Record<string, unknown>>(r.meta, {});
    const { label, sub } = timelineLabel(r.type, r.unit_name, meta, r.user_name);
    return {
      id: r.id,
      type: r.type,
      at: r.created_at,
      label,
      sub,
      text: ctx.cipher.decrypt(r.text_enc, 'incident_events.text'),
    };
  });
}

function crewNames(ctx: Ctx, unitId: number): string | null {
  const rows = ctx.db
    .prepare('SELECT crew_names FROM crew_shifts WHERE unit_id = ? AND ended_at IS NULL ORDER BY started_at')
    .all(unitId) as { crew_names: string }[];
  return rows.length ? rows.map((r) => r.crew_names).join('; ') : null;
}

export function assignmentsView(ctx: Ctx, inc: IncidentRow) {
  const units = new Map<number, UnitRow>(allUnits(ctx).map((u) => [u.id, u]));
  const rows = ctx.db
    .prepare('SELECT * FROM assignments WHERE incident_id = ? ORDER BY assigned_at')
    .all(inc.id) as unknown as AssignmentRow[];
  const target = inc.lat !== null && inc.lng !== null ? { lat: inc.lat, lng: inc.lng } : null;
  return rows.map((a) => {
    const u = units.get(a.unit_id)!;
    const d = a.cleared_at === null ? distanceTo(u, target) : null;
    return {
      id: a.id,
      unitId: u.id,
      unitName: u.name,
      unitKind: u.kind,
      unitStatus: a.cleared_at === null ? u.status : 'CLEARED',
      crew: crewNames(ctx, u.id),
      assignedAt: a.assigned_at,
      acknowledgedAt: a.acknowledged_at,
      enrouteAt: a.enroute_at,
      onSceneAt: a.on_scene_at,
      transportingAt: a.transporting_at,
      atHospitalAt: a.at_hospital_at,
      clearedAt: a.cleared_at,
      distanceMiles: d?.distanceMiles ?? null,
      etaSeconds: d?.etaSeconds ?? null,
    };
  });
}

export function patientsView(ctx: Ctx, incidentId: number): Patient[] {
  const rows = ctx.db.prepare('SELECT id, data_enc FROM patients WHERE incident_id = ? ORDER BY id').all(incidentId) as {
    id: number;
    data_enc: string | null;
  }[];
  return rows.map((r) => ({ ...(ctx.cipher.decryptJson<Patient>(r.data_enc, 'patients.data') ?? {}), id: r.id }));
}

/**
 * Full incident view. `role` controls minimum-necessary filtering: responders
 * get the caller's callback number but not the caller's name, and no premise
 * notes about other incidents.
 */
export function incidentView(ctx: Ctx, inc: IncidentRow, role: Role) {
  const { db, cipher } = ctx;
  const { address, addressDetail } = decryptAddress(ctx, inc);
  const caller = cipher.decryptJson<Caller>(inc.caller_enc, 'incidents.caller');
  const hospital = inc.hospital_id
    ? (db.prepare('SELECT id, name FROM hospitals WHERE id = ?').get(inc.hospital_id) as { id: number; name: string })
    : null;
  const base = {
    id: inc.id,
    number: inc.number,
    status: inc.status,
    priority: inc.priority,
    callType: inc.call_type,
    nature: inc.nature,
    address,
    addressDetail,
    lat: inc.lat,
    lng: inc.lng,
    fireDetails: json<Record<string, unknown>>(inc.fire_details, {}),
    resources: json<{ items: string[]; other?: string }>(inc.resources, { items: [] }),
    hazards: json<string[]>(inc.hazards, []),
    accessNotes: cipher.decrypt(inc.access_notes_enc, 'incidents.access_notes'),
    patients: patientsView(ctx, inc.id),
    hospital,
    callReceivedAt: inc.call_received_at,
    createdAt: inc.created_at,
    firstDispatchAt: inc.first_dispatch_at,
    firstOnSceneAt: inc.first_on_scene_at,
    closedAt: inc.closed_at,
    phiPurged: inc.phi_purged_at !== null,
    assignments: assignmentsView(ctx, inc),
    timeline: timeline(ctx, inc.id),
  };
  if (role === 'responder') {
    return { ...base, caller: caller ? { callback: caller.callback ?? null } : null };
  }

  const mutualAid = db
    .prepare('SELECT id, agency, need, status, eta_minutes, created_at, updated_at FROM mutual_aid_requests WHERE incident_id = ? ORDER BY id')
    .all(inc.id);
  let premise: { notes: string | null; priorCalls: unknown[] } = { notes: null, priorCalls: [] };
  if (inc.address_idx) {
    const p = db.prepare('SELECT notes_enc FROM premise_notes WHERE address_idx = ?').get(inc.address_idx) as
      | { notes_enc: string }
      | undefined;
    const prior = db
      .prepare(
        "SELECT id, number, nature, call_received_at FROM incidents WHERE address_idx = ? AND id != ? AND status != 'draft' ORDER BY call_received_at DESC LIMIT 10",
      )
      .all(inc.address_idx, inc.id);
    premise = { notes: p ? cipher.decrypt(p.notes_enc, 'premise_notes.notes') : null, priorCalls: prior };
  }
  return {
    ...base,
    caller,
    duplicateOverride: !!inc.duplicate_override,
    mutualAid,
    premise,
  };
}
