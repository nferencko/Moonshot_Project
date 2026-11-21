import { Router, type Response } from 'express';
import { z } from 'zod';
import { actorFrom, requireAuth, requirePerm } from '../auth.ts';
import { audit, verifyAuditChain } from '../audit.ts';
import type { Ctx } from '../context.ts';
import { getSettingNum } from '../db.ts';
import { parse } from '../http.ts';
import { allUnits, computeAlerts, purgeExpiredPhi } from '../services.ts';

function periodStart(period: string): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  if (period === 'week') d.setDate(d.getDate() - 6);
  if (period === 'month') d.setDate(d.getDate() - 29);
  return d.getTime();
}

/** Quote a CSV cell and defuse spreadsheet formula injection. */
function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

function sendCsv(res: Response, filename: string, header: string[], rows: unknown[][]) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send([header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n'));
}

const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : '');

export function supervisorRouter(ctx: Ctx) {
  const r = Router();
  const { db } = ctx;
  r.use(requireAuth, requirePerm('view_reports'));

  r.get('/dashboard', (req, res) => {
    const period = String(req.query.period ?? 'today');
    const from = periodStart(period);
    const now = Date.now();
    const incidents = db
      .prepare(
        `SELECT id, priority, call_type, call_received_at, first_dispatch_at, first_on_scene_at FROM incidents
         WHERE status != 'draft' AND call_received_at >= ?`,
      )
      .all(from) as {
      id: number;
      priority: number | null;
      call_type: string | null;
      call_received_at: number;
      first_dispatch_at: number | null;
      first_on_scene_at: number | null;
    }[];
    const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
    const c2d = incidents.filter((i) => i.first_dispatch_at).map((i) => (i.first_dispatch_at! - i.call_received_at) / 1000);
    const resp = incidents.filter((i) => i.first_on_scene_at).map((i) => (i.first_on_scene_at! - i.call_received_at) / 1000);

    const days: string[] = [];
    for (let t = from; t <= now; t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
    const responseByPriority = [1, 2, 3, 4].map((p) => {
      const ofP = incidents.filter((i) => i.priority === p && i.first_on_scene_at);
      return {
        priority: p,
        count: ofP.length,
        avgSeconds: avg(ofP.map((i) => (i.first_on_scene_at! - i.call_received_at) / 1000)),
      };
    });
    const volumeByHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, EMS: 0, FIRE: 0, OTHER: 0 }));
    for (const i of incidents) {
      const h = new Date(i.call_received_at).getHours();
      const t = (i.call_type ?? 'OTHER') as 'EMS' | 'FIRE' | 'OTHER';
      volumeByHour[h][t in volumeByHour[h] ? t : 'OTHER']++;
    }

    const assignments = db
      .prepare('SELECT unit_id, assigned_at, cleared_at FROM assignments WHERE COALESCE(cleared_at, ?) >= ?')
      .all(now, from) as { unit_id: number; assigned_at: number; cleared_at: number | null }[];
    const units = allUnits(ctx);
    const utilization = units.map((u) => {
      const mine = assignments.filter((a) => a.unit_id === u.id);
      const busy = mine.reduce((s, a) => s + ((a.cleared_at ?? now) - Math.max(a.assigned_at, from)), 0);
      return { unitId: u.id, name: u.name, calls: mine.filter((a) => a.assigned_at >= from).length, busySeconds: Math.round(busy / 1000) };
    });

    const onShift = db.prepare('SELECT COUNT(DISTINCT unit_id) AS n FROM crew_shifts WHERE ended_at IS NULL').get() as { n: number };
    const gps = units.filter((u) => u.position_at && now - u.position_at < 10 * 60_000).length;
    const active = db.prepare("SELECT COUNT(*) AS n FROM incidents WHERE status IN ('pending','active')").get() as { n: number };

    res.json({
      period,
      tiles: {
        calls: incidents.length,
        avgCallToDispatch: avg(c2d),
        avgResponse: avg(resp),
        activeIncidents: active.n,
        unitsAvailable: units.filter((u) => u.status === 'AVAIL').length,
        unitsTotal: units.length,
      },
      responseTarget: getSettingNum(db, 'response_target_seconds'),
      retentionDays: getSettingNum(db, 'retention_days'),
      alerts: computeAlerts(ctx),
      responseByPriority,
      volumeByHour,
      utilization,
      system: {
        primary: 'Online',
        backup: 'Not configured',
        liveClients: ctx.bus.clientCount,
        unitsReportingGps: gps,
        unitsOnShift: onShift.n,
        offlineMode: 'Not active',
      },
    });
  });

  r.get('/audit', (req, res) => {
    const q = parse(
      z.object({
        q: z.string().max(100).optional(),
        incident: z.string().max(20).optional(),
        user: z.string().max(64).optional(),
        from: z.coerce.number().optional(),
        to: z.coerce.number().optional(),
      }),
      req.query,
    );
    const where: string[] = [];
    const vals: (string | number)[] = [];
    if (q.q) {
      where.push('a.action LIKE ?');
      vals.push(`%${q.q}%`);
    }
    if (q.user) {
      where.push('a.username LIKE ?');
      vals.push(`%${q.user}%`);
    }
    if (q.incident) {
      where.push('i.number LIKE ?');
      vals.push(`%${q.incident}%`);
    }
    if (q.from) {
      where.push('a.ts >= ?');
      vals.push(q.from);
    }
    if (q.to) {
      where.push('a.ts <= ?');
      vals.push(q.to);
    }
    const rows = db
      .prepare(
        `SELECT a.id, a.ts, a.username, a.role, a.action, a.detail, a.ip, i.number AS incident_number, a.incident_id
         FROM audit_log a LEFT JOIN incidents i ON i.id = a.incident_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.id DESC LIMIT 500`,
      )
      .all(...vals);
    audit(db, actorFrom(req), 'Searched audit log', { detail: JSON.stringify(q).slice(0, 200) });
    res.json(rows);
  });

  r.get('/audit/verify', (req, res) => {
    const result = verifyAuditChain(db);
    audit(db, actorFrom(req), `Verified audit log integrity: ${result.ok ? 'intact' : 'BROKEN at ' + result.brokenAtId}`);
    res.json(result);
  });

  r.get('/export/response-times.csv', (req, res) => {
    const from = periodStart(String(req.query.period ?? 'month'));
    const rows = db
      .prepare(
        `SELECT number, priority, call_type, nature, call_received_at, created_at, first_dispatch_at, first_on_scene_at, closed_at
         FROM incidents WHERE status != 'draft' AND call_received_at >= ? ORDER BY call_received_at`,
      )
      .all(from) as {
      number: string;
      priority: number;
      call_type: string;
      nature: string;
      call_received_at: number;
      created_at: number | null;
      first_dispatch_at: number | null;
      first_on_scene_at: number | null;
      closed_at: number | null;
    }[];
    audit(db, actorFrom(req), 'Exported response times (no patient data)');
    const secs = (a: number | null, b: number) => (a ? Math.round((a - b) / 1000) : '');
    sendCsv(
      res,
      'response-times.csv',
      ['incident', 'priority', 'call_type', 'nature', 'call_received', 'created', 'first_dispatch', 'first_on_scene', 'closed', 'call_to_dispatch_s', 'response_s'],
      rows.map((r) => [
        r.number,
        r.priority ? `P${r.priority}` : '',
        r.call_type,
        r.nature,
        iso(r.call_received_at),
        iso(r.created_at),
        iso(r.first_dispatch_at),
        iso(r.first_on_scene_at),
        iso(r.closed_at),
        secs(r.first_dispatch_at, r.call_received_at),
        secs(r.first_on_scene_at, r.call_received_at),
      ]),
    );
  });

  r.get('/export/incidents.csv', (req, res) => {
    const from = periodStart(String(req.query.period ?? 'month'));
    const rows = db
      .prepare(
        `SELECT i.number, i.status, i.priority, i.nature, u.name AS unit, a.assigned_at, a.acknowledged_at, a.enroute_at,
                a.on_scene_at, a.transporting_at, a.at_hospital_at, a.cleared_at
         FROM incidents i LEFT JOIN assignments a ON a.incident_id = i.id LEFT JOIN units u ON u.id = a.unit_id
         WHERE i.status != 'draft' AND i.call_received_at >= ? ORDER BY i.call_received_at, a.assigned_at`,
      )
      .all(from) as Record<string, string | number | null>[];
    audit(db, actorFrom(req), 'Exported incident report (no patient data)');
    sendCsv(
      res,
      'incident-report.csv',
      ['incident', 'status', 'priority', 'nature', 'unit', 'assigned', 'acknowledged', 'en_route', 'on_scene', 'transporting', 'at_hospital', 'cleared'],
      rows.map((r) => [
        r.number,
        r.status,
        r.priority ? `P${r.priority}` : '',
        r.nature,
        r.unit,
        ...['assigned_at', 'acknowledged_at', 'enroute_at', 'on_scene_at', 'transporting_at', 'at_hospital_at', 'cleared_at'].map((k) =>
          iso(r[k] as number | null),
        ),
      ]),
    );
  });

  r.post('/retention/run', requirePerm('change_settings'), (req, res) => {
    const n = purgeExpiredPhi(ctx, actorFrom(req));
    res.json({ purged: n });
  });

  return r;
}
