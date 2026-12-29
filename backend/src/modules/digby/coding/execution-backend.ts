/**
 * Pluggable Coding Execution Backends (`docker` | `ssh` | `daytona` | `modal`).
 *
 * Keeps Digby's existing Docker / Podman container path (`CODING_EXECUTION_BACKEND=docker`,
 * the default) 100% untouched while enabling self-hosted and low-footprint instances
 * (including Digby Lite or a small VPS without local Docker) to execute coding
 * session commands on:
 *
 *  - `ssh`     — a remote Linux/macOS host (homelab server, GPU box, dev VM) over
 *                OpenSSH (`execFile('ssh', ...)`, no local shell spawn,
 *                `StrictHostKeyChecking=yes` ALWAYS enforced, `BatchMode=yes`,
 *                workspace confined under `CODING_SSH_WORKSPACE_ROOT/<sessionId>`).
 *  - `daytona` — Daytona serverless hibernating sandboxes over its REST API
 *                (auto-creates per-session sandbox with `autoStopInterval`,
 *                auto-wakes hibernated sandboxes on demand, supports explicit
 *                `hibernateSession` and `stopSession`).
 *  - `modal`   — Modal serverless hibernating sandboxes via a lightweight Modal
 *                web bridge (`scripts/selfhost/modal-sandbox-bridge.py`,
 *                authenticated via Bearer/Modal token headers, idle auto-hibernate).
 *
 * PURE LEAF: imports only Node built-ins (`child_process`, `os`, `path`), zero
 * database/redis/env-boot dependencies so keyless unit tests stay fast and isolated.
 */

import { execFile } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

export type ExecutionBackendKind = 'docker' | 'ssh' | 'daytona' | 'modal';
export const EXECUTION_BACKEND_KINDS: readonly ExecutionBackendKind[] = ['docker', 'ssh', 'daytona', 'modal'];

export interface ExecutionOutcome {
  stdout: string;
  stderr: string;
}

export interface EnsureBackendResult {
  ok: boolean;
  sandboxId?: string;
  note?: string;
  error?: string;
}

export interface BackendDescriptor {
  kind: ExecutionBackendKind;
  configured: boolean;
  targetSummary: string;
  missing: string[];
}

export interface RemoteExecutionBackend {
  readonly kind: Exclude<ExecutionBackendKind, 'docker'>;
  ensureSession(sessionId: string, opts?: { worktree?: string; image?: string }): Promise<EnsureBackendResult>;
  exec(
    sessionId: string,
    command: string,
    cwd: string,
    timeoutMs: number,
    extraEnv?: Record<string, string>,
  ): Promise<ExecutionOutcome>;
  hibernateSession?(sessionId: string): Promise<void>;
  stopSession?(sessionId: string): Promise<void>;
  describe(): BackendDescriptor;
  systemNote(): string;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; stdin?: string },
) => Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }>;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const MAX_OUTPUT_BUFFER = 8 * 1024 * 1024;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9._-]{0,252}$|^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const SAFE_POSIX_ROOT_RE = /^\/[A-Za-z0-9._/-]{1,240}$/;
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Read the configured execution backend kind (`docker` by default). Pure. */
export function configuredExecutionBackend(env: NodeJS.ProcessEnv = process.env): ExecutionBackendKind {
  const raw = String(env.CODING_EXECUTION_BACKEND ?? '').trim().toLowerCase();
  if (raw === 'ssh' || raw === 'daytona' || raw === 'modal') return raw;
  return 'docker';
}

