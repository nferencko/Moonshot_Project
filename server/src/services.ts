import { audit, type Actor } from './audit.ts';
import type { Ctx } from './context.ts';
import { getSettingNum, tx } from './db.ts';
import { etaSeconds, haversineMiles, type LatLng } from './geo.ts';
import { HttpError, notFound } from './http.ts';
import { BUSY_STATUSES, type UnitStatus } from './reference.ts';

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface IncidentRow {
  id: number;
  number: string;
  status: 'draft' | 'pending' | 'active' | 'closed';
  priority: number | null;
  call_type: string | null;
  nature: string | null;
  address_enc: string | null;
  address_detail_enc: string | null;
  address_idx: string | null;
  lat: number | null;
  lng: number | null;
  caller_enc: string | null;
  fire_details: string | null;
  resources: string | null;
  hazards: string | null;
  access_notes_enc: string | null;
  hospital_id: number | null;
  duplicate_override: number;
  created_by: number;
  call_received_at: number;
  created_at: number | null;
  first_dispatch_at: number | null;
  first_on_scene_at: number | null;
  closed_at: number | null;
  updated_at: number;
  phi_purged_at: number | null;
}

export interface UnitRow {
  id: number;
  name: string;
  kind: string;
  station_id: number;
  radio_channel: string;
  status: UnitStatus;
  status_reason: string | null;
  incident_id: number | null;
  lat: number | null;
  lng: number | null;
  position_at: number | null;
  status_at: number;
  mdt_last_seen_at: number | null;
  station_number: number;
  station_phone: string;
  station_lat: number;
  station_lng: number;
}

export interface AssignmentRow {
  id: number;
  incident_id: number;
  unit_id: number;
  assigned_by: number;
  assigned_at: number;
  acknowledged_at: number | null;
  enroute_at: number | null;
  on_scene_at: number | null;
  transporting_at: number | null;
  at_hospital_at: number | null;
  cleared_at: number | null;
}

export interface Patient {
  id?: number;
  name?: string;
  age?: string;
  sex?: string;
  conscious?: boolean | null;
  breathing?: boolean | null;
  bleeding?: boolean | null;
  complaint?: string;
  history?: string;
}

const UNIT_SELECT = `SELECT u.*, s.number AS station_number, s.phone AS station_phone, s.lat AS station_lat, s.lng AS station_lng
  FROM units u JOIN stations s ON s.id = u.station_id`;

export function getIncident(ctx: Ctx, id: number): IncidentRow {
  const row = ctx.db.prepare('SELECT * FROM incidents WHERE id = ?').get(id) as IncidentRow | undefined;
  if (!row) throw notFound();
  return row;
}

export function getUnit(ctx: Ctx, id: number): UnitRow {
  const row = ctx.db.prepare(`${UNIT_SELECT} WHERE u.id = ?`).get(id) as UnitRow | undefined;
  if (!row) throw notFound();
  return row;
}

export function allUnits(ctx: Ctx): UnitRow[] {
  return ctx.db.prepare(`${UNIT_SELECT} ORDER BY u.name`).all() as unknown as UnitRow[];
}

/** Last known position: live GPS if it is recent, otherwise the home station. */
export function unitPosition(u: UnitRow): LatLng & { live: boolean } {
  const fresh = u.position_at && Date.now() - u.position_at < 10 * 60_000;
  if (fresh && u.lat !== null && u.lng !== null) return { lat: u.lat, lng: u.lng, live: true };
  return { lat: u.station_lat, lng: u.station_lng, live: false };
}

export function activeAssignments(ctx: Ctx, incidentId: number): AssignmentRow[] {
  return ctx.db
    .prepare('SELECT * FROM assignments WHERE incident_id = ? AND cleared_at IS NULL ORDER BY assigned_at')
    .all(incidentId) as unknown as AssignmentRow[];
}

export function unitIdsOnIncident(ctx: Ctx, incidentId: number): number[] {
  return (
    ctx.db.prepare('SELECT DISTINCT unit_id FROM assignments WHERE incident_id = ?').all(incidentId) as { unit_id: number }[]
  ).map((r) => r.unit_id);
}

export function publishIncident(ctx: Ctx, incidentId: number) {
  ctx.bus.publish({ type: 'incident', id: incidentId, unitIds: unitIdsOnIncident(ctx, incidentId) });
}

