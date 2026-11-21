import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const { app, startJobs } = createApp(cfg, db);

const server =
  cfg.tlsCertPath && cfg.tlsKeyPath
    ? https.createServer({ cert: fs.readFileSync(cfg.tlsCertPath), key: fs.readFileSync(cfg.tlsKeyPath), minVersion: 'TLSv1.2' }, app)
    : http.createServer(app);

server.listen(cfg.port, cfg.host, () => {
  const scheme = cfg.tlsCertPath ? 'https' : 'http';
  console.log(`Moonshot dispatch API on ${scheme}://${cfg.host}:${cfg.port} (${cfg.env})`);
  if (cfg.env !== 'production') console.log('Development mode: cookies are not marked Secure. Do not use real patient data.');
});
const stopJobs = startJobs();

function shutdown() {
  stopJobs();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
