/**
 * Owner report, 2026-12-07: short Wheelhouse dictations sometimes lose words ("So go to the", 3.6 s).
 *
 * Root cause: the speculative pass starts 3 s into a recording with the chunks it has then. `/finish` reused it
 * whenever fewer than 30% of the chunks were new, and scaled the expected duration down to match, so the audio
 * that arrived after the speculative pass (up to 29% of the recording, i.e. the end of a short command) was never
 * transcribed and nothing flagged it.
 *
 * The contract fixed here: a speculative result is only reused when it heard every chunk. Otherwise `/finish`
 * transcribes the whole recording.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createTestApp, createTestDb } from './setup';
import { config } from '../src/config';

vi.mock('../src/services/cleanup', () => ({
  cleanupTranscript: vi.fn(async (text: string) => ({ cleanedText: text, model: 'test-cleanup' })),
}));

import { recordingsRouter } from '../src/routes/recordings';

/** A fake xAI STT endpoint that answers with the chunk markers it actually received, in order. */
function fakeXai() {
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const body = Buffer.concat(parts).toString('latin1');
      const heard = body.match(/CHUNK\d/g) ?? [];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: heard.join(' ') }));
    });
  });
  return server;
}

describe('a speculative pass never hides the end of a recording', () => {
  let server: http.Server;
  let app: ReturnType<typeof createTestApp>;
  const saved: Record<string, string | undefined> = {};
  let savedKey = '';
  let clock = 1_000_000;

  beforeEach(async () => {
    server = fakeXai();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    saved.XAI_STT_URL = process.env.XAI_STT_URL;
    saved.LOCAL_ASR_URL = process.env.LOCAL_ASR_URL;
    process.env.XAI_STT_URL = `http://127.0.0.1:${port}/v1/stt`;
    process.env.LOCAL_ASR_URL = 'http://127.0.0.1:9/asr';
    savedKey = config.xaiApiKey;
    (config as { xaiApiKey: string }).xaiApiKey = 'test-xai-key';
    const db = createTestDb();
    app = createTestApp();
    app.use('/api/recordings', recordingsRouter(db, { now: () => clock }));
  });

  afterEach(async () => {
    (config as { xaiApiKey: string }).xaiApiKey = savedKey;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function stream(id: string, marker: string) {
    const res = await request(app)
      .post(`/api/recordings/${id}/stream`)
      .set('content-type', 'application/octet-stream')
      .send(Buffer.from(marker, 'latin1'));
    expect(res.status).toBe(200);
  }

  it('transcribes the chunks that arrived after the speculative pass (1 new of 4: under the old 30% rule)', async () => {
    const start = await request(app).post('/api/recordings/start').send({});
    const id = start.body.id as string;
    await stream(id, 'CHUNK1');
    await stream(id, 'CHUNK2');
    await stream(id, 'CHUNK3');

    // The speculative pass fires 3 s after /start with CHUNK1-3.
    await new Promise((resolve) => setTimeout(resolve, 3_300));
    await stream(id, 'CHUNK4');

    clock += 4_000;
    const finish = await request(app).post(`/api/recordings/${id}/finish`).send({});
    expect(finish.status).toBe(200);
    expect(finish.body.raw_text).toBe('CHUNK1 CHUNK2 CHUNK3 CHUNK4');
  }, 20_000);

  it('still reuses the speculative pass when nothing arrived after it', async () => {
    const start = await request(app).post('/api/recordings/start').send({});
    const id = start.body.id as string;
    await stream(id, 'CHUNK1');
    await stream(id, 'CHUNK2');
    await new Promise((resolve) => setTimeout(resolve, 3_300));

    clock += 4_000;
    const finish = await request(app).post(`/api/recordings/${id}/finish`).send({});
    expect(finish.status).toBe(200);
    expect(finish.body.raw_text).toBe('CHUNK1 CHUNK2');
  }, 20_000);
});
