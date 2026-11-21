import type { NextFunction, Request, Response } from 'express';
import { ZodError, type ZodType } from 'zod';

/** An error whose message is safe to show the client. */
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const notFound = () => new HttpError(404, 'Not found.');
export const forbidden = () => new HttpError(403, 'You do not have permission to do that.');

export function parse<T>(schema: ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const first = result.error.issues[0];
    throw new HttpError(400, `Invalid input${first ? ` at ${first.path.join('.') || 'body'}: ${first.message}` : ''}.`);
  }
  return result.data;
}

export function idParam(req: Request, name = 'id'): number {
  const n = Number(req.params[name]);
  if (!Number.isSafeInteger(n) || n <= 0) throw notFound();
  return n;
}

/**
 * Final error handler. Never sends stack traces or internal messages to the
 * client, and never logs request bodies (they may contain PHI).
 */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: 'Invalid input.' });
    return;
  }
  const e = err as { type?: string; status?: number };
  if (e?.type === 'entity.too.large') {
    res.status(413).json({ error: 'Request too large.' });
    return;
  }
  if (e?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Malformed JSON.' });
    return;
  }
  const ref = Math.random().toString(36).slice(2, 10);
  // Log only the method, path and error name/message, never the body.
  console.error(`[error ${ref}] ${req.method} ${req.path}:`, err instanceof Error ? `${err.name}: ${err.message}` : 'unknown');
  res.status(500).json({ error: `Something went wrong (ref ${ref}).` });
}
