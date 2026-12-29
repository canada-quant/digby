/**
 * chat-agent.service × COMPUTE POLICY (branch cp/harness, 2026-09-26 —
 * docs/DEPTH_UX_SOTA_2026-09-26.md §4/§5). The mock preamble is the same as
 * chat-agent.service.test.ts (the import graph of the service is what it is);
 * the suites at the bottom pin:
 *   - answer-first: the injector waits 0 by default, ≤ STAKES_WAIT_MS on the
 *     stakes path, and today's 300 s gate under ANSWER_FIRST_DISABLED=1;
 *   - the checker spawns by PLAN, not by mode==='thinking';
 *   - the late reconcile is armed unconditionally for chatId rows;
 *   - drafts_agree: ACT + agree skips the reconcile ("Checked ✓"), SHADOW runs
 *     it into the row and labels from the revision verdict;
 *   - check_state events + metadata.check / metadata.depth / metadata.ux;
 *   - the Dig-deeper chip (escalate / signin_deeper / none on machine runs);
 *   - an escalation run: no user row, "Deeper findings" row, original stamped,
 *     notify_user on the research rung;
 *   - the compute_policy + ux_ttft telemetry rows.
 *
 * TIMERS (audit tests-gaps-9, 2026-09-26): this suite runs REAL timers (runTurn
 * polls with setTimeout; the service's timers carry .unref(), so fake timers
 * would need advanceTimersByTimeAsync plumbing through every turn). The two
 * production waits the finalize races against are shrunk at the module
 * boundary instead — CROSS_CHECK_LATE_WAIT_MS 10 s → 50 ms (the DEFAULT
 * injector test paid the full 10 s grace on every run: 72% of the suite) and
 * computePolicyTimeoutMs() 1 200 ms → 50 ms (its env override clamps at
 * ≥ 300 ms, so the env route alone cannot get there). Both are read at CALL
 * time by chat-agent.service.ts (the ts-jest CJS transform reads the exported
 * binding on each use), so the partial mocks below take effect; the pin test
 * at the top of the first describe fails loudly if either ever becomes a
 * boot-time copy. "Did it block" is asserted by ORDER (raceInjector / a
 * pending flag), never by elapsed milliseconds — jest.config.js documents the
 * starvation class (a 23 ms test → 14 s on the shared coding box) that a
 * wall-clock assert trips.
 */

// Test-sized timer (see the TIMERS note above). `mock`-prefixed so the hoisted
// jest.mock factories may reference them; the factories run lazily on first
// require, after these are initialised.
const mockCrossCheckLateWaitMs = 50;

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  crossModelMessage: {
    create: jest.fn(async () => ({})),
    // Titling windows (audit p10): humanTurnCount = total − machine-origin rows
    // − the just-persisted current row. The where.OR shape is the machine-origin
    // count; a bare where is the total. Default: 1 prior human message + the
    // current row, nothing machine (parity with the 1-message ctx mocks below).
    count: jest.fn(async ({ where }: any) => (where?.OR ? 0 : 2)),
  },
  crossModelChat: {
    update: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUnique: jest.fn(async () => ({ title: 'A proper existing title' })),
  },
  // Busy-chat queue: the run's finally drains pending_chat_messages — empty here.
  pendingChatMessage: {
    findFirst: jest.fn(async () => null), delete: jest.fn(async () => ({})),
    // shutdown re-queue (2026-09-11) — enqueueChatMessage counts then creates.
    count: jest.fn(async () => 0), create: jest.fn(async (a: any) => ({ id: 'pend-1', ...a.data })),
  },
  // chat-busy's durable layer (worker-tier coding runs) — none in these tests.
  agentRun: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

// message-queue.service's origin stash imports config/redis (whose chain also
// reaches config/env → process.exit at import) — mock the boundary. chat-busy's
// cross-process layer rides the same mock as an in-memory Redis with REAL
// SET NX semantics (startDetachedChatRun's atomic claim runs against it in
// every test here).
const redisStore = new Map<string, string>();
// List store — the cross-instance run-event mirror (run-event-mirror.ts) RPUSHes
// every chat run's events through the live-run tap wired in startDetachedChatRun.
const redisLists = new Map<string, string[]>();
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(async (k: string, v: string, opts?: { NX?: boolean }) => {
      if (opts?.NX && redisStore.has(k)) return null;
      redisStore.set(k, v);
      return 'OK';
    }),
    get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
    del: jest.fn(async (k: string) => {
      const had = redisStore.delete(k) || redisLists.delete(k);
      return had ? 1 : 0;
    }),
    exists: jest.fn(async (k: string) => (redisStore.has(k) ? 1 : 0)),
    mGet: jest.fn(async (keys: string[]) => keys.map((k) => redisStore.get(k) ?? null)),
    rPush: jest.fn(async (k: string, v: string) => {
      const l = redisLists.get(k) ?? [];
      l.push(v);
      redisLists.set(k, l);
      return l.length;
    }),
    lTrim: jest.fn(async (k: string, start: number, stop: number) => {
      const l = redisLists.get(k);
      if (l) redisLists.set(k, l.slice(start < 0 ? Math.max(0, l.length + start) : start, stop < 0 ? l.length + stop + 1 : stop + 1));
      return 'OK';
    }),
    lRange: jest.fn(async (k: string) => redisLists.get(k) ?? []),
    expire: jest.fn(async () => 1),
  },
}));

// chat-agent.service now imports message-queue.service → middleware/error-handler
// → config/env, which calls process.exit(1) without env vars and kills the whole
// jest worker at import time — mock AppError (same shape).
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(
      public statusCode: number,
      public message: string,
      public isOperational = true,
    ) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));

// Seat pre-flight (2026-09-04): the REAL seatUnservableReason reads provider
// env keys, and this jest env is keyless — every run would fail fast with
// SeatUnservableError before reaching the mocked workers. Keep the rest of
// coding-model REAL (resolveRoleModelForRun etc. are exercised).
jest.mock('../coding/coding-model', () => ({
  __esModule: true,
  ...jest.requireActual('../coding/coding-model'),
  seatUnservableReason: jest.fn(async () => null),
}));

jest.mock('../coding/agent', () => ({
  runCodingAgent: jest.fn(async () => ({ finalText: 'A'.repeat(500) })),
  runChatWorker: jest.fn(async () => ({ finalText: '' })),
}));
jest.mock('../mcp-search', () => ({
  searchWithBrightData: jest.fn(async () => ''),
  SEARCH_UNAVAILABLE_NOTE: '[search unavailable]',
}));
jest.mock('../langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('../context.service', () => ({
  __esModule: true,
  default: { saveToSessionHistory: jest.fn(async () => {}) },
}));
jest.mock('../integrations/moonshot.integration', () => ({
  __esModule: true,
  default: { generateTitle: jest.fn(async () => 'A Generated Title') },
}));

// Phantom-claim action verifier (ticket ae085617): finalize fires it via a
// fire-and-forget dynamic import — mocked at the boundary (the real module
// pulls utility-llm → config/env → process.exit at import in a keyless env).
// The PRE-DELIVERY guard (fcc4dbb4) rides the same boundary; its default here
// is a pass-through (struck:false) so pre-existing runs are unaffected.
const mockVerifySupervisorRunAsync = jest.fn();
const mockVerifyRunActionClaimsAsync = jest.fn();
const mockGuardMachineWakeFinalAnswer = jest.fn(async (...a: any[]) => ({ finalText: a[0].finalText, notice: '', struck: false, phantoms: [] as any[] }));
jest.mock('../platform/action-verifier', () => ({
  __esModule: true,
  verifySupervisorRunAsync: (...a: any[]) => mockVerifySupervisorRunAsync(...a),
  verifyRunActionClaimsAsync: (...a: any[]) => mockVerifyRunActionClaimsAsync(...a),
  guardMachineWakeFinalAnswer: (...a: any[]) => mockGuardMachineWakeFinalAnswer(...a),
  // Pure scan (ticket 31738d9a — the L2 checker block builder awaits it via a
  // dynamic import). Without it the block builder REJECTED here, the checker
  // block was always '' and the step-0 reconcile pass never ran in this file
  // (the WI-D ledger suite's "if it ran" hedge). A no-clock stub — the
  // draft-integrity scan is pinned by its own suites.
  findFutureObservedTimestamps: () => [],
  // Pure classification (ticket b216475a — the always-on citation-enforce
  // branch gates on it). Reimplemented inline because this boundary exists to
  // avoid the real module's import chain — keep in sync with
  // action-verifier.ts's isCitationClassClaim / CITATION_CLASS_TAGS.
  isCitationClassClaim: (claim: any) =>
    claim?.fabricatedId === true || ['[evidence citation]', '[owner chat ref]', '[vanished artifact]'].some((tag) => String(claim?.detail ?? '').startsWith(tag)),
  // Pure filter (ticket a688ba29 — the seam feeds its output to the guard's
  // extraEvidenceHaystacks on the reject-back second pass). Reimplemented
  // inline because this boundary exists to avoid the real module's import
  // chain — keep in sync with action-verifier.ts's toolResultTextsFromParts.
  toolResultTextsFromParts: (parts: any[]) =>
    (Array.isArray(parts) ? parts : [])
      .filter((p: any) => p && p.type === 'tool_result' && typeof p.result === 'string' && p.result)
      .map((p: any) => p.result),
}));

// Supervisor claims-with-receipts lane (owner 2026-09-03): the chat finalize
// dynamically imports run-evidence-guard for isSupervisor chats — mocked at
// the boundary (the real module's chain reaches github/token-manager →
// config/env → process.exit at import in a keyless env). Default impl is the
// lane's identity contract (no change).
const mockApplyClaimsBlockLane: jest.Mock = jest.fn((opts: any): any => ({
  finalText: opts.guarded.finalText, notes: opts.guarded.notes, verdict: opts.guarded.verdict,
  lane: { present: false, verified: [], unverified: [], coveredKinds: [] },
}));
jest.mock('../coding/run-evidence-guard', () => ({
  __esModule: true,
  applyClaimsBlockLane: (...a: any[]) => mockApplyClaimsBlockLane(...a),
}));

// Owner briefings (owner 2026-09-04): the supervisor machine-wake finalize
// fire-and-forgets the plain-English briefing generator via a dynamic import —
// mocked at the boundary (the real module pulls prisma/redis/utility-llm; the
// generator's own lock/garbage gates are pinned in its own suite).
const mockGenerateOwnerBriefing = jest.fn(async (..._a: any[]): Promise<boolean> => true);
jest.mock('../fleet/owner-briefing.service', () => ({
  __esModule: true,
  OWNER_BRIEFING_KIND: 'owner_briefing',
  generateOwnerBriefing: (...a: any[]) => mockGenerateOwnerBriefing(...a),
}));

// Shared vision hop (owner 2026-09-03): text-only ensemble peers get ONE
// glm-5.3-flash image description — mocked so no network hop ever fires.
const mockDescribeImage = jest.fn(async (..._a: any[]) => 'a described image');
jest.mock('../image-describe', () => ({
  __esModule: true,
  describeImageWithVision: (...a: any[]) => mockDescribeImage(...a),
  VISION_UTILITY_MODEL: 'glm-5.3-flash',
  resolveVisionDescribeModel: async () => 'glm-5.3-flash',
}));

