import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, startTestServer } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startTestServer>>;
before(async () => {
  srv = await startTestServer();
});
after(async () => {
  await srv.close();
});

/** Opens the live-update stream for a client and collects call events. */
async function openStream(c: Client) {
  const ctrl = new AbortController();
  const res = await fetch(srv.base + '/api/stream', { headers: { cookie: c.cookie }, signal: ctrl.signal });
  const events: any[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (line) events.push(JSON.parse(line.slice(6)));
        }
      }
    } catch {
      /* aborted */
    }
  })();
  await new Promise((r) => setTimeout(r, 50));
  return {
    events,
    close: () => ctrl.abort(),
    async waitFor(pred: (e: any) => boolean, ms = 2000) {
      const start = Date.now();
      while (Date.now() - start < ms) {
        const hit = events.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('timed out waiting for event; got ' + JSON.stringify(events));
    },
  };
}

test('responder gets a clear fallback message when no dispatcher is online', async () => {
  const m = new Client(srv.base);
  await m.login('medic1', 'responder', { unitId: 1, crewNames: 'A' });
  const r = await m.req('POST', '/api/calls', { target: 'dispatch' });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /phone number or radio/);
  await m.req('POST', '/api/auth/logout');
});

test('in-app call: rings dispatchers, first answer wins, signals relay only between the two parties, end is audited', async () => {
  const d1 = new Client(srv.base);
  await d1.login('dispatcher', 'dispatcher');
  const d2 = new Client(srv.base);
  await d2.login('supervisor', 'supervisor');
  const m1 = new Client(srv.base);
  await m1.login('medic1', 'responder', { unitId: 1, crewNames: 'A' });
  const m2 = new Client(srv.base);
  await m2.login('medic2', 'responder', { unitId: 2, crewNames: 'B' });
  const s1 = await openStream(d1);
  const s2 = await openStream(d2);
  const sm1 = await openStream(m1);
  const sm2 = await openStream(m2);

  // Responders cannot ring another unit; call-takers cannot answer dispatch calls.
  assert.equal((await m1.req('POST', '/api/calls', { target: 'unit', unitId: 2 })).status, 403);

  const call = await m1.req('POST', '/api/calls', { target: 'dispatch' });
  assert.equal(call.status, 200);
  assert.equal(call.data.ringing, 2);
  const id = call.data.callId;
  const ring = await s1.waitFor((e) => e.type === 'call' && e.action === 'ringing');
  assert.equal(ring.from.unitName, 'Medic 1');
  await s2.waitFor((e) => e.type === 'call' && e.action === 'ringing');

  // Another responder can neither see nor touch the call.
  assert.equal((await m2.req('POST', `/api/calls/${id}/answer`)).status, 404);
  assert.equal((await m2.req('POST', `/api/calls/${id}/signal`, { kind: 'offer', payload: {} })).status, 404);
  assert.ok(!sm2.events.some((e) => e.type === 'call'));

  assert.equal((await d1.req('POST', `/api/calls/${id}/answer`)).status, 200);
  await s2.waitFor((e) => e.type === 'call' && e.action === 'taken');
  await sm1.waitFor((e) => e.type === 'call' && e.action === 'answered');
  assert.equal((await d2.req('POST', `/api/calls/${id}/answer`)).status, 404, 'second dispatcher is no longer part of the call');

  // Offer from caller reaches the answering dispatcher only.
  await m1.req('POST', `/api/calls/${id}/signal`, { kind: 'offer', payload: { type: 'offer', sdp: 'v=0' } });
  const offer = await s1.waitFor((e) => e.action === 'signal');
  assert.equal(offer.signal.payload.sdp, 'v=0');
  assert.ok(!s2.events.some((e) => e.action === 'signal'));

  assert.equal((await d1.req('POST', `/api/calls/${id}/hangup`)).status, 200);
  await sm1.waitFor((e) => e.type === 'call' && e.action === 'ended');
  const rows = srv.db.prepare("SELECT action FROM audit_log WHERE action LIKE '%in-app call%'").all() as { action: string }[];
  assert.ok(rows.some((r) => r.action.startsWith('In-app call Medic 1 → dispatch')));

  // Dispatcher calling a unit rings that unit's device.
  const out = await d1.req('POST', '/api/calls', { target: 'unit', unitId: 2 });
  assert.equal(out.status, 200);
  await sm2.waitFor((e) => e.type === 'call' && e.action === 'ringing' && e.callId === out.data.callId);
  assert.equal((await m2.req('POST', `/api/calls/${out.data.callId}/hangup`)).status, 200, 'decline');
  await s1.waitFor((e) => e.callId === out.data.callId && e.action === 'ended');

  for (const s of [s1, s2, sm1, sm2]) s.close();
});

test('responder can log phone and radio contact with dispatch', async () => {
  const m = new Client(srv.base);
  await m.login('medic1', 'responder', { unitId: 1, crewNames: 'A' });
  assert.equal((await m.req('POST', '/api/responder/contact-dispatch', { method: 'radio' })).status, 200);
  assert.equal((await m.req('POST', '/api/responder/contact-dispatch', { method: 'phone' })).status, 200);
  const rows = srv.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'Medic 1 %dispatch%'").all() as { action: string }[];
  assert.ok(rows.some((r) => r.action.includes('radio')));
  assert.ok(rows.some((r) => r.action.includes('phoned')));
  assert.equal((await m.req('GET', '/api/responder/current')).data.unit.radioChannel, 'Ch 1');
});
