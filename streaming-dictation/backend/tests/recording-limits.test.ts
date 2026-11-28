/**
 * Finding #5 (audit 2026-11-27): unbounded request bodies and recordings.
 *
 * Body parsing used to run before authentication with a 50 MB limit, so an unauthenticated client could make the
 * service allocate and parse 50 MB even though the answer was 401. After authentication there was no cap on a chunk,
 * on a whole recording, on its duration, and an abandoned recording (browser closed) stayed in memory for ever.
 *
 * These tests fix the contract: small JSON only, audio parsed behind authentication, per-chunk/per-recording byte
 * caps, a duration cap, and an idle sweeper.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import bcrypt from 'bcrypt';
import { config } from '../src/config';

// These tests are about resource limits, not transcription: never let a speculative pass reach a provider.
vi.mock('../src/services/stt', () => ({
  transcribeWithFallback: vi.fn(async () => ({ text: 'words', model: 'test', usedFallback: false })),
  startSpeculativeTranscription: vi.fn(() => ({
    promise: Promise.reject(new Error('speculative failed (ignored)')).catch((err: Error) => ({
      ok: false as const,
      error: err.message,
    })),
    chunkCount: 1,
    startedAt: 0,
  })),
  shouldUseSpeculative: vi.fn(() => false),
}));
import { createTestApp, createTestDb, createApp } from './setup';
import {
  recordingsRouter,
  sweepIdleRecordings,
  activeRecordingCount,
} from '../src/routes/recordings';

interface SavedConfig {
  maxChunkBytes: number;
  maxRecordingBytes: number;
  maxRecordingMs: number;
  recordingIdleMs: number;
  jsonBodyLimit: string;
  forceAudioNormalise: boolean;
  failedAudioDir: string;
  serviceToken: string;
}

describe('recording resource limits', () => {
  let app: ReturnType<typeof createTestApp>;
  let db: ReturnType<typeof createTestDb>;
  let clock: number;
  const saved: Partial<SavedConfig> = {};

  function patch<K extends keyof SavedConfig>(key: K, value: SavedConfig[K]) {
    if (!(key in saved)) saved[key] = config[key] as SavedConfig[K];
    (config as unknown as Record<string, unknown>)[key] = value;
  }

  beforeEach(() => {
    db = createTestDb();
    clock = 1_000_000;
    patch('forceAudioNormalise', false);
    patch('failedAudioDir', '');
    patch('serviceToken', '');
    patch('maxChunkBytes', 1024);
    patch('maxRecordingBytes', 4096);
    patch('maxRecordingMs', 60_000);
    patch('recordingIdleMs', 300_000);
    app = createTestApp();
    app.use('/api/recordings', recordingsRouter(db, { now: () => clock }));
  });

  afterEach(() => {
    // The active-recording map is process-wide: drop anything a test left behind.
    sweepIdleRecordings(Number.MAX_SAFE_INTEGER);
    for (const [key, value] of Object.entries(saved)) {
      (config as unknown as Record<string, unknown>)[key] = value;
    }
    for (const key of Object.keys(saved)) delete saved[key as keyof SavedConfig];
  });

  async function start(): Promise<string> {
    const res = await request(app).post('/api/recordings/start').send({});
    expect(res.status).toBe(200);
    return res.body.id as string;
  }

  function postChunk(id: string, size: number) {
    return request(app)
      .post(`/api/recordings/${id}/stream`)
      .set('content-type', 'application/octet-stream')
      .send(Buffer.alloc(size, 7));
  }

  it('refuses a chunk larger than the per-chunk cap', async () => {
    const id = await start();

    const res = await postChunk(id, 2048);

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/chunk/i);
    // Still usable: the refusal must not destroy the dictation in progress.
    expect((await postChunk(id, 512)).status).toBe(200);
  });

  it('refuses a recording that exceeds its total byte cap', async () => {
    patch('maxRecordingBytes', 3000);
    const id = await start();

    expect((await postChunk(id, 1024)).status).toBe(200);
    expect((await postChunk(id, 1024)).status).toBe(200);

    const over = await postChunk(id, 1024);
    expect(over.status).toBe(413);
    expect(over.body.error).toMatch(/too large|limit/i);
  });

  it('refuses a recording that runs past its duration cap', async () => {
    const id = await start();
    expect((await postChunk(id, 256)).status).toBe(200);

    clock += 61_000;
    const res = await postChunk(id, 256);

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too long|duration/i);
  });

  it('sweeps an abandoned recording after the idle timeout, and reports how many it removed', async () => {
    const id = await start();
    expect((await postChunk(id, 256)).status).toBe(200);
    expect(activeRecordingCount()).toBe(1);

    // Not yet idle: a long thinking pause must not lose the dictation.
    expect(sweepIdleRecordings(clock + 299_000)).toBe(0);
    expect(activeRecordingCount()).toBe(1);

    expect(sweepIdleRecordings(clock + 300_000)).toBe(1);
    expect(activeRecordingCount()).toBe(0);

    // The swept recording is gone for every later call.
    expect((await postChunk(id, 256)).status).toBe(404);
    const finish = await request(app).post(`/api/recordings/${id}/finish`).send({});
    expect(finish.status).toBe(404);
  });

  it('keeps a recording whose chunks keep arriving', async () => {
    patch('maxRecordingMs', 60 * 60 * 1000);
    const id = await start();
    expect((await postChunk(id, 256)).status).toBe(200);

    clock += 200_000;
    expect((await postChunk(id, 256)).status).toBe(200); // fresh activity resets the idle clock
    clock += 200_000;

    expect(sweepIdleRecordings(clock)).toBe(0);
    expect(activeRecordingCount()).toBe(1);
  });
});

describe('body parsing behind authentication', () => {
  let db: ReturnType<typeof createTestDb>;
  let app: ReturnType<typeof createApp>;
  let savedJsonLimit: string;
  let savedChunkLimit: number;

  beforeEach(() => {
    savedJsonLimit = config.jsonBodyLimit;
    savedChunkLimit = config.maxChunkBytes;
    db = createTestDb();
  });

  afterEach(() => {
    config.jsonBodyLimit = savedJsonLimit;
    config.maxChunkBytes = savedChunkLimit;
  });

  it('answers 401 for a large audio body without reading it', async () => {
    app = createApp(db);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // Announce 8 MB but never send it. A server that parses the body before authorising must wait for it (and
      // this test times out); a server that authorises first answers 401 straight away.
      let settled = false;
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/api/recordings/whatever/stream',
            headers: { 'content-type': 'application/octet-stream', 'content-length': String(8 * 1024 * 1024) },
          },
          (res) => {
            settled = true;
            res.resume();
            resolve(res.statusCode ?? 0);
            // The body is deliberately never finished: release the half-open socket so `server.close()` can return.
            req.destroy();
          },
        );
        req.setTimeout(4_000, () => {
          req.destroy(new Error('no response before the body finished: the body was parsed before auth'));
        });
        req.on('error', (err) => {
          // Destroying our own request after the response is expected; anything before it is a real failure.
          if (!settled) reject(err);
        });
        req.write(Buffer.alloc(1024, 1));
      });

      expect(status).toBe(401);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects an oversized JSON body cheaply', async () => {
    config.jsonBodyLimit = '8kb';
    app = createApp(db);

    const res = await request(app)
      .post('/auth/login')
      .send({ password: 'x'.repeat(64 * 1024) });

    expect(res.status).toBe(413);
  });

  it('names the audio chunk limit when the body parser refuses an oversized chunk', async () => {
    config.maxChunkBytes = 1024;
    config.passwordHash = bcrypt.hashSync('testpassword', 4);
    app = createApp(db);

    const agent = request.agent(app);
    await agent.post('/auth/login').send({ password: 'testpassword' });
    const start = await agent.post('/api/recordings/start');
    expect(start.status).toBe(200);

    const res = await agent
      .post(`/api/recordings/${start.body.id}/stream`)
      .set('content-type', 'application/octet-stream')
      .send(Buffer.alloc(4096, 1));

    expect(res.status).toBe(413);
    expect(res.body.error).toBe('Audio chunk is too large');
  });
});
