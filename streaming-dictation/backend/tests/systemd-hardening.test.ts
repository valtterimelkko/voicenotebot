/**
 * Finding #10 (audit 2026-11-27): the service ran as root on every interface.
 *
 * The unit file is the fix's home (Node needs no privileges) and it is written here as a test so the hardening cannot
 * quietly disappear in a later edit — a directive dropped from a service file is invisible in review and only shows up
 * as exposure.
 *
 * A note on the bind: Caddy on this host runs in a container and reaches the backend as `host.docker.internal:3100`,
 * which is the docker bridge address, not loopback. So the code default is loopback (`config.host`) and the deployed
 * unit sets the single bridge interface through `HOST` in its environment file — never `0.0.0.0`.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const unitPath = path.join(__dirname, '..', '..', 'systemd', 'streaming-dictation.service');
const unit = fs.readFileSync(unitPath, 'utf8');

function directive(name: string): string | null {
  const match = unit.match(new RegExp(`^${name}=(.*)$`, 'm'));
  return match ? match[1].trim() : null;
}

describe('the systemd unit is hardened', () => {
  it('does not run as root', () => {
    expect(directive('User')).not.toBe('root');
    expect(directive('User')).toBeTruthy();
    expect(directive('Group')).toBeTruthy();
  });

  it('forbids privilege gain and sandboxes the filesystem', () => {
    expect(directive('NoNewPrivileges')).toBe('yes');
    expect(directive('ProtectSystem')).toBe('strict');
    expect(directive('ReadWritePaths')).toBeTruthy();
    // ffmpeg re-decodes recordings in the temporary directory, which strict makes read-only unless it is private.
    expect(directive('PrivateTmp')).toBe('yes');
  });

  it('restricts the sockets it may open', () => {
    expect(directive('RestrictAddressFamilies')).toBe('AF_INET AF_INET6 AF_UNIX');
  });

  it('keeps the privacy and restart behaviour earlier findings added', () => {
    expect(directive('UMask')).toBe('0077');
    expect(directive('Restart')).toBe('always');
    // The env file lives outside the repository tree (finding 11).
    expect(directive('EnvironmentFile')).toContain('/root/.config/voicenotebot/');
  });

  it('does not bind the service to every interface', () => {
    expect(unit).not.toMatch(/^ExecStart=.*0\.0\.0\.0/m);
  });
});
