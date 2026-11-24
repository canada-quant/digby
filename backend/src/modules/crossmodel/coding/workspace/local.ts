/**
 * ENG-11 — the `local` workspace target: commands run on the Digby host, in
 * the worktree (today's host-worktree mode, CODING_CONTAINER_MODE off), plus
 * the host-exec primitive the docker workspace falls back to when container
 * mode is off.
 *
 * SAFETY: host execution runs agent and repository code inside the backend
 * process's machine. It is refused whenever container isolation is configured
 * (CODING_CONTAINER_MODE=1) — exactly the fail-closed rule the agent shell has
 * had since the 2026-07-21 audit.
 *
 * SEC-9 network-off on the host: enforced with an unprivileged network
 * namespace (`unshare --net --map-root-user`, loopback only) when the kernel
 * allows it; otherwise the target declares it cannot enforce network-off and a
 * network-off session refuses to run here. A sandbox runtime cannot apply to
 * the host at all — such a session refuses.
 */

import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { lspHostEnv, spawnLspScript } from '../lsp/transport';
import { execErrorExitMarker, TIMED_OUT_EXIT_MARKER } from '../exit-marker';
import { HOST_WORKTREE_FILES } from './host-files';
import { isolationEnvironmentNote, networkOffShellPrefix } from './isolation';
import type {
  InteractiveSpawnRequest, InteractiveSpawnResult, Workspace, WorkspaceCapabilities, WorkspaceDescription,
  WorkspaceExecOptions, WorkspaceExecResult, WorkspaceSpec,
} from './types';

const execFileAsync = promisify(execFile);

/** In-process bash (secret-scrubbed env, cwd-locked) — moved verbatim from agent.ts execInProcess. */
export async function execOnHost(command: string, cwd: string, timeoutMs: number, extraEnv?: Record<string, string>, wrap?: string[]): Promise<{ stdout: string; stderr: string }> {
  const [file, args] = wrap && wrap.length ? [wrap[0], [...wrap.slice(1), 'bash', '-lc', command]] : ['bash', ['-lc', command]];
  return execFileAsync(file, args as string[], {
    cwd,
    // Base scrubbed env (NO Digby provider/infra secrets) + the user's own
    // connected-integration credentials (extraEnv) so the shell has chat-parity access.
    env: { PATH: process.env.PATH, HOME: cwd, LANG: 'C.UTF-8', CI: '1', GIT_TERMINAL_PROMPT: '0', NODE_ENV: 'development', ...(extraEnv || {}) },
    timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
  }).then(r => ({ stdout: r.stdout.toString(), stderr: r.stderr.toString() }))
    // A timeout kill is stamped 124 (exit-marker.ts), never a non-numeric placeholder.
    .catch((e: any) => ({ stdout: e.stdout?.toString() || '', stderr: (e.stderr?.toString() || '') + `\n${execErrorExitMarker(e)}` }));
}

/** The streamed twin of execOnHost (same env); used only when a caller asks for streamed output. */
export function execOnHostStreamed(command: string, cwd: string, timeoutMs: number, extraEnv: Record<string, string> | undefined, wrap: string[] | undefined, opts: WorkspaceExecOptions): Promise<WorkspaceExecResult> {
  return new Promise((resolve) => {
    const [file, args] = wrap && wrap.length ? [wrap[0], [...wrap.slice(1), 'bash', '-lc', command]] : ['bash', ['-lc', command]];
    const child = spawn(file, args as string[], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: cwd, LANG: 'C.UTF-8', CI: '1', GIT_TERMINAL_PROMPT: '0', NODE_ENV: 'development', ...(extraEnv || {}) },
    });
    let stdout = ''; let stderr = ''; let killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGTERM'); }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => { const t = b.toString(); stdout += t; opts.onStdout?.(t); });
    child.stderr.on('data', (b: Buffer) => { const t = b.toString(); stderr += t; opts.onStderr?.(t); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ stdout, stderr: `${stderr}\n[exit: error — ${err.message}]` }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      // Killed at the timeout ⇒ 124 (exit-marker.ts); a signal death we did
      // not cause leaves no code and stays the non-numeric "error" (FAILED).
      resolve(code === 0 && !killed ? { stdout, stderr } : { stdout, stderr: `${stderr}\n${killed ? TIMED_OUT_EXIT_MARKER : `[exit: ${code ?? 'error'}]`}` });
    });
  });
}

// ── Unprivileged network namespace probe (SEC-9 on the host) ─────────────────
export const UNSHARE_NET_ARGV: readonly string[] = ['unshare', '--net', '--map-root-user', '--'];
let unshareProbe: Promise<boolean> | null = null;
/** Can this host cut a command's network with an unprivileged network namespace? Probed once per process. */
export function hostCanUnshareNet(): Promise<boolean> {
  if (!unshareProbe) {
    unshareProbe = execFileAsync(UNSHARE_NET_ARGV[0], [...UNSHARE_NET_ARGV.slice(1), 'true'], { timeout: 5_000 })
      .then(() => true).catch(() => false);
  }
  return unshareProbe;
}
/** Test seam. */
export function __setHostUnshareProbeForTest(v: boolean | null): void { unshareProbe = v === null ? null : Promise.resolve(v); }