/** Sanitize a sessionId into a safe filesystem / sandbox label slug. Pure. */
export function safeBackendSessionSlug(sessionId: string): string {
  const cleaned = String(sessionId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return SAFE_SESSION_ID_RE.test(cleaned) ? cleaned : 'session';
}

/** Validate an HTTPS endpoint URL (allows http:// only for localhost/127.0.0.1/::1). Pure. */
export function validateBackendUrl(raw: string | undefined | null): string | null {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.username || u.password) return null;
    if (u.protocol === 'https:') return u.toString().replace(/\/+$/, '');
    if (u.protocol === 'http:') {
      const host = u.hostname.toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') {
        return u.toString().replace(/\/+$/, '');
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Single-quote a string safely for POSIX sh (`'...'` with internal `'` escaped as `'\''`).
 * Pure; immune to `$()`, backticks, globs, and newlines.
 */
export function posixShellQuote(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Wrap a command + optional `extraEnv` + working directory into a single POSIX
 * shell invocation that exports validated env keys safely without leaking quoting
 * bugs or arbitrary key injection. Pure.
 */
export function buildRemoteShellScript(
  command: string,
  remoteCwd: string,
  extraEnv?: Record<string, string>,
): string {
  const lines: string[] = [];
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (!SAFE_ENV_KEY_RE.test(k) || typeof v !== 'string') continue;
      lines.push(`export ${k}=${posixShellQuote(v)}`);
    }
  }
  lines.push(`mkdir -p ${posixShellQuote(remoteCwd)} && cd ${posixShellQuote(remoteCwd)}`);
  lines.push(command);
  return lines.join('\n');
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; stdin?: string },
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      [...args],
      {
        timeout: options.timeout,
        maxBuffer: options.maxBuffer ?? MAX_OUTPUT_BUFFER,
        env: options.env ?? process.env,
        killSignal: 'SIGKILL',
      },
      (err: any, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0, timedOut: false });
          return;
        }
        const timedOut = err.killed === true && (err.signal === 'SIGKILL' || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT');
        const exitCode = typeof err.code === 'number' ? err.code : null;
        const extraErr = !stderr && err.message ? `${err.message}\n` : '';
        resolve({
          stdout: String(stdout ?? ''),
          stderr: `${String(stderr ?? '')}${extraErr}`,
          exitCode,
          timedOut,
        });
      },
    );
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* ignore EPIPE if remote exits early */ });
      child.stdin.end(options.stdin, 'utf8');
    }
  });
}

function formatOutcome(r: { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }, label: string): ExecutionOutcome {
  if (r.timedOut) {
    return {
      stdout: r.stdout,
      stderr: `${r.stderr}${r.stderr.endsWith('\n') || !r.stderr ? '' : '\n'}[${label} — timed out]\n[exit: 124]`,
    };
  }
  if (r.exitCode !== 0) {
    return {
      stdout: r.stdout,
      stderr: `${r.stderr}${r.stderr.endsWith('\n') || !r.stderr ? '' : '\n'}[exit: ${r.exitCode ?? 'error'}]`,
    };
  }
  return { stdout: r.stdout, stderr: r.stderr };
}

// ── 1. Remote SSH Backend ────────────────────────────────────────────────────

export interface SshBackendConfig {
  host: string | null;
  port: number;
  keyPath: string | null;
  knownHostsPath: string;
  workspaceRoot: string;
  connectTimeoutSec: number;
}

export function parseSshBackendConfig(env: NodeJS.ProcessEnv = process.env): SshBackendConfig {
  const rawHost = String(env.CODING_SSH_HOST ?? '').trim();
  const host = rawHost && !rawHost.startsWith('-') && SAFE_SSH_HOST_RE.test(rawHost) ? rawHost : null;

  const rawPort = parseInt(String(env.CODING_SSH_PORT ?? '22').trim(), 10);
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 22;

  const rawKey = String(env.CODING_SSH_KEY_PATH ?? '').trim();
  const keyPath = rawKey && !rawKey.includes('\u0000') && !rawKey.startsWith('-') ? rawKey : null;

  const rawKnown = String(env.CODING_SSH_KNOWN_HOSTS ?? '').trim();
  const knownHostsPath = rawKnown && !rawKnown.includes('\u0000') && !rawKnown.startsWith('-')
    ? rawKnown
    : path.join(os.homedir(), '.ssh', 'known_hosts');

  const rawRoot = String(env.CODING_SSH_WORKSPACE_ROOT ?? '/srv/digby-workspaces').trim().replace(/\/+$/, '');
  const workspaceRoot = rawRoot && !rawRoot.includes('..') && SAFE_POSIX_ROOT_RE.test(rawRoot)
    ? rawRoot
    : '/srv/digby-workspaces';

  const rawTimeout = parseInt(String(env.CODING_SSH_CONNECT_TIMEOUT_SEC ?? '15').trim(), 10);
  const connectTimeoutSec = Number.isInteger(rawTimeout) && rawTimeout >= 3 && rawTimeout <= 120 ? rawTimeout : 15;

  return { host, port, keyPath, knownHostsPath, workspaceRoot, connectTimeoutSec };
}

