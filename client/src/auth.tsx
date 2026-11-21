import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { ApiError, get, lastActivity, post, setCsrfToken, setUnauthorizedHandler } from './api';
import type { Me } from './types';

interface AuthState {
  me: Me | null;
  loading: boolean;
  refresh: () => Promise<Me | null>;
  logout: (reason?: string) => Promise<void>;
  can: (perm: string) => boolean;
}

const AuthContext = createContext<AuthState | null>(null);

/**
 * Signing out reloads the page. That throws away every piece of patient data
 * held in memory by the app, rather than trusting each screen to clear it.
 */
function hardRedirect(reason?: string) {
  const q = reason ? `?reason=${encodeURIComponent(reason)}` : '';
  window.location.replace(`/sign-in${q}`);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [idleWarning, setIdleWarning] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      const m = await get<Me>('/api/auth/me');
      setCsrfToken(m.csrfToken);
      setMe(m);
      return m;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 401) console.warn('session check failed');
      setMe(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  const logout = useCallback(async (reason?: string) => {
    try {
      await post('/api/auth/logout');
    } catch {
      /* already gone */
    }
    hardRedirect(reason);
  }, []);

  useEffect(() => {
    refresh();
    setUnauthorizedHandler(() => hardRedirect('Your session ended. Please sign in again.'));
  }, [refresh]);

  // Client-side idle timer mirrors the server's: warn a minute before, then sign out.
  useEffect(() => {
    if (!me || me.mfaPending) return;
    const limit = me.idleTimeoutMinutes * 60_000;
    const t = setInterval(() => {
      const idle = Date.now() - lastActivity();
      if (idle >= limit) logout('Signed out after inactivity.');
      else if (idle >= limit - 60_000) setIdleWarning(Math.ceil((limit - idle) / 1000));
      else setIdleWarning(null);
      if (Date.now() >= me.expiresAt) logout('Your shift session expired. Please sign in again.');
    }, 1000);
    return () => clearInterval(t);
  }, [me, logout]);

  const can = useCallback((perm: string) => !!me?.permissions.includes(perm), [me]);

  return (
    <AuthContext.Provider value={{ me, loading, refresh, logout, can }}>
      {idleWarning !== null && (
        <div className="idle-warning" role="alertdialog" aria-live="assertive">
          No activity detected. You will be signed out in {idleWarning}s to protect patient information.
          <button className="btn" onClick={() => get('/api/auth/me').then(() => setIdleWarning(null))}>
            Stay signed in
          </button>
        </div>
      )}
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth outside AuthProvider');
  return ctx;
}
