import type { Response } from 'express';
import type { SessionInfo } from './context.ts';

/**
 * Server-sent events used to tell screens to refresh. Messages carry only a
 * type and an id, never patient or caller data. Clients refetch through the
 * normal, permission-checked and audited API.
 */
export interface BusEvent {
  type: 'incident' | 'unit' | 'hospital' | 'settings' | 'session-ended';
  id?: number;
  /** For incident events: units involved, so responders get only their own. */
  unitIds?: number[];
  /** Dispatch is trying to reach this unit (MDT alert). */
  ping?: boolean;
}

interface Client {
  res: Response;
  session: SessionInfo;
}

export class EventBus {
  #clients = new Set<Client>();

  get clientCount() {
    return this.#clients.size;
  }

  add(res: Response, session: SessionInfo) {
    const client = { res, session };
    this.#clients.add(client);
    res.on('close', () => this.#clients.delete(client));
  }

  publish(evt: BusEvent) {
    const payload = `data: ${JSON.stringify(evt)}\n\n`;
    for (const c of this.#clients) {
      if (!this.#visibleTo(evt, c.session)) continue;
      c.res.write(payload);
    }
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
  }

  heartbeat() {
    for (const c of this.#clients) c.res.write(': ping\n\n');
  }

  #visibleTo(evt: BusEvent, s: SessionInfo): boolean {
    if (s.role !== 'responder') return true;
    if (evt.type === 'incident') return s.unitId !== null && (evt.unitIds ?? []).includes(s.unitId);
    if (evt.type === 'unit') return evt.id === s.unitId;
    return evt.type === 'hospital';
  }
}
