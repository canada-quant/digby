/**
 * digby doctor [--fix] — inspect and optionally auto-remediate local CLI health:
 *   1. Config file existence, JSON validity, and 0600 permissions (--fix tightens)
 *   2. Server URL, protocol compatibility, and token/scope health
 *   3. Local toolchain availability (git, rg, kernel OS sandbox bwrap / sandbox-exec)
 *   4. Checkout `.digby/hooks.json` syntax & trust status
 *   5. Stale temporary snapshot index files (--fix cleans files >24h old)
 */

import { existsSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DigbyApi, ApiError } from '../api';
import {
  configMode,
  loadConfig,
  modeTooOpen,
  resolveCredentials,
  resolveProfileConfig,
  type CliConfig,
} from '../config';
import { parseLocalHooksJson } from '../local/hooks';
import { detectSandbox, findBinary, type SandboxStatus } from '../local/sandbox';
import { Renderer } from '../render';
import { PROTOCOL, VERSION } from '../version';
import { EXIT, resolveConfigPath, type Io } from './common';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'fixed';

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  remediation?: string;
}

export interface DoctorReport {
  ok: boolean;
  cli: string;
  protocol: number;
  profile: string;
  fixed: number;
  checks: DoctorCheck[];
}

export interface DoctorDeps {
  findBinary?: (name: string, candidates?: readonly string[]) => string | null;
  detectSandbox?: () => SandboxStatus;
  tmpDir?: string;
  nowMs?: () => number;
  platform?: NodeJS.Platform;
}

const STALE_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000;
const STALE_SNAP_PREFIX = 'digby-snap-idx-';

