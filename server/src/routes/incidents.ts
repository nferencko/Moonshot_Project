import { Router, type Request } from 'express';
import { z } from 'zod';
import { actorFrom, requirePerm } from '../auth.ts';
import { audit, auditView } from '../audit.ts';
import type { Ctx } from '../context.ts';
import { normalizeAddress } from '../crypto.ts';
import { tx } from '../db.ts';
import { geocode } from '../geo.ts';
import { HttpError, forbidden, idParam, parse } from '../http.ts';
import { can } from '../rbac.ts';
import { CALLER_RELATIONS, HAZARDS, MUTUAL_AID_AGENCIES, NATURES, RESOURCES, SEXES, STRUCTURE_TYPES } from '../reference.ts';
import {
  activeAssignments,
  addEvent,
  assignUnit,
  getIncident,
  getUnit,
  nextIncidentNumber,
  publishIncident,
  recommendUnits,
  releaseUnit,
  type IncidentRow,
  type Patient,
} from '../services.ts';
import { decryptAddress, incidentView, type Caller } from '../views.ts';

const text = (max: number) => z.string().trim().max(max);
const yn = z.boolean().nullable().optional();

const patientSchema = z.object({
  id: z.number().int().positive().optional(),
  name: text(120).optional(),
  age: text(10).optional(),
  sex: z.enum(SEXES).optional(),
  conscious: yn,
  breathing: yn,
  bleeding: yn,
  complaint: text(500).optional(),
  history: text(1000).optional(),
});

const intakeSchema = z
  .object({
    caller: z
      .object({
        name: text(120).optional(),
        callback: text(32).regex(/^[+0-9 ()\-.x]*$/, 'invalid phone').optional(),
        relation: z.enum(CALLER_RELATIONS).optional(),
      })
      .optional(),
    address: text(200).optional(),
    addressDetail: text(200).optional(),
    nature: z.enum(NATURES.map((n) => n.label) as [string, ...string[]]).nullable().optional(),
    priority: z.number().int().min(1).max(4).nullable().optional(),
    fireDetails: z
      .object({
        structureType: z.enum(STRUCTURE_TYPES).optional(),
        floors: text(100).optional(),
        hydrant: text(100).optional(),
        personsTrapped: z.boolean().optional(),
        smoke: z.boolean().optional(),
        flames: z.boolean().optional(),
        gasElectric: z.boolean().optional(),
      })
      .optional(),
    resources: z.object({ items: z.array(z.enum(RESOURCES)).max(RESOURCES.length), other: text(500).optional() }).optional(),
    hazards: z.array(z.enum(HAZARDS)).max(HAZARDS.length).optional(),
    accessNotes: text(500).optional(),
    patients: z.array(patientSchema).max(20).optional(),
  })
  .strict();

type Intake = z.infer<typeof intakeSchema>;

/**
 * Responders may only see incidents their unit is currently assigned to.
 * Console roles may see all incidents. Throws 404 rather than 403 so that
 * responders cannot probe which incident ids exist.
 */
export function loadIncidentFor(ctx: Ctx, req: Request, id: number): IncidentRow {
  const s = req.session!;
  const inc = getIncident(ctx, id);
  if (s.role === 'responder') {
    const ok = s.unitId && activeAssignments(ctx, id).some((a) => a.unit_id === s.unitId);
    if (!ok) throw new HttpError(404, 'Not found.');
  } else if (!can(s.role, 'use_console')) {
    throw forbidden();
  }
  return inc;
}

