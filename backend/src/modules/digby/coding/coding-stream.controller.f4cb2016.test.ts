/**
 * Replay pin — ticket f4cb2016 (2026-12-22 phantom busy-claim incident).
 *
 * Incident (supervisor sweep 22:29Z, 2026-12-22): send_chat_message to two
 * interrupted lanes 409'd "A run is already in
 * progress for this chat…" for ~45 min while every read reported idle:
 * get_chat_status running:false, wait_for_chat outcome idle, stop_run
 * "No active or queued run … it is idle". get_run_receipts showed the latest
 * agent_runs row status 'interrupted' with finishedAt null (a deploy/host
 * replacement interrupted the runs ~21:43Z; boot reconcile flipped the rows
 * 'interrupted' but chatCodingState stayed 'running').
 *
 * Root cause: queueAgentRun's ready-gate needs chatCodingState.status='ready';
 * a session stuck at 'running' with only an unclaimed 'interrupted' row can
 * never match it, and healUnrunnableSession only covered 'error' /
 * never-provisioned 'provisioning' / 'archived'. stop_run's own heal
 * (healOrphanedRunningSession) refused it too — a FRESH (<15 min) interrupted
 * row counts as 'owned' — so nothing could clear the flag until a worker
 * claimed the interrupted row.
 *
 * Fix: healUnrunnableSession now heals a session stuck at 'running' with NO
 * live executor (no running/queued row, no run lock — fail-closed) to 'ready';
 * the retry's queueAgentRun then supersedes the interrupted row and adopts its
 * checkpoint onto the new queued row ("send a new message to continue").
 *
 * Mock boundary mirrors coding-stream.controller.dae56e70.test.ts (colocated
 * mock-everything pattern); only the startScheduledRun surface is exercised.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  chatCodingState: { updateMany: jest.fn(), findUnique: jest.fn() },
  crossModelChat: { findUnique: jest.fn(), updateMany: jest.fn() },
  agentRun: { findUnique: jest.fn(), findFirst: jest.fn() },
  codingMessage: { create: jest.fn(async () => ({ id: 'msg1' })) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockQueueAgentRun: jest.Mock = jest.fn();
const mockGetActiveRun: jest.Mock = jest.fn();
const mockGetLatestRun: jest.Mock = jest.fn();
const mockGetEventsAfter: jest.Mock = jest.fn();
jest.mock('./run-state', () => ({
  queueAgentRun: (...a: any[]) => mockQueueAgentRun(...a),
  getActiveRunForSession: (...a: any[]) => mockGetActiveRun(...a),
  getLatestRunForSession: (...a: any[]) => mockGetLatestRun(...a),
  getAgentEventsAfter: (...a: any[]) => mockGetEventsAfter(...a),
  // Mirrors the real tagged error (run-state.ts) the busy-gate throws in-txn.
  SessionBusyError: class SessionBusyError extends Error {
    readonly code = 'BUSY';
    constructor() { super('busy'); this.name = 'SessionBusyError'; }
  },
}));

const mockGetSessionForUser: jest.Mock = jest.fn();
const mockUpdateSessionState: jest.Mock = jest.fn(async () => {});
const mockEnsureChatWorkspaceState: jest.Mock = jest.fn(async () => null);
const mockAppendCodingMessage: jest.Mock = jest.fn(async () => ({ id: 'msg1' }));
jest.mock('./coding-data.service', () => ({
  getSessionForUser: (...a: any[]) => mockGetSessionForUser(...a),
  updateSessionState: (...a: any[]) => mockUpdateSessionState(...a),
  ensureChatWorkspaceState: (...a: any[]) => mockEnsureChatWorkspaceState(...a),
  appendCodingMessage: (...a: any[]) => mockAppendCodingMessage(...a),
  // Mirror of the REAL constant in ./coding-data.service — keep in sync.
  CLAIMABLE_ROW_FRESH_MS: 15 * 60 * 1000,
}));

const mockIsLocked: jest.Mock = jest.fn(async () => false);
const mockRequestCancel: jest.Mock = jest.fn(async () => {});
const mockPushSteer: jest.Mock = jest.fn(async () => {});
const mockGetApprovalPending: jest.Mock = jest.fn(async () => null);
const mockPublishApprovalRes: jest.Mock = jest.fn(async () => {});
const mockGetQuestionPending: jest.Mock = jest.fn(async () => null);
const mockPublishQuestionRes: jest.Mock = jest.fn(async () => {});
jest.mock('./session-run-lock', () => ({
  isSessionRunLocked: (...a: any[]) => mockIsLocked(...a),
  isSessionRunLockedStrict: (...a: any[]) => mockIsLocked(...a),
  requestRunCancel: (...a: any[]) => mockRequestCancel(...a),
  pushSteerMessage: (...a: any[]) => mockPushSteer(...a),
  getApprovalPendingSession: (...a: any[]) => mockGetApprovalPending(...a),
  publishApprovalResolution: (...a: any[]) => mockPublishApprovalRes(...a),
  getQuestionPendingSession: (...a: any[]) => mockGetQuestionPending(...a),
  publishQuestionResolution: (...a: any[]) => mockPublishQuestionRes(...a),
}));

const mockLoadDurable: jest.Mock = jest.fn(async () => null);
const mockMarkDurable: jest.Mock = jest.fn(async () => {});
const mockCurrentIdForFp: jest.Mock = jest.fn(async () => null);
jest.mock('./pending-durable', () => ({
  loadDurablePending: (...a: any[]) => mockLoadDurable(...a),
  markDurableResolved: (...a: any[]) => mockMarkDurable(...a),
  currentIdForFingerprint: (...a: any[]) => mockCurrentIdForFp(...a),
}));

const mockReadConfirmPending: jest.Mock = jest.fn(async () => new Map());
jest.mock('../confirm-pending', () => ({
  readConfirmPendingForChats: (...a: any[]) => mockReadConfirmPending(...a),
}));
const mockResolveOwnerQuestions: jest.Mock = jest.fn(async () => ({ resolved: 0, ids: [] }));
jest.mock('../platform/owner-questions', () => ({
  resolveOwnerQuestionsForChatAnswer: (...a: any[]) => mockResolveOwnerQuestions(...a),
}));

const mockConsumeCapSkip: jest.Mock = jest.fn(async () => 0);
const mockRestoreCapSkip: jest.Mock = jest.fn(async () => {});
const mockResumeSchedulesForRestoredChat: jest.Mock = jest.fn(async () => 0);
jest.mock('./schedule.service', () => ({
  __esModule: true,
  consumeCapSkipNotice: (...a: any[]) => mockConsumeCapSkip(...a),
  restoreCapSkipNotice: (...a: any[]) => mockRestoreCapSkip(...a),
  resumeSchedulesForRestoredChat: (...a: any[]) => mockResumeSchedulesForRestoredChat(...a),
}));

const mockConsumeSpendSkip: jest.Mock = jest.fn(async () => 0);
const mockRestoreSpendSkip: jest.Mock = jest.fn(async () => {});
jest.mock('./spend-cap.service', () => ({
  __esModule: true,
  consumeSpendCapSkipNotice: (...a: any[]) => mockConsumeSpendSkip(...a),
  restoreSpendCapSkipNotice: (...a: any[]) => mockRestoreSpendSkip(...a),
}));

const mockLoadAttachment: jest.Mock = jest.fn(async () => null);
const mockResumeHooksForRestoredChat: jest.Mock = jest.fn(async () => 0);
jest.mock('../platform/hooks.service', () => ({ resumeHooksForRestoredChat: (...a: any[]) => mockResumeHooksForRestoredChat(...a) }));
jest.mock('../upload.controller', () => ({
  loadAttachment: (...a: any[]) => mockLoadAttachment(...a),
}));
const mockArchiveChat: jest.Mock = jest.fn(async () => ({ id: 's1', archived: false }));
jest.mock('../platform/platform.service', () => ({ archiveChat: (...a: any[]) => mockArchiveChat(...a) }));
const mockRememberLaneRestore: jest.Mock = jest.fn(async () => {});
jest.mock('../platform/lane-family-facts', () => ({ __esModule: true, ...jest.requireActual('../platform/lane-family-facts'), rememberLaneRestore: (...a: any[]) => mockRememberLaneRestore(...a) }));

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

import { startScheduledRun } from './coding-stream.controller';
import { SessionBusyError } from './run-state'; // the MOCKED class — instanceof-compatible with the controller's check

const SESSION: any = {
  id: 's1', projectId: 'p1', userId: 'u1', title: 't', branch: 'digby/x', baseBranch: 'main',
  worktreePath: '/tmp/wt', permissionMode: 'auto', model: 'glm-5.3', status: 'ready',
  errorMessage: null, createdAt: new Date(), updatedAt: new Date(),
  project: {
    id: 'p1', userId: 'u1', name: 'proj', repoUrl: 'https://github.com/o/r', defaultBranch: 'main',
    provider: 'github', githubLabel: null, folderId: null, createdAt: new Date(), updatedAt: new Date(),
  },
};

beforeEach(() => {
  jest.clearAllMocks(); // clears CALLS only — every default implementation is re-set below
  mockGetSessionForUser.mockResolvedValue(SESSION);
  mockPrisma.chatCodingState.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.chatCodingState.findUnique.mockResolvedValue({ status: 'running' });
  mockPrisma.crossModelChat.findUnique.mockResolvedValue({ userId: 'u1' });
  mockPrisma.crossModelChat.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running' });
  mockPrisma.agentRun.findFirst.mockResolvedValue(null); // no running/queued row (only interrupted/terminal)
  mockQueueAgentRun.mockResolvedValue('run-new');
  mockGetActiveRun.mockResolvedValue(null);
  mockGetLatestRun.mockResolvedValue(null);
  mockGetEventsAfter.mockResolvedValue([]);
  mockIsLocked.mockResolvedValue(false);
  mockConsumeCapSkip.mockResolvedValue(0);
  mockRestoreCapSkip.mockResolvedValue(undefined);
  mockGetApprovalPending.mockResolvedValue(null);
  mockGetQuestionPending.mockResolvedValue(null);
  mockLoadDurable.mockResolvedValue(null);
  mockCurrentIdForFp.mockResolvedValue(null);
  mockLoadAttachment.mockResolvedValue(null);
});

describe('f4cb2016 — stuck-running session with only an interrupted row heals on send', () => {
  it('REPLAY (agent send, the incident shape): gate reads busy on a running session with only an interrupted row → heal flips it to ready → retry queues', async () => {
    // The incident shape verbatim: chatCodingState.status 'running', the latest
    // agent_runs row 'interrupted' (finishedAt null), NO running/queued row
    // and no run lock. Before the fix every send_chat_message 409'd busy here
    // while get_chat_status / wait_for_chat / stop_run said idle.
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, status: 'running' });
    mockQueueAgentRun.mockRejectedValueOnce(new SessionBusyError()).mockResolvedValueOnce('run-new');
    expect(await startScheduledRun('s1', 'wake the lane', { origin: 'agent', originSourceChatId: 'sup-1' })).toEqual({ started: true });
    expect(mockPrisma.chatCodingState.updateMany).toHaveBeenCalledWith({
      where: { id: 's1', status: 'running' },
      data: { status: 'ready', errorMessage: null },
    });
    expect(mockQueueAgentRun).toHaveBeenCalledTimes(2); // busy → heal → retry
    expect(mockIsLocked).toHaveBeenCalledWith('s1');
  });

  it('the heal guard reads the live rows: no running/queued row may exist (interrupted rows are resumable work, not an executor)', async () => {
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, status: 'running' });
    mockQueueAgentRun.mockRejectedValueOnce(new SessionBusyError()).mockResolvedValueOnce('run-new');
    expect(await startScheduledRun('s1', 'tick', { origin: 'schedule', scheduleId: 'sch1' })).toEqual({ started: true });
    expect(mockPrisma.agentRun.findFirst).toHaveBeenCalledWith({
      where: { sessionId: 's1', status: { in: ['running', 'queued'] } },
      select: { id: true },
    });
  });

  it('FAIL-CLOSED: a running session WITH a running/queued row is NOT flipped (the claim / reaper own it)', async () => {
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, status: 'running' });
    mockPrisma.agentRun.findFirst.mockResolvedValue({ id: 'r-live' });
    mockQueueAgentRun.mockRejectedValue(new SessionBusyError());
    expect(await startScheduledRun('s1', 'tick')).toEqual({ started: false, reason: 'busy' });
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
    expect(mockQueueAgentRun).toHaveBeenCalledTimes(1); // no retry
  });

  it('FAIL-CLOSED: a held session run lock blocks the flip', async () => {
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, status: 'running' });
    mockIsLocked.mockResolvedValue(true);
    mockQueueAgentRun.mockRejectedValue(new SessionBusyError());
    expect(await startScheduledRun('s1', 'tick')).toEqual({ started: false, reason: 'busy' });
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
    expect(mockQueueAgentRun).toHaveBeenCalledTimes(1);
  });

  it('FAIL-CLOSED: an unreadable run lock (Redis error) blocks the flip', async () => {
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, status: 'running' });
    mockIsLocked.mockRejectedValue(new Error('redis down'));
    mockQueueAgentRun.mockRejectedValue(new SessionBusyError());
    expect(await startScheduledRun('s1', 'tick')).toEqual({ started: false, reason: 'busy' });
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
    expect(mockQueueAgentRun).toHaveBeenCalledTimes(1);
  });

  it('a guarded-write race (row already moved) reports healed only when it now reads ready → retry queues', async () => {
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, status: 'running' });
    mockPrisma.chatCodingState.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.chatCodingState.findUnique.mockResolvedValue({ status: 'ready' });
    mockQueueAgentRun.mockRejectedValueOnce(new SessionBusyError()).mockResolvedValueOnce('run-new');
    expect(await startScheduledRun('s1', 'tick')).toEqual({ started: true });
    expect(mockQueueAgentRun).toHaveBeenCalledTimes(2);
  });

  it('a guarded-write race where the row did NOT move to ready stays fail-closed (busy)', async () => {
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, status: 'running' });
    mockPrisma.chatCodingState.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.chatCodingState.findUnique.mockResolvedValue({ status: 'error' });
    mockQueueAgentRun.mockRejectedValue(new SessionBusyError());
    expect(await startScheduledRun('s1', 'tick')).toEqual({ started: false, reason: 'busy' });
    expect(mockQueueAgentRun).toHaveBeenCalledTimes(1);
  });

  it('a ready session never reaches the stuck-running heal (normal busy = no probe, no flip)', async () => {
    mockGetSessionForUser.mockResolvedValue({ ...SESSION, status: 'ready' });
    mockQueueAgentRun.mockRejectedValue(new SessionBusyError());
    expect(await startScheduledRun('s1', 'tick')).toEqual({ started: false, reason: 'busy' });
    expect(mockPrisma.agentRun.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
    expect(mockQueueAgentRun).toHaveBeenCalledTimes(1);
  });
});
