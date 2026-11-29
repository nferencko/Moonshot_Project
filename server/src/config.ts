import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(here, '..');

// Load server/.env if it exists. Real deployments should inject secrets from
// a secrets manager instead of a file on disk.
const envFile = path.join(SERVER_ROOT, '.env');
if (fs.existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(
      `Missing required setting ${name}. Run "npm run setup" to generate server/.env, ` +
        'or set it in the environment.',
    );
  }
  return v;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer`);
  return n;
}

function key32(name: string): Buffer {
  const buf = Buffer.from(required(name), 'base64');
  if (buf.length !== 32) {
    throw new Error(`${name} must be 32 bytes encoded as base64`);
  }
  return buf;
}

export interface Config {
  env: 'production' | 'development' | 'test';
  port: number;
  host: string;
  dbPath: string;
  /** AES-256-GCM key for protected fields (patient, caller, phones, notes). */
  phiKey: Buffer;
  /** HMAC key for blind indexes (lets us match addresses without storing them in plaintext). */
  indexKey: Buffer;
  agencyName: string;
  dispatchPhone: string;
  /** Idle timeout for console roles, in minutes. */
  sessionIdleMinutes: number;
  /** Idle timeout for responder devices, in minutes. */
  responderIdleMinutes: number;
  /** Absolute session lifetime (one shift), in hours. */
  sessionMaxHours: number;
  /** Roles that must use a second factor. Comma-separated in env. */
  mfaRequiredRoles: string[];
  /** Sign-in attempts allowed per IP per minute. */
  loginRateLimit: number;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  /** Set when behind a TLS-terminating reverse proxy, so req.ip and req.secure are correct. */
  trustProxy: boolean;
  mapCenter: { lat: number; lng: number };
  clientDist: string;
  /**
   * WebRTC ICE servers for in-app calls, as JSON in ICE_SERVERS. Empty means
   * direct connections only (fine on one network). Across networks add the
   * agency's own STUN/TURN server; a public STUN server learns device IPs.
   */
  iceServers: { urls: string | string[]; username?: string; credential?: string }[];
  /** Web Push (VAPID) keys. Push notifications are off when these are missing. */
  vapid: { publicKey: string; privateKey: string; subject: string } | null;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = (process.env.NODE_ENV as Config['env']) || 'development';
  const cfg: Config = {
    env,
    port: int('PORT', 4000),
    host: process.env.HOST || '127.0.0.1',
    dbPath: process.env.DB_PATH || path.join(SERVER_ROOT, 'data', 'moonshot.db'),
    phiKey: overrides.phiKey ?? key32('PHI_ENCRYPTION_KEY'),
    indexKey: overrides.indexKey ?? key32('BLIND_INDEX_KEY'),
    agencyName: process.env.AGENCY_NAME || 'Moonshot County',
    dispatchPhone: process.env.DISPATCH_PHONE || '+15555550100',
    sessionIdleMinutes: int('SESSION_IDLE_MINUTES', 30),
    responderIdleMinutes: int('RESPONDER_IDLE_MINUTES', 120),
    sessionMaxHours: int('SESSION_MAX_HOURS', 13),
    mfaRequiredRoles: (process.env.MFA_REQUIRED_ROLES ?? (env === 'production' ? 'dispatcher,supervisor' : ''))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    loginRateLimit: int('LOGIN_RATE_LIMIT_PER_MINUTE', 20),
    tlsCertPath: process.env.TLS_CERT_PATH || undefined,
    tlsKeyPath: process.env.TLS_KEY_PATH || undefined,
    trustProxy: process.env.TRUST_PROXY === 'true',
    mapCenter: {
      lat: Number(process.env.MAP_CENTER_LAT || 47.6062),
      lng: Number(process.env.MAP_CENTER_LNG || -122.3321),
    },
    clientDist: path.resolve(SERVER_ROOT, '..', 'client', 'dist'),
    iceServers: process.env.ICE_SERVERS ? JSON.parse(process.env.ICE_SERVERS) : [],
    vapid:
      process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
        ? {
            publicKey: process.env.VAPID_PUBLIC_KEY,
            privateKey: process.env.VAPID_PRIVATE_KEY,
            subject: process.env.VAPID_SUBJECT || 'mailto:dispatch-admin@example.invalid',
          }
        : null,
    ...overrides,
  };

  if (cfg.env === 'production' && !cfg.tlsCertPath && !cfg.trustProxy) {
    throw new Error(
      'Refusing to start in production without TLS. Set TLS_CERT_PATH/TLS_KEY_PATH, ' +
        'or TRUST_PROXY=true when a TLS-terminating proxy sits in front.',
    );
  }
  return cfg;
}