// Fleet supervisor (slice B): run finalize emits a hook event + clears the
// wake-depth stamp via a fire-and-forget dynamic import — mocked at the module
// boundary (the real module's chain reaches config/env → process.exit at import).
const mockEmitHookEventSafe = jest.fn(async (..._a: any[]) => {});
const mockClearHookDepth = jest.fn(async (..._a: any[]) => {});
const mockStampHookDepth = jest.fn(async (..._a: any[]) => {});
// Run-finalize fairness (owner 2026-09-14): age of the oldest pending hook row
// for the chat (0 = queue-first default) + the hook drain the finalize kicks.
const mockOldestPendingHookAgeMs: jest.Mock = jest.fn(async () => 0);
const mockDrainHookEventsForTarget: jest.Mock = jest.fn();
// Autonomy loop #11: the queue drain's hook-starvation yield + the retiring-colour un-park.
const mockHookBacklogStarving: jest.Mock = jest.fn(async () => false);
// Loop #17: the finalize AWAITS the hooks-first wake; true = a wake was delivered (default).
const mockDrainHookEventsForTargetNow: jest.Mock = jest.fn(async () => true);
// Loop #15 fairness verdict — mirrors the real rule minus deliverability, driven by mockOldestPendingHookAgeMs.
const mockHooksFirstVerdict: jest.Mock = jest.fn(async (chatId: string, head: any) => {
  const age = Number(await mockOldestPendingHookAgeMs(chatId)) || 0;
  const q = Number(head?.ageMs) || 0;
  if (age < 5 * 60 * 1000) return { hooksFirst: false, reason: age ? 'young' : 'no_hooks', hookAgeMs: age, queueHeadAgeMs: q };
  if (head?.source === 'user') return { hooksFirst: false, reason: 'user_waiting', hookAgeMs: age, queueHeadAgeMs: q };
  if (q > age) return { hooksFirst: false, reason: 'queue_older', hookAgeMs: age, queueHeadAgeMs: q };
  return { hooksFirst: true, reason: 'hooks_first', hookAgeMs: age, queueHeadAgeMs: q };
});
const mockUnparkHookEventsForTarget: jest.Mock = jest.fn(async () => 0);
jest.mock('../platform/hooks.service', () => ({
  __esModule: true,
  emitHookEventSafe: (...a: any[]) => mockEmitHookEventSafe(...a),
  clearHookDepth: (...a: any[]) => mockClearHookDepth(...a),
  stampHookDepth: (...a: any[]) => mockStampHookDepth(...a),
  HOOK_STARVATION_MS: 5 * 60 * 1000,
  oldestPendingHookAgeMs: (...a: any[]) => mockOldestPendingHookAgeMs(...a),
  drainHookEventsForTarget: (...a: any[]) => mockDrainHookEventsForTarget(...a),
  hookBacklogStarving: (...a: any[]) => mockHookBacklogStarving(...a),
  hooksFirstVerdict: (...a: any[]) => mockHooksFirstVerdict(...a),
  drainHookEventsForTargetNow: (...a: any[]) => mockDrainHookEventsForTargetNow(...a),
  unparkHookEventsForTarget: (...a: any[]) => mockUnparkHookEventsForTarget(...a),
}));

// Deferred-action receipts (remediation P2 spark G8): the supervisor machine-
// wake finalize dynamically imports coding/schedule.service to auto-arm a
// one-shot follow-up — mocked at the boundary (the real module's dynamic
// autonomy.service chain reaches digby.service, far too heavy here).
const mockCreateSchedule: jest.Mock = jest.fn(async (input: any) => ({
  ok: true,
  schedule: { id: 'sched-deferred-1234', kind: input?.kind, prompt: input?.prompt },
}));
jest.mock('../coding/schedule.service', () => ({
  __esModule: true,
  createSchedule: (...a: any[]) => mockCreateSchedule(...a),
}));

// Loop-metrics telemetry (statically imported by the service): mocked so the
// reject-back outcome record ({citationRetry:'clean'|'still_dirty'} — owner
// 2026-09-04) is assertable, and no buffer/DB path loads. Kinds are inlined
// (the hooks.service.test.ts pattern) — requireActual would drag config/database.
const mockRecordLoopMetric: jest.Mock = jest.fn();
// WI-D: the per-turn spend ledger's single writer (chat-agent/turn-spend.ts).
const mockRecordRunSpend: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  recordLoopMetrics: jest.fn(),
  recordRunSpend: (...a: any[]) => mockRecordRunSpend(...a),
  LOOP_METRIC_KINDS: {
    GUARD_STRIKE: 'guard_strike', GUARD_MISS: 'guard_miss',
    QUEUE_FAIRNESS_PREEMPT: 'queue_fairness_preempt',
    FINALIZE_HOOKS_FIRST: 'finalize_hooks_first',
    CHAT_SEARCH_USAGE: 'chat_search_usage',
    CHAT_PLATFORM_USAGE: 'chat_platform_usage',
    SUPERVISOR_DEFERRAL_UNARMED: 'supervisor_deferral_unarmed',
    DEPLOY_RETIRE_NUDGE: 'deploy_retire_nudge',
    COMPUTE_POLICY: 'compute_policy',
    UX_TTFT: 'ux_ttft',
    UX_BEACON: 'ux_beacon',
  },
}));

// The finalize's late-draft grace (chat-agent.service.ts races the checker
// promise against CROSS_CHECK_LATE_WAIT_MS before shipping the first answer):
// 50 ms here, not the production 10 s. There is no env for it; everything
// else in agent-profiles stays real.
jest.mock('../coding/agent-profiles', () => ({
  __esModule: true,
  ...jest.requireActual('../coding/agent-profiles'),
  CROSS_CHECK_LATE_WAIT_MS: mockCrossCheckLateWaitMs,
}));
// roster 2026-10-06 C-3 / C-4: the role picks + the Quick web budget are controllable at their module boundaries.
// Defaults = OFF (nothing computed, no budget), so every other test in this file runs today's seats.
const mockRolePickDecision: jest.Mock = jest.fn(async () => ({ mode: 'off', acts: false, canary: false }));
const mockQuickWebCapDecision: jest.Mock = jest.fn(async () => ({ mode: 'off', acts: false, canary: false }));
jest.mock('../platform/roster-policy', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/roster-policy'),
  rolePickDecision: (...a: any[]) => mockRolePickDecision(...a),
  quickWebCapDecision: (...a: any[]) => mockQuickWebCapDecision(...a),
}));
const mockResolveRolePicks: jest.Mock = jest.fn(async () => null);
const mockResolveRolePicksBounded: jest.Mock = jest.fn(async () => null);
jest.mock('../platform/role-pick', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/role-pick'),
  resolveRolePicks: (...a: any[]) => mockResolveRolePicks(...a),
  resolveRolePicksBounded: (...a: any[]) => mockResolveRolePicksBounded(...a),
}));
const mockLaneCheckerModel: jest.Mock = jest.fn(async (_lead: string, seat: string) => ({ spec: seat, why: 'the checker pool follows the seat' }));
jest.mock('../platform/lane-depth', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/lane-depth'),
  laneCheckerModelFor: (...a: any[]) => mockLaneCheckerModel(...a),
}));
const mockRunLate: jest.Mock = jest.fn(async () => ({ outcome: 'no_draft' }));
jest.mock('./late-crosscheck', () => ({
  __esModule: true,
  ...jest.requireActual('./late-crosscheck'),
  runLateCrossCheck: (...a: any[]) => mockRunLate(...a),
}));
const mockExecuteAccountTool: jest.Mock = jest.fn(async () => '{"ok":true}');
jest.mock('../platform/account-tools', () => ({
  __esModule: true,
  executeAccountTool: (...a: any[]) => mockExecuteAccountTool(...a),
}));
// Telemetry honesty (audit 2026-09-26 supervisors-auto-4): the machine-row caps
// reader is a fail-open seam over schedule / spend-cap — fixed here so the row
// shape is assertable without those chains.
const mockReadMachineCaps: jest.Mock = jest.fn(async () => ({ dailyFirings: { used: 3, cap: 480 }, spendCapUsdPerDay: null }));
jest.mock('./machine-caps', () => ({
  __esModule: true,
  readMachineCaps: (...a: any[]) => mockReadMachineCaps(...a),
}));

// Non-empty prior history: skips the up-front title block (whose 12s race
// timer would linger) and the M2 repair early-returns on the non-stale title.
jest.mock('./chat-context', () => ({
  buildChatQueryContext: jest.fn(async () => ({
    queryMessage: 'the question',
    systemContext: '',
    conversationHistory: [{ role: 'user', content: 'earlier' }],
    projectId: null,
  })),
  persistAndEmitCanvases: jest.fn(async () => []),
}));

import { startDetachedChatRun, chatAgentRunKey } from './chat-agent.service';
import { runCodingAgent, runChatWorker } from '../coding/agent';
import { isRunActive, subscribeRun, getRunMeta, runLastProgressAt } from '../coding/live-runs';
import { presetPlan, stakesWaitMs } from './depth-wiring';
import { depthBudgetMaxBackgroundMs } from '../platform/depth-budget';
const STAKES_WAIT_MS = stakesWaitMs();
import { CROSS_CHECK_HARD_MS, CROSS_CHECK_SOFT_MS, CROSS_CHECK_LATE_WAIT_MS } from '../coding/agent-profiles';

const BASE = { message: 'the question', mode: 'single_thinking' as const };
const agentMock = runCodingAgent as jest.Mock;
const workerMock = runChatWorker as jest.Mock;

async function waitFor(pred: () => boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise(r => setTimeout(r, 10));
  if (!pred()) throw new Error('timed out waiting for run events');
}
const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
type Ev = { type: string; data: any };
const plan = (over: Partial<ReturnType<typeof presetPlan>> = {}) => ({ ...presetPlan('thinking'), ...over });
/** Run one detached turn; resolve with the run key + the event log once 'complete' or 'error' lands. */
async function runTurn(args: Record<string, any>, waitMs = 4000): Promise<{ key: string; events: Ev[] }> {
  const key = await startDetachedChatRun({ ...BASE, userId: 'u1', sessionId: null, ...args } as any);
  expect(key).toBeTruthy();
  const events: Ev[] = [];
  subscribeRun(key!, e => events.push(e));
  await waitFor(() => events.some(e => e.type === 'complete' || e.type === 'error'), waitMs);
  await waitFor(() => !isRunActive(key!), waitMs);
  return { key: key!, events };
}
const complete = (events: Ev[]) => events.find(e => e.type === 'complete')!.data;
const persistedMeta = () => mockPrisma.crossModelMessage.create.mock.calls.map((c: any) => c[0].data).filter((d: any) => d.role === 'assistant').at(-1)?.metadata;
/** Which settled first: the injector promise or a timer — the ONLY honest way to read "did it block". */
const raceInjector = async (p: Promise<any>, ms: number): Promise<'injector' | 'timer'> =>
  Promise.race([p.then(() => 'injector' as const), new Promise<'timer'>(r => setTimeout(() => r('timer'), ms))]);
/** "The injector did NOT block": a wait-0 injector settles in microtasks, so it beats even a generous timer;
 *  a held injector (the 300 s gate / the 90 s stakes wait) never does. Order, not elapsed ms. */
const NOT_BLOCKED_BOUND_MS = 2_000;
/** The Double Checker worker calls (never the one-shot reconcile pass, whose user message carries the draft). */
const checkerCalls = () => workerMock.mock.calls.filter(([i]: any[]) => !String(i?.userMessage).includes('YOUR DRAFT ANSWER'));

const PROVIDER_ENV_KEYS = ['MOONSHOT_API_KEY', 'ZAI_API_KEY', 'DEEPSEEK_API_KEY', 'DASHSCOPE_API_KEY'] as const;
const savedProviderEnv = Object.fromEntries(PROVIDER_ENV_KEYS.map(k => [k, process.env[k]]));

