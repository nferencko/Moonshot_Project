import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post, put } from '../api';
import { useToast } from '../components/common';

const FIELDS: { key: string; label: string; unit: string; help: string }[] = [
  { key: 'p1_unassigned_alert_seconds', label: 'P1 unassigned alert', unit: 'seconds', help: 'Alert when a P1 incident has no unit for this long.' },
  { key: 'p2_unassigned_alert_seconds', label: 'P2 unassigned alert', unit: 'seconds', help: 'Same, for P2.' },
  { key: 'unit_silent_alert_seconds', label: 'Unit not reporting alert', unit: 'seconds', help: 'Alert when a busy unit has not changed status for this long.' },
  { key: 'unit_oos_alert_minutes', label: 'Unit out of service too long', unit: 'minutes', help: 'Low alert for long out-of-service periods.' },
  { key: 'response_target_seconds', label: 'Response time target', unit: 'seconds', help: 'Shown on the supervisor dashboard.' },
  { key: 'retention_days', label: 'Data retention for closed incidents', unit: 'days', help: 'After this, patient, caller and note text are deleted. Set to agency policy and law.' },
];

export default function Settings() {
  const { toast, run } = useToast();
  const [values, setValues] = useState<Record<string, number> | null>(null);
  useEffect(() => {
    get<Record<string, number>>('/api/settings').then(setValues);
  }, []);
  if (!values) return <div className="loading">Loading…</div>;
  return (
    <div style={{ maxWidth: 720, margin: '24px auto', padding: '0 16px' }}>
      <p>
        <Link to="/supervisor">← Back to dashboard</Link>
      </p>
      <div className="panel">
        <div className="panel-head">
          <h2>Settings</h2>
          <span className="small muted">Every change is recorded in the audit log</span>
        </div>
        <div className="panel-body stack">
          {FIELDS.map((f) => (
            <label key={f.key} className="field">
              {f.label} ({f.unit})
              <input type="number" min={1} value={values[f.key] ?? ''} onChange={(e) => setValues({ ...values, [f.key]: Number(e.target.value) })} />
              <span className="small muted">{f.help}</span>
            </label>
          ))}
          <div className="row">
            <button className="btn primary" onClick={() => run(() => put('/api/settings', values), 'Settings saved')}>
              Save settings
            </button>
            <span className="spacer" />
            <button
              className="btn ghost"
              onClick={() => run(async () => {
                const r = await post<{ purged: number }>('/api/supervisor/retention/run');
                return r;
              }, 'Retention check complete')}
            >
              Run retention purge now
            </button>
          </div>
        </div>
      </div>
      {toast}
    </div>
  );
}
