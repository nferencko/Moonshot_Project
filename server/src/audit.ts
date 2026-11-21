import { sha256 } from './crypto.ts';
import type { DB } from './db.ts';

export interface Actor {
  userId: number | null;
  username: string | null;
  role: string | null;
  ip: string | null;
}

export const SYSTEM_ACTOR: Actor = { userId: null, username: 'system', role: 'system', ip: null };

interface AuditRow {
  id: number;
  ts: number;
  user_id: number | null;
  username: string | null;
  role: string | null;
  action: string;
  incident_id: number | null;
  detail: string | null;
  ip: string | null;
  prev_hash: string;
  hash: string;
}

const GENESIS = '0'.repeat(64);

function rowHash(r: Omit<AuditRow, 'id' | 'hash'>): string {
  return sha256(
    JSON.stringify([r.prev_hash, r.ts, r.user_id, r.username, r.role, r.action, r.incident_id, r.detail, r.ip]),
  );
}

/**
 * Append an audit entry. Callers must never put PHI in `action` or `detail`;
 * describe what was touched ("Viewed patient details"), not the content.
 */
export function audit(db: DB, actor: Actor, action: string, opts: { incidentId?: number | null; detail?: string } = {}) {
  const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as { hash: string } | undefined;
  const row = {
    ts: Date.now(),
    user_id: actor.userId,
    username: actor.username,
    role: actor.role,
    action,
    incident_id: opts.incidentId ?? null,
    detail: opts.detail ?? null,
    ip: actor.ip,
    prev_hash: last?.hash ?? GENESIS,
  };
  const hash = rowHash(row);
  db.prepare(
    `INSERT INTO audit_log (ts, user_id, username, role, action, incident_id, detail, ip, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.ts, row.user_id, row.username, row.role, row.action, row.incident_id, row.detail, row.ip, row.prev_hash, hash);
}

// Recent "viewed" entries, so a screen that refreshes every few seconds does
// not write thousands of identical rows. The first view in each window is
// always recorded.
const recentViews = new Map<string, number>();
const VIEW_WINDOW_MS = 5 * 60 * 1000;

export function auditView(db: DB, actor: Actor, action: string, incidentId: number) {
  const key = `${actor.userId}|${actor.role}|${incidentId}|${action}`;
  const now = Date.now();
  const last = recentViews.get(key);
  if (last && now - last < VIEW_WINDOW_MS) return;
  recentViews.set(key, now);
  if (recentViews.size > 10_000) {
    for (const [k, t] of recentViews) if (now - t > VIEW_WINDOW_MS) recentViews.delete(k);
  }
  audit(db, actor, action, { incidentId });
}

export function verifyAuditChain(db: DB): { ok: boolean; checked: number; brokenAtId?: number } {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all() as unknown as AuditRow[];
  let prev = GENESIS;
  for (const r of rows) {
    if (r.prev_hash !== prev || rowHash(r) !== r.hash) {
      return { ok: false, checked: rows.length, brokenAtId: r.id };
    }
    prev = r.hash;
  }
  return { ok: true, checked: rows.length };
}
