/**
 * Wave 10C chat-agent.service wiring replays:
 *   Defect 1 — Quick→Lead escalation same-model profile upgrade (`5ea2abaa`):
 *     When Quick runs on the same model spec as `seatOrchestrator`
 *     (`gateway-primary:fast-model-a`) and Quick hits `web_cap_exhausted`,
 *     escalation MUST upgrade in-place onto `gateway-primary:fast-model-a` with
 *     Lead's full thinking/uncapped profile instead of rejecting
 *     `seatOrchestrator === orchestratorModel` and falling through to
 *     `orchestratorCustomFallback`. Only when `seatOrchestrator` is unservable
 *     may it fall through to custom fallback.
 *   Defect 2 — Pre-model harness `leadRequestAtMs` concurrency:
 *     - `seatUnservableReason(seatOrchestrator)`, `turnPlanCanaryIncludes`, and
 *       `laneDepthFor` kick off concurrently with `buildChatQueryContext` (not
 *       serially after it resolves).
 *     - `quickWebCapDecision` overlaps `rolePickDecision` on Quick turns.
 *     - Non-critical pre-model `prisma.crossModelChat.update` is non-blocking
 *       (a pending update does not stall `runCodingAgent` from starting).
 */

const mockComputePlanTimeoutMs = 50;
const mockCrossCheckLateWaitMs = 50;

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  crossModelMessage: {
    create: jest.fn(async () => ({})),
    count: jest.fn(async ({ where }: any) => (where?.OR ? 0 : 2)),
    findMany: jest.fn(async () => []),
    findFirst: jest.fn(async () => null),
    findUnique: jest.fn(async () => null),
    update: jest.fn(async (q: any) => q),
  },
  crossModelChat: {
    update: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUnique: jest.fn(async () => ({ title: 'A proper existing title' })),
  },
  pendingChatMessage: {
    findFirst: jest.fn(async () => null),
    delete: jest.fn(async () => ({})),
    count: jest.fn(async () => 0),
    create: jest.fn(async (a: any) => ({ id: 'pend-1', ...a.data })),
  },
  agentRun: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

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
    get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
    del: jest.fn(async (k: string) => (redisStore.delete(k) || redisLists.delete(k) ? 1 : 0)),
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

jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));

const mockResolveRoleModelForRun: jest.Mock = jest.fn(async (_role: string, fallback: string) => fallback);
const mockResolveRoleFallbackForRun: jest.Mock = jest.fn(async () => '');
const mockResolveProviderForRun: jest.Mock = jest.fn(async (spec: string) => ({
  model: spec,
  spec,
  label: 'test-provider',
  url: 'https://llm.example.test/v1/chat/completions',
  baseUrl: 'https://llm.example.test/v1',
  apiKey: 'placeholder-test-credential',
  extra: { thinking: { type: 'disabled' } },
}));
const mockSeatUnservableReason: jest.Mock = jest.fn(async () => null);
const mockRunModelTurn: jest.Mock = jest.fn();

jest.mock('../coding/coding-model', () => ({
  __esModule: true,
  ...jest.requireActual('../coding/coding-model'),
  resolveRoleModelForRun: (...a: any[]) => mockResolveRoleModelForRun(...a),
  resolveRoleFallbackForRun: (...a: any[]) => mockResolveRoleFallbackForRun(...a),
  seatUnservableReason: (...a: any[]) => mockSeatUnservableReason(...a),
  resolveProviderForRun: (...a: any[]) => mockResolveProviderForRun(...a),
  runModelTurn: (...a: any[]) => mockRunModelTurn(...a),
}));

