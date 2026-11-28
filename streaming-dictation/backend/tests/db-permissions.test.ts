import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initDatabase } from '../src/db';

/**
 * Finding #1: the transcript database and its WAL files held the owner's dictation history world-readable
 * (data dir 0755, transcripts.db/-wal/-shm 0644). The database holds private operational instructions, so the
 * data directory must be 0700 and every file 0600, including a directory that already existed at 0755.
 */

function modeOf(target: string): string {
  return (fs.statSync(target).mode & 0o777).toString(8);
}

const dirs: string[] = [];

function newDataDir(mode = 0o755): { dir: string; dbPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-db-perms-'));
  dirs.push(root);
  const dir = path.join(root, 'data');
  fs.mkdirSync(dir, { recursive: true, mode });
  fs.chmodSync(dir, mode);
  return { dir, dbPath: path.join(dir, 'transcripts.db') };
}

afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

describe('transcript database permissions', () => {
  it('tightens an existing 0755 data directory to 0700 and the database to 0600', () => {
    const { dir, dbPath } = newDataDir(0o755);

    const db = initDatabase(dbPath);
    db.close();

    expect(modeOf(dir)).toBe('700');
    expect(modeOf(dbPath)).toBe('600');
  });

  it('makes the WAL and shared-memory files owner-only as well', () => {
    const { dir, dbPath } = newDataDir(0o755);

    const db = initDatabase(dbPath);
    // A first write is what materialises the WAL frames; the -shm index exists while the connection is open.
    db.prepare(
      `INSERT INTO transcripts (id, expires_at, raw_text) VALUES ('perm1', datetime('now', '+1 day'), 'private words')`
    ).run();

    const files = ['transcripts.db', 'transcripts.db-wal', 'transcripts.db-shm'];
    const present = files.filter((name) => fs.existsSync(path.join(dir, name)));
    // The database, WAL and SHM all exist in WAL mode with an open writer connection.
    expect(present).toEqual(files);
    for (const name of present) {
      expect(modeOf(path.join(dir, name)), `${name} mode`).toBe('600');
    }

    db.close();
  });

  it('creates a missing data directory owner-only', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-db-perms-'));
    dirs.push(root);
    const dir = path.join(root, 'nested', 'data');
    const dbPath = path.join(dir, 'transcripts.db');

    const db = initDatabase(dbPath);
    db.close();

    expect(modeOf(dir)).toBe('700');
    expect(modeOf(dbPath)).toBe('600');
  });

  it('leaves an in-memory database alone (no chmod of the working directory)', () => {
    const before = (fs.statSync('.').mode & 0o777).toString(8);
    const db = initDatabase(':memory:');
    db.close();
    expect((fs.statSync('.').mode & 0o777).toString(8)).toBe(before);
  });
});
