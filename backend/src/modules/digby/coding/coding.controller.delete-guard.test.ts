/**
 * The legacy /coding project delete (coding.controller deleteProject) asks
 * every live run in the project to stop BEFORE it tears down containers and
 * worktrees, so no tool call lands in a half-removed session; the data delete
 * (deleteCodingProjectData) is told which sessions were already guarded so it
 * does not wait on the same runs a second time. A failing guard never blocks
 * the delete.
 *
 * Mock boundary: the colocated mock-everything pattern of
 * coding.controller.updateSession.test.ts — only deleteProject is exercised.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  crossModelChat: { updateMany: jest.fn(async () => ({ count: 1 })), findUnique: jest.fn(async (): Promise<any> => null) },
  chatCodingState: { findMany: jest.fn(async (): Promise<any[]> => []) },
  activity: { create: jest.fn(async () => ({})) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));

const mockArchiveChat: jest.Mock = jest.fn(async () => ({ id: 's1', archived: true }));
jest.mock('../platform/platform.service', () => ({ archiveChat: (...a: any[]) => mockArchiveChat(...a) }));
const mockRememberLaneRestore: jest.Mock = jest.fn(async () => {});
jest.mock('../platform/lane-family-facts', () => ({ __esModule: true, ...jest.requireActual('../platform/lane-family-facts'), rememberLaneRestore: (...a: any[]) => mockRememberLaneRestore(...a) }));
jest.mock('../../crossmodel/github/token-manager', () => ({ getAllValidTokens: jest.fn(), getValidToken: jest.fn() }));
jest.mock('./workspace.service', () => ({
  removeWorktree: jest.fn(async () => {}), removeSessionEnv: jest.fn(async () => {}), git: jest.fn(), worktreePath: jest.fn(),
}));
jest.mock('./plan.service', () => ({ getPlan: jest.fn(), applyPlan: jest.fn(), planToUpdate: jest.fn() }));
jest.mock('./project-workspace.service', () => ({ commitKnowledgeFile: jest.fn() }));

const mockGetSessionForUser: jest.Mock = jest.fn();
const mockUpdateSessionState: jest.Mock = jest.fn(async () => {});
const mockGetCodingProjectForUser: jest.Mock = jest.fn();
const mockDeleteCodingProjectData: jest.Mock = jest.fn(async () => {});
jest.mock('./coding-data.service', () => ({
  getSessionForUser: (...a: any[]) => mockGetSessionForUser(...a),
  updateSessionState: (...a: any[]) => mockUpdateSessionState(...a),
  listCodingProjects: jest.fn(), createCodingProject: jest.fn(), getCodingProjectForUser: (...a: any[]) => mockGetCodingProjectForUser(...a),
  deleteCodingProjectData: (...a: any[]) => mockDeleteCodingProjectData(...a), listCodingChats: jest.fn(),
  listCodingTranscript: jest.fn(), listCodingTranscriptPage: jest.fn(),
  stripInlineImageData: jest.fn(), listRunningSessionIdsForUser: jest.fn(),
}));
jest.mock('./coding-retrieval.service', () => ({ clearSessionMemory: jest.fn(async () => {}) }));
jest.mock('./usage-store', () => ({ loadSessionUsage: jest.fn() }));
const mockPauseSchedulesForLaneArchive: jest.Mock = jest.fn(async () => 2);
const mockResumeSchedulesForRestoredChat: jest.Mock = jest.fn(async () => 2);
jest.mock('./schedule.service', () => ({
  getScheduleHealth: jest.fn(),
  pauseSchedulesForLaneArchive: (...a: any[]) => mockPauseSchedulesForLaneArchive(...a),
  resumeSchedulesForRestoredChat: (...a: any[]) => mockResumeSchedulesForRestoredChat(...a),
}));
const mockUnassignTodosForArchivedLane: jest.Mock = jest.fn(async () => ({ unassigned: 1, wokeChatIds: ['ps-1'] }));
jest.mock('../platform/archived-target-retire', () => ({
  archivedTargetRetireDisabled: () => process.env.ARCHIVED_TARGET_RETIRE_DISABLED === '1',
  unassignTodosForArchivedLane: (...a: any[]) => mockUnassignTodosForArchivedLane(...a),
}));
jest.mock('./credentials.service', () => ({
  listCredentials: jest.fn(), upsertCredential: jest.fn(), deleteCredential: jest.fn(),
}));
jest.mock('../../crossmodel/memory/context-store', () => ({ storeGet: jest.fn() }));
const mockStopSessionContainer: jest.Mock = jest.fn(async () => {});
jest.mock('./container.service', () => ({ stopSessionContainer: (...a: any[]) => mockStopSessionContainer(...a), removeSandboxHome: jest.fn(async () => {}) }));
jest.mock('./worktree-snapshot.service', () => ({ __esModule: true, deleteWorktreeSnapshot: jest.fn(async () => {}) }));
const mockCancelActiveRunsBeforeChatDelete: jest.Mock = jest.fn(async (..._a: any[]): Promise<any> => ({ activeRuns: 0, settled: true }));
jest.mock('./run-delete-guard', () => ({
  __esModule: true,
  cancelActiveRunsBeforeChatDelete: (...a: any[]) => mockCancelActiveRunsBeforeChatDelete(...a),
}));
jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
const mockResumeHooksForRestoredChat: jest.Mock = jest.fn(async () => 0);
const mockPauseHooksForArchivedSource: jest.Mock = jest.fn(async () => 1);
jest.mock('../platform/hooks.service', () => ({
  resumeHooksForRestoredChat: (...a: any[]) => mockResumeHooksForRestoredChat(...a),
  pauseHooksForArchivedSource: (...a: any[]) => mockPauseHooksForArchivedSource(...a),
}));

import codingController from './coding.controller';

function makeReqRes() {
  const req: any = { user: { id: 'u1' }, params: { id: 'p1' }, body: {} };
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  return { req, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetCodingProjectForUser.mockResolvedValue({ id: 'p1', name: 'proj' });
  mockPrisma.chatCodingState.findMany.mockResolvedValue([{ id: 's1' }, { id: 's2' }]);
});

describe('coding.controller deleteProject — live runs are cancelled first', () => {
  it('asks the live runs to stop before any container is stopped and before the data delete', async () => {
    const { req, res } = makeReqRes();
    await codingController.deleteProject(req, res);
    expect(mockCancelActiveRunsBeforeChatDelete).toHaveBeenCalledWith(['s1', 's2']);
    const guardAt = mockCancelActiveRunsBeforeChatDelete.mock.invocationCallOrder[0];
    expect(guardAt).toBeLessThan(mockStopSessionContainer.mock.invocationCallOrder[0]);
    expect(guardAt).toBeLessThan(mockDeleteCodingProjectData.mock.invocationCallOrder[0]);
    expect(res.json).toHaveBeenCalledWith({ success: true });
  });

  it('tells the data delete which sessions it already guarded — no second wait on the same runs', async () => {
    const { req, res } = makeReqRes();
    await codingController.deleteProject(req, res);
    expect(mockCancelActiveRunsBeforeChatDelete).toHaveBeenCalledTimes(1);
    expect(mockDeleteCodingProjectData).toHaveBeenCalledWith('p1', { runsCancelledFor: ['s1', 's2'] });
    expect(res.json).toHaveBeenCalledWith({ success: true });
  });

  it('a failing guard never blocks the delete', async () => {
    mockCancelActiveRunsBeforeChatDelete.mockRejectedValueOnce(new Error('guard exploded'));
    const { req, res } = makeReqRes();
    await codingController.deleteProject(req, res);
    expect(mockDeleteCodingProjectData).toHaveBeenCalledWith('p1', expect.objectContaining({ runsCancelledFor: ['s1', 's2'] }));
    expect(res.json).toHaveBeenCalledWith({ success: true });
  });

  it('a project the caller cannot see is a 404 — no run is touched', async () => {
    mockGetCodingProjectForUser.mockResolvedValue(null);
    const { req, res } = makeReqRes();
    await codingController.deleteProject(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockCancelActiveRunsBeforeChatDelete).not.toHaveBeenCalled();
    expect(mockDeleteCodingProjectData).not.toHaveBeenCalled();
  });
});
