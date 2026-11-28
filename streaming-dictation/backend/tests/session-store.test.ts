/**
 * Finding #13 (audit 2026-11-27): the `sessions` table existed and `docs/STREAMING-DICTATION/AUTH.md` documented a
 * SQLite session store, but no store was ever configured — so express-session used its in-memory default, and every
 * restart logged the owner out while the table sat unused.
 *
 * The table is the schema the docs already describe, so the fix wires it up rather than deleting it: sessions survive
 * a restart (this service restarts on crash by design), and expired rows are swept.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { config } from '../src/config';
import { createTestDb } from './setup';
import { createApp } from '../src/app';
import { SqliteSessionStore, SESSION_SWEEP_INTERVAL_MS } from '../src/services/session-store';

describe('SQLite session store', () => {
  let db: ReturnType<typeof createTestDb>;

  beforeEach(() => {
    db = createTestDb();
  });

  it('round-trips a session through the sessions table', async () => {
    const store = new SqliteSessionStore(db);
    const session = { cookie: { maxAge: 60_000 }, userId: 'user' };

    await new Promise<void>((resolve, reject) =>
      store.set('sid-1', session, (err) => (err ? reject(err) : resolve())),
    );

    const row = db.prepare('SELECT sid, sess, expired_at FROM sessions WHERE sid = ?').get('sid-1') as
      | { sid: string; sess: string; expired_at: number }
      | undefined;
    expect(row?.sid).toBe('sid-1');
    expect(JSON.parse(row!.sess).userId).toBe('user');

    const readBack = await new Promise<{ userId?: string } | null>((resolve, reject) =>
      store.get('sid-1', (err, value) => (err ? reject(err) : resolve(value as { userId?: string } | null))),
    );
    expect(readBack?.userId).toBe('user');
  });

  it('returns null for an unknown and for an expired session, deleting the expired row', async () => {
    const store = new SqliteSessionStore(db);
    await new Promise<void>((resolve) => store.set('stale', { cookie: { maxAge: 1 }, userId: 'user' }, () => resolve()));
    db.prepare('UPDATE sessions SET expired_at = ? WHERE sid = ?').run(Date.now() - 1_000, 'stale');

    const unknown = await new Promise((resolve) => store.get('nothing', (_e, v) => resolve(v)));
    const expired = await new Promise((resolve) => store.get('stale', (_e, v) => resolve(v)));

    expect(unknown).toBeNull();
    expect(expired).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
  });

  it('sweeps expired sessions', async () => {
    const store = new SqliteSessionStore(db);
    db.prepare('INSERT INTO sessions (sid, expired_at, sess) VALUES (?, ?, ?)').run('old', Date.now() - 1, '{}');
    db.prepare('INSERT INTO sessions (sid, expired_at, sess) VALUES (?, ?, ?)').run('live', Date.now() + 60_000, '{}');

    expect(store.sweepExpired()).toBe(1);
    expect(db.prepare('SELECT sid FROM sessions').all()).toEqual([{ sid: 'live' }]);
  });

  it('keeps a login across a restart of the app object', async () => {
    // Two separate app instances over the same database stand in for a restart: the in-memory default store would
    // lose the session here, which is exactly the defect.
    config.passwordHash = bcrypt.hashSync('testpassword', 4);

    const first = request.agent(createApp(db));
    const login = await first.post('/auth/login').send({ password: 'testpassword' });
    expect(login.status).toBe(200);
    const cookie = login.headers['set-cookie'];
    expect(cookie).toBeDefined();

    const sessions = db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number };
    expect(sessions.n).toBe(1);

    const second = request.agent(createApp(db));
    const resumed = await second.get('/auth/session').set('cookie', String(cookie));
    expect(resumed.body.authenticated).toBe(true);

    // And the owner's data route works on the resumed session.
    const transcripts = await second.get('/api/transcripts').set('cookie', String(cookie));
    expect(transcripts.status).toBe(200);
  });

  it('reports the documented sweep cadence', () => {
    expect(SESSION_SWEEP_INTERVAL_MS).toBe(60 * 60 * 1000);
  });
});