export async function runDoctorChecks(
  opts: { fix: boolean; profile?: string },
  io: Io,
  deps: DoctorDeps = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const platform = deps.platform ?? process.platform;
  const now = (deps.nowMs ?? Date.now)();
  const findBin = deps.findBinary ?? ((name, cands) => findBinary(name, cands, io.env.PATH ?? process.env.PATH ?? ''));
  const file = resolveConfigPath(io);

  // 1. Config existence, validity & 0600 permissions
  let config: CliConfig = {};
  let configExists = false;
  let configValid = true;
  try {
    await fsp.access(file);
    configExists = true;
  } catch {
    configExists = false;
  }

  if (!configExists) {
    checks.push({
      id: 'config_file',
      label: 'Config file',
      status: io.env.DIGBY_URL && io.env.DIGBY_TOKEN ? 'ok' : 'warn',
      detail: io.env.DIGBY_URL && io.env.DIGBY_TOKEN
        ? `${file} not present (using DIGBY_URL / DIGBY_TOKEN env vars)`
        : `${file} does not exist yet`,
      ...(io.env.DIGBY_URL && io.env.DIGBY_TOKEN ? {} : { remediation: 'Run "digby login" to save your instance URL and token.' }),
    });
  } else {
    try {
      config = await loadConfig(file);
      checks.push({ id: 'config_file', label: 'Config file', status: 'ok', detail: `${file} (valid JSON)` });
    } catch (err: any) {
      configValid = false;
      checks.push({
        id: 'config_file',
        label: 'Config file',
        status: 'fail',
        detail: String(err?.message ?? err),
        remediation: `Repair JSON syntax in ${file} or remove it and re-run "digby login".`,
      });
    }

    if (platform !== 'win32') {
      const mode = await configMode(file);
      if (modeTooOpen(mode)) {
        if (opts.fix) {
          try {
            await fsp.chmod(path.dirname(file), 0o700).catch(() => undefined);
            await fsp.chmod(file, 0o600);
            checks.push({
              id: 'config_perms',
              label: 'Config permissions',
              status: 'fixed',
              detail: `Tightened ${file} from 0${mode!.toString(8)} to 0600`,
            });
          } catch (err: any) {
            checks.push({
              id: 'config_perms',
              label: 'Config permissions',
              status: 'fail',
              detail: `0${mode!.toString(8)} (chmod failed: ${err?.message ?? err})`,
              remediation: `Run: chmod 600 ${file}`,
            });
          }
        } else {
          checks.push({
            id: 'config_perms',
            label: 'Config permissions',
            status: 'fail',
            detail: `${file} mode is 0${mode!.toString(8)} (readable by group/other)`,
            remediation: `Run "digby doctor --fix" or: chmod 600 ${file}`,
          });
        }
      } else if (mode !== null) {
        checks.push({
          id: 'config_perms',
          label: 'Config permissions',
          status: 'ok',
          detail: `0${mode.toString(8)} (owner-only)`,
        });
      }
    }
  }

  const profileView = resolveProfileConfig(config, opts.profile, io.env);
  const creds = resolveCredentials(config, io.env, opts.profile);

  // 2. Server URL & protocol health
  if (!creds.url || !creds.token) {
    checks.push({
      id: 'server_health',
      label: 'Server & auth',
      status: configValid ? 'warn' : 'fail',
      detail: 'No credentials configured',
      remediation: `Run "digby login${opts.profile ? ` --profile ${opts.profile}` : ''}" or set DIGBY_URL and DIGBY_TOKEN.`,
    });
  } else {
    let urlOk = true;
    try {
      const parsed = new URL(creds.url);
      if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
        checks.push({
          id: 'server_tls',
          label: 'Instance transport',
          status: 'warn',
          detail: `${creds.url} uses plain HTTP on a non-loopback host`,
          remediation: 'Use an https:// instance URL so agent tokens never travel in cleartext.',
        });
      }
    } catch {
      urlOk = false;
      checks.push({
        id: 'server_health',
        label: 'Server & auth',
        status: 'fail',
        detail: `Invalid instance URL: ${creds.url}`,
        remediation: 'Run "digby login --url https://<your-instance>" to update it.',
      });
    }
    if (urlOk) {
      try {
        const st = await new DigbyApi(creds.url, creds.token, io.fetch).status();
        if (st.protocol !== PROTOCOL) {
          checks.push({
            id: 'server_health',
            label: 'Server & auth',
            status: 'warn',
            detail: `Connected to ${creds.url}, but protocol mismatch (server ${st.protocol}, CLI ${PROTOCOL})`,
            remediation: 'Upgrade @digby/cli or the Digby server so both speak the same CLI protocol.',
          });
        } else {
          const scopeStr = st.scopes ? st.scopes.join(', ') : 'full';
          checks.push({
            id: 'server_health',
            label: 'Server & auth',
            status: 'ok',
            detail: `${creds.url} (protocol ${st.protocol}, user ${st.user.email ?? st.user.id}, scopes: ${scopeStr})`,
          });
        }
      } catch (err: any) {
        const detail = err instanceof ApiError ? err.message : String(err?.message ?? err);
        checks.push({
          id: 'server_health',
          label: 'Server & auth',
          status: 'fail',
          detail,
          remediation: err instanceof ApiError && (err.status === 401 || err.status === 403)
            ? 'Run "digby login" with a valid agent token carrying the code:run scope.'
            : 'Verify network connectivity and your instance URL.',
        });
      }
    }
  }

  // 3. Local toolchain: git, rg, OS sandbox
  const gitBin = findBin('git', ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git']);
  checks.push({
    id: 'tool_git',
    label: 'git',
    status: gitBin ? 'ok' : 'warn',
    detail: gitBin ? `found at ${gitBin}` : 'not found on PATH (snapshots & /diff will degrade)',
    ...(gitBin ? {} : { remediation: 'Install git for full shadow-tree snapshots and /diff support.' }),
  });

  const rgBin = findBin('rg', ['/usr/bin/rg', '/usr/local/bin/rg', '/opt/homebrew/bin/rg']);
  checks.push({
    id: 'tool_rg',
    label: 'ripgrep (rg)',
    status: rgBin ? 'ok' : 'warn',
    detail: rgBin ? `found at ${rgBin}` : 'not found on PATH (grep falls back to pure-Node scan)',
    ...(rgBin ? {} : { remediation: 'Install ripgrep (rg) for faster workspace search.' }),
  });

  const sandbox = deps.detectSandbox
    ? deps.detectSandbox()
    : detectSandbox({ mode: 'auto', platform, envPath: io.env.PATH ?? process.env.PATH ?? '' });
  checks.push({
    id: 'os_sandbox',
    label: 'OS sandbox',
    status: sandbox.active ? 'ok' : 'warn',
    detail: sandbox.active ? `${sandbox.reason} (${sandbox.binaryPath})` : sandbox.reason,
    ...(sandbox.active
      ? {}
      : {
          remediation: platform === 'linux'
            ? 'Install bubblewrap (bwrap) and allow unprivileged user namespaces for kernel write isolation.'
            : platform === 'darwin'
              ? 'Ensure /usr/bin/sandbox-exec is available.'
              : 'Kernel OS sandboxing is currently supported on macOS and Linux.',
        }),
  });

  // 4. `.digby/hooks.json` trust & syntax in current checkout
  const hooksFile = path.join(io.cwd, '.digby', 'hooks.json');
  if (!existsSync(hooksFile)) {
    checks.push({
      id: 'project_hooks',
      label: 'Project hooks',
      status: 'ok',
      detail: 'No .digby/hooks.json in current directory',
    });
  } else {
    try {
      const raw = await fsp.readFile(hooksFile, 'utf8');
      const parsedJson = JSON.parse(raw);
      const parsedHooks = parseLocalHooksJson(parsedJson);
      const totalRules = parsedHooks.PreToolUse.length + parsedHooks.PostToolUse.length;
      const realCwd = await fsp.realpath(io.cwd).catch(() => path.resolve(io.cwd));
      const trustedRoots = (profileView.local?.trustedProjectHookRoots ?? []).map((r) => path.resolve(r));
      const trusted = profileView.local?.trustProjectHooks === true || trustedRoots.includes(realCwd);
      checks.push({
        id: 'project_hooks',
        label: 'Project hooks',
        status: trusted ? 'ok' : 'warn',
        detail: `${hooksFile} valid (${totalRules} rule(s), ${trusted ? 'trusted' : 'untrusted — will not run unless --trust-hooks is passed'})`,
        ...(trusted ? {} : { remediation: 'Review .digby/hooks.json, then pass --trust-hooks or add this root to local.trustedProjectHookRoots.' }),
      });
    } catch (err: any) {
      checks.push({
        id: 'project_hooks',
        label: 'Project hooks',
        status: 'fail',
        detail: `${hooksFile} is invalid JSON (${err?.message ?? err})`,
        remediation: `Fix JSON syntax in ${hooksFile}.`,
      });
    }
  }

  // 5. Stale temporary snapshot cleanup
  const tmpDir = deps.tmpDir ?? os.tmpdir();
  const staleFiles: string[] = [];
  let staleBytes = 0;
  try {
    const entries = await fsp.readdir(tmpDir);
    for (const name of entries) {
      if (!name.startsWith(STALE_SNAP_PREFIX)) continue;
      const full = path.join(tmpDir, name);
      try {
        const st = await fsp.stat(full);
        if (st.isFile() && now - st.mtimeMs >= STALE_SNAPSHOT_AGE_MS) {
          staleFiles.push(full);
          staleBytes += st.size;
        }
      } catch { /* ignore disappearing temp file */ }
    }
  } catch { /* unreadable tmp dir */ }

  if (!staleFiles.length) {
    checks.push({
      id: 'stale_snapshots',
      label: 'Snapshot temp files',
      status: 'ok',
      detail: 'No stale snapshot index files found',
    });
  } else if (opts.fix) {
    let removed = 0;
    for (const f of staleFiles) {
      try {
        await fsp.unlink(f);
        removed++;
      } catch { /* best-effort */ }
    }
    checks.push({
      id: 'stale_snapshots',
      label: 'Snapshot temp files',
      status: removed === staleFiles.length ? 'fixed' : 'warn',
      detail: `Removed ${removed}/${staleFiles.length} stale snapshot index file(s) (${staleBytes} bytes)`,
    });
  } else {
    checks.push({
      id: 'stale_snapshots',
      label: 'Snapshot temp files',
      status: 'warn',
      detail: `Found ${staleFiles.length} stale snapshot index file(s) (${staleBytes} bytes) in ${tmpDir}`,
      remediation: 'Run "digby doctor --fix" to remove stale temporary snapshot index files.',
    });
  }

  const fixed = checks.filter((c) => c.status === 'fixed').length;
  const hasFail = checks.some((c) => c.status === 'fail');
  return {
    ok: !hasFail,
    cli: VERSION,
    protocol: PROTOCOL,
    profile: profileView.profile,
    fixed,
    checks,
  };
}

