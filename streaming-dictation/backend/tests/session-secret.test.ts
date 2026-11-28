import { describe, it, expect } from 'vitest';
import { resolveSessionSecret, SESSION_SECRET_PLACEHOLDER } from '../src/config';

/**
 * Finding #4: with `SESSION_SECRET` absent the app silently fell back to a public hard-coded string, so a
 * misconfigured production deployment signed session cookies anyone could forge. Production must fail closed.
 */

// Obviously fake: a repeated character is not a plausible secret and must not trip a secret scanner.
const LONG_FAKE_SECRET = 'fake-test-secret-'.repeat(4);

describe('resolveSessionSecret', () => {
  it('refuses to start in production when SESSION_SECRET is missing', () => {
    expect(() => resolveSessionSecret({ NODE_ENV: 'production' })).toThrow(/SESSION_SECRET/);
  });

  it('refuses the public development placeholder in production', () => {
    expect(() =>
      resolveSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: SESSION_SECRET_PLACEHOLDER })
    ).toThrow(/placeholder/i);
  });

  it('refuses a short secret in production', () => {
    expect(() => resolveSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'too-short' })).toThrow(
      /at least/i
    );
  });

  it('accepts a long non-placeholder secret in production', () => {
    expect(resolveSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: LONG_FAKE_SECRET })).toBe(
      LONG_FAKE_SECRET
    );
  });

  it('keeps the development default when nothing is configured', () => {
    expect(resolveSessionSecret({ NODE_ENV: 'development' })).toBe(SESSION_SECRET_PLACEHOLDER);
    expect(resolveSessionSecret({})).toBe(SESSION_SECRET_PLACEHOLDER);
  });

  it('uses a configured secret in development even when it is short', () => {
    expect(resolveSessionSecret({ NODE_ENV: 'development', SESSION_SECRET: 'dev' })).toBe('dev');
  });
});
