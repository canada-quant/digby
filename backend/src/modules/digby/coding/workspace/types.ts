/**
 * ENG-11 — the Workspace interface: everything the coding agent does to a
 * session's workspace goes through one of these.
 *
 *   exec            run a shell command (buffered; optional streamed callbacks)
 *   spawnInteractive  a long-lived process with stdio attached (language servers)
 *   files           read / write / stat / list on the worktree
 *   ensure/release  bring the exec target up / tear it down
 *   capabilities    network policy, sandbox runtime, persistent disk, …
 *   describe        a stable, secret-free description for the UI and the agent
 *
 * ONE MODEL FOR EVERY TARGET: the Digby host keeps the AUTHORITATIVE copy of the
 * worktree (the coding_workspaces volume — what git, checkpoints, snapshots,
 * diffs and the file tools have always used). Where commands run is the
 * target's business:
 *   local       on the host, in the worktree
 *   docker      in the session's container, which mounts the same volume
 *   ssh         on a remote host, in a checkout synced from the host copy
 *   kubernetes  in a pod whose PVC holds a checkout synced from the host copy
 *   remote      on a Digby runner (HTTP protocol), same sync
 * so `files` is the host copy for every target, and a remote target syncs the
 * tree up before a command and the changes back after it (tree-sync.ts).
 *
 * Kept free of runtime imports: tools.ts and lsp/ import these types only.
 */

/** A workspace target kind. Room for more ("device" — ENG-12's paired-device checkout) without touching callers. */
export type WorkspaceKind = 'local' | 'docker' | 'ssh' | 'kubernetes' | 'remote';
export const WORKSPACE_KINDS: readonly WorkspaceKind[] = ['docker', 'local', 'ssh', 'kubernetes', 'remote'];

/** SEC-9: a session's network posture. */
export type NetworkMode = 'on' | 'off';

export interface WorkspaceCapabilities {
  /** Can this target cut the network for a session itself? 'unsupported' = it cannot, so a network-off session refuses to run there. */
  networkOff: 'enforced' | 'unsupported';
  /** The effective network posture of THIS session on this target. */
  network: NetworkMode;
  /** The sandbox runtime commands run under (docker OCI runtime / Kubernetes runtimeClassName); null = the target's default (runc / the host kernel). */
  runtime: string | null;
  /** The target keeps the worktree across a release / restart of the exec target. */
  persistentDisk: boolean;
  /** Interactive processes (language servers) can be started. */
  interactive: boolean;
  /** Commands see the worktree at the same absolute path the harness uses. */
  pathParity: boolean;
  /** The host copy is synced to the target around each command. */
  synced: boolean;
}

/** A secret-free description of where a session's commands run (UI + agent note). Never contains a credential. */
export interface WorkspaceDescription {
  kind: WorkspaceKind;
  /** The WorkspaceTarget row; null = the built-in docker / local default. */
  targetId: string | null;
  name: string;
  /** Human location: "per-session container on the Digby host", "ssh digby@spark.lan:22 → /srv/digby", … */
  location: string;
  network: NetworkMode;
  /** True when the network posture is enforced by the target (always true for 'on'). */
  networkEnforced: boolean;
  runtime: string | null;
  /** One line for the UI. */
  summary: string;
}

