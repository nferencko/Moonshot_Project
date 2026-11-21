import { Router } from 'express';
import { z } from 'zod';
import { actorFrom, requirePerm } from '../auth.ts';
import { audit } from '../audit.ts';
import type { Ctx } from '../context.ts';
import { DEFAULT_SETTINGS, tx } from '../db.ts';
import { haversineMiles } from '../geo.ts';
import { HttpError, idParam, parse } from '../http.ts';
import {
  CALLER_RELATIONS,
  HAZARDS,
  MUTUAL_AID_AGENCIES,
  NATURES,
  RESOURCES,
  SEXES,
  STRUCTURE_TYPES,
} from '../reference.ts';
import { computeAlerts } from '../services.ts';

export function consoleRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;

  r.get('/reference', (_req, res) => {
    res.json({
      natures: NATURES,
      resources: RESOURCES,
      hazards: HAZARDS,
      callerRelations: CALLER_RELATIONS,
      structureTypes: STRUCTURE_TYPES,
      sexes: SEXES,
      mutualAidAgencies: MUTUAL_AID_AGENCIES,
      mapCenter: ctx.cfg.mapCenter,
    });
  });

  r.get('/summary', requirePerm('use_console'), (_req, res) => {
    const open = db.prepare("SELECT COUNT(*) AS n FROM incidents WHERE status IN ('pending', 'active')").get() as { n: number };
    const avail = db.prepare("SELECT COUNT(*) AS n FROM units WHERE status = 'AVAIL'").get() as { n: number };
    const total = db.prepare('SELECT COUNT(*) AS n FROM units').get() as { n: number };
    res.json({ openCalls: open.n, unitsAvailable: avail.n, unitsTotal: total.n, serverTime: Date.now() });
  });

  r.get('/alerts', requirePerm('use_console'), (_req, res) => {
    res.json(computeAlerts(ctx));
  });

  r.post('/emergencies/:id/ack', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    tx(db, () => {
      const e = db.prepare('SELECT unit_id, incident_id FROM emergencies WHERE id = ? AND acknowledged_at IS NULL').get(id) as
        | { unit_id: number; incident_id: number | null }
        | undefined;
      if (!e) throw new HttpError(404, 'Already acknowledged.');
      db.prepare('UPDATE emergencies SET acknowledged_by = ?, acknowledged_at = ? WHERE id = ?').run(req.session!.userId, Date.now(), id);
      audit(db, actorFrom(req), 'Acknowledged unit EMERGENCY', { incidentId: e.incident_id });
    });
    ctx.bus.publish({ type: 'settings' });
    res.json({ ok: true });
  });

  // Hospitals, nearest to the incident first.
  r.get('/hospitals', requirePerm('use_console'), (req, res) => {
    const incidentId = Number(req.query.incidentId);
    const inc = Number.isSafeInteger(incidentId)
      ? (db.prepare('SELECT lat, lng FROM incidents WHERE id = ?').get(incidentId) as { lat: number | null; lng: number | null } | undefined)
      : undefined;
    const rows = db.prepare('SELECT * FROM hospitals').all() as {
      id: number;
      name: string;
      capabilities: string;
      status: string;
      status_since: number;
      lat: number;
      lng: number;
    }[];
    const out = rows.map((h) => ({
      id: h.id,
      name: h.name,
      capabilities: h.capabilities,
      status: h.status,
      statusSince: h.status_since,
      distanceMiles:
        inc?.lat != null && inc.lng != null ? Math.round(haversineMiles(h, { lat: inc.lat, lng: inc.lng }) * 10) / 10 : null,
    }));
    out.sort((a, b) => (a.distanceMiles ?? 0) - (b.distanceMiles ?? 0) || a.name.localeCompare(b.name));
    res.json(out);
  });

  r.post('/hospitals/:id/status', requirePerm('assign_units'), (req, res) => {
    const id = idParam(req);
    const { status } = parse(z.object({ status: z.enum(['OPEN', 'DIVERSION']) }), req.body);
    const h = db.prepare('SELECT name FROM hospitals WHERE id = ?').get(id) as { name: string } | undefined;
    if (!h) throw new HttpError(404, 'Not found.');
    db.prepare('UPDATE hospitals SET status = ?, status_since = ? WHERE id = ?').run(status, Date.now(), id);
    audit(db, actorFrom(req), `Set ${h.name} to ${status}`);
    ctx.bus.publish({ type: 'hospital', id });
    res.json({ ok: true });
  });

  r.get('/settings', requirePerm('use_console'), (_req, res) => {
    const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    res.json(Object.fromEntries(rows.filter((r) => r.key in DEFAULT_SETTINGS).map((r) => [r.key, Number(r.value)])));
  });

  r.put('/settings', requirePerm('change_settings'), (req, res) => {
    const body = parse(
      z
        .object({
          p1_unassigned_alert_seconds: z.number().int().min(10).max(3600),
          p2_unassigned_alert_seconds: z.number().int().min(10).max(7200),
          unit_silent_alert_seconds: z.number().int().min(60).max(7200),
          unit_oos_alert_minutes: z.number().int().min(5).max(1440),
          response_target_seconds: z.number().int().min(60).max(3600),
          retention_days: z.number().int().min(30).max(36500),
        })
        .partial(),
      req.body,
    );
    tx(db, () => {
      for (const [k, v] of Object.entries(body)) {
        const prev = db.prepare('SELECT value FROM settings WHERE key = ?').get(k) as { value: string };
        if (prev.value === String(v)) continue;
        db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(String(v), k);
        audit(db, actorFrom(req), `Changed setting ${k} from ${prev.value} to ${v}`);
      }
    });
    ctx.bus.publish({ type: 'settings' });
    res.json({ ok: true });
  });

  return r;
}
