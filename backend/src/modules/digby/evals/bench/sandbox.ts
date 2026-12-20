/**
 * ENG-5 — the task SANDBOX: one Docker container per (task, model) attempt,
 * driven through the coding plane's own container plumbing.
 *
 * HOW THE AGENT ENDS UP INSIDE THE TASK CONTAINER. A coding session's shell
 * runs in the container named `digby-code-<sessionId[0..12]>`
 * (container.service.ts containerName); ensureSessionContainer() uses a
 * container of that name AS IS when it is already running. So the bench
 * starts the TASK's image under exactly that name — worktree mounted at the
 * same absolute path the backend sees it at (a volume-subpath mount, like the
 * scoped session mount), `--init`, a pid ceiling, no-new-privileges, memory /
 * CPU caps — and then runs the real agent loop with that session id: every
 * run_command goes through execInContainer into the task container, and the
 * fail-closed rules of container mode apply unchanged (no host execution).
 *
 * Deliberately NOT labelled `digby.code.session`: the worker's idle-container
 * reaper removes any such container whose session has no chat row (bench
 * sessions have none). Bench containers carry `digby.bench=1` instead —
 * `docker rm -f $(docker ps -aq --filter label=digby.bench=1)` clears leftovers.
 *
 * Everything that touches Docker or the disk goes through the injected
 * CommandRunner, so tests drive the adapters with a fake sandbox and no daemon.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface CommandResult { code: number; stdout: string; stderr: string; timedOut?: boolean }
export type CommandRunner = (cmd: string, args: string[], opts?: { timeoutMs?: number; cwd?: string }) => Promise<CommandResult>;

/** The production runner: execFile, never throws (a failure is a non-zero code). */
export function execFileRunner(): CommandRunner {
  return (cmd, args, opts = {}) => new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeoutMs ?? 0, cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024 }, (err: any, stdout, stderr) => {
      const out = String(stdout ?? '');
      const errOut = String(stderr ?? '');
      if (!err) return resolve({ code: 0, stdout: out, stderr: errOut });
      const timedOut = err.killed === true || err.signal === 'SIGTERM';
      const code = typeof err.code === 'number' ? err.code : (timedOut ? 124 : 127);
      resolve({ code, stdout: out, stderr: `${errOut}${errOut && !errOut.endsWith('\n') ? '\n' : ''}${timedOut ? '[timed out]' : String(err.message ?? '').slice(0, 300)}`, timedOut });
    });
  });
}

/** How the worktree reaches the container: a subpath of the coding-workspace volume, or a host bind (dev boxes). */
export type MountSpec = { kind: 'volume'; volume: string; subpath: string } | { kind: 'bind' };

export interface ContainerSpec {
  name: string;
  image: string;
  /** Mounted at this same absolute path and used as the container's working directory. */
  worktree: string;
  mount: MountSpec;
  cpus?: number;
  memoryMb?: number;
  network: 'bridge' | 'none';
  /** The user the agent's shell runs as (default: the image's own user, as the benchmark expects). */
  user?: string;
  env?: Record<string, string>;
  labels?: Record<string, string>;
}

export interface ExecOptions { user?: string; cwd?: string; env?: Record<string, string>; timeoutMs?: number }

export interface Sandbox {
  imagePresent(image: string): Promise<boolean>;
  pullImage(image: string, timeoutMs: number): Promise<void>;
  buildImage(tag: string, contextDir: string, timeoutMs: number): Promise<void>;
  imageWorkdir(image: string): Promise<string | null>;
  /** The session's worktree path (created) and how to mount it. */
  createWorktree(sessionId: string): Promise<{ worktree: string; mount: MountSpec }>;
  containerNameFor(sessionId: string): string;
  startContainer(spec: ContainerSpec): Promise<void>;
  exec(container: string, command: string, opts?: ExecOptions): Promise<CommandResult>;
  /** docker cp hostPath container:containerPath */
  copyIn(container: string, hostPath: string, containerPath: string): Promise<void>;
  readFile(container: string, file: string): Promise<string | null>;
  removeContainer(container: string): Promise<void>;
  removeWorktree(worktree: string): Promise<void>;
  /** uid:gid the backend's file tools run as — what a linked worktree is chowned to. */
  hostOwner(): string;
}

