import { useCallback, useState, type ReactNode } from 'react';
import { PRIORITY } from '../format';
import type { UnitStatus } from '../types';

export function PriorityBadge({ p }: { p: number | null }) {
  if (!p) return <span className="badge p4">DRAFT</span>;
  const info = PRIORITY[p];
  return (
    <span className={`badge ${info.cls}`}>
      P{p} {info.symbol} {info.label}
    </span>
  );
}

export function StatusTag({ s }: { s: UnitStatus | 'CLEARED' }) {
  return <span className={`status ${s}`}>{s === 'CLEARED' ? 'CLR' : s === 'AVAIL' ? 'AVAIL' : s}</span>;
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h2>{title}</h2>
          <button className="btn ghost sm" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="panel-body">{children}</div>
      </div>
    </div>
  );
}

/** Small toast for confirmations and errors. Messages never include patient data. */
export function useToast() {
  const [toast, setToast] = useState<{ msg: string; err: boolean } | null>(null);
  const show = useCallback((msg: string, err = false) => {
    setToast({ msg, err });
    setTimeout(() => setToast(null), err ? 6000 : 3000);
  }, []);
  const node = toast ? (
    <div className={`toast ${toast.err ? 'err' : ''}`} role="status" aria-live="polite">
      {toast.msg}
    </div>
  ) : null;
  /** Wraps an async action so failures surface as a toast. */
  const run = useCallback(
    async <T,>(fn: () => Promise<T>, ok?: string): Promise<T | undefined> => {
      try {
        const r = await fn();
        if (ok) show(ok);
        return r;
      } catch (e) {
        show(e instanceof Error ? e.message : 'Something went wrong', true);
        return undefined;
      }
    },
    [show],
  );
  return { toast: node, show, run };
}

export function telHref(phone: string) {
  return 'tel:' + phone.replace(/[^+0-9]/g, '');
}
