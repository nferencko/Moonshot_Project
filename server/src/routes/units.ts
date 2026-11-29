import { Router } from 'express';
import { z } from 'zod';
import { actorFrom, requirePerm } from '../auth.ts';
import { audit } from '../audit.ts';
import type { Ctx } from '../context.ts';
import { tx } from '../db.ts';
import { HttpError, idParam, parse } from '../http.ts';
import { UNIT_STATUSES } from '../reference.ts';
import { addEvent, allUnits, distanceTo, getIncident, getUnit, publishIncident, setUnitStatus, unitPosition } from '../services.ts';

function maskPhone(p: string | null): string | null {
  if (!p) return null;
  return '•••-•••-' + p.slice(-4);
}

export function unitsRouter(ctx: Ctx) {
  const r = Router();
  const { db, cipher } = ctx;

  // Unit status board. Distances are to the given incident when provided.
  r.get('/', requirePerm('use_console'), (req, res) => {
    const incidentId = req.query.incidentId ? Number(req.query.incidentId) : null;
    let target: { lat: number; lng: number } | null = null;
    if (incidentId && Number.isSafeInteger(incidentId)) {
      const inc = db.prepare('SELECT lat, lng FROM incidents WHERE id = ?').get(incidentId) as
        | { lat: number | null; lng: number | null }
        | undefined;
      if (inc?.lat != null && inc.lng != null) target = { lat: inc.lat, lng: inc.lng };
    }
    const incNumbers = new Map(
      (db.prepare("SELECT id, number FROM incidents WHERE status = 'active'").all() as { id: number; number: string }[]).map(
        (r) => [r.id, r.number],
      ),
    );
    const crew = db.prepare('SELECT unit_id, crew_names FROM crew_shifts WHERE ended_at IS NULL').all() as {
      unit_id: number;
      crew_names: string;
    }[];
    const units = allUnits(ctx).map((u) => {
      const d = distanceTo(u, target);
      const pos = unitPosition(u);
      return {
        id: u.id,
        name: u.name,
        kind: u.kind,
        station: u.station_number,
        status: u.status,
        statusReason: u.status_reason,
        statusAt: u.status_at,
        incidentId: u.incident_id,
        incidentNumber: u.incident_id ? incNumbers.get(u.incident_id) ?? null : null,
        crew: crew.filter((c) => c.unit_id === u.id).map((c) => c.crew_names).join('; ') || null,
        lat: pos.lat,
        lng: pos.lng,
        liveGps: pos.live,
        mdtLastSeenAt: u.mdt_last_seen_at,
        distanceMiles: d?.distanceMiles ?? null,
        etaSeconds: d?.etaSeconds ?? null,
      };
    });
    res.json(units);
  });

  r.post('/:id/status', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    const body = parse(z.object({ status: z.enum(UNIT_STATUSES), reason: z.string().trim().max(120).optional() }), req.body);
    setUnitStatus(ctx, id, body.status, actorFrom(req), { reason: body.reason });
    res.json({ ok: true });
  });

  // Contact panel. Personal phones are masked here; the full number is only
  // returned by the audited contact-attempt call below.
  r.get('/:id/contact', requirePerm('view_personal_phones'), (req, res) => {
    const u = getUnit(ctx, idParam(req));
    const crew = db
      .prepare(
        `SELECT c.id, c.crew_names, c.personal_phone_enc, us.display_name FROM crew_shifts c JOIN users us ON us.id = c.user_id
         WHERE c.unit_id = ? AND c.ended_at IS NULL ORDER BY c.started_at`,
      )
      .all(u.id) as { id: number; crew_names: string; personal_phone_enc: string | null; display_name: string }[];
    res.json({
      unitId: u.id,
      unitName: u.name,
      status: u.status,
      statusAt: u.status_at,
      radioChannel: u.radio_channel,
      mdtLastSeenAt: u.mdt_last_seen_at,
      station: { number: u.station_number, phone: u.station_phone },
      crew: crew.map((c) => ({
        shiftId: c.id,
        name: c.display_name,
        phoneMasked: maskPhone(cipher.decrypt(c.personal_phone_enc, 'crew_shifts.personal_phone')),
      })),
    });
  });

  r.post('/:id/contact-attempt', requirePerm('view_personal_phones'), (req, res) => {
    const u = getUnit(ctx, idParam(req));
    const body = parse(
      z.object({ method: z.enum(['radio', 'mdt', 'phone', 'station']), shiftId: z.number().int().positive().optional() }),
      req.body,
    );
    const actor = actorFrom(req);
    let tel: string | null = null;
    let label: string = body.method;
    if (body.method === 'phone') {
      const shift = db
        .prepare(
          `SELECT c.personal_phone_enc, us.display_name FROM crew_shifts c JOIN users us ON us.id = c.user_id
           WHERE c.id = ? AND c.unit_id = ? AND c.ended_at IS NULL`,
        )
        .get(body.shiftId ?? -1, u.id) as { personal_phone_enc: string | null; display_name: string } | undefined;
      if (!shift) throw new HttpError(404, 'That crew member is no longer signed in.');
      tel = cipher.decrypt(shift.personal_phone_enc, 'crew_shifts.personal_phone');
      if (!tel) throw new HttpError(404, 'No personal phone on file for this crew member.');
      label = `personal phone (${shift.display_name})`;
    } else if (body.method === 'station') {
      tel = u.station_phone;
      label = `home station ${u.station_number}`;
    } else if (body.method === 'radio') {
      label = `radio hail on ${u.radio_channel}`;
    } else {
      label = 'MDT / tablet alert';
    }
    tx(db, () => {
      if (u.incident_id) {
        getIncident(ctx, u.incident_id);
        addEvent(ctx, u.incident_id, 'contact_attempt', { unitId: u.id, userId: actor.userId, meta: { method: label, by: actor.username } });
      }
      audit(db, actor, body.method === 'phone' ? `Revealed and called ${u.name} crew ${label}` : `Contact attempt to ${u.name}: ${label}`, {
        incidentId: u.incident_id,
      });
    });
    if (u.incident_id) publishIncident(ctx, u.incident_id);
    if (body.method === 'mdt') {
      ctx.bus.publish({ type: 'unit', id: u.id, ping: true });
      void ctx.push.toUnit(u.id, { kind: 'ping', title: 'Dispatch is trying to reach you', body: 'Open the app and update your status.', tag: `ping-${u.id}`, url: '/responder' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, tel });
  });

  return r;
}