function applyIntake(ctx: Ctx, req: Request, inc: IncidentRow, body: Intake) {
  const { db, cipher, cfg } = ctx;
  const actor = actorFrom(req);
  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  const set = (col: string, v: string | number | null) => {
    sets.push(`${col} = ?`);
    vals.push(v);
  };

  if (body.caller) {
    const prev = cipher.decryptJson<Caller>(inc.caller_enc, 'incidents.caller') ?? {};
    set('caller_enc', cipher.encryptJson({ ...prev, ...body.caller }, 'incidents.caller'));
  }
  if (body.address !== undefined) {
    const addr = body.address || null;
    set('address_enc', cipher.encrypt(addr, 'incidents.address'));
    set('address_idx', addr ? cipher.blindIndex(normalizeAddress(addr), 'address') : null);
    const pt = addr ? geocode(addr, cfg.mapCenter) : null;
    set('lat', pt?.lat ?? null);
    set('lng', pt?.lng ?? null);
  }
  if (body.addressDetail !== undefined) set('address_detail_enc', cipher.encrypt(body.addressDetail || null, 'incidents.address_detail'));
  if (body.nature !== undefined) {
    const n = NATURES.find((x) => x.label === body.nature);
    set('nature', n?.label ?? null);
    set('call_type', n?.callType ?? null);
  }
  if (body.priority !== undefined && body.priority !== inc.priority) {
    set('priority', body.priority);
    if (inc.status !== 'draft' && inc.priority !== null && body.priority !== null) {
      addEvent(ctx, inc.id, 'priority_changed', { userId: actor.userId, meta: { from: inc.priority, to: body.priority } });
      audit(db, actor, `Changed priority from P${inc.priority} to P${body.priority}`, { incidentId: inc.id });
    }
  }
  if (body.fireDetails) set('fire_details', JSON.stringify(body.fireDetails));
  if (body.resources) set('resources', JSON.stringify(body.resources));
  if (body.hazards) set('hazards', JSON.stringify(body.hazards));
  if (body.accessNotes !== undefined) set('access_notes_enc', cipher.encrypt(body.accessNotes || null, 'incidents.access_notes'));

  if (body.patients) {
    const existing = new Set(
      (db.prepare('SELECT id FROM patients WHERE incident_id = ?').all(inc.id) as { id: number }[]).map((r) => r.id),
    );
    const keep = new Set<number>();
    for (const p of body.patients) {
      const { id, ...data } = p;
      const enc = cipher.encryptJson(data satisfies Patient, 'patients.data');
      if (id && existing.has(id)) {
        db.prepare('UPDATE patients SET data_enc = ? WHERE id = ?').run(enc, id);
        keep.add(id);
      } else {
        db.prepare('INSERT INTO patients (incident_id, data_enc, created_at) VALUES (?, ?, ?)').run(inc.id, enc, Date.now());
      }
    }
    for (const id of existing) if (!keep.has(id)) db.prepare('DELETE FROM patients WHERE id = ?').run(id);
  }

  set('updated_at', Date.now());
  db.prepare(`UPDATE incidents SET ${sets.join(', ')} WHERE id = ?`).run(...vals, inc.id);

  const touched = Object.keys(body).filter((k) => (body as Record<string, unknown>)[k] !== undefined);
  if (touched.length) {
    const phi = touched.filter((k) => ['caller', 'patients', 'accessNotes', 'address', 'addressDetail'].includes(k));
    audit(db, actor, phi.length ? 'Edited call / patient details' : 'Edited incident details', {
      incidentId: inc.id,
      detail: `fields: ${touched.join(', ')}`,
    });
  }
}

function findDuplicates(ctx: Ctx, address: string, nature: string | null, excludeId: number | null) {
  const idx = ctx.cipher.blindIndex(normalizeAddress(address), 'address');
  const rows = ctx.db
    .prepare(
      "SELECT * FROM incidents WHERE address_idx = ? AND status IN ('pending', 'active') AND (? IS NULL OR id != ?) ORDER BY call_received_at DESC",
    )
    .all(idx, excludeId, excludeId) as unknown as IncidentRow[];
  const callType = NATURES.find((n) => n.label === nature)?.callType;
  return rows
    .filter((r) => !nature || r.nature === nature || (callType && r.call_type === callType))
    .map((r) => {
      const units = activeAssignments(ctx, r.id).map((a) => getUnit(ctx, a.unit_id).name);
      return {
        id: r.id,
        number: r.number,
        nature: r.nature,
        address: decryptAddress(ctx, r).address,
        openedAt: r.created_at ?? r.call_received_at,
        units,
      };
    });
}

