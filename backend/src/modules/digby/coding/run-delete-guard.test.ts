/**
 * Deleting a chat / session / project with a LIVE run cancels the run first,
 * and the executor treats the post-delete foreign-key failure as a terminal
 * cancel.
 *
 * The hole: `agent_runs` cascades from `chat_coding_state`, so a delete removed
 * the run row while a worker's executor was still running it. The executor kept
 * calling tools (commits, pushes, messages) for a chat that no longer existed,
 * every durable event append failed the agent_events → agent_runs foreign key
 * (each logged at error level), and only the heartbeat zombie guard's next
 * 2.5-minute beat stopped it.
 *
 * Pinned here:
 *   1. EXECUTOR (run-executor.ts, through the REAL executor with the
 *      claim-shaped harness the other run-executor suites use): an append
 *      failing that foreign key is counted once, logged at WARN (never an
 *      error carrying the FK string), releases the run (cancel flag + the
 *      zombie_run_stopped metric), and every later append is skipped. Any
 *      OTHER append failure keeps the error-level surfacing.
 *   2. PREDICATE (run-state.isRunParentFkViolation): matches only that
 *      constraint.
 *   3. GUARD (run-delete-guard.ts, the REAL module over a mocked prisma and
 *      the in-memory cancel channel): requests the Stop-button cancel, waits a
 *      bounded TOTAL time, never throws, never blocks the delete.
 *   4. CALL SITES (source pins): every delete path calls the guard before its
 *      rows go. Behaviour at each path is pinned in its own suite
 *      (crossmodel.service.test.ts, platform/platform.service.test.ts,
 *      coding-data.service.test.ts, coding.controller.delete-guard.test.ts).
 */


jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// ── Redis: in-memory stand-in (the cancel channel writes here). ──
const mockStore = new Map<string, string>();
const mockLists = new Map<string, string[]>();
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(async (k: string, v: string, opts?: any) => {
      if (opts?.NX && mockStore.has(k)) return null;
      mockStore.set(k, v);
      return 'OK';
    }),
    get: jest.fn(async (k: string) => mockStore.get(k) ?? null),
    del: jest.fn(async (k: string) => { mockStore.delete(k); return 1; }),
    exists: jest.fn(async (k: string) => (mockStore.has(k) ? 1 : 0)),
    expire: jest.fn(async () => true),
    incr: jest.fn(async (k: string) => {
      const n = (parseInt(mockStore.get(k) ?? '0', 10) || 0) + 1;
      mockStore.set(k, String(n));
      return n;
    }),
    rPush: jest.fn(async (k: string, v: string) => {
      const l = mockLists.get(k) ?? [];
      l.push(v);
      mockLists.set(k, l);
      return l.length;
    }),
    lPop: jest.fn(async (k: string) => {
      const l = mockLists.get(k) ?? [];
      const v = l.shift();
      if (l.length) mockLists.set(k, l); else mockLists.delete(k);
      return v ?? null;
    }),
    lTrim: jest.fn(async () => 'OK'),
  },
}));

const mockPrisma: any = {
  codingMessage: {
    create: jest.fn(async () => ({ id: 'msg-new' })),
    update: jest.fn(async () => ({})),
    count: jest.fn(async () => 1),
    findMany: jest.fn(async () => []),
  },
  crossModelChat: { findUnique: jest.fn(async () => ({ userId: 'u1' })) },
  agentRun: { update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })), count: jest.fn(async () => 0), findUnique: jest.fn(async (): Promise<any> => ({ status: 'running' })), findMany: jest.fn(async (): Promise<any[]> => []) },
  agentEvent: { create: jest.fn(async () => ({})), aggregate: jest.fn(async () => ({ _max: { seq: 0 } })) },
  chatSchedule: {
    update: jest.fn(async () => ({})),
    findUnique: jest.fn(async (): Promise<any> => ({ enabled: true })),
    count: jest.fn(async (): Promise<number> => 0),
    findMany: jest.fn(async (): Promise<any[]> => []),
  },
  $executeRaw: jest.fn(async () => 1),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockGenerateTitle: jest.Mock = jest.fn(async () => 'Generated Title');
jest.mock('../../crossmodel/integrations/moonshot.integration', () => ({
  __esModule: true,
  default: { generateTitle: (...args: any[]) => mockGenerateTitle(...args) },
}));

const mockRunCodingAgent: jest.Mock = jest.fn();
jest.mock('./agent', () => ({ runCodingAgent: (...args: any[]) => mockRunCodingAgent(...args) }));

