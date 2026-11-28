import session from 'express-session';
import type { DB } from '../db';

/** Sweep cadence for expired session rows: hourly, matching the retention sweep. */
export const SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The `sessions` table as an express-session store.
 *
 * `db.ts` has always created this table and `docs/STREAMING-DICTATION/AUTH.md` has always documented SQLite-backed
 * sessions, but no store was ever set, so express-session silently used its in-memory default: every restart logged
 * the owner out and the table stayed empty (audit finding 13). The schema is the documented one, so it is wired up
 * rather than deleted — this service restarts on every crash by design, and losing a dictation's session mid-flow is
 * worse than a few rows.
 */
export class SqliteSessionStore extends session.Store {
  constructor(private readonly db: DB) {
    super();
  }

  private expiryOf(sess: session.SessionData): number {
    const maxAge = sess?.cookie?.maxAge;
    return Date.now() + (typeof maxAge === 'number' && maxAge > 0 ? maxAge : DEFAULT_TTL_MS);
  }

  get(sid: string, callback: (err: unknown, session?: session.SessionData | null) => void): void {
    try {
      const row = this.db
        .prepare('SELECT sess, expired_at FROM sessions WHERE sid = ?')
        .get(sid) as { sess: string; expired_at: number } | undefined;
      if (!row) return callback(null, null);
      if (row.expired_at <= Date.now()) {
        this.db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
        return callback(null, null);
      }
      return callback(null, JSON.parse(row.sess) as session.SessionData);
    } catch (err) {
      return callback(err);
    }
  }

  set(sid: string, sess: session.SessionData, callback?: (err?: unknown) => void): void {
    try {
      this.db
        .prepare(
          `INSERT INTO sessions (sid, expired_at, sess) VALUES (?, ?, ?)
           ON CONFLICT(sid) DO UPDATE SET expired_at = excluded.expired_at, sess = excluded.sess`,
        )
        .run(sid, this.expiryOf(sess), JSON.stringify(sess));
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  destroy(sid: string, callback?: (err?: unknown) => void): void {
    try {
      this.db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  touch(sid: string, sess: session.SessionData, callback?: (err?: unknown) => void): void {
    try {
      this.db.prepare('UPDATE sessions SET expired_at = ? WHERE sid = ?').run(this.expiryOf(sess), sid);
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  /** Delete every expired row; returns how many went. */
  sweepExpired(now: number = Date.now()): number {
    return this.db.prepare('DELETE FROM sessions WHERE expired_at <= ?').run(now).changes;
  }
}
