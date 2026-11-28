/**
 * Finding #6 (audit 2026-11-27): a speculative transcription promise could reject with nobody listening.
 *
 * `startSpeculativeTranscription` was fire-and-forget. If every STT tier failed before `/finish` attached its await,
 * or the recording was aborted, or the result was discarded because too much audio had arrived, Node saw an
 * unhandled rejection, which can terminate the process and lose every in-flight dictation.
 *
 * The contract fixed here: the speculative promise never rejects. It settles to `null` on failure, so every path
 * (used, discarded, aborted, swept) is safe, and `/finish` retries the transcription properly instead of surfacing
 * a rejection as a crash.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createTestApp, createTestDb } from './setup';
import { config } from '../src/config';

const { xaiCalls } = vi.hoisted(() => ({ xaiCalls: { count: 0 } }));

// Every STT tier fails: xAI, local ASR and the OpenAI client the connection pool would hand out.
vi.mock('../src/services/connectionPool', () => ({
  getSharedOpenAIClient: () => ({
    audio: {
      transcriptions: {
        create: async () => {
          xaiCalls.count += 1;
          throw new Error('openai tier is down');
        },
      },
    },
  }),
  warmupConnections: async () => undefined,
  isWarmedUp: () => true,
  resetForTesting: () => undefined,
}));

vi.mock('../src/services/cleanup', () => ({
  cleanupTranscript: vi.fn(async (text: string) => ({ cleanedText: text, model: 'gpt-5-nano' })),
}));

import { startSpeculativeTranscription } from '../src/services/stt';
import { recordingsRouter, activeRecordingCount, sweepIdleRecordings } from '../src/routes/recordings';

describe('speculative transcription never rejects', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    xaiCalls.count = 0;
    saved.XAI_STT_URL = process.env.XAI_STT_URL;
    saved.LOCAL_ASR_URL = process.env.LOCAL_ASR_URL;
    // Nothing listens on either endpoint, so every tier fails locally with no network traffic.
    process.env.XAI_STT_URL = 'http://127.0.0.1:9/v1/stt';
    process.env.LOCAL_ASR_URL = 'http://127.0.0.1:9/asr';
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('settles to null when every tier fails, instead of rejecting', async () => {
    const spec = startSpeculativeTranscription([Buffer.from('not really audio')]);

    // Must resolve, not throw: this is what makes a fire-and-forget call safe.
    await expect(spec.promise).resolves.toBeNull();
  });

  it('leaves no unhandled rejection when the result is never awaited', async () => {
    const seen: unknown[] = [];
    const onRejection = (reason: unknown) => {
      seen.push(reason);
    };
    process.on('unhandledRejection', onRejection);

    try {
      startSpeculativeTranscription([Buffer.from('never awaited')]);
      // Give the failing tiers time to settle inside the same turn, then yield once more.
      await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setImmediate(resolve));

      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

describe('the recordings router settles speculative work on every path', () => {
  let app: ReturnType<typeof createTestApp>;
  let db: ReturnType<typeof createTestDb>;
  let clock: number;

  beforeEach(() => {
    xaiCalls.count = 0;
    process.env.XAI_STT_URL = 'http://127.0.0.1:9/v1/stt';
    process.env.LOCAL_ASR_URL = 'http://127.0.0.1:9/asr';
    clock = 1_000_000;
    db = createTestDb();
    app = createTestApp();
    app.use('/api/recordings', recordingsRouter(db, { now: () => clock }));
  });

  async function startRecording(): Promise<string> {
    const res = await request(app).post('/api/recordings/start').send({});
    expect(res.status).toBe(200);
    return res.body.id as string;
  }

  it('finishes a recording whose speculative pass failed, without crashing', async () => {
    const seen: unknown[] = [];
    const onRejection = (reason: unknown) => {
      seen.push(reason);
    };
    process.on('unhandledRejection', onRejection);

    try {
      const id = await startRecording();
      await request(app)
        .post(`/api/recordings/${id}/stream`)
        .set('content-type', 'application/octet-stream')
        .send(Buffer.alloc(256, 3));

      // Let the 3 s speculative timer fire and its tiers fail while nobody is awaiting.
      await new Promise((resolve) => setTimeout(resolve, 3_200));

      clock += 5_000;
      const finish = await request(app).post(`/api/recordings/${id}/finish`).send({});

      // Transcription genuinely failed, so the row is an error row — but the service is alive and the answer is a
      // documented 200 with a flagged row, never a crash from an unhandled rejection.
      expect(finish.status).toBe(200);
      expect(finish.body.status).toBe('error');
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  }, 20_000);

  it('settles speculative work when the recording is aborted', async () => {
    const seen: unknown[] = [];
    const onRejection = (reason: unknown) => {
      seen.push(reason);
    };
    process.on('unhandledRejection', onRejection);

    try {
      const id = await startRecording();
      await request(app)
        .post(`/api/recordings/${id}/stream`)
        .set('content-type', 'application/octet-stream')
        .send(Buffer.alloc(256, 3));
      await new Promise((resolve) => setTimeout(resolve, 3_200));

      const abort = await request(app).post(`/api/recordings/${id}/abort`).send({});
      expect(abort.status).toBe(200);
      expect(abort.body.existed).toBe(true);
      expect(activeRecordingCount()).toBe(0);

      await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setImmediate(resolve));
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  }, 20_000);

  it('settles speculative work when the idle sweeper drops the recording', async () => {
    const seen: unknown[] = [];
    const onRejection = (reason: unknown) => {
      seen.push(reason);
    };
    process.on('unhandledRejection', onRejection);

    try {
      const id = await startRecording();
      await request(app)
        .post(`/api/recordings/${id}/stream`)
        .set('content-type', 'application/octet-stream')
        .send(Buffer.alloc(256, 3));
      await new Promise((resolve) => setTimeout(resolve, 3_200));

      clock += config.recordingIdleMs;
      expect(sweepIdleRecordings(clock)).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setImmediate(resolve));
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  }, 20_000);
});
