import type { Config } from './config.ts';
import type { FieldCipher } from './crypto.ts';
import type { DB } from './db.ts';
import type { EventBus } from './events.ts';
import type { Role } from './rbac.ts';
import type { Actor } from './audit.ts';
import type { PushService } from './push.ts';

export interface Ctx {
  db: DB;
  cfg: Config;
  cipher: FieldCipher;
  bus: EventBus;
  push: PushService;
}

export interface SessionInfo {
  tokenHash: string;
  userId: number;
  username: string;
  displayName: string;
  role: Role;
  unitId: number | null;
  shiftId: number | null;
  csrfToken: string;
  /** 0 = fully signed in, 1 = waiting for a TOTP code, 2 = must enrol in TOTP first */
  mfaPending: number;
  expiresAt: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      session?: SessionInfo;
      actor?: Actor;
    }
  }
}
