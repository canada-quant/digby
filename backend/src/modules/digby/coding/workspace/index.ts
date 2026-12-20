/**
 * ENG-11 — the Workspace factory: what agent.ts calls.
 *
 *   createDefaultWorkspace(...)  synchronous; the built-in docker target (no spec
 *                                carried = today's behaviour, byte-for-byte)
 *   openRunWorkspace(...)        a run's resolved spec (run-executor): docker /
 *                                local in-process; ssh / kubernetes / remote load
 *                                their target row (decrypted secrets) and are
 *                                imported lazily, so the default path never loads
 *                                the ws / remote machinery
 *
 * Any failure to build a remote workspace yields a RefusedWorkspace: fail
 * closed, with the reason — a session configured for a remote target never
 * silently runs somewhere else.
 */

import * as containers from '../container.service';
import { DockerWorkspace } from './docker';
import { LocalWorkspace } from './local';
import { HOST_WORKTREE_FILES } from './host-files';
import type {
  InteractiveSpawnResult, Workspace, WorkspaceCapabilities, WorkspaceDescription, WorkspaceExecResult, WorkspaceKind, WorkspaceSpec,
} from './types';

export type { Workspace, WorkspaceSpec } from './types';

export interface OpenWorkspaceInput {
  sessionId: string;
  worktree: string;
  spec?: WorkspaceSpec | null;
}

/** The built-in default (docker; in-process when container mode is off). Synchronous — no extra await on the default path. */
export function createDefaultWorkspace(input: OpenWorkspaceInput): Workspace {
  return new DockerWorkspace({ sessionId: input.sessionId, worktree: input.worktree, spec: input.spec ?? null });
}

/** A workspace that refuses every command with a reason (misconfigured / unreachable target). */
export class RefusedWorkspace implements Workspace {
  readonly files = HOST_WORKTREE_FILES;
  readonly failClosed = true;
  constructor(readonly kind: WorkspaceKind, readonly sessionId: string, readonly worktree: string, private readonly reason: string, private readonly spec?: WorkspaceSpec | null) {}
  capabilities(): WorkspaceCapabilities {
    return { networkOff: 'unsupported', network: this.spec?.network ?? 'on', runtime: this.spec?.runtime ?? null, persistentDisk: false, interactive: false, pathParity: false, synced: false };
  }
  describe(): WorkspaceDescription {
    const name = this.spec?.targetName ?? this.kind;
    return { kind: this.kind, targetId: this.spec?.targetId ?? null, name, location: 'unavailable', network: this.spec?.network ?? 'on', networkEnforced: false, runtime: this.spec?.runtime ?? null, summary: `${name} — unavailable: ${this.reason}` };
  }
  async ensure() { return false; }
  async recover() { return false; }
  ready() { return false; }
  async release() { /* nothing */ }
  async exec(): Promise<WorkspaceExecResult> { return { stdout: '', stderr: `Isolated execution is unavailable: ${this.reason} — the command was not run.\n[exit: 126]` }; }
  async spawnInteractive(): Promise<InteractiveSpawnResult> { return { ok: false, reason: this.reason }; }
  unavailableReason() { return this.reason; }
  shellPrefix() { return ''; }
  environmentNote() { return ''; }
  exposure() { return null; }
  async reapOrphans() { return 0; }
}

/** Build the workspace for a run. Never throws. */
export async function openRunWorkspace(input: OpenWorkspaceInput): Promise<Workspace> {
  const spec = input.spec ?? null;
  if (!spec || spec.kind === 'docker') {
    if (spec?.targetProblem) return new RefusedWorkspace('docker', input.sessionId, input.worktree, spec.targetProblem, spec);
    return createDefaultWorkspace(input);
  }
  if (spec.targetProblem) return new RefusedWorkspace(spec.kind, input.sessionId, input.worktree, spec.targetProblem, spec);
  if (spec.kind === 'local') {
    return new LocalWorkspace({ sessionId: input.sessionId, worktree: input.worktree, spec, containerMode: () => containers.isContainerMode() });
  }
  try {
    if (!spec.targetId) throw new Error('no workspace target id');
    const { loadTargetForRun } = await import('./targets.service');
    const t = await loadTargetForRun(spec.targetId);
    if (!t) throw new Error('the workspace target no longer exists');
    if (!t.enabled) throw new Error(`the workspace target "${t.name}" is disabled`);
    if (t.type !== spec.kind) throw new Error(`the workspace target "${t.name}" changed type`);
    const base = { sessionId: input.sessionId, worktree: input.worktree, spec: { ...spec, targetName: t.name }, targetId: t.id };
    if (t.type === 'ssh') {
      const { SshWorkspace } = await import('./ssh');
      return new SshWorkspace({ ...base, config: t.config as any, secrets: { privateKey: t.secrets.privateKey }, knownHosts: t.knownHosts });
    }
    if (t.type === 'kubernetes') {
      const { KubernetesWorkspace } = await import('./kubernetes');
      return new KubernetesWorkspace({ ...base, config: t.config as any, secrets: t.secrets });
    }
    if (t.type === 'remote') {
      const { RemoteRunnerWorkspace } = await import('./remote-runner');
      return new RemoteRunnerWorkspace({ ...base, config: t.config as any, secrets: { token: t.secrets.token } });
    }
    throw new Error(`unsupported workspace target type ${t.type}`);
  } catch (err: any) {
    return new RefusedWorkspace(spec.kind, input.sessionId, input.worktree, String(err?.message ?? err).slice(0, 300), spec);
  }
}

