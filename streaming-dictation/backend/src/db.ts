import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

/** Owner-only permissions for the dictation history (finding #1, 2026-11-27). */
export const DATA_DIR_MODE = 0o700;
export const DB_FILE_MODE = 0o600;

function isInMemory(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file::memory:') || dbPath.includes('mode=memory');
}

/**
 * Tighten the data directory and the database files to owner-only.
 *
 * Transcripts are private operational instructions and may hold credentials or personal information, so the
 * history must not be readable by other local users or a compromised low-privilege service. The database, its
 * WAL and its shared-memory index are all owner-only; the service unit also sets `UMask=0077` so files SQLite
 * creates later inherit the same mode.
 */
export function restrictDatabasePermissions(dbPath: string): void {
  if (isInMemory(dbPath)) return;
  const dir = path.dirname(dbPath);
  for (const [target, mode] of [
    [dir, DATA_DIR_MODE],
    [dbPath, DB_FILE_MODE],
    [`${dbPath}-wal`, DB_FILE_MODE],
    [`${dbPath}-shm`, DB_FILE_MODE],
  ] as const) {
    try {
      fs.chmodSync(target, mode);
    } catch {
      // Not created yet (or already gone): the next call, and the unit's UMask, cover it.
    }
  }
}

export function initDatabase(dbPath: string): Database.Database {
  const inMemory = isInMemory(dbPath);
  if (!inMemory) {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: DATA_DIR_MODE });
    }
    // An existing directory may predate this rule (0755 at HEAD): tighten it, not only new ones.
    restrictDatabasePermissions(dbPath);
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // WAL mode just created `-wal`/`-shm` with the process umask: tighten them again now that they exist.
  if (!inMemory) restrictDatabasePermissions(dbPath);

  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      expired_at INTEGER NOT NULL,
      sess TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transcripts (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      preview_text TEXT NOT NULL DEFAULT '',
      raw_text TEXT NOT NULL DEFAULT '',
      cleaned_text TEXT NOT NULL DEFAULT '',
      cleanup_model TEXT NOT NULL DEFAULT '',
      stt_model TEXT NOT NULL DEFAULT '',
      used_fallback INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER,
      status TEXT NOT NULL DEFAULT 'completed'
    );

    CREATE INDEX IF NOT EXISTS idx_transcripts_created_at ON transcripts(created_at);
    CREATE INDEX IF NOT EXISTS idx_transcripts_expires_at ON transcripts(expires_at);

    CREATE TABLE IF NOT EXISTS user_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      default_cleanup_model TEXT NOT NULL DEFAULT 'gpt-5-nano',
      retention_days INTEGER NOT NULL DEFAULT 14,
      stt_vocabulary TEXT NOT NULL DEFAULT '',
      stt_language TEXT NOT NULL DEFAULT 'en'
    );
  `);

  // Migration: add stt_vocabulary column to existing databases that predate it
  try {
    db.exec(`ALTER TABLE user_settings ADD COLUMN stt_vocabulary TEXT NOT NULL DEFAULT ''`);
  } catch {
    // Column already exists — ignore error
  }

  // Migration: pin the STT language. Whisper's per-clip language auto-detect
  // misfires on short/ambiguous audio and returns the transcript in the wrong
  // language (observed: English dictations returned as Spanish/Icelandic).
  // Existing rows default to 'en'; 'auto' restores the old behaviour.
  try {
    db.exec(`ALTER TABLE user_settings ADD COLUMN stt_language TEXT NOT NULL DEFAULT 'en'`);
  } catch {
    // Column already exists — ignore error
  }

  // Ensure the default settings row exists
  db.exec(`
    INSERT OR IGNORE INTO user_settings (id, default_cleanup_model, retention_days, stt_vocabulary) VALUES (1, 'gpt-5-nano', 14, '');
  `);

  // Migration: the Kimi API key was deleted and Kimi cleanup is no longer
  // supported. Normalise any pre-existing row still pointing at 'kimi' to
  // the OpenAI gpt-5-nano cleanup model.
  db.exec(`
    UPDATE user_settings SET default_cleanup_model = 'gpt-5-nano' WHERE default_cleanup_model = 'kimi';
  `);

  if (!inMemory) restrictDatabasePermissions(dbPath);

  return db;
}

export type DB = Database.Database;
