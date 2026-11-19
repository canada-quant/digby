/**
 * ENG-5 benchmark harness — the shared types.
 *
 * A SUITE ADAPTER turns a locally downloaded benchmark into tasks and knows how
 * to give each task a sandboxed workspace, what to tell the agent, and how to
 * run the benchmark's OWN verifier afterwards. The RUNNER (runner.ts) drives
 * any adapter with any AGENT RUNNER (digby-agent.ts in production, a fake in
 * tests) and writes one TaskResult per (task, model) to results.jsonl.
 *
 * Pure types: no imports with side effects, so tests and the CLI share them.
 */

export type SuiteId = 'terminal-bench' | 'swe-bench-verified';
export const SUITE_IDS: readonly SuiteId[] = ['terminal-bench', 'swe-bench-verified'];

export interface BenchTask {
  /** Stable id (Terminal-Bench: the task's directory / `[task].name`; SWE-bench: instance_id). */
  id: string;
  suite: SuiteId;
  /** Agent wall-clock bound for this task (from the task's own config), if it names one. */
  agentTimeoutMs?: number;
}

/** What a prepared task workspace looks like to the agent and the verifier. */
export interface PreparedWorkspace {
  /** The coding-session id the agent runs under (its container is the session container). */
  sessionId: string;
  /** The agent's worktree — the same absolute path on the backend and inside the container. */
  worktree: string;
  /** The task container the agent's shell runs in. */
  container: string;
  /** The image the container was started from. */
  image: string;
  /** The task's own working directory inside the container (e.g. /app, /testbed). */
  taskWorkdir: string;
  /**
   * 'link' — the task's working directory IS the worktree (file tools and the
   * shell see the same files). 'shell' — the task's working directory is not
   * reachable by the file tools; the agent works on it through run_command.
   */
  workdirMode: 'link' | 'shell';
  /** Extra facts for the prompt / the record (never secrets). */
  notes: string[];
}

export type VerifierKind =
  | 'harbor-tests'                 // Terminal-Bench 2.x: tests/test.sh in the task container → /logs/verifier/reward.*
  | 'swebench-harness'             // the official SWE-bench harness (docker images) — canonical
  | 'swebench-predictions'         // predictions written; verdict comes later via `bench ingest` (canonical harness)
  | 'swebench-local-noncanonical'; // FAIL_TO_PASS / PASS_TO_PASS run in the agent's container — NOT canonical

export interface VerifyOutcome {
  kind: VerifierKind;
  /** passed / failed = a verdict; error = the verifier could not produce one; pending = verdict comes later. */
  status: 'passed' | 'failed' | 'error' | 'pending';
  /** True only for the benchmark's official verifier. */
  canonical: boolean;
  reward?: number | null;
  detail?: string;
  ms?: number;
}

/** What one agent run reports back to the runner. */
export interface AgentOutcome {
  finalText: string;
  /**
   * Did the agent REPORT the task as done? true / false, or null when the run
   * produced no readable report at all (it errored before answering).
   */
  claimedSuccess: boolean | null;
  /** Where claimedSuccess came from: the typed finish_run status, the final prose (fallback), or nothing. */
  claimSource: 'finish_run' | 'prose' | 'none';
  /** finish_run status when the agent filed one ('done' | 'partial' | 'blocked' | 'no_op'). */
  finishStatus?: string | null;
  /** finish_run claims the harness could NOT back with receipts (unbacked-claim telemetry). */
  finishUnverifiedClaims?: number;
  steps: number | null;
  inTokens: number | null;
  outTokens: number | null;
  costUsd: number | null;
  /** Models the run actually used (lead + workers), from the usage meter. */
  modelsUsed: string[];
  timedOut: boolean;
  /** The provider gave up (AgentRunResult.modelErrored). */
  modelErrored: boolean;
  /** An exception escaped the agent loop. */
  error?: string;
}

export interface AgentRunRequest {
  task: BenchTask;
  workspace: PreparedWorkspace;
  prompt: string;
  /** The model spec exactly as the agent loop takes it (built-in id or `<label>:<model>`). */
  model: string;
  timeoutMs: number;
  /** Polled by the agent loop; true once the run-wide stop (cost cap / SIGINT) fires. */
  stopRequested?: () => boolean;
}

