import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { post } from '../api';
import type { Alert } from '../types';
import { Modal } from './common';

export default function AlertStrip({
  alerts,
  onContactUnit,
  canAck,
  run,
}: {
  alerts: Alert[];
  onContactUnit?: (unitId: number) => void;
  canAck: boolean;
  run: <T>(fn: () => Promise<T>, ok?: string) => Promise<T | undefined>;
}) {
  const [open, setOpen] = useState(false);
  const nav = useNavigate();
  if (!alerts.length) return null;
  const emergency = alerts.some((a) => a.level === 'EMERGENCY');
  const headline = alerts
    .slice(0, 2)
    .map((a) => `${a.title}: ${a.detail}`)
    .join('  ·  ');

  return (
    <>
      <div className={`alert-strip ${emergency ? 'emergency' : ''}`} role="alert">
        <span>▲ ALERT{alerts.length > 1 ? ` (${alerts.length})` : ''}: {headline}</span>
        <span className="spacer" />
        <button className="btn sm" onClick={() => setOpen(true)}>
          Review alerts
        </button>
      </div>
      {open && (
        <Modal title="Alerts" onClose={() => setOpen(false)}>
          {alerts.map((a, i) => (
            <div key={i} className="rec" style={{ paddingLeft: 0, paddingRight: 0 }}>
              <div className="info">
                <span className={`level ${a.level}`}>{a.level}</span> <b style={{ display: 'inline' }}>{a.title}</b>
                <div className="small muted">{a.detail}</div>
              </div>
              {a.emergencyId && canAck && (
                <button className="btn danger sm" onClick={() => run(() => post(`/api/emergencies/${a.emergencyId}/ack`), 'Emergency acknowledged')}>
                  Acknowledge
                </button>
              )}
              {a.unitId && onContactUnit && (
                <button
                  className="btn sm"
                  onClick={() => {
                    onContactUnit(a.unitId!);
                    setOpen(false);
                  }}
                >
                  Contact
                </button>
              )}
              {a.incidentId && (
                <button className="btn sm" onClick={() => nav(`/incidents/${a.incidentId}`)}>
                  Open
                </button>
              )}
            </div>
          ))}
        </Modal>
      )}
    </>
  );
}
