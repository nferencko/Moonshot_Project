import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { hashPassword } from '../src/crypto.ts';
import { openDb } from '../src/db.ts';
import webpush from 'web-push';

export const PASSWORD = 'Test-Password-123!';

export async function startTestServer() {
  const cfg = loadConfig({
    env: 'test',
    dbPath: ':memory:',
    phiKey: crypto.randomBytes(32),
    indexKey: crypto.randomBytes(32),
    clientDist: '/nonexistent',
    mfaRequiredRoles: [],
    loginRateLimit: 1000,
    vapid: { ...webpush.generateVAPIDKeys(), subject: 'mailto:test@example.invalid' },
  });
  const db = openDb(':memory:');
  const now = Date.now();
  db.prepare("INSERT INTO stations (number, name, phone, lat, lng) VALUES (1, 'S1', '+15550001', 47.6, -122.33)").run();
  db.prepare("INSERT INTO stations (number, name, phone, lat, lng) VALUES (2, 'S2', '+15550002', 47.65, -122.30)").run();
  const units: [string, string, number][] = [
    ['Medic 1', 'ALS', 1],
    ['Medic 2', 'BLS', 2],
    ['Engine 1', 'ENGINE', 1],
    ['Supervisor 1', 'SUPERVISOR', 1],
  ];
  for (const [n, k, s] of units) {
    db.prepare("INSERT INTO units (name, kind, station_id, radio_channel, status, status_at) VALUES (?, ?, ?, 'Ch 1', 'AVAIL', ?)").run(n, k, s, now);
  }
  db.prepare("INSERT INTO hospitals (name, capabilities, status, status_since, lat, lng) VALUES ('General', 'Trauma', 'OPEN', ?, 47.61, -122.32)").run(now);
  const hash = hashPassword(PASSWORD);
  const users: [string, string[]][] = [
    ['calltaker', ['call_taker']],
    ['dispatcher', ['dispatcher']],
    ['supervisor', ['supervisor', 'dispatcher']],
    ['medic1', ['responder']],
    ['medic2', ['responder']],
  ];
  for (const [u, roles] of users) {
    db.prepare('INSERT INTO users (username, display_name, password_hash, roles, created_at) VALUES (?, ?, ?, ?, ?)').run(
      u,
      u.toUpperCase(),
      hash,
      JSON.stringify(roles),
      now,
    );
  }
  const { app, ctx } = createApp(cfg, db);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    db,
    ctx,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Minimal cookie-keeping API client. */
export class Client {
  cookie = '';
  csrf = '';
  base: string;
  constructor(base: string) {
    this.base = base;
  }

  async req(method: string, path: string, body?: unknown, opts: { csrf?: boolean } = {}) {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.cookie = this.cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (opts.csrf !== false && this.csrf) headers['x-csrf-token'] = this.csrf;
    const res = await fetch(this.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.getSetCookie();
    for (const c of set) {
      const [pair] = c.split(';');
      if (pair.endsWith('=')) this.cookie = '';
      else this.cookie = pair;
    }
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: res.status, data, headers: res.headers };
  }

  async login(username: string, role: string, extra: Record<string, unknown> = {}) {
    const r = await this.req('POST', '/api/auth/login', { username, password: PASSWORD, role, ...extra });
    if (r.status !== 200) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.data)}`);
    const me = await this.req('GET', '/api/auth/me');
    this.csrf = me.data.csrfToken;
    return me.data;
  }
}
