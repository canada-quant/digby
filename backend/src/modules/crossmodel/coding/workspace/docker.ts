/**
 * ENG-11 — the `docker` workspace target: today's container mode, the default.
 *
 * BYTE-COMPATIBLE BY CONSTRUCTION. Every method is a direct call into
 * container.service with the arguments agent.ts passed before the Workspace
 * interface existed:
 *   ensure      → ensureSessionContainer(sessionId)
 *   recover     → recoverSessionShellContainer(sessionId)
 *   exec        → execInContainer(sessionId, command, cwd, timeoutMs, env)   (container bound)
 *                 execOnHost(command, cwd, timeoutMs, env)                    (container mode off — today's fallback)
 *   reapOrphans → reapOrphanedBuildProcesses(sessionId)
 *   exposure    → workspaceExecExposure(sessionId)
 * so an existing deployment's docker calls are identical (workspace-docker-parity.eng11.test.ts
 * snapshots them). SEC-9's network-off / sandbox runtime live INSIDE
 * ensureSessionContainer (the create args); this class only reads back the
 * policy the container was ensured with, for the agent note and the
 * network-off shell prefix. Optional container.service exports added by
 * SEC-9 are called defensively (suites that mock the module with three
 * functions keep working).
 */

import * as containers from '../container.service';
import { spawnLspScript } from '../lsp/transport';
import { HOST_WORKTREE_FILES } from './host-files';
import { hostExecUnderPolicy, execOnHost } from './local';
import { DEFAULT_ISOLATION, isolationEnvironmentNote, networkOffShellPrefix, type IsolationPolicy } from './isolation';
import type {
  InteractiveSpawnRequest, InteractiveSpawnResult, Workspace, WorkspaceCapabilities, WorkspaceDescription,
  WorkspaceExecOptions, WorkspaceExecResult, WorkspaceExposure, WorkspaceSpec,
} from './types';

export interface DockerWorkspaceOptions {
  sessionId: string;
  worktree: string;
  /** The run's resolved spec (run-executor); null = the built-in default (no spec carried). */
  spec?: WorkspaceSpec | null;
}

export class DockerWorkspace implements Workspace {
  readonly kind = 'docker' as const;
  readonly files = HOST_WORKTREE_FILES;
  readonly sessionId: string;
  readonly worktree: string;
  private bound = false;
  constructor(private readonly o: DockerWorkspaceOptions) {
    this.sessionId = o.sessionId;
    this.worktree = o.worktree;
  }

  get failClosed(): boolean { return containers.isContainerMode(); }

  /** The policy the container was ensured with (container.service), else the run's spec, else the default. */
  private policy(): Pick<IsolationPolicy, 'network' | 'runtime' | 'networkSource'> {
    const fn = (containers as any).sessionIsolationPolicy as ((sid: string) => IsolationPolicy) | undefined;
    if (this.bound && typeof fn === 'function') {
      const p = fn(this.sessionId);
      if (p) return p;
    }
    const s = this.o.spec;
    if (s) return { network: s.network, runtime: s.runtime, networkSource: (s.networkSource as IsolationPolicy['networkSource']) ?? 'default' };
    return DEFAULT_ISOLATION;
  }

  capabilities(): WorkspaceCapabilities {
    const p = this.policy();
    return { networkOff: 'enforced', network: p.network, runtime: p.runtime, persistentDisk: true, interactive: true, pathParity: true, synced: false };
  }

  describe(): WorkspaceDescription {
    const p = this.policy();
    const name = this.o.spec?.targetName ?? 'Docker (default)';
    const flags = [p.network === 'off' ? 'network off' : '', p.runtime ? `runtime ${p.runtime}` : ''].filter(Boolean).join(' · ');
    return {
      kind: 'docker', targetId: this.o.spec?.targetId ?? null, name,
      location: 'a per-session container on the Digby host',
      network: p.network, networkEnforced: true, runtime: p.runtime,
      summary: `${name} — per-session container${flags ? ` · ${flags}` : ''}`,
    };
  }

  async ensure(): Promise<boolean> {
    this.bound = await containers.ensureSessionContainer(this.sessionId);
    return this.bound;
  }

  async recover(): Promise<boolean> {
    const ok = await containers.recoverSessionShellContainer(this.sessionId);
    if (ok) this.bound = true;
    return ok;
  }

  ready(): boolean { return this.bound; }

  async release(reason?: string): Promise<void> {
    this.bound = false;
    try { await containers.stopSessionContainer(this.sessionId); } catch { /* best-effort */ void reason; }
  }

  async exec(command: string, opts: WorkspaceExecOptions = {}): Promise<WorkspaceExecResult> {
    const cwd = opts.cwd || this.worktree;
    const timeoutMs = opts.timeoutMs ?? 300_000;
    let r: WorkspaceExecResult;
    if (!this.bound && containers.isContainerMode()) {
      // Fail closed (agent.ts refuses before it ever gets here; this guards any other caller).
      const why = this.unavailableReason();
      return { stdout: '', stderr: `Isolated execution is unavailable${why ? `: ${why}` : ' (the session container is not running)'} — the command was not run.\n[exit: 126]` };
    }
    if (this.bound) {
      r = await containers.execInContainer(this.sessionId, command, cwd, timeoutMs, opts.env);
    } else if (this.o.spec && (this.o.spec.network === 'off' || this.o.spec.runtime)) {
      // Container mode off (dev / self-host without containers) + an isolated
      // session: never the plain host shell (local.ts hostExecUnderPolicy).
      return hostExecUnderPolicy(this.o.spec, command, cwd, timeoutMs, opts.env, opts);
    } else {
      r = await execOnHost(command, cwd, timeoutMs, opts.env);
    }
    // Docker exec is buffered (execInContainer's recovery ladder needs the whole
    // result); a streaming caller gets the output when the command ends.
    if (r.stdout) opts.onStdout?.(r.stdout);
    if (r.stderr) opts.onStderr?.(r.stderr);
    return r;
  }

  async spawnInteractive(req: InteractiveSpawnRequest): Promise<InteractiveSpawnResult> {
    return spawnLspScript({
      useContainer: () => this.bound,
      containerMode: () => containers.isContainerMode(),
      interactiveExecArgv: async (sid, cwd, argv) => containers.interactiveExecArgv(sid, cwd, argv),
    }, this.sessionId, req.cwd, req.script);
  }

  unavailableReason(): string | null {
    const fn = (containers as any).isolationRefusalReason as ((sid: string) => string | null) | undefined;
    return typeof fn === 'function' ? fn(this.sessionId) : null;
  }

  shellPrefix(): string { return this.policy().network === 'off' ? networkOffShellPrefix() : ''; }

  environmentNote(): string {
    const p = this.policy();
    return isolationEnvironmentNote({
      kind: 'docker', targetName: this.o.spec?.targetName ?? null, location: 'a per-session container on the Digby host',
      network: p.network, networkSource: p.networkSource, runtime: p.runtime, synced: false, pathParity: true, interactive: true,
    });
  }

  exposure(): WorkspaceExposure | null {
    return this.bound ? containers.workspaceExecExposure(this.sessionId) : null;
  }

  async reapOrphans(): Promise<number> {
    return this.bound ? containers.reapOrphanedBuildProcesses(this.sessionId) : 0;
  }
}