export class SshExecutionBackend implements RemoteExecutionBackend {
  readonly kind = 'ssh' as const;
  private readonly cfg: SshBackendConfig;
  private readonly execFileImpl: ExecFileLike;

  constructor(env: NodeJS.ProcessEnv = process.env, deps: { execFile?: ExecFileLike } = {}) {
    this.cfg = parseSshBackendConfig(env);
    this.execFileImpl = deps.execFile ?? defaultExecFile;
  }

  describe(): BackendDescriptor {
    const missing: string[] = [];
    if (!this.cfg.host) missing.push('CODING_SSH_HOST');
    return {
      kind: 'ssh',
      configured: missing.length === 0,
      targetSummary: this.cfg.host ? `ssh://${this.cfg.host}:${this.cfg.port}${this.cfg.workspaceRoot}` : 'ssh (unconfigured)',
      missing,
    };
  }

  /** Build hardened OpenSSH argv (StrictHostKeyChecking=yes, BatchMode=yes, no shell). */
  buildSshArgs(remoteCommand: string): string[] {
    if (!this.cfg.host) throw new Error('CODING_SSH_HOST is not configured or invalid');
    const args: string[] = [
      '-p', String(this.cfg.port),
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', `UserKnownHostsFile=${this.cfg.knownHostsPath}`,
      '-o', `ConnectTimeout=${this.cfg.connectTimeoutSec}`,
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
    ];
    if (this.cfg.keyPath) {
      args.push('-i', this.cfg.keyPath, '-o', 'IdentitiesOnly=yes');
    }
    args.push('--', this.cfg.host, remoteCommand);
    return args;
  }

  sessionDir(sessionId: string): string {
    return `${this.cfg.workspaceRoot}/${safeBackendSessionSlug(sessionId)}`;
  }

  async ensureSession(sessionId: string): Promise<EnsureBackendResult> {
    if (!this.cfg.host) {
      return { ok: false, error: 'Remote SSH backend is missing CODING_SSH_HOST.' };
    }
    const dir = this.sessionDir(sessionId);
    const args = this.buildSshArgs(`mkdir -p ${posixShellQuote(dir)} && echo READY`);
    const res = await this.execFileImpl('ssh', args, { timeout: (this.cfg.connectTimeoutSec + 10) * 1000 });
    if (res.exitCode !== 0 || !res.stdout.includes('READY')) {
      return {
        ok: false,
        error: `SSH workspace init failed on ${this.cfg.host}: ${(res.stderr || 'no response').trim().slice(0, 400)}`,
      };
    }
    return { ok: true, sandboxId: `${this.cfg.host}:${dir}`, note: `Connected via SSH to ${this.cfg.host}` };
  }

  async exec(
    sessionId: string,
    command: string,
    _cwd: string,
    timeoutMs: number,
    extraEnv?: Record<string, string>,
  ): Promise<ExecutionOutcome> {
    if (!this.cfg.host) {
      return { stdout: '', stderr: '[ssh backend] CODING_SSH_HOST is not configured.\n[exit: 126]' };
    }
    const remoteDir = this.sessionDir(sessionId);
    const script = buildRemoteShellScript(command, remoteDir, extraEnv);
    // Stream script over ssh stdin (`bash -s`) so exported env credentials never appear in argv / `ps`.
    const args = this.buildSshArgs('bash -s');
    const res = await this.execFileImpl('ssh', args, {
      timeout: Math.max(1_000, Math.min(timeoutMs, 600_000)),
      maxBuffer: MAX_OUTPUT_BUFFER,
      stdin: `${script}\n`,
    });
    return formatOutcome(res, 'ssh backend');
  }

  async stopSession(sessionId: string): Promise<void> {
    if (!this.cfg.host) return;
    // Non-destructive stop: leaves workspace directory intact unless operator cleans it up.
    void sessionId;
  }

