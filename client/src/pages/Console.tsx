import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { get, post } from '../api';
import { useAuth } from '../auth';
import AlertStrip from '../components/AlertStrip';
import { PriorityBadge, useToast } from '../components/common';
import IntakeForm from '../components/IntakeForm';
import MapView from '../components/MapView';
import { NotifyBanner } from '../notifications';
import { ContactPanel, RecommendedUnits, UnitBoard } from '../components/UnitPanels';
import { ROLE_LABEL, STATUS_LABEL, since } from '../format';
import { useConnection, useLive, useNow } from '../live';
import type { Alert, Incident, QueueItem, Recommendation, Reference, Unit } from '../types';

type Tab = 'pending' | 'active' | 'closed';

export function ConsoleTopBar({ title = 'Dispatch' }: { title?: string }) {
  const { me, logout, can } = useAuth();
  const connected = useConnection();
  const now = useNow();
  const [summary, setSummary] = useState<{ openCalls: number; unitsAvailable: number; unitsTotal: number } | null>(null);
  const load = useCallback(() => get<typeof summary>('/api/summary').then(setSummary).catch(() => {}), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);
  useLive((e) => (e.type === 'incident' || e.type === 'unit') && load());
  const hour = new Date(now).getHours();
  return (
    <header className="topbar">
      <h1>
        {me?.agencyName} {title}
      </h1>
      <span className="pill">Shift: {hour >= 7 && hour < 19 ? 'Day' : 'Night'}</span>
      <span className="spacer" />
      <span>
        {ROLE_LABEL[me?.role ?? '']}: {me?.user.displayName}
      </span>
      <span className={connected ? 'conn-ok' : 'conn-bad'}>Connection: {connected ? 'Online' : 'Reconnecting…'}</span>
      <span>Open calls: {summary?.openCalls ?? '–'}</span>
      <span>
        Units available: {summary?.unitsAvailable ?? '–'}/{summary?.unitsTotal ?? '–'}
      </span>
      <b className="mono">
        {new Date(now).toLocaleDateString()} {new Date(now).toLocaleTimeString('en-US', { hour12: false })}
      </b>
      {can('view_reports') && <Link to="/supervisor">Supervisor</Link>}
      <Link to="/account">Account</Link>
      <button className="link-btn" onClick={() => logout()}>
        Sign out
      </button>
    </header>
  );
}