jest.mock('../coding/agent', () => ({
  runCodingAgent: jest.fn(async () => ({ finalText: 'A'.repeat(200), parts: [] })),
  runChatWorker: jest.fn(async () => ({ finalText: '', parts: [] })),
}));
jest.mock('../mcp-search', () => ({
  searchWithBrightData: jest.fn(async () => ''),
  SEARCH_UNAVAILABLE_NOTE: '[search unavailable]',
}));
jest.mock('../langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('../platform/decision-gate', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/decision-gate'),
  decide: jest.fn(),
}));
jest.mock('./checker-route-gate', () => ({
  __esModule: true,
  ...jest.requireActual('./checker-route-gate'),
  recordCheckerRouteOutcome: jest.fn(),
}));
jest.mock('../context.service', () => ({
  __esModule: true,
  default: { saveToSessionHistory: jest.fn(async () => {}) },
}));
jest.mock('../integrations/moonshot.integration', () => ({
  __esModule: true,
  default: { generateTitle: jest.fn(async () => 'A Generated Title') },
}));
jest.mock('../platform/action-verifier', () => ({
  __esModule: true,
  verifySupervisorRunAsync: jest.fn(),
  verifyRunActionClaimsAsync: jest.fn(),
  guardMachineWakeFinalAnswer: jest.fn(async (a: any) => ({ finalText: a.finalText, notice: '', struck: false, phantoms: [] })),
  findFutureObservedTimestamps: () => [],
  isCitationClassClaim: () => false,
  toolResultTextsFromParts: () => [],
}));
jest.mock('../coding/run-evidence-guard', () => ({
  __esModule: true,
  applyClaimsBlockLane: jest.fn((opts: any) => ({
    finalText: opts.guarded.finalText,
    notes: opts.guarded.notes,
    verdict: opts.guarded.verdict,
    lane: { present: false, verified: [], unverified: [], coveredKinds: [] },
  })),
}));
jest.mock('../fleet/owner-briefing.service', () => ({
  __esModule: true,
  OWNER_BRIEFING_KIND: 'owner_briefing',
  generateOwnerBriefing: jest.fn(async () => true),
}));
jest.mock('../image-describe', () => ({
  __esModule: true,
  describeImageWithVision: jest.fn(async () => 'a described image'),
  VISION_UTILITY_MODEL: 'glm-5.3-flash',
  resolveVisionDescribeModel: async () => 'glm-5.3-flash',
}));
jest.mock('../platform/hooks.service', () => ({
  __esModule: true,
  emitHookEventSafe: jest.fn(async () => {}),
  clearHookDepth: jest.fn(async () => {}),
  stampHookDepth: jest.fn(async () => {}),
  HOOK_STARVATION_MS: 5 * 60 * 1000,
  oldestPendingHookAgeMs: jest.fn(async () => 0),
  drainHookEventsForTarget: jest.fn(),
  hookBacklogStarving: jest.fn(async () => false),
  hooksFirstVerdict: jest.fn(async () => ({ hooksFirst: false, reason: 'no_hooks', hookAgeMs: 0, queueHeadAgeMs: 0 })),
  drainHookEventsForTargetNow: jest.fn(async () => true),
  unparkHookEventsForTarget: jest.fn(async () => 0),
}));
jest.mock('../coding/schedule.service', () => ({
  __esModule: true,
  createSchedule: jest.fn(async (input: any) => ({ ok: true, schedule: { id: 'sched-1', kind: input?.kind, prompt: input?.prompt } })),
}));

const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  recordLoopMetrics: jest.fn(),
  recordRunSpend: jest.fn(),
  LOOP_METRIC_KINDS: {
    GUARD_STRIKE: 'guard_strike',
    GUARD_MISS: 'guard_miss',
    QUEUE_FAIRNESS_PREEMPT: 'queue_fairness_preempt',
    FINALIZE_HOOKS_FIRST: 'finalize_hooks_first',
    CHAT_SEARCH_USAGE: 'chat_search_usage',
    CHAT_PLATFORM_USAGE: 'chat_platform_usage',
    SUPERVISOR_DEFERRAL_UNARMED: 'supervisor_deferral_unarmed',
    DEPLOY_RETIRE_NUDGE: 'deploy_retire_nudge',
    COMPUTE_POLICY: 'compute_policy',
    UX_TTFT: 'ux_ttft',
    UX_BEACON: 'ux_beacon',
    QUICK_LANE_DEAD_END: 'quick_lane_dead_end',
    QUICK_LANE_NO_THINK: 'quick_lane_no_think',
  },
}));