  systemNote(): string {
    return `\n\n[REMOTE EXECUTION BACKEND: SSH]\nCommands execute on the configured remote SSH host (${this.cfg.host ?? 'unconfigured'}:${this.cfg.port}) inside ${this.cfg.workspaceRoot}/<session> with strict host-key verification. Each run_command is a fresh remote bash invocation.`;
  }
}

// ── 2. Daytona Serverless Sandbox Backend ────────────────────────────────────

export interface DaytonaBackendConfig {
  apiUrl: string | null;
  apiKey: string | null;
  target: string | null;
  image: string | null;
  autoStopMin: number;
}

export function parseDaytonaBackendConfig(env: NodeJS.ProcessEnv = process.env): DaytonaBackendConfig {
  const apiUrl = validateBackendUrl(env.DAYTONA_API_URL || 'https://app.daytona.io/api');
  const rawKey = String(env.DAYTONA_API_KEY ?? '').trim();
  const apiKey = rawKey.length >= 8 ? rawKey : null;
  const target = String(env.DAYTONA_TARGET ?? '').trim() || null;
  const image = String(env.DAYTONA_IMAGE ?? '').trim() || null;
  const rawStop = parseInt(String(env.DAYTONA_AUTO_STOP_MIN ?? '15').trim(), 10);
  const autoStopMin = Number.isInteger(rawStop) && rawStop >= 1 && rawStop <= 1440 ? rawStop : 15;
  return { apiUrl, apiKey, target, image, autoStopMin };
}

export class DaytonaExecutionBackend implements RemoteExecutionBackend {
  readonly kind = 'daytona' as const;
  private readonly cfg: DaytonaBackendConfig;
  private readonly fetchImpl: FetchLike;
  private readonly sandboxIds = new Map<string, string>();

  constructor(env: NodeJS.ProcessEnv = process.env, deps: { fetch?: FetchLike } = {}) {
    this.cfg = parseDaytonaBackendConfig(env);
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
  }

