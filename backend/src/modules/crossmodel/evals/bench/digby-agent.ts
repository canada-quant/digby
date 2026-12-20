/**
 * ENG-5 — the production AgentRunner: Digby's REAL coding agent, headless.
 *
 * Same entry point the trajectory harness drives (evals/trajectory/
 * harness.testkit.ts runTrial → coding/agent.ts runCodingAgent with an
 * AgentRunInput, a UsageAccumulator and a cooperative isCancelled timer), but
 * with NOTHING mocked: real seats, real tools, and the shell bound to the task
 * container the adapter started under this session's container name
 * (sandbox.ts). Differences from a product coding run, all deliberate:
 *
 *  - machineTriggered: true — nobody is watching, as in a schedule firing: the
 *    zero-tool pre-final gate applies and the typed finish_run is offered
 *    (and nudged once), which is where the agent's own "done" claim comes from
 *    (claim.ts).
 *  - a throwaway project id per task + projectMemoryIsolated — no memory from
 *    earlier tasks leaks into a task (each task starts clean).
 *  - a synthetic user id by default — the owner's connected-integration tokens
 *    are not injected into a benchmark container (--user-id opts in, e.g. to
 *    resolve a user-scoped endpoint).
 *  - provider 'blank', no repo URL — nothing to push to.
 *
 * Before the loop starts, the session container binding is CHECKED
 * (ensureSessionContainer must find the task container): if it does not bind,
 * the task fails instead of the shell silently falling back anywhere.
 */

import * as crypto from 'crypto';
import { classifyClaim } from './claim';
import type { AgentOutcome, AgentRunRequest, AgentRunner } from './types';

/** A low-entropy placeholder user id: matches no real user, so no stored credentials are gathered. */
export const BENCH_SYNTHETIC_USER_ID = '00000000-0000-4000-8000-000000000000';

export interface DigbyAgentDeps {
  runCodingAgent: (input: any) => Promise<any>;
  createUsage: () => { snapshot(): any };
  codingProfile: any;
  /** Must return true when the session's shell is bound to the task container. */
  bindSessionContainer: (sessionId: string) => Promise<boolean>;
}

export interface DigbyAgentRunnerOptions {
  userId?: string;
  /** Lower the lead seat's reasoning effort to this level (coding/effort-cap.ts); omitted = the product's own effort. */
  effortCap?: 'low' | 'medium' | 'high';
  noWebTools?: boolean;
  maxSteps?: number;
  /** Test seam; production loads the real modules lazily. */
  deps?: DigbyAgentDeps;
}

async function loadDeps(): Promise<DigbyAgentDeps> {
  const agent = await import('../../../digby/coding/agent');
  const cost = await import('../../../digby/coding/cost');
  const profiles = await import('../../../digby/coding/agent-profiles');
  const containers = await import('../../../digby/coding/container.service');
  return {
    runCodingAgent: (input) => agent.runCodingAgent(input),
    createUsage: () => new cost.UsageAccumulator(),
    codingProfile: profiles.CODING_PROFILE,
    bindSessionContainer: (sid) => containers.ensureSessionContainer(sid),
  };
}

/** Pure: an agent-loop result + usage snapshot → the outcome the runner records. */
export function outcomeFromResult(result: any, usage: any, o: { timedOut: boolean; error?: string }): AgentOutcome {
  const claim = classifyClaim(result ?? null, { timedOut: o.timedOut, errored: !!o.error });
  const agents: any[] = Array.isArray(usage?.agents) ? usage.agents : [];
  const modelsUsed = [...new Set(agents.map((a) => String(a?.spec || a?.model || '')).filter(Boolean))];
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    finalText: String(result?.finalText ?? ''),
    claimedSuccess: claim.claimedSuccess,
    claimSource: claim.claimSource,
    finishStatus: claim.finishStatus,
    ...(claim.finishUnverifiedClaims != null ? { finishUnverifiedClaims: claim.finishUnverifiedClaims } : {}),
    steps: n(result?.stepsUsed),
    inTokens: n(usage?.totalInTokens),
    outTokens: n(usage?.totalOutTokens),
    costUsd: n(usage?.totalCostUsd),
    modelsUsed,
    timedOut: o.timedOut,
    modelErrored: result?.modelErrored === true,
    ...(o.error ? { error: o.error } : {}),
  };
}

export function createDigbyAgentRunner(opts: DigbyAgentRunnerOptions = {}): AgentRunner {
  let depsPromise: Promise<DigbyAgentDeps> | null = opts.deps ? Promise.resolve(opts.deps) : null;
  return {
    async run(req: AgentRunRequest): Promise<AgentOutcome> {
      depsPromise ??= loadDeps();
      const deps = await depsPromise;
      const bound = await deps.bindSessionContainer(req.workspace.sessionId).catch(() => false);
      if (!bound) throw new Error(`the session shell did not bind to task container ${req.workspace.container} — refusing to run the agent (no host fallback)`);
      const usage = deps.createUsage();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; }, Math.max(1_000, req.timeoutMs));
      timer.unref?.();
      const profile = opts.maxSteps ? { ...deps.codingProfile, maxSteps: opts.maxSteps } : deps.codingProfile;
      const input: Record<string, unknown> = {
        worktree: req.workspace.worktree,
        sessionId: req.workspace.sessionId,
        projectId: crypto.randomUUID(),
        projectMemoryIsolated: true,
        userId: opts.userId || BENCH_SYNTHETIC_USER_ID,
        permissionMode: 'auto',
        model: req.model,
        projectName: `bench-${req.task.suite}`,
        branch: 'bench',
        provider: 'blank',
        seatRole: 'coding_default',
        profile,
        history: [],
        userMessage: req.prompt,
        machineTriggered: true,
        usage,
        receipts: [],
        emit: () => {},
        isCancelled: () => timedOut || (req.stopRequested?.() ?? false),
        ...(opts.effortCap ? { effortCap: opts.effortCap } : {}),
        ...(opts.noWebTools ? { noWebTools: true } : {}),
      };
      let result: any = null;
      let error: string | undefined;
      try {
        result = await deps.runCodingAgent(input);
      } catch (err: any) {
        error = String(err?.message ?? err).slice(0, 500);
      } finally {
        clearTimeout(timer);
      }
      return outcomeFromResult(result, usage.snapshot(), { timedOut, ...(error ? { error } : {}) });
    },
  };
}