const mockRecoverStrandedSteers: jest.Mock = jest.fn(async () => false);
jest.mock('./steer-recovery', () => ({
  __esModule: true,
  recoverStrandedSteers: (...a: any[]) => mockRecoverStrandedSteers(a[0]),
}));

const mockReattachWorktree: jest.Mock = jest.fn(async () => '/tmp/wt-reattached');
const mockIsUsableWorktree: jest.Mock = jest.fn(async () => true);
const mockIsWorkspaceVolumeOwner: jest.Mock = jest.fn(async () => true);
const mockEnsureBlankWorktree: jest.Mock = jest.fn(async () => '/tmp/wt-blank-new');
const mockSnapshotWorktreeGitState: jest.Mock = jest.fn(async (): Promise<any> => ({ branch: 'digby/x', wip: 'wipsha1' }));
jest.mock('./workspace.service', () => ({
  reattachWorktree: (...args: any[]) => mockReattachWorktree(...args),
  isUsableWorktree: (...args: any[]) => mockIsUsableWorktree(...args),
  snapshotWorktreeGitState: (...args: any[]) => mockSnapshotWorktreeGitState(...args),
  ensureBlankWorktree: (...args: any[]) => mockEnsureBlankWorktree(...args),
  repoMirrorPath: (id: string) => `/repos/${id}.git`,
  isWorkspaceVolumeOwner: (...args: any[]) => mockIsWorkspaceVolumeOwner(...args),
}));
jest.mock('./scaffolding.service', () => ({ ensureProjectDocs: jest.fn(async () => ({})) }));
jest.mock('../../crossmodel/github/token-manager', () => ({ getValidToken: jest.fn(async () => 'tok') }));
jest.mock('fs/promises', () => ({ access: jest.fn(async () => undefined), stat: jest.fn(async () => undefined) }));
const mockEnsureProvisioned: jest.Mock = jest.fn(async () => '/repos/p1.git');
jest.mock('./project-workspace.service', () => ({
  __esModule: true,
  ensureProvisioned: (...a: any[]) => mockEnsureProvisioned(...a),
}));

const mockEmitHookEventSafe: jest.Mock = jest.fn(async () => {});
const mockClearHookDepth: jest.Mock = jest.fn(async () => {});
const mockEmitHookEvent: jest.Mock = jest.fn(async () => {});
jest.mock('../platform/hooks.service', () => ({
  __esModule: true,
  emitHookEvent: (...a: any[]) => mockEmitHookEvent(...a),
  emitHookEventSafe: (...a: any[]) => mockEmitHookEventSafe(...a),
  clearHookDepth: (...a: any[]) => mockClearHookDepth(...a),
}));

const mockWriteRunJournalEntryAsync: jest.Mock = jest.fn();
const mockWriteGuardVerdictEntryAsync: jest.Mock = jest.fn();
const mockWriteAttemptsExhaustedEntryAsync: jest.Mock = jest.fn();
const mockWriteProbeMissEntryAsync: jest.Mock = jest.fn();
jest.mock('./run-journal.service', () => ({
  __esModule: true,
  writeRunJournalEntryAsync: (...args: any[]) => mockWriteRunJournalEntryAsync(...args),
  writeGuardVerdictEntryAsync: (...args: any[]) => mockWriteGuardVerdictEntryAsync(...args),
  writeAttemptsExhaustedEntryAsync: (...a: any[]) => mockWriteAttemptsExhaustedEntryAsync(...a),
  writeProbeMissEntryAsync: (...a: any[]) => mockWriteProbeMissEntryAsync(...a),
}));

const mockUpdateCodingMemoryAsync: jest.Mock = jest.fn();
jest.mock('./coding-memory.service', () => ({
  __esModule: true,
  updateCodingMemoryAsync: (...a: any[]) => mockUpdateCodingMemoryAsync(...a),
}));

const mockMarkPlanGuardStrike: jest.Mock = jest.fn(async () => {});
const mockClearPlanGuardStrike: jest.Mock = jest.fn(async () => {});
const mockGetPlan: jest.Mock = jest.fn(async (): Promise<any> => null);
const mockGetPlanStrict: jest.Mock = jest.fn(async (): Promise<any> => { throw new Error('store-less suite'); });
jest.mock('./plan.service', () => ({
  __esModule: true,
  ...jest.requireActual('./plan.service'),
  markPlanGuardStrike: (...a: any[]) => mockMarkPlanGuardStrike(...a),
  clearPlanGuardStrike: (...a: any[]) => mockClearPlanGuardStrike(...a),
  getPlan: (...a: any[]) => mockGetPlan(...a),
  getPlanStrict: (...a: any[]) => mockGetPlanStrict(...a),
}));

