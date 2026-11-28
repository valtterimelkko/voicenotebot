import type { Server } from 'node:http';
import type express from 'express';

export interface ListenOptions {
  /** Delay before retrying an address that could not be bound. */
  retryMs?: number;
  /** Where to report what happened (defaults to `console.log`). */
  onNotice?: (message: string) => void;
}

export interface ListenHandle {
  /** Addresses listening now. */
  bound: string[];
  /** Addresses that could not be bound yet and are being retried. */
  pending: string[];
  /** The port in use (useful when 0 was asked for). */
  port: number;
  /** Settles once every configured address has either bound or been scheduled for a retry. */
  ready: Promise<{ bound: string[]; pending: string[] }>;
  /** Close every listener and cancel every retry. */
  stop: () => void;
}

const DEFAULT_RETRY_MS = 5_000;

/**
 * Listen on every configured address, one listener each, and never let one failure stop the service.
 *
 * Why not a single listener: a Node listener binds one address, and this host has two consumers — the containerised
 * Caddy reaches the backend on the docker bridge, the Wheelhouse command centre calls loopback (reviewer finding 1,
 * 2026-11-28).
 *
 * Why a failure is not fatal: with the listener bound to the docker bridge address, a boot where Docker has not
 * created that bridge yet would otherwise fail with EADDRNOTAVAIL. Exiting would burn through the unit's start limit
 * and leave the service down (`start-limit-hit`, reviewer finding 3). So the addresses that do bind serve
 * immediately — loopback first, which keeps every host-local caller working — and the missing interface is retried
 * in-process until it appears.
 */
export function listenOnHosts(
  app: express.Application,
  port: number,
  hosts: string[],
  opts: ListenOptions = {},
): ListenHandle {
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS;
  const notice = opts.onNotice ?? ((message: string) => console.log(message));

  const bound: string[] = [];
  const pending = new Set<string>(hosts);
  const servers = new Map<string, Server>();
  const retries = new Map<string, NodeJS.Timeout>();
  let targetPort = port;
  let stopped = false;

  const readyResolvers: Array<() => void> = [];
  const firstRound = hosts.length;
  let settled = 0;

  const settle = () => {
    settled += 1;
    if (settled >= firstRound) {
      for (const resolve of readyResolvers.splice(0)) resolve();
    }
  };

  const attempt = (host: string) => {
    if (stopped) return;
    const server = app.listen(targetPort, host, () => {
      // With port 0 every host would otherwise get a different ephemeral port: latch the first one.
      const address = server.address();
      if (typeof address === 'object' && address) targetPort = address.port;
      servers.set(host, server);
      pending.delete(host);
      if (!bound.includes(host)) bound.push(host);
      retries.delete(host);
      notice(`listening on ${host}:${targetPort}`);
      if (settled < firstRound) settle();
    });

    server.once('error', (err: NodeJS.ErrnoException) => {
      if (stopped) return;
      servers.delete(host);
      pending.add(host);
      notice(
        `cannot bind ${host}:${targetPort} (${err.code ?? err.message}); serving the other addresses and retrying in ${retryMs} ms`,
      );
      if (settled < firstRound) settle();
      if (retries.has(host)) return;
      const timer = setTimeout(() => {
        retries.delete(host);
        attempt(host);
      }, retryMs);
      timer.unref();
      retries.set(host, timer);
    });
  };

  const ready = new Promise<{ bound: string[]; pending: string[] }>((resolve) => {
    readyResolvers.push(() => resolve({ bound: [...bound], pending: [...pending] }));
  });

  for (const host of hosts) attempt(host);

  return {
    get bound() {
      return [...bound];
    },
    get pending() {
      return [...pending];
    },
    get port() {
      return targetPort;
    },
    ready,
    stop: () => {
      stopped = true;
      for (const timer of retries.values()) clearTimeout(timer);
      retries.clear();
      for (const server of servers.values()) server.close();
      servers.clear();
    },
  };
}
