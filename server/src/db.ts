import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type DB = DatabaseSync;

// Columns ending in _enc hold AES-GCM ciphertext (see crypto.ts). Columns ending
// in _idx hold keyed HMAC blind indexes. Nothing protected is stored in plaintext.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY,
  username        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name    TEXT NOT NULL,
  password_hash   TEXT NOT NULL,
  roles           TEXT NOT NULL,              -- JSON array of roles this user may sign in as
  totp_secret_enc TEXT,
  totp_enabled    INTEGER NOT NULL DEFAULT 0,
  totp_last_step  INTEGER,
  failed_logins   INTEGER NOT NULL DEFAULT 0,
  locked_until    INTEGER,
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash    TEXT PRIMARY KEY,             -- sha256 of the cookie value; the raw token is never stored
  user_id       INTEGER NOT NULL REFERENCES users(id),
  role          TEXT NOT NULL,
  unit_id       INTEGER REFERENCES units(id),
  shift_id      INTEGER REFERENCES crew_shifts(id),
  csrf_token    TEXT NOT NULL,
  mfa_pending   INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  ip            TEXT,
  user_agent    TEXT
);

CREATE TABLE IF NOT EXISTS stations (
  id        INTEGER PRIMARY KEY,
  number    INTEGER NOT NULL UNIQUE,
  name      TEXT NOT NULL,
  phone     TEXT NOT NULL,
  lat       REAL NOT NULL,
  lng       REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS units (
  id               INTEGER PRIMARY KEY,
  name             TEXT NOT NULL UNIQUE,
  kind             TEXT NOT NULL,             -- ALS | BLS | ENGINE | LADDER | RESCUE | SUPERVISOR
  station_id       INTEGER NOT NULL REFERENCES stations(id),
  radio_channel    TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'OOS',
  status_reason    TEXT,
  incident_id      INTEGER REFERENCES incidents(id),
  lat              REAL,
  lng              REAL,
  position_at      INTEGER,
  status_at        INTEGER NOT NULL,
  mdt_last_seen_at INTEGER
);

CREATE TABLE IF NOT EXISTS crew_shifts (
  id                 INTEGER PRIMARY KEY,
  unit_id            INTEGER NOT NULL REFERENCES units(id),
  user_id            INTEGER NOT NULL REFERENCES users(id),
  crew_names         TEXT NOT NULL,
  personal_phone_enc TEXT,                    -- wiped when the shift ends
  started_at         INTEGER NOT NULL,
  ended_at           INTEGER
);

CREATE TABLE IF NOT EXISTS incidents (
  id                  INTEGER PRIMARY KEY,
  number              TEXT NOT NULL UNIQUE,
  status              TEXT NOT NULL,          -- draft | pending | active | closed
  priority            INTEGER,                -- 1..4
  call_type           TEXT,                   -- EMS | FIRE | OTHER
  nature              TEXT,
  address_enc         TEXT,
  address_detail_enc  TEXT,
  address_idx         TEXT,
  lat                 REAL,
  lng                 REAL,
  caller_enc          TEXT,                   -- JSON {name, callback, relation}
  fire_details        TEXT,                   -- JSON, not PHI
  resources           TEXT,                   -- JSON {items:[], other}
  hazards             TEXT,                   -- JSON array
  access_notes_enc    TEXT,                   -- gate codes, entry notes, other hazards
  hospital_id         INTEGER REFERENCES hospitals(id),
  duplicate_override  INTEGER NOT NULL DEFAULT 0,
  created_by          INTEGER NOT NULL REFERENCES users(id),
  call_received_at    INTEGER NOT NULL,
  created_at          INTEGER,                -- when it left draft
  first_dispatch_at   INTEGER,
  first_on_scene_at   INTEGER,
  closed_at           INTEGER,
  updated_at          INTEGER NOT NULL,
  phi_purged_at       INTEGER
);
CREATE INDEX IF NOT EXISTS incidents_status ON incidents(status);
CREATE INDEX IF NOT EXISTS incidents_address ON incidents(address_idx);

CREATE TABLE IF NOT EXISTS patients (
  id          INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL REFERENCES incidents(id),
  data_enc    TEXT,                           -- JSON {name, age, sex, conscious, breathing, bleeding, complaint, history}
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS incident_events (
  id          INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL REFERENCES incidents(id),
  type        TEXT NOT NULL,
  unit_id     INTEGER REFERENCES units(id),
  user_id     INTEGER REFERENCES users(id),
  text_enc    TEXT,                           -- free text may contain PHI, so it is encrypted
  meta        TEXT,                           -- JSON, never PHI
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_incident ON incident_events(incident_id, created_at);

CREATE TABLE IF NOT EXISTS assignments (
  id               INTEGER PRIMARY KEY,
  incident_id      INTEGER NOT NULL REFERENCES incidents(id),
  unit_id          INTEGER NOT NULL REFERENCES units(id),
  assigned_by      INTEGER NOT NULL REFERENCES users(id),
  assigned_at      INTEGER NOT NULL,
  acknowledged_at  INTEGER,
  enroute_at       INTEGER,
  on_scene_at      INTEGER,
  transporting_at  INTEGER,
  at_hospital_at   INTEGER,
  cleared_at       INTEGER
);
CREATE INDEX IF NOT EXISTS assignments_incident ON assignments(incident_id);
CREATE INDEX IF NOT EXISTS assignments_unit ON assignments(unit_id);

CREATE TABLE IF NOT EXISTS hospitals (
  id              INTEGER PRIMARY KEY,
  name            TEXT NOT NULL,
  capabilities    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | DIVERSION
  status_since    INTEGER NOT NULL,
  lat             REAL NOT NULL,
  lng             REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS premise_notes (
  address_idx  TEXT PRIMARY KEY,
  notes_enc    TEXT NOT NULL,
  updated_by   INTEGER REFERENCES users(id),
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mutual_aid_requests (
  id          INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL REFERENCES incidents(id),
  agency      TEXT NOT NULL,
  need        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'SENT',  -- SENT | ACCEPTED | DECLINED
  eta_minutes INTEGER,
  created_by  INTEGER NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- Web Push subscriptions, tied to one signed-in session so a device stops
-- getting notifications when it signs out. The endpoint URL and keys are
-- credentials for pushing to that device, so they are encrypted.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id            INTEGER PRIMARY KEY,
  endpoint_idx  TEXT NOT NULL UNIQUE,
  endpoint_enc  TEXT NOT NULL,
  keys_enc      TEXT NOT NULL,
  token_hash    TEXT NOT NULL,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_token ON push_subscriptions(token_hash);

CREATE TABLE IF NOT EXISTS emergencies (
  id               INTEGER PRIMARY KEY,
  unit_id          INTEGER NOT NULL REFERENCES units(id),
  incident_id      INTEGER REFERENCES incidents(id),
  user_id          INTEGER NOT NULL REFERENCES users(id),
  created_at       INTEGER NOT NULL,
  acknowledged_by  INTEGER REFERENCES users(id),
  acknowledged_at  INTEGER
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Append-only, hash-chained audit log. Each row's hash covers the previous
-- row's hash, so removing or editing a row breaks the chain. Triggers block
-- UPDATE and DELETE at the database level as well.
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY,
  ts          INTEGER NOT NULL,
  user_id     INTEGER,
  username    TEXT,
  role        TEXT,
  action      TEXT NOT NULL,
  incident_id INTEGER,
  detail      TEXT,                           -- never contains PHI
  ip          TEXT,
  prev_hash   TEXT NOT NULL,
  hash        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_incident ON audit_log(incident_id);
CREATE INDEX IF NOT EXISTS audit_ts ON audit_log(ts);

CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;

export const DEFAULT_SETTINGS: Record<string, string> = {
  p1_unassigned_alert_seconds: '60',
  p2_unassigned_alert_seconds: '180',
  unit_silent_alert_seconds: '600',
  unit_oos_alert_minutes: '120',
  response_target_seconds: '480',
  retention_days: '2555', // about 7 years; set to agency policy
};

export function openDb(file: string): DB {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA secure_delete = ON;'); // overwrite deleted content so purged PHI does not linger in free pages
  db.exec(SCHEMA);
  const insert = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insert.run(k, v);
  if (file !== ':memory:') {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* not supported on every platform */
    }
  }
  return db;
}

export function getSetting(db: DB, key: string): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? DEFAULT_SETTINGS[key];
}

export function getSettingNum(db: DB, key: string): number {
  return Number(getSetting(db, key));
}

/** Run fn inside a transaction. node:sqlite is synchronous, so this is safe with one connection. */
export function tx<T>(db: DB, fn: () => T): T {
  if (db.isTransaction) return fn(); // already inside one: join it
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
