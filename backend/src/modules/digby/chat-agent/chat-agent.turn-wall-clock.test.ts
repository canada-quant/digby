/**
 * TURN-LEVEL WALL CLOCK — the chat-agent call site (runOrchestratorAttempt).
 *
 * The pure arithmetic is pinned in turn-wall-clock.test.ts; this file drives a
 * real detached turn through its retry ladder (empty-completion retry, then
 * the plain-text tool-call leak retries) with a FAKE clock: every lead attempt
 * "runs" for exactly the deadline it was handed. Pins:
 *  - the first attempt keeps its own profile deadline (the normal path is
 *    unchanged);
 *  - later attempts get only what is left of the turn, so the budget handed
 *    out across the whole ladder cannot exceed the turn cap plus ONE short
 *    grace turn; a rung after the grace starts no model call at all;
 *  - a clamped attempt records one chat_turn_wall_clock row;
 *  - the turn still ends through its normal finalize (an answer row, no
 *    abort row);
 *  - a supervisor chat's survey is exempt (its deadlines are never clamped).
 * Harness copied from chat-agent.lane-board.2c203dac.test.ts.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  crossModelMessage: {
    create: jest.fn(async () => ({})),
    count: jest.fn(async ({ where }: any) => (where?.OR ? 0 : 2)),
  },
  crossModelChat: {
    update: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUnique: jest.fn(async () => ({ title: 'A proper existing title' })),
  },
  pendingChatMessage: {
    findFirst: jest.fn(async () => null), delete: jest.fn(async () => ({})),
    count: jest.fn(async () => 0), create: jest.fn(async (a: any) => ({ id: 'pend-1', ...a.data })),
  },
  agentRun: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

// message-queue.service's origin stash imports config/redis (whose chain also
// reaches config/env → process.exit at import) — mock the boundary.
const redisStore = new Map<string, string>();
const redisLists = new Map<string, string[]>();
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(async (k: string, v: string, opts?: { NX?: boolean }) => {
      if (opts?.NX && redisStore.has(k)) return null;
      redisStore.set(k, v);
      return 'OK';
    }),
    del: jest.fn(async (k: string) => (redisStore.delete(k) || redisLists.delete(k)) ? 1 : 0),
    get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
    exists: jest.fn(async (k: string) => (redisStore.has(k) ? 1 : 0)),
    mGet: jest.fn(async (keys: string[]) => keys.map((k) => redisStore.get(k) ?? null)),
    rPush: jest.fn(async (k: string, v: string) => { const l = redisLists.get(k) ?? []; l.push(v); redisLists.set(k, l); return l.length; }),
    lTrim: jest.fn(async (k: string, start: number, stop: number) => { const l = redisLists.get(k); if (l) redisLists.set(k, l.slice(start < 0 ? Math.max(0, l.length + start) : start, stop < 0 ? l.length + stop + 1 : stop + 1)); return 'OK'; }),
    lRange: jest.fn(async (k: string) => redisLists.get(k) ?? []),
    expire: jest.fn(async () => 1),
    getClient: () => ({
      set: jest.fn(async (k: string, v: string) => { redisStore.set(k, v); return 'OK'; }),
      setNx: jest.fn(async (k: string, v: string) => (redisStore.has(k) ? 0 : (redisStore.set(k, v), 1))),
      get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
      del: jest.fn(async (k: string) => (redisStore.delete(k) || redisLists.delete(k)) ? 1 : 0),
      exists: jest.fn(async (k: string) => (redisStore.has(k) ? 1 : 0)),
      rPush: jest.fn(async (k: string, v: string) => { const l = redisLists.get(k) ?? []; l.push(v); redisLists.set(k, l); return l.length; }),
      lRange: jest.fn(async (k: string) => redisLists.get(k) ?? []),
      expire: jest.fn(async () => 1),
    }),
  },
}));

jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) { super(message); Object.setPrototypeOf(this, AppError.prototype); }
  },
}));

jest.mock('../coding/coding-model', () => ({
  __esModule: true,
  ...jest.requireActual('../coding/coding-model'),
  seatUnservableReason: jest.fn(async () => null),
}));

jest.mock('../coding/agent', () => ({
  runCodingAgent: jest.fn(async () => ({ finalText: 'A'.repeat(500) })),
  runChatWorker: jest.fn(async () => ({ finalText: '' })),
}));

const mockLatestHandoff: jest.Mock = jest.fn(async () => null);
jest.mock('../coding/deliverable-handoff', () => ({
  __esModule: true,
  ...jest.requireActual('../coding/deliverable-handoff'),
  latestDeliverableHandoff: (...a: any[]) => mockLatestHandoff(...a),
}));
jest.mock('../../crossmodel/mcp-search', () => ({ searchWithBrightData: jest.fn(async () => ''), SEARCH_UNAVAILABLE_NOTE: '[search unavailable]' }));
jest.mock('../../crossmodel/langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
const mockDecide: jest.Mock = jest.fn();
jest.mock('../platform/decision-gate', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/decision-gate'),
  decide: (...a: any[]) => mockDecide(...a),
}));
const mockRecordCheckerOutcome: jest.Mock = jest.fn();
jest.mock('./checker-route-gate', () => ({
  __esModule: true,
  ...jest.requireActual('./checker-route-gate'),
  recordCheckerRouteOutcome: (...a: any[]) => mockRecordCheckerOutcome(...a),
}));
jest.mock('../../crossmodel/context.service', () => ({ __esModule: true, default: { saveToSessionHistory: jest.fn(async () => {}) } }));
jest.mock('../../crossmodel/integrations/moonshot.integration', () => ({ __esModule: true, default: { generateTitle: jest.fn(async () => 'A Generated Title') } }));

const mockVerifySupervisorRunAsync = jest.fn();
const mockVerifyRunActionClaimsAsync = jest.fn();
const mockGuardMachineWakeFinalAnswer = jest.fn(async (...a: any[]) => ({ finalText: a[0].finalText, notice: '', struck: false, phantoms: [] as any[] }));
const mockFindUnreadProductionState: jest.Mock = jest.fn((): any[] => []);
jest.mock('../platform/action-verifier', () => ({
  __esModule: true,
  verifySupervisorRunAsync: (...a: any[]) => mockVerifySupervisorRunAsync(...a),
  verifyRunActionClaimsAsync: (...a: any[]) => mockVerifyRunActionClaimsAsync(...a),
  guardMachineWakeFinalAnswer: (...a: any[]) => mockGuardMachineWakeFinalAnswer(...a),
  findFutureObservedTimestamps: () => [],
  findUnreadProductionStateClaims: (...a: any[]) => mockFindUnreadProductionState(...a),
  PRODUCTION_STATE_STRIKE: 'production_state_unread',
  PRODUCTION_STATE_SEAM: 'machine_wake_production_state',
  isCitationClassClaim: (claim: any) =>
    claim?.fabricatedId === true || ['[evidence citation]', '[owner chat ref]', '[vanished artifact]'].some((tag) => String(claim?.detail ?? '').startsWith(tag)),
  claimAuditExcerpts: (phantoms: any[]) => (Array.isArray(phantoms) ? phantoms : []).slice(0, 4).map((p: any) => ({ kind: String(p?.kind ?? ''), detail: String(p?.detail ?? '').slice(0, 120), ...(p?.id ? { id: String(p.id).slice(0, 24) } : {}) })),
  toolResultTextsFromParts: (parts: any[]) => (Array.isArray(parts) ? parts : []).filter((p: any) => p && p.type === 'tool_result' && typeof p.result === 'string' && p.result).map((p: any) => p.result),
}));

const mockApplyClaimsBlockLane: jest.Mock = jest.fn((opts: any): any => ({
  finalText: opts.guarded.finalText, notes: opts.guarded.notes, verdict: opts.guarded.verdict,
  lane: { present: false, verified: [], unverified: [], coveredKinds: [] },
}));
jest.mock('../coding/run-evidence-guard', () => ({ __esModule: true, applyClaimsBlockLane: (...a: any[]) => mockApplyClaimsBlockLane(...a) }));

const mockGenerateOwnerBriefing = jest.fn(async (..._a: any[]): Promise<boolean> => true);
jest.mock('../../crossmodel/fleet/owner-briefing.service', () => ({ __esModule: true, OWNER_BRIEFING_KIND: 'owner_briefing', generateOwnerBriefing: (...a: any[]) => mockGenerateOwnerBriefing(...a) }));

const mockDescribeImage = jest.fn(async (..._a: any[]) => 'a described image');
jest.mock('../../crossmodel/image-describe', () => ({
  __esModule: true,
  describeImageWithVision: (...a: any[]) => mockDescribeImage(...a),
  VISION_UTILITY_MODEL: 'glm-5.3-flash',
  resolveVisionDescribeModel: async () => 'glm-5.3-flash',
}));

const mockEmitHookEventSafe = jest.fn(async (..._a: any[]) => {});
const mockClearHookDepth = jest.fn(async (..._a: any[]) => {});
const mockStampHookDepth = jest.fn(async (..._a: any[]) => {});
const mockOldestPendingHookAgeMs: jest.Mock = jest.fn(async () => 0);
const mockDrainHookEventsForTarget = jest.fn();
const mockHookBacklogStarving: jest.Mock = jest.fn(async () => false);
const mockDrainHookEventsForTargetNow: jest.Mock = jest.fn(async () => true);
const mockHooksFirstVerdict: jest.Mock = jest.fn(async () => ({ hooksFirst: false, reason: 'no_hooks', hookAgeMs: 0, queueHeadAgeMs: 0 }));
jest.mock('../platform/hooks.service', () => ({
  __esModule: true,
  emitHookEventSafe: (...a: any[]) => mockEmitHookEventSafe(...a),
  clearHookDepth: (...a: any[]) => mockClearHookDepth(...a),
  stampHookDepth: (...a: any[]) => mockStampHookDepth(...a),
  oldestPendingHookAgeMs: (...a: any[]) => mockOldestPendingHookAgeMs(...a),
  drainHookEventsForTarget: (...a: any[]) => mockDrainHookEventsForTarget(...a),
  hookBacklogStarving: (...a: any[]) => mockHookBacklogStarving(...a),
  drainHookEventsForTargetNow: (...a: any[]) => mockDrainHookEventsForTargetNow(...a),
  hooksFirstVerdict: (...a: any[]) => mockHooksFirstVerdict(...a),
}));

const mockOnSupervisorRunFinalized = jest.fn(async (_a?: any) => {});
jest.mock('../platform/supervisor-wake-ledger', () => ({
  __esModule: true,
  buildWakeLedgerBlock: jest.fn(async () => null),
  onSupervisorRunFinalized: (...a: any[]) => mockOnSupervisorRunFinalized(...a),
  materialGateForDrain: jest.fn(async () => null),
  ackMaterialGateDrain: jest.fn(async () => true),
  recordMaterialGateAgreement: jest.fn(),
  closeStashesForGateSkip: jest.fn(async () => {}),
}));
void mockOnSupervisorRunFinalized;

const mockRecordLoopMetric: jest.Mock = jest.fn();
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
    TURN_CONTINUATION: 'turn_continuation',
    SPAWN_TURN_END: 'spawn_turn_end',
    PRE_FINALIZE_ABORT: 'pre_finalize_abort',
    CHAT_TURN_WALL_CLOCK: 'chat_turn_wall_clock',
  },
}));

jest.mock('./chat-context', () => ({
  buildChatQueryContext: jest.fn(async () => ({
    queryMessage: 'the question',
    systemContext: '',
    conversationHistory: [{ role: 'user', content: 'earlier' }],
    projectId: null,
  })),
  persistAndEmitCanvases: jest.fn(async () => []),
}));

jest.mock('../platform/board-digest.service', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/board-digest.service'),
  buildLaneBoardBlock: jest.fn(async () => ''),
  buildBoardDigestBlock: jest.fn(async () => ''),
  buildProjectScheduleBlock: jest.fn(async () => ''),
}));

import { performance } from 'perf_hooks';
import { startDetachedChatRun } from './chat-agent.service';
import { runCodingAgent } from '../coding/agent';
import { isRunActive } from '../coding/live-runs';
import { CHAT_TURN_WALL_CLOCK_MS, EXHAUSTED_ATTEMPT_DEADLINE_MS } from './turn-wall-clock';

// The fake clock jumps minutes per attempt, so the wait helper reads a clock
// the fake never touches.
async function waitFor(pred: () => boolean, ms = 5000): Promise<void> {
  const t0 = performance.now();
  while (!pred() && performance.now() - t0 < ms) await new Promise(r => setTimeout(r, 10));
  if (!pred()) throw new Error('timed out waiting for run events');
}

const LEAKED = 'list_chats({"limit": 20})';
const PLAIN_ROW = { title: 'A proper existing title', isSupervisor: false, isProjectSupervisor: false, userId: 'u1', projectId: null };
const FLEET_SUP_ROW = { title: 'Fleet Supervisor', isSupervisor: true, isProjectSupervisor: false, userId: 'u1', projectId: null };

/** Deadlines each lead attempt was handed, in order. */
const deadlines = (): number[] => (runCodingAgent as jest.Mock).mock.calls.map((c: any[]) => c[0]?.profile?.runDeadlineMs);
const wallClockRows = () => mockRecordLoopMetric.mock.calls.map((c: any[]) => c[0]).filter((r: any) => r?.kind === 'chat_turn_wall_clock');
const assistantCreates = () => mockPrisma.crossModelMessage.create.mock.calls.map((c: any[]) => c[0]?.data).filter((d: any) => d?.role === 'assistant');

