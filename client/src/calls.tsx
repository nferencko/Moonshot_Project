import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, get, getCsrfToken, post } from './api';
import { mmss } from './format';
import { useConnection, useLive, useNow, type LiveEvent } from './live';
import { closeNotifications } from './notifications';
import { startRinging } from './sound';

// In-app voice calls (WebRTC). Audio goes browser-to-browser, encrypted by
// WebRTC; our server only relays the setup messages. Nothing is recorded.

type CallState =
  | { kind: 'idle' }
  | { kind: 'outgoing'; callId: string; label: string }
  | { kind: 'incoming'; callId: string; label: string }
  | { kind: 'connecting' | 'active'; callId: string; label: string; since: number };

interface Calls {
  state: CallState;
  supported: boolean;
  callDispatch: () => Promise<void>;
  callUnit: (unitId: number, unitName: string) => Promise<void>;
}

const CallContext = createContext<Calls | null>(null);

export function useCalls(): Calls | null {
  return useContext(CallContext);
}

const supported = typeof window !== 'undefined' && !!window.RTCPeerConnection && !!navigator.mediaDevices?.getUserMedia;

function micError(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === 'NotAllowedError') return 'Microphone access was blocked. Allow it in the browser settings to use in-app calls.';
  if (name === 'NotFoundError') return 'No microphone found on this device.';
  if (!window.isSecureContext) return 'In-app calls need a secure (HTTPS) connection.';
  return 'Could not start the microphone.';
}