/** Host exec under a session's isolation policy: network-off → a network namespace (or a refusal); a runtime → a refusal. */
export async function hostExecUnderPolicy(
  spec: Pick<WorkspaceSpec, 'network' | 'runtime'> | null | undefined,
  command: string, cwd: string, timeoutMs: number, env: Record<string, string> | undefined, opts: WorkspaceExecOptions,
): Promise<WorkspaceExecResult> {
  if (spec?.runtime) {
    return { stdout: '', stderr: `[workspace: this session is configured for the sandbox runtime "${spec.runtime}", which needs a container — refusing to run the command on the Digby host. Ask an admin to enable container mode, or change the runtime.]\n[exit: 126]` };
  }
  let wrap: string[] | undefined;
  if (spec?.network === 'off') {
    if (!(await hostCanUnshareNet())) {
      return { stdout: '', stderr: '[workspace: network access is OFF for this session, and this host cannot cut a command\'s network (no unprivileged network namespaces) — refusing to run the command with the network on. Ask an admin to enable container mode, or turn network on for this session.]\n[exit: 126]' };
    }
    wrap = [...UNSHARE_NET_ARGV];
  }
  if (opts.onStdout || opts.onStderr) return execOnHostStreamed(command, cwd, timeoutMs, env, wrap, opts);
  return execOnHost(command, cwd, timeoutMs, env, wrap);
}

export interface LocalWorkspaceOptions {
  sessionId: string;
  worktree: string;
  spec?: WorkspaceSpec | null;
  /** CODING_CONTAINER_MODE (injected: this module stays off container.service's import graph). */
  containerMode: () => boolean;
}

export class LocalWorkspace implements Workspace {
  readonly kind = 'local' as const;
  readonly files = HOST_WORKTREE_FILES;
  readonly sessionId: string;
  readonly worktree: string;
  private netEnforced = false;
  constructor(private readonly o: LocalWorkspaceOptions) {
    this.sessionId = o.sessionId;
    this.worktree = o.worktree;
  }
  get failClosed(): boolean { return this.o.containerMode(); }
  private get network() { return this.o.spec?.network ?? 'on'; }
  capabilities(): WorkspaceCapabilities {
    return { networkOff: this.netEnforced ? 'enforced' : 'unsupported', network: this.network, runtime: null, persistentDisk: true, interactive: true, pathParity: true, synced: false };
  }
  describe(): WorkspaceDescription {
    const name = this.o.spec?.targetName ?? 'Local';
    return {
      kind: 'local', targetId: this.o.spec?.targetId ?? null, name, location: 'the Digby host, in the worktree',
      network: this.network, networkEnforced: this.network === 'on' || this.netEnforced, runtime: null,
      summary: `${name} — commands run on the Digby host${this.network === 'off' ? ' · network off' : ''}`,
    };
  }
  async ensure(): Promise<boolean> {
    if (this.network === 'off') this.netEnforced = await hostCanUnshareNet();
    return false; // never an isolated target: commands run on the host (refused in container mode via failClosed)
  }
  async recover(): Promise<boolean> { return false; }
  ready(): boolean { return false; }
  async release(): Promise<void> { /* nothing to tear down */ }
  async exec(command: string, opts: WorkspaceExecOptions = {}): Promise<WorkspaceExecResult> {
    if (this.o.containerMode()) return { stdout: '', stderr: `[workspace: ${this.unavailableReason()}]\n[exit: 126]` };
    return hostExecUnderPolicy(this.o.spec, command, opts.cwd || this.worktree, opts.timeoutMs ?? 300_000, opts.env, opts);
  }
  async spawnInteractive(req: InteractiveSpawnRequest): Promise<InteractiveSpawnResult> {
    if (this.network === 'off') return { ok: false, reason: 'language servers do not run on the host for a network-off session' };
    return spawnLspScript({ useContainer: () => false, containerMode: this.o.containerMode, interactiveExecArgv: () => [] }, this.sessionId, req.cwd, req.script);
  }
  unavailableReason(): string | null {
    return this.o.containerMode()
      ? 'the "local" workspace target runs commands on the Digby host, which is disabled while container isolation is on (CODING_CONTAINER_MODE=1)'
      : null;
  }
  shellPrefix(): string { return this.network === 'off' ? networkOffShellPrefix() : ''; }
  environmentNote(): string {
    return isolationEnvironmentNote({
      kind: 'local', targetName: this.o.spec?.targetName ?? null, location: 'the Digby host', network: this.network,
      networkSource: this.o.spec?.networkSource, runtime: null, synced: false, pathParity: true, interactive: true,
    });
  }
  exposure() { return null; }
  async reapOrphans(): Promise<number> { return 0; }
}

export { lspHostEnv };
