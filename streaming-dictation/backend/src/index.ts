import { config } from './config';
import { initDatabase, DB } from './db';
import { createApp } from './app';
import { scheduleRetention } from './services/retention';
import { createShutdown } from './services/shutdown';
import { pruneFailedAudio } from './services/failed-audio';
import { scheduleRecordingSweeper } from './routes/recordings';
import { SqliteSessionStore, SESSION_SWEEP_INTERVAL_MS } from './services/session-store';
import { listenOnHosts } from './services/listener';

const db: DB = initDatabase(config.databasePath);
const app = createApp(db, { serveStatic: true });

if (require.main === module) {
  const retentionTimer = scheduleRetention(db, config.retentionDays);
  // Kept failed audio lives a day: prune at boot and hourly.
  if (config.failedAudioDir !== '') {
    pruneFailedAudio(config.failedAudioDir);
    setInterval(() => pruneFailedAudio(config.failedAudioDir), 60 * 60 * 1000).unref();
  }
  // Abandoned recordings (browser closed, phone asleep) must not hold memory for ever (audit finding 5).
  const stopSweeper = scheduleRecordingSweeper();
  // Expired session rows are removed hourly; the store checks expiry on read as well (audit finding 13).
  const sessionStore = new SqliteSessionStore(db);
  const sessionSweep = setInterval(() => sessionStore.sweepExpired(), SESSION_SWEEP_INTERVAL_MS);
  sessionSweep.unref();
  // Bind explicitly, one listener per configured address, never a wildcard (audit finding 10). Both consumers on this
  // host are served: the containerised Caddy on the docker bridge, and the Wheelhouse command centre on loopback
  // (reviewer finding 1). An address that does not exist yet is retried in-process instead of exiting, so a boot
  // before Docker has created its bridge cannot exhaust the unit's start limit (reviewer finding 3).
  const listener = listenOnHosts(app, config.port, config.hosts);
  // Clean exit on any termination signal so systemd (Restart=always) revives us.
  const shutdown = createShutdown(db, retentionTimer, [
    stopSweeper,
    () => clearInterval(sessionSweep),
    () => listener.stop(),
  ]);
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export { app };
export { db };