const mockQueueContinuationRun: jest.Mock = jest.fn(async (): Promise<any> => ({ ok: true, runId: 'cont-1' }));
const mockHasQueuedContinuationRun: jest.Mock = jest.fn(async () => false);
const mockCreateScheduleFallback: jest.Mock = jest.fn(async (): Promise<any> => ({ ok: true, schedule: { intervalSec: 900 } }));
jest.mock('./schedule.service', () => ({
  __esModule: true,
  ...jest.requireActual('./schedule.service'),
  queueContinuationRun: (...a: any[]) => mockQueueContinuationRun(...a),
  hasQueuedContinuationRun: (...a: any[]) => mockHasQueuedContinuationRun(...a),
  createSchedule: (...a: any[]) => mockCreateScheduleFallback(...a),
}));

const mockGetRunReceipts: jest.Mock = jest.fn(async () => []);
const mockGetRecentChatReceipts: jest.Mock = jest.fn(async () => []);
jest.mock('./run-receipts.service', () => ({
  __esModule: true,
  getRunReceipts: (...a: any[]) => mockGetRunReceipts(...a),
  getRecentChatReceipts: (...a: any[]) => mockGetRecentChatReceipts(...a),
  getRunReceiptsStrict: (...a: any[]) => mockGetRunReceipts(...a),
  getRecentChatReceiptsStrict: (...a: any[]) => mockGetRecentChatReceipts(...a),
}));

const mockFileFeedbackTicket: jest.Mock = jest.fn(async () => ({ deduped: false, ticket: { id: 't-1' } }));
jest.mock('../../crossmodel/feedback/feedback.service', () => ({
  __esModule: true,
  fileFeedbackTicket: (...a: any[]) => mockFileFeedbackTicket(...a),
}));

const mockFileStreakInvestigation: jest.Mock = jest.fn(async () => {});
const mockConsumeBreakerLaneNotice: jest.Mock = jest.fn(async () => null);
jest.mock('./reflection', () => ({
  __esModule: true,
  fileStreakInvestigation: (...a: any[]) => mockFileStreakInvestigation(...a),
  consultCrossCheckerOnStreak: jest.fn(async () => null),
  consumeBreakerLaneNotice: (...a: any[]) => mockConsumeBreakerLaneNotice(...a),
}));

const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: {
    GUARD_STRIKE: 'guard_strike', GUARD_MISS: 'guard_miss', SCHEDULE_CONTINUATION_SKIP: 'schedule_continuation_skip',
    CONTINUATION_SUPPRESSED: 'continuation_suppressed',
    TRANSIENT_RESUME: 'transient_resume',
    WAKE_DELIVERED: 'wake_delivered', WAKE_CAPPED: 'wake_capped', WAKE_PARKED: 'wake_parked',
    CODING_RETRIEVAL_USAGE: 'coding_retrieval_usage', CODING_RETRIEVAL_HITS: 'coding_retrieval_hits',
    CODING_MEMORY_INJECTED: 'coding_memory_injected',
    DEGENERATE_FINAL: 'degenerate_final',
    BLANK_PROVISION_DEFERRED: 'blank_provision_deferred', BLANK_PROVISION_SELFHEAL: 'blank_provision_selfheal',
    LOCAL_MIRROR_SELFHEAL: 'local_mirror_selfheal',
    // The tap's terminal release reuses the heartbeat zombie guard's kind (seam-distinguished).
    ZOMBIE_RUN_STOPPED: 'zombie_run_stopped',
    LEASE_HEARTBEAT_FAILED: 'lease_heartbeat_failed',
  },
}));

const mockSearchMemory: jest.Mock = jest.fn(async (): Promise<any[]> => []);
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  searchMemory: (...a: any[]) => mockSearchMemory(...a),
}));

const mockBuildOwnerDirectives: jest.Mock = jest.fn(async (): Promise<any> => ({ block: '', shown: [], hidden: 0 }));
const mockRecordOwnerDirectiveDelivered: jest.Mock = jest.fn();
jest.mock('../platform/owner-directive-fanout', () => ({
  __esModule: true,
  buildOwnerDirectivesInForceBlock: (...a: any[]) => mockBuildOwnerDirectives(...a),
  recordOwnerDirectiveDelivered: (...a: any[]) => mockRecordOwnerDirectiveDelivered(...a),
}));

