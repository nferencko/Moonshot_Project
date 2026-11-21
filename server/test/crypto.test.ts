import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { audit, SYSTEM_ACTOR, verifyAuditChain } from '../src/audit.ts';
import {
  base32Decode,
  base32Encode,
  FieldCipher,
  hashPassword,
  normalizeAddress,
  passwordProblems,
  totpAt,
  verifyPassword,
  verifyTotp,
} from '../src/crypto.ts';
import { openDb } from '../src/db.ts';

const cipher = new FieldCipher(crypto.randomBytes(32), crypto.randomBytes(32));

test('field encryption round-trips and uses a fresh IV each time', () => {
  const a = cipher.encrypt('Jane Doe', 'patients.data')!;
  const b = cipher.encrypt('Jane Doe', 'patients.data')!;
  assert.notEqual(a, b);
  assert.ok(!a.includes('Jane'));
  assert.equal(cipher.decrypt(a, 'patients.data'), 'Jane Doe');
});

test('ciphertext moved to a different field fails to decrypt', () => {
  const a = cipher.encrypt('555-1234', 'crew_shifts.personal_phone');
  assert.throws(() => cipher.decrypt(a, 'incidents.caller'));
});

test('tampered ciphertext is rejected', () => {
  const a = cipher.encrypt('secret', 'f')!;
  const raw = Buffer.from(a.slice(3), 'base64');
  raw[raw.length - 1] ^= 1;
  assert.throws(() => cipher.decrypt('v1:' + raw.toString('base64'), 'f'));
});

test('blind index matches normalized addresses only with the same key', () => {
  const i1 = cipher.blindIndex(normalizeAddress('123 Main Street'), 'address');
  const i2 = cipher.blindIndex(normalizeAddress('123  main st.'), 'address');
  assert.equal(i1, i2);
  const other = new FieldCipher(crypto.randomBytes(32), crypto.randomBytes(32));
  assert.notEqual(i1, other.blindIndex(normalizeAddress('123 Main Street'), 'address'));
});

test('password hashing and policy', () => {
  const h = hashPassword('Correct-Horse-9');
  assert.ok(verifyPassword('Correct-Horse-9', h));
  assert.ok(!verifyPassword('correct-horse-9', h));
  assert.ok(passwordProblems('short'));
  assert.ok(passwordProblems('alllowercaseletters'));
  assert.equal(passwordProblems('Long-enough-pass1'), null);
});

test('TOTP matches RFC 6238 test vector and blocks replay', () => {
  // RFC 6238 SHA-1 secret "12345678901234567890", T = 59s -> 94287082 (8 digits)
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(totpAt(secret, 1, 8), '94287082');
  assert.deepEqual(base32Decode(secret), Buffer.from('12345678901234567890'));
  const now = Date.now();
  const step = Math.floor(now / 30000);
  const code = totpAt(secret, step);
  const used = verifyTotp(secret, code, null, now);
  assert.equal(used, step);
  assert.equal(verifyTotp(secret, code, used, now), null, 'same code cannot be used twice');
});

test('audit log is append-only and hash-chained', () => {
  const db = openDb(':memory:');
  audit(db, SYSTEM_ACTOR, 'one');
  audit(db, SYSTEM_ACTOR, 'two');
  audit(db, SYSTEM_ACTOR, 'three');
  assert.deepEqual(verifyAuditChain(db), { ok: true, checked: 3 });
  assert.throws(() => db.prepare("UPDATE audit_log SET action = 'x' WHERE id = 2").run(), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM audit_log WHERE id = 2').run(), /append-only/);
  // Simulate someone bypassing the triggers: the chain check catches it.
  db.exec('DROP TRIGGER audit_no_update');
  db.prepare("UPDATE audit_log SET action = 'edited' WHERE id = 2").run();
  const r = verifyAuditChain(db);
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtId, 2);
});
