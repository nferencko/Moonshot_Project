import { Router } from 'express';
import webpush from 'web-push';
import { z } from 'zod';
import { actorFrom, requireAuth } from './auth.ts';
import { audit } from './audit.ts';
import type { Config } from './config.ts';
import type { FieldCipher } from './crypto.ts';
import type { DB } from './db.ts';
import { HttpError, parse } from './http.ts';
import { can, isRole, type Role } from './rbac.ts';

/**
 * Web Push notifications, so a phone rings or buzzes for a new dispatch or an
 * incoming call even when the app is closed.
 *
 * Messages travel through the browser vendor's push service (Google, Apple,
 * Mozilla, Microsoft). They are end-to-end encrypted for the device (RFC 8291),
 * so the push service cannot read them, but as a second layer the payload
 * never contains patient, caller or address details: only "P1 dispatch, open
 * the app" style text. The app then loads details through the normal,
 * permission-checked API.
 */

export interface PushPayload {
  kind: 'dispatch' | 'ping' | 'call' | 'cancel' | 'emergency';
  title?: string;
  body?: string;
  /** Notifications with the same tag replace each other; 'cancel' closes them. */
  tag: string;
  url?: string;
}

interface Target {
  token_hash: string;
  role: string;
  unit_id: number | null;
  mfa_pending: number;
}

// Push services browsers actually use. Refusing anything else stops the
// subscribe endpoint from being used to make this server send requests to
// arbitrary URLs (server-side request forgery).
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

export function isAllowedPushEndpoint(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

type Sender = (sub: webpush.PushSubscription, payload: string) => Promise<unknown>;

export class PushService {
  readonly enabled: boolean;
  readonly publicKey: string | null;
  #db: DB;
  #cipher: FieldCipher;
  /** Swappable for tests. */
  sender: Sender;

  constructor(cfg: Config, db: DB, cipher: FieldCipher) {
    this.#db = db;
    this.#cipher = cipher;
    this.enabled = !!cfg.vapid;
    this.publicKey = cfg.vapid?.publicKey ?? null;
    const opts = cfg.vapid
      ? { vapidDetails: { subject: cfg.vapid.subject, publicKey: cfg.vapid.publicKey, privateKey: cfg.vapid.privateKey }, TTL: 60 }
      : {};
    this.sender = (sub, payload) => webpush.sendNotification(sub, payload, { ...opts, urgency: 'high' });
  }

  /** Signed-in sessions that have notifications turned on and match the predicate. */
  subscribedSessions(pred: (t: { role: Role; unitId: number | null }) => boolean): string[] {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT s.token_hash, s.role, s.unit_id, s.mfa_pending FROM push_subscriptions p
         JOIN sessions s ON s.token_hash = p.token_hash WHERE s.expires_at > ?`,
      )
      .all(Date.now()) as unknown as Target[];
    return rows
      .filter((r) => r.mfa_pending === 0 && isRole(r.role) && pred({ role: r.role, unitId: r.unit_id }))
      .map((r) => r.token_hash);
  }

  /** Sends to every device of the given sessions. Never throws; dead subscriptions are removed. */
  async sendToSessions(tokenHashes: string[], payload: PushPayload) {
    if (!this.enabled || !tokenHashes.length) return;
    const placeholders = tokenHashes.map(() => '?').join(',');
    const subs = this.#db
      .prepare(`SELECT id, endpoint_enc, keys_enc FROM push_subscriptions WHERE token_hash IN (${placeholders})`)
      .all(...tokenHashes) as { id: number; endpoint_enc: string; keys_enc: string }[];
    const body = JSON.stringify(payload);
    await Promise.all(
      subs.map(async (s) => {
        try {
          const endpoint = this.#cipher.decrypt(s.endpoint_enc, 'push.endpoint')!;
          const keys = this.#cipher.decryptJson<{ p256dh: string; auth: string }>(s.keys_enc, 'push.keys')!;
          await this.sender({ endpoint, keys }, body);
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) this.#db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
          else console.warn(`[push] send failed (${status ?? 'network'})`);
        }
      }),
    );
  }

  toUnit(unitId: number, payload: PushPayload) {
    return this.sendToSessions(this.subscribedSessions((t) => t.role === 'responder' && t.unitId === unitId), payload);
  }

  toDispatchers(payload: PushPayload) {
    return this.sendToSessions(this.subscribedSessions((t) => can(t.role, 'assign_units')), payload);
  }
}

export function pushRouter(db: DB, cipher: FieldCipher, push: PushService) {
  const r = Router();
  r.use(requireAuth);

  r.get('/key', (_req, res) => {
    res.json({ enabled: push.enabled, publicKey: push.publicKey });
  });

  r.post('/subscribe', (req, res) => {
    if (!push.enabled) throw new HttpError(503, 'Notifications are not set up on this server.');
    const body = parse(
      z.object({
        endpoint: z.string().url().max(1000),
        keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }),
      }),
      req.body,
    );
    if (!isAllowedPushEndpoint(body.endpoint)) throw new HttpError(400, 'Unsupported push service.');
    const s = req.session!;
    const idx = cipher.blindIndex(body.endpoint, 'push.endpoint');
    // The same device signing in again moves its subscription to the new session.
    db.prepare(
      `INSERT INTO push_subscriptions (endpoint_idx, endpoint_enc, keys_enc, token_hash, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint_idx) DO UPDATE SET token_hash = excluded.token_hash, user_id = excluded.user_id, keys_enc = excluded.keys_enc`,
    ).run(idx, cipher.encrypt(body.endpoint, 'push.endpoint'), cipher.encryptJson(body.keys, 'push.keys'), s.tokenHash, s.userId, Date.now());
    audit(db, actorFrom(req), 'Turned on notifications for this device');
    res.json({ ok: true });
  });

  r.post('/unsubscribe', (req, res) => {
    db.prepare('DELETE FROM push_subscriptions WHERE token_hash = ?').run(req.session!.tokenHash);
    audit(db, actorFrom(req), 'Turned off notifications for this device');
    res.json({ ok: true });
  });

  r.post('/test', async (req, res) => {
    await push.sendToSessions([req.session!.tokenHash], {
      kind: 'ping',
      title: 'Test notification',
      body: 'Notifications are working on this device.',
      tag: 'test',
    });
    res.json({ ok: true });
  });

  return r;
}