jest.mock('../platform/compute-policy-gate', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/compute-policy-gate'),
  decideComputePlan: jest.fn(async (i: any) => jest.requireActual('../platform/compute-policy-gate').presetPlan(i.requestedMode)),
  decideDraftsAgree: jest.fn(async () => ({ agree: null, p: null, mode: 'off' })),
  decideRevisionMaterial: jest.fn(async () => ({ material: true, changed: [], source: 'fallback' })),
  computePolicyTimeoutMs: () => mockComputePlanTimeoutMs,
}));
jest.mock('../coding/agent-profiles', () => ({
  __esModule: true,
  ...jest.requireActual('../coding/agent-profiles'),
  CROSS_CHECK_LATE_WAIT_MS: mockCrossCheckLateWaitMs,
}));

const mockTurnPlan: jest.Mock = jest.fn(async () => null);
const mockCanary: jest.Mock = jest.fn(async () => false);
jest.mock('../platform/turn-plan', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/turn-plan'),
  decideTurnPlan: (...a: any[]) => mockTurnPlan(...a),
  turnPlanCanaryIncludes: (...a: any[]) => mockCanary(...a),
}));

const mockRolePickDecision: jest.Mock = jest.fn(async () => ({ mode: 'off', acts: false, canary: false }));
const mockQuickWebCapDecision: jest.Mock = jest.fn(async () => ({ mode: 'off', acts: false, canary: false }));
jest.mock('../platform/roster-policy', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/roster-policy'),
  rolePickDecision: (...a: any[]) => mockRolePickDecision(...a),
  quickWebCapDecision: (...a: any[]) => mockQuickWebCapDecision(...a),
}));
jest.mock('../platform/role-pick', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/role-pick'),
  resolveRolePicks: jest.fn(async () => null),
  resolveRolePicksBounded: jest.fn(async () => null),
}));

const LANE_OFF = {
  acts: { checker: false, research: false, failOpen: false, checkedLead: false, quickLead: false, interim: false },
  canary: false,
  modes: { checker: 'shadow', research: 'shadow', failOpen: 'shadow', checkedLead: 'off', quickLead: 'off', interim: 'off' },
  checkedLeadVariant: 'inject',
};
const mockLaneAccess: jest.Mock = jest.fn(async () => LANE_OFF);
jest.mock('../platform/lane-depth', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/lane-depth'),
  laneDepthFor: (...a: any[]) => mockLaneAccess(...a),
  laneCheckerModelFor: jest.fn(async (_lead: string, seat: string) => ({ spec: seat, why: 'follows seat' })),
  checkedLeadPickFor: jest.fn(async () => ({ decision: { lead: null, checker: null, why: 'off', wouldLead: null }, acts: false })),
  interimPickFor: jest.fn(async () => ({ decision: { interimModel: null, wouldInterim: null, why: 'off' }, acts: false })),
}));
jest.mock('./late-crosscheck', () => ({
  __esModule: true,
  ...jest.requireActual('./late-crosscheck'),
  runLateCrossCheck: jest.fn(async () => ({ outcome: 'no_draft' })),
}));
jest.mock('../platform/account-tools', () => ({
  __esModule: true,
  executeAccountTool: jest.fn(async () => '{"ok":true}'),
}));
jest.mock('./machine-caps', () => ({
  __esModule: true,
  readMachineCaps: jest.fn(async () => ({ dailyFirings: { used: 0, cap: 480 }, spendCapUsdPerDay: null })),
}));
jest.mock('./compute-policy-labels', () => ({
  __esModule: true,
  ...jest.requireActual('./compute-policy-labels'),
  labelDraftsAgree: jest.fn(() => true),
  labelComputePolicyFacts: jest.fn(() => true),
}));
jest.mock('./compute-policy-label-hooks', () => ({
  __esModule: true,
  labelReaskForChat: jest.fn(async () => 'labelled'),
  labelThumbsForMessage: jest.fn(async () => 'labelled'),
}));

const mockBuildChatQueryContext: jest.Mock = jest.fn(async () => ({
  queryMessage: 'How do I know when it is fully charged?',
  rawMessage: 'How do I know when it is fully charged?',
  systemContext: '',
  conversationHistory: [{ role: 'user', content: 'earlier' }],
  projectId: null,
}));
jest.mock('./chat-context', () => ({
  buildChatQueryContext: (...a: any[]) => mockBuildChatQueryContext(...a),
  persistAndEmitCanvases: jest.fn(async () => []),
}));

