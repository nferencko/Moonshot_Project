import { Router } from 'express';
import { z } from 'zod';
import { actorFrom, requireAuth, requirePerm } from '../auth.ts';
import { audit, auditView } from '../audit.ts';
import type { Ctx } from '../context.ts';
import { tx } from '../db.ts';
import { HttpError, parse } from '../http.ts';
import { addEvent, distanceTo, getIncident, getUnit, publishIncident, setUnitStatus, type AssignmentRow } from '../services.ts';
import { incidentView } from '../views.ts';

/**
 * Field app for responder crews. Every route is scoped to the unit chosen at
 * sign-in; there is no way to address another unit or incident from here.
 */
export function responderRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;
  r.use(requireAuth, requirePerm('use_field_app'));

  // Any request from the device counts as the MDT being reachable.
  r.use((req, _res, next) => {
    db.prepare('UPDATE units SET mdt_last_seen_at = ? WHERE id = ?').run(Date.now(), req.session!.unitId);
    next();
  });

  function currentAssignment(unitId: number) {
    return db
      .prepare('SELECT * FROM assignments WHERE unit_id = ? AND cleared_at IS NULL ORDER BY assigned_at DESC LIMIT 1')
      .get(unitId) as AssignmentRow | undefined;
  }

  r.get('/current', (req, res) => {
    const s = req.session!;
    const unit = getUnit(ctx, s.unitId!);
    const crew = db
      .prepare('SELECT crew_names FROM crew_shifts WHERE unit_id = ? AND ended_at IS NULL')
      .all(unit.id) as { crew_names: string }[];
    const a = currentAssignment(unit.id);
    let incident = null;
    let myEta = null;
    if (a) {
      const inc = getIncident(ctx, a.incident_id);
      auditView(db, actorFrom(req), 'Viewed incident and patient details (field app)', inc.id);
      incident = incidentView(ctx, inc, 'responder');
      myEta = inc.lat !== null && inc.lng !== null ? distanceTo(unit, { lat: inc.lat, lng: inc.lng }) : null;
    }
    const hospitals = db.prepare('SELECT id, name, status FROM hospitals ORDER BY name').all();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      unit: {
        id: unit.id,
        name: unit.name,
        kind: unit.kind,
        station: unit.station_number,
        radioChannel: unit.radio_channel,
        status: unit.status,
        statusAt: unit.status_at,
        crew: crew.map((c) => c.crew_names).join('; '),
      },
      assignment: a ?? null,
      incident,
      eta: myEta,
      hospitals,
      dispatchPhone: ctx.cfg.dispatchPhone,
    });
  });

  r.post('/status', (req, res) => {
    const body = parse(
      z.object({
        status: z.enum(['ACK', 'ENRT', 'ONSC', 'TRAN', 'ATHOS', 'AVAIL', 'OOS']),
        hospitalId: z.number().int().positive().optional(),
        reason: z.string().trim().max(120).optional(),
      }),
      req.body,
    );
    setUnitStatus(ctx, req.session!.unitId!, body.status, actorFrom(req), { hospitalId: body.hospitalId, reason: body.reason });
    res.json({ ok: true });
  });

  r.post('/notes', (req, res) => {
    const body = parse(
      z.object({ text: z.string().trim().max(2000), kind: z.enum(['note', 'backup']).default('note') }),
      req.body,
    );
    const s = req.session!;
    const a = currentAssignment(s.unitId!);
    if (!a) throw new HttpError(400, 'Your unit is not on an incident.');
    if (body.kind === 'note' && !body.text) throw new HttpError(400, 'Type a note first.');
    tx(db, () => {
      addEvent(ctx, a.incident_id, body.kind === 'backup' ? 'backup_request' : 'field_note', {
        unitId: s.unitId,
        userId: s.userId,
        text: body.text || 'Backup requested',
      });
      audit(db, actorFrom(req), body.kind === 'backup' ? 'Requested backup from field' : 'Sent field note', {
        incidentId: a.incident_id,
      });
    });
    publishIncident(ctx, a.incident_id);
    res.json({ ok: true });
  });

  // Live position from the device (only sent if the user allows location access).
  r.post('/position', (req, res) => {
    const body = parse(
      z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
      req.body,
    );
    db.prepare('UPDATE units SET lat = ?, lng = ?, position_at = ? WHERE id = ?').run(body.lat, body.lng, Date.now(), req.session!.unitId);
    res.json({ ok: true });
  });

  // Logs that the crew tried to reach dispatch by phone or radio, so it shows
  // on the incident timeline even though the call itself happens off-app.
  r.post('/contact-dispatch', (req, res) => {
    const { method } = parse(z.object({ method: z.enum(['phone', 'radio']) }), req.body);
    const s = req.session!;
    const unit = getUnit(ctx, s.unitId!);
    const a = currentAssignment(unit.id);
    const label = method === 'phone' ? `phoned dispatch (${ctx.cfg.dispatchPhone})` : `hailed dispatch on radio (${unit.radio_channel})`;
    tx(db, () => {
      if (a) addEvent(ctx, a.incident_id, 'dispatch_contact', { unitId: unit.id, userId: s.userId, meta: { method: label } });
      audit(db, actorFrom(req), `${unit.name} ${label}`, { incidentId: a?.incident_id ?? null });
    });
    if (a) publishIncident(ctx, a.incident_id);
    res.json({ ok: true });
  });

  // EMERGENCY button: highest-priority alert to dispatch.
  r.post('/emergency', (req, res) => {
    const s = req.session!;
    const unit = getUnit(ctx, s.unitId!);
    const a = currentAssignment(unit.id);
    tx(db, () => {
      if (a) {
        addEvent(ctx, a.incident_id, 'backup_request', { unitId: unit.id, userId: s.userId, text: 'EMERGENCY button pressed' });
      }
      db.prepare('INSERT INTO emergencies (unit_id, incident_id, user_id, created_at) VALUES (?, ?, ?, ?)').run(
        unit.id,
        a?.incident_id ?? null,
        s.userId,
        Date.now(),
      );
      audit(db, actorFrom(req), `EMERGENCY button pressed by ${unit.name}`, { incidentId: a?.incident_id ?? null });
    });
    if (a) publishIncident(ctx, a.incident_id);
    ctx.bus.publish({ type: 'unit', id: unit.id });
    void ctx.push.toDispatchers({ kind: 'emergency', title: `EMERGENCY: ${unit.name}`, body: 'Emergency button pressed. Open the console.', tag: `emergency-${unit.id}`, url: '/console' });
    res.json({ ok: true });
  });

  return r;
}