export interface WorkspaceExecOptions {
  /** Host path inside the worktree (default: the worktree). Remote targets translate it. */
  cwd?: string;
  timeoutMs?: number;
  /** Extra environment for this one command (the user's connected-integration credentials). */
  env?: Record<string, string>;
  /** Streamed output. The buffered result is returned as well. */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

/** Contract shared with execInContainer: NEVER throws — an infra failure comes back as `[exit: …]` on stderr. */
export interface WorkspaceExecResult { stdout: string; stderr: string }

/** The process handle a language-server client drives (structurally identical to lsp/client LspProcessLike). */
export interface InteractiveProcess {
  stdin: { write(chunk: Buffer, cb?: (err?: Error | null) => void): boolean; end(): void; on(event: 'error', cb: (err: Error) => void): unknown } | null;
  stdout: { on(event: 'data', cb: (chunk: Buffer) => void): unknown } | null;
  stderr?: { on(event: 'data', cb: (chunk: Buffer) => void): unknown } | null;
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
}

export interface InteractiveSpawnRequest {
  /** Host path inside the worktree. */
  cwd: string;
  /** A bash script (lsp/transport lspStartScript) — the target runs it with `bash -c`. */
  script: string;
}
export type InteractiveSpawnResult = { ok: true; proc: InteractiveProcess } | { ok: false; reason: string };

export interface WorkspaceFileStat { isFile: boolean; isDirectory: boolean; size: number; mtimeMs: number }

/** File I/O on the worktree. For every target this is the host copy (see the header). Paths are absolute host paths
 *  the caller has already confined to the worktree (tools.ts resolveInside / resolveRealInside). */
export interface WorkspaceFiles {
  readText(abs: string): Promise<string>;
  /** Must refuse to follow a symlink at the final path segment (O_NOFOLLOW): the caller checked the path, and a link
   *  planted after that check must not redirect the bytes (host-files.ts NO_FOLLOW_WRITE_FLAG). */
  writeText(abs: string, content: string): Promise<void>;
  mkdirp(abs: string): Promise<void>;
  stat(abs: string): Promise<WorkspaceFileStat>;
  list(abs: string): Promise<Array<{ name: string; isDirectory: boolean }>>;
}

export type WorkspaceExposure = 'dev_container' | 'whole_volume' | 'user_subtree';

export interface Workspace {
  readonly kind: WorkspaceKind;
  readonly sessionId: string;
  /** The host worktree (the authoritative copy). */
  readonly worktree: string;
  readonly files: WorkspaceFiles;
  /**
   * True when a missing exec target must REFUSE commands instead of running
   * them on the Digby host (docker in CODING_CONTAINER_MODE, every remote
   * target). False only where host execution is the design (local; docker with
   * container mode off — today's dev/self-host fallback).
   */
  readonly failClosed: boolean;
  capabilities(): WorkspaceCapabilities;
  describe(): WorkspaceDescription;
  /** Bring the exec target up. true = commands run on the isolated target; false = not available (see failClosed). Never throws. */
  ensure(): Promise<boolean>;
  /** One bounded re-resolve after a miss (ticket 093e9a61). Never throws. */
  recover(): Promise<boolean>;
  /** Is the exec target bound right now (the last ensure/recover answered true)? */
  ready(): boolean;
  /** Tear the exec target down (the worktree on the host is never touched). Never throws. */
  release(reason?: string): Promise<void>;
  exec(command: string, opts?: WorkspaceExecOptions): Promise<WorkspaceExecResult>;
  spawnInteractive(req: InteractiveSpawnRequest): Promise<InteractiveSpawnResult>;
  /** Why the target is unavailable (a missing sandbox runtime, an unconfirmed host key, …) — null when it is fine or unknown. */
  unavailableReason(): string | null;
  /** Prepended to every command (network-off package-manager guard, …); '' for the default docker target. */
  shellPrefix(): string;
  /** The agent's environment note for this target ('' = nothing to say — the default docker target). */
  environmentNote(): string;
  /** audit T7-7: can this shell see other sessions' data? (docker only). */
  exposure(): WorkspaceExposure | null;
  /** Kill orphaned build processes left by earlier runs (docker). Returns the count; never throws. */
  reapOrphans(): Promise<number>;
}

/** What a run asks the factory for (run-executor resolves it; absent = the built-in default). Serializable. */
export interface WorkspaceSpec {
  kind: WorkspaceKind;
  targetId: string | null;
  targetName?: string;
  /** SEC-9 policy resolved for the session (policy.ts computeIsolationPolicy). */
  network: NetworkMode;
  networkSource?: string;
  runtime: string | null;
  /** A configured target that is disabled / unreadable — the run refuses with this reason instead of moving elsewhere. */
  targetProblem?: string;
}
