import { useEffect, useRef, useState } from 'react';

export interface LiveEvent {
  type: 'incident' | 'unit' | 'hospital' | 'settings' | 'session-ended' | 'call';
  id?: number;
  unitIds?: number[];
  ping?: boolean;
  callId?: string;
  action?: 'ringing' | 'answered' | 'taken' | 'signal' | 'ended';
  from?: { name: string; unitName: string | null };
  signal?: unknown;
  reason?: string;
}

type Listener = (e: LiveEvent) => void;
const listeners = new Set<Listener>();
let source: EventSource | null = null;
let connected = false;
const statusListeners = new Set<(c: boolean) => void>();

function setConnected(c: boolean) {
  connected = c;
  statusListeners.forEach((l) => l(c));
}

function ensureSource() {
  if (source) return;
  source = new EventSource('/api/stream', { withCredentials: true });
  source.onopen = () => setConnected(true);
  source.onerror = () => setConnected(false);
  source.onmessage = (msg) => {
    let evt: LiveEvent;
    try {
      evt = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (evt.type === 'session-ended') {
      window.location.replace('/sign-in?reason=' + encodeURIComponent('Your session ended.'));
      return;
    }
    listeners.forEach((l) => l(evt));
  };
}

/** Subscribe to live "something changed" notifications from the server. */
export function useLive(handler: Listener) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    ensureSource();
    const l: Listener = (e) => ref.current(e);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
}

export function useConnection(): boolean {
  const [c, setC] = useState(connected);
  useEffect(() => {
    ensureSource();
    statusListeners.add(setC);
    setC(connected); // the stream may have opened between render and this effect
    return () => {
      statusListeners.delete(setC);
    };
  }, []);
  return c;
}

/** Re-render every `ms` so timers ("waiting 1:23") stay current. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
