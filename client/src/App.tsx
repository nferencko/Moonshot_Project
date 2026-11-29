import type { ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './auth';
import { CallProvider } from './calls';
import Account from './pages/Account';
import Console from './pages/Console';
import IncidentDetail from './pages/IncidentDetail';
import Responder from './pages/Responder';
import Settings from './pages/Settings';
import SignIn from './pages/SignIn';
import Supervisor from './pages/Supervisor';

function homeFor(role: string) {
  if (role === 'responder') return '/responder';
  if (role === 'supervisor') return '/supervisor';
  return '/console';
}

/** UI guard only. The server enforces every permission on its own. */
function Guard({ perm, children }: { perm?: string; children: ReactNode }) {
  const { me, loading, can } = useAuth();
  if (loading) return <div className="loading">Loading…</div>;
  if (!me) return <Navigate to="/sign-in" replace />;
  if (me.mfaPending) return <Navigate to={me.mfaPending === 2 ? '/account?enrol=1' : '/sign-in'} replace />;
  if (perm && !can(perm)) return <Navigate to={homeFor(me.role)} replace />;
  return <>{children}</>;
}

export default function App() {
  const { me, can } = useAuth();
  // In-app calling is available to responders and to dispatch roles that answer them.
  const calling = !!me && !me.mfaPending && (can('use_field_app') || can('assign_units'));
  return calling ? (
    <CallProvider>
      <AppRoutes />
    </CallProvider>
  ) : (
    <AppRoutes />
  );
}

function AppRoutes() {
  const { me, loading } = useAuth();
  return (
    <Routes>
      <Route path="/sign-in" element={<SignIn />} />
      <Route path="/account" element={<Account />} />
      <Route path="/console" element={<Guard perm="use_console"><Console /></Guard>} />
      <Route path="/incidents/:id" element={<Guard perm="use_console"><IncidentDetail /></Guard>} />
      <Route path="/responder" element={<Guard perm="use_field_app"><Responder /></Guard>} />
      <Route path="/supervisor" element={<Guard perm="view_reports"><Supervisor /></Guard>} />
      <Route path="/settings" element={<Guard perm="change_settings"><Settings /></Guard>} />
      <Route
        path="*"
        element={loading ? <div className="loading">Loading…</div> : <Navigate to={me && !me.mfaPending ? homeFor(me.role) : '/sign-in'} replace />}
      />
    </Routes>
  );
}
