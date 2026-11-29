import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { authRouter, requireAuth, sessionMiddleware, sweepSessions } from './auth.ts';
import { callsRouter } from './calls.ts';
import { SYSTEM_ACTOR } from './audit.ts';
import type { Config } from './config.ts';
import type { Ctx } from './context.ts';
import { FieldCipher } from './crypto.ts';
import type { DB } from './db.ts';
import { EventBus } from './events.ts';
import { errorHandler } from './http.ts';
import { consoleRouter } from './routes/console.ts';
import { incidentsRouter } from './routes/incidents.ts';
import { responderRouter } from './routes/responder.ts';
import { supervisorRouter } from './routes/supervisor.ts';
import { unitsRouter } from './routes/units.ts';
import { purgeExpiredPhi } from './services.ts';
import { PushService, pushRouter } from './push.ts';

export function createApp(cfg: Config, db: DB) {
  const cipher = new FieldCipher(cfg.phiKey, cfg.indexKey);
  const ctx: Ctx = { cfg, db, cipher, bus: new EventBus(), push: new PushService(cfg, db, cipher) };
  const app = express();

  app.disable('x-powered-by');
  if (cfg.trustProxy) app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          fontSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          ...(cfg.env === 'production' ? { upgradeInsecureRequests: [] } : {}),
        },
      },
      strictTransportSecurity: cfg.env === 'production' ? { maxAge: 31536000, includeSubDomains: true } : false,
      referrerPolicy: { policy: 'no-referrer' },
      crossOriginOpenerPolicy: { policy: 'same-origin' },
      crossOriginResourcePolicy: { policy: 'same-origin' },
    }),
  );
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'geolocation=(self), microphone=(self), camera=(), payment=(), usb=()');
    next();
  });

  // API responses may contain PHI: never cache them anywhere.
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
  });
  app.use('/api', express.json({ limit: '100kb' }));
  app.use('/api', sessionMiddleware(ctx));

  app.use('/api/auth', authRouter(ctx));

  // Live updates. Carries ids only; see events.ts.
  app.get('/api/stream', requireAuth, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    ctx.bus.add(res, req.session!);
  });

  app.use('/api/push', pushRouter(db, cipher, ctx.push));
  app.use('/api/calls', callsRouter(ctx));
  app.use('/api/responder', responderRouter(ctx));
  app.use('/api/supervisor', supervisorRouter(ctx));
  app.use('/api/incidents', requireAuth, incidentsRouter(ctx));
  app.use('/api/units', requireAuth, unitsRouter(ctx));
  app.use('/api', requireAuth, consoleRouter(ctx));
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  // Serve the built client in production.
  if (fs.existsSync(path.join(cfg.clientDist, 'index.html'))) {
    app.use(
      express.static(cfg.clientDist, {
        index: false,
        maxAge: '1h',
        setHeaders: (res, file) => {
          // Service worker and manifest must be revalidated so updates reach installed apps.
          if (['sw.js', 'manifest.webmanifest'].includes(path.basename(file))) res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    app.get('/{*splat}', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(cfg.clientDist, 'index.html'));
    });
  }

  app.use(errorHandler);

  function startJobs() {
    const timers = [
      setInterval(() => sweepSessions(ctx), 60_000),
      setInterval(() => ctx.bus.heartbeat(), 25_000),
      setInterval(() => purgeExpiredPhi(ctx, SYSTEM_ACTOR), 6 * 3_600_000),
    ];
    purgeExpiredPhi(ctx, SYSTEM_ACTOR);
    return () => timers.forEach(clearInterval);
  }

  return { app, ctx, startJobs };
}