export function addEvent(
  ctx: Ctx,
  incidentId: number,
  type: string,
  opts: { unitId?: number | null; userId?: number | null; text?: string | null; meta?: Record<string, unknown> } = {},
) {
  ctx.db
    .prepare('INSERT INTO incident_events (incident_id, type, unit_id, user_id, text_enc, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(
      incidentId,
      type,
      opts.unitId ?? null,
      opts.userId ?? null,
      ctx.cipher.encrypt(opts.text ?? null, 'incident_events.text'),
      opts.meta ? JSON.stringify(opts.meta) : null,
      Date.now(),
    );
  ctx.db.prepare('UPDATE incidents SET updated_at = ? WHERE id = ?').run(Date.now(), incidentId);
}

export function nextIncidentNumber(ctx: Ctx): string {
  const year = new Date().getFullYear();
  const row = ctx.db
    .prepare("SELECT number FROM incidents WHERE number LIKE ? ORDER BY id DESC LIMIT 1")
    .get(`${year}-%`) as { number: string } | undefined;
  const seq = row ? Number(row.number.split('-')[1]) + 1 : 1;
  return `${year}-${String(seq).padStart(5, '0')}`;
}

// ---------------------------------------------------------------------------
// Assigning units and status changes
// ---------------------------------------------------------------------------

export function assignUnit(ctx: Ctx, incidentId: number, unitId: number, actor: Actor) {
  tx(ctx.db, () => {
    const inc = getIncident(ctx, incidentId);
    if (inc.status === 'draft') throw new HttpError(400, 'Create the incident before assigning units.');
    if (inc.status === 'closed') throw new HttpError(400, 'This incident is closed.');
    const unit = getUnit(ctx, unitId);
    if (unit.status !== 'AVAIL') throw new HttpError(409, `${unit.name} is not available (${unit.status}).`);
    const now = Date.now();
    ctx.db
      .prepare('INSERT INTO assignments (incident_id, unit_id, assigned_by, assigned_at) VALUES (?, ?, ?, ?)')
      .run(incidentId, unitId, actor.userId, now);
    ctx.db
      .prepare("UPDATE units SET status = 'DISP', status_reason = NULL, incident_id = ?, status_at = ? WHERE id = ?")
      .run(incidentId, now, unitId);
    const firstDispatch = inc.first_dispatch_at === null;
    ctx.db
      .prepare(
        "UPDATE incidents SET status = 'active', first_dispatch_at = COALESCE(first_dispatch_at, ?), updated_at = ? WHERE id = ?",
      )
      .run(now, now, incidentId);
    const meta: Record<string, unknown> = { by: actor.username };
    if (firstDispatch) meta.callToDispatch = Math.round((now - inc.call_received_at) / 1000);
    addEvent(ctx, incidentId, 'dispatched', { unitId, userId: actor.userId, meta });
    audit(ctx.db, actor, `Assigned ${unit.name}`, { incidentId });
  });
  publishIncident(ctx, incidentId);
  ctx.bus.publish({ type: 'unit', id: unitId });
  const p = getIncident(ctx, incidentId).priority ?? 3;
  const label = ({ 1: 'CRITICAL', 2: 'URGENT', 3: 'ROUTINE', 4: 'NON-EMERGENT' } as Record<number, string>)[p];
  // No nature, address or patient details in the notification itself.
  void ctx.push.toUnit(unitId, {
    kind: 'dispatch',
    title: `New dispatch · P${p} ${label}`,
    body: 'Open the app for details and tap Acknowledge.',
    tag: `dispatch-${incidentId}`,
    url: '/responder',
  });
}

/** Takes a unit off an incident and makes it available again. */
export function releaseUnit(ctx: Ctx, incidentId: number, unitId: number, actor: Actor, reason: string) {
  tx(ctx.db, () => {
    const a = ctx.db
      .prepare('SELECT * FROM assignments WHERE incident_id = ? AND unit_id = ? AND cleared_at IS NULL')
      .get(incidentId, unitId) as AssignmentRow | undefined;
    if (!a) throw new HttpError(400, 'That unit is not assigned to this incident.');
    const now = Date.now();
    ctx.db.prepare('UPDATE assignments SET cleared_at = ? WHERE id = ?').run(now, a.id);
    ctx.db
      .prepare("UPDATE units SET status = 'AVAIL', status_reason = NULL, incident_id = NULL, status_at = ? WHERE id = ?")
      .run(now, unitId);
    addEvent(ctx, incidentId, 'released', { unitId, userId: actor.userId, meta: { reason } });
  });
  publishIncident(ctx, incidentId);
  ctx.bus.publish({ type: 'unit', id: unitId });
}