import { startDetachedChatRun } from './chat-agent.service';
import { runCodingAgent } from '../coding/agent';
import { isRunActive, subscribeRun } from '../coding/live-runs';

const agentMock = runCodingAgent as jest.Mock;
const BASE = { message: "How do I know when it's fully charged?", mode: 'single_thinking' as const };

async function waitFor(pred: () => boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10));
  if (!pred()) throw new Error('timed out waiting for condition');
}

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

const quickPlanAct = (quickLead: string) => ({
  lane: 'quick',
  act: true,
  mode: 'act',
  reason: 'lane quick',
  decisionId: 'tp-w10c',
  backend: 'test',
  cls: {
    lane: 'quick',
    laneProbs: { quick: 0.9, standard: 0.05, checked: 0.03, research: 0.02 },
    laneConfidence: 0.9,
    laneAveraged: true,
    needsLiveWeb: 0.8,
    stakes: 0.05,
    contested: 0.02,
    multiStep: 0.1,
    breadth: 1,
    followUp: null,
  },
  roster: { lead: quickLead, leadPool: 'quick', checker: null, colleagues: [], reason: 'lane quick' },
  stash: { id: 'tp-w10c', purpose: 'turn_plan', mode: 'act', backend: 'test', answers: {}, decidedAt: 'x' },
});

beforeEach(() => {
  redisStore.clear();
  redisLists.clear();
  jest.clearAllMocks();

  mockResolveRoleModelForRun.mockImplementation(async (role: string, fallback: string) => {
    if (role === 'chat_orchestrator') return 'gateway-primary:fast-model-a';
    return fallback;
  });
  mockResolveRoleFallbackForRun.mockImplementation(async (role: string) => {
    if (role === 'chat_orchestrator') return 'gateway-backup:fast-model-b';
    return '';
  });
  mockResolveProviderForRun.mockImplementation(async (spec: string) => ({
    model: spec.includes(':') ? spec.split(':')[1] : spec,
    spec,
    label: spec.includes(':') ? spec.split(':')[0] : 'builtin',
    url: 'https://llm.example.test/v1/chat/completions',
    baseUrl: 'https://llm.example.test/v1',
    apiKey: 'placeholder-test-credential',
    extra: { thinking: { type: 'disabled' } },
  }));
  mockSeatUnservableReason.mockImplementation(async () => null);
  mockCanary.mockImplementation(async () => false);
  mockTurnPlan.mockImplementation(async () => null);
  mockLaneAccess.mockImplementation(async () => LANE_OFF);
  mockRolePickDecision.mockImplementation(async () => ({ mode: 'off', acts: false, canary: false }));
  mockQuickWebCapDecision.mockImplementation(async () => ({ mode: 'off', acts: false, canary: false }));
  mockBuildChatQueryContext.mockImplementation(async () => ({
    queryMessage: BASE.message,
    rawMessage: BASE.message,
    systemContext: '',
    conversationHistory: [{ role: 'user', content: 'earlier' }],
    projectId: null,
  }));
  mockPrisma.crossModelMessage.create.mockImplementation(async (q: any) => ({ id: q?.data?.id ?? 'row-x', createdAt: new Date(), ...q.data }));
  mockPrisma.crossModelChat.update.mockImplementation(async () => ({}));
  mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'A proper existing title' }));
  agentMock.mockImplementation(async () => ({ finalText: 'Normal answer', parts: [] }));
});

