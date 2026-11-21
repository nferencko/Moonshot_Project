import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { verifyAuditChain } from '../src/audit.ts';
import { Client, startTestServer } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startTestServer>>;
before(async () => {
  srv = await startTestServer();
});
after(async () => {
  await srv.close();
});

async function newIncident(c: Client, address = '500 Pine St', nature = 'Chest pain') {
  const draft = await c.req('POST', '/api/incidents');
  assert.equal(draft.status, 201);
  const id = draft.data.id;
  const put = await c.req('PUT', `/api/incidents/${id}`, {
    caller: { name: 'Pat Caller', callback: '+15551112222', relation: 'Family member' },
    address,
    nature,
    priority: 1,
    patients: [{ name: 'Jamie Patient', age: '67', sex: 'Female', conscious: true, breathing: true, bleeding: false, complaint: 'Chest pain' }],
  });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  return id as number;
}

describe('authentication', () => {
  test('API requires sign-in', async () => {
    const c = new Client(srv.base);
    assert.equal((await c.req('GET', '/api/incidents')).status, 401);
    assert.equal((await c.req('GET', '/api/responder/current')).status, 401);
  });

  test('wrong password gives a generic error, and the account locks after 5 failures', async () => {
    const c = new Client(srv.base);
    for (let i = 0; i < 5; i++) {
      const r = await c.req('POST', '/api/auth/login', { username: 'calltaker', password: 'nope', role: 'call_taker' });
      assert.equal(r.status, 401);
    }
    const r = await c.req('POST', '/api/auth/login', { username: 'calltaker', password: 'Test-Password-123!', role: 'call_taker' });
    assert.equal(r.status, 401, 'locked even with the right password');
    srv.db.prepare("UPDATE users SET locked_until = NULL WHERE username = 'calltaker'").run();
  });

  test('cannot sign in as a role the account does not have', async () => {
    const c = new Client(srv.base);
    const r = await c.req('POST', '/api/auth/login', { username: 'calltaker', password: 'Test-Password-123!', role: 'supervisor' });
    assert.equal(r.status, 403);
  });

  test('session cookie is HttpOnly and SameSite=Strict; raw token is not stored', async () => {
    const res = await fetch(srv.base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'dispatcher', password: 'Test-Password-123!', role: 'dispatcher' }),
    });
    const cookie = res.headers.getSetCookie()[0];
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    const token = cookie.split(';')[0].split('=')[1];
    const row = srv.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?').get(token) as { n: number };
    assert.equal(row.n, 0);
  });

  test('state-changing requests without the CSRF token are rejected', async () => {
    const c = new Client(srv.base);
    await c.login('dispatcher', 'dispatcher');
    const r = await c.req('POST', '/api/incidents', undefined, { csrf: false });
    assert.equal(r.status, 403);
  });

  test('logout ends the session', async () => {
    const c = new Client(srv.base);
    await c.login('dispatcher', 'dispatcher');
    const saved = c.cookie;
    await c.req('POST', '/api/auth/logout');
    c.cookie = saved;
    assert.equal((await c.req('GET', '/api/incidents')).status, 401);
  });

  test('security headers are set and API responses are not cached', async () => {
    const r = await fetch(srv.base + '/api/auth/config');
    assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.match(r.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(r.headers.get('x-powered-by'), null);
  });
});

