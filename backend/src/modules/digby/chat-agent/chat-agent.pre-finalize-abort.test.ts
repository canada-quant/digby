/**
 * PRE-FINALIZE ABORT — the chat-agent call site (startDetachedChatRun's catch).
 *
 * The pure guard is pinned in pre-finalize-abort.test.ts; this file pins the
 * wiring end to end through a real detached run:
 *  - a run that THROWS before its finalize persists exactly ONE assistant row,
 *    a harness envelope in Digby's voice with no stack trace and no internal
 *    error text, and the original error is still logged unchanged;
 *  - a run that had already persisted an assistant row in its window gets NO
 *    second row (the duplicate guard);
 *  - a seat-config error carries the message the user already saw live;
 *  - a run that finalizes normally never reaches this path at all.
 * Harness copied from chat-agent.lane-board.2c203dac.test.ts.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// A STATEFUL message store: the duplicate guard counts what was actually
// written, so the pins below read the real transcript shape (rows by role and
// creation time), not a canned count.
const mockRows: Array<{ id: string; chatId: string; role: string; content: string; metadata?: any; createdAt: Date }> = [];
let mockRowSeq = 0;
const mockPrisma: any = {
  crossModelMessage: {
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `row-${++mockRowSeq}`, chatId: data.chatId, role: data.role, content: String(data.content ?? ''), metadata: data.metadata, createdAt: new Date() };
      mockRows.push(row);
      return row;
    }),
    count: jest.fn(async ({ where }: any) => {
      if (where?.role === 'assistant' && where?.createdAt?.gte instanceof Date) {
        return mockRows.filter((r) => r.chatId === where.chatId && r.role === 'assistant' && r.createdAt.getTime() >= where.createdAt.gte.getTime()).length;
      }
      return where?.OR ? 0 : 2;
    }),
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

import { startDetachedChatRun } from './chat-agent.service';
import { runCodingAgent } from '../coding/agent';
import { isRunActive, markRunShutdownInterrupted } from '../coding/live-runs';
import { SeatUnservableError } from '../coding/coding-model';
import { isHarnessErrorNote, RUN_ABORTED_NOTE } from '../coding/harness-error-notes';
import logger from '../../../utils/logger';

const BASE = { message: 'the question', mode: 'single_thinking' as const };

async function waitFor(pred: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise(r => setTimeout(r, 10));
  if (!pred()) throw new Error('timed out waiting for run events');
}
/** Let detached fire-and-forget work (the abort persist) settle. */
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 10)); };

const assistantRows = (chatId: string) => mockRows.filter((r) => r.chatId === chatId && r.role === 'assistant');
const abortMetricRows = () => mockRecordLoopMetric.mock.calls.map((c: any[]) => c[0]).filter((r: any) => r?.kind === 'pre_finalize_abort');

const PLAIN_ROW = { title: 'A proper existing title', isSupervisor: false, isProjectSupervisor: false, userId: 'u1', projectId: null };

async function runToEnd(chatId: string, extra: Record<string, unknown> = {}): Promise<void> {
  const key = await startDetachedChatRun({ ...BASE, userId: 'u1', chatId, sessionId: null, messageOrigin: 'user', ...extra } as any);
  expect(key).toBe(`chat:${chatId}`);
  await waitFor(() => (runCodingAgent as jest.Mock).mock.calls.length > 0);
  await waitFor(() => !isRunActive(`chat:${chatId}`));
  await settle();
}

beforeEach(() => {
  redisStore.clear();
  redisLists.clear();
  mockRows.length = 0;
  (runCodingAgent as jest.Mock).mockReset().mockImplementation(async () => ({ finalText: 'A'.repeat(500) }));
  mockPrisma.crossModelMessage.create.mockClear();
  mockRecordLoopMetric.mockClear();
  (logger.error as jest.Mock).mockClear();
  mockPrisma.crossModelChat.findUnique.mockImplementation(async () => PLAIN_ROW);
});

