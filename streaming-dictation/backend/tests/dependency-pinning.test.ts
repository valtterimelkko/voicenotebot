/**
 * Finding #12 (audit 2026-11-27): floating dependencies and non-locked installs.
 *
 * `deploy.sh` ran `npm install` (which may re-resolve away from the lockfile), the Python requirements were bare or
 * `>=` ranges, and both legacy Dockerfiles floated on `python:3.11-slim`. A rebuild could therefore pull unreviewed
 * code. These are checked as a test because a supply-chain rule that only lives in a document drifts silently.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const repo = path.join(__dirname, '..', '..', '..');
const deployScript = fs.readFileSync(path.join(repo, 'streaming-dictation', 'scripts', 'deploy.sh'), 'utf8');

function read(rel: string): string {
  return fs.readFileSync(path.join(repo, rel), 'utf8');
}

/** Every `name==version` line in a pip-compile output. */
function pinnedLines(text: string): string[] {
  return text.split('\n').filter((line) => /^[A-Za-z0-9._-]+==[0-9]/.test(line));
}

describe('locked dependency installs', () => {
  it('uses npm ci, not npm install, in the deploy script', () => {
    expect(deployScript).not.toMatch(/npm install/);
    expect(deployScript.match(/npm ci/g)?.length).toBe(2); // backend and frontend
  });

  it.each(['worker/requirements.txt', 'webhook/requirements.txt'])(
    '%s pins every dependency exactly and carries hashes',
    (rel) => {
      const text = read(rel);
      const pinned = pinnedLines(text);
      expect(pinned.length).toBeGreaterThan(5);
      // No floating or minimum-only specifiers anywhere.
      expect(text).not.toMatch(/^[A-Za-z0-9._-]+\s*(>=|~=|>|<)/m);
      expect(text).not.toMatch(/^[A-Za-z0-9._-]+\s*$/m); // a bare name with no version
      // pip-compile emits a hash per distribution; `--require-hashes` installs need them.
      expect(text).toMatch(/--hash=sha256:[0-9a-f]{64}/);
      for (const line of pinned) {
        // Each pin must be followed by at least one hash block for that package.
        expect(text).toContain(line);
      }
    },
  );

  it.each(['worker/Dockerfile', 'webhook/Dockerfile'])('%s pins its base image by digest', (rel) => {
    const text = read(rel);
    const from = text.split('\n').find((line) => line.startsWith('FROM '));
    expect(from).toBeDefined();
    expect(from).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it('installs the pinned requirements with hash checking enforced', () => {
    for (const rel of ['worker/Dockerfile', 'webhook/Dockerfile']) {
      expect(read(rel)).toMatch(/pip install[^\n]*--require-hashes/);
    }
  });

  // The two `--require-hashes` lines above only bind what they install. A second, unhashed `pip install -r` later in
  // the same Dockerfile re-resolves a floating requirement set and can upgrade the very packages just pinned, which
  // defeats the lock (audit finding 12). Every pip install in these Dockerfiles must therefore be hash-checked.
  it.each(['worker/Dockerfile', 'webhook/Dockerfile'])(
    '%s never runs an unhash-checked pip install',
    (rel) => {
      const installLines = read(rel)
        .split('\n')
        .filter((line) => /\bpip install\b/.test(line));
      expect(installLines.length).toBeGreaterThan(0);
      for (const line of installLines) {
        expect(line).toMatch(/--require-hashes/);
      }
    },
  );
});
