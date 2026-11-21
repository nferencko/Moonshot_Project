import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { get, post } from '../api';
import { useAuth } from '../auth';
import { ROLE_LABEL } from '../format';

const PERMS: [string, string, string, string, string][] = [
  ['Enter call and patient info', 'Yes', 'Yes', 'Yes', 'No'],
  ['Assign and reassign units', 'No', 'Yes', 'Yes', 'No'],
  ['Update own unit status', 'No', 'Yes', 'Yes', 'Yes'],
  ['See full patient details', 'Yes', 'Yes', 'Yes', 'Own incident only'],
  ['See / call crew personal phones', 'No', 'Yes', 'Yes', 'No'],
  ['Close incidents', 'No', 'Yes', 'Yes', 'No'],
  ['View reports and audit log', 'No', 'No', 'Yes', 'No'],
  ['Change alert thresholds and settings', 'No', 'No', 'Yes', 'No'],
];

export default function SignIn() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const { me, refresh } = useAuth();
  const [agency, setAgency] = useState('');
  const [units, setUnits] = useState<{ id: number; name: string }[]>([]);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('call_taker');
  const [unitId, setUnitId] = useState('');
  const [crewNames, setCrewNames] = useState('');
  const [personalPhone, setPersonalPhone] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'password' | 'mfa'>('password');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    get<{ agencyName: string }>('/api/auth/config').then((c) => setAgency(c.agencyName)).catch(() => {});
    get<{ id: number; name: string }[]>('/api/auth/units').then(setUnits).catch(() => {});
  }, []);

  useEffect(() => {
    if (me?.mfaPending === 1) setStep('mfa');
  }, [me]);

  async function finish() {
    const m = await refresh();
    if (!m) return;
    if (m.mfaPending === 2) nav('/account?enrol=1', { replace: true });
    else nav(m.role === 'responder' ? '/responder' : m.role === 'supervisor' ? '/supervisor' : '/console', { replace: true });
  }

  const shift = role === 'responder' ? { unitId: Number(unitId) || undefined, crewNames, personalPhone } : {};

  async function submitPassword(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const r = await post<{ mfaRequired: boolean }>('/api/auth/login', { username, password, role, ...shift });
      setPassword('');
      if (r.mfaRequired) {
        await refresh();
        setStep('mfa');
      } else await finish();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await post('/api/auth/mfa', { code, ...shift });
      await finish();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That code did not work.');
    } finally {
      setBusy(false);
      setCode('');
    }
  }

  return (
    <div className="signin">
      <div className="panel" style={{ padding: 28 }}>
        <h1>{agency || '…'} Dispatch</h1>
        <p className="muted" style={{ marginTop: 6 }}>
          Sign in to start your shift
        </p>
        {params.get('reason') && <div className="notice" style={{ marginBottom: 12 }}>{params.get('reason')}</div>}
        {error && (
          <div className="error" role="alert" style={{ marginBottom: 12 }}>
            {error}
          </div>
        )}

        {step === 'password' ? (
          <form onSubmit={submitPassword} className="stack" autoComplete="on">
            <label className="field">
              Username
              <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Employee ID" autoComplete="username" required />
            </label>
            <label className="field">
              Password
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
            </label>
            <label className="field">
              Sign in as
              <select value={role} onChange={(e) => setRole(e.target.value)}>
                {Object.entries(ROLE_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            {role === 'responder' && (
              <>
                <hr style={{ border: 0, borderTop: '1px solid var(--border-soft)', margin: '14px 0 0' }} />
                <div className="section-title">Responder crew only</div>
                <label className="field">
                  Unit
                  <select value={unitId} onChange={(e) => setUnitId(e.target.value)} required>
                    <option value="">Choose unit…</option>
                    {units.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  Crew on this unit
                  <input value={crewNames} onChange={(e) => setCrewNames(e.target.value)} placeholder="Name, Name" maxLength={200} required />
                </label>
                <label className="field">
                  Your personal phone (dispatch calls it only if the unit can't be reached)
                  <input
                    type="tel"
                    value={personalPhone}
                    onChange={(e) => setPersonalPhone(e.target.value)}
                    placeholder="Optional"
                    autoComplete="off"
                    maxLength={32}
                  />
                </label>
                <p className="small muted" style={{ margin: 0 }}>
                  Only dispatchers and supervisors can see it, each call is logged, and it is deleted when you sign out.
                </p>
              </>
            )}
            <button className="btn primary block lg" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        ) : (
          <form onSubmit={submitCode} className="stack">
            <label className="field">
              6-digit code from your authenticator app
              <input
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                autoComplete="one-time-code"
                autoFocus
                required
              />
            </label>
            <button className="btn primary block lg" disabled={busy}>
              Verify
            </button>
            <button type="button" className="link-btn" onClick={() => post('/api/auth/logout').finally(() => window.location.reload())}>
              Start over
            </button>
          </form>
        )}
        <p className="small muted" style={{ marginTop: 16 }}>
          Access to patient information is logged. Do not share your account. Sessions end after inactivity.
        </p>
      </div>

      <div className="panel">
        <div className="panel-head" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
          <h2>What each role can do</h2>
          <span className="small muted">Draft permissions: adjust to your agency's policy. Enforced by the server.</span>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="tbl perm-table">
            <thead>
              <tr>
                <th>Action</th>
                <th>Call-taker</th>
                <th>Dispatcher</th>
                <th>Supervisor</th>
                <th>Responder</th>
              </tr>
            </thead>
            <tbody>
              {PERMS.map((r) => (
                <tr key={r[0]}>
                  {r.map((c, i) => (
                    <td key={i}>{c}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
