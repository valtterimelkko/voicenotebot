import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDb } from './setup';
import { runRetentionCleanup, scheduleRetention, RETENTION_SWEEP_INTERVAL_MS } from '../src/services/retention';

describe('runRetentionCleanup', () => {
  let db: ReturnType<typeof createTestDb>;

  beforeEach(() => {
    db = createTestDb();
  });

  it('deletes transcripts with expires_at in the past', () => {
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text, cleaned_text, preview_text) VALUES (?, datetime('now', '-1 day'), ?, ?, ?)`
    ).run('expired1', 'old text', 'old text', 'old text');

    const deleted = runRetentionCleanup(db, 14);
    expect(deleted).toBe(1);

    const remaining = db.prepare('SELECT * FROM transcripts').all();
    expect(remaining).toHaveLength(0);
  });

  it('keeps transcripts with expires_at in the future', () => {
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text, cleaned_text, preview_text) VALUES (?, datetime('now', '+7 days'), ?, ?, ?)`
    ).run('active1', 'active text', 'active text', 'active text');

    const deleted = runRetentionCleanup(db, 14);
    expect(deleted).toBe(0);

    const remaining = db.prepare('SELECT * FROM transcripts').all();
    expect(remaining).toHaveLength(1);
  });

  it('deletes only expired transcripts, keeps active ones', () => {
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text, cleaned_text, preview_text) VALUES (?, datetime('now', '-1 day'), ?, ?, ?)`
    ).run('expired1', 'old', 'old', 'old');
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text, cleaned_text, preview_text) VALUES (?, datetime('now', '+7 days'), ?, ?, ?)`
    ).run('active1', 'new', 'new', 'new');

    const deleted = runRetentionCleanup(db, 14);
    expect(deleted).toBe(1);

    const remaining = db.prepare("SELECT id FROM transcripts WHERE expires_at > datetime('now')").all() as { id: string }[];
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe('active1');
  });

  it('returns 0 when no transcripts exist', () => {
    const deleted = runRetentionCleanup(db, 14);
    expect(deleted).toBe(0);
  });

  it('deletes multiple expired transcripts', () => {
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text, cleaned_text, preview_text) VALUES (?, datetime('now', '-1 day'), ?, ?, ?)`
    ).run('exp1', 'a', 'a', 'a');
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text, cleaned_text, preview_text) VALUES (?, datetime('now', '-2 days'), ?, ?, ?)`
    ).run('exp2', 'b', 'b', 'b');
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text, cleaned_text, preview_text) VALUES (?, datetime('now', '+1 day'), ?, ?, ?)`
    ).run('act1', 'c', 'c', 'c');

    const deleted = runRetentionCleanup(db, 14);
    expect(deleted).toBe(2);

    const remaining = db.prepare('SELECT * FROM transcripts').all();
    expect(remaining).toHaveLength(1);
    expect((remaining[0] as any).id).toBe('act1');
  });

  it('defaults new installs to the documented 14-day retention', () => {
    const row = db.prepare('SELECT retention_days FROM user_settings WHERE id = 1').get() as { retention_days: number };
    expect(row.retention_days).toBe(14);
  });
});

/**
 * Finding #8: the sweep used to run once a week and never at boot, so the advertised 14-day history could
 * persist for about three weeks and a restart postponed enforcement further. It must run hourly, and once at
 * boot so a service that restarts often still enforces retention.
 */
describe('scheduleRetention', () => {
  let db: ReturnType<typeof createTestDb>;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function insertExpired(id: string): void {
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text) VALUES (?, datetime('now', '-1 day'), 'private words')`
    ).run(id);
  }

  function ids(): string[] {
    return (db.prepare('SELECT id FROM transcripts ORDER BY id').all() as { id: string }[]).map((row) => row.id);
  }

  it('sweeps once at boot, before the first interval elapses', () => {
    insertExpired('boot-expired');

    const timer = scheduleRetention(db, 14);

    expect(ids()).toEqual([]);
    clearInterval(timer);
  });

  it('sweeps hourly, not weekly', () => {
    expect(RETENTION_SWEEP_INTERVAL_MS).toBe(60 * 60 * 1000);
    vi.useFakeTimers();

    const timer = scheduleRetention(db, 14);

    insertExpired('hour-1');
    vi.advanceTimersByTime(59 * 60 * 1000);
    expect(ids()).toEqual(['hour-1']);

    vi.advanceTimersByTime(60 * 1000);
    expect(ids()).toEqual([]);

    insertExpired('hour-2');
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(ids()).toEqual([]);

    clearInterval(timer);
  });

  it('keeps unexpired transcripts across sweeps', () => {
    vi.useFakeTimers();
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text) VALUES ('kept', datetime('now', '+13 days'), 'later')`
    ).run();

    const timer = scheduleRetention(db, 14);
    vi.advanceTimersByTime(3 * 60 * 60 * 1000);

    expect(ids()).toEqual(['kept']);
    clearInterval(timer);
  });
});