const STEP_COLUMN: Partial<Record<UnitStatus, keyof AssignmentRow>> = {
  ACK: 'acknowledged_at',
  ENRT: 'enroute_at',
  ONSC: 'on_scene_at',
  TRAN: 'transporting_at',
  ATHOS: 'at_hospital_at',
};

const EVENT_FOR: Record<UnitStatus, string> = {
  AVAIL: 'cleared',
  DISP: 'dispatched',
  ACK: 'acknowledged',
  ENRT: 'enroute',
  ONSC: 'on_scene',
  TRAN: 'transporting',
  ATHOS: 'at_hospital',
  OOS: 'out_of_service',
};

/**
 * Applies a unit status change from the field app or from dispatch. Status
 * steps that belong to an incident (ACK..ATHOS) require an active assignment.
 */
export function setUnitStatus(
  ctx: Ctx,
  unitId: number,
  status: UnitStatus,
  actor: Actor,
  opts: { reason?: string; hospitalId?: number } = {},
) {
  let incidentId: number | null = null;
  tx(ctx.db, () => {
    const unit = getUnit(ctx, unitId);
    const now = Date.now();
    const a = ctx.db
      .prepare('SELECT * FROM assignments WHERE unit_id = ? AND cleared_at IS NULL ORDER BY assigned_at DESC LIMIT 1')
      .get(unitId) as AssignmentRow | undefined;
    incidentId = a?.incident_id ?? null;

    if (status === 'DISP') throw new HttpError(400, 'Use Assign to dispatch a unit.');
    const col = STEP_COLUMN[status];
    if (col && !a) throw new HttpError(400, `${unit.name} is not assigned to an incident.`);

    if (a && col) {
      ctx.db.prepare(`UPDATE assignments SET ${col} = COALESCE(${col}, ?) WHERE id = ?`).run(now, a.id);
    }
    if (a && (status === 'AVAIL' || status === 'OOS')) {
      ctx.db.prepare('UPDATE assignments SET cleared_at = ? WHERE id = ?').run(now, a.id);
    }
    ctx.db
      .prepare('UPDATE units SET status = ?, status_reason = ?, incident_id = ?, status_at = ? WHERE id = ?')
      .run(status, status === 'OOS' ? opts.reason ?? 'Out of service' : null, status === 'AVAIL' || status === 'OOS' ? null : incidentId, now, unitId);

    if (a) {
      const inc = getIncident(ctx, a.incident_id);
      const meta: Record<string, unknown> = { by: actor.username, role: actor.role };
      if (status === 'ONSC' && inc.first_on_scene_at === null) {
        ctx.db.prepare('UPDATE incidents SET first_on_scene_at = ? WHERE id = ?').run(now, inc.id);
        meta.responseTime = Math.round((now - inc.call_received_at) / 1000);
      }
      if (status === 'TRAN' && opts.hospitalId) {
        ctx.db.prepare('UPDATE incidents SET hospital_id = ? WHERE id = ?').run(opts.hospitalId, inc.id);
      }
      if (status === 'TRAN') {
        const hid = opts.hospitalId ?? inc.hospital_id;
        const h = hid ? (ctx.db.prepare('SELECT name FROM hospitals WHERE id = ?').get(hid) as { name: string } | undefined) : undefined;
        if (h) meta.hospital = h.name;
      }
      if (status === 'AVAIL') meta.totalSeconds = Math.round((now - a.assigned_at) / 1000);
      addEvent(ctx, a.incident_id, EVENT_FOR[status], { unitId, userId: actor.userId, meta });
      audit(ctx.db, actor, `${unit.name} status ${unit.status} → ${status}`, { incidentId: a.incident_id });
    } else {
      audit(ctx.db, actor, `${unit.name} status ${unit.status} → ${status}`);
    }
  });
  if (incidentId) publishIncident(ctx, incidentId);
  ctx.bus.publish({ type: 'unit', id: unitId });
}

// ---------------------------------------------------------------------------
// Unit recommendations: closest available unit that fits the call type.
// ---------------------------------------------------------------------------

interface Need {
  label: string;
  kinds: string[];
}