const mockUpdateContextAsync: jest.Mock = jest.fn();
jest.mock('../../crossmodel/langgraph/memory.graph', () => ({
  __esModule: true,
  updateContextAsync: (...a: any[]) => mockUpdateContextAsync(...a),
  getProjectSettings: jest.fn(async () => ({ crossProjectMemory: true })),
}));

const mockApplyCompletionClaimGuard: jest.Mock = jest.fn();
jest.mock('./run-evidence-guard', () => ({
  __esModule: true,
  ...jest.requireActual('./run-evidence-guard'),
  applyCompletionClaimGuard: (...a: any[]) => mockApplyCompletionClaimGuard(...a),
}));

const mockGetSessionForUser: jest.Mock = jest.fn();
const mockUpdateSessionState: jest.Mock = jest.fn(async () => {});
const mockTouchChat: jest.Mock = jest.fn(async () => {});
const mockProjectCodingModel: jest.Mock = jest.fn(async () => null);
const mockResolveOneCodingPick: jest.Mock = jest.fn(async () => null);
const mockAppendCodingMessage: jest.Mock = jest.fn(async () => ({ id: 'msg-new' }));
const mockUpdateCodingMessage: jest.Mock = jest.fn(async () => ({}));
const mockListRecentCodingTranscript: jest.Mock = jest.fn(async () => []);
const mockCountCodingTranscriptMessages: jest.Mock = jest.fn(async () => 1);
const mockGetCodingSessionTitle: jest.Mock = jest.fn(async () => 'A proper existing title');
const mockGetFirstUserCodingMessage: jest.Mock = jest.fn(async () => null);
const mockGetCodingSessionTitleSource: jest.Mock = jest.fn(async () => null);
const mockResolveRoleModelForRun: jest.Mock = jest.fn(async (_role: string, _fallback: string) => 'kimi');
jest.mock('./coding-model', () => ({
  __esModule: true,
  resolveRoleModelForRun: (...args: any[]) => mockResolveRoleModelForRun(...args),
}));
jest.mock('./coding-data.service', () => ({
  __esModule: true,
  getSessionForUser: (...args: any[]) => mockGetSessionForUser(...args),
  updateSessionState: (...args: any[]) => mockUpdateSessionState(...args),
  touchChat: (...args: any[]) => mockTouchChat(...args),
  projectCodingModel: (...args: any[]) => mockProjectCodingModel(...args),
  resolveOneCodingPick: (...args: any[]) => mockResolveOneCodingPick(...args),
  appendCodingMessage: (...args: any[]) => mockAppendCodingMessage(...args),
  updateCodingMessage: (...args: any[]) => mockUpdateCodingMessage(...args),
  listRecentCodingTranscript: (...args: any[]) => mockListRecentCodingTranscript(...args),
  countCodingTranscriptMessages: (...args: any[]) => mockCountCodingTranscriptMessages(...args),
  getCodingSessionTitle: (...args: any[]) => mockGetCodingSessionTitle(...args),
  getFirstUserCodingMessage: (...args: any[]) => mockGetFirstUserCodingMessage(...args),
  getCodingSessionTitleSource: (...args: any[]) => mockGetCodingSessionTitleSource(...args),
}));

const mockStageAndDescribe: jest.Mock = jest.fn(async () => ({ staged: [], note: '' }));
const mockStageFilesAndDescribe: jest.Mock = jest.fn(async () => ({ staged: [], note: '' }));
jest.mock('./attachments.service', () => ({
  __esModule: true,
  stageAndDescribe: (...a: any[]) => mockStageAndDescribe(...a),
  stageFilesAndDescribe: (...a: any[]) => mockStageFilesAndDescribe(...a),
}));

const mockFiringStartsNewWork: jest.Mock = jest.fn(async (): Promise<any> => ({ newWork: false, todoIds: [] }));
const mockPromoteLaneTodos: jest.Mock = jest.fn(async (): Promise<string[]> => []);
const mockMaybeStartNextLaneTodo: jest.Mock = jest.fn(async (): Promise<string> => 'no_todo');
const mockCloseLaneTodosOnPlanComplete: jest.Mock = jest.fn(async (): Promise<string> => 'no_plan');
jest.mock('./lane-todos', () => ({
  __esModule: true,
  firingStartsNewWork: (...a: any[]) => mockFiringStartsNewWork(...a),
  machineFiringNewWorkDisabled: () => process.env.MACHINE_FIRING_NEW_WORK_DISABLED === '1',
  promoteLaneTodosAtRunStart: (...a: any[]) => mockPromoteLaneTodos(...a),
  maybeStartNextLaneTodo: (...a: any[]) => mockMaybeStartNextLaneTodo(...a),
  closeLaneTodosOnPlanComplete: (...a: any[]) => mockCloseLaneTodosOnPlanComplete(...a),
}));

