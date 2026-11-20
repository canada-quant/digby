/**
 * How a language server process is started for a session (ENG-13).
 *
 *   container mode  `docker exec -i -w <worktree> <session exec target> bash -c <script>`
 *                   — the same container (and uid) run_command uses, stdin
 *                   attached; the server's stdio is the docker exec client's.
 *   local mode      `bash -c <script>` on the host, cwd = the worktree, a scrubbed
 *                   env (no provider secrets, no user credentials: a language
 *                   server needs neither), its own process group so a kill takes
 *                   tsserver's children too.
 *   container mode configured but no container: refused — exactly like the
 *   session shell (agent.ts execShell fails closed), a server never runs on the
 *   backend host then.
 *
 * The start script puts the session shell's user-bin dirs on PATH, checks the
 * binary (a missing one exits 127 with a marker, read as "not installed"),
 * prints the server's pid on stderr (the in-sandbox pid, for a container-side
 * kill), then execs the server. The binary is always the sandbox's own — never
 * one from the repository's node_modules/.bin.
 *
 * No container.service import here (that module's prisma import chain must
 * stay off tools.ts' load path): agent.ts injects the docker exec argv builder.
 *
 * ENG-11: agent.ts passes the run's Workspace start (`spawnInteractive`); the
 * docker and local Workspaces call spawnLspScript (the path above), a remote
 * Workspace (ssh, kubernetes) attaches the server's stdio over its transport.
 */

import { spawn as nodeSpawn, type ChildProcess } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import type { LspProcessLike } from './client';
import type { LspSpawner } from './session';

/** Where the digby-coding-runner image installs the bundled TypeScript (docker/images/coding-runner/Dockerfile). */
export const LSP_RUNNER_BUNDLED_TSSERVER = '/opt/digby-lsp/node_modules/typescript/lib/tsserver.js';

const shq = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The start script (pure). */
export function lspStartScript(command: string, args: string[]): string {
  return [
    'export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:$PATH"',
    `command -v ${shq(command)} >/dev/null 2>&1 || { echo __DIGBY_LSP_MISSING__ >&2; exit 127; }`,
    'echo "__DIGBY_LSP_PID__ $$" >&2',
    `exec ${[command, ...args].map(shq).join(' ')}`,
  ].join('; ');
}

/** The host env for a local-mode server: scrubbed, with a private HOME outside the worktree (caches never land in git status). */
export function lspHostEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: path.join(os.tmpdir(), 'digby-lsp-home'),
    LANG: 'C.UTF-8',
    NODE_ENV: 'development',
  };
}

/** A ChildProcess whose kill() signals its whole process group (spawned detached). */
function groupKillable(child: ChildProcess): LspProcessLike {
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    get pid() { return child.pid; },
    kill(signal: NodeJS.Signals | number = 'SIGTERM') {
      if (child.pid) {
        try { process.kill(-child.pid, signal); return true; } catch { /* group gone — fall through */ }
      }
      try { return child.kill(signal); } catch { return false; }
    },
    on(event: any, cb: any) { child.on(event, cb); return this; },
  } as LspProcessLike;
}

export interface LspTransportDeps {
  /** Live: does this run's shell use the session container right now? */
  useContainer: () => boolean;
  /** CODING_CONTAINER_MODE is on (then a missing container refuses instead of running on the host). */
  containerMode: () => boolean;
  /** `docker` argv for an interactive exec in the session's exec target (container.service interactiveExecArgv). */
  interactiveExecArgv: (sessionId: string, cwd: string, argv: string[]) => string[] | Promise<string[]>;
  spawnImpl?: typeof nodeSpawn;
  /**
   * ENG-11: the run's Workspace (coding/workspace) starts the server — the
   * docker / local workspaces run exactly the container / host path below, a
   * remote target (ssh, kubernetes) attaches stdio over its own transport.
   * Absent = the path below, unchanged.
   */
  spawnInteractive?: (req: { cwd: string; script: string }) => Promise<{ ok: true; proc: LspProcessLike } | { ok: false; reason: string }>;
}

/**
 * The container / host start of a language-server script — the pre-ENG-11
 * transport, shared with the docker and local Workspaces (one implementation).
 */
export async function spawnLspScript(
  deps: Pick<LspTransportDeps, 'useContainer' | 'containerMode' | 'interactiveExecArgv' | 'spawnImpl'>,
  sessionId: string, worktree: string, script: string,
): Promise<{ ok: true; proc: LspProcessLike } | { ok: false; reason: string }> {
  const sp = deps.spawnImpl ?? nodeSpawn;
  if (deps.useContainer()) {
    const argv = await deps.interactiveExecArgv(sessionId, worktree, ['bash', '-c', script]);
    const child = sp('docker', argv, { stdio: ['pipe', 'pipe', 'pipe'] });
    return { ok: true, proc: child as unknown as LspProcessLike };
  }
  if (deps.containerMode()) {
    return { ok: false, reason: 'the session container is unavailable, and language servers never run on the backend host in container mode' };
  }
  const child = sp('bash', ['-c', script], { cwd: worktree, env: lspHostEnv(), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  return { ok: true, proc: groupKillable(child) };
}

export function createLspSpawner(deps: LspTransportDeps): LspSpawner {
  return async ({ sessionId, worktree, spec }) => {
    const script = lspStartScript(spec.command, spec.args);
    if (deps.spawnInteractive) return deps.spawnInteractive({ cwd: worktree, script });
    return spawnLspScript(deps, sessionId, worktree, script);
  };
}

/** The script that kills a server's process tree inside the sandbox by its in-sandbox pid (pure). */
export function lspKillInsideScript(pid: number): string {
  const p = Math.floor(Number(pid));
  if (!Number.isFinite(p) || p <= 1) return 'true';
  return `pkill -TERM -P ${p} 2>/dev/null; kill -TERM ${p} 2>/dev/null; sleep 1; pkill -KILL -P ${p} 2>/dev/null; kill -KILL ${p} 2>/dev/null; true`;
}