beforeEach(() => {
  redisStore.clear(); // a leaked liveness key must not fail a later claim
  redisLists.clear();
  jest.clearAllMocks();
  // Provider-aware default hermeticity (review 2026-11-11, PR #16 re-review —
  // same class as chat-agent.service.test.ts): the PR's provider-aware agent
  // default resolves an UNSET chat_orchestrator seat to the first SERVABLE
  // built-in, so on a box with ZAI_API_KEY but no MOONSHOT_API_KEY the lead
  // resolves to glm-5.3 and the 'B-1 ... not glm-5.3' assertion (which mocks a
  // pick spec of 'glm-5.3' to prove the pick did NOT lead) fails by collision.
  // Scrub the four provider keys so the walk falls through to the kimi-k3
  // fallback on any box — keyed or keyless (CI is keyless and never saw this).
  for (const k of PROVIDER_ENV_KEYS) delete process.env[k];
  delete process.env.ANSWER_FIRST_DISABLED;
  delete process.env.DIG_DEEPER_DISABLED;
  delete process.env.DEPTH_BUDGET_DISABLED;
  delete process.env.MACHINE_DEEP_RESEARCH_FLOOR_DISABLED;
  delete process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS;
  delete process.env.COMPUTE_POLICY_DISABLED;
  delete process.env.COMPUTE_POLICY_MACHINE_DISABLED;
  delete process.env.RESEARCH_NO_WALL_CLOCK_DISABLED;
  delete process.env.COUNCIL_STALL_MS;
  mockReadMachineCaps.mockImplementation(async () => ({ dailyFirings: { used: 3, cap: 480 }, spendCapUsdPerDay: null }));
  mockRunLate.mockImplementation(async () => ({ outcome: 'no_draft' }));
  agentMock.mockReset();
  workerMock.mockReset();
  agentMock.mockImplementation(async () => ({ finalText: 'A'.repeat(500), parts: [] }));
  workerMock.mockImplementation(async () => ({ finalText: 'PEER-DRAFT', parts: [] }));
  mockPrisma.crossModelMessage.create.mockImplementation(async (q: any) => ({ id: q?.data?.id ?? 'row-x', createdAt: new Date(), ...q.data }));
  mockPrisma.crossModelMessage.findUnique = jest.fn(async () => null);
  mockPrisma.crossModelMessage.update = jest.fn(async (q: any) => q);
  mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'A proper existing title' }));
});
afterEach(() => {
  for (const k of PROVIDER_ENV_KEYS) {
    if (savedProviderEnv[k] !== undefined) process.env[k] = savedProviderEnv[k]!;
    else delete process.env[k];
  }
});

describe('autonomous checkers — consult_checkers replaces hardcoded automatic Double Checker', () => {
  it('test-sized timer is wired (audit tests-gaps-9): the finalize late-draft grace the service reads is the 50 ms override, not 10 s', () => {
    expect(CROSS_CHECK_LATE_WAIT_MS).toBe(mockCrossCheckLateWaitMs);
    expect(mockCrossCheckLateWaitMs).toBeLessThan(1000);
  });

  it('normal human turn (thinking / single_thinking): never auto-spawns a hardcoded Double Checker, never arms a late reconcile, offers consult_checkers + Checker models roster in doctrine, and emits a 1-step Dig deeper chip (nextRung: research)', async () => {
    let doctrine = '';
    let extraToolNames: string[] = [];
    agentMock.mockImplementation(async (input: any) => {
      doctrine = String(input.doctrineOverride ?? '');
      extraToolNames = (input.extraTools ?? []).map((t: any) => String(t?.schema?.function?.name ?? ''));
      return { finalText: 'A'.repeat(500), parts: [] };
    });
    const { events } = await runTurn({ mode: 'thinking', chatId: 'chat-auto-solo' }, 15_000);
    expect(workerMock).not.toHaveBeenCalled();
    expect(mockRunLate).not.toHaveBeenCalled();
    expect(extraToolNames).toContain('consult_checkers');
    expect(doctrine).toContain('consult_checkers');
    expect(doctrine).not.toContain('[PARALLEL CROSS-CHECK IN PROGRESS]');
    const c = complete(events);
    expect(c.pendingCrossCheck).toBeUndefined();
    expect(events.find(e => e.type === 'check_state')).toBeUndefined();
    expect(persistedMeta()).toMatchObject({ depth: { plan: { preset: 'thinking', spawnChecker: false, checkerWaitMs: 0, source: 'preset' } } });
    // 1-step Dig deeper: goes straight to full multi-model autonomous research
    expect(c.chips).toEqual([expect.objectContaining({ kind: 'escalate', label: 'Dig deeper', nextRung: 'research', escalationOf: c.messageId })]);
    expect(events.find(e => e.type === 'followups')?.data.chips).toEqual(c.chips);
  }, 20_000);

  it('when main Digby autonomously calls consult_checkers: runs chosen checker model(s) in parallel with peerResearch:true, full systemContext, full history, emits dynamic checker_1..N cards with non-vendor labels, and stamps check_state checked', async () => {
    const { buildChatQueryContext } = require('./chat-context');
    (buildChatQueryContext as jest.Mock).mockResolvedValueOnce({
      queryMessage: 'compare two tax treatments',
      systemContext: 'UPLOADED LEDGER: Q4 revenue $4.2M, capex $900k.',
      conversationHistory: [{ role: 'user', content: 'earlier tax context' }],
      untruncatedHistory: [{ role: 'user', content: 'earlier tax context' }, { role: 'assistant', content: 'prior reply' }],
      projectId: null,
    });
    workerMock.mockImplementation(async (input: any) => ({
      finalText: `Independent review from ${input.model}: verified $4.2M revenue and capex treatment.`,
      parts: [{ type: 'tool_call', name: 'run_python', args: { code: 'print(4200000 - 900000)' } }],
    }));
    let consultOut = '';
    agentMock.mockImplementationOnce(async (input: any) => {
      const tool = (input.extraTools ?? []).find((t: any) => t?.schema?.function?.name === 'consult_checkers');
      expect(tool).toBeTruthy();
      consultOut = await tool.execute({
        checks: [
          { model: 'auto', mode: 'independent', brief: 'independently verify the tax treatment' },
          { model: 'auto', mode: 'scoped', brief: 'check edge cases in capex depreciation' },
        ],
      });
      return { finalText: 'Synthesized tax analysis after independent review. ' + 'A'.repeat(400), parts: [] };
    });
    const { events } = await runTurn({ mode: 'thinking', chatId: 'chat-auto-consult' }, 15_000);
    expect(workerMock).toHaveBeenCalledTimes(2);
    for (const [peerInput] of workerMock.mock.calls) {
      expect(peerInput.peerResearch).toBe(true);
      expect(peerInput.effortTier).toBe('interactive');
      expect(peerInput.effortCap).toBeUndefined();
      expect(String(peerInput.doctrineOverride)).toContain('UPLOADED LEDGER: Q4 revenue $4.2M');
      expect(peerInput.history).toEqual([{ role: 'user', content: 'earlier tax context' }, { role: 'assistant', content: 'prior reply' }]);
    }
    expect(consultOut).toContain('Checker 1');
    expect(consultOut).toContain('Researcher 2');
    const c = complete(events);
    expect(events.find(e => e.type === 'check_state')?.data).toEqual({ state: 'checked' });
    expect(persistedMeta().check).toMatchObject({ state: 'checked' });
    expect(c.models).toHaveProperty('checker_1');
    expect(c.models).toHaveProperty('checker_2');
    expect(c.modelLabels).toMatchObject({ checker_1: 'Checker 1', checker_2: 'Researcher 2' });
  }, 20_000);

  it('a scoped-only consult round mints check_state consulted — NEVER checked', async () => {
    const { buildChatQueryContext } = require('./chat-context');
    (buildChatQueryContext as jest.Mock).mockResolvedValueOnce({
      queryMessage: 'compare two tax treatments',
      systemContext: 'UPLOADED LEDGER: Q4 revenue $4.2M, capex $900k.',
      conversationHistory: [{ role: 'user', content: 'earlier tax context' }],
      untruncatedHistory: [{ role: 'user', content: 'earlier tax context' }, { role: 'assistant', content: 'prior reply' }],
      projectId: null,
    });
    workerMock.mockImplementation(async (input: any) => ({
      finalText: `Scoped research from ${input.model}: the depreciation edge cases are X and Y.`,
      parts: [],
    }));
    agentMock.mockImplementationOnce(async (input: any) => {
      const tool = (input.extraTools ?? []).find((t: any) => t?.schema?.function?.name === 'consult_checkers');
      expect(tool).toBeTruthy();
      await tool.execute({
        checks: [
          { model: 'auto', mode: 'scoped', brief: 'check edge cases in capex depreciation' },
          { model: 'auto', mode: 'scoped', brief: 'find the latest CCA rate' },
        ],
      });
      return { finalText: 'Synthesized from my own research plus the scoped legs. ' + 'A'.repeat(400), parts: [] };
    });
    const { events } = await runTurn({ mode: 'thinking', chatId: 'chat-scoped-consult' }, 15_000);
    expect(workerMock).toHaveBeenCalledTimes(2);
    expect(events.find(e => e.type === 'check_state')?.data).toEqual({ state: 'consulted' });
    expect(persistedMeta().check).toMatchObject({ state: 'consulted' });
  }, 20_000);

  it('a guest run (no chatId) gets signin_deeper chip and consult_checkers without automatic parallel Double Checker', async () => {
    let extraToolNames: string[] = [];
    agentMock.mockImplementationOnce(async (input: any) => {
      extraToolNames = (input.extraTools ?? []).map((t: any) => String(t?.schema?.function?.name ?? ''));
      return { finalText: 'A'.repeat(500), parts: [] };
    });
    const { events } = await runTurn({ mode: 'thinking', userId: null, chatId: null, sessionId: 'guest-sess-1' });
    expect(workerMock).not.toHaveBeenCalled();
    expect(extraToolNames).toContain('consult_checkers');
    const c = complete(events);
    expect(c.pendingCrossCheck).toBeUndefined();
    expect(c.chips).toEqual([{ kind: 'signin_deeper', label: 'Sign in for a deeper look' }]);
  });

  it('machine wakes and supervisor chats never receive consult_checkers and never auto-spawn a Double Checker', async () => {
    const captureTools = () => {
      let names: string[] = [];
      agentMock.mockImplementationOnce(async (input: any) => {
        names = (input.extraTools ?? []).map((t: any) => String(t?.schema?.function?.name ?? ''));
        return { finalText: 'A'.repeat(500), parts: [] };
      });
      return () => names;
    };
    const machineTools = captureTools();
    await runTurn({ mode: 'thinking', chatId: 'chat-no-consult-machine', machineWake: true, messageOrigin: 'schedule' });
    expect(machineTools()).not.toContain('consult_checkers');
    expect(workerMock).not.toHaveBeenCalled();

    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true, userId: 'u1' }));
    const supTools = captureTools();
    await runTurn({ mode: 'thinking', chatId: 'chat-no-consult-sup', userTurnAt: new Date() });
    expect(supTools()).not.toContain('consult_checkers');
    expect(workerMock).not.toHaveBeenCalled();
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'A proper existing title' }));
  });
});