const mockRunDeliverableHandoffSafe: jest.Mock = jest.fn(async (): Promise<any> => null);
jest.mock('./deliverable-handoff', () => ({
  __esModule: true,
  ...jest.requireActual('./deliverable-handoff'),
  runDeliverableHandoffSafe: (...a: any[]) => mockRunDeliverableHandoffSafe(...a),
}));

const mockUnpushedAtRunEnd: jest.Mock = jest.fn(async (): Promise<any> => ({ line: null, state: null }));
jest.mock('./unpushed-commits', () => ({
  __esModule: true,
  unpushedCommitsAtRunEnd: (...a: any[]) => mockUnpushedAtRunEnd(...a),
}));


import { executeClaimedRun } from './run-executor';
import { isRunParentFkViolation } from './run-state';
import { cancelActiveRunsBeforeChatDelete } from './run-delete-guard';
import type { ClaimedRun } from './run-claim';
import * as fs from 'fs';
import * as path from 'path';
import logger from '../../../utils/logger';

const crossmodelSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'crossmodel', 'crossmodel.service.ts'), 'utf8');
const platformSrc = fs.readFileSync(path.join(__dirname, '..', 'platform', 'platform.service.ts'), 'utf8');
const codingDataSrc = fs.readFileSync(path.join(__dirname, 'coding-data.service.ts'), 'utf8');
const codingControllerSrc = fs.readFileSync(path.join(__dirname, 'coding.controller.ts'), 'utf8');

const makeClaim = (over: Partial<ClaimedRun> = {}): ClaimedRun => ({
  id: 'run1',
  sessionId: 's1',
  preStatus: 'queued',
  checkpoint: null,
  input: { message: 'build it', userId: 'u1' },
  attempts: 1,
  inputConsumed: false,
  lastError: null,
  ...over,
});

const SESSION: any = {
  id: 's1', projectId: 'p1', userId: 'u1', title: 't', branch: 'digby/x', baseBranch: 'main',
  worktreePath: '/tmp/wt', permissionMode: 'auto', model: 'kimi', status: 'running',
  errorMessage: null, createdAt: new Date(), updatedAt: new Date(),
  project: {
    id: 'p1', userId: 'u1', name: 'proj', repoUrl: 'https://github.com/o/r', defaultBranch: 'main',
    provider: 'github', githubLabel: null, folderId: null, createdAt: new Date(), updatedAt: new Date(),
  },
};

/** The Prisma 7 + pg adapter shape of the post-delete append failure (P2003). */
const RUN_FK_ERROR = Object.assign(
  new Error('\nInvalid `prisma.agentEvent.create()` invocation:\n\n\nForeign key constraint violated on the constraint: `agent_events_runId_fkey`'),
  { code: 'P2003', meta: { modelName: 'AgentEvent', driverAdapterError: { cause: { kind: 'ForeignKeyConstraintViolation', constraint: { index: 'agent_events_runId_fkey' } } } } },
);

const flushMicrotasks = () => new Promise((r) => setImmediate(r));

/** The agentRun.update call that finalized the row (terminal status + finishedAt). */
const finalizeCall = () =>
  mockPrisma.agentRun.update.mock.calls.find((c: any[]) => c[0]?.data?.finishedAt instanceof Date);

