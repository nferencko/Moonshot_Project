/* Service worker: shows push notifications (new dispatch, incoming call,
 * emergency) so the phone rings or buzzes even when the app is closed.
 *
 * It deliberately does NOT cache anything. API responses can contain patient
 * data and must never be stored on the device, and a dispatch app should
 * never show stale data offline as if it were current. */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

const VIBRATE = {
  call: [700, 300, 700, 300, 700, 300, 700, 300, 700],
  emergency: [1000, 200, 1000, 200, 1000],
  dispatch: [400, 150, 400, 150, 800],
  ping: [400, 150, 400],
};

self.addEventListener('push', (event) => {
  let d = {};
  try {
    d = event.data ? event.data.json() : {};
  } catch {
    d = { title: 'Dispatch', body: 'Open the app.' };
  }
  event.waitUntil(
    (async () => {
      const urgent = d.kind === 'call' || d.kind === 'emergency' || d.kind === 'dispatch';
      const quiet = d.kind === 'cancel'; // replaces a ringing-call notification
      // Every push shows a notification: iOS stops delivering pushes to apps that don't.
      await self.registration.showNotification(d.title || 'Dispatch', {
        body: d.body || '',
        tag: d.tag,
        renotify: !quiet,
        silent: quiet,
        requireInteraction: urgent && !quiet,
        vibrate: quiet ? undefined : VIBRATE[d.kind] || VIBRATE.ping,
        icon: '/icons/icon-192.png',
        badge: '/icons/badge-72.png',
        data: { url: d.url || '/', kind: d.kind },
      });
      // Let an open page react right away (e.g. check for a ringing call).
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      wins.forEach((w) => w.postMessage({ type: 'push', kind: d.kind, tag: d.tag }));
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = wins.find((w) => new URL(w.url).origin === self.location.origin);
      if (existing) {
        await existing.focus();
        if (new URL(existing.url).pathname !== new URL(url).pathname) await existing.navigate(url).catch(() => {});
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