  describe(): BackendDescriptor {
    const missing: string[] = [];
    if (!this.cfg.apiUrl) missing.push('DAYTONA_API_URL');
    if (!this.cfg.apiKey) missing.push('DAYTONA_API_KEY');
    return {
      kind: 'daytona',
      configured: missing.length === 0,
      targetSummary: this.cfg.apiUrl ? `${this.cfg.apiUrl}${this.cfg.target ? ` (${this.cfg.target})` : ''}` : 'daytona (unconfigured)',
      missing,
    };
  }

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.cfg.apiKey ?? ''}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
  }

  async ensureSession(sessionId: string, opts?: { image?: string }): Promise<EnsureBackendResult> {
    if (!this.cfg.apiUrl || !this.cfg.apiKey) {
      return { ok: false, error: 'Daytona backend requires DAYTONA_API_URL and DAYTONA_API_KEY.' };
    }
    const slug = safeBackendSessionSlug(sessionId);
    const existing = this.sandboxIds.get(slug);
    if (existing) {
      return { ok: true, sandboxId: existing };
    }
    const payload: Record<string, unknown> = {
      autoStopInterval: this.cfg.autoStopMin,
      labels: { digby_session: slug },
      ...(this.cfg.target ? { target: this.cfg.target } : {}),
      ...(opts?.image || this.cfg.image ? { image: opts?.image || this.cfg.image } : {}),
    };
    try {
      const res = await this.fetchImpl(`${this.cfg.apiUrl}/sandbox`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      if (!res.ok) {
        return { ok: false, error: `Daytona sandbox creation failed (HTTP ${res.status}): ${text.slice(0, 300)}` };
      }
      const data = text ? JSON.parse(text) : {};
      const sandboxId = typeof data?.id === 'string' && data.id.trim() ? data.id.trim() : null;
      if (!sandboxId) return { ok: false, error: 'Daytona API returned no sandbox id.' };
      this.sandboxIds.set(slug, sandboxId);
      return { ok: true, sandboxId, note: `Daytona sandbox ${sandboxId} ready (auto-hibernates after ${this.cfg.autoStopMin}m idle)` };
    } catch (err: any) {
      return { ok: false, error: `Daytona API unreachable: ${err?.message ?? err}` };
    }
  }

  private async wakeSandbox(sandboxId: string): Promise<boolean> {
    if (!this.cfg.apiUrl || !this.cfg.apiKey) return false;
    try {
      const res = await this.fetchImpl(`${this.cfg.apiUrl}/sandbox/${encodeURIComponent(sandboxId)}/start`, {
        method: 'POST',
        headers: this.headers(),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async exec(
    sessionId: string,
    command: string,
    _cwd: string,
    timeoutMs: number,
    extraEnv?: Record<string, string>,
  ): Promise<ExecutionOutcome> {
    const ensured = await this.ensureSession(sessionId);
    if (!ensured.ok || !ensured.sandboxId) {
      return { stdout: '', stderr: `[daytona backend] ${ensured.error || 'sandbox unavailable'}\n[exit: 126]` };
    }
    const sandboxId = ensured.sandboxId;
    const remoteCwd = `/workspace/${safeBackendSessionSlug(sessionId)}`;
    const script = buildRemoteShellScript(command, remoteCwd, extraEnv);
    const timeoutSec = Math.max(1, Math.min(Math.ceil(timeoutMs / 1000), 600));

    const runOnce = async (): Promise<Response> =>
      this.fetchImpl(`${this.cfg.apiUrl}/toolbox/${encodeURIComponent(sandboxId)}/toolbox/process/execute`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ command: `bash -lc ${posixShellQuote(script)}`, cwd: remoteCwd, timeout: timeoutSec }),
      });

    try {
      let res = await runOnce();
      // Auto-wake hibernated Daytona sandbox once on 409/503
      if (res.status === 409 || res.status === 503) {
        const woke = await this.wakeSandbox(sandboxId);
        if (woke) res = await runOnce();
      }
      const text = await res.text();
      if (!res.ok) {
        return { stdout: '', stderr: `[daytona backend] HTTP ${res.status}: ${text.slice(0, 400)}\n[exit: 126]` };
      }
      const data = text ? JSON.parse(text) : {};
      const exitCode = Number.isInteger(data?.exitCode) ? data.exitCode : (Number.isInteger(data?.code) ? data.code : 0);
      const stdout = typeof data?.result === 'string' ? data.result : String(data?.stdout ?? '');
      const stderr = String(data?.stderr ?? '');
      return formatOutcome({ stdout, stderr, exitCode, timedOut: false }, 'daytona backend');
    } catch (err: any) {
      return { stdout: '', stderr: `[daytona backend] request failed: ${err?.message ?? err}\n[exit: 126]` };
    }
  }

  async hibernateSession(sessionId: string): Promise<void> {
    const slug = safeBackendSessionSlug(sessionId);
    const sandboxId = this.sandboxIds.get(slug);
    if (!sandboxId || !this.cfg.apiUrl || !this.cfg.apiKey) return;
    await this.fetchImpl(`${this.cfg.apiUrl}/sandbox/${encodeURIComponent(sandboxId)}/stop`, {
      method: 'POST',
      headers: this.headers(),
    }).catch(() => undefined);
  }

  async stopSession(sessionId: string): Promise<void> {
    const slug = safeBackendSessionSlug(sessionId);
    const sandboxId = this.sandboxIds.get(slug);
    if (!sandboxId || !this.cfg.apiUrl || !this.cfg.apiKey) return;
    this.sandboxIds.delete(slug);
    await this.fetchImpl(`${this.cfg.apiUrl}/sandbox/${encodeURIComponent(sandboxId)}`, {
      method: 'DELETE',
      headers: this.headers(),
    }).catch(() => undefined);
  }

  systemNote(): string {
    return `\n\n[REMOTE EXECUTION BACKEND: DAYTONA SERVERLESS SANDBOX]\nCommands execute inside a dedicated Daytona cloud sandbox (auto-hibernates after ${this.cfg.autoStopMin} min idle and wakes transparently on the next command).`;
  }
}

// ── 3. Modal Serverless Sandbox Backend ──────────────────────────────────────

export interface ModalBackendConfig {
  endpointUrl: string | null;
  tokenId: string | null;
  tokenSecret: string | null;
  appName: string;
  idleTimeoutSec: number;
}

export function parseModalBackendConfig(env: NodeJS.ProcessEnv = process.env): ModalBackendConfig {
  const endpointUrl = validateBackendUrl(env.MODAL_SANDBOX_ENDPOINT);
  const tokenId = String(env.MODAL_TOKEN_ID ?? '').trim() || null;
  const tokenSecret = String(env.MODAL_TOKEN_SECRET ?? '').trim() || null;
  const rawApp = String(env.MODAL_APP_NAME ?? 'digby-sandbox').trim();
  const appName = /^[A-Za-z0-9._-]{1,80}$/.test(rawApp) ? rawApp : 'digby-sandbox';
  const rawIdle = parseInt(String(env.MODAL_IDLE_TIMEOUT_SEC ?? '900').trim(), 10);
  const idleTimeoutSec = Number.isInteger(rawIdle) && rawIdle >= 60 && rawIdle <= 86400 ? rawIdle : 900;
  return { endpointUrl, tokenId, tokenSecret, appName, idleTimeoutSec };
}

export class ModalExecutionBackend implements RemoteExecutionBackend {
  readonly kind = 'modal' as const;
  private readonly cfg: ModalBackendConfig;
  private readonly fetchImpl: FetchLike;
  private readonly sandboxIds = new Map<string, string>();

  constructor(env: NodeJS.ProcessEnv = process.env, deps: { fetch?: FetchLike } = {}) {
    this.cfg = parseModalBackendConfig(env);
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
  }

  describe(): BackendDescriptor {
    const missing: string[] = [];
    if (!this.cfg.endpointUrl) missing.push('MODAL_SANDBOX_ENDPOINT');
    if (!this.cfg.tokenId) missing.push('MODAL_TOKEN_ID');
    if (!this.cfg.tokenSecret) missing.push('MODAL_TOKEN_SECRET');
    return {
      kind: 'modal',
      configured: missing.length === 0,
      targetSummary: this.cfg.endpointUrl ? `${this.cfg.endpointUrl} (${this.cfg.appName})` : 'modal (unconfigured)',
      missing,
    };
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-modal-token-id': this.cfg.tokenId ?? '',
      'x-modal-token-secret': this.cfg.tokenSecret ?? '',
    };
  }

  async ensureSession(sessionId: string, opts?: { image?: string }): Promise<EnsureBackendResult> {
    if (!this.cfg.endpointUrl || !this.cfg.tokenId || !this.cfg.tokenSecret) {
      return { ok: false, error: 'Modal backend requires MODAL_SANDBOX_ENDPOINT, MODAL_TOKEN_ID, and MODAL_TOKEN_SECRET.' };
    }
    const slug = safeBackendSessionSlug(sessionId);
    const existing = this.sandboxIds.get(slug);
    if (existing) return { ok: true, sandboxId: existing };
    try {
      const res = await this.fetchImpl(`${this.cfg.endpointUrl}/ensure`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          sessionId: slug,
          appName: this.cfg.appName,
          idleTimeoutSec: this.cfg.idleTimeoutSec,
          ...(opts?.image ? { image: opts.image } : {}),
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        return { ok: false, error: `Modal sandbox ensure failed (HTTP ${res.status}): ${text.slice(0, 300)}` };
      }
      const data = text ? JSON.parse(text) : {};
      const sandboxId = typeof data?.sandboxId === 'string' && data.sandboxId.trim() ? data.sandboxId.trim() : slug;
      this.sandboxIds.set(slug, sandboxId);
      return { ok: true, sandboxId, note: `Modal sandbox ${sandboxId} ready (idle timeout ${this.cfg.idleTimeoutSec}s)` };
    } catch (err: any) {
      return { ok: false, error: `Modal sandbox bridge unreachable: ${err?.message ?? err}` };
    }
  }

  async exec(
    sessionId: string,
    command: string,
    _cwd: string,
    timeoutMs: number,
    extraEnv?: Record<string, string>,
  ): Promise<ExecutionOutcome> {
    const ensured = await this.ensureSession(sessionId);
    if (!ensured.ok || !ensured.sandboxId) {
      return { stdout: '', stderr: `[modal backend] ${ensured.error || 'sandbox unavailable'}\n[exit: 126]` };
    }
    const remoteCwd = `/workspace/${safeBackendSessionSlug(sessionId)}`;
    const script = buildRemoteShellScript(command, remoteCwd, extraEnv);
    try {
      const res = await this.fetchImpl(`${this.cfg.endpointUrl}/exec`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          sandboxId: ensured.sandboxId,
          sessionId: safeBackendSessionSlug(sessionId),
          command: script,
          cwd: remoteCwd,
          timeoutSec: Math.max(1, Math.min(Math.ceil(timeoutMs / 1000), 600)),
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        return { stdout: '', stderr: `[modal backend] HTTP ${res.status}: ${text.slice(0, 400)}\n[exit: 126]` };
      }
      const data = text ? JSON.parse(text) : {};
      return formatOutcome(
        {
          stdout: String(data?.stdout ?? ''),
          stderr: String(data?.stderr ?? ''),
          exitCode: Number.isInteger(data?.exitCode) ? data.exitCode : 0,
          timedOut: data?.timedOut === true,
        },
        'modal backend',
      );
    } catch (err: any) {
      return { stdout: '', stderr: `[modal backend] request failed: ${err?.message ?? err}\n[exit: 126]` };
    }
  }

  async hibernateSession(sessionId: string): Promise<void> {
    const slug = safeBackendSessionSlug(sessionId);
    const sandboxId = this.sandboxIds.get(slug);
    if (!sandboxId || !this.cfg.endpointUrl) return;
    await this.fetchImpl(`${this.cfg.endpointUrl}/hibernate`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sandboxId, sessionId: slug }),
    }).catch(() => undefined);
  }

  async stopSession(sessionId: string): Promise<void> {
    const slug = safeBackendSessionSlug(sessionId);
    const sandboxId = this.sandboxIds.get(slug);
    if (!sandboxId || !this.cfg.endpointUrl) return;
    this.sandboxIds.delete(slug);
    await this.fetchImpl(`${this.cfg.endpointUrl}/stop`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sandboxId, sessionId: slug }),
    }).catch(() => undefined);
  }

  systemNote(): string {
    return `\n\n[REMOTE EXECUTION BACKEND: MODAL SERVERLESS SANDBOX]\nCommands execute inside a dedicated Modal cloud sandbox (auto-hibernates after ${this.cfg.idleTimeoutSec}s idle).`;
  }
}

