import fs from 'fs';
import path from 'path';
import { logger } from './logger';
import { sniffContainer } from './failed-audio';

/**
 * Bench capture for the B6 real-voice benchmark (owner, 2026-12-14).
 *
 * Production keeps no audio except the failed-audio store (24 h). The benchmark needs the *real* voice of the next
 * N dictations, so the owner agreed that while a counter file says `remaining` > 0, every finished recording —
 * completed or failed — keeps its original chunks and a metadata file, and the counter drops by one.
 *
 * Boundaries, all deliberate:
 * - Arming, disarming and the count are a file edit: the counter is read at each finish, never at start, so no restart.
 * - Missing, unreadable, invalid or non-positive counter means capture is off.
 * - The capture folder is owner-only (0700) with owner-only files (0600), and is refused inside a git repository.
 * - A capture problem is logged without audio or transcript text and swallowed: the owner's dictation is never
 *   changed, delayed by a provider call, or failed by it.
 * - Nothing here prunes the folder; the benchmark owner deletes it afterwards.
 */

export const DEFAULT_BENCH_CAPTURE_FILE = '/root/.config/streaming-dictation/bench-capture.json';
export const DEFAULT_BENCH_CAPTURE_DIR = '/var/lib/stt-bench/real-voice';

export interface BenchCaptureInput {
  /** JSON `{"remaining": <int>}`; read at finish, so arming needs no restart. */
  counterFile: string;
  /** Destination root; one `<created-at>-<id>/` folder per captured recording. */
  dir: string;
  id: string;
  /** Recording start, ms since the epoch: names the folder and is written as `created_at`. */
  createdAt: number;
  durationMs: number;
  chunks: Buffer[];
  sttModel: string;
  usedFallback: boolean;
  rawText: string;
  cleanedText: string;
  cleanupModel: string;
  status: 'completed' | 'error';
}

export interface BenchCaptureOutcome {
  captured: boolean;
  /** The counter after a successful capture, or as read when nothing was kept; null when capture is unconfigured. */
  remaining: number | null;
}

const SAFE_ID = /^[A-Za-z0-9-]+$/;

interface BenchCounter {
  remaining?: unknown;
}

/** The armed count; 0 (off) whenever the file is missing, unreadable or not a positive integer. Never throws. */
export function readBenchCounter(file: string): number {
  if (!file) return 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as BenchCounter;
    const remaining = parsed?.remaining;
    if (typeof remaining !== 'number' || !Number.isInteger(remaining) || remaining <= 0) return 0;
    return remaining;
  } catch {
    return 0;
  }
}

/**
 * Write the counter through a same-directory temporary file and an atomic rename, so a reader (or a crash) never sees
 * a half-written counter: either the old count or the new one.
 */
function writeBenchCounter(file: string, remaining: number): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, `${JSON.stringify({ remaining })}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Already gone, or never created: the counter file itself was never touched.
    }
    throw err;
  }
}

/** Whether `dir` or any of its parents is a git working tree (the benchmark audio must never enter a repo). */
export function isInsideGitRepo(dir: string): boolean {
  let current = path.resolve(dir);
  for (;;) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) return true;
    } catch {
      return false;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** `<created-at>-<id>`: an ISO timestamp with filesystem-safe separators, then the recording id. */
export function benchFolderName(createdAt: number, id: string): string {
  return `${new Date(createdAt).toISOString().replace(/[:.]/g, '-')}-${id}`;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Keep this recording if the counter is armed, then decrement it. Returns what happened; never throws.
 *
 * Synchronous from the counter read to the decrement on purpose: Node cannot interleave another finish's
 * read-modify-write in between, so two near-simultaneous finishes cannot both spend the last count.
 */
export function captureForBench(input: BenchCaptureInput): BenchCaptureOutcome {
  const { counterFile, dir } = input;
  if (!counterFile || !dir) return { captured: false, remaining: null };

  const remaining = readBenchCounter(counterFile);
  if (remaining <= 0) return { captured: false, remaining };

  const refuse = (reason: string, detail?: string): BenchCaptureOutcome => {
    logger.warn({
      event: 'bench_capture_refused',
      recordingId: input.id,
      reason,
      ...(detail === undefined ? {} : { detail }),
    });
    return { captured: false, remaining };
  };

  if (!SAFE_ID.test(input.id)) return refuse('unsafe-id');
  if (!Number.isFinite(input.createdAt)) return refuse('invalid-created-at');
  if (isInsideGitRepo(dir)) return refuse('inside-git-repo');

  let captured = false;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);

    const folder = path.join(dir, benchFolderName(input.createdAt, input.id));
    fs.mkdirSync(folder, { mode: 0o700 });
    fs.chmodSync(folder, 0o700);

    const chunks = input.chunks.map((chunk, index) => {
      const file = `chunk-${String(index).padStart(3, '0')}.bin`;
      const chunkPath = path.join(folder, file);
      fs.writeFileSync(chunkPath, chunk, { mode: 0o600 });
      fs.chmodSync(chunkPath, 0o600);
      return { index, file, size: chunk.length, container: sniffContainer(chunk) };
    });

    // Written last: a folder without a meta.json is an incomplete capture, never a benchmark recording.
    const meta = {
      id: input.id,
      created_at: new Date(input.createdAt).toISOString(),
      duration_ms: input.durationMs,
      chunk_count: chunks.length,
      chunks,
      stt_model: input.sttModel,
      used_fallback: input.usedFallback,
      raw_text: input.rawText,
      cleaned_text: input.cleanedText,
      cleanup_model: input.cleanupModel,
      status: input.status,
    };
    const metaPath = path.join(folder, 'meta.json');
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(metaPath, 0o600);
    captured = true;

    // Only spend the budget on a recording that was actually kept.
    writeBenchCounter(counterFile, remaining - 1);
    logger.info({
      event: 'bench_capture_kept',
      recordingId: input.id,
      remaining: remaining - 1,
      chunkCount: chunks.length,
    });
    return { captured: true, remaining: remaining - 1 };
  } catch (err) {
    // Never the audio or the transcript text: these logs live in journald.
    logger.warn({
      event: 'bench_capture_failed',
      recordingId: input.id,
      captured,
      error: errMessage(err),
    });
    return { captured, remaining };
  }
}
