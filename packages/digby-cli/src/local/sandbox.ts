/**
 * Kernel-enforced OS sandboxing for `digby code --local` & `digby acp`
 * (SOTA Phase 3A).
 *
 * Complements JS path confinement (`confine.ts`) and command allow/deny
 * policies (`policy.ts`) with real kernel-enforced write/process boundaries
 * when executing arbitrary shell commands in a local checkout:
 *
 *   - macOS (`darwin`): `/usr/bin/sandbox-exec -p <seatbelt-profile>` — allows
 *     process exec & read access to system/toolchain paths, allows writes ONLY
 *     inside the checkout `<root>`, `/tmp`, `/private/tmp`, and `$TMPDIR`, and
 *     explicitly denies reads/writes of sensitive credential directories
 *     (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/digby`) outside `<root>`.
 *   - Linux (`linux`): `bwrap` (bubblewrap) — mounts `/` read-only
 *     (`--ro-bind / /`), `--dev /dev`, `--proc /proc`, `--tmpfs /tmp`,
 *     binds `<root>` read-write (`--bind <root> <root>`), masks sensitive
 *     home credential directories if outside `<root>`, sets `--chdir <cwd>`,
 *     and ties lifetime with `--die-with-parent`.
 *   - Modes (`--sandbox auto|on|off`):
 *       - `'auto'`: enables the OS sandbox whenever the native binary exists;
 *                   degrades cleanly with an honest capability label when absent.
 *       - `'on'`:   requires kernel sandboxing and refuses command execution if
 *                   no OS sandbox binary is available on this platform.
 *       - `'off'`:  runs unsandboxed (legacy direct spawn).
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type SandboxMode = 'auto' | 'on' | 'off';
export const SANDBOX_MODES: readonly SandboxMode[] = ['auto', 'on', 'off'];

export type SandboxBackend = 'seatbelt' | 'bwrap' | 'none';

export interface SandboxStatus {
  mode: SandboxMode;
  backend: SandboxBackend;
  binaryPath: string | null;
  active: boolean;
  reason: string;
}

export interface WrappedSpawn {
  file: string;
  args: string[];
  verbatim: boolean;
  sandboxed: boolean;
  backend: SandboxBackend;
}

/** Escape a path for a Seatbelt SBPL string literal. */
function escapeSbpl(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Find an executable in PATH (or absolute candidates). */
export function findBinary(
  name: string,
  candidates: readonly string[] = [],
  envPath: string = process.env.PATH ?? '',
  exists: (p: string) => boolean = existsSync,
): string | null {
  for (const c of candidates) {
    if (exists(c)) return c;
  }
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    if (exists(full)) return full;
  }
  return null;
}

const bwrapProbeCache = new Map<string, { ok: boolean; error?: string }>();

/**
 * Probe whether Linux `bwrap` can actually create a mount/user namespace on
 * this kernel (Ubuntu 24.04 AppArmor `restrict_unprivileged_userns=1` and
 * unprivileged containers often have `/usr/bin/bwrap` installed while rejecting
 * `uid map: Permission denied`). Cached per binary path for the process.
 */
function probeBwrapUsable(binaryPath: string): { ok: boolean; error?: string } {
  const cached = bwrapProbeCache.get(binaryPath);
  if (cached) return cached;
  try {
    const res = spawnSync(
      binaryPath,
      ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--', '/bin/true'],
      { timeout: 2_000, stdio: 'pipe', encoding: 'utf8' },
    );
    const ok = res.status === 0 && !res.error;
    const errText = (res.stderr || res.error?.message || '').trim().replace(/\s+/g, ' ').slice(0, 160);
    const out = ok ? { ok: true } : { ok: false, error: errText || `exit ${res.status ?? 'error'}` };
    bwrapProbeCache.set(binaryPath, out);
    return out;
  } catch (err: any) {
    const out = { ok: false, error: String(err?.message ?? err).slice(0, 160) };
    bwrapProbeCache.set(binaryPath, out);
    return out;
  }
}

