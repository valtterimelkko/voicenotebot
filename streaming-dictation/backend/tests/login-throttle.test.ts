import { describe, it, expect, beforeEach } from 'vitest';
import bcrypt from 'bcrypt';
import request from 'supertest';
import { config } from '../src/config';
import { createTestDb, createTestApp } from './setup';
import { authRouter } from '../src/routes/auth';
import { LoginThrottle } from '../src/services/login-throttle';

/**
 * Finding #3: the single shared password is the whole authentication boundary, and every attempt went straight
 * to bcrypt with no limiter, so an internet-facing login could be brute-forced or password-sprayed forever.
 */

const WINDOW_MS = 60_000;

describe('POST /auth/login throttling', () => {
  let app: ReturnType<typeof createTestApp>;
  let now: number;

  beforeEach(() => {
    config.passwordHash = bcrypt.hashSync('testpassword', 4);
    app = createTestApp();
    now = 1_000_000;
    const throttle = new LoginThrottle({
      maxAttempts: 3,
      windowMs: WINDOW_MS,
      globalMaxAttempts: 10,
      now: () => now,
    });
    app.use('/auth', authRouter(createTestDb(), throttle));
  });

  it('returns 429 after the configured number of failures, and refuses even the right password', async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await request(app).post('/auth/login').send({ password: 'wrongpassword' });
      expect(res.status, `attempt ${attempt}`).toBe(401);
    }

    const blocked = await request(app).post('/auth/login').send({ password: 'wrongpassword' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/too many/i);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    const correctWhileBlocked = await request(app).post('/auth/login').send({ password: 'testpassword' });
    expect(correctWhileBlocked.status).toBe(429);
  });

  it('allows attempts again once the window has passed', async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await request(app).post('/auth/login').send({ password: 'wrongpassword' });
    }
    expect((await request(app).post('/auth/login').send({ password: 'wrongpassword' })).status).toBe(429);

    now += WINDOW_MS + 1;

    expect((await request(app).post('/auth/login').send({ password: 'wrongpassword' })).status).toBe(401);
    expect((await request(app).post('/auth/login').send({ password: 'testpassword' })).status).toBe(200);
  });

  it('clears the failure count for an address after a successful login', async () => {
    await request(app).post('/auth/login').send({ password: 'wrongpassword' });
    await request(app).post('/auth/login').send({ password: 'wrongpassword' });
    expect((await request(app).post('/auth/login').send({ password: 'testpassword' })).status).toBe(200);

    await request(app).post('/auth/login').send({ password: 'wrongpassword' });
    await request(app).post('/auth/login').send({ password: 'wrongpassword' });
    expect((await request(app).post('/auth/login').send({ password: 'wrongpassword' })).status).toBe(401);
  });
});

describe('concurrent login attempts', () => {
  it('reserves an attempt before the password comparison is awaited', () => {
    let now = 0;
    const throttle = new LoginThrottle({ maxAttempts: 3, windowMs: WINDOW_MS, globalMaxAttempts: 100, now: () => now });

    // The route reserves synchronously, before `await verifyPassword`, so a burst cannot slip past the gate.
    const reservations = [
      throttle.reserve('203.0.113.7'),
      throttle.reserve('203.0.113.7'),
      throttle.reserve('203.0.113.7'),
      throttle.reserve('203.0.113.7'),
    ];

    expect(reservations.slice(0, 3).every((id) => id !== null)).toBe(true);
    expect(reservations[3]).toBeNull();
    // Another address is still allowed: the global budget is what caps a spray from many addresses.
    expect(throttle.reserve('198.51.100.4')).not.toBeNull();
  });

  it('a parallel burst of wrong passwords cannot exceed the per-address budget', async () => {
    // A deliberately slow hash so every request reaches its password comparison before any finishes, which is
    // exactly the race this guards: N parallel guesses must not all get a bcrypt comparison in one window.
    config.passwordHash = bcrypt.hashSync('testpassword', 10);
    const throttle = new LoginThrottle({ maxAttempts: 3, windowMs: WINDOW_MS, globalMaxAttempts: 100 });
    const app = createTestApp();
    app.use('/auth', authRouter(createTestDb(), throttle));

    const responses = await Promise.all(
      Array.from({ length: 12 }, () =>
        request(app).post('/auth/login').send({ password: 'wrongpassword' })
      )
    );
    const statuses = responses.map((res) => res.status);

    expect(statuses.filter((status) => status === 401)).toHaveLength(3);
    expect(statuses.filter((status) => status === 429)).toHaveLength(9);
  });

  it('a successful login releases its reservation', async () => {
    let now = 0;
    const throttle = new LoginThrottle({ maxAttempts: 2, windowMs: WINDOW_MS, globalMaxAttempts: 100, now: () => now });
    const app = createTestApp();
    app.use('/auth', authRouter(createTestDb(), throttle));

    const first = await request(app).post('/auth/login').send({ password: 'testpassword' });
    const second = await request(app).post('/auth/login').send({ password: 'testpassword' });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(throttle.isBlocked('::ffff:127.0.0.1')).toBe(false);
  });
});

describe('LoginThrottle', () => {
  it('blocks one address without blocking another below the global budget', () => {
    let now = 0;
    const throttle = new LoginThrottle({ maxAttempts: 2, windowMs: WINDOW_MS, globalMaxAttempts: 10, now: () => now });

    throttle.recordFailure('203.0.113.7');
    throttle.recordFailure('203.0.113.7');

    expect(throttle.isBlocked('203.0.113.7')).toBe(true);
    expect(throttle.isBlocked('198.51.100.4')).toBe(false);
  });

  it('blocks globally when an attacker rotates addresses', () => {
    let now = 0;
    const throttle = new LoginThrottle({ maxAttempts: 5, windowMs: WINDOW_MS, globalMaxAttempts: 4, now: () => now });

    for (let i = 0; i < 4; i += 1) throttle.recordFailure(`203.0.113.${i}`);

    // A brand-new address is refused too: the shared password must not be guessable at any rate.
    expect(throttle.isBlocked('198.51.100.4')).toBe(true);
    expect(throttle.retryAfterSeconds('198.51.100.4')).toBeGreaterThan(0);
  });

  it('forgets failures older than the window', () => {
    let now = 0;
    const throttle = new LoginThrottle({ maxAttempts: 2, windowMs: WINDOW_MS, globalMaxAttempts: 10, now: () => now });

    throttle.recordFailure('203.0.113.7');
    throttle.recordFailure('203.0.113.7');
    expect(throttle.isBlocked('203.0.113.7')).toBe(true);

    now += WINDOW_MS + 1;

    expect(throttle.isBlocked('203.0.113.7')).toBe(false);
  });
});