/** A guard-shaped agentRun.findMany: the first read reports `active`, settle reads report `stillLive()`. */
function mockActiveRuns(active: Array<{ sessionId: string; status: string }>, stillLive: () => string[]) {
  mockPrisma.agentRun.findMany.mockImplementation(async (args: any) => {
    if (args?.select?.status) return active.filter((r) => (args.where?.sessionId?.in ?? []).includes(r.sessionId));
    const live = new Set(stillLive());
    return (args?.where?.sessionId?.in ?? []).filter((id: string) => live.has(id)).map((sessionId: string) => ({ sessionId }));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  mockLists.clear();
  mockGetSessionForUser.mockResolvedValue(SESSION);
  mockRunCodingAgent.mockResolvedValue({ finalText: 'done', parts: [{ type: 'text', text: 'done' }] });
  mockApplyCompletionClaimGuard.mockImplementation(async (opts: any) => ({ finalText: opts.finalText, notes: [] }));
  mockGetRunReceipts.mockResolvedValue([]);
  mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running' });
  mockPrisma.agentRun.findMany.mockResolvedValue([]);
  mockPrisma.agentEvent.aggregate.mockResolvedValue({ _max: { seq: 0 } });
  mockPrisma.agentEvent.create.mockResolvedValue({});
  mockPrisma.agentRun.count.mockResolvedValue(0);
});

describe('1. executor: the run-parent foreign-key failure is a TERMINAL cancel', () => {
  it('the post-delete shape: counted, logged at WARN (never an error with the FK string), the run is cancelled, and later appends are SKIPPED', async () => {
    mockPrisma.agentEvent.create.mockRejectedValue(RUN_FK_ERROR);
    let cancelledDuringRun: boolean | null = null;
    mockRunCodingAgent.mockImplementationOnce(async (input: any) => {
      const { pushRunEvent } = jest.requireActual('./live-runs');
      await flushMicrotasks(); // the init append's rejection lands
      cancelledDuringRun = input.isCancelled?.() === true;
      pushRunEvent('s1', 'progress', { message: 'still working 1' });
      pushRunEvent('s1', 'progress', { message: 'still working 2' });
      pushRunEvent('s1', 'progress', { message: 'still working 3' });
      return { finalText: 'done', parts: [{ type: 'text', text: 'done' }] };
    });

    await executeClaimedRun(makeClaim());
    await flushMicrotasks();
    await flushMicrotasks();

    // The agent loop sees the cancel (it stops dispatching tools).
    expect(cancelledDuringRun).toBe(true);
    // The first failure flips the tap terminal: nothing after it is appended.
    expect(mockPrisma.agentEvent.create.mock.calls.length).toBe(1);
    for (const c of (logger.error as jest.Mock).mock.calls) {
      expect(String(c[0])).not.toContain('agent_events_runId_fkey');
      expect(String(c[0])).not.toContain('Foreign key constraint violated');
    }
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('lost its agent_runs row mid-run'));
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('dropped'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ended after its agent_runs row was deleted mid-run'));
    // A cancelled run, not a completed one.
    expect(finalizeCall()?.[0].data.status).toBe('cancelled');
  });

  it('a NON-FK append failure (unique collision) keeps the error-level surfacing and the run still completes', async () => {
    mockPrisma.agentEvent.create.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed on the fields: (`runId`,`seq`)'), { code: 'P2002' }));

    await executeClaimedRun(makeClaim());
    await flushMicrotasks();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('agent_events append failed for run run1'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('dropped 1 agent_events append(s)'));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('lost its agent_runs row mid-run'));
    expect(finalizeCall()?.[0].data.status).toBe('completed');
  });

  it('a DIFFERENT foreign key failing on the append is not mistaken for the post-delete shape', async () => {
    mockPrisma.agentEvent.create.mockRejectedValueOnce(Object.assign(
      new Error('Invalid `prisma.agentEvent.create()` invocation:\n\nForeign key constraint violated on the constraint: `generated_files_userId_fkey`'),
      { code: 'P2003' },
    ));

    await executeClaimedRun(makeClaim());
    await flushMicrotasks();

    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('lost its agent_runs row mid-run'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('agent_events append failed for run run1'));
    expect(finalizeCall()?.[0].data.status).toBe('completed');
  });

  it('the release is recorded with the heartbeat zombie guard\'s vocabulary: zombie_run_stopped, seam event_append_fk', async () => {
    mockPrisma.agentEvent.create.mockRejectedValue(RUN_FK_ERROR);

    await executeClaimedRun(makeClaim());
    await flushMicrotasks();
    await flushMicrotasks();

    const zombie = mockRecordLoopMetric.mock.calls.filter((c: any[]) => c[0]?.kind === 'zombie_run_stopped');
    expect(zombie).toHaveLength(1);
    expect(zombie[0][0].meta).toMatchObject({ reason: 'run_row_gone', action: 'cancel', seam: 'event_append_fk' });
    expect(zombie[0][0].runId).toBe('run1');
    expect(zombie[0][0].sessionId).toBe('s1');
  });
});

