// Seeds demo stations, units, hospitals and user accounts. Development only.
// All demo people, addresses and patients are fictional.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { audit, SYSTEM_ACTOR } from '../src/audit.ts';
import { loadConfig } from '../src/config.ts';
import { FieldCipher, hashPassword, normalizeAddress } from '../src/crypto.ts';
import { openDb, tx } from '../src/db.ts';
import { geocode } from '../src/geo.ts';

const cfg = loadConfig();
if (cfg.env === 'production') {
  console.error('Refusing to seed demo data in production.');
  process.exit(1);
}
const reset = process.argv.includes('--reset');
if (reset && fs.existsSync(cfg.dbPath)) {
  for (const f of [cfg.dbPath, cfg.dbPath + '-wal', cfg.dbPath + '-shm']) if (fs.existsSync(f)) fs.rmSync(f);
  console.log('Removed existing database.');
}
const db = openDb(cfg.dbPath);
const cipher = new FieldCipher(cfg.phiKey, cfg.indexKey);
const existing = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
if (existing.n > 0) {
  console.log('Database already has users. Run "npm run seed -- --reset" to start over (deletes all data).');
  process.exit(0);
}

const c = cfg.mapCenter;
const now = Date.now();

function genPassword() {
  // 4 groups of 4 chars + symbol: meets the password policy.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const groups = Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => alphabet[crypto.randomInt(alphabet.length)]).join(''),
  );
  return groups.join('-') + '!7a';
}

const STATIONS = [
  { number: 1, name: 'Station 1 (Downtown)', dLat: 0.0, dLng: 0.0 },
  { number: 2, name: 'Station 2 (North)', dLat: 0.04, dLng: 0.01 },
  { number: 3, name: 'Station 3 (East)', dLat: 0.005, dLng: 0.06 },
  { number: 4, name: 'Station 4 (South)', dLat: -0.04, dLng: -0.01 },
  { number: 5, name: 'Station 5 (West)', dLat: 0.0, dLng: -0.06 },
];

const UNITS: [string, string, number][] = [
  ['Medic 1', 'ALS', 1],
  ['Medic 2', 'BLS', 2],
  ['Medic 3', 'ALS', 3],
  ['Medic 5', 'BLS', 5],
  ['Engine 1', 'ENGINE', 1],
  ['Engine 2', 'ENGINE', 2],
  ['Engine 4', 'ENGINE', 4],
  ['Ladder 1', 'LADDER', 1],
  ['Rescue 3', 'RESCUE', 3],
  ['Supervisor 1', 'SUPERVISOR', 1],
];

const HOSPITALS = [
  { name: 'Harborview General', caps: 'Level I trauma · Stroke · Cardiac', dLat: -0.01, dLng: 0.012 },
  { name: 'Northgate Medical Center', caps: 'Level III trauma · Cardiac', dLat: 0.06, dLng: 0.004 },
  { name: 'Eastside Community Hospital', caps: 'Stroke · Pediatrics', dLat: 0.01, dLng: 0.08 },
  { name: 'Southpoint Regional', caps: 'Level II trauma · Burn', dLat: -0.055, dLng: -0.02 },
];

const USERS: { username: string; name: string; roles: string[] }[] = [
  { username: 'calltaker', name: 'Casey Call-Taker', roles: ['call_taker'] },
  { username: 'dispatcher', name: 'Dana Dispatcher', roles: ['dispatcher', 'call_taker'] },
  { username: 'supervisor', name: 'Sam Supervisor', roles: ['supervisor', 'dispatcher', 'call_taker'] },
  { username: 'medic1a', name: 'Riley Medic', roles: ['responder'] },
  { username: 'medic1b', name: 'Jordan Medic', roles: ['responder'] },
  { username: 'engine2a', name: 'Alex Firefighter', roles: ['responder'] },
];

const sharedPassword = process.env.SEED_PASSWORD;
const credentials: string[] = [];