export default function Console() {
  const { can } = useAuth();
  const { toast, run } = useToast();
  const now = useNow();
  const [reference, setReference] = useState<Reference | null>(null);
  const [tab, setTab] = useState<Tab>('pending');
  const [queue, setQueue] = useState<{ counts: { pending: number; active: number }; items: QueueItem[] }>({ counts: { pending: 0, active: 0 }, items: [] });
  const [activeItems, setActiveItems] = useState<QueueItem[]>([]);
  const location = useLocation();
  const [selectedId, setSelectedId] = useState<number | null>((location.state as { select?: number } | null)?.select ?? null);
  const [incident, setIncident] = useState<Incident | null>(null);
  const [units, setUnits] = useState<Unit[]>([]);
  const [recommended, setRecommended] = useState<Recommendation[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [contactUnitId, setContactUnitId] = useState<number | null>(null);

  useEffect(() => {
    get<Reference>('/api/reference').then(setReference);
  }, []);

  const loadQueue = useCallback(async () => {
    const q = await get<typeof queue>(`/api/incidents?tab=${tab}`);
    setQueue(q);
    if (tab !== 'active') get<typeof queue>('/api/incidents?tab=active').then((a) => setActiveItems(a.items)).catch(() => {});
    else setActiveItems(q.items);
  }, [tab]);

  const loadIncident = useCallback(async () => {
    if (!selectedId) return setIncident(null);
    try {
      setIncident(await get<Incident>(`/api/incidents/${selectedId}`));
    } catch {
      setSelectedId(null);
      setIncident(null);
    }
  }, [selectedId]);

  const loadUnits = useCallback(async () => {
    setUnits(await get<Unit[]>(`/api/units${selectedId ? `?incidentId=${selectedId}` : ''}`));
  }, [selectedId]);

  const loadRecs = useCallback(async () => {
    if (!selectedId || !can('assign_units') || !incident || incident.status === 'draft' || incident.status === 'closed') {
      setRecommended([]);
      return;
    }
    const r = await get<{ recommended: Recommendation[] }>(`/api/incidents/${selectedId}/recommendations`).catch(() => ({ recommended: [] }));
    setRecommended(r.recommended);
  }, [selectedId, incident, can]);

  const loadAlerts = useCallback(() => get<Alert[]>('/api/alerts').then(setAlerts).catch(() => {}), []);

  useEffect(() => {
    loadQueue();
  }, [loadQueue]);
  useEffect(() => {
    loadIncident();
  }, [loadIncident]);
  useEffect(() => {
    loadUnits();
  }, [loadUnits]);
  useEffect(() => {
    loadRecs();
    // only when the selection or its status/units change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, incident?.status, incident?.assignments.length, incident?.lat, incident?.priority]);
  useEffect(() => {
    loadAlerts();
    const t = setInterval(loadAlerts, 10_000);
    return () => clearInterval(t);
  }, [loadAlerts]);

  useLive((e) => {
    if (e.type === 'incident') {
      loadQueue();
      if (e.id === selectedId) loadIncident();
      loadAlerts();
    }
    if (e.type === 'unit') {
      loadUnits();
      loadAlerts();
      if (selectedId) loadRecs();
    }
    if (e.type === 'settings' || e.type === 'hospital') loadAlerts();
  });

  // Default the contact panel to a unit that has stopped reporting.
  useEffect(() => {
    if (contactUnitId) return;
    const silent = alerts.find((a) => a.kind === 'unit_silent' || a.kind === 'emergency');
    if (silent?.unitId) setContactUnitId(silent.unitId);
  }, [alerts, contactUnitId]);

  async function newCall() {
    const inc = await run(() => post<Incident>('/api/incidents'));
    if (inc) {
      setTab('pending');
      setSelectedId(inc.id);
      setIncident(inc);
      setRecommended([]);
    }
  }

  const selectedUnitIds = recommended.map((r) => r.unitId).concat(incident?.assignments.filter((a) => !a.clearedAt).map((a) => a.unitId) ?? []);

  return (
    <div>
      <ConsoleTopBar />
      <AlertStrip alerts={alerts} onContactUnit={setContactUnitId} canAck={can('assign_units')} run={run} />
      {can('assign_units') && <NotifyBanner />}
      <div className="console">
        {/* Left: call queue */}
        <div className="col">
          <div className="panel">
            <div className="panel-head">
              <h2>Call queue</h2>
              {can('enter_call') && (
                <button className="btn" onClick={newCall}>
                  + New call
                </button>
              )}
            </div>
            <div className="tabs" role="tablist">
              {(['pending', 'active', 'closed'] as Tab[]).map((t) => (
                <button key={t} role="tab" aria-selected={tab === t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>
                  {t[0].toUpperCase() + t.slice(1)}
                  {t !== 'closed' ? ` [${queue.counts[t]}]` : ''}
                </button>
              ))}
            </div>
            {queue.items.length === 0 && <div className="panel-body small muted">No calls.</div>}
            {queue.items.map((q) => {
              const unit = q.assigned[0];
              return (
                <button key={q.id} className={`queue-item ${selectedId === q.id ? 'selected' : ''}`} onClick={() => setSelectedId(q.id)}>
                  <div className="row">
                    <PriorityBadge p={q.priority} />
                    <span className="spacer" />
                    <span className="small muted">
                      {unit ? `${STATUS_LABEL[unit.status]} · ${unit.name}` : q.status === 'closed' ? 'Closed' : `Waiting ${since(q.createdAt ?? q.callReceivedAt, now)}`}
                    </span>
                  </div>
                  <div className="nature">{q.nature ?? (q.status === 'draft' ? 'New call (draft)' : 'Nature not set')}</div>
                  <div className="line">{q.address ?? 'No address yet'}</div>
                  <div className="line">
                    Incident #{q.number} · {q.assigned.length ? `Assigned (${q.assigned.length})` : q.status === 'draft' ? 'Draft' : 'Unassigned'}
                  </div>
                </button>
              );
            })}
            <div className="panel-body small muted">Sorted by priority, then wait time. Calls that sit too long turn into an alert.</div>
          </div>
        </div>

        {/* Center: intake + map */}
        <div className="col">
          {incident && reference ? (
            <IntakeForm
              incident={incident}
              reference={reference}
              canEdit={can('enter_call')}
              run={run}
              onChanged={(i) => {
                setIncident(i);
                loadQueue();
              }}
              onSubmitted={(r) => {
                setRecommended(r);
                loadUnits();
              }}
              onClosed={() => {
                setSelectedId(null);
                setIncident(null);
                loadQueue();
              }}
            />
          ) : (
            <div className="panel">
              <div className="panel-body muted" style={{ padding: 40, textAlign: 'center' }}>
                Select a call from the queue{can('enter_call') ? ', or press "+ New call" when a call comes in' : ''}.
              </div>
            </div>
          )}
          {reference && (
            <MapView
              center={reference.mapCenter}
              units={units}
              incidents={activeItems.concat(tab === 'pending' ? queue.items : [])}
              selected={incident ? { lat: incident.lat, lng: incident.lng, number: incident.number } : null}
              highlightUnitIds={selectedUnitIds}
            />
          )}
        </div>

        {/* Right: units */}
        <div className="col right">
          <RecommendedUnits
            incidentId={incident && incident.status !== 'draft' && incident.status !== 'closed' ? incident.id : null}
            incidentNumber={incident?.number ?? null}
            recommended={recommended}
            units={units}
            canAssign={can('assign_units')}
            run={run}
          />
          <UnitBoard units={units} selectedUnitId={contactUnitId} onSelect={setContactUnitId} hasIncident={!!incident?.lat} />
          {contactUnitId && can('view_personal_phones') && <ContactPanel unitId={contactUnitId} run={run} canChangeStatus={can('assign_units')} />}
        </div>
      </div>
      {toast}
    </div>
  );
}
