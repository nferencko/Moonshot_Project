import { useState } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { post } from '../api';
import { useAuth } from '../auth';
import { useToast } from '../components/common';

export default function Account() {
  const { me, loading, refresh, logout } = useAuth();
  const [params] = useSearchParams();
  const { toast, run } = useToast();
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState('');
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });

  if (loading) return <div className="loading">Loading…</div>;
  if (!me || me.mfaPending === 1) return <Navigate to="/sign-in" replace />;
  const enrolRequired = me.mfaPending === 2 || params.get('enrol') === '1';
  const home = me.role === 'responder' ? '/responder' : me.role === 'supervisor' ? '/supervisor' : '/console';

  return (
    <div style={{ maxWidth: 640, margin: '24px auto', padding: '0 16px' }} className="stack">
      {me.mfaPending === 0 && (
        <p>
          <Link to={home}>← Back</Link>
        </p>
      )}
      <div className="panel">
        <div className="panel-head">
          <h2>Two-step sign-in</h2>
          <span className="small muted">{me.mfaEnabled ? 'On' : 'Off'}</span>
        </div>
        <div className="panel-body stack">
          {me.mfaEnabled ? (
            <p>Two-step sign-in is on. You will be asked for a code from your authenticator app each time you sign in.</p>
          ) : (
            <>
              {enrolRequired && me.mfaPending === 2 && (
                <div className="notice">Your role requires two-step sign-in. Set it up to continue.</div>
              )}
              <p>Use an authenticator app (Microsoft Authenticator, Google Authenticator, 1Password, etc.).</p>
              {!setup ? (
                <button className="btn primary" onClick={() => run(async () => setSetup(await post('/api/auth/mfa/setup')))}>
                  Set up two-step sign-in
                </button>
              ) : (
                <>
                  <img src={setup.qr} alt="QR code for authenticator app" width={220} height={220} />
                  <p className="small">
                    Can't scan? Enter this key manually: <code style={{ wordBreak: 'break-all' }}>{setup.secret}</code>
                  </p>
                  <label className="field">
                    Enter the 6-digit code from the app
                    <input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoComplete="one-time-code" />
                  </label>
                  <button
                    className="btn primary"
                    disabled={code.length !== 6}
                    onClick={() =>
                      run(async () => {
                        await post('/api/auth/mfa/enable', { code });
                        setSetup(null);
                        await refresh();
                      }, 'Two-step sign-in is on')
                    }
                  >
                    Turn on
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h2>Change password</h2>
        </div>
        <form
          className="panel-body stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (pw.next !== pw.confirm) return run(() => Promise.reject(new Error('New passwords do not match.')));
            run(async () => {
              await post('/api/auth/password', { current: pw.current, next: pw.next });
              setPw({ current: '', next: '', confirm: '' });
            }, 'Password changed. Other sessions were signed out.');
          }}
        >
          <label className="field">
            Current password
            <input type="password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} autoComplete="current-password" required />
          </label>
          <label className="field">
            New password (12+ characters, mix of upper, lower, numbers or symbols)
            <input type="password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} autoComplete="new-password" minLength={12} required />
          </label>
          <label className="field">
            Confirm new password
            <input type="password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} autoComplete="new-password" required />
          </label>
          <button className="btn primary">Change password</button>
        </form>
      </div>
      <button className="link-btn" onClick={() => logout()}>
        Sign out
      </button>
      {toast}
    </div>
  );
}
