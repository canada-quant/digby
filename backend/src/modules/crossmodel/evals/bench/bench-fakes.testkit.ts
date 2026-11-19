/**
 * ENG-5 — offline fakes for the bench tests (JEST ONLY): a Sandbox that
 * records every call and plays a task container in memory, and an injectable
 * agent runner. No Docker, no network, no model.
 */

import type { CommandResult, ContainerSpec, ExecOptions, MountSpec, Sandbox } from './sandbox';
import type { AgentOutcome, AgentRunRequest, AgentRunner } from './types';

export interface SandboxCall { op: string; args: unknown[] }

export class FakeSandbox implements Sandbox {
  readonly calls: SandboxCall[] = [];
  readonly present = new Set<string>();
  readonly imageWorkdirs = new Map<string, string>();
  /** container → path → content (what readFile sees). */
  readonly files = new Map<string, Map<string, string>>();
  readonly started: ContainerSpec[] = [];
  readonly removed: string[] = [];
  readonly removedWorktrees: string[] = [];
  workspaceRoot = '/srv/coding-workspaces';
  /** What `bash /tests/test.sh` writes, per container (null = writes nothing). */
  verifierWrites: (container: string) => { file: string; content: string } | null = () => ({ file: '/logs/verifier/reward.txt', content: '1\n' });
  /** `git rev-parse HEAD` answer, per container. */
  headFor: (container: string) => string = () => '';
  /** `git diff <base>` answer, per container. */
  diffFor: (container: string) => string = () => '';
  /** Override any exec (return undefined to fall through to the defaults). */
  execHook: (container: string, command: string, opts: ExecOptions) => CommandResult | undefined = () => undefined;
  failStart = false;

  private note(op: string, ...args: unknown[]): void { this.calls.push({ op, args }); }
  ops(): string[] { return this.calls.map((c) => c.op); }
  execs(): Array<{ container: string; command: string; opts: ExecOptions }> {
    return this.calls.filter((c) => c.op === 'exec').map((c) => ({ container: c.args[0] as string, command: c.args[1] as string, opts: (c.args[2] ?? {}) as ExecOptions }));
  }

  async imagePresent(image: string): Promise<boolean> { this.note('imagePresent', image); return this.present.has(image); }
  async pullImage(image: string, timeoutMs: number): Promise<void> { this.note('pullImage', image, timeoutMs); this.present.add(image); }
  async buildImage(tag: string, contextDir: string, timeoutMs: number): Promise<void> { this.note('buildImage', tag, contextDir, timeoutMs); this.present.add(tag); }
  async imageWorkdir(image: string): Promise<string | null> { this.note('imageWorkdir', image); return this.imageWorkdirs.get(image) ?? null; }
  async createWorktree(sessionId: string): Promise<{ worktree: string; mount: MountSpec }> {
    this.note('createWorktree', sessionId);
    return { worktree: `${this.workspaceRoot}/worktrees/${sessionId}`, mount: { kind: 'volume', volume: 'fixture_volume', subpath: `worktrees/${sessionId}` } };
  }
  containerNameFor(sessionId: string): string { return `digby-code-${sessionId.slice(0, 12)}`; }
  async startContainer(spec: ContainerSpec): Promise<void> {
    this.note('startContainer', spec);
    if (this.failStart) throw new Error('docker run failed (fixture)');
    this.started.push(spec);
    this.files.set(spec.name, new Map());
  }
  async exec(container: string, command: string, opts: ExecOptions = {}): Promise<CommandResult> {
    this.note('exec', container, command, opts);
    const hooked = this.execHook(container, command, opts);
    if (hooked) return hooked;
    if (command.includes('rm -f /logs/verifier/reward.txt /logs/verifier/reward.json')) {
      this.files.get(container)?.delete('/logs/verifier/reward.txt');
      this.files.get(container)?.delete('/logs/verifier/reward.json');
    }
    if (command.includes('DIGBY_BENCH_MODE')) {
      return { code: 0, stdout: `DIGBY_BENCH_MODE=${command.includes('ln -s') ? 'link' : 'shell'}\n`, stderr: '' };
    }
    if (command === 'bash /tests/test.sh') {
      const w = this.verifierWrites(container);
      if (w) this.files.get(container)?.set(w.file, w.content);
      return { code: 0, stdout: 'fixture tests ran', stderr: '' };
    }
    if (command.includes('rev-parse HEAD')) return { code: 0, stdout: `${this.headFor(container)}\n`, stderr: '' };
    if (command.includes(' diff --binary')) return { code: 0, stdout: this.diffFor(container), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  }
  async copyIn(container: string, hostPath: string, containerPath: string): Promise<void> { this.note('copyIn', container, hostPath, containerPath); }
  async readFile(container: string, file: string): Promise<string | null> { this.note('readFile', container, file); return this.files.get(container)?.get(file) ?? null; }
  async removeContainer(container: string): Promise<void> { this.note('removeContainer', container); this.removed.push(container); }
  async removeWorktree(worktree: string): Promise<void> { this.note('removeWorktree', worktree); this.removedWorktrees.push(worktree); }
  hostOwner(): string { return '1001:1001'; }
}

/** Session ids whose first 12 chars differ (container names stay unique). */
export function sequentialSessionIds(): () => string {
  let n = 0;
  return () => { n += 1; return `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`; };
}

export function outcome(o: Partial<AgentOutcome> = {}): AgentOutcome {
  return {
    finalText: 'done',
    claimedSuccess: true,
    claimSource: 'finish_run',
    finishStatus: 'done',
    steps: 7,
    inTokens: 1000,
    outTokens: 200,
    costUsd: 0.05,
    modelsUsed: ['glm-5.3'],
    timedOut: false,
    modelErrored: false,
    ...o,
  };
}

/** An agent runner whose behaviour is a function of the request; tracks concurrency. */
export class FakeAgent implements AgentRunner {
  readonly requests: AgentRunRequest[] = [];
  active = 0;
  maxActive = 0;
  constructor(private readonly behave: (req: AgentRunRequest) => Promise<AgentOutcome> | AgentOutcome = () => outcome(), private readonly delayMs = 0) {}
  async run(req: AgentRunRequest): Promise<AgentOutcome> {
    this.requests.push(req);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      return await this.behave(req);
    } finally {
      this.active -= 1;
    }
  }
}