describe('1-step Dig deeper — autonomous parallel launch at t=0 + beforeFinalize synthesis gate', () => {
  it('immediately launches ALL configured Checker models in parallel at t=0 with peerResearch:true, full systemContext, full adaptive history, and native vision when supported', async () => {
    const { buildChatQueryContext } = require('./chat-context');
    (buildChatQueryContext as jest.Mock).mockResolvedValueOnce({
      queryMessage: 'deep dive on the uploaded chart and financials',
      systemContext: 'FULL PROJECT BRIEF: Compare FY25 margins against peers.',
      conversationHistory: [{ role: 'user', content: 'short slice' }],
      untruncatedHistory: [{ role: 'user', content: 'turn 1 context' }, { role: 'assistant', content: 'turn 1 answer' }, { role: 'user', content: 'turn 2 context' }],
      projectId: null,
    });
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-deep-1' ? { id: 'orig-deep-1', chatId: 'chat-deep-t0', metadata: { mode: 'thinking' } } : null);
    let peersAlreadyLaunchedBeforeLeadToolCall = false;
    let leadTools: string[] = [];
    workerMock.mockImplementation(async (input: any) => ({
      finalText: `Autonomous report from ${input.model}: verified primary sources and computed margins. ` + 'x'.repeat(200),
      parts: [{ type: 'tool_call', name: 'search_engine', args: { query: 'FY25 margins' } }],
    }));
    agentMock.mockImplementationOnce(async (input: any) => {
      // Peers launched at t=0 BEFORE the lead called any tool!
      await new Promise((r) => setTimeout(r, 20));
      peersAlreadyLaunchedBeforeLeadToolCall = workerMock.mock.calls.length >= 2;
      leadTools = (input.extraTools ?? []).map((t: any) => String(t?.schema?.function?.name ?? ''));
      const collect = (input.extraTools ?? []).find((t: any) => t?.schema?.function?.name === 'collect_research_reports');
      expect(collect).toBeTruthy();
      const reports = await collect.execute({});
      expect(reports).toContain('Researcher 1');
      expect(reports).toContain('Researcher 2');
      return { finalText: 'Comprehensive Deeper findings synthesis. ' + 'D'.repeat(400), parts: [] };
    });
    const img = { mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    const { events } = await runTurn({ mode: 'deep_research', chatId: 'chat-deep-t0', escalation: { ofMessageId: 'orig-deep-1', rung: 'research' }, userImages: [img], userTurnAt: new Date() }, 15_000);
    expect(peersAlreadyLaunchedBeforeLeadToolCall).toBe(true);
    expect(leadTools).toEqual(expect.arrayContaining(['collect_research_reports', 'send_note', 'consult_checkers']));
    expect(workerMock.mock.calls).toHaveLength(2);
    for (const [peerInput] of workerMock.mock.calls) {
      expect(peerInput.peerResearch).toBe(true);
      expect(peerInput.effortTier).toBe('max');
      expect(peerInput.effortCap).toBeUndefined();
      expect(String(peerInput.doctrineOverride)).toContain('FULL PROJECT BRIEF: Compare FY25 margins against peers.');
      expect(peerInput.history).toHaveLength(3);
    }
    const dsCall = workerMock.mock.calls.map(([i]: any[]) => i).find((i: any) => i.model === 'deepseek-flash');
    const glmCall = workerMock.mock.calls.map(([i]: any[]) => i).find((i: any) => i.model === 'glm-5.3');
    expect(dsCall?.userImages).toEqual([img]);
    expect(glmCall?.userImages).toBeUndefined();
    expect(String(glmCall?.doctrineOverride)).toContain('a described image');
    const c = complete(events);
    expect(c.models).toHaveProperty('checker_1');
    expect(c.models).toHaveProperty('checker_2');
    expect(c.modelLabels).toMatchObject({ checker_1: 'Researcher 1', checker_2: 'Researcher 2' });
  }, 20_000);

  it('pre-collection prose suppression + deterministic beforeFinalize synthesis gate: holds premature text off the stream, awaits all parallel peers, injects team reports, and lets final synthesis stream', async () => {
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-deep-2' ? { id: 'orig-deep-2', chatId: 'chat-deep-gate', metadata: { mode: 'thinking' } } : null);
    const peerGate = deferred<{ finalText: string; parts: any[] }>();
    workerMock.mockImplementation(() => peerGate.promise);
    let beforeFinalizeResult: string | null = null;
    agentMock.mockImplementationOnce(async (input: any) => {
      input.emit('text', { delta: 'PREMATURE_UNSYNTHESIZED_DRAFT '.repeat(20) });
      expect(typeof input.beforeFinalize).toBe('function');
      setTimeout(() => peerGate.resolve({ finalText: 'PEER_DISCOVERY_42: verified primary contract clause. ' + 'z'.repeat(200), parts: [] }), 25);
      beforeFinalizeResult = await input.beforeFinalize('PREMATURE_UNSYNTHESIZED_DRAFT');
      input.emit('text', { delta: 'FINAL_SYNTHESIZED_DEEPER_FINDINGS with PEER_DISCOVERY_42. '.repeat(10) });
      return { finalText: 'FINAL_SYNTHESIZED_DEEPER_FINDINGS with PEER_DISCOVERY_42.', parts: [] };
    });
    const { events } = await runTurn({ mode: 'deep_research', chatId: 'chat-deep-gate', escalation: { ofMessageId: 'orig-deep-2', rung: 'research' }, userTurnAt: new Date() }, 15_000);
    expect(String(beforeFinalizeResult)).toContain('[ALL INDEPENDENT RESEARCH TEAM REPORTS HAVE ARRIVED]');
    expect(String(beforeFinalizeResult)).toContain('PEER_DISCOVERY_42');
    const streamed = events.filter((e) => e.type === 'chunk').map((e) => String(e.data?.content ?? '')).join('');
    expect(streamed).not.toContain('PREMATURE_UNSYNTHESIZED_DRAFT');
    expect(streamed).toContain('FINAL_SYNTHESIZED_DEEPER_FINDINGS');
  }, 20_000);
});

describe('machine rails & preset plans', () => {
  it('machine turns run the MACHINE preset (no checker, wait 0, lead max, no council), never spawn a checker, and never get a chip', async () => {
    await runTurn({ mode: 'thinking', chatId: 'chat-spawn-wake', machineWake: true, messageOrigin: 'schedule' });
    expect(workerMock).not.toHaveBeenCalled();
    const meta = persistedMeta();
    expect(meta.chips).toBeUndefined();
    expect(meta.depth.plan).toMatchObject({ preset: 'thinking', spawnChecker: false, checkerWaitMs: 0, council: 'none', source: 'preset' });
    expect(mockRecordLoopMetric.mock.calls.map((c: any) => c[0]).find((m: any) => m.kind === 'compute_policy').meta).toMatchObject({ machine: true, segment: 'machine', leadEffort: 'max', spawnChecker: false, checkerWaitMs: 0, council: 'none' });
    expect(agentMock.mock.calls.at(-1)![0].providerExtra).toBeUndefined();
  });

  it('a SUPERVISOR wake runs with machine:true + segment supervisor (no checker, no wait, no council, lead max) — and the owner typing INTO the supervisor chat is a human turn (segment supervisor, machine:false)', async () => {
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true, userId: 'u1' }));
    await runTurn({ mode: 'thinking', chatId: 'chat-sup-wake', machineWake: true, messageOrigin: 'hook' }, 15_000);
    expect(workerMock).not.toHaveBeenCalled();
    expect(persistedMeta().depth.plan).toMatchObject({ preset: 'thinking', spawnChecker: false, checkerWaitMs: 0, council: 'none', source: 'preset' });
    const cp = mockRecordLoopMetric.mock.calls.map((c: any) => c[0]).find((m: any) => m.kind === 'compute_policy');
    expect(cp.meta).toMatchObject({ machine: true, segment: 'supervisor', guest: false, planSource: 'preset', spawnChecker: false, leadEffort: 'max' });
    mockRecordLoopMetric.mockClear(); workerMock.mockClear();
    await runTurn({ mode: 'thinking', chatId: 'chat-sup-owner', userTurnAt: new Date() }, 15_000);
    expect(checkerCalls()).toHaveLength(0);
    expect(persistedMeta().depth.plan).toMatchObject({ spawnChecker: false, checkerWaitMs: 0 });
    expect(mockRecordLoopMetric.mock.calls.map((c: any) => c[0]).find((m: any) => m.kind === 'compute_policy').meta).toMatchObject({ machine: false, segment: 'supervisor' });
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'A proper existing title' }));
  });

  it('audit 2026-09-26 (routing-unify-8): a MACHINE wake requested as deep_research is floored to thinking at the run — no council lead / tools on a machine lane', async () => {
    agentMock.mockImplementation(async () => ({ finalText: 'A'.repeat(300), parts: [] }));
    const { events } = await runTurn({ mode: 'deep_research', chatId: 'chat-machine-l3', machineWake: true, messageOrigin: 'schedule' }, 15_000);
    const meta = persistedMeta();
    expect(meta.mode).toBe('thinking');
    expect(meta.depth.plan.preset).toBe('thinking');
    expect(events.some(e => e.type === 'progress' && /convening/i.test(String(e.data?.message)))).toBe(false);
  }, 30_000);
});

describe('telemetry — compute_policy + ux_ttft rows (human turns only)', () => {
  it('one compute_policy row + one ux_ttft row per human turn; TTFT measured from the first chunk; metadata.ux persisted', async () => {
    agentMock.mockImplementation(async (input: any) => { input.emit('text', { delta: 'Hello there, here is a long enough answer to pass the holdback window of the adapter. '.repeat(6) }); return { finalText: 'A'.repeat(500), parts: [] }; });
    await runTurn({ mode: 'single_thinking', chatId: 'chat-ttft' });
    const cp = mockRecordLoopMetric.mock.calls.map((c: any) => c[0]).find((m: any) => m.kind === 'compute_policy');
    expect(cp).toBeTruthy();
    expect(cp.meta).toMatchObject({ planSource: 'preset', preset: 'single_thinking', spawnChecker: false, checkerWaitMs: 0, council: 'none', guest: false, budget: { maxBackgroundMs: 15 * 60_000 } });
    expect(cp.meta.budget).not.toHaveProperty('maxUsd'); // owner 2026-09-27: no cost cap on any turn
    const ttft = mockRecordLoopMetric.mock.calls.map((c: any) => c[0]).find((m: any) => m.kind === 'ux_ttft');
    expect(ttft).toBeTruthy();
    expect(ttft.unit).toBe('ms');
    expect(typeof ttft.value).toBe('number');
    expect(ttft.meta).toMatchObject({ mode: 'single_thinking', preset: 'single_thinking', completionMs: expect.any(Number) });
    expect(persistedMeta().ux).toMatchObject({ firstChunkAt: expect.any(String), ttftMs: expect.any(Number), completionMs: expect.any(Number) });
  });
  it('machine wakes write the compute_policy row (stamped machine + segment — owner 2026-09-26) but never ux_ttft', async () => {
    await runTurn({ mode: 'thinking', chatId: 'chat-ttft-wake', machineWake: true, messageOrigin: 'schedule' });
    const kinds = mockRecordLoopMetric.mock.calls.map((c: any) => c[0].kind);
    expect(kinds).toContain('compute_policy');
    expect(kinds).not.toContain('ux_ttft');
    const cp = mockRecordLoopMetric.mock.calls.map((c: any) => c[0]).find((m: any) => m.kind === 'compute_policy');
    expect(cp.meta).toMatchObject({ machine: true, segment: 'machine', guest: false, planSource: 'preset', preset: 'thinking', spawnChecker: false, checkerWaitMs: 0, council: 'none', leadEffort: 'max' });
  });
});

