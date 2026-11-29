import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { isAllowedPushEndpoint } from '../src/push.ts';
import { Client, startTestServer } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startTestServer>>;
const sent: { endpoint: string; payload: any }[] = [];
before(async () => {
  srv = await startTestServer();
  // Capture pushes instead of contacting real push services.
  srv.ctx.push.sender = async (sub, payload) => {
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
  };
});
after(async () => {
  await srv.close();
});

const sub = (n: number) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
  keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' },
});

test('only real browser push services are accepted as endpoints', () => {
  assert.ok(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc'));
  assert.ok(isAllowedPushEndpoint('https://web.push.apple.com/QGx'));
  assert.ok(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x'));
  assert.ok(!isAllowedPushEndpoint('http://fcm.googleapis.com/x'), 'must be https');
  assert.ok(!isAllowedPushEndpoint('https://169.254.169.254/latest/meta-data'), 'no internal addresses');
  assert.ok(!isAllowedPushEndpoint('https://fcm.googleapis.com.evil.example/x'));
  assert.ok(!isAllowedPushEndpoint('https://fcm.googleapis.com:8443/x'), 'no custom ports');
});

test('subscriptions require sign-in, are stored encrypted, and are removed at sign-out', async () => {
  const anon = new Client(srv.base);
  assert.equal((await anon.req('POST', '/api/push/subscribe', sub(1))).status, 401);

  const m = new Client(srv.base);
  await m.login('medic1', 'responder', { unitId: 1, crewNames: 'A' });
  assert.equal((await m.req('POST', '/api/push/subscribe', { ...sub(1), endpoint: 'https://evil.example/collect' })).status, 400);
  assert.equal((await m.req('POST', '/api/push/subscribe', sub(1))).status, 200);
  const dump = JSON.stringify(srv.db.prepare('SELECT * FROM push_subscriptions').all());
  assert.ok(!dump.includes('device-1') && !dump.includes('tBHItJI5'), 'endpoint and keys are encrypted');

  await m.req('POST', '/api/auth/logout');
  const n = srv.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get() as { n: number };
  assert.equal(n.n, 0);
});

test('assigning a unit notifies its crew without any patient or address details', async () => {
  const m = new Client(srv.base);
  await m.login('medic1', 'responder', { unitId: 1, crewNames: 'A' });
  await m.req('POST', '/api/push/subscribe', sub(2));
  const d = new Client(srv.base);
  await d.login('dispatcher', 'dispatcher');
  const draft = await d.req('POST', '/api/incidents');
  await d.req('PUT', `/api/incidents/${draft.data.id}`, {
    address: '12 Private Rd',
    nature: 'Chest pain',
    priority: 1,
    patients: [{ name: 'Secret Person', complaint: 'chest pain' }],
  });
  await d.req('POST', `/api/incidents/${draft.data.id}/submit`);
  sent.length = 0;
  assert.equal((await d.req('POST', `/api/incidents/${draft.data.id}/assign`, { unitId: 1 })).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  const msg = sent.find((s) => s.payload.kind === 'dispatch');
  assert.ok(msg, 'dispatch notification sent');
  assert.equal(msg.endpoint, sub(2).endpoint);
  assert.match(msg.payload.title, /P1 CRITICAL/);
  const text = JSON.stringify(msg.payload);
  for (const secret of ['Private Rd', 'Secret Person', 'Chest pain', 'chest pain']) assert.ok(!text.includes(secret));
  await d.req('POST', `/api/incidents/${draft.data.id}/close`);
  await m.req('POST', '/api/auth/logout');
});

test('a call rings a phone whose app is closed (push only), and the woken app can find and answer it', async () => {
  const m = new Client(srv.base);
  await m.login('medic2', 'responder', { unitId: 2, crewNames: 'B' });
  await m.req('POST', '/api/push/subscribe', sub(3));
  const d = new Client(srv.base);
  await d.login('dispatcher', 'dispatcher');
  sent.length = 0;
  const call = await d.req('POST', '/api/calls', { target: 'unit', unitId: 2 });
  assert.equal(call.status, 200, JSON.stringify(call.data));
  await new Promise((r) => setTimeout(r, 50));
  const ring = sent.find((s) => s.payload.kind === 'call');
  assert.ok(ring);
  assert.equal(ring.payload.tag, `call-${call.data.callId}`);

  const pending = await m.req('GET', '/api/calls/pending');
  assert.equal(pending.data.length, 1);
  assert.equal(pending.data[0].callId, call.data.callId);
  assert.equal((await m.req('POST', `/api/calls/${call.data.callId}/answer`)).status, 200);
  await d.req('POST', `/api/calls/${call.data.callId}/hangup`);

  // An unanswered call that is cancelled replaces the ringing notification with a quiet "Missed call".
  sent.length = 0;
  const missed = await d.req('POST', '/api/calls', { target: 'unit', unitId: 2 });
  await d.req('POST', `/api/calls/${missed.data.callId}/hangup`);
  await new Promise((r) => setTimeout(r, 50));
  const cancel = sent.find((s) => s.payload.kind === 'cancel' && s.payload.tag === `call-${missed.data.callId}`);
  assert.ok(cancel, 'ringing notification replaced');
  assert.equal(cancel.payload.title, 'Missed call');
});