describe('2. predicate: run-state.isRunParentFkViolation', () => {
  it('matches the Prisma 7 P2003 shape (message and structured cause)', () => {
    expect(isRunParentFkViolation(RUN_FK_ERROR)).toBe(true);
    expect(isRunParentFkViolation({ code: 'P2003', message: 'x', meta: { driverAdapterError: { cause: { kind: 'ForeignKeyConstraintViolation', constraint: { index: 'agent_events_runId_fkey' } } } } })).toBe(true);
  });

  it('matches a raw Postgres message carrying the constraint name', () => {
    expect(isRunParentFkViolation(new Error('insert or update on table "agent_events" violates foreign key constraint "agent_events_runId_fkey"'))).toBe(true);
  });

  it('does NOT match a different foreign key — even on an agentEvent call', () => {
    expect(isRunParentFkViolation(Object.assign(new Error('Foreign key constraint violated on the constraint: `generated_files_userId_fkey`'), { code: 'P2003' }))).toBe(false);
    expect(isRunParentFkViolation(Object.assign(new Error('Invalid `prisma.agentEvent.create()` invocation: Foreign key constraint violated on the constraint: `other_runId_fkey`'), { code: 'P2003' }))).toBe(false);
    expect(isRunParentFkViolation(new Error('violates foreign key constraint "xagent_events_runId_fkey2"'))).toBe(false);
  });

  it('does NOT match transient or unrelated errors', () => {
    expect(isRunParentFkViolation(new Error('Connection terminated unexpectedly'))).toBe(false);
    expect(isRunParentFkViolation(Object.assign(new Error('Unique constraint failed on the fields (runId, seq)'), { code: 'P2002' }))).toBe(false);
    expect(isRunParentFkViolation(null)).toBe(false);
    expect(isRunParentFkViolation(undefined)).toBe(false);
    expect(isRunParentFkViolation('agent_events_runId_fkey')).toBe(false); // not an error object
  });
});

describe('3. guard: run-delete-guard.cancelActiveRunsBeforeChatDelete', () => {
  it('requests the Stop-button cancel and waits (bounded) for a RUNNING row to leave queued/running', async () => {
    let polls = 0;
    mockActiveRuns([{ sessionId: 's1', status: 'running' }], () => (++polls <= 1 ? ['s1'] : []));

    const res = await cancelActiveRunsBeforeChatDelete(['s1']);

    expect(res).toEqual({ activeRuns: 1, settled: true });
    expect(mockStore.get('coding:session:cancel:s1')).toBe('1'); // the key the executor's 2 s poll takes
    expect(polls).toBeGreaterThanOrEqual(2); // it actually waited for the settle
  });

  it('a session with NO active run: no cancel key, immediate return, settled', async () => {
    mockActiveRuns([], () => []);
    const res = await cancelActiveRunsBeforeChatDelete(['s1']);
    expect(res).toEqual({ activeRuns: 0, settled: true });
    expect(mockStore.get('coding:session:cancel:s1')).toBeUndefined();
  });

  it('only sessions with a live run are asked to cancel', async () => {
    mockActiveRuns([{ sessionId: 's2', status: 'running' }], () => []);
    const res = await cancelActiveRunsBeforeChatDelete(['s1', 's2', 's3']);
    expect(res).toEqual({ activeRuns: 1, settled: true });
    expect(mockStore.get('coding:session:cancel:s2')).toBe('1');
    expect(mockStore.has('coding:session:cancel:s1')).toBe(false);
    expect(mockStore.has('coding:session:cancel:s3')).toBe(false);
  });

  it('runs that never settle: the wait is bounded in TOTAL (not per session), honest settled:false, never throws', async () => {
    mockActiveRuns([{ sessionId: 's1', status: 'running' }, { sessionId: 's2', status: 'running' }], () => ['s1', 's2']);

    const t0 = Date.now();
    const res = await cancelActiveRunsBeforeChatDelete(['s1', 's2']);
    const elapsed = Date.now() - t0;

    expect(res).toEqual({ activeRuns: 2, settled: false });
    expect(mockStore.get('coding:session:cancel:s1')).toBe('1');
    expect(mockStore.get('coding:session:cancel:s2')).toBe('1');
    expect(elapsed).toBeGreaterThanOrEqual(4_900);
    expect(elapsed).toBeLessThan(7_000); // one 5 s window for both sessions, not 5 s each
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('still have an active run row after the cancel wait'));
  }, 20_000);

  it('a QUEUED-only row (no executor yet) waits the short floor', async () => {
    mockActiveRuns([{ sessionId: 's1', status: 'queued' }], () => ['s1']);
    const t0 = Date.now();
    const res = await cancelActiveRunsBeforeChatDelete(['s1']);
    expect(Date.now() - t0).toBeLessThan(2_500);
    expect(res).toEqual({ activeRuns: 1, settled: false });
    expect(mockStore.get('coding:session:cancel:s1')).toBe('1');
  });

  it('a failed active-run lookup still requests the cancel (an unreadable row is not proof of absence)', async () => {
    let first = true;
    mockPrisma.agentRun.findMany.mockImplementation(async () => {
      if (first) { first = false; throw new Error('db hiccup'); }
      return [];
    });

    const res = await cancelActiveRunsBeforeChatDelete(['s1']);

    expect(res).toEqual({ activeRuns: 0, settled: true });
    expect(mockStore.get('coding:session:cancel:s1')).toBe('1');
  });

  it('a broken cancel channel never throws — the caller deletes anyway', async () => {
    mockActiveRuns([{ sessionId: 's1', status: 'running' }], () => []);
    const redis = jest.requireMock('../../../config/redis').default;
    redis.set.mockImplementationOnce(async () => { throw new Error('redis down'); });
    await expect(cancelActiveRunsBeforeChatDelete(['s1'])).resolves.toEqual({ activeRuns: 1, settled: true });
  });

  it('an empty / malformed id list is a no-op', async () => {
    await expect(cancelActiveRunsBeforeChatDelete([])).resolves.toEqual({ activeRuns: 0, settled: true });
    await expect(cancelActiveRunsBeforeChatDelete(['', undefined as unknown as string])).resolves.toEqual({ activeRuns: 0, settled: true });
    expect(mockPrisma.agentRun.findMany).not.toHaveBeenCalled();
  });
});

