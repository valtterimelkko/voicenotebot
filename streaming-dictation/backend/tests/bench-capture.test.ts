/**
 * Bench capture (B6 real-voice benchmark, owner 2026-12-14): while the counter file says `remaining` > 0, every
 * finished dictation — completed or failed — keeps its original audio chunks and a `meta.json` in
 * `<capture-dir>/<created-at>-<id>/`, and the counter drops by one. Production otherwise keeps no audio except the
 * failed-audio store (24 h). Arming and disarming are a file edit: the counter is read at each finish, never at start.
 *
 * The hard boundary is the owner's dictation: a capture problem may never change, delay or fail a `/finish` answer,
 * and nothing may be kept while unarmed or into a directory inside a git repository.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from '../src/config';
import { createTestApp, createTestDb } from './setup';

vi.mock('../src/services/stt', () => ({
  transcribeWithFallback: vi.fn(async () => ({ text: 'hello there', model: 'test-model', usedFallback: false })),
  startSpeculativeTranscription: vi.fn(() => ({
    promise: Promise.reject(new Error('speculative disabled in this suite')).catch((err: Error) => ({
      ok: false as const,
      error: err.message,
    })),
    chunkCount: 1,
    startedAt: 0,
  })),
  shouldUseSpeculative: vi.fn(() => false),
}));

vi.mock('../src/services/cleanup', () => ({
  cleanupTranscript: vi.fn(async (text: string) => ({ cleanedText: text, model: 'cleanup-model' })),
}));

import { recordingsRouter } from '../src/routes/recordings';
import { readBenchCounter } from '../src/services/bench-capture';
import { transcribeWithFallback } from '../src/services/stt';

const mockedTranscribe = vi.mocked(transcribeWithFallback);

const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
const TAIL = Buffer.from([9, 8, 7]);
const DURATION_MS = 2_500;

interface SavedConfig {
  failedAudioDir: string;
  benchCaptureFile: string;
  benchCaptureDir: string;
  serviceToken: string;
  forceAudioNormalise: boolean;
}

describe('bench capture at /finish', () => {
  let app: ReturnType<typeof createTestApp>;
  let db: ReturnType<typeof createTestDb>;
  let root: string;
  let counterFile: string;
  let captureDir: string;
  let clock: number;
  const saved: Partial<SavedConfig> = {};

  function patch<K extends keyof SavedConfig>(key: K, value: SavedConfig[K]) {
    if (!(key in saved)) saved[key] = config[key] as SavedConfig[K];
    (config as unknown as Record<string, unknown>)[key] = value;
  }

  function arm(remaining: number) {
    fs.mkdirSync(path.dirname(counterFile), { recursive: true });
    fs.writeFileSync(counterFile, `${JSON.stringify({ remaining })}\n`);
  }

  function readCounter(): number {
    return (JSON.parse(fs.readFileSync(counterFile, 'utf8')) as { remaining: number }).remaining;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockedTranscribe.mockResolvedValue({ text: 'hello there', model: 'test-model', usedFallback: false });
    clock = 1_000_000;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-capture-'));
    counterFile = path.join(root, 'config', 'bench-capture.json');
    captureDir = path.join(root, 'captures');
    patch('failedAudioDir', '');
    patch('benchCaptureFile', counterFile);
    patch('benchCaptureDir', captureDir);
    patch('serviceToken', '');
    patch('forceAudioNormalise', false);
    db = createTestDb();
    app = createTestApp();
    app.use('/api/recordings', recordingsRouter(db, { now: () => clock }));
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      (config as unknown as Record<string, unknown>)[key] = value;
    }
    for (const key of Object.keys(saved)) delete saved[key as keyof SavedConfig];
    fs.rmSync(root, { recursive: true, force: true });
  });

  interface Dictation {
    id: string;
    startedAt: Date;
    status: number;
    body: Record<string, unknown>;
  }

  async function dictate(chunks: Buffer[] = [WEBM, TAIL]): Promise<Dictation> {
    const start = await request(app).post('/api/recordings/start').send({});
    expect(start.status).toBe(200);
    const id = start.body.id as string;
    const startedAt = new Date(clock);
    for (const chunk of chunks) {
      const stream = await request(app)
        .post(`/api/recordings/${id}/stream`)
        .set('content-type', 'application/octet-stream')
        .send(chunk);
      expect(stream.status).toBe(200);
    }
    clock += DURATION_MS;
    const finish = await request(app).post(`/api/recordings/${id}/finish`).send({});
    return { id, startedAt, status: finish.status, body: finish.body };
  }

  function folders(): string[] {
    if (!fs.existsSync(captureDir)) return [];
    return fs.readdirSync(captureDir).sort();
  }

  it('armed with N=2 keeps the next two recordings, each with its chunks and metadata, then leaves 0', async () => {
    arm(2);

    const first = await dictate();
    const second = await dictate();
    const third = await dictate();

    expect([first.status, second.status, third.status]).toEqual([200, 200, 200]);
    const kept = folders();
    expect(kept).toHaveLength(2);
    expect(readCounter()).toBe(0);
    expect(readBenchCounter(counterFile)).toBe(0);

    for (const [dictation, folder] of [
      [first, kept[0]],
      [second, kept[1]],
    ] as const) {
      const entry = path.join(captureDir, folder);
      expect(folder.endsWith(`-${dictation.id}`)).toBe(true);
      expect(fs.statSync(entry).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(entry).sort()).toEqual(['chunk-000.bin', 'chunk-001.bin', 'meta.json']);

      const metaPath = path.join(entry, 'meta.json');
      expect(fs.statSync(metaPath).mode & 0o777).toBe(0o600);
      for (const name of ['chunk-000.bin', 'chunk-001.bin']) {
        expect(fs.statSync(path.join(entry, name)).mode & 0o777).toBe(0o600);
      }
      expect(fs.readFileSync(path.join(entry, 'chunk-000.bin')).equals(WEBM)).toBe(true);
      expect(fs.readFileSync(path.join(entry, 'chunk-001.bin')).equals(TAIL)).toBe(true);

      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
      expect(meta).toMatchObject({
        id: dictation.id,
        created_at: dictation.startedAt.toISOString(),
        duration_ms: DURATION_MS,
        chunks: [
          { index: 0, file: 'chunk-000.bin', size: WEBM.length, container: 'webm' },
          { index: 1, file: 'chunk-001.bin', size: TAIL.length, container: 'unknown' },
        ],
        stt_model: 'test-model',
        used_fallback: false,
        raw_text: 'hello there',
        cleaned_text: 'hello there',
        cleanup_model: dictation.body.cleanup_model,
        status: 'completed',
      });
    }
    expect(kept.some((folder) => folder.endsWith(`-${third.id}`))).toBe(false);
    expect(fs.statSync(captureDir).mode & 0o777).toBe(0o700);
  });

  it('captures a failed recording as well while armed', async () => {
    arm(1);
    mockedTranscribe.mockRejectedValueOnce(new Error('upstream is down'));

    const failed = await dictate();

    expect(failed.status).toBe(200);
    expect(failed.body.status).toBe('error');
    const kept = folders();
    expect(kept).toHaveLength(1);
    const meta = JSON.parse(fs.readFileSync(path.join(captureDir, kept[0], 'meta.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(meta).toMatchObject({ id: failed.id, status: 'error', raw_text: '', cleaned_text: '' });
    expect(readCounter()).toBe(0);
  });

  it('keeps nothing when the counter is missing, zero, invalid or not a positive integer', async () => {
    const cases: Array<{ name: string; content: string | null }> = [
      { name: 'missing', content: null },
      { name: 'zero', content: '{"remaining":0}' },
      { name: 'negative', content: '{"remaining":-3}' },
      { name: 'fractional', content: '{"remaining":1.5}' },
      { name: 'not a number', content: '{"remaining":"2"}' },
      { name: 'invalid json', content: 'not json at all' },
      { name: 'no remaining key', content: '{"count":2}' },
    ];
    for (const testCase of cases) {
      if (testCase.content === null) fs.rmSync(counterFile, { force: true });
      else {
        fs.mkdirSync(path.dirname(counterFile), { recursive: true });
        fs.writeFileSync(counterFile, testCase.content);
      }
      const dictation = await dictate();
      expect(dictation.status, testCase.name).toBe(200);
      expect(folders(), testCase.name).toEqual([]);
    }
  });

  it('never lets a capture write error change the /finish answer', async () => {
    arm(1);
    const blocker = path.join(root, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    patch('benchCaptureDir', path.join(blocker, 'sub'));

    const dictation = await dictate();

    expect(dictation.status).toBe(200);
    expect(dictation.body).toMatchObject({
      id: dictation.id,
      raw_text: 'hello there',
      cleaned_text: 'hello there',
      status: 'completed',
    });
    // No recording was kept, so the budget is not spent: the next finish may still capture.
    expect(readCounter()).toBe(1);
  });

  it('decrements the counter atomically, leaving only the valid counter file', async () => {
    arm(2);

    await dictate();

    expect(fs.readdirSync(path.dirname(counterFile))).toEqual(['bench-capture.json']);
    expect(JSON.parse(fs.readFileSync(counterFile, 'utf8'))).toEqual({ remaining: 1 });
  });

  it('refuses a destination inside a git repository', async () => {
    arm(1);
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    patch('benchCaptureDir', path.join(repo, 'out'));

    const dictation = await dictate();

    expect(dictation.status).toBe(200);
    expect(fs.readdirSync(repo)).toEqual(['.git']);
    expect(readCounter()).toBe(1);
  });
});
