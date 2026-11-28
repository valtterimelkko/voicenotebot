/**
 * Login attempt limiter (audit finding 3, 2026-11-27).
 *
 * The single shared password is the whole authentication boundary, so an unthrottled internet-facing login can be
 * brute-forced or password-sprayed indefinitely; bcrypt's cost slows one guess but not a parallel campaign. This is
 * a small in-process sliding-window limiter: a per-address budget plus a global budget so rotating addresses does
 * not escape it. A restart clears it, which never grants a wrong password access.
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

const UNKNOWN_ADDRESS = 'unknown';

export class LoginThrottle {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly globalMaxAttempts: number;
  private readonly clock: () => number;
  private readonly failures = new Map<string, number[]>();
  private globalFailures: number[] = [];

  constructor(options: LoginThrottleOptions) {
    this.maxAttempts = options.maxAttempts;
    this.windowMs = options.windowMs;
    this.globalMaxAttempts = options.globalMaxAttempts;
    this.clock = options.now ?? Date.now;
  }

  /** True while the address (or the global budget) has used up its failures. */
  isBlocked(address: string): boolean {
    const now = this.clock();
    if (this.recent(this.failures.get(address) ?? [], now).length >= this.maxAttempts) return true;
    return this.globalMaxAttempts > 0 && this.recent(this.globalFailures, now).length >= this.globalMaxAttempts;
  }

  /** Full seconds until the block lifts, for the `Retry-After` header. */
  retryAfterSeconds(address: string): number {
    const now = this.clock();
    const stamps = this.recent(this.failures.get(address) ?? [], now);
    const localUntil = stamps.length > 0 ? stamps[stamps.length - 1] + this.windowMs : now + this.windowMs;
    const globalStamps = this.recent(this.globalFailures, now);
    const globalUntil = globalStamps.length > 0 ? globalStamps[globalStamps.length - 1] + this.windowMs : now + this.windowMs;
    return Math.max(1, Math.ceil((Math.max(localUntil, globalUntil) - now) / 1000));
  }

  recordFailure(address: string): void {
    const now = this.clock();
    const key = address || UNKNOWN_ADDRESS;
    const stamps = this.recent(this.failures.get(key) ?? [], now);
    stamps.push(now);
    this.failures.set(key, stamps);
    this.globalFailures = this.recent(this.globalFailures, now);
    this.globalFailures.push(now);
  }

  /** A correct password clears this address's failures. The global budget keeps its count for the window. */
  recordSuccess(address: string): void {
    this.failures.delete(address || UNKNOWN_ADDRESS);
  }

  reset(): void {
    this.failures.clear();
    this.globalFailures = [];
  }

  private recent(stamps: number[], now: number): number[] {
    return stamps.filter((stamp) => now - stamp < this.windowMs);
  }
}