export function incidentsRouter(ctx: Ctx) {
  const r = Router();
  const { db, cipher } = ctx;

  // Call queue. Shows nature and address (needed to dispatch), no patient data.
  r.get('/', requirePerm('use_console'), (req, res) => {
    const tab = String(req.query.tab ?? 'pending');
    let where: string;
    if (tab === 'active') where = "status = 'active'";
    else if (tab === 'closed') where = "status = 'closed' AND closed_at > " + (Date.now() - 24 * 3_600_000);
    else where = "status IN ('draft', 'pending')";
    const rows = db
      .prepare(`SELECT * FROM incidents WHERE ${where} ORDER BY COALESCE(priority, 9), call_received_at LIMIT 200`)
      .all() as unknown as IncidentRow[];
    const counts = db
      .prepare(
        `SELECT
           SUM(CASE WHEN status IN ('draft','pending') THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active
         FROM incidents`,
      )
      .get() as { pending: number | null; active: number | null };
    res.json({
      counts: { pending: counts.pending ?? 0, active: counts.active ?? 0 },
      items: rows.map((inc) => {
        const assigned = activeAssignments(ctx, inc.id).map((a) => {
          const u = getUnit(ctx, a.unit_id);
          return { unitId: u.id, name: u.name, status: u.status };
        });
        return {
          id: inc.id,
          number: inc.number,
          status: inc.status,
          priority: inc.priority,
          nature: inc.nature,
          address: decryptAddress(ctx, inc).address,
          callReceivedAt: inc.call_received_at,
          lat: inc.lat,
          lng: inc.lng,
          createdAt: inc.created_at,
          createdBy: inc.created_by,
          assigned,
        };
      }),
    });
  });

  // "+ New call": opens a draft right away so the call-received time is the server's time.
  r.post('/', requirePerm('enter_call'), (req, res) => {
    const actor = actorFrom(req);
    const id = tx(db, () => {
      const now = Date.now();
      const result = db
        .prepare(
          "INSERT INTO incidents (number, status, created_by, call_received_at, updated_at) VALUES (?, 'draft', ?, ?, ?)",
        )
        .run(nextIncidentNumber(ctx), actor.userId, now, now);
      const id = Number(result.lastInsertRowid);
      addEvent(ctx, id, 'call_received', { userId: actor.userId });
      audit(db, actor, 'Opened new call', { incidentId: id });
      return id;
    });
    publishIncident(ctx, id);
    res.status(201).json(incidentView(ctx, getIncident(ctx, id), req.session!.role));
  });

  r.get('/:id', (req, res) => {
    const id = idParam(req);
    const inc = loadIncidentFor(ctx, req, id);
    if (!can(req.session!.role, 'view_patient')) throw forbidden();
    auditView(db, actorFrom(req), 'Viewed incident and patient details', id);
    res.json(incidentView(ctx, inc, req.session!.role));
  });

  r.put('/:id', requirePerm('enter_call'), (req, res) => {
    const id = idParam(req);
    const body = parse(intakeSchema, req.body);
    tx(db, () => {
      const inc = getIncident(ctx, id);
      if (inc.status === 'closed') throw new HttpError(400, 'Closed incidents cannot be edited.');
      applyIntake(ctx, req, inc, body);
    });
    publishIncident(ctx, id);
    res.json(incidentView(ctx, getIncident(ctx, id), req.session!.role));
  });

  // "Create incident & recommend units"
  r.post('/:id/submit', requirePerm('enter_call'), (req, res) => {
    const id = idParam(req);
    const actor = actorFrom(req);
    tx(db, () => {
      const inc = getIncident(ctx, id);
      if (inc.status !== 'draft') throw new HttpError(400, 'This incident was already created.');
      if (!inc.address_enc) throw new HttpError(400, 'Enter the incident address.');
      if (!inc.nature) throw new HttpError(400, 'Choose the nature of call.');
      if (!inc.priority) throw new HttpError(400, 'Set a priority.');
      const address = decryptAddress(ctx, inc).address!;
      if (!inc.duplicate_override && findDuplicates(ctx, address, inc.nature, id).length) {
        throw new HttpError(409, 'This looks like an incident already reported. Review the match, or mark it as a different incident.');
      }
      const now = Date.now();
      db.prepare("UPDATE incidents SET status = 'pending', created_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
      addEvent(ctx, id, 'created', {
        userId: actor.userId,
        meta: { priority: inc.priority, callToCreate: Math.round((now - inc.call_received_at) / 1000) },
      });
      audit(db, actor, `Created incident (P${inc.priority})`, { incidentId: id });
    });
    publishIncident(ctx, id);
    res.json({ incident: incidentView(ctx, getIncident(ctx, id), req.session!.role), ...recommendUnits(ctx, id) });
  });

  r.delete('/:id', requirePerm('enter_call'), (req, res) => {
    const id = idParam(req);
    tx(db, () => {
      const inc = getIncident(ctx, id);
      if (inc.status !== 'draft') throw new HttpError(400, 'Only drafts can be discarded. Close the incident instead.');
      db.prepare('DELETE FROM patients WHERE incident_id = ?').run(id);
      db.prepare('DELETE FROM incident_events WHERE incident_id = ?').run(id);
      db.prepare('DELETE FROM incidents WHERE id = ?').run(id);
      audit(db, actorFrom(req), `Discarded draft ${inc.number}`, { incidentId: id });
    });
    ctx.bus.publish({ type: 'incident', id, unitIds: [] });
    res.json({ ok: true });
  });

  r.post('/check-duplicate', requirePerm('enter_call'), (req, res) => {
    const body = parse(
      z.object({ address: text(200).min(3), nature: z.string().max(100).nullable().optional(), excludeId: z.number().int().optional() }),
      req.body,
    );
    res.json({ matches: findDuplicates(ctx, body.address, body.nature ?? null, body.excludeId ?? null) });
  });

  // "This is a different incident"
  r.post('/:id/not-duplicate', requirePerm('enter_call'), (req, res) => {
    const id = idParam(req);
    tx(db, () => {
      getIncident(ctx, id);
      db.prepare('UPDATE incidents SET duplicate_override = 1 WHERE id = ?').run(id);
      addEvent(ctx, id, 'duplicate_override', { userId: req.session!.userId });
      audit(db, actorFrom(req), 'Overrode duplicate-call match', { incidentId: id });
    });
    res.json({ ok: true });
  });

  // "Add caller info to it": copies the draft's caller and notes onto the
  // existing incident, then discards the draft. No new incident is created.
  r.post('/:id/merge-into/:targetId', requirePerm('enter_call'), (req, res) => {
    const id = idParam(req);
    const targetId = idParam(req, 'targetId');
    const actor = actorFrom(req);
    tx(db, () => {
      const draft = getIncident(ctx, id);
      const target = getIncident(ctx, targetId);
      if (draft.status !== 'draft') throw new HttpError(400, 'Only a draft call can be merged.');
      if (target.status === 'closed' || target.status === 'draft') throw new HttpError(400, 'Target incident is not open.');
      const caller = cipher.decryptJson<Caller>(draft.caller_enc, 'incidents.caller');
      const notes = db
        .prepare("SELECT text_enc FROM incident_events WHERE incident_id = ? AND type = 'note'")
        .all(id) as { text_enc: string | null }[];
      const lines = [
        `Additional caller: ${caller?.name || 'unknown'}${caller?.relation ? ` (${caller.relation})` : ''}${caller?.callback ? `, callback ${caller.callback}` : ''}`,
        ...notes.map((n) => cipher.decrypt(n.text_enc, 'incident_events.text')).filter(Boolean),
      ];
      addEvent(ctx, targetId, 'caller_added', { userId: actor.userId, text: lines.join('\n') });
      db.prepare('DELETE FROM patients WHERE incident_id = ?').run(id);
      db.prepare('DELETE FROM incident_events WHERE incident_id = ?').run(id);
      db.prepare('DELETE FROM incidents WHERE id = ?').run(id);
      audit(db, actor, `Merged duplicate call ${draft.number} into this incident`, { incidentId: targetId });
    });
    publishIncident(ctx, targetId);
    ctx.bus.publish({ type: 'incident', id, unitIds: [] });
    res.json({ ok: true, incidentId: targetId });
  });

  r.get('/:id/recommendations', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    getIncident(ctx, id);
    res.json(recommendUnits(ctx, id));
  });

  r.post('/:id/assign', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    const { unitId } = parse(z.object({ unitId: z.number().int().positive() }), req.body);
    assignUnit(ctx, id, unitId, actorFrom(req));
    res.json({ ok: true });
  });

  r.post('/:id/reassign', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    const body = parse(z.object({ fromUnitId: z.number().int().positive(), toUnitId: z.number().int().positive() }), req.body);
    const actor = actorFrom(req);
    const from = getUnit(ctx, body.fromUnitId);
    const to = getUnit(ctx, body.toUnitId);
    if (to.status !== 'AVAIL') throw new HttpError(409, `${to.name} is not available.`);
    tx(db, () => {
      releaseUnit(ctx, id, from.id, actor, `reassigned to ${to.name}`);
      assignUnit(ctx, id, to.id, actor);
      audit(db, actor, `Reassigned ${from.name} to ${to.name}`, { incidentId: id });
    });
    res.json({ ok: true });
  });

  r.post('/:id/release', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    const { unitId } = parse(z.object({ unitId: z.number().int().positive() }), req.body);
    const u = getUnit(ctx, unitId);
    tx(db, () => {
      releaseUnit(ctx, id, unitId, actorFrom(req), 'released by dispatch');
      audit(db, actorFrom(req), `Released ${u.name}`, { incidentId: id });
    });
    res.json({ ok: true });
  });

  r.post('/:id/notes', requirePerm('enter_call'), (req, res) => {
    const id = idParam(req);
    const { text: note } = parse(z.object({ text: text(2000).min(1) }), req.body);
    tx(db, () => {
      const inc = getIncident(ctx, id);
      if (inc.status === 'closed') throw new HttpError(400, 'This incident is closed.');
      addEvent(ctx, id, 'note', { userId: req.session!.userId, text: note });
      audit(db, actorFrom(req), 'Added dispatcher note', { incidentId: id });
    });
    publishIncident(ctx, id);
    res.json({ ok: true });
  });

  r.post('/:id/close', requirePerm('close_incident'), (req, res) => {
    const id = idParam(req);
    const actor = actorFrom(req);
    tx(db, () => {
      const inc = getIncident(ctx, id);
      if (inc.status === 'closed') throw new HttpError(400, 'Already closed.');
      if (inc.status === 'draft') throw new HttpError(400, 'Discard the draft instead.');
      for (const a of activeAssignments(ctx, id)) releaseUnit(ctx, id, a.unit_id, actor, 'incident closed');
      const now = Date.now();
      db.prepare("UPDATE incidents SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
      addEvent(ctx, id, 'closed', { userId: actor.userId });
      audit(db, actor, 'Closed incident', { incidentId: id });
    });
    publishIncident(ctx, id);
    res.json({ ok: true });
  });

  r.post('/:id/hospital', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    const { hospitalId } = parse(z.object({ hospitalId: z.number().int().positive() }), req.body);
    tx(db, () => {
      getIncident(ctx, id);
      const h = db.prepare('SELECT name FROM hospitals WHERE id = ?').get(hospitalId) as { name: string } | undefined;
      if (!h) throw new HttpError(400, 'Unknown hospital.');
      db.prepare('UPDATE incidents SET hospital_id = ? WHERE id = ?').run(hospitalId, id);
      addEvent(ctx, id, 'hospital_destination', { userId: req.session!.userId, meta: { hospital: h.name } });
      audit(db, actorFrom(req), `Sent hospital destination ${h.name}`, { incidentId: id });
    });
    publishIncident(ctx, id);
    res.json({ ok: true });
  });

  r.post('/:id/mutual-aid', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    const body = parse(z.object({ agency: z.enum(MUTUAL_AID_AGENCIES), need: text(300).min(1) }), req.body);
    tx(db, () => {
      getIncident(ctx, id);
      const now = Date.now();
      db.prepare(
        'INSERT INTO mutual_aid_requests (incident_id, agency, need, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, body.agency, body.need, req.session!.userId, now, now);
      addEvent(ctx, id, 'mutual_aid', { userId: req.session!.userId, meta: { agency: body.agency, status: 'REQUESTED' } });
      audit(db, actorFrom(req), `Requested mutual aid from ${body.agency}`, { incidentId: id });
    });
    publishIncident(ctx, id);
    res.json({ ok: true });
  });

  r.patch('/:id/mutual-aid/:reqId', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    const reqId = idParam(req, 'reqId');
    const body = parse(
      z.object({ status: z.enum(['SENT', 'ACCEPTED', 'DECLINED']), etaMinutes: z.number().int().min(0).max(600).nullable().optional() }),
      req.body,
    );
    tx(db, () => {
      const row = db.prepare('SELECT agency FROM mutual_aid_requests WHERE id = ? AND incident_id = ?').get(reqId, id) as
        | { agency: string }
        | undefined;
      if (!row) throw new HttpError(404, 'Not found.');
      db.prepare('UPDATE mutual_aid_requests SET status = ?, eta_minutes = ?, updated_at = ? WHERE id = ?').run(
        body.status,
        body.etaMinutes ?? null,
        Date.now(),
        reqId,
      );
      addEvent(ctx, id, 'mutual_aid', { userId: req.session!.userId, meta: { agency: row.agency, status: body.status } });
      audit(db, actorFrom(req), `Mutual aid from ${row.agency} marked ${body.status}`, { incidentId: id });
    });
    publishIncident(ctx, id);
    res.json({ ok: true });
  });

  r.put('/:id/premise', requirePerm('enter_call'), (req, res) => {
    const id = idParam(req);
    const { notes } = parse(z.object({ notes: text(1000) }), req.body);
    tx(db, () => {
      const inc = getIncident(ctx, id);
      if (!inc.address_idx) throw new HttpError(400, 'Enter an address first.');
      db.prepare(
        `INSERT INTO premise_notes (address_idx, notes_enc, updated_by, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(address_idx) DO UPDATE SET notes_enc = excluded.notes_enc, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      ).run(inc.address_idx, cipher.encrypt(notes || ' ', 'premise_notes.notes'), req.session!.userId, Date.now());
      audit(db, actorFrom(req), 'Updated premise / address hazard notes', { incidentId: id });
    });
    publishIncident(ctx, id);
    res.json({ ok: true });
  });

  r.get('/:id/audit', requirePerm('view_reports'), (req, res) => {
    const id = idParam(req);
    getIncident(ctx, id);
    const rows = db
      .prepare('SELECT id, ts, username, role, action, detail FROM audit_log WHERE incident_id = ? ORDER BY id DESC LIMIT 500')
      .all(id);
    res.json(rows);
  });

  return r;
}