// ── Factory & singleton cache ────────────────────────────────────────────────

const backendCache = new Map<string, RemoteExecutionBackend>();

/**
 * Resolve the configured remote execution backend, or `null` when using the
 * default Docker/local-process execution path (`CODING_EXECUTION_BACKEND=docker` or unset).
 */
export function resolveRemoteExecutionBackend(
  env: NodeJS.ProcessEnv = process.env,
  deps: { execFile?: ExecFileLike; fetch?: FetchLike } = {},
): RemoteExecutionBackend | null {
  const kind = configuredExecutionBackend(env);
  if (kind === 'docker') return null;
  if (deps.execFile || deps.fetch) {
    if (kind === 'ssh') return new SshExecutionBackend(env, { execFile: deps.execFile });
    if (kind === 'daytona') return new DaytonaExecutionBackend(env, { fetch: deps.fetch });
    return new ModalExecutionBackend(env, { fetch: deps.fetch });
  }
  const cacheKey = JSON.stringify([
    kind,
    env.CODING_SSH_HOST,
    env.CODING_SSH_PORT,
    env.DAYTONA_API_URL,
    env.MODAL_SANDBOX_ENDPOINT,
  ]);
  const cached = backendCache.get(cacheKey);
  if (cached) return cached;
  const created: RemoteExecutionBackend = kind === 'ssh'
    ? new SshExecutionBackend(env)
    : kind === 'daytona'
      ? new DaytonaExecutionBackend(env)
      : new ModalExecutionBackend(env);
  backendCache.set(cacheKey, created);
  return created;
}

/** Describe the active execution backend for setup checklists & diagnostics. Pure. */
export function describeExecutionBackend(env: NodeJS.ProcessEnv = process.env): BackendDescriptor {
  const remote = resolveRemoteExecutionBackend(env);
  if (!remote) {
    return {
      kind: 'docker',
      configured: env.CODING_CONTAINER_MODE === '1',
      targetSummary: env.CODING_CONTAINER_MODE === '1' ? 'docker (container mode)' : 'local process / docker',
      missing: [],
    };
  }
  return remote.describe();
}