/** Detect the available kernel sandbox backend on this host. */
export function detectSandbox(opts: {
  mode: SandboxMode;
  platform?: NodeJS.Platform;
  envPath?: string;
  exists?: (p: string) => boolean;
  /** Optional runtime capability probe seam for tests (defaults to live bwrap self-test when `exists` is not mocked). */
  probe?: (binaryPath: string) => { ok: boolean; error?: string };
}): SandboxStatus {
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;

  if (opts.mode === 'off') {
    return { mode: 'off', backend: 'none', binaryPath: null, active: false, reason: 'disabled (--sandbox off)' };
  }

  if (platform === 'darwin') {
    const bin = findBinary('sandbox-exec', ['/usr/bin/sandbox-exec'], opts.envPath, exists);
    if (bin) {
      return { mode: opts.mode, backend: 'seatbelt', binaryPath: bin, active: true, reason: 'macOS Seatbelt (sandbox-exec)' };
    }
    return { mode: opts.mode, backend: 'none', binaryPath: null, active: false, reason: 'sandbox-exec not found on macOS' };
  }

  if (platform === 'linux') {
    const bin = findBinary('bwrap', ['/usr/bin/bwrap', '/usr/local/bin/bwrap'], opts.envPath, exists);
    if (bin) {
      // Only probe the live host kernel when callers didn't inject a fake `exists` seam (unless they also passed `probe`).
      const shouldProbe = opts.probe !== undefined || opts.exists === undefined;
      if (shouldProbe) {
        const res = (opts.probe ?? probeBwrapUsable)(bin);
        if (!res.ok) {
          return {
            mode: opts.mode,
            backend: 'none',
            binaryPath: null,
            active: false,
            reason: `bubblewrap (bwrap) unavailable on this kernel (${res.error ?? 'user namespaces restricted'})`,
          };
        }
      }
      return { mode: opts.mode, backend: 'bwrap', binaryPath: bin, active: true, reason: 'Linux bubblewrap (bwrap)' };
    }
    return { mode: opts.mode, backend: 'none', binaryPath: null, active: false, reason: 'bubblewrap (bwrap) not installed' };
  }

  return {
    mode: opts.mode,
    backend: 'none',
    binaryPath: null,
    active: false,
    reason: `no native OS sandbox wired for ${platform}`,
  };
}

/**
 * Build a macOS Seatbelt (`.sbpl`) profile confining all filesystem writes to
 * `<root>` + temp dirs and denying reads of `~/.ssh`, `~/.aws`, `~/.gnupg`,
 * and `~/.config/digby` (unless they live inside `<root>`). Pure.
 */
export function buildSeatbeltProfile(opts: {
  root: string;
  home?: string;
  tmpDir?: string;
  allowNetwork?: boolean;
}): string {
  const root = path.resolve(opts.root);
  const home = opts.home ?? os.homedir();
  const tmpDir = opts.tmpDir ?? os.tmpdir();
  const allowNetwork = opts.allowNetwork !== false;

  const sensitiveDirs = ['.ssh', '.aws', '.gnupg', path.join('.config', 'digby')]
    .map((rel) => path.resolve(home, rel))
    .filter((abs) => abs !== root && !abs.startsWith(root + path.sep));

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    // Deny all filesystem writes by default, then carve out ONLY the checkout root & temp dirs.
    '(deny file-write*)',
    `(allow file-write* (subpath "${escapeSbpl(root)}"))`,
    '(allow file-write* (subpath "/tmp"))',
    '(allow file-write* (subpath "/private/tmp"))',
    '(allow file-write* (literal "/dev/null"))',
    '(allow file-write* (literal "/dev/tty"))',
  ];
  if (tmpDir && tmpDir !== '/tmp' && tmpDir !== '/private/tmp') {
    lines.push(`(allow file-write* (subpath "${escapeSbpl(path.resolve(tmpDir))}"))`);
  }
  for (const dir of sensitiveDirs) {
    lines.push(`(deny file-read* (subpath "${escapeSbpl(dir)}"))`);
    lines.push(`(deny file-write* (subpath "${escapeSbpl(dir)}"))`);
  }
  if (!allowNetwork) {
    lines.push('(deny network*)');
  }
  return lines.join('\n');
}