export interface AgentRunner {
  run(req: AgentRunRequest): Promise<AgentOutcome>;
}

/** Per-task context the runner hands an adapter (logging + the output dir for artefacts). */
export interface TaskContext {
  model: string;
  /** A filesystem-safe label of the model (for artefact names). */
  modelSlug: string;
  runId: string;
  outDir: string;
  log: (line: string) => void;
}

export interface LoadedTasks<T extends BenchTask = BenchTask> {
  tasks: T[];
  skipped: Array<{ id: string; reason: string }>;
}

export interface SuiteAdapter<T extends BenchTask = BenchTask> {
  readonly suite: SuiteId;
  /**
   * Load + validate every task under `source` (a directory or a file). Throws
   * BenchLoadError on malformed input; tasks this runner cannot run (a
   * multi-container or multi-step task …) come back in `skipped` with a reason.
   */
  loadTasks(source: string): Promise<LoadedTasks<T>>;
  /** Create the sandboxed workspace (container + worktree) for one task. */
  prepare(task: T, ctx: TaskContext): Promise<PreparedWorkspace>;
  /** The prompt the agent receives (never contains tests, solutions or gold patches). */
  buildPrompt(task: T, ws: PreparedWorkspace): string;
  /** Collect what the agent produced (e.g. the SWE-bench diff) BEFORE the verifier touches the workspace. */
  collect?(task: T, ws: PreparedWorkspace, ctx: TaskContext): Promise<Record<string, unknown>>;
  /** Run the benchmark's own verifier. */
  verify(task: T, ws: PreparedWorkspace, ctx: TaskContext, collected: Record<string, unknown>): Promise<VerifyOutcome>;
  /** Tear the workspace down (container + worktree). Never throws. */
  cleanup(task: T, ws: PreparedWorkspace, ctx: TaskContext): Promise<void>;
  /** Run-level facts for run.json / the report (verifier kind, env mode …). */
  describe(): Record<string, unknown>;
}

/** One line of results.jsonl. */
export interface TaskResult {
  schema: 1;
  suite: SuiteId;
  taskId: string;
  /** The model label as requested on the command line (e.g. `glm-5.3`, `seat:coding_default`, `gw:kimi-k3`). */
  model: string;
  /** The spec the agent loop actually ran (a seat resolved to its model). */
  modelSpec: string;
  modelsUsed: string[];
  /** The verifier's verdict: true / false, null = no verdict (error before / in verification, or pending). */
  passed: boolean | null;
  reward: number | null;
  verifier: VerifyOutcome | null;
  agentClaimedSuccess: boolean | null;
  claimSource: AgentOutcome['claimSource'];
  finishStatus: string | null;
  finishUnverifiedClaims: number | null;
  steps: number | null;
  inTokens: number | null;
  outTokens: number | null;
  costUsd: number | null;
  wallMs: number;
  agentMs: number | null;
  verifyMs: number | null;
  timedOut: boolean;
  workdirMode: PreparedWorkspace['workdirMode'] | null;
  /** A harness / infra error (with the stage it happened in). A model that simply fails the task is NOT an error. */
  error: string | null;
  errorStage: 'prepare' | 'agent' | 'collect' | 'verify' | null;
  startedAt: string;
  finishedAt: string;
  /** Short artefact facts (SWE-bench: patch bytes / patch file). */
  artifacts?: Record<string, unknown>;
  /** Set when a later `bench ingest` filled the verdict in. */
  ingestedAt?: string;
}

export class BenchLoadError extends Error {
  constructor(message: string, readonly problems: string[] = []) {
    super(problems.length ? `${message}:\n  - ${problems.join('\n  - ')}` : message);
    this.name = 'BenchLoadError';
  }
}

/** The artefact-name form of a model label (`gw:kimi-k3` → `gw_kimi-k3`). */
export function modelSlugOf(label: string): string {
  return slugify(String(label).replace(/[:/]+/g, '_'));
}

/** A filesystem- and docker-tag-safe slug. */
export function slugify(s: string, max = 60): string {
  const out = String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max);
  return out || 'x';
}
