/**
 * Login attempt limiter (audit finding 3, 2026-11-27; reservation under concurrency added in review).
 *
 * The single shared password is the whole authentication boundary, so an unthrottled internet-facing login can be
 * brute-forced or password-sprayed indefinitely; bcrypt's cost slows one guess but not a parallel campaign. This is
 * a small in-process sliding-window limiter: a per-address budget plus a global budget so rotating addresses does
 * not escape it. A restart clears it, which never grants a wrong password access.
 *
 * An attempt is **reserved synchronously** before the password comparison is awaited, so a burst of parallel
 * requests cannot all pass the gate before the first failure is recorded. A correct password releases its
 * reservation (and the address's earlier failures); a wrong one leaves its reservation in place as the failure.
 *
 * The caller's address comes from `req.ip`, which respects the app's `trust proxy 1` setting, so behind Caddy the
 * key is the client address and not the proxy's.
 */

export interface LoginThrottleOptions {
  /** Failed attempts allowed from one address within the window. */
  maxAttempts: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** Failed attempts allowed across all addresses within the window (0 disables the global budget). */
  globalMaxAttempts: number;
  /** Clock, injectable so tests do not sleep. */
  now?: () => number;
}

/** The id of a reserved attempt, so a successful login can release exactly that one. */
export type Reservation = number;

interface Attempt {
  at: number;
  id: number;
}

const UNKNOWN_ADDRESS = 'unknown';

export class LoginThrottle {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly globalMaxAttempts: number;
  private readonly clock: () => number;
  private readonly attempts = new Map<string, Attempt[]>();
  private globalAttempts: Attempt[] = [];
  private nextId = 1;

  constructor(options: LoginThrottleOptions) {
    this.maxAttempts = options.maxAttempts;
    this.windowMs = options.windowMs;
    this.globalMaxAttempts = options.globalMaxAttempts;
    this.clock = options.now ?? Date.now;
  }

  /**
   * Take a slot for one attempt before the password comparison runs. Returns the reservation id, or null when the
   * address (or the global budget) is exhausted. Synchronous on purpose: nothing can interleave between the check
   * and the slot being taken.
   */
  reserve(address: string): Reservation | null {
    const now = this.clock();
    const key = address || UNKNOWN_ADDRESS;
    const local = this.recent(this.attempts.get(key) ?? [], now);
    const global = this.recent(this.globalAttempts, now);
    if (local.length >= this.maxAttempts || (this.globalMaxAttempts > 0 && global.length >= this.globalMaxAttempts)) {
      this.attempts.set(key, local);
      this.globalAttempts = global;
      return null;
    }
    const attempt: Attempt = { at: now, id: this.nextId };
    this.nextId += 1;
    local.push(attempt);
    global.push(attempt);
    this.attempts.set(key, local);
    this.globalAttempts = global;
    return attempt.id;
  }

  /** Record a failure without a reservation (unit-level and defensive use; a blocked caller records nothing). */
  recordFailure(address: string): void {
    this.reserve(address);
  }

  /** A correct password: drop this attempt and this address's earlier failures. The global budget keeps its count. */
  release(address: string, reservation: Reservation): void {
    this.attempts.delete(address || UNKNOWN_ADDRESS);
    this.globalAttempts = this.globalAttempts.filter((attempt) => attempt.id !== reservation);
  }

  /** True while the address (or the global budget) has used up its attempts. */
  isBlocked(address: string): boolean {
    const now = this.clock();
    if (this.recent(this.attempts.get(address || UNKNOWN_ADDRESS) ?? [], now).length >= this.maxAttempts) {
      return true;
    }
    return this.globalMaxAttempts > 0 && this.recent(this.globalAttempts, now).length >= this.globalMaxAttempts;
  }

  /** Full seconds until the block lifts, for the `Retry-After` header. */
  retryAfterSeconds(address: string): number {
    const now = this.clock();
    const local = this.recent(this.attempts.get(address || UNKNOWN_ADDRESS) ?? [], now);
    const global = this.recent(this.globalAttempts, now);
    const localUntil = local.length > 0 ? local[local.length - 1].at + this.windowMs : now + this.windowMs;
    const globalUntil = global.length > 0 ? global[global.length - 1].at + this.windowMs : now + this.windowMs;
    return Math.max(1, Math.ceil((Math.max(localUntil, globalUntil) - now) / 1000));
  }

  reset(): void {
    this.attempts.clear();
    this.globalAttempts = [];
  }

  private recent(attempts: Attempt[], now: number): Attempt[] {
    return attempts.filter((attempt) => now - attempt.at < this.windowMs);
  }
}
