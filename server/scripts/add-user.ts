// Usage: npm run add-user -w server -- <username> "<Display Name>" <role[,role...]>
// Prompts for nothing; prints a generated temporary password once.
import crypto from 'node:crypto';
import { audit, SYSTEM_ACTOR } from '../src/audit.ts';
import { loadConfig } from '../src/config.ts';
import { hashPassword } from '../src/crypto.ts';
import { openDb } from '../src/db.ts';
import { isRole } from '../src/rbac.ts';

const [username, displayName, rolesArg] = process.argv.slice(2);
if (!username || !displayName || !rolesArg) {
  console.error('Usage: npm run add-user -w server -- <username> "<Display Name>" <role[,role...]>');
  console.error('Roles: call_taker, dispatcher, supervisor, responder');
  process.exit(1);
}
const roles = rolesArg.split(',').map((r) => r.trim());
if (!roles.every(isRole)) {
  console.error('Unknown role. Use: call_taker, dispatcher, supervisor, responder');
  process.exit(1);
}
const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const password = crypto.randomBytes(12).toString('base64url') + 'aA1!';
db.prepare('INSERT INTO users (username, display_name, password_hash, roles, created_at) VALUES (?, ?, ?, ?, ?)').run(
  username,
  displayName,
  hashPassword(password),
  JSON.stringify(roles),
  Date.now(),
);
audit(db, SYSTEM_ACTOR, `Created user ${username} (${roles.join(', ')})`);
console.log(`Created ${username}. Temporary password (shown once): ${password}`);
console.log('Ask them to change it under Account security after first sign-in.');
