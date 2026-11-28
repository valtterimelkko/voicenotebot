import { DB } from '../db';

/** The sweep cadence: hourly, as `docs/STREAMING-DICTATION/API.md` and OPERATIONS.md advertise (finding #8). */
export const RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export function runRetentionCleanup(db: DB, retentionDays: number): number {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const result = db.prepare(
    "DELETE FROM transcripts WHERE expires_at < datetime('now')"
  ).run();
  return result.changes;
}

/**
 * Expired transcripts are deleted hourly, and once at boot.
 *
 * The weekly interval (and the missing boot sweep) meant the advertised 14-day history could really persist for
 * about three weeks, and a service that restarts often postponed enforcement indefinitely. Expiry is fixed at
 * insert time (`expires_at`), so this sweep is the only thing that removes a row.
 */
export function scheduleRetention(db: DB, retentionDays: number): NodeJS.Timeout {
  const sweep = () => {
    const deleted = runRetentionCleanup(db, retentionDays);
    if (deleted > 0) {
      console.log(`retention cleanup: removed ${deleted} expired transcripts`);
    }
  };
  sweep();
  return setInterval(sweep, RETENTION_SWEEP_INTERVAL_MS);
}