describe('4. every delete path calls the guard before its rows go (source pins)', () => {
  it('crossmodel.service deleteChat: guard before the coding-state cleanup and the satellite delete', () => {
    const guardAt = crossmodelSrc.indexOf('cancelActiveRunsBeforeChatDelete([chatId])');
    const cleanupAt = crossmodelSrc.indexOf('stopSessionContainer(chatId)');
    const satelliteAt = crossmodelSrc.indexOf('chatCodingState.delete({ where: { id: chatId } })');
    expect(guardAt).toBeGreaterThan(-1);
    expect(cleanupAt).toBeGreaterThan(guardAt);
    expect(satelliteAt).toBeGreaterThan(guardAt);
  });

  it('platform.service deleteProject: guard before the coding-states cleanup loop and deleteMany', () => {
    const guardAt = platformSrc.indexOf('cancelActiveRunsBeforeChatDelete(codingStates.map');
    const cleanupAt = platformSrc.indexOf('stopSessionContainer(st.id)');
    const deleteAt = platformSrc.indexOf('chatCodingState.deleteMany({ where: { projectId } })');
    expect(guardAt).toBeGreaterThan(-1);
    expect(cleanupAt).toBeGreaterThan(guardAt);
    expect(deleteAt).toBeGreaterThan(guardAt);
  });

  it('coding.controller deleteProject: guard before the container / worktree cleanup', () => {
    const fnAt = codingControllerSrc.indexOf('async deleteProject(');
    const guardAt = codingControllerSrc.indexOf('cancelActiveRunsBeforeChatDelete(guardedSessionIds)', fnAt);
    const cleanupAt = codingControllerSrc.indexOf('stopSessionContainer(st.id)', fnAt);
    expect(guardAt).toBeGreaterThan(fnAt);
    expect(cleanupAt).toBeGreaterThan(guardAt);
  });

  it('coding-data.service deleteCodingProjectData: guard after the states read, before the transaction', () => {
    const fnAt = codingDataSrc.indexOf('export async function deleteCodingProjectData(');
    const statesAt = codingDataSrc.indexOf('findMany({ where: { projectId }, select: { id: true } })', fnAt);
    const guardAt = codingDataSrc.indexOf('cancelActiveRunsBeforeChatDelete(toGuard)', fnAt);
    const txAt = codingDataSrc.indexOf('await prisma.$transaction(async (tx) => {', fnAt);
    expect(statesAt).toBeGreaterThan(fnAt);
    expect(guardAt).toBeGreaterThan(statesAt);
    expect(txAt).toBeGreaterThan(guardAt);
  });

  it('coding-data.service deleteCodingChatData: guard before the delete transaction', () => {
    const fnAt = codingDataSrc.indexOf('export async function deleteCodingChatData(');
    const guardAt = codingDataSrc.indexOf('cancelActiveRunsBeforeChatDelete([id])', fnAt);
    const txAt = codingDataSrc.indexOf('await prisma.$transaction([', fnAt);
    expect(guardAt).toBeGreaterThan(fnAt);
    expect(txAt).toBeGreaterThan(guardAt);
  });
});