export function CallProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<CallState>({ kind: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const stateRef = useRef<CallState>(state);
  stateRef.current = state;
  const pc = useRef<RTCPeerConnection | null>(null);
  const local = useRef<MediaStream | null>(null);
  const pendingIce = useRef<RTCIceCandidateInit[]>([]);
  const iceServers = useRef<RTCIceServer[]>([]);
  const audioEl = useRef<HTMLAudioElement>(null);
  const stopRing = useRef<(() => void) | null>(null);
  const now = useNow();
  const connected = useConnection();

  useEffect(() => {
    get<{ iceServers: RTCIceServer[] }>('/api/calls/config')
      .then((c) => (iceServers.current = c.iceServers))
      .catch(() => {});
  }, []);

  const cleanup = useCallback(() => {
    const s = stateRef.current;
    if (s.kind !== 'idle') closeNotifications(`call-${s.callId}`);
    stopRing.current?.();
    stopRing.current = null;
    pc.current?.close();
    pc.current = null;
    local.current?.getTracks().forEach((t) => t.stop());
    local.current = null;
    pendingIce.current = [];
    if (audioEl.current) audioEl.current.srcObject = null;
    setMuted(false);
    setState({ kind: 'idle' });
  }, []);

  const signal = (callId: string, kind: 'offer' | 'answer' | 'ice', payload: unknown) =>
    post(`/api/calls/${callId}/signal`, { kind, payload }).catch(() => {});

  const makePeer = useCallback((callId: string) => {
    const p = new RTCPeerConnection({ iceServers: iceServers.current });
    local.current?.getTracks().forEach((t) => p.addTrack(t, local.current!));
    p.onicecandidate = (e) => e.candidate && signal(callId, 'ice', e.candidate.toJSON());
    p.ontrack = (e) => {
      if (audioEl.current) {
        audioEl.current.srcObject = e.streams[0];
        audioEl.current.play().catch(() => {});
      }
    };
    p.onconnectionstatechange = () => {
      const s = stateRef.current;
      if (p.connectionState === 'connected' && s.kind === 'connecting') setState({ ...s, kind: 'active', since: Date.now() });
      if (p.connectionState === 'failed') {
        setError('The call could not connect. The two devices may be on networks that block direct calls; use phone or radio.');
        post(`/api/calls/${callId}/hangup`).catch(() => {});
        cleanup();
      }
    };
    pc.current = p;
    return p;
  }, [cleanup]);

  async function getMic() {
    local.current = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
  }

  async function start(body: { target: 'dispatch' | 'unit'; unitId?: number }, label: string) {
    setError(null);
    if (stateRef.current.kind !== 'idle') return;
    try {
      await getMic();
    } catch (e) {
      setError(micError(e));
      return;
    }
    try {
      const r = await post<{ callId: string }>('/api/calls', body);
      setState({ kind: 'outgoing', callId: r.callId, label });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not start the call.');
      cleanup();
    }
  }

  const callDispatch = () => start({ target: 'dispatch' }, 'Dispatch');
  const callUnit = (unitId: number, unitName: string) => start({ target: 'unit', unitId }, unitName);

  async function answer() {
    const s = stateRef.current;
    if (s.kind !== 'incoming') return;
    stopRing.current?.();
    closeNotifications(`call-${s.callId}`);
    try {
      await getMic();
    } catch (e) {
      setError(micError(e));
      post(`/api/calls/${s.callId}/hangup`).catch(() => {});
      cleanup();
      return;
    }
    try {
      await post(`/api/calls/${s.callId}/answer`);
      makePeer(s.callId);
      setState({ kind: 'connecting', callId: s.callId, label: s.label, since: Date.now() });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not answer.');
      cleanup();
    }
  }

  function hangup() {
    const s = stateRef.current;
    if (s.kind !== 'idle') post(`/api/calls/${s.callId}/hangup`).catch(() => {});
    cleanup();
  }

  function ring(callId: string, label: string) {
    stopRing.current?.();
    setState({ kind: 'incoming', callId, label });
    stopRing.current = startRinging();
  }

  // A call may already be ringing when the app opens (from a notification, or
  // after the live connection drops and comes back): ask the server.
  const checkPending = useCallback(async () => {
    if (stateRef.current.kind !== 'idle') return;
    const pending = await get<{ callId: string; from: { name: string; unitName: string | null } }[]>('/api/calls/pending').catch(() => []);
    const c = pending[0];
    if (c && stateRef.current.kind === 'idle') {
      ring(c.callId, c.from.unitName ? `${c.from.unitName} (${c.from.name})` : `Dispatch (${c.from.name})`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (connected) checkPending();
  }, [connected, checkPending]);

  useEffect(() => {
    const onMsg = (m: MessageEvent) => {
      if (m.data?.type === 'push' && m.data.kind === 'call') checkPending();
    };
    navigator.serviceWorker?.addEventListener('message', onMsg);
    return () => navigator.serviceWorker?.removeEventListener('message', onMsg);
  }, [checkPending]);

  async function onCallEvent(e: LiveEvent) {
    const s = stateRef.current;
    if (e.action === 'ringing') {
      if (s.kind !== 'idle') {
        // Already busy: let the other ringing devices take it.
        post(`/api/calls/${e.callId}/hangup`).catch(() => {});
        return;
      }
      const label = e.from?.unitName ? `${e.from.unitName} (${e.from.name})` : `Dispatch (${e.from?.name ?? ''})`;
      ring(e.callId!, label);
      return;
    }
    if (s.kind === 'idle' || e.callId !== s.callId) return;
    if (e.action === 'taken' || e.action === 'ended') {
      if (e.action === 'ended' && s.kind === 'outgoing') setError(e.reason === 'no-answer' ? 'No answer. Try the phone number or radio.' : 'Call declined.');
      cleanup();
      return;
    }
    if (e.action === 'answered' && s.kind === 'outgoing') {
      const label = e.from?.name ? `${s.label} (${e.from.name})` : s.label;
      setState({ kind: 'connecting', callId: s.callId, label, since: Date.now() });
      const p = makePeer(s.callId);
      const offer = await p.createOffer({ offerToReceiveAudio: true });
      await p.setLocalDescription(offer);
      signal(s.callId, 'offer', offer);
      return;
    }
    if (e.action === 'signal' && pc.current) {
      const sig = e.signal as { kind: string; payload: RTCSessionDescriptionInit & RTCIceCandidateInit };
      const p = pc.current;
      try {
        if (sig.kind === 'offer') {
          await p.setRemoteDescription(sig.payload);
          const ans = await p.createAnswer();
          await p.setLocalDescription(ans);
          signal(s.callId, 'answer', ans);
        } else if (sig.kind === 'answer') {
          await p.setRemoteDescription(sig.payload);
        } else if (sig.kind === 'ice') {
          if (p.remoteDescription) await p.addIceCandidate(sig.payload);
          else pendingIce.current.push(sig.payload);
        }
        if (p.remoteDescription && pendingIce.current.length) {
          for (const c of pendingIce.current.splice(0)) await p.addIceCandidate(c).catch(() => {});
        }
      } catch {
        /* a bad candidate shouldn't kill the call */
      }
    }
  }

  useLive((e) => {
    if (e.type === 'call') onCallEvent(e);
  });

  // Hang up if the page is closed mid-call.
  useEffect(() => {
    const onUnload = () => {
      const s = stateRef.current;
      if (s.kind !== 'idle') hangupBeacon(s.callId);
    };
    window.addEventListener('pagehide', onUnload);
    return () => window.removeEventListener('pagehide', onUnload);
  }, []);

  function toggleMute() {
    const next = !muted;
    local.current?.getAudioTracks().forEach((t) => (t.enabled = !next));
    setMuted(next);
  }

  return (
    <CallContext.Provider value={{ state, supported, callDispatch, callUnit }}>
      {children}
      <audio ref={audioEl} autoPlay />
      {(state.kind !== 'idle' || error) && (
        <div className={`call-box ${state.kind === 'incoming' ? 'ringing' : ''}`} role="dialog" aria-live="assertive" aria-label="Voice call">
          {state.kind === 'incoming' && (
            <>
              <div className="call-title">Incoming in-app call</div>
              <div className="call-who">{state.label}</div>
              <div className="row">
                <button className="btn primary block" onClick={answer}>
                  Answer
                </button>
                <button className="btn danger block" onClick={hangup}>
                  Decline
                </button>
              </div>
            </>
          )}
          {state.kind === 'outgoing' && (
            <>
              <div className="call-title">Calling…</div>
              <div className="call-who">{state.label}</div>
              <button className="btn danger block" onClick={hangup}>
                Cancel
              </button>
            </>
          )}
          {(state.kind === 'connecting' || state.kind === 'active') && (
            <>
              <div className="call-title">{state.kind === 'connecting' ? 'Connecting…' : `On call · ${mmss((now - state.since) / 1000)}`}</div>
              <div className="call-who">{state.label}</div>
              <div className="row">
                <button className="btn block" onClick={toggleMute} aria-pressed={muted}>
                  {muted ? 'Unmute' : 'Mute'}
                </button>
                <button className="btn danger block" onClick={hangup}>
                  Hang up
                </button>
              </div>
              <div className="small muted">Encrypted, not recorded.</div>
            </>
          )}
          {state.kind === 'idle' && error && (
            <>
              <div className="call-title">Call</div>
              <div className="small">{error}</div>
              <button className="btn block" onClick={() => setError(null)}>
                OK
              </button>
            </>
          )}
        </div>
      )}
    </CallContext.Provider>
  );
}

function hangupBeacon(callId: string) {
  // keepalive lets the request finish while the page unloads; the CSRF header still applies.
  fetch(`/api/calls/${callId}/hangup`, {
    method: 'POST',
    keepalive: true,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': getCsrfToken() },
    body: '{}',
  }).catch(() => {});
}