function needsFor(inc: IncidentRow, patientCount: number): Need[] {
  const needs: Need[] = [];
  const resources = (inc.resources ? JSON.parse(inc.resources) : { items: [] }) as { items: string[] };
  const fire = (inc.fire_details ? JSON.parse(inc.fire_details) : {}) as Record<string, unknown>;
  const p = inc.priority ?? 3;

  if (inc.call_type === 'FIRE') {
    needs.push({ label: 'Fire', kinds: ['ENGINE'] });
    if (fire.flames || fire.personsTrapped || ['Commercial', 'Multi-family', 'Industrial'].includes(String(fire.structureType))) {
      needs.push({ label: 'Truck', kinds: ['LADDER', 'ENGINE'] });
    }
    if (fire.personsTrapped || patientCount > 0) needs.push({ label: 'Medical', kinds: ['ALS', 'BLS'] });
  } else if (inc.call_type === 'EMS') {
    needs.push({ label: 'Medical', kinds: p <= 2 ? ['ALS', 'BLS'] : ['BLS', 'ALS'] });
  } else {
    needs.push({ label: 'Response', kinds: ['ENGINE', 'BLS'] });
  }
  if (resources.items?.some((r) => r === 'Extrication tools' || r === 'Heavy rescue')) {
    needs.push({ label: 'Rescue / extrication', kinds: ['RESCUE', 'ENGINE'] });
  }
  if (resources.items?.includes('Ladder / aerial') && !needs.some((n) => n.label === 'Truck')) {
    needs.push({ label: 'Truck', kinds: ['LADDER'] });
  }
  if (p === 1) needs.push({ label: 'Auto-added for P1 calls', kinds: ['SUPERVISOR'] });
  return needs;
}

export interface UnitDistance {
  unitId: number;
  distanceMiles: number;
  etaSeconds: number;
}

export function distanceTo(u: UnitRow, target: LatLng | null): UnitDistance | null {
  if (!target) return null;
  const miles = haversineMiles(unitPosition(u), target);
  return { unitId: u.id, distanceMiles: Math.round(miles * 10) / 10, etaSeconds: etaSeconds(miles) };
}