describe('pre-finalize abort — the detached-run call site', () => {
  it('a run that throws BEFORE finalize persists exactly ONE honest reply row, and the original error is still logged', async () => {
    (runCodingAgent as jest.Mock).mockImplementation(async () => { throw new Error('provider socket hung up at /srv/internal/stack.ts:42'); });
    await runToEnd('chat-abort-1');

    const rows = assistantRows('chat-abort-1');
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toBe(RUN_ABORTED_NOTE);
    expect(isHarnessErrorNote(rows[0].content)).toBe(true);
    expect(rows[0].metadata?.harnessNote).toBe('run_aborted');
    // No internal error text reaches the persisted reply.
    expect(rows[0].content).not.toMatch(/socket|stack|\/srv\//);
    // The original error is logged unchanged — the reply row never masks it.
    const logged = (logger.error as jest.Mock).mock.calls.map((c: any[]) => String(c[0]));
    expect(logged.some((l) => l.includes('provider socket hung up at /srv/internal/stack.ts:42'))).toBe(true);
    // Observability: one metric row with the outcome.
    expect(abortMetricRows()).toEqual([expect.objectContaining({ sessionId: 'chat-abort-1', meta: expect.objectContaining({ chatId: 'chat-abort-1', outcome: 'written' }) })]);
  });

  it('a run that already persisted an assistant row in its window gets NO second row', async () => {
    (runCodingAgent as jest.Mock).mockImplementation(async () => {
      // An intermediate persist inside the run window, then a throw — the
      // post-finalize-throw shape the guard exists for.
      await mockPrisma.crossModelMessage.create({ data: { chatId: 'chat-abort-2', role: 'assistant', content: 'the real answer' } });
      throw new Error('late step failed');
    });
    await runToEnd('chat-abort-2');

    const rows = assistantRows('chat-abort-2');
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toBe('the real answer');
    expect(abortMetricRows()).toEqual([expect.objectContaining({ meta: expect.objectContaining({ outcome: 'skipped-existing' }) })]);
  });

  it('an assistant row from BEFORE this run never suppresses the abort row', async () => {
    mockRows.push({ id: 'old-1', chatId: 'chat-abort-3', role: 'assistant', content: 'yesterday\'s answer', createdAt: new Date(Date.now() - 86_400_000) });
    (runCodingAgent as jest.Mock).mockImplementation(async () => { throw new Error('boom'); });
    await runToEnd('chat-abort-3');

    const rows = assistantRows('chat-abort-3');
    expect(rows.map((r) => r.content)).toEqual(['yesterday\'s answer', RUN_ABORTED_NOTE]);
  });

  it('a seat-config error carries the message the user already saw on the live stream', async () => {
    (runCodingAgent as jest.Mock).mockImplementation(async () => { throw new SeatUnservableError('The Digby seat has no model assigned. Ask an admin to assign one.'); });
    await runToEnd('chat-abort-4');

    const rows = assistantRows('chat-abort-4');
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toContain('The Digby seat has no model assigned.');
    expect(isHarnessErrorNote(rows[0].content)).toBe(true);
    expect(abortMetricRows()[0]?.meta).toEqual(expect.objectContaining({ outcome: 'written', seatUnservable: true }));
  });

  it('a machine-origin run stamps its origin on the abort row', async () => {
    (runCodingAgent as jest.Mock).mockImplementation(async () => { throw new Error('boom'); });
    await runToEnd('chat-abort-5', { messageOrigin: 'agent' });

    const rows = assistantRows('chat-abort-5');
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata?.origin).toBe('agent');
  });

  it('a machine wake with no message origin stamps NO synthetic origin (only the values row readers know)', async () => {
    (runCodingAgent as jest.Mock).mockImplementation(async () => { throw new Error('boom'); });
    await runToEnd('chat-abort-9', { messageOrigin: undefined, machineWake: true });

    const rows = assistantRows('chat-abort-9');
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata?.harnessNote).toBe('run_aborted');
    expect('origin' in (rows[0].metadata ?? {})).toBe(false);
  });

  it('a schedule wake stamps its real origin', async () => {
    (runCodingAgent as jest.Mock).mockImplementation(async () => { throw new Error('boom'); });
    await runToEnd('chat-abort-11', { messageOrigin: 'schedule', machineWake: true });
    expect(assistantRows('chat-abort-11')[0]?.metadata?.origin).toBe('schedule');
  });

  it('a run the deploy SIGTERM ritual requeued writes NO abort row when it throws on the way down', async () => {
    (runCodingAgent as jest.Mock).mockImplementation(async () => {
      // The ritual marked this run (its turn is requeued for the incoming
      // colour), then the process going away makes the run throw.
      markRunShutdownInterrupted('chat:chat-abort-10');
      throw new Error('The client is closed');
    });
    await runToEnd('chat-abort-10');

    expect(assistantRows('chat-abort-10')).toHaveLength(0);
    expect(abortMetricRows()).toEqual([expect.objectContaining({ meta: expect.objectContaining({ outcome: 'skipped-requeued' }) })]);
  });

  it('a ghost chat\'s abort row carries the ghost stamp like every other row of a ghost turn', async () => {
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ ...PLAIN_ROW, ghostMode: true }));
    (runCodingAgent as jest.Mock).mockImplementation(async () => { throw new Error('boom'); });
    await runToEnd('chat-abort-7');

    const rows = assistantRows('chat-abort-7');
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata?.ghost).toBe(true);
    expect(rows[0].metadata?.harnessNote).toBe('run_aborted');
  });

  it('a non-ghost chat\'s abort row carries no ghost stamp', async () => {
    (runCodingAgent as jest.Mock).mockImplementation(async () => { throw new Error('boom'); });
    await runToEnd('chat-abort-8');
    expect('ghost' in (assistantRows('chat-abort-8')[0]?.metadata ?? {})).toBe(false);
  });

  it('a run that finalizes normally never writes an abort row', async () => {
    await runToEnd('chat-abort-6');
    expect(assistantRows('chat-abort-6').some((r) => r.metadata?.harnessNote === 'run_aborted')).toBe(false);
    expect(abortMetricRows()).toHaveLength(0);
  });
});