describe('Wave 10C Defect 1 — Quick→Lead escalation same-model profile upgrade (5ea2abaa)', () => {
  it('upgrades in-place on seatOrchestrator (gateway-primary:fast-model-a) when quickModel === seatOrchestrator, instead of falling through to custom fallback', async () => {
    mockCanary.mockImplementation(async () => true);
    mockTurnPlan.mockImplementation(async () => quickPlanAct('gateway-primary:fast-model-a'));
    mockQuickWebCapDecision.mockImplementation(async () => ({ mode: 'act', acts: true, canary: false }));

    agentMock
      .mockImplementationOnce(async () => ({
        finalText: 'Let me check quickly — hit search cap.',
        parts: [{ type: 'tool_call', name: 'search_engine', args: { query: 'charger LED indicator' } }],
        webCapRefused: 1,
        modelErrored: false,
      }))
      .mockImplementationOnce(async () => ({
        finalText: 'The indicator LED turns solid green when charging reaches 100%.',
        parts: [{ type: 'tool_call', name: 'search_engine', args: { query: 'charger manual solid green' } }],
        modelErrored: false,
      }));

    const key = await startDetachedChatRun({ ...BASE, userId: 'u1', chatId: 'chat-5ea2abaa', sessionId: null });
    expect(key).toBeTruthy();
    const events: Array<{ type: string; data: any }> = [];
    subscribeRun(key!, (e) => events.push(e));
    await waitFor(() => events.some((e) => e.type === 'complete' || e.type === 'error'));
    await waitFor(() => !isRunActive(key!));

    expect(agentMock).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = agentMock.mock.calls.map((c) => c[0]);

    // First attempt: Quick lane on gateway-primary:fast-model-a (fastSeat + webToolCaps)
    expect(firstCall.model).toBe('gateway-primary:fast-model-a');
    expect(firstCall.fastSeat).toBe(true);
    expect(firstCall.webToolCaps).toBeDefined();
    expect(firstCall.seatRole).toBe('chat_quick');

    // Second attempt (escalated): MUST stay on gateway-primary:fast-model-a
    // with Lead's full thinking profile (fastSeat cleared, webToolCaps cleared, seatRole chat_orchestrator)
    // and NEVER fall through to gateway-backup:fast-model-b!
    expect(secondCall.model).toBe('gateway-primary:fast-model-a');
    expect(secondCall.model).not.toBe('gateway-backup:fast-model-b');
    expect(secondCall.fastSeat).toBeUndefined();
    expect(secondCall.webToolCaps).toBeUndefined();
    expect(secondCall.seatRole).toBe('chat_orchestrator');
    expect(secondCall.profile?.maxSteps).toBeGreaterThan(firstCall.profile?.maxSteps ?? 0);

    const deadEndRow = mockRecordLoopMetric.mock.calls.find((c) => c[0]?.kind === 'quick_lane_dead_end')?.[0];
    expect(deadEndRow?.meta).toMatchObject({
      model: 'gateway-primary:fast-model-a',
      reason: 'web_cap_exhausted',
      escalated: true,
      escalationTarget: 'gateway-primary:fast-model-a',
      sameModelUpgrade: true,
    });
  });

  it('falls through to orchestratorCustomFallback when seatOrchestrator becomes unservable at escalation time', async () => {
    mockCanary.mockImplementation(async () => true);
    mockTurnPlan.mockImplementation(async () => quickPlanAct('gateway-primary:fast-model-a'));
    mockQuickWebCapDecision.mockImplementation(async () => ({ mode: 'act', acts: true, canary: false }));

    let primaryDown = false;
    mockSeatUnservableReason.mockImplementation(async (spec: string) =>
      primaryDown && spec === 'gateway-primary:fast-model-a' ? 'endpoint disabled' : null,
    );

    agentMock
      .mockImplementationOnce(async () => {
        primaryDown = true;
        return {
          finalText: 'Could not verify on quick pass.',
          parts: [{ type: 'tool_call', name: 'search_engine', args: { query: 'q' } }],
          webCapRefused: 1,
          modelErrored: false,
        };
      })
      .mockImplementationOnce(async () => ({
        finalText: 'Verified complete answer via custom fallback.',
        parts: [],
        modelErrored: false,
      }));

    const key = await startDetachedChatRun({ ...BASE, userId: 'u1', chatId: 'chat-5ea2abaa-fb', sessionId: null });
    const events: Array<{ type: string; data: any }> = [];
    subscribeRun(key!, (e) => events.push(e));
    await waitFor(() => events.some((e) => e.type === 'complete' || e.type === 'error'));
    await waitFor(() => !isRunActive(key!));

    expect(agentMock).toHaveBeenCalledTimes(2);
    expect(agentMock.mock.calls[1][0].model).toBe('gateway-backup:fast-model-b');
  });
});

