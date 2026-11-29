import { Router, type Request } from 'express';
import { z } from 'zod';
import { actorFrom, requireAuth } from './auth.ts';
import { audit, type Actor } from './audit.ts';
import type { Ctx, SessionInfo } from './context.ts';
import { randomToken } from './crypto.ts';
import { HttpError, forbidden, parse } from './http.ts';
import { can } from './rbac.ts';
import { addEvent, getUnit, publishIncident } from './services.ts';

/**
 * In-app voice calls between responders and dispatch (WebRTC).
 *
 * The server only relays call setup messages between the two browsers. Audio
 * flows directly between them and WebRTC always encrypts it (DTLS-SRTP), so
 * the server never sees or stores it. Nothing is recorded.
 *
 * A responder "calls dispatch": every signed-in dispatcher/supervisor with the
 * console open rings, and the first to answer takes it. A dispatcher can also
 * call a unit: every signed-in device on that unit rings.
 */

const RING_TIMEOUT_MS = 60_000; // long enough for a closed app to be woken by a notification
const MAX_CALL_MS = 2 * 3_600_000;

interface Call {
  id: string;
  callerToken: string;
  callerActor: Actor;
  callerName: string;
  /** The unit involved (the caller's unit, or the unit being called). */
  unitId: number;
  unitName: string;
  target: 'dispatch' | 'unit';
  ringing: string[]; // sessions currently ringing
  answeredToken: string | null;
  answeredActor: Actor | null;
  createdAt: number;
  answeredAt: number | null;
  timer: NodeJS.Timeout;
}

