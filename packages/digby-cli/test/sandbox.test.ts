import { describe, it, expect } from 'vitest';
import {
  buildBwrapArgv,
  buildSeatbeltProfile,
  detectSandbox,
  wrapCommandInSandbox,
} from '../src/local/sandbox';
import { parseCommandLine } from '../src/args';

describe('CLI OS sandbox (Seatbelt & bubblewrap)', () => {
  it('parses --sandbox auto|on|off on both code and acp subcommands', () => {
    const c = parseCommandLine(['code', '--local', '--sandbox', 'on', '--once', 'hi']);
    expect(c.kind).toBe('code');
    if (c.kind === 'code') expect(c.sandbox).toBe('on');

    const a = parseCommandLine(['acp', '--sandbox', 'off']);
    expect(a.kind).toBe('acp');
    if (a.kind === 'acp') expect(a.sandbox).toBe('off');

    expect(() => parseCommandLine(['code', '--sandbox', 'invalid'])).toThrow(/--sandbox/);
  });

  it('builds a macOS Seatbelt profile confining writes to root + /tmp and blocking ~/.ssh & ~/.aws', () => {
    const sbpl = buildSeatbeltProfile({
      root: '/Users/dev/project',
      home: '/Users/dev',
      tmpDir: '/tmp',
    });
    expect(sbpl).toContain('(deny file-write*)');
    expect(sbpl).toContain('(allow file-write* (subpath "/Users/dev/project"))');
    expect(sbpl).toContain('(deny file-read* (subpath "/Users/dev/.ssh"))');
    expect(sbpl).toContain('(deny file-read* (subpath "/Users/dev/.aws"))');
    expect(sbpl).toContain('(deny file-read* (subpath "/Users/dev/.config/digby"))');
  });

  it('builds a Linux bubblewrap argv mounting / read-only and root read-write while masking credential dirs', () => {
    const argv = buildBwrapArgv({
      root: '/home/dev/repo',
      cwd: '/home/dev/repo/src',
      shellFile: '/bin/bash',
      shellArgs: ['-c', 'npm test'],
      home: '/home/dev',
      exists: (p) => p === '/home/dev/.ssh' || p === '/home/dev/.aws',
    });
    expect(argv).toContain('--ro-bind');
    expect(argv).toContain('--bind');
    expect(argv).toContain('/home/dev/repo');
    expect(argv).toContain('--tmpfs');
    expect(argv).toContain('/home/dev/.ssh');
    expect(argv).toContain('/home/dev/.aws');
    expect(argv.slice(-3)).toEqual(['/bin/bash', '-c', 'npm test']);
  });

  it('detects platform backend accurately and hard-fails only when mode=on and binary absent', () => {
    const macStatus = detectSandbox({
      mode: 'auto',
      platform: 'darwin',
      exists: (p) => p === '/usr/bin/sandbox-exec',
    });
    expect(macStatus).toMatchObject({ active: true, backend: 'seatbelt', binaryPath: '/usr/bin/sandbox-exec' });

    const linuxMissing = detectSandbox({
      mode: 'on',
      platform: 'linux',
      envPath: '/usr/bin',
      exists: () => false,
    });
    expect(linuxMissing.active).toBe(false);
    expect(() =>
      wrapCommandInSandbox({
        status: linuxMissing,
        root: '/tmp/repo',
        cwd: '/tmp/repo',
        shellFile: '/bin/sh',
        shellArgs: ['-c', 'echo hi'],
        verbatim: false,
      }),
    ).toThrow(/--sandbox on/);

    const autoFallback = detectSandbox({ mode: 'auto', platform: 'linux', envPath: '/usr/bin', exists: () => false });
    const unwrapped = wrapCommandInSandbox({
      status: autoFallback,
      root: '/tmp/repo',
      cwd: '/tmp/repo',
      shellFile: '/bin/sh',
      shellArgs: ['-c', 'echo hi'],
      verbatim: false,
    });
    expect(unwrapped.sandboxed).toBe(false);
    expect(unwrapped.file).toBe('/bin/sh');
  });

  it('degrades cleanly when Linux bwrap exists on disk but kernel user namespaces are restricted', () => {
    const restricted = detectSandbox({
      mode: 'auto',
      platform: 'linux',
      envPath: '/usr/bin',
      exists: (p) => p === '/usr/bin/bwrap',
      probe: () => ({ ok: false, error: 'bwrap: setting up uid map: Permission denied' }),
    });
    expect(restricted.active).toBe(false);
    expect(restricted.backend).toBe('none');
    expect(restricted.reason).toContain('Permission denied');
  });
});