export function recommendUnits(ctx: Ctx, incidentId: number) {
  const inc = getIncident(ctx, incidentId);
  if (inc.lat === null || inc.lng === null) return { needs: [], recommended: [] };
  const target = { lat: inc.lat, lng: inc.lng };
  const patients = ctx.db.prepare('SELECT COUNT(*) AS n FROM patients WHERE incident_id = ?').get(incidentId) as { n: number };
  const units = allUnits(ctx);
  const assignedKinds = activeAssignments(ctx, incidentId).map((a) => units.find((u) => u.id === a.unit_id)?.kind);
  const available = units
    .filter((u) => u.status === 'AVAIL')
    .map((u) => ({ u, d: distanceTo(u, target)! }))
    .sort((a, b) => a.d.distanceMiles - b.d.distanceMiles);

  const chosen = new Set<number>();
  const recommended: { unitId: number; name: string; kind: string; station: number; distanceMiles: number; etaSeconds: number; reason: string }[] = [];
  const remainingAssigned = [...assignedKinds];
  for (const need of needsFor(inc, patients.n)) {
    // Skip needs already covered by a unit on the call.
    const coveredIdx = remainingAssigned.findIndex((k) => k && need.kinds.includes(k));
    if (coveredIdx !== -1) {
      remainingAssigned.splice(coveredIdx, 1);
      continue;
    }
    for (const kind of need.kinds) {
      const pick = available.find((x) => x.u.kind === kind && !chosen.has(x.u.id));
      if (pick) {
        chosen.add(pick.u.id);
        recommended.push({
          unitId: pick.u.id,
          name: pick.u.name,
          kind: pick.u.kind,
          station: pick.u.station_number,
          distanceMiles: pick.d.distanceMiles,
          etaSeconds: pick.d.etaSeconds,
          reason: need.label,
        });
        break;
      }
    }
  }
  return { recommended };
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export interface Alert {
  level: 'EMERGENCY' | 'HIGH' | 'MED' | 'LOW';
  kind: 'emergency' | 'unassigned' | 'unit_silent' | 'diversion' | 'oos_long';
  title: string;
  detail: string;
  incidentId?: number;
  emergencyId?: number;
  unitId?: number;
  hospitalId?: number;
  since: number;
}

export function computeAlerts(ctx: Ctx): Alert[] {
  const { db } = ctx;
  const now = Date.now();
  const alerts: Alert[] = [];
  const p1 = getSettingNum(db, 'p1_unassigned_alert_seconds') * 1000;
  const p2 = getSettingNum(db, 'p2_unassigned_alert_seconds') * 1000;
  const silent = getSettingNum(db, 'unit_silent_alert_seconds') * 1000;
  const oos = getSettingNum(db, 'unit_oos_alert_minutes') * 60_000;
  const fmt = (ms: number) => {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  const pending = db
    .prepare("SELECT id, number, priority, created_at FROM incidents WHERE status = 'pending' AND priority IN (1, 2)")
    .all() as { id: number; number: string; priority: number; created_at: number }[];
  for (const inc of pending) {
    const limit = inc.priority === 1 ? p1 : p2;
    const waited = now - inc.created_at;
    if (waited > limit) {
      alerts.push({
        level: inc.priority === 1 ? 'HIGH' : 'MED',
        kind: 'unassigned',
        title: `P${inc.priority} unassigned too long`,
        detail: `Inc #${inc.number} · unassigned ${fmt(waited)} · threshold ${fmt(limit)}`,
        incidentId: inc.id,
        since: inc.created_at + limit,
      });
    }
  }

  for (const u of allUnits(ctx)) {
    const age = now - u.status_at;
    if (BUSY_STATUSES.includes(u.status) && age > silent) {
      alerts.push({
        level: 'MED',
        kind: 'unit_silent',
        title: 'Unit not reporting status',
        detail: `${u.name} · silent ${fmt(age)} · last status ${u.status}`,
        unitId: u.id,
        incidentId: u.incident_id ?? undefined,
        since: u.status_at + silent,
      });
    }
    if (u.status === 'OOS' && u.status_reason !== 'No crew signed in' && age > oos) {
      alerts.push({
        level: 'LOW',
        kind: 'oos_long',
        title: 'Unit out of service long',
        detail: `${u.name} · ${u.status_reason ?? 'no reason'} · ${Math.round(age / 60_000)} min`,
        unitId: u.id,
        since: u.status_at + oos,
      });
    }
  }

  const diverted = db.prepare("SELECT id, name, status_since FROM hospitals WHERE status = 'DIVERSION'").all() as {
    id: number;
    name: string;
    status_since: number;
  }[];
  for (const h of diverted) {
    alerts.push({
      level: 'MED',
      kind: 'diversion',
      title: 'Hospital on diversion',
      detail: `${h.name} · since ${new Date(h.status_since).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })}`,
      hospitalId: h.id,
      since: h.status_since,
    });
  }

  const emergencies = db
    .prepare(
      `SELECT e.id, e.unit_id, e.incident_id, e.created_at, u.name FROM emergencies e JOIN units u ON u.id = e.unit_id
       WHERE e.acknowledged_at IS NULL ORDER BY e.created_at DESC`,
    )
    .all() as { id: number; unit_id: number; incident_id: number | null; created_at: number; name: string }[];
  for (const e of emergencies) {
    alerts.push({
      level: 'EMERGENCY',
      kind: 'emergency',
      title: `EMERGENCY: ${e.name}`,
      detail: `Emergency button pressed ${fmt(now - e.created_at)} ago`,
      unitId: e.unit_id,
      incidentId: e.incident_id ?? undefined,
      emergencyId: e.id,
      since: e.created_at,
    });
  }

  const order = { EMERGENCY: -1, HIGH: 0, MED: 1, LOW: 2 };
  return alerts.sort((a, b) => order[a.level] - order[b.level] || b.since - a.since);
}

// ---------------------------------------------------------------------------
// Data retention: removes protected data from closed incidents past the
// agency's retention period. Operational fields (times, codes, units) and the
// audit log are kept.
// ---------------------------------------------------------------------------

export function purgeExpiredPhi(ctx: Ctx, actor: Actor): number {
  const days = getSettingNum(ctx.db, 'retention_days');
  if (!Number.isFinite(days) || days <= 0) return 0;
  const cutoff = Date.now() - days * 86_400_000;
  const ids = (
    ctx.db
      .prepare("SELECT id FROM incidents WHERE status = 'closed' AND closed_at < ? AND phi_purged_at IS NULL")
      .all(cutoff) as { id: number }[]
  ).map((r) => r.id);
  if (!ids.length) return 0;
  tx(ctx.db, () => {
    const now = Date.now();
    for (const id of ids) {
      ctx.db
        .prepare(
          'UPDATE incidents SET caller_enc = NULL, address_detail_enc = NULL, access_notes_enc = NULL, phi_purged_at = ? WHERE id = ?',
        )
        .run(now, id);
      ctx.db.prepare('UPDATE patients SET data_enc = NULL WHERE incident_id = ?').run(id);
      ctx.db.prepare('UPDATE incident_events SET text_enc = NULL WHERE incident_id = ?').run(id);
    }
    audit(ctx.db, actor, `Retention purge removed protected data from ${ids.length} closed incident(s)`, {
      detail: `retention ${days} days`,
    });
  });
  return ids.length;
}