export interface TargetTestResult { ok: boolean; message: string; details?: Record<string, unknown> }

/**
 * Admin "Test connection": reach the target and check what a session would
 * need, WITHOUT creating a session checkout. Never throws; never returns a
 * credential.
 */
export async function testTargetConnection(targetId: string): Promise<TargetTestResult> {
  const { loadTargetForRun } = await import('./targets.service');
  const t = await loadTargetForRun(targetId);
  if (!t) return { ok: false, message: 'the workspace target no longer exists' };
  try {
    if (t.type === 'docker') {
      if (!containers.isContainerMode()) return { ok: false, message: 'container mode is off on this server (CODING_CONTAINER_MODE≠1): docker targets run commands on the host instead' };
      if (!(await containers.isDockerAvailable())) return { ok: false, message: 'the Docker daemon is not reachable from this process' };
      const rts = await containers.dockerRuntimes({ fresh: true });
      if (t.sandboxRuntime && !(rts ?? []).includes(t.sandboxRuntime)) return { ok: false, message: `the runtime "${t.sandboxRuntime}" is not installed (available: ${(rts ?? []).join(', ') || 'none reported'})`, details: { runtimes: rts } };
      return { ok: true, message: `Docker reachable · runtimes: ${(rts ?? []).join(', ') || 'unknown'}`, details: { runtimes: rts } };
    }
    if (t.type === 'local') {
      if (containers.isContainerMode()) return { ok: false, message: 'local targets are disabled while container isolation is on (CODING_CONTAINER_MODE=1)' };
      const { hostCanUnshareNet } = await import('./local');
      const net = await hostCanUnshareNet();
      return { ok: true, message: `host execution available · network-off ${net ? 'enforced (network namespace)' : 'NOT enforceable on this host'}`, details: { networkOff: net } };
    }
    if (t.type === 'ssh') {
      const { SshWorkspace } = await import('./ssh');
      const ws = new SshWorkspace({
        sessionId: 'digby-connection-test', worktree: '/nonexistent', targetId: t.id,
        spec: { kind: 'ssh', targetId: t.id, targetName: t.name, network: 'on', runtime: t.sandboxRuntime },
        config: { ...(t.config as any), useDocker: false }, secrets: { privateKey: t.secrets.privateKey }, knownHosts: t.knownHosts,
      });
      const why = await (ws as any).connect();
      if (why) return { ok: false, message: why };
      return { ok: true, message: `ssh ${t.config.user}@${t.config.host} reachable · host key pinned · GNU tar/find present${t.config.useDocker ? ' · docker requested (checked at session start)' : ''}` };
    }
    if (t.type === 'kubernetes') {
      const { resolveK8sConnection } = await import('./kubernetes');
      const { k8sRequester, k8sErrorText } = await import('./k8s-client');
      const conn = await resolveK8sConnection(t.config as any, t.secrets);
      const req = k8sRequester(conn);
      const ns = await req('GET', `/api/v1/namespaces/${encodeURIComponent(String(t.config.namespace))}/pods?limit=1`);
      if (ns.status >= 300) return { ok: false, message: `the API server refused listing pods in ${t.config.namespace} (${k8sErrorText(ns)})` };
      if (t.sandboxRuntime) {
        const rc = await req('GET', `/apis/node.k8s.io/v1/runtimeclasses/${encodeURIComponent(t.sandboxRuntime)}`);
        if (rc.status >= 300) return { ok: false, message: `the RuntimeClass "${t.sandboxRuntime}" is not available (${k8sErrorText(rc)})` };
      }
      return { ok: true, message: `API reachable · namespace ${t.config.namespace}${t.sandboxRuntime ? ` · RuntimeClass ${t.sandboxRuntime} present` : ''} · network-off ${t.config.networkPolicyEnforced === false ? 'NOT enforced (CNI does not enforce NetworkPolicy)' : 'via NetworkPolicy'}` };
    }
    if (t.type === 'remote') {
      const { runnerInfo } = await import('./remote-runner');
      const info = await runnerInfo(t.config as any, t.secrets.token ?? '');
      const rtOk = !t.sandboxRuntime || info.capabilities.runtimes.includes(t.sandboxRuntime);
      return {
        ok: rtOk,
        message: `runner ${info.name ?? ''} ${info.version ?? ''} (${info.protocol}) · network-off ${info.capabilities.networkOff ? 'enforced by the runner' : 'NOT enforceable by this runner'} · runtimes: ${info.capabilities.runtimes.join(', ') || 'none'}${rtOk ? '' : ` · the configured runtime "${t.sandboxRuntime}" is missing`}`.replace(/\s+/g, ' ').trim(),
        details: { networkOff: info.capabilities.networkOff, runtimes: info.capabilities.runtimes },
      };
    }
    return { ok: false, message: `unsupported type ${t.type}` };
  } catch (err: any) {
    return { ok: false, message: String(err?.message ?? err).slice(0, 300) };
  }
}