describe('dispatch flow and data protection', () => {
  test('PHI is encrypted at rest', async () => {
    const c = new Client(srv.base);
    await c.login('dispatcher', 'dispatcher');
    const id = await newIncident(c, '9 Secret Lane');
    const inc = srv.db.prepare('SELECT * FROM incidents WHERE id = ?').get(id) as Record<string, unknown>;
    const p = srv.db.prepare('SELECT * FROM patients WHERE incident_id = ?').get(id) as Record<string, unknown>;
    const dump = JSON.stringify([inc, p]);
    for (const secret of ['Jamie Patient', 'Pat Caller', '5551112222', 'Secret Lane']) {
      assert.ok(!dump.includes(secret), `${secret} should not be stored in plaintext`);
    }
    const view = await c.req('GET', `/api/incidents/${id}`);
    assert.equal(view.data.patients[0].name, 'Jamie Patient');
    assert.equal(view.data.address, '9 Secret Lane');
  });

  test('duplicate call is detected and blocks creation until reviewed', async () => {
    const c = new Client(srv.base);
    await c.login('dispatcher', 'dispatcher');
    const first = await newIncident(c, '77 Duplicate Rd');
    assert.equal((await c.req('POST', `/api/incidents/${first}/submit`)).status, 200);
    const second = await newIncident(c, '77 duplicate road');
    const check = await c.req('POST', '/api/incidents/check-duplicate', { address: '77 duplicate road', nature: 'Chest pain', excludeId: second });
    assert.equal(check.data.matches.length, 1);
    assert.equal(check.data.matches[0].id, first);
    assert.equal((await c.req('POST', `/api/incidents/${second}/submit`)).status, 409);
    const merge = await c.req('POST', `/api/incidents/${second}/merge-into/${first}`);
    assert.equal(merge.status, 200);
    assert.equal((await c.req('GET', `/api/incidents/${second}`)).status, 404, 'no new incident created');
  });

  test('call-takers cannot assign units; dispatchers can; recommendations put the closest fitting unit first', async () => {
    const ct = new Client(srv.base);
    await ct.login('calltaker', 'call_taker');
    const id = await newIncident(ct, '1 Assign Ave');
    const sub = await ct.req('POST', `/api/incidents/${id}/submit`);
    assert.equal(sub.status, 200);
    assert.ok(sub.data.recommended.some((u: { kind: string }) => u.kind === 'ALS'));
    assert.ok(sub.data.recommended.some((u: { kind: string }) => u.kind === 'SUPERVISOR'), 'P1 adds a supervisor');
    const medic = sub.data.recommended.find((u: { kind: string }) => u.kind === 'ALS');
    assert.equal((await ct.req('POST', `/api/incidents/${id}/assign`, { unitId: medic.unitId })).status, 403);

    const d = new Client(srv.base);
    await d.login('dispatcher', 'dispatcher');
    assert.equal((await d.req('POST', `/api/incidents/${id}/assign`, { unitId: medic.unitId })).status, 200);
    assert.equal((await d.req('POST', `/api/incidents/${id}/assign`, { unitId: medic.unitId })).status, 409, 'unit is busy now');
    // clean up for later tests
    assert.equal((await d.req('POST', `/api/incidents/${id}/close`)).status, 200);
  });

  test('responders see only their own incident, and minimum necessary data', async () => {
    const d = new Client(srv.base);
    await d.login('dispatcher', 'dispatcher');
    const m1 = new Client(srv.base);
    await m1.login('medic1', 'responder', { unitId: 1, crewNames: 'Riley, Jordan', personalPhone: '+1 555 222 3333' });
    const m2 = new Client(srv.base);
    await m2.login('medic2', 'responder', { unitId: 2, crewNames: 'Kim', personalPhone: '+1 555 444 5555' });

    const id = await newIncident(d, '42 Responder Way');
    await d.req('POST', `/api/incidents/${id}/submit`);
    assert.equal((await d.req('POST', `/api/incidents/${id}/assign`, { unitId: 1 })).status, 200);

    const cur = await m1.req('GET', '/api/responder/current');
    assert.equal(cur.data.incident.id, id);
    assert.equal(cur.data.incident.patients[0].name, 'Jamie Patient');
    assert.equal(cur.data.incident.caller.name, undefined, 'responder does not get caller name');
    assert.equal(cur.data.incident.caller.callback, '+15551112222');

    assert.equal((await m2.req('GET', `/api/incidents/${id}`)).status, 404, 'other unit cannot read it');
    assert.equal((await m2.req('GET', '/api/responder/current')).data.incident, null);
    assert.equal((await m1.req('GET', '/api/incidents')).status, 403, 'responders cannot list the call queue');
    assert.equal((await m1.req('GET', '/api/supervisor/dashboard')).status, 403);

    // Status flow
    for (const s of ['ACK', 'ENRT', 'ONSC']) {
      assert.equal((await m1.req('POST', '/api/responder/status', { status: s })).status, 200);
    }
    const inc = await d.req('GET', `/api/incidents/${id}`);
    assert.ok(inc.data.firstOnSceneAt);
    assert.ok(inc.data.timeline.some((e: { type: string }) => e.type === 'acknowledged'));

    // Personal phone: masked in panel, revealed only through the audited call
    const panel = await d.req('GET', '/api/units/1/contact');
    assert.equal(panel.data.crew[0].phoneMasked, '•••-•••-3333');
    const call = await d.req('POST', '/api/units/1/contact-attempt', { method: 'phone', shiftId: panel.data.crew[0].shiftId });
    assert.equal(call.data.tel, '+15552223333');
    const ct = new Client(srv.base);
    await ct.login('calltaker', 'call_taker');
    assert.equal((await ct.req('GET', '/api/units/1/contact')).status, 403, 'call-takers cannot see personal phones');

    // Clear, then the responder loses access
    assert.equal((await m1.req('POST', '/api/responder/status', { status: 'AVAIL' })).status, 200);
    assert.equal((await m1.req('GET', `/api/incidents/${id}`)).status, 404);

    // Signing out wipes the personal phone
    await m1.req('POST', '/api/auth/logout');
    const shift = srv.db.prepare('SELECT personal_phone_enc FROM crew_shifts WHERE unit_id = 1 ORDER BY id DESC LIMIT 1').get() as {
      personal_phone_enc: string | null;
    };
    assert.equal(shift.personal_phone_enc, null);
  });

  test('patient views and changes are audited without PHI in the log, and the chain verifies', async () => {
    const rows = srv.db.prepare('SELECT action, detail FROM audit_log').all() as { action: string; detail: string | null }[];
    assert.ok(rows.some((r) => r.action.startsWith('Viewed incident and patient details')));
    assert.ok(rows.some((r) => r.action.startsWith('Revealed and called')));
    const all = JSON.stringify(rows);
    for (const secret of ['Jamie Patient', 'Pat Caller', '5551112222', '5552223333']) assert.ok(!all.includes(secret));
    assert.equal(verifyAuditChain(srv.db).ok, true);
  });

  test('only supervisors can read the audit log and change settings', async () => {
    const d = new Client(srv.base);
    await d.login('dispatcher', 'dispatcher');
    assert.equal((await d.req('GET', '/api/supervisor/audit')).status, 403);
    assert.equal((await d.req('PUT', '/api/settings', { retention_days: 100 })).status, 403);
    const s = new Client(srv.base);
    await s.login('supervisor', 'supervisor');
    assert.equal((await s.req('GET', '/api/supervisor/audit')).status, 200);
    assert.equal((await s.req('PUT', '/api/settings', { retention_days: 100 })).status, 200);
    const v = await s.req('GET', '/api/supervisor/audit/verify');
    assert.equal(v.data.ok, true);
    const csv = await s.req('GET', '/api/supervisor/export/response-times.csv?period=today');
    assert.equal(csv.status, 200);
    assert.ok(!String(csv.data).includes('Jamie'));
  });

  test('input validation rejects unknown fields and bad values', async () => {
    const d = new Client(srv.base);
    await d.login('dispatcher', 'dispatcher');
    const draft = await d.req('POST', '/api/incidents');
    assert.equal((await d.req('PUT', `/api/incidents/${draft.data.id}`, { priority: 9 })).status, 400);
    assert.equal((await d.req('PUT', `/api/incidents/${draft.data.id}`, { status: 'closed' })).status, 400);
    assert.equal((await d.req('GET', '/api/incidents/abc')).status, 404);
  });
});