describe('telemetry honesty — leadEffortSent / caps (audit 2026-09-26 supervisors-auto-4; budgetEnforced + maxUsd DELETED 2026-09-27 — no hidden cost caps)', () => {
  const cpRow = () => mockRecordLoopMetric.mock.calls.map((c: any) => c[0]).find((m: any) => m.kind === 'compute_policy');
  it('a machine wake row carries the effort the lead was sent and the governing caps (project cap null = none set); the budget has NO maxUsd and NO enforced flag', async () => {
    await runTurn({ mode: 'thinking', chatId: 'chat-honest-wake', machineWake: true, messageOrigin: 'schedule' });
    expect(cpRow().meta).toMatchObject({ machine: true, leadEffort: 'max', leadEffortSent: 'max', caps: { dailyFirings: { used: 3, cap: 480 }, spendCapUsdPerDay: null } });
    expect(cpRow().meta).not.toHaveProperty('budgetEnforced');
    expect(cpRow().meta.budget).not.toHaveProperty('maxUsd');
    expect(mockReadMachineCaps).toHaveBeenCalledWith('chat-honest-wake');
    expect(persistedMeta().depth.budget).not.toHaveProperty('maxUsd');
    expect(persistedMeta().depth.budget).not.toHaveProperty('enforced');
  });
  it('a human-typed supervisor turn carries NO leadEffortSent and NO caps (the daily-firing / project spend caps govern machine firings only) and no budgetEnforced', async () => {
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true, userId: 'u1' }));
    await runTurn({ mode: 'thinking', chatId: 'chat-honest-supervisor' });
    expect(cpRow().meta).toMatchObject({ segment: 'supervisor', machine: false });
    expect(cpRow().meta).not.toHaveProperty('budgetEnforced');
    expect(cpRow().meta).not.toHaveProperty('leadEffortSent');
    expect(cpRow().meta).not.toHaveProperty('caps');
    expect(mockReadMachineCaps).not.toHaveBeenCalled();
    expect(persistedMeta().depth.budget).not.toHaveProperty('enforced');
  });
  it('a Level 3 council run carries no budgetEnforced either (no rail exists)', async () => {
    await runTurn({ mode: 'deep_research', chatId: 'chat-honest-council', userTurnAt: new Date() });
    expect(cpRow().meta).not.toHaveProperty('budgetEnforced');
    expect(persistedMeta().depth.budget).not.toHaveProperty('enforced');
  });
  it('a plain human turn carries NONE of the fields (today\'s row shape)', async () => {
    await runTurn({ mode: 'thinking', chatId: 'chat-honest-human' });
    const meta = cpRow().meta;
    expect(meta).not.toHaveProperty('budgetEnforced');
    expect(meta).not.toHaveProperty('leadEffortSent');
    expect(meta).not.toHaveProperty('caps');
    expect(persistedMeta().depth.budget).not.toHaveProperty('enforced');
  });
  it('the caps reader failing never touches the row (fail-open)', async () => {
    mockReadMachineCaps.mockImplementation(async () => { throw new Error('boom'); });
    await runTurn({ mode: 'thinking', chatId: 'chat-honest-wake-fail', machineWake: true, messageOrigin: 'hook' });
    expect(cpRow().meta).toMatchObject({ machine: true, leadEffortSent: 'max' });
    expect(cpRow().meta).not.toHaveProperty('caps');
  });
});

describe('Dig deeper — the escalation run', () => {
  it('verify rung: NO user row, the chat is never re-titled, the assistant row is a "Deeper findings" message naming escalationOf, the original row is stamped with the spent rung, the checker runs with a stakes-bounded wait, no further chip past research', async () => {
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-1' ? { id: 'orig-1', chatId: 'chat-esc', metadata: { mode: 'single_thinking', depth: { plan: { preset: 'single_thinking', spawnChecker: false, checkerWaitMs: 0, council: 'none', source: 'preset' } } } } : null);
    const { events } = await runTurn({ mode: 'thinking', chatId: 'chat-esc', escalation: { ofMessageId: 'orig-1', rung: 'verify' }, userTurnAt: new Date() });
    const rows = mockPrisma.crossModelMessage.create.mock.calls.map((c: any) => c[0].data);
    expect(rows.filter((r: any) => r.role === 'user')).toHaveLength(0);
    const a = rows.find((r: any) => r.role === 'assistant');
    expect(a.content.startsWith('**Deeper findings**')).toBe(true);
    expect(a.metadata).toMatchObject({ kind: 'deeper_findings', escalationOf: 'orig-1', escalationRung: 'verify', title: 'Deeper findings', depth: { plan: { source: 'escalation', spawnChecker: true, checkerWaitMs: STAKES_WAIT_MS } } });
    expect(workerMock).toHaveBeenCalled(); // the Double Checker ran for the verify rung
    expect(agentMock.mock.calls[0][0].userMessage).toContain('DIG DEEPER');
    // after verify, research remains — and the chip points at the ORIGINAL message (a Deeper-findings row is never itself escalated)
    expect(complete(events).chips[0]).toMatchObject({ kind: 'escalate', nextRung: 'research', escalationOf: 'orig-1' });
    // Audit 2026-09-26 (routing-unify-4): a provisional `running` stamp lands at run
    // start, the finalize stamp replaces it with `done` + the rung's own spend.
    await waitFor(() => mockPrisma.crossModelMessage.update.mock.calls.some((c: any) => c[0].where.id === 'orig-1' && c[0].data.metadata.depth.escalations?.some((e: any) => e.status === 'done')));
    const stamps = mockPrisma.crossModelMessage.update.mock.calls.filter((c: any) => c[0].where.id === 'orig-1').map((c: any) => c[0]);
    expect(stamps[0].data.metadata.depth.escalations).toEqual([expect.objectContaining({ rung: 'verify', status: 'running' })]);
    expect(stamps[stamps.length - 1].data.metadata.depth.escalations).toEqual([expect.objectContaining({ rung: 'verify', status: 'done', messageId: a.id })]);
    expect(mockExecuteAccountTool).not.toHaveBeenCalled(); // notify only on the research rung
  });

  it('research rung: the council runs (deep_research), deeper_findings_started is announced, no chip remains, and notify_user fires through the existing account tool', async () => {
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-2' ? { id: 'orig-2', chatId: 'chat-esc-r', metadata: { mode: 'thinking' } } : null);
    const { events } = await runTurn({ mode: 'deep_research', chatId: 'chat-esc-r', escalation: { ofMessageId: 'orig-2', rung: 'research' }, userTurnAt: new Date() });
    // map A1 (2026-10-15): the research rung's harness note carries the depth mandate —
    // primary sources + challenge assumptions — into the lead's user message, end to end.
    expect(String(agentMock.mock.calls[0][0].userMessage)).toContain('verify key claims against primary sources, challenge underlying assumptions');
    expect(events.find(e => e.type === 'progress' && e.data?.key === 'deeper_findings_started')).toBeTruthy();
    expect(complete(events).chips).toBeUndefined();
    await waitFor(() => mockExecuteAccountTool.mock.calls.length > 0);
    const [ctx, name, args] = mockExecuteAccountTool.mock.calls[0];
    expect(name).toBe('notify_user');
    expect(ctx).toMatchObject({ sessionId: 'chat-esc-r', userId: 'u1' });
    expect(String(args.message)).toMatch(/Deeper findings are ready/);
    await waitFor(() => mockPrisma.crossModelMessage.update.mock.calls.some((c: any) => c[0].where.id === 'orig-2' && c[0].data.metadata.depth.escalations?.some((e: any) => e.status === 'done')));
    expect(mockPrisma.crossModelMessage.update.mock.calls.filter((c: any) => c[0].where.id === 'orig-2').at(-1)[0].data.metadata.depth.escalations[0]).toMatchObject({ rung: 'research', status: 'done' });
  });

  it('DIG_DEEPER_DISABLED=1 removes the chip from an ordinary human turn', async () => {
    process.env.DIG_DEEPER_DISABLED = '1';
    const { events } = await runTurn({ mode: 'single_thinking', chatId: 'chat-chip-off' });
    expect(complete(events).chips).toBeUndefined();
    expect(persistedMeta().chips).toBeUndefined();
  });
});

describe('DepthBudget hook — DELETED 2026-09-27 (owner: no hidden cost caps)', () => {
  it('REGRESSION PIN (no cap when no project cap is set): NO turn receives forceFinalTurn — a plain human turn, a machine wake, a hook-origin turn, a Level 3 council run and a supervisor chat all run without a USD hook', async () => {
    const lastInput = () => agentMock.mock.calls.at(-1)![0];
    await runTurn({ mode: 'single_thinking', chatId: 'chat-budget' });
    expect(lastInput().forceFinalTurn).toBeUndefined();
    await runTurn({ mode: 'thinking', chatId: 'chat-budget-wake', machineWake: true, messageOrigin: 'schedule' });
    expect(lastInput().forceFinalTurn).toBeUndefined();
    await runTurn({ mode: 'thinking', chatId: 'chat-budget-hook', messageOrigin: 'hook' });
    expect(lastInput().forceFinalTurn).toBeUndefined();
    await runTurn({ mode: 'deep_research', chatId: 'chat-budget-council', userTurnAt: new Date() });
    expect(lastInput().forceFinalTurn).toBeUndefined();
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true, userId: 'u1' }));
    await runTurn({ mode: 'thinking', chatId: 'chat-budget-supervisor' });
    expect(lastInput().forceFinalTurn).toBeUndefined();
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'A proper existing title' }));
    // …and a plain human turn carries NO hook either — the retired env is dead too
    process.env.DEPTH_BUDGET_MAX_USD = '0.01';
    await runTurn({ mode: 'thinking', chatId: 'chat-budget-human' });
    expect(lastInput().forceFinalTurn).toBeUndefined();
    delete process.env.DEPTH_BUDGET_MAX_USD;
  });
});

