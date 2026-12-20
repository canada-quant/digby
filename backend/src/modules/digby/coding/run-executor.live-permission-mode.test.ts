/**
 * Live permission mode at the RUN EXECUTOR seam (the claim-shaped harness the
 * other run-executor suites use; ./agent is mocked, so these pin what the
 * executor hands the agent loop's per-tool-call resolution):
 *  - run start PRIMES the in-process cache with the session row it just
 *    loaded, so an OLDER in-process write can never outrank it (a stale
 *    'auto' must not widen a run whose session now says 'plan');
 *  - the executor's existing 2 s poll re-reads the column, so a mode change
 *    made in ANOTHER process reaches the running agent within one tick.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// ── Redis: in-memory stand-in. ──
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
  agentRun: { update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })), count: jest.fn(async () => 0) },
  // The executor's 2 s poll re-reads the session's permission mode from here.
  chatCodingState: { findUnique: jest.fn(async (): Promise<any> => ({ permissionMode: 'auto' })) },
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
  // No `transcriptDualWriteEnabled` mock key: that seam no longer exists. run-executor now stamps ANSWER_MSG_ID unconditionally, because a
  // crossmodel_messages row always exists for a persisted final message.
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
import type { ClaimedRun } from './run-claim';
import { cachedPermissionMode, clearPermissionModeCache, notePermissionMode } from './live-permission-mode';

const makeClaim = (over: Partial<ClaimedRun> = {}): ClaimedRun => ({
  id: 'run1',
  sessionId: 's1',
  preStatus: 'queued',
  checkpoint: null,
  input: { message: 'build it', userId: 'u1', userTurnAt: new Date().toISOString() },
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

const realNow = Date.now;
beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  mockLists.clear();
  clearPermissionModeCache();
  Date.now = realNow;
  mockGetSessionForUser.mockResolvedValue(SESSION);
  mockApplyCompletionClaimGuard.mockImplementation(async (opts: any) => ({ finalText: opts.finalText, notes: [] }));
  mockPrisma.chatCodingState.findUnique.mockResolvedValue({ permissionMode: 'auto' });
});
afterAll(() => { Date.now = realNow; });

describe('live permission mode — the run executor', () => {
  it('run start primes the cache from the loaded row: an OLDER in-process write cannot widen the new run', async () => {
    // Long ago, this process wrote 'auto' for the session (e.g. a supervisor's tool call)…
    const t0 = realNow();
    Date.now = () => t0 - 10 * 60_000;
    notePermissionMode('s1', 'auto');
    Date.now = realNow;
    // …then the owner narrowed it to plan from another process. The run loads 'plan'.
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, permissionMode: 'plan' });
    let atAgentStart: string | null = 'unset';
    mockRunCodingAgent.mockImplementationOnce(async (input: any) => {
      atAgentStart = cachedPermissionMode('s1');
      expect(input.permissionMode).toBe('plan');
      return { finalText: 'done', parts: [] };
    });
    await executeClaimedRun(makeClaim());
    expect(mockRunCodingAgent).toHaveBeenCalledTimes(1);
    expect(atAgentStart).toBe('plan');
  });

  it('the 2 s poll carries a mode change made in ANOTHER process to the running agent', async () => {
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, permissionMode: 'auto' });
    let during: string | null = 'unset';
    mockRunCodingAgent.mockImplementationOnce(async () => {
      // Another process (the web side panel) narrows the session while the run executes.
      mockPrisma.chatCodingState.findUnique.mockResolvedValue({ permissionMode: 'plan' });
      await new Promise((r) => setTimeout(r, 2_400));
      during = cachedPermissionMode('s1');
      return { finalText: 'done', parts: [] };
    });
    await executeClaimedRun(makeClaim());
    expect(during).toBe('plan');
    expect(mockPrisma.chatCodingState.findUnique).toHaveBeenCalledWith({ where: { id: 's1' }, select: { permissionMode: true } });
  }, 15_000);
});
