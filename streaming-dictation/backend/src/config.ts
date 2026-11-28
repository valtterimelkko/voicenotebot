import fs from 'fs';
import path from 'path';

function readServiceToken(file: string | undefined): string {
  if (!file) return '';
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/** The public development secret. Never acceptable in production (audit finding 4, 2026-11-27). */
export const SESSION_SECRET_PLACEHOLDER = 'dev-secret-change-in-prod';
const MIN_PRODUCTION_SECRET_LENGTH = 32;

/**
 * The session-signing secret, resolved so that a production start fails closed.
 *
 * A missing secret used to fall back to the public placeholder, so a misconfigured production deployment signed
 * session cookies with a string anyone can read, which is cookie forgery for a single shared password. In
 * production the secret must be present, at least 32 characters and not the placeholder; development keeps the
 * convenient default.
 */
export function resolveSessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const nodeEnv = env.NODE_ENV || 'development';
  const secret = env.SESSION_SECRET ?? '';
  if (nodeEnv !== 'production') return secret || SESSION_SECRET_PLACEHOLDER;
  if (!secret) {
    throw new Error(
      'SESSION_SECRET is required when NODE_ENV=production: refusing to start with the built-in development secret.'
    );
  }
  if (secret === SESSION_SECRET_PLACEHOLDER) {
    throw new Error(
      'SESSION_SECRET is the public development placeholder: set a real random secret for production.'
    );
  }
  if (secret.length < MIN_PRODUCTION_SECRET_LENGTH) {
    throw new Error(
      `SESSION_SECRET must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production.`
    );
  }
  return secret;
}

export const config = {
  port: parseInt(process.env.PORT || '3100', 10),
  /**
   * The interface to listen on (audit finding 10). Node's default is every interface, which published the backend
   * to the world whenever the host firewall was missing. Loopback is the safe default; a reverse proxy that runs in
   * a container on this host reaches the backend through the docker bridge, so that deployment sets `HOST` explicitly
   * (documented in OPERATIONS.md).
   */
  host: process.env.HOST || '127.0.0.1',
  nodeEnv: process.env.NODE_ENV || 'development',
  sessionSecret: resolveSessionSecret(),
  passwordHash: process.env.PASSWORD_HASH || '',
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  /** A local caller's bearer token for the recording routes only (the Wheelhouse on this host); empty = none. */
  serviceToken: readServiceToken(process.env.SERVICE_TOKEN_FILE),
  xaiApiKey: process.env.XAI_API_KEY || '',
  openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
  defaultCleanupModel: (process.env.DEFAULT_CLEANUP_MODEL || 'google/gemma-4-26b-a4b-it') as 'google/gemma-4-26b-a4b-it',
  retentionDays: parseInt(process.env.RETENTION_DAYS || '14', 10),
  /** Login throttling (audit finding 3): failures allowed per address and globally within the window. */
  loginMaxAttempts: parseInt(process.env.LOGIN_MAX_ATTEMPTS || '5', 10),
  loginGlobalMaxAttempts: parseInt(process.env.LOGIN_GLOBAL_MAX_ATTEMPTS || '50', 10),
  loginWindowMs: parseInt(process.env.LOGIN_WINDOW_MS || String(15 * 60 * 1000), 10),
  databasePath: process.env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'transcripts.db'),
  sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
  /** JSON bodies the API actually needs (settings, a password): small, and parsed only after the session (finding 5). */
  jsonBodyLimit: process.env.JSON_BODY_LIMIT || '64kb',
  /** One audio chunk: the recorder sends a second at a time, so this is a generous backstop, not a target. */
  maxChunkBytes: parseInt(process.env.MAX_CHUNK_BYTES || String(1024 * 1024), 10),
  /** One whole recording held in memory (finding 5). ~10 MB is a fifteen-minute dictation. */
  maxRecordingBytes: parseInt(process.env.MAX_RECORDING_BYTES || String(64 * 1024 * 1024), 10),
  /** Wall-clock cap for one recording: two hours, well past any dictation the owner makes. */
  maxRecordingMs: parseInt(process.env.MAX_RECORDING_MS || String(2 * 60 * 60 * 1000), 10),
  /** How long an abandoned recording (browser closed, phone asleep) may sit in memory before the sweeper drops it. */
  recordingIdleMs: parseInt(process.env.RECORDING_IDLE_MS || String(15 * 60 * 1000), 10),
  /** Failed dictations keep their audio here for a day (owner, 2026-10-30); empty turns it off. */
  failedAudioDir: process.env.FAILED_AUDIO_DIR ?? path.join(__dirname, '..', 'data', 'failed-audio'),
  /** ffmpeg, used only to re-decode a recording the upstream transcribed only in part. */
  ffmpegPath: process.env.FFMPEG_PATH || '/usr/bin/ffmpeg',
  /**
   * Laboratory proof switch (owner, 2026-11-12): take every dictation through the ffmpeg conversion, so the whole
   * path can be exercised on the lab backend with a real long recording. Off unless `FORCE_AUDIO_NORMALISE=1`.
   */
  forceAudioNormalise: process.env.FORCE_AUDIO_NORMALISE === '1',
};
