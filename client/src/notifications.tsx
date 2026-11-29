import { useCallback, useEffect, useState } from 'react';
import { get, post } from './api';

// Installable app + push notifications.

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => console.warn('service worker not registered:', e?.message));
}

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;

function urlBase64ToUint8Array(b64: string) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

// Android/desktop Chrome fires this when the app can be installed; we keep it for our own button.
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
let deferredInstall: InstallPromptEvent | null = null;
const installListeners = new Set<() => void>();
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e as InstallPromptEvent;
  installListeners.forEach((l) => l());
});
window.addEventListener('appinstalled', () => {
  deferredInstall = null;
  installListeners.forEach((l) => l());
});

export type PushStatus =
  | 'unsupported' // browser can't do push
  | 'insecure' // page not on a trusted HTTPS certificate
  | 'ios-install' // iPhone: must add to Home Screen first
  | 'server-off' // server has no push keys
  | 'denied' // user blocked notifications
  | 'off'
  | 'on';

export function useNotifications() {
  const [status, setStatus] = useState<PushStatus>('off');
  const [canInstall, setCanInstall] = useState(!!deferredInstall);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!window.isSecureContext) return setStatus('insecure');
    if (isIos() && !isStandalone()) return setStatus('ios-install');
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return setStatus('unsupported');
    const reg = await navigator.serviceWorker.getRegistration('/').catch(() => undefined);
    if (!reg) return setStatus('insecure'); // registration fails on untrusted certificates
    const key = await get<{ enabled: boolean; publicKey: string | null }>('/api/push/key').catch(() => null);
    if (!key?.enabled || !key.publicKey) return setStatus('server-off');
    if (Notification.permission === 'denied') return setStatus('denied');
    const sub = await reg.pushManager.getSubscription();
    if (sub && Notification.permission === 'granted') {
      // Re-link this device to the current sign-in (needed after every sign-in).
      await post('/api/push/subscribe', sub.toJSON()).catch(() => {});
      return setStatus('on');
    }
    setStatus('off');
  }, []);

  useEffect(() => {
    // Give the service worker a moment to register on first load.
    const t = setTimeout(refresh, 800);
    const l = () => setCanInstall(!!deferredInstall);
    installListeners.add(l);
    return () => {
      clearTimeout(t);
      installListeners.delete(l);
    };
  }, [refresh]);

  /** Must be called from a tap: browsers only show the permission prompt for user actions. */
  const enable = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setStatus(perm === 'denied' ? 'denied' : 'off');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await get<{ publicKey: string }>('/api/push/key');
      const sub =
        (await reg.pushManager.getSubscription()) ??
        (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) }));
      await post('/api/push/subscribe', sub.toJSON());
      setStatus('on');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not turn on notifications.');
    } finally {
      setBusy(false);
    }
  }, []);

  const disable = useCallback(async () => {
    const reg = await navigator.serviceWorker.getRegistration('/');
    await (await reg?.pushManager.getSubscription())?.unsubscribe();
    await post('/api/push/unsubscribe').catch(() => {});
    setStatus('off');
  }, []);

  const test = useCallback(() => post('/api/push/test'), []);

  const install = useCallback(async () => {
    if (!deferredInstall) return;
    await deferredInstall.prompt();
    await deferredInstall.userChoice;
    deferredInstall = null;
    setCanInstall(false);
  }, []);

  return { status, canInstall, installed: isStandalone(), ios: isIos(), busy, error, enable, disable, test, install, refresh };
}

/** Closes notifications with this tag (e.g. a ringing call that was answered here). */
export async function closeNotifications(tag: string) {
  const reg = await navigator.serviceWorker?.getRegistration('/').catch(() => undefined);
  (await reg?.getNotifications({ tag }).catch(() => []))?.forEach((n) => n.close());
}

/** Banner that walks the user through installing and turning on notifications. */
export function NotifyBanner({ compact = false }: { compact?: boolean }) {
  const n = useNotifications();
  const [hidden, setHidden] = useState(false);
  if (hidden || (n.status === 'on' && !n.canInstall)) return null;

  let msg: string | null = null;
  let action: { label: string; fn: () => void } | null = null;
  switch (n.status) {
    case 'off':
      msg = 'Turn on notifications so dispatches and calls ring this device, even when the app is closed.';
      action = { label: n.busy ? 'Turning on…' : 'Turn on', fn: n.enable };
      break;
    case 'ios-install':
      msg = 'To get call and dispatch alerts on iPhone: tap Share, then "Add to Home Screen", and open Dispatch from your Home Screen.';
      break;
    case 'denied':
      msg = 'Notifications are blocked for this site. Allow them in your browser or phone settings to get call alerts.';
      break;
    case 'insecure':
      msg = 'Notifications need a trusted HTTPS connection (see "Testing on your phone" in the README).';
      break;
    case 'server-off':
      msg = 'Notifications are not set up on the server (run "npm run setup").';
      break;
    case 'unsupported':
      msg = 'This browser does not support notifications. Keep the app open to hear calls.';
      break;
  }
  if (n.status === 'on' && n.canInstall) {
    msg = 'Install the app for a full-screen experience and more reliable alerts.';
  }

  return (
    <div className="notify-banner" role="status">
      <span>{msg}</span>
      {n.error && <span className="small" style={{ color: 'var(--red)' }}>{n.error}</span>}
      <div className="row">
        {action && (
          <button className="btn primary sm" disabled={n.busy} onClick={action.fn}>
            {action.label}
          </button>
        )}
        {n.canInstall && (
          <button className="btn sm" onClick={n.install}>
            Install app
          </button>
        )}
        {!compact && (
          <button className="btn ghost sm" onClick={() => setHidden(true)}>
            Not now
          </button>
        )}
      </div>
    </div>
  );
}