let skewMs = 0;
let nowSpy: jest.SpyInstance | null = null;
/** The (fake) clock at the moment each lead attempt started, in order. */
let attemptStarts: number[] = [];
/** Real milliseconds the harness itself spends between attempts — far below a second. */
const REAL_TIME_SLACK_MS = 5_000;

/**
 * A ladder: attempt 1 comes back EMPTY (no tools — the empty-completion retry
 * fires), every later attempt leaks a plain-text tool call (the leak retries
 * fire). Each attempt advances the fake clock by the deadline it was handed —
 * the worst case, a rung that spends its whole budget.
 */
function installLadder(): void {
  let n = 0;
  (runCodingAgent as jest.Mock).mockReset().mockImplementation(async (input: any) => {
    n += 1;
    attemptStarts.push(Date.now());
    const d = Number(input?.profile?.runDeadlineMs);
    if (Number.isFinite(d)) skewMs += d;
    return n === 1 ? { finalText: '', parts: [] } : { finalText: LEAKED, parts: [{ type: 'text', text: LEAKED }] };
  });
}

async function runTurn(chatId: string): Promise<void> {
  const key = await startDetachedChatRun({ message: 'the question', mode: 'thinking', userId: 'u1', chatId, sessionId: null, messageOrigin: 'user' } as any);
  expect(key).toBe(`chat:${chatId}`);
  await waitFor(() => (runCodingAgent as jest.Mock).mock.calls.length > 0);
  await waitFor(() => !isRunActive(`chat:${chatId}`));
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 10));
}