tx(db, () => {
  const stationIds = new Map<number, number>();
  for (const s of STATIONS) {
    const r = db
      .prepare('INSERT INTO stations (number, name, phone, lat, lng) VALUES (?, ?, ?, ?, ?)')
      .run(s.number, s.name, `+1555555010${s.number}`, c.lat + s.dLat, c.lng + s.dLng);
    stationIds.set(s.number, Number(r.lastInsertRowid));
  }
  for (const [name, kind, station] of UNITS) {
    db.prepare("INSERT INTO units (name, kind, station_id, radio_channel, status, status_at) VALUES (?, ?, ?, ?, 'AVAIL', ?)").run(
      name,
      kind,
      stationIds.get(station)!,
      kind === 'ENGINE' || kind === 'LADDER' || kind === 'RESCUE' ? 'Fire Tac 2' : 'EMS Ops 1',
      now,
    );
  }
  for (const h of HOSPITALS) {
    db.prepare("INSERT INTO hospitals (name, capabilities, status, status_since, lat, lng) VALUES (?, ?, 'OPEN', ?, ?, ?)").run(
      h.name,
      h.caps,
      now,
      c.lat + h.dLat,
      c.lng + h.dLng,
    );
  }
  for (const u of USERS) {
    const pw = sharedPassword ?? genPassword();
    db.prepare('INSERT INTO users (username, display_name, password_hash, roles, created_at) VALUES (?, ?, ?, ?, ?)').run(
      u.username,
      u.name,
      hashPassword(pw),
      JSON.stringify(u.roles),
      now,
    );
    credentials.push(`  ${u.username.padEnd(12)} ${pw.padEnd(24)} ${u.roles.join(', ')}`);
  }

  // A few closed incidents from earlier today so the supervisor dashboard has data.
  const natures = [
    ['Chest pain', 'EMS', 1],
    ['Fall', 'EMS', 3],
    ['Breathing problem', 'EMS', 1],
    ['Fire alarm', 'FIRE', 3],
    ['Traffic collision with injury', 'EMS', 2],
    ['Sick person', 'EMS', 3],
    ['Structure fire', 'FIRE', 1],
    ['Gas leak / odor', 'FIRE', 2],
  ] as const;
  const userId = 1;
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const span = Math.max(now - midnight.getTime() - 3_600_000, 3_600_000);
  for (let i = 0; i < 14; i++) {
    const [nature, type, priority] = natures[i % natures.length];
    const received = midnight.getTime() + Math.floor((span * i) / 14) + crypto.randomInt(0, 600_000);
    if (received > now - 3_600_000) continue;
    const address = `${100 + i * 37} Demo ${['Ave', 'St', 'Blvd', 'Way'][i % 4]}`;
    const pt = geocode(address, c);
    const created = received + 30_000 + crypto.randomInt(0, 40_000);
    const dispatched = created + 15_000 + crypto.randomInt(0, 45_000);
    const onScene = dispatched + 240_000 + crypto.randomInt(0, 360_000);
    const closed = onScene + 1_800_000;
    const r = db
      .prepare(
        `INSERT INTO incidents (number, status, priority, call_type, nature, address_enc, address_idx, lat, lng, caller_enc,
           resources, hazards, fire_details, created_by, call_received_at, created_at, first_dispatch_at, first_on_scene_at, closed_at, updated_at)
         VALUES (?, 'closed', ?, ?, ?, ?, ?, ?, ?, ?, '{"items":[]}', '[]', '{}', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `${new Date().getFullYear()}-${String(i + 1).padStart(5, '0')}`,
        priority,
        type,
        nature,
        cipher.encrypt(address, 'incidents.address'),
        cipher.blindIndex(normalizeAddress(address), 'address'),
        pt.lat,
        pt.lng,
        cipher.encryptJson({ name: 'Demo Caller', callback: '+15555550199', relation: 'Bystander' }, 'incidents.caller'),
        userId,
        received,
        created,
        dispatched,
        onScene,
        closed,
        closed,
      );
    const incId = Number(r.lastInsertRowid);
    const unitId = type === 'FIRE' ? 5 + (i % 3) : 1 + (i % 4);
    db.prepare(
      'INSERT INTO assignments (incident_id, unit_id, assigned_by, assigned_at, acknowledged_at, enroute_at, on_scene_at, cleared_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(incId, unitId, userId, dispatched, dispatched + 10_000, dispatched + 40_000, onScene, closed);
    for (const [t, at] of [
      ['call_received', received],
      ['created', created],
      ['dispatched', dispatched],
      ['on_scene', onScene],
      ['closed', closed],
    ] as const) {
      db.prepare('INSERT INTO incident_events (incident_id, type, unit_id, user_id, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        incId,
        t,
        t === 'dispatched' || t === 'on_scene' ? unitId : null,
        userId,
        JSON.stringify(t === 'created' ? { priority, callToCreate: Math.round((created - received) / 1000) } : {}),
        at,
      );
    }
  }

  db.prepare(
    `INSERT INTO premise_notes (address_idx, notes_enc, updated_by, updated_at) VALUES (?, ?, 1, ?)`,
  ).run(cipher.blindIndex(normalizeAddress('137 Demo St'), 'address'), cipher.encrypt('Gate code 4411. Large dog in back yard.', 'premise_notes.notes'), now);

  audit(db, SYSTEM_ACTOR, 'Seeded demo data');
});

console.log('\nDemo data created. Sign-in accounts (shown once, store them somewhere safe):\n');
console.log('  USERNAME     PASSWORD                 ROLES');
console.log(credentials.join('\n'));
console.log('\nResponder accounts also pick a unit at sign-in (e.g. Medic 1).');
console.log('Addresses "137 Demo St" has premise notes; reuse an open incident address to see the duplicate warning.\n');
