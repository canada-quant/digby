/**
 * Ticket 1f53e447 — a mid-run `move_chat` did not rebind the run's project
 * scope, so `goal_create` into the chat's NEW home project was refused for the
 * rest of the run.
 *
 * REPLAY OF THE REPORTED MISHAP (chat c73868d3, 2026-11-09T01:36Z), in the
 * reporter's own order and through the REAL tool executors:
 *   1. the chat is filed in project W when its run starts — `ctx.projectId` is
 *      snapshotted at run start (coding/agent.ts builds ONE ToolContext per
 *      run), i.e. the run is scoped to W;
 *   2. `move_chat` moves the chat into a child project H and returns ok;
 *   3. `goal_create { projectId: H }` — which used to answer
 *      `goal_create REFUSED (cross-project write): the target project is "H"
 *      but this session's home project is "W"`, twice, identically — must now
 *      SUCCEED: H IS the session's home at call time.
 *
 * The guard used to compare the target against the frozen snapshot. It now
 * resolves the LIVE home from the chat row (`liveHomeProjectId`), which
 * `updateChat` flips in the same transaction as the coding satellite, so the
 * binding follows the move immediately.
 *
 * Pinned behavior:
 *   (i)    REPLAY: bound=W, chat row=H, goal_create{projectId:H} EXECUTES and
 *          no cross-project guard_strike is recorded; the same via todo_create
 *          under a goal that lives in H;
 *   (ii)   a GENUINELY foreign project is still REFUSED, and the refusal names
 *          the LIVE home (H) — not the stale W — so the message is no longer
 *          misleading;
 *   (iii)  fail-open keeps the SNAPSHOT's verdict when the chat read hiccups:
 *          a foreign target stays refused (a DB blip must never silently
 *          widen the guard by reading as "ungrouped");
 *   (iv)   a chat moved OUT of its project (row projectId null) keeps the bound
 *          project — leaving a project mid-run does not disarm the guard;
 *   (v)    an UNGROUPED run (projectId 'chat') is untouched and reads no chat
 *          row at all;
 *   (vi)   the no-regression happy path: a create into the BOUND project costs
 *          no chat read.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// tools.ts transitively imports plan.service → context-store → DB/env (process.exit).
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('../coding/coding-retrieval.service', () => ({
  __esModule: true,
  searchMemory: jest.fn(async () => []),
  storeFindings: jest.fn(async () => 0),
  clearSessionMemory: jest.fn(async () => {}),
}));
jest.mock('../coding/process.service', () => ({
  __esModule: true,
  startBackgroundProcess: jest.fn(async () => ({ handle: 'p1', name: 'cmd: x', pgid: 1, logPath: '/tmp/p1.log' })),
  waitForProcessOutput: jest.fn(async () => ({ outcome: 'exited', detail: '', exitCode: '0' })),
  readProcessOutput: jest.fn(async () => ({ chunk: 'ok', nextOffset: 2, status: 'exited', exitCode: '0' })),
  releaseHandle: jest.fn(),
  stopProcess: jest.fn(async () => ''),
  listProcesses: jest.fn(async () => ''),
  processSnapshot: jest.fn(() => []),
}));
jest.mock('../coding/code-index.service', () => ({
  __esModule: true,
  searchCodeSemantic: jest.fn(async () => []),
  syncCodeIndex: jest.fn(async () => ({ changed: 0, removed: 0, skipped: true })),
  kickCodeIndexSync: jest.fn(),
}));
jest.mock('../../../middleware/agent-auth', () => ({
  __esModule: true,
  AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write', 'folders:read', 'folders:write', 'schedules:write', 'code:run'] as const,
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
jest.mock('../../crossmodel/crossmodel.service', () => ({
  __esModule: true,
  default: { getChatAccess: jest.fn(async () => ({ access: 'owner', exists: true })) },
}));

// The live chat row the guard now reads. `chatRow` is what a successful
// move_chat leaves behind: the SAME chat id filed in its NEW project.
let chatRow: { id: string; userId: string; projectId: string | null; title?: string } | null = null;
const mockDb = {
  activity: { create: jest.fn(async () => ({})) },
  crossModelChat: {
    findUnique: jest.fn(async (_args?: any): Promise<any> => chatRow),
    update: jest.fn(async () => ({})),
  },
  projectGoal: { findUnique: jest.fn(async (_args?: any): Promise<any> => null) },
  projectTodo: { findFirst: jest.fn(async (_args?: any): Promise<any> => null) },
};
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: mockDb,
}));

// move_chat rides platform.moveChat (crossmodel.service.updateChat under it).
// The mock flips the chat row exactly as updateChat does, so the replay runs
// the reporter's real sequence of TOOL CALLS rather than a hand-set fixture.
const mockMoveChat = jest.fn(async (opts: { userId: string; chatId: string; projectId: string | null }) => {
  chatRow = chatRow ? { ...chatRow, projectId: opts.projectId } : null;
  return { id: opts.chatId, title: chatRow?.title ?? 'Moved lane', projectId: opts.projectId };
});
jest.mock('./platform.service', () => ({
  __esModule: true,
  moveChat: (opts: any) => mockMoveChat(opts),
}));
jest.mock('../../crossmodel/feedback/feedback.service', () => ({
  __esModule: true,
  FEEDBACK_TYPES: ['feature_request', 'bug_report', 'general_feedback', 'mishap', 'enhancement', 'research_idea'] as const,
  fileFeedbackTicket: jest.fn(),
  listFeedbackTickets: jest.fn(),
  updateFeedbackTicket: jest.fn(),
  isAdminUser: jest.fn(),
}));

const mockGoals = { createTodo: jest.fn(), createGoal: jest.fn(), canonicalGoalIdForTool: jest.fn(async (id: string) => id) };
jest.mock('./goals.service', () => ({ __esModule: true, ...mockGoals }));

const mockLoopMetrics = { recordLoopMetric: jest.fn() };
jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike' },
  recordLoopMetric: mockLoopMetrics.recordLoopMetric,
}));
jest.mock('./hooks.service', () => ({
  __esModule: true,
  subscribeHook: jest.fn(),
  findCoveringHooks: jest.fn(async () => []),
  updateHook: jest.fn(),
  unsubscribeHook: jest.fn(),
  listHooks: jest.fn(async () => []),
  ensureChildResultHook: jest.fn(async () => null),
}));

import { executePlatformTool } from './platform-tools';
import { ToolContext } from '../coding/tools';

const LANE = 'c73868d3-517b-41a6-b2d1-c39a0ab3a856';
const USER = 'u1';
/** W — the project the chat was filed in when its run started. */
const HOME_AT_RUN_START = 'proj-w-original-home';
/** H — the child project the chat is moved INTO mid-run. */
const MOVED_HOME = 'proj-h-new-home';
/** A project the chat never belonged to. */
const FOREIGN = 'proj-canlaw-d355f5d9';
const GOAL_IN_MOVED = 'goal-in-moved-home';
const GOAL_IN_FOREIGN = 'goal-in-foreign-project';

