import type { Response } from 'express';
import type { SessionInfo } from './context.ts';

/**
 * Server-sent events used to tell screens to refresh. Messages carry only a
 * type and an id, never patient or caller data. Clients refetch through the
 * normal, permission-checked and audited API.
 *
 * The one exception is in-app voice calls ("call" events), which carry the
 * call setup messages (WebRTC SDP and ICE candidates). Those contain network
 * addresses but no patient data, and are only sent to the two parties.
 */
export interface BusEvent {
  type: 'incident' | 'unit' | 'hospital' | 'settings' | 'session-ended' | 'call';
  id?: number;
  /** For incident events: units involved, so responders get only their own. */
  unitIds?: number[];
  /** Dispatch is trying to reach this unit (MDT alert). */
  ping?: boolean;
  // --- call events only ---
  callId?: string;
  action?: 'ringing' | 'answered' | 'taken' | 'signal' | 'ended';
  from?: { name: string; unitName: string | null };
  signal?: unknown;
  reason?: string;
}

interface Client {
  res: Response;
  session: SessionInfo;
}

export class EventBus {
  #clients = new Set<Client>();
  #closeListeners: ((tokenHash: string) => void)[] = [];

  get clientCount() {
    return this.#clients.size;
  }

  add(res: Response, session: SessionInfo) {
    const client = { res, session };
    this.#clients.add(client);
    res.on('close', () => {
      this.#clients.delete(client);
      if (!this.isConnected(session.tokenHash)) this.#closeListeners.forEach((l) => l(session.tokenHash));
    });
  }

  /** Called when a session's last live connection closes. */
  onDisconnect(fn: (tokenHash: string) => void) {
    this.#closeListeners.push(fn);
  }

  isConnected(tokenHash: string): boolean {
    for (const c of this.#clients) if (c.session.tokenHash === tokenHash) return true;
    return false;
  }

  /** Sessions with at least one live connection that match the predicate (deduplicated). */
  connectedSessions(pred: (s: SessionInfo) => boolean): SessionInfo[] {
    const seen = new Map<string, SessionInfo>();
    for (const c of this.#clients) if (pred(c.session)) seen.set(c.session.tokenHash, c.session);
    return [...seen.values()];
  }

  publish(evt: BusEvent) {
    const payload = `data: ${JSON.stringify(evt)}\n\n`;
    for (const c of this.#clients) {
      if (!this.#visibleTo(evt, c.session)) continue;
      c.res.write(payload);
    }
  }

  /** Deliver only to specific sessions (used for call signalling). */
  sendTo(tokenHashes: string[], evt: BusEvent) {
    const payload = `data: ${JSON.stringify(evt)}\n\n`;
    for (const c of this.#clients) if (tokenHashes.includes(c.session.tokenHash)) c.res.write(payload);
  }

  /** Close streams belonging to a session (logout, expiry). */
  endSession(tokenHash: string) {
    for (const c of this.#clients) {
      if (c.session.tokenHash === tokenHash) {
        c.res.write(`data: ${JSON.stringify({ type: 'session-ended' })}\n\n`);
        c.res.end();
        this.#clients.delete(c);
      }
    }
    this.#closeListeners.forEach((l) => l(tokenHash));
  }

  heartbeat() {
    for (const c of this.#clients) c.res.write(': ping\n\n');
  }

  #visibleTo(evt: BusEvent, s: SessionInfo): boolean {
    if (evt.type === 'call') return false; // calls only go out through sendTo
    if (s.role !== 'responder') return true;
    if (evt.type === 'incident') return s.unitId !== null && (evt.unitIds ?? []).includes(s.unitId);
    if (evt.type === 'unit') return evt.id === s.unitId;
    return evt.type === 'hospital';
  }
}
