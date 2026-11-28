/**
 * Reviewer finding 2 (correction round, 2026-11-28): the service token is read at boot from a path outside the
 * repository (`SERVICE_TOKEN_FILE`). `readServiceToken` swallowed every read error and returned an empty token, so a
 * permission problem looked exactly like "no token configured": `requireAuthOrServiceToken` then accepted no token at
 * all and the Wheelhouse command centre's dictation mic got 401 with nothing in the log to explain it.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readServiceToken } from '../src/config';

const tempDirs: string[] = [];

function tempFile(content?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-token-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'service-token');
  if (content !== undefined) fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.length = 0;
});

describe('readServiceToken', () => {
  it('returns the trimmed token', () => {
    expect(readServiceToken(tempFile('  fake-token-value\n'))).toBe('fake-token-value');
  });

  it('returns an empty token when none is configured', () => {
    expect(readServiceToken(undefined)).toBe('');
    expect(readServiceToken('')).toBe('');
  });

  it('warns when a configured token file cannot be read, instead of failing silently', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(readServiceToken(tempFile())).toBe('');

    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toMatch(/SERVICE_TOKEN_FILE/);
    expect(String(warn.mock.calls[0][0])).toMatch(/service token/i);
  });
});
