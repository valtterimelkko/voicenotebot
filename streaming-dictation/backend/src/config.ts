import fs from 'fs';
import path from 'path';
import { DEFAULT_BENCH_CAPTURE_DIR, DEFAULT_BENCH_CAPTURE_FILE } from './services/bench-capture';

/**
 * Read the local service token, warning when a configured file cannot be read.
 *
 * Returning an empty token silently made a permission problem indistinguishable from "no token configured", which
 * shows up only as the Wheelhouse's dictation mic being refused with 401 and nothing in the log (reviewer finding 2,
 * 2026-11-28). The token itself is never logged.
 */
export function readServiceToken(file: string | undefined): string {
  if (!file) return '';
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    console.warn(
      `service token could not be read from SERVICE_TOKEN_FILE=${file} ` +
        `(${err instanceof Error ? err.message : String(err)}): the recording routes will accept no service token`,
    );
    return '';
  }
}

/** The public development secret. Never acceptable in production (audit finding 4, 2026-11-27). */
export const SESSION_SECRET_PLACEHOLDER = 'dev-secret-change-in-prod';
const MIN_PRODUCTION_SECRET_LENGTH = 32;

/**
 * Where the backend listens by default: loopback for host-local callers, plus the docker bridge a containerised
 * reverse proxy reaches (see `config.hosts`).
 */
export const DEFAULT_LISTEN_HOSTS = ['127.0.0.1', '172.18.0.1'];

/**
 * Turn the `HOST` setting into the list of interfaces to bind, one listener each.
 *
 * Loopback is always included, so a host-local client (the Wheelhouse command centre's dictation mic, `curl
 * localhost`) keeps working whatever else is configured. A wildcard is dropped: naming the interfaces is the whole
 * point of audit finding 10 — the old code listened on every interface, including the public one.
 */
export function resolveListenHosts(raw?: string): string[] {
  const requested = (raw ?? '')
    .split(/[,\s]+/)
    .map((host) => host.trim())
    .filter(Boolean)
    .filter((host) => host !== '0.0.0.0' && host !== '::' && host !== '*');
  const hosts = requested.length > 0 ? requested : DEFAULT_LISTEN_HOSTS;
  return [...new Set(['127.0.0.1', ...hosts])];
}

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
   * The interfaces to listen on — one listener each, never a wildcard (audit finding 10).
   *
   * There are two consumers on this host and both must keep working (reviewer finding 1, 2026-11-28): Caddy runs in a
   * Docker container and reaches the backend as `host.docker.internal:3100`, the docker bridge address
   * (172.18.0.1); the Wheelhouse command centre calls `http://127.0.0.1:3100/api/recordings` from the host. A single
   * Node listener binds one address, so a single address would cut one of them off.
   */
  hosts: resolveListenHosts(process.env.HOST),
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
  /**
   * Bench capture for the B6 real-voice benchmark (owner, 2026-12-14): while this counter file says `remaining` > 0,
   * finished dictations keep their chunks and metadata under `benchCaptureDir`. Both are read at each finish, so
   * arming and disarming need no restart; empty turns capture off.
   */
  benchCaptureFile: process.env.BENCH_CAPTURE_FILE ?? DEFAULT_BENCH_CAPTURE_FILE,
  benchCaptureDir: process.env.BENCH_CAPTURE_DIR ?? DEFAULT_BENCH_CAPTURE_DIR,
  /** ffmpeg, used only to re-decode a recording the upstream transcribed only in part. */
  ffmpegPath: process.env.FFMPEG_PATH || '/usr/bin/ffmpeg',
  /**
   * Laboratory proof switch (owner, 2026-11-12): take every dictation through the ffmpeg conversion, so the whole
   * path can be exercised on the lab backend with a real long recording. Off unless `FORCE_AUDIO_NORMALISE=1`.
   */
  forceAudioNormalise: process.env.FORCE_AUDIO_NORMALISE === '1',
};