beforeEach(() => {
  redisStore.clear();
  redisLists.clear();
  skewMs = 0;
  attemptStarts = [];
  const realNow = Date.now.bind(Date);
  nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skewMs);
  installLadder();
  mockPrisma.crossModelMessage.create.mockClear();
  mockRecordLoopMetric.mockClear();
  mockPrisma.crossModelChat.findUnique.mockImplementation(async () => PLAIN_ROW);
});
afterEach(() => { nowSpy?.mockRestore(); nowSpy = null; });

describe('turn wall clock — the retry ladder shares ONE budget', () => {
  it('the first attempt keeps its own deadline; the ladder cannot exceed the turn cap', async () => {
    await runTurn('chat-clock-1');

    const ds = deadlines();
    // The ladder ran: first attempt + empty retry + the one grace leak retry; the
    // second leak retry was REFUSED (no model call) — see the next test.
    expect(ds.length).toBeGreaterThanOrEqual(3);
    const own = ds[0];
    expect(own).toBeGreaterThan(0);
    expect(own).toBeLessThanOrEqual(CHAT_TURN_WALL_CLOCK_MS);
    // Without the turn clock every rung restarted the full profile deadline.
    expect(ds.length * own).toBeGreaterThan(CHAT_TURN_WALL_CLOCK_MS + ds.length * EXHAUSTED_ATTEMPT_DEADLINE_MS);

    // No attempt is ever handed more than its own profile deadline.
    for (const d of ds) expect(d).toBeLessThanOrEqual(own);
    // THE BOUND, per rung: an attempt that starts while the turn still has budget must
    // finish its budget by the turn's cap; one that starts with the clock already spent
    // gets only the short grace turn.
    const t0 = attemptStarts[0];
    expect(attemptStarts).toHaveLength(ds.length);
    let graceRungs = 0;
    ds.forEach((d, i) => {
      const startedAt = attemptStarts[i] - t0;
      if (startedAt >= CHAT_TURN_WALL_CLOCK_MS - REAL_TIME_SLACK_MS) {
        graceRungs += 1;
        expect(d).toBeLessThanOrEqual(EXHAUSTED_ATTEMPT_DEADLINE_MS);
      } else {
        expect(startedAt + d).toBeLessThanOrEqual(CHAT_TURN_WALL_CLOCK_MS + REAL_TIME_SLACK_MS);
      }
    });
    // …and so, over the whole ladder: the turn cap plus ONE grace turn.
    expect(graceRungs).toBeLessThanOrEqual(1);
    const total = ds.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(CHAT_TURN_WALL_CLOCK_MS + EXHAUSTED_ATTEMPT_DEADLINE_MS + REAL_TIME_SLACK_MS);
    // At least one rung was cut by the turn clock — the fix engaged.
    expect(ds.some((d) => d < own)).toBe(true);
  });

  it('after the turn\'s ONE grace attempt, a further rung starts NO model call (refused, recorded, wrap-up line)', async () => {
    await runTurn('chat-clock-grace');

    const ds = deadlines();
    // first attempt (480 s) + empty retry (the 420 s left) + ONE grace leak retry (60 s);
    // the second leak retry would have been a second 60 s grace — it is refused instead.
    expect(ds).toHaveLength(3);
    // (the real milliseconds the harness spends between attempts come off the remainder)
    expect(ds[1]).toBeLessThanOrEqual(CHAT_TURN_WALL_CLOCK_MS - ds[0]);
    expect(ds[1]).toBeGreaterThan(CHAT_TURN_WALL_CLOCK_MS - ds[0] - REAL_TIME_SLACK_MS);
    expect(ds[2]).toBe(EXHAUSTED_ATTEMPT_DEADLINE_MS);
    const refused = wallClockRows().filter((r: any) => r.meta.refused === true);
    expect(refused).toHaveLength(1);
    expect(refused[0].meta.attempt).toBe(4);
    expect(wallClockRows().filter((r: any) => r.meta.grace === true)).toHaveLength(1);
  });

  it('a clamped attempt records one chat_turn_wall_clock row; the first attempt records none', async () => {
    await runTurn('chat-clock-2');

    const ds = deadlines();
    const rows = wallClockRows().filter((r: any) => r.meta.refused !== true);
    const clampedCount = ds.filter((d) => d < ds[0]).length;
    expect(rows.length).toBe(clampedCount);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r: any) => r.meta.attempt > 1)).toBe(true);
    expect(rows[0]).toEqual(expect.objectContaining({
      value: expect.any(Number),
      unit: 'ms',
      meta: expect.objectContaining({ chatId: 'chat-clock-2', turnCapMs: CHAT_TURN_WALL_CLOCK_MS, profileDeadlineMs: ds[0] }),
    }));
  });

  it('a spent budget still ends the turn through its normal finalize — an answer row, never an abort row', async () => {
    await runTurn('chat-clock-3');

    const rows = assistantCreates();
    expect(rows.length).toBe(1);
    expect(rows[0].metadata?.harnessNote).toBeUndefined();
  });

  it('a supervisor chat is exempt: its survey deadline is never clamped by the turn clock', async () => {
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => FLEET_SUP_ROW);
    await runTurn('chat-clock-sup');

    const ds = deadlines();
    expect(ds.length).toBeGreaterThanOrEqual(2);
    // The supervisor survey is longer than the whole turn cap; the clock would have cut attempt 1.
    expect(ds[0]).toBeGreaterThan(CHAT_TURN_WALL_CLOCK_MS);
    for (const d of ds) expect(d).toBe(ds[0]);
    expect(wallClockRows()).toHaveLength(0);
  });
});