/** POSIX single-quote a string for a shell command line. */
export function shq(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Is `dir` the path `p` itself or one of its ancestors? */
export function isSameOrAncestor(dir: string, p: string): boolean {
  const d = path.posix.normalize(dir).replace(/\/+$/, '') || '/';
  const q = path.posix.normalize(p).replace(/\/+$/, '') || '/';
  return d === '/' || q === d || q.startsWith(`${d}/`);
}

export const BENCH_PROFILE_FILE = '/etc/profile.d/zz-digby-bench.sh';

/**
 * The root-run setup script that makes the task's working directory and the
 * agent's worktree the SAME directory ('link' mode): the image's workdir
 * contents are copied into the (mounted) worktree, the workdir is replaced by a
 * symlink to it, and the tree is chowned to the backend's uid so the agent's
 * file tools can edit it. A login-shell `umask 0000` keeps files the agent's
 * (root) shell creates editable by those tools. Falls back to 'shell' mode
 * (workdir untouched) when the workdir is a mount point or already a link, or
 * when `forceShell` is set (the workdir is an ancestor of the worktree path).
 * Prints `DIGBY_BENCH_MODE=link|shell` last.
 */
export function workspaceSetupScript(o: {
  worktree: string;
  workdir: string;
  owner: string;
  /** chmod a+rwX the tree too (a non-root agent user must write the backend-owned files). */
  openPerms?: boolean;
  forceShell?: boolean;
  /** Extra login-shell lines (e.g. activating a conda env). */
  profileLines?: string[];
}): string {
  const lines = [
    'set -u',
    `WT=${shq(o.worktree)}`,
    `SRC=${shq(o.workdir)}`,
    'mkdir -p /logs/agent /logs/verifier',
    'mode=shell',
  ];
  if (!o.forceShell) {
    lines.push(
      'if grep -qs " $SRC " /proc/mounts || [ -L "$SRC" ]; then mode=shell; else',
      '  if [ -d "$SRC" ]; then cp -a "$SRC"/. "$WT"/ || exit 3; rm -rf "$SRC" || exit 3; fi',
      '  mkdir -p "$(dirname "$SRC")" && ln -s "$WT" "$SRC" && mode=link',
      'fi',
    );
  }
  lines.push(`chown -R ${shq(o.owner)} "$WT" 2>/dev/null || true`);
  if (o.openPerms) lines.push('chmod -R a+rwX "$WT" 2>/dev/null || true');
  const profile = [...(o.profileLines ?? [])];
  lines.push(`: > ${BENCH_PROFILE_FILE}`);
  lines.push(`if [ "$mode" = link ]; then echo 'umask 0000' >> ${BENCH_PROFILE_FILE}; fi`);
  for (const l of profile) lines.push(`printf '%s\\n' ${shq(l)} >> ${BENCH_PROFILE_FILE}`);
  lines.push('echo "DIGBY_BENCH_MODE=$mode"');
  return lines.join('\n');
}

/** Read the mode line the setup script printed (null = the script did not finish). */
export function parseSetupMode(stdout: string): 'link' | 'shell' | null {
  const m = /DIGBY_BENCH_MODE=(link|shell)\s*$/.exec(String(stdout ?? '').trim());
  return m ? (m[1] as 'link' | 'shell') : null;
}

/** `docker run` argv for a task container (pure — pinned by tests). */
export function containerRunArgs(spec: ContainerSpec): string[] {
  const args = ['run', '-d', '--name', spec.name, '--init', '--label', 'digby.bench=1'];
  for (const [k, v] of Object.entries(spec.labels ?? {})) args.push('--label', `${k}=${v}`);
  if (spec.memoryMb && spec.memoryMb > 0) args.push('--memory', `${Math.round(spec.memoryMb)}m`);
  if (spec.cpus && spec.cpus > 0) args.push('--cpus', String(spec.cpus));
  args.push('--pids-limit', '4096', '--security-opt', 'no-new-privileges', '--network', spec.network);
  if (spec.user) args.push('--user', spec.user);
  for (const [k, v] of Object.entries(spec.env ?? {})) args.push('-e', `${k}=${v}`);
  if (spec.mount.kind === 'volume') {
    args.push('--mount', `type=volume,source=${spec.mount.volume},target=${spec.worktree},volume-subpath=${spec.mount.subpath}`);
  } else {
    args.push('-v', `${spec.worktree}:${spec.worktree}`);
  }
  args.push('-w', spec.worktree, '--entrypoint', 'sleep', spec.image, 'infinity');
  return args;
}

/** `docker exec` argv (pure). A timeout is enforced INSIDE the container too, so a killed client leaves no runaway. */
export function containerExecArgs(container: string, command: string, opts: ExecOptions = {}): string[] {
  const args = ['exec'];
  if (opts.user) args.push('-u', opts.user);
  if (opts.cwd) args.push('-w', opts.cwd);
  for (const [k, v] of Object.entries(opts.env ?? {})) args.push('-e', `${k}=${v}`);
  args.push(container);
  if (opts.timeoutMs && opts.timeoutMs > 0) args.push('timeout', '-k', '10s', `${Math.max(1, Math.ceil(opts.timeoutMs / 1000))}s`);
  args.push('bash', '-lc', command);
  return args;
}

export interface DockerSandboxOptions {
  run: CommandRunner;
  /** The coding-workspace root the backend sees (CODING_WORKSPACE_ROOT). */
  workspaceRoot: string;
  /** The session's worktree path (workspace.service worktreePath). */
  worktreePathFor: (sessionId: string) => string;
  /** The session's container name (container.service containerName). */
  containerName: (sessionId: string) => string;
  /** 'volume' (default; the selfhost / prod layout) or 'bind' (a dev box whose daemon sees the same paths). */
  mountMode: 'volume' | 'bind';
  /** The coding-workspace volume (CODING_WORKSPACE_VOLUME). */
  volumeName: string;
}

export class DockerSandbox implements Sandbox {
  constructor(private readonly o: DockerSandboxOptions) {}

  private async docker(args: string[], timeoutMs = 120_000): Promise<CommandResult> {
    return this.o.run('docker', args, { timeoutMs });
  }

  private async must(args: string[], what: string, timeoutMs = 120_000): Promise<CommandResult> {
    const r = await this.docker(args, timeoutMs);
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-400)}`);
    return r;
  }

  async imagePresent(image: string): Promise<boolean> {
    return (await this.docker(['image', 'inspect', '--format', '{{.Id}}', image], 30_000)).code === 0;
  }

  async pullImage(image: string, timeoutMs: number): Promise<void> {
    await this.must(['pull', image], `docker pull ${image}`, timeoutMs);
  }

  async buildImage(tag: string, contextDir: string, timeoutMs: number): Promise<void> {
    await this.must(['build', '-t', tag, contextDir], `docker build ${contextDir}`, timeoutMs);
  }

  async imageWorkdir(image: string): Promise<string | null> {
    const r = await this.docker(['image', 'inspect', '--format', '{{.Config.WorkingDir}}', image], 30_000);
    const wd = r.code === 0 ? r.stdout.trim() : '';
    return wd || null;
  }

  async createWorktree(sessionId: string): Promise<{ worktree: string; mount: MountSpec }> {
    const worktree = this.o.worktreePathFor(sessionId);
    await fs.promises.mkdir(worktree, { recursive: true });
    if (this.o.mountMode === 'bind') return { worktree, mount: { kind: 'bind' } };
    const rel = path.relative(this.o.workspaceRoot, worktree);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`worktree ${worktree} is not under the coding-workspace root ${this.o.workspaceRoot} — use --mount-mode bind on a box whose Docker daemon sees the same paths`);
    }
    return { worktree, mount: { kind: 'volume', volume: this.o.volumeName, subpath: rel.split(path.sep).join('/') } };
  }

  containerNameFor(sessionId: string): string { return this.o.containerName(sessionId); }

  async startContainer(spec: ContainerSpec): Promise<void> {
    await this.must(containerRunArgs(spec), `docker run ${spec.image}`, 300_000);
  }

  async exec(container: string, command: string, opts: ExecOptions = {}): Promise<CommandResult> {
    const clientTimeout = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs + 30_000 : 0;
    return this.docker(containerExecArgs(container, command, opts), clientTimeout);
  }

  async copyIn(container: string, hostPath: string, containerPath: string): Promise<void> {
    await this.must(['cp', hostPath, `${container}:${containerPath}`], `docker cp ${path.basename(hostPath)}`, 300_000);
  }

  async readFile(container: string, file: string): Promise<string | null> {
    const r = await this.docker(['exec', '-u', '0', container, 'cat', '--', file], 30_000);
    return r.code === 0 ? r.stdout : null;
  }

  async removeContainer(container: string): Promise<void> {
    await this.docker(['rm', '-f', container], 120_000);
  }

  async removeWorktree(worktree: string): Promise<void> {
    await fs.promises.rm(worktree, { recursive: true, force: true }).catch(() => {});
  }

  hostOwner(): string {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1001;
    const gid = typeof process.getgid === 'function' ? process.getgid() : 1001;
    return `${uid}:${gid}`;
  }
}

/**
 * Pull an image when it is missing (no-op when present). Kept out of the
 * adapters so both suites share one rule: never pull when the image is local.
 */
export async function ensureImage(sb: Sandbox, image: string, timeoutMs: number, log?: (l: string) => void): Promise<void> {
  if (await sb.imagePresent(image)) return;
  log?.(`pulling ${image}`);
  await sb.pullImage(image, timeoutMs);
}

/** Remove the container + worktree; chown the tree back first so a root-written file can be deleted. Never throws. */
export async function teardownWorkspace(sb: Sandbox, container: string, worktree: string, keepWorktree: boolean): Promise<void> {
  try { await sb.exec(container, `chown -R ${shq(sb.hostOwner())} ${shq(worktree)} 2>/dev/null; true`, { user: '0', timeoutMs: 120_000 }); } catch { /* best effort */ }
  try { await sb.removeContainer(container); } catch { /* best effort */ }
  if (!keepWorktree) { try { await sb.removeWorktree(worktree); } catch { /* best effort */ } }
}