describe('Wave 10C Defect 2 — Pre-model harness concurrency & non-blocking chat bump', () => {
  it('starts seatUnservableReason(seatOrchestrator), turnPlanCanaryIncludes, and laneDepthFor concurrently with buildChatQueryContext', async () => {
    const ctxGate = deferred<any>();
    mockBuildChatQueryContext.mockImplementationOnce(() => ctxGate.promise);

    const key = await startDetachedChatRun({ ...BASE, userId: 'u1', chatId: 'chat-w10c-overlap', sessionId: null });
    expect(key).toBeTruthy();
    const events: Array<{ type: string; data: any }> = [];
    subscribeRun(key!, (e) => events.push(e));

    await waitFor(() => mockBuildChatQueryContext.mock.calls.length === 1);
    await waitFor(() => mockCanary.mock.calls.length === 1 && mockLaneAccess.mock.calls.length === 1 && mockSeatUnservableReason.mock.calls.length >= 1);

    // ALL THREE pre-model checks MUST have started BEFORE buildChatQueryContext settled!
    expect(mockCanary).toHaveBeenCalledWith('u1');
    expect(mockLaneAccess).toHaveBeenCalledWith('u1');
    expect(mockSeatUnservableReason).toHaveBeenCalledWith('gateway-primary:fast-model-a', 'u1');
    expect(agentMock).not.toHaveBeenCalled();

    ctxGate.resolve({
      queryMessage: BASE.message,
      rawMessage: BASE.message,
      systemContext: '',
      conversationHistory: [{ role: 'user', content: 'earlier' }],
      projectId: null,
    });

    await waitFor(() => events.some((e) => e.type === 'complete' || e.type === 'error'));
    await waitFor(() => !isRunActive(key!));
    expect(agentMock).toHaveBeenCalledTimes(1);
  });

  it('overlaps quickWebCapDecision with rolePickDecision on Quick turns', async () => {
    mockCanary.mockImplementation(async () => true);
    mockTurnPlan.mockImplementation(async () => quickPlanAct('gateway-primary:quick-model'));

    const rolePickGate = deferred<any>();
    mockRolePickDecision.mockImplementationOnce(() => rolePickGate.promise);

    const key = await startDetachedChatRun({ ...BASE, userId: 'u1', chatId: 'chat-w10c-webcap', sessionId: null });
    const events: Array<{ type: string; data: any }> = [];
    subscribeRun(key!, (e) => events.push(e));

    await waitFor(() => mockRolePickDecision.mock.calls.length === 1);
    await waitFor(() => mockQuickWebCapDecision.mock.calls.length === 1);

    // quickWebCapDecision MUST already be initiated while rolePickDecision is still pending!
    expect(mockQuickWebCapDecision).toHaveBeenCalledWith('u1');

    rolePickGate.resolve({ mode: 'off', acts: false, canary: false });

    await waitFor(() => events.some((e) => e.type === 'complete' || e.type === 'error'));
    await waitFor(() => !isRunActive(key!));
  });

  it('does not block Lead runCodingAgent on a slow pre-model crossModelChat.update', async () => {
    const updateGate = deferred<any>();
    mockPrisma.crossModelChat.update.mockImplementationOnce(() => updateGate.promise);

    const key = await startDetachedChatRun({ ...BASE, userId: 'u1', chatId: 'chat-w10c-noblock', sessionId: null });
    const events: Array<{ type: string; data: any }> = [];
    subscribeRun(key!, (e) => events.push(e));

    // runCodingAgent MUST be called even though the pre-model crossModelChat.update has NOT resolved yet!
    await waitFor(() => agentMock.mock.calls.length === 1);
    expect(mockPrisma.crossModelChat.update).toHaveBeenCalled();

    updateGate.resolve({});
    await waitFor(() => events.some((e) => e.type === 'complete' || e.type === 'error'));
    await waitFor(() => !isRunActive(key!));
  });
});
