/**
 * Reviewer finding 1 (correction round, 2026-11-28): the backend has two consumers on this host, not one.
 *
 * Caddy runs in a container and reaches the backend as `host.docker.internal:3100` — the docker bridge address
 * (172.18.0.1). The Wheelhouse command centre (the owner's large-view dictation mic) calls
 * `http://127.0.0.1:3100/api/recordings` from the host (`CC_DICTATION_URL` in its own unit). A single-address
 * listener bound to only one of them breaks the other, and a wildcard bind is the exposure the audit was about.
 *
 * So the listener takes a LIST of addresses, one listener each: loopback is always included, the configured extra
 * addresses are added, and a wildcard is refused. `listenOnHosts` never lets a failure on one address kill the
 * process: the loopback listener keeps serving and the missing interface is retried (the docker bridge may not
 * exist yet at boot — reviewer finding 3).
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import express from 'express';
import { resolveListenHosts, DEFAULT_LISTEN_HOSTS } from '../src/config';
import { listenOnHosts, type ListenHandle } from '../src/services/listener';

/** An address nothing can bind: TEST-NET-1, not configured on this host. */
const UNBINDABLE = '192.0.2.1';

describe('resolveListenHosts', () => {
  it('defaults to loopback plus the docker bridge Caddy reaches', () => {
    expect(resolveListenHosts(undefined)).toEqual(['127.0.0.1', '172.18.0.1']);
    expect(DEFAULT_LISTEN_HOSTS).toEqual(['127.0.0.1', '172.18.0.1']);
  });

  it('accepts a comma or space separated list', () => {
    expect(resolveListenHosts('10.0.0.5')).toEqual(['127.0.0.1', '10.0.0.5']);
    expect(resolveListenHosts('127.0.0.1,172.18.0.1')).toEqual(['127.0.0.1', '172.18.0.1']);
    expect(resolveListenHosts('127.0.0.1 172.18.0.1')).toEqual(['127.0.0.1', '172.18.0.1']);
  });

  it('always keeps loopback, so a host-local caller is never cut off', () => {
    expect(resolveListenHosts('172.18.0.1')).toContain('127.0.0.1');
    // A wildcard request is refused and replaced by the safe default set (loopback + the bridge Caddy reaches), so a
    // copy-pasted `HOST=0.0.0.0` cannot cut either consumer off.
    expect(resolveListenHosts('0.0.0.0')).toEqual(DEFAULT_LISTEN_HOSTS);
  });

  it('refuses a wildcard address', () => {
    expect(resolveListenHosts('0.0.0.0')).not.toContain('0.0.0.0');
    expect(resolveListenHosts('::')).not.toContain('::');
    expect(resolveListenHosts('0.0.0.0,172.18.0.1')).toEqual(['127.0.0.1', '172.18.0.1']);
  });

  it('deduplicates without losing order', () => {
    expect(resolveListenHosts('172.18.0.1,127.0.0.1,172.18.0.1')).toEqual(['127.0.0.1', '172.18.0.1']);
  });
});

describe('listenOnHosts', () => {
  let handle: ListenHandle | null = null;

  afterEach(() => {
    handle?.stop();
    handle = null;
  });

  function app(): express.Application {
    const instance = express();
    instance.get('/health', (_req, res) => {
      res.json({ status: 'ok' });
    });
    return instance;
  }

  function get(port: number, host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host, port, path: '/health', method: 'GET', timeout: 3_000 }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });
  }

  it('serves on every configured address', async () => {
    handle = listenOnHosts(app(), 0, ['127.0.0.1']);
    const { bound, pending } = await handle.ready;

    expect(bound).toEqual(['127.0.0.1']);
    expect(pending).toEqual([]);
    expect(await get(handle.port, '127.0.0.1')).toBe(200);
  });

  it('keeps serving loopback when another address cannot be bound, and retries it', async () => {
    const notices: string[] = [];
    handle = listenOnHosts(app(), 0, ['127.0.0.1', UNBINDABLE], {
      retryMs: 50,
      onNotice: (message) => notices.push(message),
    });

    const { bound, pending } = await handle.ready;

    // The loopback consumer (command centre) works; the missing interface is not fatal and is being retried.
    expect(bound).toEqual(['127.0.0.1']);
    expect(pending).toEqual([UNBINDABLE]);
    expect(await get(handle.port, '127.0.0.1')).toBe(200);
    expect(notices.join('\n')).toMatch(/retry/i);
  });

  it('stops every listener and every retry timer', async () => {
    handle = listenOnHosts(app(), 0, ['127.0.0.1', UNBINDABLE], { retryMs: 50 });
    await handle.ready;
    const port = handle.port;

    handle.stop();
    handle = null;

    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(get(port, '127.0.0.1')).rejects.toThrow();
  });
});