export async function doctorCommand(
  cmd: { fix: boolean; profile?: string; json: boolean; noColor: boolean; verbose: boolean },
  io: Io,
  deps: DoctorDeps = {},
): Promise<number> {
  const render = new Renderer({ out: io.stdout, err: io.stderr, env: io.env, json: cmd.json, noColor: cmd.noColor, verbose: cmd.verbose });
  const report = await runDoctorChecks({ fix: cmd.fix, profile: cmd.profile }, io, deps);

  if (cmd.json) {
    render.emitJson(report);
    return report.ok ? EXIT.ok : EXIT.failed;
  }

  render.line(render.paint('bold', `Digby CLI doctor — v${report.cli} (profile: ${report.profile})`));
  for (const c of report.checks) {
    const badge =
      c.status === 'ok' ? render.paint('green', '✓')
      : c.status === 'fixed' ? render.paint('cyan', '✓ fixed')
      : c.status === 'warn' ? render.paint('yellow', '!')
      : render.paint('red', '✗');
    render.line(`  ${badge}  ${render.paint('bold', c.label.padEnd(20))} ${c.detail}`);
    if (c.remediation) render.line(`       ${render.paint('dim', `→ ${c.remediation}`)}`);
  }
  if (report.ok) {
    render.success(report.fixed > 0 ? `Healthy (${report.fixed} issue(s) auto-fixed).` : 'All critical checks passed.');
  } else {
    render.error('One or more critical checks failed (see remediations above).');
  }
  return report.ok ? EXIT.ok : EXIT.failed;
}