function makeCtx(overrides: Partial<ToolContext> = {}) {
  return {
    worktree: '/wt', sessionId: LANE, userId: USER, permissionMode: 'auto',
    agentSurface: 'coding', projectId: HOME_AT_RUN_START,
    emit: () => {}, alwaysAllow: new Set<string>(),
    requestApproval: async () => 'allow' as const,
    execShell: async () => ({ stdout: '', stderr: '' }),
    ...overrides,
  } as unknown as ToolContext;
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const strikes = () => mockLoopMetrics.recordLoopMetric.mock.calls
  .map((c: any[]) => c[0])
  .filter((r: any) => r?.kind === 'guard_strike');

beforeEach(() => {
  jest.clearAllMocks();
  // clearAllMocks() drops call state but NOT implementations (jest-mock: only
  // resetAllMocks() clears _mockConfigRegistry), so the fail-open case's
  // mockRejectedValue would leak into every LATER case and silently neuter the
  // tests that follow it — they would all run against a rejecting chat read and
  // still pass, which is how a clamp can look pinned while nothing pins it.
  // Re-install the row reader explicitly (mutation-checked: reverting the
  // `live || bound` clamp to `live` turns the moved-OUT case red).
  mockDb.crossModelChat.findUnique.mockReset();
  mockDb.crossModelChat.findUnique.mockImplementation(async (_args?: any): Promise<any> => chatRow);
  // Run start: the chat lives in W (its run's ctx snapshot).
  chatRow = { id: LANE, userId: USER, title: 'Lane that moves itself', projectId: HOME_AT_RUN_START };
  mockDb.projectTodo.findFirst.mockResolvedValue(null);
  mockDb.projectGoal.findUnique.mockImplementation(async ({ where }: any) =>
    where.id === GOAL_IN_MOVED ? { projectId: MOVED_HOME }
      : where.id === GOAL_IN_FOREIGN ? { projectId: FOREIGN } : null);
  mockGoals.createGoal.mockImplementation(async (opts: any) => ({
    id: 'g-new-123', projectId: opts.projectId, title: opts.title, status: 'active',
  }));
  mockGoals.createTodo.mockImplementation(async (opts: any) => ({
    id: 't-new-123', goalId: opts.goalId, title: opts.title, status: 'pending', projectId: MOVED_HOME,
  }));
});

describe('ticket 1f53e447 — move_chat mid-run rebinds the run scope', () => {
  it('REPLAY: move_chat(this chat → H) then goal_create{projectId:H} EXECUTES (was refused twice with the stale home W)', async () => {
    const ctx = makeCtx(); // ctx.projectId is W for the WHOLE run — the defect
    expect(ctx.projectId).toBe(HOME_AT_RUN_START);

    // The reporter's step 3: the move returns ok and the chat really lives in H.
    const moved = await executePlatformTool(ctx, 'move_chat', { chatId: LANE, projectId: MOVED_HOME });
    expect(String(moved)).toContain(`into project ${MOVED_HOME}`);
    expect(chatRow?.projectId).toBe(MOVED_HOME);

    // Step 4: the same run creates a goal in its NEW home. This is the mishap.
    const out = await executePlatformTool(ctx, 'goal_create', { projectId: MOVED_HOME, title: 'decompose the moved work' });
    expect(out).not.toContain('REFUSED (cross-project write)');
    expect(out).toContain('Created goal g-new-123');
    expect(mockGoals.createGoal).toHaveBeenCalledWith(expect.objectContaining({ projectId: MOVED_HOME }));
    // A legitimate own-project write records no strike.
    await flush();
    expect(strikes().filter((r: any) => r.meta?.seam === 'cross_project_write_refused')).toEqual([]);
  });

  it('REPLAY (todo half): after the same move, todo_create under a goal in H EXECUTES', async () => {
    const ctx = makeCtx();
    await executePlatformTool(ctx, 'move_chat', { chatId: LANE, projectId: MOVED_HOME });

    const out = await executePlatformTool(ctx, 'todo_create', { goalId: GOAL_IN_MOVED, title: 'first step' });
    expect(out).not.toContain('REFUSED (cross-project write)');
    expect(out).toContain('Created todo t-new-123');
    expect(mockGoals.createTodo).toHaveBeenCalledWith(expect.objectContaining({ goalId: GOAL_IN_MOVED }));
    // Same-project short-circuit: no authorization probe was needed.
    expect(mockDb.projectTodo.findFirst).not.toHaveBeenCalled();
  });

  it('a GENUINELY foreign project is still REFUSED, and the refusal names the LIVE home (H), not the stale W', async () => {
    const ctx = makeCtx();
    await executePlatformTool(ctx, 'move_chat', { chatId: LANE, projectId: MOVED_HOME });

    const refused = await executePlatformTool(ctx, 'goal_create', { projectId: FOREIGN, title: 'foreign goal' });
    expect(refused).toContain('REFUSED (cross-project write)');
    expect(refused).toContain(FOREIGN);
    // The message must describe the session's CURRENT home — the misleading
    // "home project is W" is exactly what confused the reporter.
    expect(refused).toContain(MOVED_HOME);
    expect(refused).not.toContain(`home project is "${HOME_AT_RUN_START}"`);
    expect(mockGoals.createGoal).not.toHaveBeenCalled();
    await flush();
    expect(strikes()).toEqual([expect.objectContaining({
      kind: 'guard_strike',
      meta: expect.objectContaining({
        seam: 'cross_project_write_refused', tool: 'goal_create',
        homeProjectId: MOVED_HOME, targetProjectId: FOREIGN,
      }),
    })]);
  });

  it('fail-open: a chat-row read hiccup keeps the SNAPSHOT verdict — a foreign target stays refused (never silently unguarded)', async () => {
    mockDb.crossModelChat.findUnique.mockRejectedValue(new Error('db blip'));
    const refused = await executePlatformTool(makeCtx(), 'goal_create', { projectId: FOREIGN, title: 'foreign goal' });
    expect(refused).toContain('REFUSED (cross-project write)');
    expect(refused).toContain(HOME_AT_RUN_START); // the bound project, not "ungrouped"
    expect(mockGoals.createGoal).not.toHaveBeenCalled();
  });

  it('a chat left project-less mid-run (the user-space hiccup fallback) keeps the bound project — losing the row does not disarm the guard', async () => {
    // Reachable, not hypothetical: a PLAIN chat moved to projectId:null is
    // re-filed into the owner's user-space project, but when ensureUserSpace
    // itself hiccups the move falls back to the legacy disconnect
    // (crossmodel.service.ts:1189-1196), leaving a genuinely null row. A
    // coding chat can never reach this state (the null-400 above it).
    chatRow = { id: LANE, userId: USER, projectId: null };
    const refused = await executePlatformTool(makeCtx(), 'goal_create', { projectId: FOREIGN, title: 'foreign goal' });
    expect(refused).toContain('REFUSED (cross-project write)');
    expect(refused).toContain(HOME_AT_RUN_START);
  });

  it('an UNGROUPED run (projectId chat) is untouched and reads no chat row', async () => {
    const out = await executePlatformTool(
      makeCtx({ projectId: 'chat', agentSurface: 'chat' } as any),
      'goal_create', { projectId: FOREIGN, title: 'fleet-level goal' },
    );
    expect(out).toContain('Created goal g-new-123');
    expect(mockDb.crossModelChat.findUnique).not.toHaveBeenCalled();
  });

  it('no-regression: a create into the BOUND project takes the fast path with no chat read', async () => {
    const out = await executePlatformTool(makeCtx(), 'goal_create', { projectId: HOME_AT_RUN_START, title: 'own-project goal' });
    expect(out).toContain('Created goal g-new-123');
    expect(mockDb.crossModelChat.findUnique).not.toHaveBeenCalled();
  });
});