// ── audit H2 (2026-09-26): the research rung honours DepthBudget.maxBackgroundMs + maxUsd ──
// Since 2026-10-20 deep research has NO wall clock (council-dispatch.ts researchNoWallClock): these clocks are what
// the release switch RESEARCH_NO_WALL_CLOCK_DISABLED=1 restores byte-for-byte — pinned under it.
describe('DepthBudget on the Dig-deeper research rung (audit H2) — under RESEARCH_NO_WALL_CLOCK_DISABLED=1', () => {
  beforeEach(() => { process.env.RESEARCH_NO_WALL_CLOCK_DISABLED = '1'; });
  afterEach(() => { delete process.env.RESEARCH_NO_WALL_CLOCK_DISABLED; });
  const COUNCIL_LEAD_BACKSTOP_MS = 40 * 60_000;
  const COUNCIL_COLLEAGUE_BACKSTOP_MS = 30 * 60_000;
  const COUNCIL_PRESET_COLLEAGUE_FIT_MS = 9 * 60_000; // fitColleagueDeadline(30 min) = 12-min dispatch wait − 3-min final-turn grace
  const researchEscalation = (chatId: string) => {
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-h2' ? { id: 'orig-h2', chatId, metadata: { mode: 'thinking' } } : null);
    return runTurn({ mode: 'deep_research', chatId, escalation: { ofMessageId: 'orig-h2', rung: 'research' }, userTurnAt: new Date() });
  };
  /** The lead's agent input, collecting the autonomous research team's reports. */
  const driveOneDispatch = () => {
    agentMock.mockImplementationOnce(async (input: any) => {
      const collect = (input.extraTools || []).find((t: any) => t?.schema?.function?.name === 'collect_research_reports');
      if (collect) await collect.execute({});
      return { finalText: 'D'.repeat(500) };
    });
  };

  it("the research rung's lead AND its colleagues run under runDeadlineMs ≤ depthBudgetMaxBackgroundMs() (15 min default); the lead carries NO USD hook (owner 2026-09-27: no hidden cost caps)", async () => {
    driveOneDispatch();
    await researchEscalation('chat-h2-rung');
    const lead = agentMock.mock.calls.at(-1)![0];
    // the budget is clocked from the tap: the lead gets what is LEFT of it once its context is built (ms of setup here)
    expect(lead.profile.runDeadlineMs).toBeLessThanOrEqual(depthBudgetMaxBackgroundMs());
    expect(lead.profile.runDeadlineMs).toBeGreaterThan(depthBudgetMaxBackgroundMs() - 5_000);
    expect(lead.profile.runDeadlineMs).toBeLessThan(COUNCIL_LEAD_BACKSTOP_MS);
    expect(lead.forceFinalTurn).toBeUndefined(); // a Dig-deeper rung is never ended on cost
    const colleague = workerMock.mock.calls.at(-1)![0];
    expect(colleague.profile.runDeadlineMs).toBeLessThanOrEqual(depthBudgetMaxBackgroundMs());
    expect(colleague.profile.runDeadlineMs).toBeGreaterThanOrEqual(60_000);
    expect(colleague.profile.runDeadlineMs).toBeLessThan(COUNCIL_COLLEAGUE_BACKSTOP_MS);
  });

  it('DEPTH_BUDGET_MAX_BACKGROUND_MS is the operator knob: a 5-minute budget bounds the rung at 5 minutes', async () => {
    process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS = '300000';
    try {
      driveOneDispatch();
      await researchEscalation('chat-h2-knob');
      expect(agentMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBeLessThanOrEqual(300_000);
      expect(agentMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBeGreaterThan(295_000);
      expect(workerMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBeLessThanOrEqual(300_000);
    } finally { delete process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS; }
  });

  it('the Level 3 PRESET council: the lead keeps its 40-min backstop (no forceFinalTurn); a colleague is FITTED inside the 12-min dispatch wait (9 min — 2026-10-20: the 30-min backstop guaranteed a timeout + restart)', async () => {
    driveOneDispatch();
    await runTurn({ mode: 'deep_research', chatId: 'chat-h2-preset', userTurnAt: new Date() });
    const lead = agentMock.mock.calls.at(-1)![0];
    expect(lead.profile.runDeadlineMs).toBe(COUNCIL_LEAD_BACKSTOP_MS);
    expect(lead.forceFinalTurn).toBeUndefined();
    expect(workerMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBe(COUNCIL_PRESET_COLLEAGUE_FIT_MS);
  });

  it('a clone a preset colleague spawns is bounded by what is LEFT of its parent (minus room for the parent\'s final turn) and inherits the attempt\'s cancel latch', async () => {
    driveOneDispatch();
    workerMock.mockImplementationOnce(async (input: any) => {
      const spawn = (input.extraTools || []).find((t: any) => t?.schema?.function?.name === 'spawn_self');
      if (spawn) await spawn.execute({ subtask: 'one parallel leg' });
      return { finalText: 'COLLEAGUE REPORT ' + 'x'.repeat(300) };
    });
    await runTurn({ mode: 'deep_research', chatId: 'chat-h2-clone', userTurnAt: new Date() });
    const calls = workerMock.mock.calls.map(([i]: any[]) => i);
    const parent = calls.find((i: any) => (i.extraTools || []).some((t: any) => t?.schema?.function?.name === 'spawn_self'));
    const clone = calls.find((i: any) => i !== parent && !(i.extraTools || []).some((t: any) => t?.schema?.function?.name === 'spawn_self'));
    expect(parent.profile.runDeadlineMs).toBe(COUNCIL_PRESET_COLLEAGUE_FIT_MS);
    expect(clone).toBeTruthy();
    expect(clone.profile.runDeadlineMs).toBeLessThanOrEqual(COUNCIL_PRESET_COLLEAGUE_FIT_MS - 90_000);
    expect(clone.profile.runDeadlineMs).toBeGreaterThan(COUNCIL_PRESET_COLLEAGUE_FIT_MS - 90_000 - 5_000);
    expect(typeof clone.isCancelled).toBe('function');
    expect(clone.isCancelled()).toBe(false);
  });

  it('a colleague with too little deadline left gets NO clone (spawn refused, not floored past its parent) — re-review 2026-10-20', async () => {
    process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS = '60000'; // the rung colleague's deadline floors at 60 s: < 90 s margin + 60 s
    try {
      driveOneDispatch();
      let spawnAnswer = '';
      workerMock.mockImplementationOnce(async (input: any) => {
        const spawn = (input.extraTools || []).find((t: any) => t?.schema?.function?.name === 'spawn_self');
        if (spawn) spawnAnswer = await spawn.execute({ subtask: 'one parallel leg' });
        return { finalText: 'COLLEAGUE REPORT ' + 'x'.repeat(300) };
      });
      const before = workerMock.mock.calls.length;
      await researchEscalation('chat-h2-clone-refused');
      expect(spawnAnswer).toMatch(/Not enough time left/);
      const spawnedCalls = workerMock.mock.calls.slice(before).map(([i]: any[]) => i);
      const cloneCalls = spawnedCalls.filter((i: any) => !(i.extraTools || []).some((t: any) => t?.schema?.function?.name === 'spawn_self'));
      expect(cloneCalls).toHaveLength(0); // only top-level autonomous peers ran — no clone run
    } finally { delete process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS; }
  });

  it('COUNCIL_PRESET_COLLEAGUE_FIT_DISABLED=1 restores the preset colleague\'s plain 30-min backstop', async () => {
    process.env.COUNCIL_PRESET_COLLEAGUE_FIT_DISABLED = '1';
    try {
      driveOneDispatch();
      await runTurn({ mode: 'deep_research', chatId: 'chat-h2-preset-off', userTurnAt: new Date() });
      expect(agentMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBe(COUNCIL_LEAD_BACKSTOP_MS);
      expect(workerMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBe(COUNCIL_COLLEAGUE_BACKSTOP_MS);
    } finally { delete process.env.COUNCIL_PRESET_COLLEAGUE_FIT_DISABLED; }
  });

  it('DEPTH_BUDGET_DISABLED=1 restores the previous research-rung behaviour (the preset\'s: lead backstop, no hook, colleague fitted to the dispatch wait)', async () => {
    process.env.DEPTH_BUDGET_DISABLED = '1';
    driveOneDispatch();
    await researchEscalation('chat-h2-off-rung');
    const lead = agentMock.mock.calls.at(-1)![0];
    expect(lead.profile.runDeadlineMs).toBe(COUNCIL_LEAD_BACKSTOP_MS);
    expect(lead.forceFinalTurn).toBeUndefined();
    expect(workerMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBe(COUNCIL_PRESET_COLLEAGUE_FIT_MS);
  });
});

// ── 2026-10-20: deep research has NO wall clock (owner: "deep research shouldn't have any limit") ──
describe('deep research has NO wall clock (2026-10-20, council-dispatch.ts researchNoWallClock)', () => {
  const STALL_DEFAULT_MS = 10 * 60_000;
  const cpRow = () => mockRecordLoopMetric.mock.calls.map((c: any) => c[0]).filter((m: any) => m.kind === 'compute_policy').at(-1);
  const researchEscalation = (chatId: string) => {
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-nwc' ? { id: 'orig-nwc', chatId, metadata: { mode: 'thinking' } } : null);
    return runTurn({ mode: 'deep_research', chatId, escalation: { ofMessageId: 'orig-nwc', rung: 'research' }, userTurnAt: new Date() });
  };
  const driveOneDispatch = () => {
    agentMock.mockImplementationOnce(async (input: any) => {
      const collect = (input.extraTools || []).find((t: any) => t?.schema?.function?.name === 'collect_research_reports');
      if (collect) await collect.execute({});
      return { finalText: 'D'.repeat(500) };
    });
  };
  afterEach(() => { mockPrisma.crossModelMessage.findUnique = jest.fn(async () => null); });

  it('the L3 PRESET: lead and colleague carry NO final-turn deadline and the token-idle stream stall watchdog instead; the step caps stay the termination guarantee', async () => {
    driveOneDispatch();
    await runTurn({ mode: 'deep_research', chatId: 'chat-nwc-preset', userTurnAt: new Date() });
    const lead = agentMock.mock.calls.at(-1)![0];
    expect(lead.profile.runDeadlineMs).toBeUndefined();
    expect(lead.profile.streamStallMs).toBe(STALL_DEFAULT_MS);
    expect(lead.profile.maxSteps).toBe(24);
    expect(lead.forceFinalTurn).toBeUndefined();
    const colleague = workerMock.mock.calls.at(-1)![0];
    expect(colleague.profile.runDeadlineMs).toBeUndefined();
    expect(colleague.profile.streamStallMs).toBe(STALL_DEFAULT_MS);
    expect(colleague.profile.maxSteps).toBe(16);
  });

  it('the Dig-deeper RESEARCH rung: even a 1-min DepthBudget bounds nothing; the compute_policy row stamps backgroundBoundMs null / source disabled and never a backgroundTimeout', async () => {
    process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS = '60000';
    driveOneDispatch();
    await researchEscalation('chat-nwc-rung');
    const lead = agentMock.mock.calls.at(-1)![0];
    expect(lead.profile.runDeadlineMs).toBeUndefined();
    expect(lead.profile.streamStallMs).toBe(STALL_DEFAULT_MS);
    const colleague = workerMock.mock.calls.at(-1)![0];
    expect(colleague.profile.runDeadlineMs).toBeUndefined();
    expect(cpRow().meta).toMatchObject({ escalationRung: 'research', backgroundBoundMs: null, backgroundBoundSource: 'disabled' });
    expect(cpRow().meta.backgroundTimeout).toBeUndefined();
    // the rung's colleague fit (one fitted attempt inside the budget) is gone too
    expect(mockRecordLoopMetric.mock.calls.some((c: any) => c[0]?.kind === 'council_rung_fit')).toBe(false);
  });

  it('a clone is unbounded too: spawn_self is never refused for time, and the clone runs unclocked with the watchdog and its 8-step cap', async () => {
    process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS = '60000'; // under the old clocks this refused the clone ("Not enough time left")
    driveOneDispatch();
    let spawnAnswer = '';
    workerMock.mockImplementationOnce(async (input: any) => {
      const spawn = (input.extraTools || []).find((t: any) => t?.schema?.function?.name === 'spawn_self');
      if (spawn) spawnAnswer = await spawn.execute({ subtask: 'one parallel leg' });
      return { finalText: 'COLLEAGUE REPORT ' + 'x'.repeat(300) };
    });
    await researchEscalation('chat-nwc-clone');
    expect(spawnAnswer).not.toMatch(/Not enough time left/);
    const calls = workerMock.mock.calls.map(([i]: any[]) => i);
    const parent = calls.find((i: any) => (i.extraTools || []).some((t: any) => t?.schema?.function?.name === 'spawn_self'));
    const clone = calls.find((i: any) => i !== parent && !(i.extraTools || []).some((t: any) => t?.schema?.function?.name === 'spawn_self'));
    expect(clone).toBeTruthy();
    expect(parent.profile.runDeadlineMs).toBeUndefined();
    expect(clone.profile.runDeadlineMs).toBeUndefined();
    expect(clone.profile.streamStallMs).toBe(STALL_DEFAULT_MS);
    expect(clone.profile.maxSteps).toBe(8);
    expect(typeof clone.isCancelled).toBe('function'); // still inherits the attempt's cancel latch
  });

  it('COUNCIL_STALL_MS is the ops knob for the watchdog (clamped 2..60 min; garbage ⇒ the default)', async () => {
    process.env.COUNCIL_STALL_MS = '300000';
    await runTurn({ mode: 'deep_research', chatId: 'chat-nwc-knob', userTurnAt: new Date() });
    expect(agentMock.mock.calls.at(-1)![0].profile.streamStallMs).toBe(300_000);
    process.env.COUNCIL_STALL_MS = '5';
    await runTurn({ mode: 'deep_research', chatId: 'chat-nwc-knob-lo', userTurnAt: new Date() });
    expect(agentMock.mock.calls.at(-1)![0].profile.streamStallMs).toBe(2 * 60_000);
    process.env.COUNCIL_STALL_MS = 'soon';
    await runTurn({ mode: 'deep_research', chatId: 'chat-nwc-knob-bad', userTurnAt: new Date() });
    expect(agentMock.mock.calls.at(-1)![0].profile.streamStallMs).toBe(STALL_DEFAULT_MS);
  });

  it('the live run is stamped a research council with progress beats (the deploy drain reads both); a plain turn is not', async () => {
    let meta: any = null;
    let beat: number | null = null;
    agentMock.mockImplementationOnce(async () => {
      meta = getRunMeta(chatAgentRunKey({ chatId: 'chat-nwc-live' }));
      beat = runLastProgressAt(chatAgentRunKey({ chatId: 'chat-nwc-live' }));
      return { finalText: 'D'.repeat(500) };
    });
    await runTurn({ mode: 'deep_research', chatId: 'chat-nwc-live', userTurnAt: new Date() });
    expect(meta).toMatchObject({ isResearchCouncil: true });
    expect(typeof beat).toBe('number');
    agentMock.mockImplementationOnce(async () => {
      meta = getRunMeta(chatAgentRunKey({ chatId: 'chat-nwc-plain' }));
      beat = runLastProgressAt(chatAgentRunKey({ chatId: 'chat-nwc-plain' }));
      return { finalText: 'D'.repeat(500) };
    });
    await runTurn({ mode: 'thinking', chatId: 'chat-nwc-plain' });
    expect(meta?.isResearchCouncil).toBeUndefined();
    expect(beat).toBeNull();
  });

  it('a council whose every colleague came back empty says they STALLED or failed — never "within its time budget"', async () => {
    driveOneDispatch();
    workerMock.mockImplementation(async () => ({ finalText: '', parts: [] }));
    await runTurn({ mode: 'deep_research', chatId: 'chat-nwc-degraded', userTurnAt: new Date() });
    const row = mockPrisma.crossModelMessage.create.mock.calls.map((c: any) => c[0].data).filter((d: any) => d.role === 'assistant').at(-1);
    expect(String(row?.content)).toContain('Degraded research run: the deep-research council');
    expect(String(row?.content)).toContain('every colleague stalled or failed');
    expect(String(row?.content)).not.toContain('within its time budget');
  });

  it('RESEARCH_NO_WALL_CLOCK_DISABLED=1 restores today\'s clocks byte-for-byte: preset lead 40 min, colleague fitted 9 min, no watchdog key at all', async () => {
    process.env.RESEARCH_NO_WALL_CLOCK_DISABLED = '1';
    let meta: any = null;
    agentMock.mockImplementationOnce(async (input: any) => {
      meta = getRunMeta(chatAgentRunKey({ chatId: 'chat-nwc-off' }));
      const collect = (input.extraTools || []).find((t: any) => t?.schema?.function?.name === 'collect_research_reports');
      if (collect) await collect.execute({});
      return { finalText: 'D'.repeat(500) };
    });
    workerMock.mockImplementation(async () => ({ finalText: '', parts: [] }));
    await runTurn({ mode: 'deep_research', chatId: 'chat-nwc-off', userTurnAt: new Date() });
    const lead = agentMock.mock.calls.at(-1)![0];
    expect(lead.profile.runDeadlineMs).toBe(40 * 60_000);
    expect('streamStallMs' in lead.profile).toBe(false);
    const colleague = workerMock.mock.calls.at(-1)![0];
    expect(colleague.profile.runDeadlineMs).toBe(9 * 60_000);
    expect('streamStallMs' in colleague.profile).toBe(false);
    expect(meta?.isResearchCouncil).toBeUndefined();
    const row = mockPrisma.crossModelMessage.create.mock.calls.map((c: any) => c[0].data).filter((d: any) => d.role === 'assistant').at(-1);
    expect(String(row?.content)).toContain('returned no report within its time budget');
  });
});

describe('synthesis status line follows the plan (audit 2026-09-26 routing-unify-9)', () => {
  it("normal turns say 'Analyzing your request' (no auto-spawned checker), legacy verify escalation says 'cross-checking'", async () => {
    agentMock.mockImplementation(async () => ({ finalText: 'A'.repeat(300), parts: [] }));
    const plain = await runTurn({ mode: 'thinking', chatId: 'chat-status-drop' });
    const synthLines = (evs: typeof plain.events) => evs.filter(e => e.type === 'progress' && e.data?.stage === 'synthesis' && !e.data?.key).map(e => String(e.data?.message));
    expect(synthLines(plain.events).some(m => /writing your answer/.test(m))).toBe(true);
    expect(synthLines(plain.events).some(m => /digging in/.test(m))).toBe(false);
    expect(workerMock).not.toHaveBeenCalled();
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-status-v' ? { id: 'orig-status-v', chatId: 'chat-status-add', metadata: { mode: 'single_thinking' } } : null);
    workerMock.mockImplementation(async () => ({ finalText: 'PEER-DRAFT', parts: [] }));
    const legacyVerify = await runTurn({ mode: 'thinking', chatId: 'chat-status-add', escalation: { ofMessageId: 'orig-status-v', rung: 'verify' }, userTurnAt: new Date() });
    expect(synthLines(legacyVerify.events).some(m => /digging in/.test(m))).toBe(true);
    expect(synthLines(legacyVerify.events).some(m => /writing your answer/.test(m))).toBe(false);
  }, 30_000);
});

describe('DepthBudget.maxBackgroundMs reaches the background deadlines (audit 2026-09-26, settings-switches-5 — the knob used to be stamped on every row and enforced nowhere) — the research-rung legs under RESEARCH_NO_WALL_CLOCK_DISABLED=1', () => {
  // The checker legs are unaffected by the switch; the research-rung legs pin the clocks the switch restores.
  beforeEach(() => { process.env.RESEARCH_NO_WALL_CLOCK_DISABLED = '1'; });
  afterEach(() => { delete process.env.RESEARCH_NO_WALL_CLOCK_DISABLED; });
  const COUNCIL_LEAD_BACKSTOP_MS = 40 * 60_000;
  const cpRow = () => mockRecordLoopMetric.mock.calls.map((c: any) => c[0]).filter((m: any) => m.kind === 'compute_policy').at(-1);

  it('DEPTH_BUDGET_MAX_BACKGROUND_MS=60000: on a legacy verify escalation the Double Checker worker runs under a 60 s deadline (below its 300 s self-wrap), the late reconcile waits at most 60 s, and the compute_policy row names the bound', async () => {
    process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS = '60000';
    process.env.STAKES_FINALIZE_WAIT_DISABLED = '1';
    try {
      mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-bg-v1' ? { id: 'orig-bg-v1', chatId: 'chat-bg-60', metadata: { mode: 'single_thinking' } } : null);
      const checker = deferred<any>();
      workerMock.mockImplementation(() => checker.promise);
      await runTurn({ mode: 'thinking', chatId: 'chat-bg-60', escalation: { ofMessageId: 'orig-bg-v1', rung: 'verify' }, userTurnAt: new Date() }, 15_000);
      expect(checkerCalls()).toHaveLength(1);
      expect(checkerCalls()[0][0].profile.runDeadlineMs).toBe(60_000);
      await waitFor(() => mockRunLate.mock.calls.length > 0);
      expect(mockRunLate.mock.calls[0][0]).toMatchObject({ maxWaitMs: 60_000, boundSource: 'depth_budget' });
      expect(cpRow().meta).toMatchObject({ budget: { maxBackgroundMs: 60_000 }, backgroundBoundMs: 60_000, backgroundBoundSource: 'depth_budget' });
      expect(cpRow().meta.backgroundTimeout).toBeUndefined();
      checker.resolve({ finalText: 'PEER-DRAFT', parts: [] });
    } finally { delete process.env.STAKES_FINALIZE_WAIT_DISABLED; }
  }, 20_000);

  it('DEPTH_BUDGET_MAX_BACKGROUND_MS=60000: the Dig-deeper research rung\'s council lead runs under a 60 s runDeadlineMs (the FINAL-TURN mechanism) and its row names the lead bound; a preset Level 3 lead keeps the 40-min backstop', async () => {
    process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS = '60000';
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-bg' ? { id: 'orig-bg', chatId: 'chat-bg-esc', metadata: { mode: 'thinking' } } : null);
    await runTurn({ mode: 'deep_research', chatId: 'chat-bg-esc', escalation: { ofMessageId: 'orig-bg', rung: 'research' }, userTurnAt: new Date() });
    expect(agentMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBe(60_000);
    expect(cpRow().meta).toMatchObject({ escalationRung: 'research', backgroundBoundMs: 60_000, backgroundBoundSource: 'depth_budget' });
    mockPrisma.crossModelMessage.findUnique = jest.fn(async () => null);
    await runTurn({ mode: 'deep_research', chatId: 'chat-bg-l3', userTurnAt: new Date() });
    expect(agentMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBe(COUNCIL_LEAD_BACKSTOP_MS);
  });

  it('defaults (env unset): a legacy verify checker keeps its 300 s self-wrap and 15-min harness kill (the knob equals the cap ⇒ source cap), the research rung lead is bounded to the 15-min design default', async () => {
    process.env.STAKES_FINALIZE_WAIT_DISABLED = '1';
    try {
      mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-bg-v2' ? { id: 'orig-bg-v2', chatId: 'chat-bg-default', metadata: { mode: 'single_thinking' } } : null);
      const checker = deferred<any>();
      workerMock.mockImplementation(() => checker.promise);
      await runTurn({ mode: 'thinking', chatId: 'chat-bg-default', escalation: { ofMessageId: 'orig-bg-v2', rung: 'verify' }, userTurnAt: new Date() }, 15_000);
      expect(checkerCalls()[0][0].profile.runDeadlineMs).toBe(CROSS_CHECK_SOFT_MS);
      await waitFor(() => mockRunLate.mock.calls.length > 0);
      expect(mockRunLate.mock.calls[0][0]).toMatchObject({ maxWaitMs: CROSS_CHECK_HARD_MS, boundSource: 'cap' });
      expect(cpRow().meta).toMatchObject({ backgroundBoundMs: CROSS_CHECK_HARD_MS, backgroundBoundSource: 'cap' });
      checker.resolve({ finalText: 'PEER-DRAFT', parts: [] });
    } finally { delete process.env.STAKES_FINALIZE_WAIT_DISABLED; }
    workerMock.mockImplementation(async () => ({ finalText: 'PEER-DRAFT', parts: [] }));
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-bg-d' ? { id: 'orig-bg-d', chatId: 'chat-bg-esc-d', metadata: { mode: 'thinking' } } : null);
    await runTurn({ mode: 'deep_research', chatId: 'chat-bg-esc-d', escalation: { ofMessageId: 'orig-bg-d', rung: 'research' }, userTurnAt: new Date() });
    // the research rung's rail is elapsed-aware (what is LEFT of the budget at dispatch — researchRungDeadlineMs), so the lead lands within a few ms of the 15-min design default
    const leadMs = agentMock.mock.calls.at(-1)![0].profile.runDeadlineMs;
    expect(leadMs).toBeLessThanOrEqual(15 * 60_000);
    expect(leadMs).toBeGreaterThan(15 * 60_000 - 5_000);
    // the row's bound and the lead's deadline are both elapsed-aware but stamped a few ms apart — assert the same
    // budget within a 100 ms tolerance rather than byte-equality (CI 2026-09-27: 899,999 vs 900,000).
    expect(cpRow().meta.backgroundBoundSource).toBe('depth_budget');
    expect(Math.abs(cpRow().meta.backgroundBoundMs - leadMs)).toBeLessThanOrEqual(100);
  }, 20_000);

  it('kill switch DEPTH_BUDGET_DISABLED=1: the caps alone — research lead 40 min, source disabled', async () => {
    process.env.DEPTH_BUDGET_MAX_BACKGROUND_MS = '60000';
    workerMock.mockImplementation(async () => ({ finalText: 'PEER-DRAFT', parts: [] }));
    // the research rung spawns no checker — a fast run
    for (const flag of ['DEPTH_BUDGET_DISABLED'] as const) {
      delete process.env.DEPTH_BUDGET_DISABLED;
      process.env[flag] = '1';
      mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-off' ? { id: 'orig-off', chatId: `chat-bg-esc-off-${flag}`, metadata: { mode: 'thinking' } } : null);
      await runTurn({ mode: 'deep_research', chatId: `chat-bg-esc-off-${flag}`, escalation: { ofMessageId: 'orig-off', rung: 'research' }, userTurnAt: new Date() });
      expect(agentMock.mock.calls.at(-1)![0].profile.runDeadlineMs).toBe(COUNCIL_LEAD_BACKSTOP_MS);
      expect(cpRow().meta).toMatchObject({ backgroundBoundMs: COUNCIL_LEAD_BACKSTOP_MS, backgroundBoundSource: 'disabled' });
    }
  }, 25_000);

  it('the deadline firing is stamped: a legacy verify Double Checker card carrying the cross-check deadline error marks the compute_policy row backgroundTimeout', async () => {
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-bg-v3' ? { id: 'orig-bg-v3', chatId: 'chat-bg-timeout', metadata: { mode: 'single_thinking' } } : null);
    workerMock.mockImplementation(async () => { throw new Error('cross-check deadline (DepthBudget.maxBackgroundMs 60s)'); });
    await runTurn({ mode: 'thinking', chatId: 'chat-bg-timeout', escalation: { ofMessageId: 'orig-bg-v3', rung: 'verify' }, userTurnAt: new Date() });
    expect(cpRow().meta.backgroundTimeout).toBe(true);
  });
});

describe('FIRST-WORD OPENER (ticket 4f7263e4)', () => {
  it('a human plain-chat turn carries the first-word note; a machine wake carries neither', async () => {
    await runTurn({ mode: 'thinking' });
    expect(String(agentMock.mock.calls[0][0].doctrineOverride)).toMatch(/## First word[\s\S]*OPEN WITH ONE USEFUL LINE before your first tool call/);
    // Machine wake: the note never rides a machine doctrine (wake-note shape is load-bearing).
    agentMock.mockClear();
    await runTurn({ mode: 'thinking', machineWake: true, messageOrigin: 'schedule' });
    expect(String(agentMock.mock.calls[0][0].doctrineOverride)).not.toMatch(/## First word/);
    // Kill switch: the note is removed.
    process.env.FIRST_WORD_OPENER_DISABLED = '1';
    agentMock.mockClear();
    try {
      await runTurn({ mode: 'thinking' });
      expect(String(agentMock.mock.calls[0][0].doctrineOverride)).not.toMatch(/## First word/);
    } finally {
      delete process.env.FIRST_WORD_OPENER_DISABLED;
    }
  });
});

describe('Wave 2 explicit effort policy (coding/effort-policy.ts — no A/B hash or regex low-stakes downgrades)', () => {
  it('interactive human plain-chat turns pass effortTier interactive (no effortCap, no ux.effortArm)', async () => {
    await runTurn({ mode: 'thinking', chatId: 'chat-effort-complex', message: 'Compare trade-offs and analyze the architecture step-by-step' });
    expect(agentMock.mock.calls[0][0]).toMatchObject({ effortTier: 'interactive' });
    expect(agentMock.mock.calls[0][0].effortCap).toBeUndefined();
    expect(persistedMeta()?.ux).not.toHaveProperty('effortArm');
  });

  it('short everyday human prompts also use clean effortTier interactive (no regex low-stakes downgrade)', async () => {
    await runTurn({ mode: 'thinking', chatId: 'chat-effort-short', message: 'What is the capital of British Columbia?' });
    expect(agentMock.mock.calls[0][0]).toMatchObject({ effortTier: 'interactive' });
    expect(agentMock.mock.calls[0][0].effortCap).toBeUndefined();
    expect(persistedMeta()?.ux).not.toHaveProperty('effortArm');
  });

  it('machine wakes run at effortTier max', async () => {
    await runTurn({ mode: 'thinking', chatId: 'chat-effort-wake', machineWake: true, messageOrigin: 'schedule' });
    expect(agentMock.mock.calls[0][0]).toMatchObject({ effortTier: 'max' });
    expect(agentMock.mock.calls[0][0].effortCap).toBeUndefined();
  });

  it('supervisor human turns run at effortTier max with isSupervisor: true', async () => {
    mockPrisma.crossModelChat.findUnique.mockImplementationOnce(async () => ({ title: 'Fleet Supervisor', isSupervisor: true, userId: 'u1' }));
    await runTurn({ mode: 'thinking', chatId: 'chat-effort-sup', userTurnAt: new Date(), message: 'How is the fleet?' });
    expect(agentMock.mock.calls[0][0]).toMatchObject({ effortTier: 'max', isSupervisor: true });
    expect(agentMock.mock.calls[0][0].effortCap).toBeUndefined();
  });

  it('Deep Research / Dig deeper turns run at effortTier max', async () => {
    await runTurn({ mode: 'deep_research', chatId: 'chat-effort-deep', message: 'Deep dive on sovereign cloud benchmarks' });
    expect(agentMock.mock.calls[0][0]).toMatchObject({ effortTier: 'max' });
    expect(agentMock.mock.calls[0][0].effortCap).toBeUndefined();
    agentMock.mockClear();
    process.env.CHAT_LEAD_EFFORT_AB_DISABLED = '1';
    await runTurn({ mode: 'thinking', chatId: 'chat-ab-off' });
    expect(agentMock.mock.calls[0][0].effortCap).toBeUndefined();
    expect(persistedMeta()?.ux?.effortArm).toBeUndefined();
  });
});

describe('roster 2026-10-06 C-3 — role picks + telemetry at run time', () => {
  const OFF = { mode: 'off', acts: false, canary: false };
  const rolePick = (role: string, seat: string, spec: string) => ({ role, seat, spec, changed: spec !== seat, familyForced: false, reason: `${spec} over ${seat}`, expectedTtftMs: 10_000, seatUtility: 3, ranked: [] });
  beforeEach(() => {
    mockRolePickDecision.mockReset();
    mockRolePickDecision.mockImplementation(async () => OFF);
    mockResolveRolePicks.mockReset();
    mockResolveRolePicks.mockImplementation(async () => null);
    mockResolveRolePicksBounded.mockReset();
    mockResolveRolePicksBounded.mockImplementation(async () => null);
    agentMock.mockImplementation(async () => ({ finalText: 'A'.repeat(500) }));
    workerMock.mockImplementation(async () => ({ finalText: 'PEER-DRAFT', parts: [] }));
  });

  it('ACT (or a canary user) on a legacy verify escalation: a role-picked checker runs instead of the Double Checker seat', async () => {
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-rp-1' ? { id: 'orig-rp-1', chatId: 'chat-rp-1', metadata: { mode: 'single_thinking' } } : null);
    mockRolePickDecision.mockImplementation(async () => ({ mode: 'shadow', acts: true, canary: true }));
    mockResolveRolePicksBounded.mockImplementation(async (req: any) => ({ decision: { mode: 'shadow', acts: true, canary: true }, quick: null, checker: rolePick('checker', req.checker.seat, 'exampleorg:other-checker'), colleagues: [] }));
    await runTurn({ mode: 'thinking', chatId: 'chat-rp-1', escalation: { ofMessageId: 'orig-rp-1', rung: 'verify' }, userTurnAt: new Date() });
    expect(mockResolveRolePicksBounded).toHaveBeenCalledTimes(1);
    expect(mockResolveRolePicksBounded.mock.calls[0][0]).toMatchObject({ userId: 'u1', checker: { seat: expect.any(String) }, quick: null, colleagues: null });
    expect(checkerCalls().map(([i]: any[]) => i.model)).toEqual(['exampleorg:other-checker']);
  });

  it('a role-picked checker that fails on a legacy verify escalation is re-run on the SEAT (fail open)', async () => {
    mockPrisma.crossModelMessage.findUnique = jest.fn(async ({ where }: any) => where.id === 'orig-rp-2' ? { id: 'orig-rp-2', chatId: 'chat-rp-2', metadata: { mode: 'single_thinking' } } : null);
    mockRolePickDecision.mockImplementation(async () => ({ mode: 'act', acts: true, canary: false }));
    let seat = '';
    mockResolveRolePicksBounded.mockImplementation(async (req: any) => { seat = req.checker.seat; return { decision: { mode: 'act', acts: true, canary: false }, quick: null, checker: rolePick('checker', seat, 'exampleorg:other-checker'), colleagues: [] }; });
    workerMock.mockImplementation(async (i: any) => ({ finalText: i.model === 'exampleorg:other-checker' ? '' : 'PEER-DRAFT', parts: [] }));
    await runTurn({ mode: 'thinking', chatId: 'chat-rp-2', escalation: { ofMessageId: 'orig-rp-2', rung: 'verify' }, userTurnAt: new Date() }, 8000);
    const models = checkerCalls().map(([i]: any[]) => i.model);
    expect(models[0]).toBe('exampleorg:other-checker');
    expect(models).toContain(seat);
    const fb = mockRecordLoopMetric.mock.calls.map((c: any[]) => c[0]).find((r: any) => r.meta?.failedSeat === 'exampleorg:other-checker');
    expect(fb?.meta).toMatchObject({ seat: 'double_checker', fallbackModel: seat, rolePicked: true, customFallback: false });
  }, 15_000);

  it('SHADOW on a normal turn without Quick lane: no wasted rolePick ask for deprecated auto-checker', async () => {
    mockRolePickDecision.mockImplementation(async () => ({ mode: 'shadow', acts: false, canary: false }));
    await runTurn({ mode: 'thinking' });
    expect(mockResolveRolePicks).not.toHaveBeenCalled();
    expect(mockResolveRolePicksBounded).not.toHaveBeenCalled();
    expect(checkerCalls()).toHaveLength(0);
  });

  it('OFF (ROLE_PICK_DISABLED=1 / store off): nothing computed', async () => {
    await runTurn({ mode: 'thinking' });
    expect(mockResolveRolePicks).not.toHaveBeenCalled();
    expect(mockResolveRolePicksBounded).not.toHaveBeenCalled();
  });

  it('never on a machine turn', async () => {
    mockRolePickDecision.mockImplementation(async () => ({ mode: 'act', acts: true, canary: false }));
    await runTurn({ mode: 'thinking', machineWake: true, messageOrigin: 'schedule' });
    expect(mockRolePickDecision).not.toHaveBeenCalled();
    expect(mockResolveRolePicksBounded).not.toHaveBeenCalled();
  });

  it('council: launches ALL configured Checker models autonomously at t=0 directly from the Checker models pool (no legacy colleague rolePick override)', async () => {
    mockRolePickDecision.mockImplementation(async () => ({ mode: 'act', acts: true, canary: false }));
    agentMock.mockImplementationOnce(async (input: any) => {
      const collect = (input.extraTools || []).find((t: any) => t?.schema?.function?.name === 'collect_research_reports');
      if (collect) await collect.execute({});
      return { finalText: 'D'.repeat(500) };
    });
    await runTurn({ mode: 'deep_research', chatId: 'chat-role-council', userTurnAt: new Date() }, 8000);
    expect(mockResolveRolePicksBounded).not.toHaveBeenCalled();
    const ran = workerMock.mock.calls.map(([i]: any[]) => i.model);
    expect(ran).toEqual(expect.arrayContaining(['deepseek-flash', 'glm-5.3']));
  }, 15_000);

  it('ux_ttft carries the run\'s web-call count (the tool-aware evidence)', async () => {
    agentMock.mockImplementation(async () => ({ finalText: 'A'.repeat(500), parts: [{ type: 'tool_call', name: 'search_engine' }, { type: 'tool_call', name: 'scrape_as_markdown' }] }));
    await runTurn({ mode: 'thinking' });
    const ttft = mockRecordLoopMetric.mock.calls.map((c: any[]) => c[0]).find((r: any) => r.kind === 'ux_ttft');
    expect(ttft?.meta).toMatchObject({ webToolCalls: 2 });
  });
});
