import type { UnitStatus } from './types';

export function mmss(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds)) return '--:--';
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function since(ms: number | null | undefined, now = Date.now()): string {
  return ms ? mmss((now - ms) / 1000) : '--:--';
}

export function clock(ms: number | null | undefined): string {
  if (!ms) return '--:--';
  return new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export function dateShort(ms: number): string {
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export const PRIORITY: Record<number, { label: string; symbol: string; cls: string }> = {
  1: { label: 'CRITICAL', symbol: '▲', cls: 'p1' },
  2: { label: 'URGENT', symbol: '■', cls: 'p2' },
  3: { label: 'ROUTINE', symbol: '●', cls: 'p3' },
  4: { label: 'NON-EMERGENT', symbol: '◇', cls: 'p4' },
};

export const STATUS_LABEL: Record<UnitStatus | 'CLEARED', string> = {
  AVAIL: 'Available',
  DISP: 'Dispatched',
  ACK: 'Acknowledged',
  ENRT: 'En route',
  ONSC: 'On scene',
  TRAN: 'Transporting',
  ATHOS: 'At hospital',
  OOS: 'Out of service',
  CLEARED: 'Cleared',
};

export const ROLE_LABEL: Record<string, string> = {
  call_taker: 'Call-taker',
  dispatcher: 'Dispatcher',
  supervisor: 'Supervisor',
  responder: 'Responder crew',
};

/** "+15555550100" -> "+1 (555) 555-0100" (falls back to the raw value). */
export function formatPhone(p: string): string {
  const d = p.replace(/[^0-9]/g, '');
  const m = d.match(/^1?(\d{3})(\d{3})(\d{4})$/);
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : p;
}

export function yn(v: boolean | null | undefined): string {
  return v === true ? 'Y' : v === false ? 'N' : '?';
}