const fmt = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function callsRouter(ctx: Ctx) {
  const r = Router();
  const { db, bus } = ctx;
  const calls = new Map<string, Call>();
  r.use(requireAuth);

  function canAnswerDispatch(s: SessionInfo) {
    return can(s.role, 'assign_units') && s.mfaPending === 0;
  }

  /** Records the call on the unit's current incident (if any) and in the audit log. */
  function record(call: Call, outcome: 'completed' | 'missed' | 'declined', actor: Actor) {
    const unit = getUnit(ctx, call.unitId);
    const duration = call.answeredAt ? fmt(Date.now() - call.answeredAt) : null;
    const who = call.target === 'dispatch' ? `${call.unitName} → dispatch` : `dispatch → ${call.unitName}`;
    const text =
      outcome === 'completed' ? `In-app call ${who} (${duration})` : outcome === 'missed' ? `Missed in-app call ${who}` : `Declined in-app call ${who}`;
    if (unit.incident_id) {
      addEvent(ctx, unit.incident_id, 'voice_call', {
        unitId: unit.id,
        userId: actor.userId,
        meta: { outcome, direction: call.target, duration, by: call.answeredActor?.username ?? actor.username },
      });
      publishIncident(ctx, unit.incident_id);
    }
    audit(db, actor, text, { incidentId: unit.incident_id });
  }

  function end(call: Call, reason: string, actor: Actor, outcome: 'completed' | 'missed' | 'declined') {
    if (!calls.has(call.id)) return;
    calls.delete(call.id);
    clearTimeout(call.timer);
    const parties = [call.callerToken, ...(call.answeredToken ? [call.answeredToken] : call.ringing)];
    bus.sendTo(parties, { type: 'call', callId: call.id, action: 'ended', reason });
    // Replace (not silently remove) the ringing notification: iOS revokes push for silent pushes.
    void ctx.push.sendToSessions(call.answeredToken ? [] : call.ringing, {
      kind: 'cancel',
      tag: `call-${call.id}`,
      title: 'Missed call', // only unanswered calls reach here: answered ones send to nobody
      body: call.target === 'dispatch' ? `From ${call.unitName}` : `From dispatch (${call.callerName})`,
    });
    record(call, outcome, actor);
  }

  function findCall(req: Request): { call: Call; me: string } {
    const call = calls.get(String(req.params.id));
    const me = req.session!.tokenHash;
    // Same response whether the call doesn't exist or isn't yours.
    if (!call || (call.callerToken !== me && call.answeredToken !== me && !call.ringing.includes(me))) {
      throw new HttpError(404, 'That call has ended.');
    }
    return { call, me };
  }

  // A device that closes or signs out ends any call it is on.
  bus.onDisconnect((token) => {
    for (const call of [...calls.values()]) {
      if (call.callerToken === token || call.answeredToken === token) {
        end(call, 'disconnected', call.callerToken === token ? call.callerActor : call.answeredActor ?? call.callerActor, call.answeredAt ? 'completed' : 'missed');
      } else if (call.ringing.includes(token)) {
        call.ringing = call.ringing.filter((t) => t !== token);
        if (!call.ringing.length && !call.answeredToken) end(call, 'no-answer', call.callerActor, 'missed');
      }
    }
  });

  /** Devices with the app open (live connection) plus devices with notifications on. */
  function ringTargets(live: (s: SessionInfo) => boolean, pushed: Parameters<typeof ctx.push.subscribedSessions>[0]): string[] {
    const set = new Set(bus.connectedSessions(live).map((x) => x.tokenHash));
    for (const t of ctx.push.subscribedSessions(pushed)) set.add(t);
    return [...set];
  }

  // An app opened from a call notification asks whether it is still ringing.
  r.get('/pending', (req, res) => {
    const me = req.session!.tokenHash;
    const ringing = [...calls.values()].filter((c) => !c.answeredToken && c.ringing.includes(me));
    res.json(
      ringing.map((c) => ({
        callId: c.id,
        from: { name: c.callerName, unitName: c.target === 'dispatch' ? c.unitName : null },
      })),
    );
  });

  r.get('/config', (_req, res) => {
    res.json({ iceServers: ctx.cfg.iceServers });
  });

  r.post('/', (req, res) => {
    const s = req.session!;
    const body = parse(z.object({ target: z.enum(['dispatch', 'unit']), unitId: z.number().int().positive().optional() }), req.body);
    for (const c of calls.values()) {
      if (c.callerToken === s.tokenHash || c.answeredToken === s.tokenHash) throw new HttpError(409, 'You are already on a call.');
    }

    let unitId: number;
    let ringing: string[];
    if (body.target === 'dispatch') {
      if (s.role !== 'responder' || !s.unitId) throw forbidden();
      unitId = s.unitId;
      ringing = ringTargets(canAnswerDispatch, (t) => can(t.role, 'assign_units'));
      if (!ringing.length) throw new HttpError(409, 'No dispatcher has the console open right now. Use the phone number or radio.');
    } else {
      if (!can(s.role, 'assign_units')) throw forbidden();
      if (!body.unitId) throw new HttpError(400, 'Choose a unit.');
      unitId = body.unitId;
      ringing = ringTargets(
        (x) => x.role === 'responder' && x.unitId === unitId && x.mfaPending === 0,
        (t) => t.role === 'responder' && t.unitId === unitId,
      );
      if (!ringing.length) throw new HttpError(409, 'Nobody on that unit has the app open. Try radio or their phones.');
    }
    const unit = getUnit(ctx, unitId);
    const id = randomToken(12);
    const call: Call = {
      id,
      callerToken: s.tokenHash,
      callerActor: actorFrom(req),
      callerName: s.displayName,
      unitId,
      unitName: unit.name,
      target: body.target,
      ringing: ringing.filter((t) => t !== s.tokenHash),
      answeredToken: null,
      answeredActor: null,
      createdAt: Date.now(),
      answeredAt: null,
      timer: setTimeout(() => {
        const c = calls.get(id);
        if (c && !c.answeredToken) end(c, 'no-answer', c.callerActor, 'missed');
      }, RING_TIMEOUT_MS),
    };
    calls.set(id, call);
    bus.sendTo(call.ringing, {
      type: 'call',
      callId: id,
      action: 'ringing',
      from: { name: s.displayName, unitName: body.target === 'dispatch' ? unit.name : null },
    });
    // Also ring phones whose app is closed or in the background.
    const who = body.target === 'dispatch' ? unit.name : `Dispatch (${s.displayName})`;
    void ctx.push.sendToSessions(call.ringing, {
      kind: 'call',
      title: `Incoming call: ${who}`,
      body: 'Tap to open the app and answer.',
      tag: `call-${id}`,
      url: body.target === 'dispatch' ? '/console' : '/responder',
    });
    res.json({ callId: id, ringing: call.ringing.length });
  });

  r.post('/:id/answer', (req, res) => {
    const { call, me } = findCall(req);
    if (call.answeredToken) throw new HttpError(409, 'Someone else already answered.');
    if (!call.ringing.includes(me)) throw forbidden();
    call.answeredToken = me;
    call.answeredActor = actorFrom(req);
    call.answeredAt = Date.now();
    clearTimeout(call.timer);
    call.timer = setTimeout(() => calls.has(call.id) && end(call, 'time-limit', call.callerActor, 'completed'), MAX_CALL_MS);
    const others = call.ringing.filter((t) => t !== me);
    call.ringing = [];
    bus.sendTo(others, { type: 'call', callId: call.id, action: 'taken' });
    // The answering device clears its own notification; others get a quiet replacement.
    void ctx.push.sendToSessions(others, { kind: 'cancel', tag: `call-${call.id}`, title: 'Call answered', body: `Answered by ${req.session!.displayName}` });
    bus.sendTo([call.callerToken], { type: 'call', callId: call.id, action: 'answered', from: { name: req.session!.displayName, unitName: null } });
    audit(db, actorFrom(req), `Answered in-app call (${call.unitName})`, { incidentId: getUnit(ctx, call.unitId).incident_id });
    res.json({ ok: true, peer: { name: call.callerName, unitName: call.target === 'dispatch' ? call.unitName : null } });
  });

  // Relays WebRTC offer / answer / ICE candidates to the other party.
  r.post('/:id/signal', (req, res) => {
    const { call, me } = findCall(req);
    const body = parse(z.object({ kind: z.enum(['offer', 'answer', 'ice']), payload: z.unknown() }), req.body);
    if (JSON.stringify(body.payload ?? null).length > 20_000) throw new HttpError(413, 'Signal too large.');
    if (!call.answeredToken) throw new HttpError(409, 'The call has not been answered yet.');
    const other = me === call.callerToken ? call.answeredToken : call.callerToken;
    bus.sendTo([other], { type: 'call', callId: call.id, action: 'signal', signal: body });
    res.json({ ok: true });
  });

  r.post('/:id/hangup', (req, res) => {
    const { call, me } = findCall(req);
    const actor = actorFrom(req);
    if (call.answeredToken || me === call.callerToken) {
      end(call, 'hangup', actor, call.answeredAt ? 'completed' : 'missed');
    } else {
      // A ringing device declining. For a unit call that ends it; for dispatch, others keep ringing.
      call.ringing = call.ringing.filter((t) => t !== me);
      if (!call.ringing.length) end(call, 'declined', actor, 'declined');
    }
    res.json({ ok: true });
  });

  return r;
}