/**
 * Build a Linux `bwrap` argv mounting `/` read-only and binding ONLY `<root>`
 * read-write, masking credential dirs (`~/.ssh`, `~/.aws`, `~/.gnupg`,
 * `~/.config/digby`) with empty tmpfs if present outside `<root>`. Pure.
 */
export function buildBwrapArgv(opts: {
  root: string;
  cwd: string;
  shellFile: string;
  shellArgs: string[];
  home?: string;
  allowNetwork?: boolean;
  exists?: (p: string) => boolean;
}): string[] {
  const root = path.resolve(opts.root);
  const cwd = path.resolve(opts.cwd);
  const home = opts.home ?? os.homedir();
  const exists = opts.exists ?? existsSync;

  const args: string[] = [
    '--die-with-parent',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--bind', root, root,
  ];

  // Mask sensitive home credential directories outside the checkout root.
  for (const rel of ['.ssh', '.aws', '.gnupg', path.join('.config', 'digby')]) {
    const abs = path.resolve(home, rel);
    if (abs !== root && !abs.startsWith(root + path.sep) && exists(abs)) {
      args.push('--tmpfs', abs);
    }
  }

  if (opts.allowNetwork === false) {
    args.push('--unshare-net');
  }

  args.push('--chdir', cwd, '--', opts.shellFile, ...opts.shellArgs);
  return args;
}

/**
 * Wrap a shell invocation in the active kernel sandbox (or throw when
 * `mode === 'on'` and no sandbox backend is available).
 */
export function wrapCommandInSandbox(opts: {
  status: SandboxStatus;
  root: string;
  cwd: string;
  shellFile: string;
  shellArgs: string[];
  verbatim: boolean;
  home?: string;
  tmpDir?: string;
  allowNetwork?: boolean;
  exists?: (p: string) => boolean;
}): WrappedSpawn {
  if (!opts.status.active || !opts.status.binaryPath) {
    if (opts.status.mode === 'on') {
      throw new Error(`OS sandbox required (--sandbox on) but unavailable: ${opts.status.reason}`);
    }
    return {
      file: opts.shellFile,
      args: opts.shellArgs,
      verbatim: opts.verbatim,
      sandboxed: false,
      backend: 'none',
    };
  }

  if (opts.status.backend === 'seatbelt') {
    const profile = buildSeatbeltProfile({
      root: opts.root,
      home: opts.home,
      tmpDir: opts.tmpDir,
      allowNetwork: opts.allowNetwork,
    });
    return {
      file: opts.status.binaryPath,
      args: ['-p', profile, opts.shellFile, ...opts.shellArgs],
      verbatim: false,
      sandboxed: true,
      backend: 'seatbelt',
    };
  }

  if (opts.status.backend === 'bwrap') {
    const bwrapArgs = buildBwrapArgv({
      root: opts.root,
      cwd: opts.cwd,
      shellFile: opts.shellFile,
      shellArgs: opts.shellArgs,
      home: opts.home,
      allowNetwork: opts.allowNetwork,
      exists: opts.exists,
    });
    return {
      file: opts.status.binaryPath,
      args: bwrapArgs,
      verbatim: false,
      sandboxed: true,
      backend: 'bwrap',
    };
  }

  return {
    file: opts.shellFile,
    args: opts.shellArgs,
    verbatim: opts.verbatim,
    sandboxed: false,
    backend: 'none',
  };
}
