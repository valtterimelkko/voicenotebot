import { timingSafeEqual } from 'crypto';
import { Request, Response, NextFunction } from 'express';
import session from 'express-session';
import type { DB } from '../db';
import { config } from '../config';
import { SqliteSessionStore } from '../services/session-store';

declare module 'express-session' {
  interface SessionData {
    userId: string;
  }
}

/**
 * Sessions live in the `sessions` table (audit finding 13), which the schema and the docs both already described but no
 * store read: express-session's in-memory default logged the owner out on every restart. `db` is optional so tests that
 * only exercise middleware can omit it and take the in-memory default deliberately.
 */
export function sessionMiddleware(db?: DB) {
  const store = db ? new SqliteSessionStore(db) : undefined;
  const middleware = session({
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    ...(store ? { store } : {}),
    cookie: {
      httpOnly: true,
      secure: config.nodeEnv === 'production',
      maxAge: config.sessionTtlMs,
      sameSite: 'lax',
    },
  });
  // Let the process reach the store for the expiry sweep without threading it through every call site.
  (middleware as unknown as { store?: SqliteSessionStore }).store = store;
  return middleware;
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  next();
}

/** True when the request carries the configured service token (never when none is configured). */
function hasServiceToken(req: Request): boolean {
  const expected = config.serviceToken;
  if (!expected) return false;
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length).trim());
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * The recording routes: the owner's password session, or the local service token (the Wheelhouse's large session
 * view sends the owner's microphone audio through them, 2026-10-26). Transcripts and settings stay session-only.
 */
export function requireAuthOrServiceToken(req: Request, res: Response, next: NextFunction) {
  if (req.session.userId || hasServiceToken(req)) return next();
  return res.status(401).json({ error: 'Authentication required' });
}
