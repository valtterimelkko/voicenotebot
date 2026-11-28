import { config } from './config';
import { initDatabase, DB } from './db';
import { createApp } from './app';
import { scheduleRetention } from './services/retention';
import { createShutdown } from './services/shutdown';
import { pruneFailedAudio } from './services/failed-audio';
import { scheduleRecordingSweeper } from './routes/recordings';
import { SqliteSessionStore, SESSION_SWEEP_INTERVAL_MS } from './services/session-store';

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
  // Bind explicitly. Node's default is every interface, which published this backend to the network unless the host
  // firewall happened to be right (audit finding 10); loopback is the default, and `HOST` names the exact interface
  // a containerised reverse proxy needs.
  const server = app.listen(config.port, config.host, () => {
    console.log(`streaming-dictation backend listening on ${config.host}:${config.port}`);
  });
  // Clean exit on any termination signal so systemd (Restart=always) revives us.
  const shutdown = createShutdown(db, retentionTimer, [
    stopSweeper,
    () => clearInterval(sessionSweep),
    () => server.close(),
  ]);
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export { app };
export { db };
