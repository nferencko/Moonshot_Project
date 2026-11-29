import { Router, type NextFunction, type Request, type Response } from 'express';
import QRCode from 'qrcode';
import { z } from 'zod';
import { audit, type Actor } from './audit.ts';
import type { Ctx, SessionInfo } from './context.ts';
import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  newTotpSecret,
  passwordProblems,
  randomToken,
  safeEqual,
  sha256,
  verifyPassword,
  verifyTotp,
} from './crypto.ts';
import { tx } from './db.ts';
import { HttpError, forbidden, parse } from './http.ts';
import { can, isRole, permissionsFor, ROLES, type Permission, type Role } from './rbac.ts';
import { RateLimiter } from './ratelimit.ts';

const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MINUTES = 15;
const MFA_STEP_MINUTES = 5;

interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  roles: string;
  totp_secret_enc: string | null;
  totp_enabled: number;
  totp_last_step: number | null;
  failed_logins: number;
  locked_until: number | null;
  active: number;
}

interface SessionRow {
  token_hash: string;
  user_id: number;
  role: string;
  unit_id: number | null;
  shift_id: number | null;
  csrf_token: string;
  mfa_pending: number;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  username: string;
  display_name: string;
  active: number;
}

export function cookieName(ctx: Ctx) {
  // The __Host- prefix makes browsers refuse the cookie unless it is Secure,
  // host-only and Path=/. Only possible over HTTPS, so dev uses a plain name.
  return ctx.cfg.env === 'production' ? '__Host-moonshot_sid' : 'moonshot_sid';
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function setSessionCookie(ctx: Ctx, res: Response, token: string, maxAgeMs: number) {
  res.cookie(cookieName(ctx), token, {
    httpOnly: true,
    secure: ctx.cfg.env === 'production',
    sameSite: 'strict',
    path: '/',
    maxAge: maxAgeMs,
  });
}

function clearSessionCookie(ctx: Ctx, res: Response) {
  res.clearCookie(cookieName(ctx), {
    httpOnly: true,
    secure: ctx.cfg.env === 'production',
    sameSite: 'strict',
    path: '/',
  });
}

function idleLimitMs(ctx: Ctx, role: string) {
  return (role === 'responder' ? ctx.cfg.responderIdleMinutes : ctx.cfg.sessionIdleMinutes) * 60_000;
}

export function actorFrom(req: Request): Actor {
  const s = req.session;
  return {
    userId: s?.userId ?? null,
    username: s?.username ?? null,
    role: s?.role ?? null,
    ip: req.ip ?? null,
  };
}

/** Ends a crew shift: wipes the personal phone and takes the unit out of service if nobody else is signed in on it. */
export function endShift(ctx: Ctx, shiftId: number, actor: Actor) {
  const { db } = ctx;
  const shift = db.prepare('SELECT unit_id FROM crew_shifts WHERE id = ? AND ended_at IS NULL').get(shiftId) as
    | { unit_id: number }
    | undefined;
  if (!shift) return;
  db.prepare('UPDATE crew_shifts SET ended_at = ?, personal_phone_enc = NULL WHERE id = ?').run(Date.now(), shiftId);
  const remaining = db
    .prepare('SELECT COUNT(*) AS n FROM crew_shifts WHERE unit_id = ? AND ended_at IS NULL')
    .get(shift.unit_id) as { n: number };
  if (remaining.n === 0) {
    const unit = db.prepare('SELECT status FROM units WHERE id = ?').get(shift.unit_id) as { status: string };
    if (unit.status === 'AVAIL') {
      db.prepare("UPDATE units SET status = 'OOS', status_reason = 'No crew signed in', status_at = ? WHERE id = ?").run(
        Date.now(),
        shift.unit_id,
      );
    }
  }
  audit(db, actor, 'Crew shift ended; personal phone removed', { detail: `unit ${shift.unit_id}` });
  ctx.bus.publish({ type: 'unit', id: shift.unit_id });
}

function destroySession(ctx: Ctx, tokenHash: string, actor: Actor, reason: string) {
  const row = ctx.db.prepare('SELECT shift_id FROM sessions WHERE token_hash = ?').get(tokenHash) as
    | { shift_id: number | null }
    | undefined;
  if (!row) return;
  tx(ctx.db, () => {
    ctx.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    ctx.db.prepare('DELETE FROM push_subscriptions WHERE token_hash = ?').run(tokenHash);
    if (row.shift_id) endShift(ctx, row.shift_id, actor);
    audit(ctx.db, actor, `Signed out (${reason})`);
  });
  ctx.bus.endSession(tokenHash);
}

/** Deletes expired sessions and ends their shifts. Run periodically. */
export function sweepSessions(ctx: Ctx) {
  const now = Date.now();
  const rows = ctx.db.prepare('SELECT s.token_hash, s.role, s.last_seen_at, s.expires_at, s.user_id, u.username FROM sessions s JOIN users u ON u.id = s.user_id').all() as unknown as {
    token_hash: string;
    role: string;
    last_seen_at: number;
    expires_at: number;
    user_id: number;
    username: string;
  }[];
  for (const r of rows) {
    if (r.expires_at <= now || r.last_seen_at + idleLimitMs(ctx, r.role) <= now) {
      destroySession(ctx, r.token_hash, { userId: r.user_id, username: r.username, role: r.role, ip: null }, 'session timed out');
    }
  }
}

/**
 * Loads the session from the cookie. Does not reject anonymous requests; use
 * requireAuth for that. Enforces idle and absolute timeouts and CSRF.
 */
export function sessionMiddleware(ctx: Ctx) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = readCookie(req, cookieName(ctx));
    if (!token || token.length > 100) return next();
    const tokenHash = sha256(token);
    const row = ctx.db
      .prepare(
        `SELECT s.*, u.username, u.display_name, u.active FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as SessionRow | undefined;
    if (!row) {
      clearSessionCookie(ctx, res);
      return next();
    }
    const now = Date.now();
    const actor: Actor = { userId: row.user_id, username: row.username, role: row.role, ip: req.ip ?? null };
    if (!row.active || row.expires_at <= now || row.last_seen_at + idleLimitMs(ctx, row.role) <= now) {
      destroySession(ctx, tokenHash, actor, row.active ? 'session timed out' : 'account disabled');
      clearSessionCookie(ctx, res);
      return next();
    }
    if (!isRole(row.role)) return next();

    // CSRF: every state-changing request must echo the per-session token in a
    // header. A cross-site form or script cannot read it. SameSite=Strict on
    // the cookie is a second layer.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const sent = req.get('x-csrf-token') ?? '';
      if (!safeEqual(sent, row.csrf_token)) {
        res.status(403).json({ error: 'Security check failed. Reload the page and try again.' });
        return;
      }
    }

    // Only count real user activity toward the idle timer. Background polling
    // and live updates do not keep an unattended screen signed in.
    if (req.get('x-user-activity') === '1' || req.method !== 'GET') {
      ctx.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(now, tokenHash);
    }

    req.session = {
      tokenHash,
      userId: row.user_id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      unitId: row.unit_id,
      shiftId: row.shift_id,
      csrfToken: row.csrf_token,
      mfaPending: row.mfa_pending,
      expiresAt: row.expires_at,
    };
    req.actor = actor;
    next();
  };
}

/** Rejects requests that are not fully signed in (including MFA). */
export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.session) {
    res.status(401).json({ error: 'Please sign in.' });
    return;
  }
  if (req.session.mfaPending) {
    res.status(401).json({ error: 'Finish signing in (second factor).', mfaPending: req.session.mfaPending });
    return;
  }
  next();
}

export function requirePerm(...perms: Permission[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const s = req.session;
    if (!s || !perms.every((p) => can(s.role, p))) return next(forbidden());
    next();
  };
}

// ---------------------------------------------------------------------------

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
  role: z.enum(ROLES),
  unitId: z.number().int().positive().optional(),
  crewNames: z.string().trim().max(200).optional(),
  personalPhone: z
    .string()
    .trim()
    .max(32)
    .regex(/^[+0-9 ()\-.]*$/, 'phone may only contain digits, spaces and + ( ) - .')
    .optional(),
});

const shiftSchema = loginSchema.pick({ unitId: true, crewNames: true, personalPhone: true });
type ShiftInput = z.infer<typeof shiftSchema>;

function validateShift(ctx: Ctx, role: Role, input: ShiftInput) {
  if (role !== 'responder') return;
  if (!input.unitId) throw new HttpError(400, 'Choose your unit.');
  if (!input.crewNames) throw new HttpError(400, 'Enter the crew on this unit.');
  const unit = ctx.db.prepare('SELECT id FROM units WHERE id = ?').get(input.unitId);
  if (!unit) throw new HttpError(400, 'Unknown unit.');
}

function startShift(ctx: Ctx, userId: number, input: ShiftInput, actor: Actor): number {
  const { db, cipher } = ctx;
  const now = Date.now();
  const phone = input.personalPhone?.replace(/[^+0-9]/g, '') || null;
  // Signing in again (new device, or after a crash) replaces this person's earlier shift.
  const previous = db.prepare('SELECT id FROM crew_shifts WHERE user_id = ? AND ended_at IS NULL').all(userId) as { id: number }[];
  for (const p of previous) endShift(ctx, p.id, actor);
  const res = db
    .prepare(
      'INSERT INTO crew_shifts (unit_id, user_id, crew_names, personal_phone_enc, started_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(input.unitId!, userId, input.crewNames!, cipher.encrypt(phone, 'crew_shifts.personal_phone'), now);
  const unit = db.prepare('SELECT status FROM units WHERE id = ?').get(input.unitId!) as { status: string };
  if (unit.status === 'OOS') {
    db.prepare("UPDATE units SET status = 'AVAIL', status_reason = NULL, status_at = ?, mdt_last_seen_at = ? WHERE id = ?").run(
      now,
      now,
      input.unitId!,
    );
  }
  audit(db, actor, 'Crew shift started', { detail: `unit ${input.unitId}${phone ? ', personal phone provided' : ''}` });
  ctx.bus.publish({ type: 'unit', id: input.unitId! });
  return Number(res.lastInsertRowid);
}

function createSession(
  ctx: Ctx,
  req: Request,
  res: Response,
  userId: number,
  role: Role,
  opts: { mfaPending: number; unitId?: number | null; shiftId?: number | null },
) {
  const now = Date.now();
  const token = randomToken(32);
  const lifetime = opts.mfaPending === 1 ? MFA_STEP_MINUTES * 60_000 : ctx.cfg.sessionMaxHours * 3_600_000;
  ctx.db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, role, unit_id, shift_id, csrf_token, mfa_pending, created_at, last_seen_at, expires_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sha256(token),
      userId,
      role,
      opts.unitId ?? null,
      opts.shiftId ?? null,
      randomToken(24),
      opts.mfaPending,
      now,
      now,
      now + lifetime,
      req.ip ?? null,
      (req.get('user-agent') ?? '').slice(0, 200),
    );
  setSessionCookie(ctx, res, token, lifetime);
}

function sessionView(ctx: Ctx, s: SessionInfo) {
  const unit = s.unitId
    ? (ctx.db.prepare('SELECT id, name, kind FROM units WHERE id = ?').get(s.unitId) as { id: number; name: string; kind: string })
    : null;
  const user = ctx.db.prepare('SELECT totp_enabled FROM users WHERE id = ?').get(s.userId) as { totp_enabled: number };
  return {
    user: { id: s.userId, username: s.username, displayName: s.displayName },
    role: s.role,
    permissions: permissionsFor(s.role),
    unit,
    csrfToken: s.csrfToken,
    mfaPending: s.mfaPending,
    mfaEnabled: !!user.totp_enabled,
    expiresAt: s.expiresAt,
    idleTimeoutMinutes: s.role === 'responder' ? ctx.cfg.responderIdleMinutes : ctx.cfg.sessionIdleMinutes,
    agencyName: ctx.cfg.agencyName,
    dispatchPhone: ctx.cfg.dispatchPhone,
  };
}

export function authRouter(ctx: Ctx) {
  const r = Router();
  const { db, cipher } = ctx;
  const ipLimiter = new RateLimiter(ctx.cfg.loginRateLimit, 60_000);

  // Public: list of unit names for the responder sign-in dropdown. No PHI.
  r.get('/units', (_req, res) => {
    res.json(db.prepare('SELECT id, name, kind FROM units ORDER BY name').all());
  });

  r.get('/config', (_req, res) => {
    res.json({ agencyName: ctx.cfg.agencyName, mfaRequiredRoles: ctx.cfg.mfaRequiredRoles });
  });

  r.post('/login', (req, res) => {
    if (!ipLimiter.hit(req.ip ?? 'unknown')) {
      throw new HttpError(429, 'Too many sign-in attempts. Wait a minute and try again.');
    }
    const body = parse(loginSchema, req.body);
    const failMsg = `Sign-in failed. Check your username, password and role. After ${MAX_FAILED_LOGINS} failed attempts the account is locked for ${LOCKOUT_MINUTES} minutes.`;
    const anon: Actor = { userId: null, username: body.username, role: body.role, ip: req.ip ?? null };

    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(body.username) as UserRow | undefined;
    if (!user || !user.active) {
      verifyPassword(body.password, DUMMY_PASSWORD_HASH); // same timing as a real check
      audit(db, anon, 'Sign-in failed (unknown or disabled user)');
      throw new HttpError(401, failMsg);
    }
    const now = Date.now();
    if (user.locked_until && user.locked_until > now) {
      audit(db, { ...anon, userId: user.id }, 'Sign-in refused (account locked)');
      throw new HttpError(401, failMsg);
    }
    if (!verifyPassword(body.password, user.password_hash)) {
      const failed = user.failed_logins + 1;
      const lock = failed >= MAX_FAILED_LOGINS ? now + LOCKOUT_MINUTES * 60_000 : null;
      db.prepare('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : failed, lock, user.id);
      audit(db, { ...anon, userId: user.id }, lock ? 'Account locked after failed sign-ins' : 'Sign-in failed (bad password)');
      throw new HttpError(401, failMsg);
    }
    const allowed = JSON.parse(user.roles) as string[];
    if (!allowed.includes(body.role)) {
      audit(db, { ...anon, userId: user.id }, 'Sign-in refused (role not permitted)');
      throw new HttpError(403, 'Your account is not set up for that role. Ask a supervisor.');
    }
    validateShift(ctx, body.role, body);
    db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(user.id);

    // A previous session cookie on this browser is replaced, never reused.
    const old = readCookie(req, cookieName(ctx));
    if (old) destroySession(ctx, sha256(old), { ...anon, userId: user.id }, 'replaced by new sign-in');

    const actor: Actor = { userId: user.id, username: user.username, role: body.role, ip: req.ip ?? null };
    if (user.totp_enabled) {
      createSession(ctx, req, res, user.id, body.role, { mfaPending: 1 });
      audit(db, actor, 'Password accepted; waiting for second factor');
      res.json({ mfaRequired: true });
      return;
    }
    const mustEnrol = ctx.cfg.mfaRequiredRoles.includes(body.role);
    tx(db, () => {
      const shiftId = body.role === 'responder' ? startShift(ctx, user.id, body, actor) : null;
      createSession(ctx, req, res, user.id, body.role, {
        mfaPending: mustEnrol ? 2 : 0,
        unitId: body.role === 'responder' ? body.unitId : null,
        shiftId,
      });
      audit(db, actor, mustEnrol ? 'Signed in; second-factor enrolment required' : 'Signed in');
    });
    res.json({ mfaRequired: false, mfaEnrollmentRequired: mustEnrol });
  });

  // Second step of sign-in.
  r.post('/mfa', (req, res) => {
    const s = req.session;
    if (!s || s.mfaPending !== 1) throw new HttpError(401, 'Sign in first.');
    if (!ipLimiter.hit(req.ip ?? 'unknown')) throw new HttpError(429, 'Too many attempts. Wait a minute.');
    const body = parse(shiftSchema.extend({ code: z.string().trim().max(10) }), req.body);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(s.userId) as unknown as UserRow;
    const secret = cipher.decrypt(user.totp_secret_enc, 'users.totp_secret');
    const step = secret ? verifyTotp(secret, body.code, user.totp_last_step) : null;
    if (step === null) {
      const failed = user.failed_logins + 1;
      const lock = failed >= MAX_FAILED_LOGINS ? Date.now() + LOCKOUT_MINUTES * 60_000 : null;
      db.prepare('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : failed, lock, user.id);
      audit(db, req.actor!, 'Second factor failed');
      if (lock) destroySession(ctx, s.tokenHash, req.actor!, 'account locked');
      throw new HttpError(401, 'That code did not work. Check your authenticator app and try again.');
    }
    validateShift(ctx, s.role, body);
    tx(db, () => {
      db.prepare('UPDATE users SET totp_last_step = ?, failed_logins = 0 WHERE id = ?').run(step, user.id);
      // Issue a fresh session token after the second factor (prevents session fixation).
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(s.tokenHash);
      const shiftId = s.role === 'responder' ? startShift(ctx, user.id, body, req.actor!) : null;
      createSession(ctx, req, res, user.id, s.role, {
        mfaPending: 0,
        unitId: s.role === 'responder' ? body.unitId : null,
        shiftId,
      });
      audit(db, req.actor!, 'Signed in (password + second factor)');
    });
    res.json({ ok: true });
  });

  r.post('/logout', (req, res) => {
    if (req.session) destroySession(ctx, req.session.tokenHash, req.actor!, 'user signed out');
    clearSessionCookie(ctx, res);
    res.json({ ok: true });
  });

  r.get('/me', (req, res) => {
    if (!req.session) {
      res.status(401).json({ error: 'Please sign in.' });
      return;
    }
    res.json(sessionView(ctx, req.session));
  });

  // --- Account security: TOTP enrolment and password change ---------------
  // Reachable while mfaPending = 2 (enrolment required), so not behind requireAuth.

  function requireSignedInOrEnrolling(req: Request) {
    const s = req.session;
    if (!s || s.mfaPending === 1) throw new HttpError(401, 'Please sign in.');
    return s;
  }

  r.post('/mfa/setup', async (req, res) => {
    const s = requireSignedInOrEnrolling(req);
    const user = db.prepare('SELECT username, totp_enabled FROM users WHERE id = ?').get(s.userId) as {
      username: string;
      totp_enabled: number;
    };
    if (user.totp_enabled) throw new HttpError(400, 'Two-step sign-in is already on.');
    const secret = newTotpSecret();
    // Stored encrypted but not enabled until the user proves their app works.
    db.prepare('UPDATE users SET totp_secret_enc = ?, totp_last_step = NULL WHERE id = ?').run(
      cipher.encrypt(secret, 'users.totp_secret'),
      s.userId,
    );
    const issuer = encodeURIComponent(ctx.cfg.agencyName + ' Dispatch');
    const uri = `otpauth://totp/${issuer}:${encodeURIComponent(user.username)}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
    const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
    audit(db, req.actor!, 'Started two-step sign-in setup');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ secret, qr });
  });

  r.post('/mfa/enable', (req, res) => {
    const s = requireSignedInOrEnrolling(req);
    const { code } = parse(z.object({ code: z.string().trim().max(10) }), req.body);
    const user = db.prepare('SELECT totp_secret_enc, totp_enabled FROM users WHERE id = ?').get(s.userId) as {
      totp_secret_enc: string | null;
      totp_enabled: number;
    };
    const secret = cipher.decrypt(user.totp_secret_enc, 'users.totp_secret');
    if (!secret || user.totp_enabled) throw new HttpError(400, 'Start setup first.');
    const step = verifyTotp(secret, code, null);
    if (step === null) throw new HttpError(400, 'That code did not match. Check the time on your phone and try again.');
    db.prepare('UPDATE users SET totp_enabled = 1, totp_last_step = ? WHERE id = ?').run(step, s.userId);
    db.prepare('UPDATE sessions SET mfa_pending = 0 WHERE token_hash = ?').run(s.tokenHash);
    audit(db, req.actor!, 'Two-step sign-in turned on');
    res.json({ ok: true });
  });

  r.post('/password', (req, res) => {
    const s = requireSignedInOrEnrolling(req);
    const body = parse(
      z.object({ current: z.string().min(1).max(256), next: z.string().min(1).max(256) }),
      req.body,
    );
    const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(s.userId) as { password_hash: string };
    if (!verifyPassword(body.current, user.password_hash)) throw new HttpError(400, 'Current password is wrong.');
    const problem = passwordProblems(body.next);
    if (problem) throw new HttpError(400, problem);
    tx(db, () => {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(body.next), s.userId);
      // Sign out every other session for this user.
      const others = db
        .prepare('SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash != ?')
        .all(s.userId, s.tokenHash) as { token_hash: string }[];
      for (const o of others) destroySession(ctx, o.token_hash, req.actor!, 'password changed elsewhere');
      audit(db, req.actor!, 'Password changed');
    });
    res.json({ ok: true });
  });

  return r;
}
