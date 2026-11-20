/**
 * SEC-9 — network-off and sandbox-runtime policy, the PURE half (no prisma, no
 * docker): precedence, the container-label signature, the agent's environment
 * note and the package-manager fail-fast prefix. policy.ts reads the inputs
 * from the database; container.service and the targets apply the result.
 *
 * NETWORK PRECEDENCE (first match wins):
 *   1. the target says 'off'               → off, LOCKED (an admin floor no session can lift)
 *   2. the session says 'on' / 'off'
 *   3. the folder (project) says 'on' / 'off'
 *   4. the target says 'on'
 *   5. the project is an IMPORTED repo and the admin turned on
 *      "network off for imported repositories"   → off
 *   6. on (today's behaviour)
 *
 * RUNTIME: the target's sandboxRuntime, else (docker targets only) the admin's
 * docker runtime, else none (runc). A configured runtime that is not installed
 * REFUSES the run — never a silent fallback to runc.
 */

import type { NetworkMode, WorkspaceKind } from './types';

export interface WorkspaceAdminSettings {
  /** The target a session without its own (or its folder's) runs on; null = the built-in docker target. */
  defaultTargetId: string | null;
  /** Network off by default for sessions in IMPORTED repositories (GitHub / git URL), unless the folder or session says otherwise. */
  untrustedNetworkOff: boolean;
  /** The docker OCI runtime for docker targets without their own (runsc = gVisor, kata-runtime = Kata). null = runc. */
  dockerRuntime: string | null;
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceAdminSettings = Object.freeze({
  defaultTargetId: null,
  untrustedNetworkOff: false,
  dockerRuntime: null,
}) as WorkspaceAdminSettings;

export interface IsolationTargetRow {
  id: string;
  type: string;
  name?: string;
  networkMode?: string | null;
  sandboxRuntime?: string | null;
  enabled?: boolean;
}

export interface IsolationInputs {
  session: { networkMode?: string | null } | null;
  project: { networkMode?: string | null; repoUrl?: string | null; repoProvider?: string | null } | null;
  /** The resolved target row; null = the built-in docker target. */
  target: IsolationTargetRow | null;
  admin: WorkspaceAdminSettings;
}

export type NetworkSource = 'target' | 'session' | 'project' | 'admin_untrusted' | 'default';

export interface IsolationPolicy {
  network: NetworkMode;
  networkSource: NetworkSource;
  /** The target's 'off' floor applies: a session or folder cannot turn the network back on. */
  networkLocked: boolean;
  runtime: string | null;
  runtimeSource: 'target' | 'admin' | null;
  targetId: string | null;
  targetKind: WorkspaceKind;
  targetName: string | null;
}

/** The built-in default: network on, no sandbox runtime, the docker target — today's behaviour. */
export const DEFAULT_ISOLATION: IsolationPolicy = Object.freeze({
  network: 'on', networkSource: 'default', networkLocked: false,
  runtime: null, runtimeSource: null, targetId: null, targetKind: 'docker', targetName: null,
}) as IsolationPolicy;

function mode(v: unknown): NetworkMode | null {
  return v === 'on' || v === 'off' ? v : null;
}

/** An imported repository: cloned from GitHub or a git URL (not a blank / local project created in Digby). */
export function isImportedProject(project: IsolationInputs['project']): boolean {
  if (!project) return false;
  if (project.repoProvider === 'github' || project.repoProvider === 'git') return true;
  return !!(project.repoUrl && String(project.repoUrl).trim());
}

const KINDS = new Set<WorkspaceKind>(['local', 'docker', 'ssh', 'kubernetes', 'remote']);
export function toWorkspaceKind(type: unknown): WorkspaceKind | null {
  return typeof type === 'string' && KINDS.has(type as WorkspaceKind) ? (type as WorkspaceKind) : null;
}

export function computeIsolationPolicy(inputs: IsolationInputs): IsolationPolicy {
  const t = inputs.target && inputs.target.enabled !== false ? inputs.target : null;
  const kind = (t && toWorkspaceKind(t.type)) || 'docker';
  const targetMode = mode(t?.networkMode);
  let network: NetworkMode = 'on';
  let networkSource: NetworkSource = 'default';
  let networkLocked = false;
  if (targetMode === 'off') { network = 'off'; networkSource = 'target'; networkLocked = true; }
  else if (mode(inputs.session?.networkMode)) { network = mode(inputs.session?.networkMode)!; networkSource = 'session'; }
  else if (mode(inputs.project?.networkMode)) { network = mode(inputs.project?.networkMode)!; networkSource = 'project'; }
  else if (targetMode === 'on') { network = 'on'; networkSource = 'target'; }
  else if (inputs.admin.untrustedNetworkOff && isImportedProject(inputs.project)) { network = 'off'; networkSource = 'admin_untrusted'; }

  let runtime: string | null = null;
  let runtimeSource: IsolationPolicy['runtimeSource'] = null;
  const own = typeof t?.sandboxRuntime === 'string' && t.sandboxRuntime.trim() ? t.sandboxRuntime.trim() : null;
  if (own) { runtime = own; runtimeSource = 'target'; }
  else if (kind === 'docker' && inputs.admin.dockerRuntime) { runtime = inputs.admin.dockerRuntime; runtimeSource = 'admin'; }

  return {
    network, networkSource, networkLocked, runtime, runtimeSource,
    targetId: t?.id ?? null, targetKind: kind, targetName: t?.name ?? null,
  };
}

/** True for today's posture (network on, no sandbox runtime) — the byte-identical create path. */
export function isDefaultIsolation(p: Pick<IsolationPolicy, 'network' | 'runtime'> | null | undefined): boolean {
  return !p || (p.network !== 'off' && !p.runtime);
}

/** The container label value a non-default container carries, so an existing container with another posture is recreated. */
export function isolationSignature(p: Pick<IsolationPolicy, 'network' | 'runtime'>): string {
  return `net=${p.network === 'off' ? 'off' : 'on'};rt=${p.runtime ?? ''}`;
}

/** Friendly names for the sandbox runtimes the UI offers. Any other valid name is allowed (detected from `docker info`). */
export const SANDBOX_RUNTIME_LABELS: Readonly<Record<string, string>> = Object.freeze({
  runsc: 'gVisor (runsc)',
  'runsc-kvm': 'gVisor (runsc, KVM platform)',
  'kata-runtime': 'Kata Containers',
  kata: 'Kata Containers',
  'kata-qemu': 'Kata Containers (QEMU)',
  'kata-fc': 'Kata Containers (Firecracker)',
  'io.containerd.kata.v2': 'Kata Containers (containerd shim)',
  gvisor: 'gVisor (Kubernetes RuntimeClass)',
});

export function runtimeLabel(rt: string | null | undefined): string {
  if (!rt) return 'default (runc)';
  return SANDBOX_RUNTIME_LABELS[rt] ?? rt;
}

/** The runtimes `docker info --format '{{json .Runtimes}}'` reports (object keys). Tolerates junk → []. */
export function parseDockerRuntimes(json: string): string[] {
  try {
    const v = JSON.parse(String(json || '').trim() || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
    return Object.keys(v).filter((k) => typeof k === 'string' && k.length > 0).sort();
  } catch { return []; }
}

/** The refusal a missing runtime produces (shown to the agent, the UI and the log). */
export function missingRuntimeMessage(runtime: string, available: string[], where = 'this Docker host'): string {
  return `the sandbox runtime "${runtime}" (${runtimeLabel(runtime)}) is not installed on ${where} ` +
    `(available: ${available.length ? available.join(', ') : 'none reported'}) — refusing to start the session's container ` +
    'rather than fall back to the default runtime (runc). Install it, or change the runtime in Admin → Settings → Workspaces.';
}

const NETWORK_SOURCE_TEXT: Record<NetworkSource, string> = {
  target: 'set on this workspace target by an admin',
  session: 'set on this session',
  project: 'set on this folder',
  admin_untrusted: 'the admin default for imported repositories',
  default: 'default',
};
export function networkSourceText(s: string | undefined | null): string {
  return NETWORK_SOURCE_TEXT[(s as NetworkSource)] ?? 'policy';
}

/**
 * The fail-fast package-manager guard for a network-off shell. Offline env for
 * the common managers (they then fail in seconds instead of retrying for
 * minutes) plus thin shell functions that print ONE clear line naming the
 * cause when an install fails; apt/apk/conda installs are refused outright
 * (they only ever hit the network). Functions are defined per command (every
 * command runs in a fresh shell); scripts started by a manager still get the
 * offline env. Pure, constant text.
 */
export function networkOffShellPrefix(): string {
  const env = [
    'DIGBY_NETWORK=off',
    'npm_config_offline=true', 'npm_config_fetch_retries=0', 'npm_config_fetch_timeout=5000', 'npm_config_update_notifier=false',
    'YARN_ENABLE_OFFLINE_MODE=1', 'PNPM_OFFLINE=1',
    'PIP_NO_INDEX=1', 'PIP_RETRIES=0', 'PIP_TIMEOUT=5', 'PIP_DISABLE_PIP_VERSION_CHECK=1',
    'UV_OFFLINE=1', 'POETRY_INSTALLER_MAX_WORKERS=1',
    'CARGO_NET_OFFLINE=true', 'GOPROXY=off',
    'HF_HUB_OFFLINE=1', 'TRANSFORMERS_OFFLINE=1', 'GIT_TERMINAL_PROMPT=0',
  ];
  const msg = '[network-off] \\"$*\\" needs the network, and this session runs with network access OFF (SEC-9). Nothing can be downloaded here: use dependencies already in the worktree or the image, or ask the session owner to turn network on for this session.';
  const lines = [
    `export ${env.join(' ')};`,
    `__digby_netoff(){ printf '%s\\n' "${msg}" >&2; return 75; };`,
    '__digby_netoff_pm(){ local __n="$1"; shift; "$@"; local __rc=$?; [ $__rc -eq 0 ] || __digby_netoff "$__n"; return $__rc; };',
    'npm(){ case "${1:-}" in install|i|ci|add|update|up|upgrade|exec|x|create|init) __digby_netoff_pm "npm $1" command npm "$@";; *) command npm "$@";; esac; };',
    'npx(){ __digby_netoff_pm "npx ${1:-}" command npx "$@"; };',
    'pnpm(){ case "${1:-}" in install|i|add|update|up|dlx|create) __digby_netoff_pm "pnpm $1" command pnpm "$@";; *) command pnpm "$@";; esac; };',
    'yarn(){ case "${1:-}" in ""|install|add|up|upgrade|dlx|create) __digby_netoff_pm "yarn ${1:-install}" command yarn "$@";; *) command yarn "$@";; esac; };',
    'pip(){ case "${1:-}" in install|download|wheel) __digby_netoff_pm "pip $1" command pip "$@";; *) command pip "$@";; esac; };',
    'pip3(){ case "${1:-}" in install|download|wheel) __digby_netoff_pm "pip3 $1" command pip3 "$@";; *) command pip3 "$@";; esac; };',
    'uv(){ case "${1:-}" in add|sync|lock|pip|tool|run) __digby_netoff_pm "uv $1" command uv "$@";; *) command uv "$@";; esac; };',
    'poetry(){ case "${1:-}" in install|add|update|lock) __digby_netoff_pm "poetry $1" command poetry "$@";; *) command poetry "$@";; esac; };',
    'cargo(){ case "${1:-}" in install|fetch|update|add) __digby_netoff_pm "cargo $1" command cargo "$@";; *) command cargo "$@";; esac; };',
    'gem(){ case "${1:-}" in install|update) __digby_netoff_pm "gem $1" command gem "$@";; *) command gem "$@";; esac; };',
    'apt-get(){ case "${1:-}" in install|update|upgrade|dist-upgrade|source|download) __digby_netoff "apt-get $1";; *) command apt-get "$@";; esac; };',
    'apt(){ case "${1:-}" in install|update|upgrade|full-upgrade|download) __digby_netoff "apt $1";; *) command apt "$@";; esac; };',
    'apk(){ case "${1:-}" in add|update|upgrade|fetch) __digby_netoff "apk $1";; *) command apk "$@";; esac; };',
    'conda(){ case "${1:-}" in install|create|update|upgrade) __digby_netoff "conda $1";; *) command conda "$@";; esac; };',
    'git(){ case "${1:-}" in clone|fetch|pull|push|ls-remote|submodule) __digby_netoff_pm "git $1" command git "$@";; *) command git "$@";; esac; };',
  ];
  return lines.join(' ') + ' ';
}

export interface EnvironmentNoteInput {
  kind: WorkspaceKind;
  targetName: string | null;
  location: string;
  network: NetworkMode;
  networkSource?: string | null;
  runtime: string | null;
  synced: boolean;
  syncMaxFileMb?: number;
  pathParity: boolean;
  remoteDir?: string | null;
  interactive: boolean;
}

/**
 * The agent's environment note. '' for the default docker target with network
 * on and no runtime (the system prompt stays byte-identical there).
 */
export function isolationEnvironmentNote(n: EnvironmentNoteInput): string {
  const parts: string[] = [];
  const remote = n.kind === 'ssh' || n.kind === 'kubernetes' || n.kind === 'remote';
  if (remote) {
    parts.push(
      `Your commands (run_command, glob, grep, verify, background processes${n.interactive ? ', language servers' : ''}) run on the workspace target ` +
      `"${n.targetName ?? n.kind}" (${n.kind}: ${n.location}), NOT on the Digby host.`,
      'The file tools (read_file / write_file / edit_file / apply_patch) and the git tools (git_status / git_commit / git_push …) act on the Digby host copy of the worktree. ' +
      'That copy is synced to the target before each command and the files a command changes come back after it — ' +
      `except reinstallable directories (node_modules, .venv, __pycache__, .next, …) and files over ${n.syncMaxFileMb ?? 50} MB, which stay on the target (the command result lists any it left behind).`,
      'Commit with git_commit, not `git commit` in a command: a commit made on the target is folded back into uncommitted changes on the next sync.',
    );
    if (!n.pathParity && n.remoteDir) {
      parts.push(`On the target the worktree lives at ${n.remoteDir}; paths are translated both ways, so keep using the worktree paths you see.`);
    }
    if (!n.interactive) parts.push('Language-server tools (lsp_*) are not available on this target.');
  } else if (n.kind === 'local') {
    parts.push('Your commands run directly on the Digby host in the worktree (local workspace target) — there is no container.');
  }
  if (n.network === 'off') {
    parts.push(
      `NETWORK ACCESS IS OFF for this session (${networkSourceText(n.networkSource)}). Commands cannot reach the internet or any other host — ` +
      'DNS fails and connections are refused; only loopback (localhost) works. Package installs (npm, pip, cargo, go, apt …) fail fast: ' +
      'use the dependencies already in the worktree or the image. Do not try to get around it (proxies, other hosts, copied credentials). ' +
      'If the task truly needs the network, say so in your final answer and ask the session owner to turn network on for this session.',
    );
  }
  if (n.runtime) {
    parts.push(
      `Commands run under the ${runtimeLabel(n.runtime)} sandbox runtime: some system calls, /proc and /sys details differ from a normal Linux kernel. ` +
      'If a tool fails with an unsupported-syscall or permission error that looks like the sandbox, report it rather than retrying in a loop.',
    );
  }
  if (!parts.length) return '';
  return `\n\n[WORKSPACE TARGET]\n- ${parts.join('\n- ')}`;
}
