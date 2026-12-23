/**
 * REPLAY PIN — tool-failure-streak family, ticket a0c41758-8cf5-4a93-b4b6-7db32db26f25
 * (mishap, filed 2026-12-22T22:29:11Z by a supervisor sweep in the main
 * product line):
 *
 *   3× tool-failure streak: `send_chat_message` refused three times in a row
 *   with HTTP 409 —
 *     "A run is already in progress for this chat. Wait for it to finish (or
 *      Stop it) before sending another message."
 *   — to two coding lanes twice and once, 22:28:53Z → 22:29:11Z.
 *
 * ADJUDICATION — FRAMEWORK DEFECT (narrow), fixed here.
 *
 *   The targets were NOT idle and NOT genuinely busy either: both lanes' runs
 *   (started 21:29:41Z and 21:31:41Z) were DEPLOY-BOUNCE INTERRUPTED — the
 *   22:23:33Z deploy wave replaced the coding worker at 22:24–22:25Z, and both
 *   runs later show `attempt 1 lost its worker to a worker replacement
 *   (worker generation changed — deploy/bounce, not a run fault); attempt
 *   compensated` and resume to finish at 22:33:01Z / 22:44:14Z.
 *
 *   In that window the state is by construction a phantom busy:
 *     · run row status 'interrupted' (resumable, claimable — run-claim.ts
 *       claimableRowsSql includes 'interrupted');
 *     · session row stays status 'running' (run-executor finalize keeps it
 *       for the re-claim — `if (!interrupted) … status: 'ready'`);
 *     · `getActiveRunForSession` (run-state.ts) looks at 'running' then
 *       'queued' ONLY → returns null → `steerActiveRun` refuses with
 *       `{ steered: false, reason: 'no_active_run' }`;
 *     · platform.service sendChatMessage then falls through to
 *       `startScheduledRun` → `queueAgentRun`'s ready-gate (session ≠ 'ready')
 *       → SessionBusyError → `AppError(409, 'A run is already in progress …')`.
 *
 *   So an agent send to a coding session whose run was deploy-interrupted 409s
 *   ("Wait for it to finish (or Stop it)" — there is no executor to finish or
 *   stop) and the message is LOST, while before the bounce the very same send
 *   would have been steered into the run, and after the re-claim (the
 *   condition wake at 22:30:24Z was delivered INTO the lane's run as a
 *   busy-session steer) it steers again.
 *
 *   THE FIX (coding-stream.controller.ts steerActiveRun): when
 *   getActiveRunForSession reports nothing, consult the latest 'interrupted'
 *   row for the session and treat it as the active run — the steer rides the
 *   session mailbox and the resumed run drains it at its next step boundary
 *   (run-executor injectSystem → drainSteerMessages), the same fold a running
 *   row gets. A row finalized without draining is still recovered by
 *   stranded-steer recovery (steer-recovery.ts).
 *
 *   The 409 refusal itself remains correct where a run truly is active: this
 *   pin keeps the no-row contract (`steered:false, reason:'no_active_run'`)
 *   and the running-row precedence intact.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  chatCodingState: { updateMany: jest.fn() },
  crossModelChat: { findUnique: jest.fn() },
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
const mockResolveOwnerQuestions: jest.Mock = jest.fn(async () => ({ resolved: 1, ids: ['oq_1'] }));
jest.mock('../platform/owner-questions', () => ({
  resolveOwnerQuestionsForChatAnswer: (...a: any[]) => mockResolveOwnerQuestions(...a),
}));

const mockConsumeCapSkip: jest.Mock = jest.fn(async () => 0);
const mockRestoreCapSkip: jest.Mock = jest.fn(async () => {});
jest.mock('./schedule.service', () => ({
  __esModule: true,
  consumeCapSkipNotice: (...a: any[]) => mockConsumeCapSkip(...a),
  restoreCapSkipNotice: (...a: any[]) => mockRestoreCapSkip(...a),
}));

const mockConsumeSpendSkip: jest.Mock = jest.fn(async () => 0);
const mockRestoreSpendSkip: jest.Mock = jest.fn(async () => {});
jest.mock('./spend-cap.service', () => ({
  __esModule: true,
  consumeSpendCapSkipNotice: (...a: any[]) => mockConsumeSpendSkip(...a),
  restoreSpendCapSkipNotice: (...a: any[]) => mockRestoreSpendSkip(...a),
}));

const mockLoadAttachment: jest.Mock = jest.fn(async () => null);
jest.mock('../upload.controller', () => ({
  loadAttachment: (...a: any[]) => mockLoadAttachment(...a),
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

import { steerActiveRun } from './coding-stream.controller';

const SESSION: any = {
  id: 'sess-a0c41758-0000-4000-8000-000000000001', projectId: 'p1', userId: 'u1', title: 't',
  branch: 'digby/x', baseBranch: 'main', worktreePath: '/tmp/wt', permissionMode: 'auto',
  model: 'glm-5.2', status: 'running', errorMessage: null,
  createdAt: new Date(), updatedAt: new Date(),
  project: { id: 'p1', userId: 'u1', name: 'proj' },
};

// The resumable row left behind by a graceful deploy bounce (shutdown
// interrupt): status 'interrupted', no live lease — claimable by the next
// worker generation; the session row stays 'running' until that re-claim.
const INTERRUPTED_ROW = {
  id: 'run-interrupted-1', status: 'interrupted', leaseExpiresAt: null,
  startedAt: new Date('2026-12-22T21:29:41.835Z'),
  createdAt: new Date('2026-12-22T21:29:40.561Z'), attempts: 1,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetSessionForUser.mockResolvedValue(SESSION);
  mockPrisma.crossModelChat.findUnique.mockResolvedValue({ userId: 'u1' });
  mockPrisma.agentRun.findFirst.mockResolvedValue(null);
  mockReadConfirmPending.mockResolvedValue(new Map());
  mockResolveOwnerQuestions.mockResolvedValue({ resolved: 1, ids: ['oq_1'] });
});

describe('family a0c41758 — a deploy-bounce interrupted run is steerable (not a phantom 409)', () => {
  it('getActiveRunForSession null + an interrupted row → the steer pushes to the mailbox (no no_active_run refusal)', async () => {
    mockGetActiveRun.mockResolvedValue(null);
    mockPrisma.agentRun.findFirst.mockResolvedValue(INTERRUPTED_ROW);

    const out = await steerActiveRun('sess-a0c41758-0000-4000-8000-000000000001', '[SUPERVISOR SWEEP 22:29Z] Your CI condition on ffc7fad3 is superseded');

    expect(out).toEqual({ steered: true });
    expect(mockPrisma.agentRun.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: 'sess-a0c41758-0000-4000-8000-000000000001', status: 'interrupted' },
    }));
    // The steer rides the session mailbox — the resumed run drains it at its
    // next step boundary (run-executor injectSystem → drainSteerMessages).
    expect(mockPushSteer).toHaveBeenCalledWith(
      'sess-a0c41758-0000-4000-8000-000000000001',
      expect.objectContaining({ text: '[SUPERVISOR SWEEP 22:29Z] Your CI condition on ffc7fad3 is superseded' }),
    );
    // …and the sender's text lands in the transcript as a user row as usual
    // (2nd arg = the pre-generated row id that rides the mailbox payload).
    expect(mockAppendCodingMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'sess-a0c41758-0000-4000-8000-000000000001', role: 'user' }),
      expect.any(String),
    );
  });

  it('a running row still wins: the interrupted lookup is not consulted (and does not shadow it)', async () => {
    mockGetActiveRun.mockResolvedValue({ id: 'run-live', status: 'running' });
    mockPrisma.agentRun.findFirst.mockResolvedValue(INTERRUPTED_ROW);

    const out = await steerActiveRun('s1', 'steer into the live run');

    expect(out).toEqual({ steered: true });
    expect(mockPrisma.agentRun.findFirst).not.toHaveBeenCalled();
    expect(mockPushSteer).toHaveBeenCalledWith('s1', expect.objectContaining({ text: 'steer into the live run' }));
  });

  it('neither running/queued nor interrupted → steered:false no_active_run (the fresh-run fallback contract unchanged)', async () => {
    mockGetActiveRun.mockResolvedValue(null);
    mockPrisma.agentRun.findFirst.mockResolvedValue(null);

    const out = await steerActiveRun('s1', 'hello');

    expect(out).toEqual({ steered: false, reason: 'no_active_run' });
    expect(mockPushSteer).not.toHaveBeenCalled();
    expect(mockPublishQuestionRes).not.toHaveBeenCalled();
  });
});
