/**
 * Finding #10 (audit 2026-11-27), after the parent's 2026-11-28 ruling: the service ran as root on every interface.
 *
 * The committed unit keeps `User=root` for now — /root is mode 0700 and no service account exists on this host, so a
 * non-root user cannot reach the build tree without host changes that are the owner's call — but it carries every
 * hardening directive that is sound while the service still runs as root, and the staged switch lives in
 * `systemd/nonroot.conf.example` with its prerequisites. Both are asserted here so neither can quietly disappear: a
 * directive dropped from a service file is invisible in review and only shows up as exposure.
 *
 * The listener is also asserted: no wildcard, and the unit is ordered after Docker because it binds the docker bridge
 * address that a containerised Caddy reaches (reviewer findings 1 and 3).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const unitDir = path.join(__dirname, '..', '..', 'systemd');
const unit = fs.readFileSync(path.join(unitDir, 'streaming-dictation.service'), 'utf8');
const nonRoot = fs.readFileSync(path.join(unitDir, 'nonroot.conf.example'), 'utf8');

function directive(name: string, text: string = unit): string | null {
  const match = text.match(new RegExp(`^${name}=(.*)$`, 'm'));
  return match ? match[1].trim() : null;
}

/** The non-comment lines of one section, split properly: a comment may mention another section's name. */
function section(name: string, text: string = unit): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === `[${name}]`);
  if (start === -1) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\[/.test(line.trim()));
  return (end === -1 ? rest : rest.slice(0, end)).filter((line) => !line.trim().startsWith('#'));
}

describe('the systemd unit keeps the hardening that works as root', () => {
  it('still runs as root, deliberately, and stages the switch instead', () => {
    expect(directive('User')).toBe('root');
    // The staged drop-in names the account and does not disable the sandbox.
    expect(directive('User', nonRoot)).toBe('voicenotebot');
    expect(directive('Group', nonRoot)).toBe('voicenotebot');
  });

  it('documents every prerequisite of the switch, including the service token', () => {
    for (const command of [
      'useradd --system',
      'chown -R voicenotebot:voicenotebot /root/voicenotebot/streaming-dictation/backend/data',
      'chown voicenotebot:voicenotebot /root/.config/voicenotebot/streaming-dictation.env',
      // The token is read by the app, not by systemd: without this the recording routes accept no service token.
      'chown voicenotebot:voicenotebot /root/.config/streaming-dictation/service-token',
      'setfacl -m u:voicenotebot:--x /root',
    ]) {
      expect(nonRoot).toContain(command);
    }
  });

  it('forbids privilege gain and sandboxes the filesystem', () => {
    expect(directive('NoNewPrivileges')).toBe('yes');
    expect(directive('ProtectSystem')).toBe('strict');
    expect(directive('ReadWritePaths')).toBe('/root/voicenotebot/streaming-dictation/backend/data');
    // ffmpeg re-decodes recordings in the temporary directory, which strict makes read-only unless it is private.
    expect(directive('PrivateTmp')).toBe('yes');
    expect(directive('PrivateDevices')).toBe('yes');
    expect(directive('ProtectKernelTunables')).toBe('yes');
    expect(directive('ProtectKernelModules')).toBe('yes');
    expect(directive('ProtectControlGroups')).toBe('yes');
    expect(directive('RestrictSUIDSGID')).toBe('yes');
    expect(directive('LockPersonality')).toBe('yes');
  });

  it('restricts the sockets it may open', () => {
    expect(directive('RestrictAddressFamilies')).toBe('AF_INET AF_INET6 AF_UNIX');
  });

  it('starts after Docker, because it binds the docker bridge address', () => {
    expect(directive('After') ?? '').toContain('docker.service');
    expect(directive('Wants') ?? '').toContain('docker.service');
  });

  it('keeps the crash-loop guard where systemd reads it', () => {
    // In [Service] systemd 255 ignores it with a warning; only [Unit] counts.
    expect(section('Unit')).toContain('StartLimitIntervalSec=60');
    expect(section('Unit')).toContain('StartLimitBurst=5');
    expect(section('Service').some((line) => line.startsWith('StartLimitIntervalSec='))).toBe(false);
    expect(section('Service').some((line) => line.startsWith('StartLimitBurst='))).toBe(false);
  });

  it('keeps the privacy and restart behaviour earlier findings added', () => {
    expect(directive('UMask')).toBe('0077');
    expect(directive('Restart')).toBe('always');
    // The env file lives outside the repository tree (finding 11).
    expect(directive('EnvironmentFile')).toContain('/root/.config/voicenotebot/');
  });

  it('does not bind the service to every interface', () => {
    expect(unit).not.toMatch(/^ExecStart=.*0\.0\.0\.0/m);
    expect(unit).not.toMatch(/^Environment=.*HOST=0\.0\.0\.0/m);
  });
});
