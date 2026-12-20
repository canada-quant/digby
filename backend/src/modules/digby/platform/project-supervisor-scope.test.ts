/**
 * Project Supervisor cross-project scope boundary — end-to-end replay & matrix
 * through executePlatformTool with REAL autonomy.service (mocked prisma).
 *
 * Incident shape (2026-12-17): One Piece TCG Supervisor (isProjectSupervisor: true)
 * received an ambiguous owner pause ask ("pause all work and schedules and
 * automations in digby session and supervisors NOT on device scripts") and
 * bypassed confirmation via its pre-granted manual ChatAutonomy row to execute
 * stop_run, pause_schedule, update_project (projectSupervisorEnabled:false),
 * hook_update, and unsubscribe_drive_watch across EVERY other project
 * (crossmodel, Framework Operator, Fleet Supervisor, Workspace, etc.).
 *
 * Contract pinned here:
 *   1. Coordination stays frictionless: send_chat_message to ANOTHER Project
 *      Supervisor (peer synergy/overlap) or to Fleet Supervisor (report-up)
 *      ALWAYS executes card-free.
 *   2. Own-project & nested-child-folder & first-degree-child control stays
 *      100% card-free for a Project Supervisor.
 *   3. Direct cross-project control/schedule mutations from a Project Supervisor:
 *      - on a HUMAN turn: do NOT bypass via pre-granted autonomy; stage an
 *        explicit "[Cross-project: <callerProj> → <targetProj>]" confirmation
 *        card (executing cleanly only after owner confirms with confirmationId).
 *      - on a MACHINE turn: refuse cleanly with reason
 *        'cross_project_supervisor_scope' and peer-coordination guidance (no
 *        inbox card spam).
 *   4. Direct non-consequential cross-project mutators (update_project,
 *      delete_project, hook_update, hook_unsubscribe, hook_subscribe,
 *      archive_chat, unsubscribe_drive_watch) refuse cleanly when targeting
 *      outside the Project Supervisor's own project tree.
 *   5. Fleet Supervisor (isSupervisor: true) and ordinary chats/coding lanes
 *      (isProjectSupervisor: false) are completely untouched.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), publish: jest.fn() },
}));
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
  storeCreate: jest.fn(async () => true),
  storeDelete: jest.fn(async () => {}),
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

const svc = {
  listChats: jest.fn(),
  createChat: jest.fn(),
  getChatStatus: jest.fn(),
  getChatMessages: jest.fn(),
  sendChatMessage: jest.fn(),
  renameChat: jest.fn(),
  archiveChat: jest.fn(),
  moveChat: jest.fn(),
  deleteChat: jest.fn(),
  createProject: jest.fn(),
  getProject: jest.fn(),
  updateProject: jest.fn(),
  deleteProject: jest.fn(),
  moveFolder: jest.fn(),
  startCodingSession: jest.fn(),
  scheduleChatRun: jest.fn(),
  listSchedules: jest.fn(async () => []),
  cancelSchedule: jest.fn(),
  setChatScheduleEnabled: jest.fn(),
  resolveOwnedChatIdPrefix: jest.fn(async (_u: string, raw: string) => raw),
};
jest.mock('./platform.service', () => ({ __esModule: true, ...svc }));

const hooksSvc = {
  subscribeHook: jest.fn(),
  findCoveringHooks: jest.fn(async () => []),
  updateHook: jest.fn(),
  unsubscribeHook: jest.fn(),
};
jest.mock('./hooks.service', () => ({ __esModule: true, ...hooksSvc }));

const driveWatchSvc = {
  removeDriveWatch: jest.fn(),
};
jest.mock('../../crossmodel/google/drive-watch.service', () => ({ __esModule: true, ...driveWatchSvc }));

const schedSvc = {
  resolveScheduleIdForUser: jest.fn(),
};
jest.mock('../coding/schedule.service', () => ({ __esModule: true, ...schedSvc }));
jest.mock('../chat-agent/chat-agent.service', () => ({
  __esModule: true,
  chatRunKey: (id: string) => `chat:${id}`,
}));
jest.mock('../coding/live-runs', () => ({
  __esModule: true,
  isRunActive: jest.fn(() => true),
  cancelRun: jest.fn(() => true),
}));
jest.mock('../chat-agent/chat-busy', () => ({
  __esModule: true,
  hasRemoteChatRun: jest.fn(async () => false),
}));

jest.mock('../../crossmodel/feedback/feedback.service', () => ({
  __esModule: true,
  FEEDBACK_TYPES: ['feature_request', 'bug_report', 'general_feedback', 'mishap', 'enhancement', 'research_idea'] as const,
  fileFeedbackTicket: jest.fn(),
  listFeedbackTickets: jest.fn(),
  updateFeedbackTicket: jest.fn(),
  isAdminUser: jest.fn(),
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

import { createPendingConfirmationTable } from './pending-confirmations.testkit';

const USER = 'owner-1';
const PROJ_OP = '98f3d74e-de36-40a8-8932-8ae5d6203f42';
const PROJ_OP_CHILD = '98f3d74e-sub0-40a8-8932-8ae5d6203f42';
const PROJ_CM = 'e5734bd2-7c44-4895-8204-84e456918f18';

const CHAT_OP_SUP = '5c3f302e-0b8c-413a-b22d-60b60b84445f';
const CHAT_OP_LANE = 'e89d5e23-1111-413a-b22d-60b60b84445f';
const CHAT_OP_SUBFOLDER_LANE = 'e89d5e23-2222-413a-b22d-60b60b84445f';
const CHAT_OP_CROSS_CHILD = 'e89d5e23-3333-413a-b22d-60b60b84445f';
const CHAT_CM_SUP = 'daee2916-fa75-4159-94a1-3d767abfd192';
const CHAT_FO = 'ed2795e4-ec81-41aa-a796-b2c168721fe5';
const CHAT_FLEET = 'c0e22e36-1c74-4295-8049-9b48335c6c37';
const CHAT_WORKSPACE = '2bf8393c-2fbf-431a-b903-7b220ac5b96a';
const CHAT_ORDINARY = '11111111-2222-4333-8444-555555555555';

const SCHED_OP = 'fcd4c126-84e5-4a60-b1e8-131dd6e36e75';
const SCHED_CM_SUP = '39f6670d-7497-448e-b50f-441c5236c4af';
const SCHED_FO = '6cc2af24-2c10-46d3-820d-4da0c1898ec3';
const SCHED_FLEET = 'acc91451-5b6a-4d29-ae9b-5e3bf3df352d';

const HOOK_OP = 'f5fa8188-3cb5-40e9-a604-145b75950801';
const HOOK_CM_WILDCARD = '3290bc52-e16d-479e-adbf-7fbc7aad536f';
const HOOK_FO_DIRECT = 'f4fae0fe-f6e8-4ec4-bd2a-d8fb149cdea3';
const HOOK_FLEET_WILDCARD = 'b23c7508-aaaa-4bbb-8ccc-dddddddddddd';

const WATCH_OP = 'aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const WATCH_CM = 'bbbb2222-cccc-4ddd-8eee-ffffffffffff';

const PROJECTS: Record<string, { id: string; userId: string; name: string; parentId: string | null }> = {
  [PROJ_OP]: { id: PROJ_OP, userId: USER, name: 'One Piece TCG', parentId: null },
  [PROJ_OP_CHILD]: { id: PROJ_OP_CHILD, userId: USER, name: 'OP-18 Subfolder', parentId: PROJ_OP },
  [PROJ_CM]: { id: PROJ_CM, userId: USER, name: 'crossmodel', parentId: null },
};

const CHATS: Record<string, {
  id: string; userId: string; projectId: string | null; parentChatId: string | null;
  isSupervisor: boolean; isProjectSupervisor: boolean; title: string;
}> = {
  [CHAT_OP_SUP]: { id: CHAT_OP_SUP, userId: USER, projectId: PROJ_OP, parentChatId: null, isSupervisor: false, isProjectSupervisor: true, title: 'One Piece TCG Supervisor' },
  [CHAT_OP_LANE]: { id: CHAT_OP_LANE, userId: USER, projectId: PROJ_OP, parentChatId: CHAT_OP_SUP, isSupervisor: false, isProjectSupervisor: false, title: 'OP-18 art byte gate' },
  [CHAT_OP_SUBFOLDER_LANE]: { id: CHAT_OP_SUBFOLDER_LANE, userId: USER, projectId: PROJ_OP_CHILD, parentChatId: null, isSupervisor: false, isProjectSupervisor: false, title: 'Subfolder worker' },
  [CHAT_OP_CROSS_CHILD]: { id: CHAT_OP_CROSS_CHILD, userId: USER, projectId: PROJ_CM, parentChatId: CHAT_OP_SUP, isSupervisor: false, isProjectSupervisor: false, title: 'Direct child in crossmodel' },
  [CHAT_CM_SUP]: { id: CHAT_CM_SUP, userId: USER, projectId: PROJ_CM, parentChatId: null, isSupervisor: false, isProjectSupervisor: true, title: 'crossmodel Supervisor' },
  [CHAT_FO]: { id: CHAT_FO, userId: USER, projectId: PROJ_CM, parentChatId: CHAT_FLEET, isSupervisor: false, isProjectSupervisor: false, title: 'Framework Operator' },
  [CHAT_FLEET]: { id: CHAT_FLEET, userId: USER, projectId: null, parentChatId: null, isSupervisor: true, isProjectSupervisor: false, title: 'Fleet Supervisor' },
  [CHAT_WORKSPACE]: { id: CHAT_WORKSPACE, userId: USER, projectId: null, parentChatId: null, isSupervisor: false, isProjectSupervisor: false, title: 'Morning Ops Briefing' },
  [CHAT_ORDINARY]: { id: CHAT_ORDINARY, userId: USER, projectId: PROJ_OP, parentChatId: null, isSupervisor: false, isProjectSupervisor: false, title: 'Ordinary chat' },
};

const SCHEDULES: Record<string, { id: string; userId: string; sessionId: string }> = {
  [SCHED_OP]: { id: SCHED_OP, userId: USER, sessionId: CHAT_OP_LANE },
  [SCHED_CM_SUP]: { id: SCHED_CM_SUP, userId: USER, sessionId: CHAT_CM_SUP },
  [SCHED_FO]: { id: SCHED_FO, userId: USER, sessionId: CHAT_FO },
  [SCHED_FLEET]: { id: SCHED_FLEET, userId: USER, sessionId: CHAT_FLEET },
};

const HOOKS: Record<string, { id: string; userId: string; targetChatId: string; projectId: string | null }> = {
  [HOOK_OP]: { id: HOOK_OP, userId: USER, targetChatId: CHAT_OP_SUP, projectId: PROJ_OP },
  [HOOK_CM_WILDCARD]: { id: HOOK_CM_WILDCARD, userId: USER, targetChatId: CHAT_CM_SUP, projectId: PROJ_CM },
  [HOOK_FO_DIRECT]: { id: HOOK_FO_DIRECT, userId: USER, targetChatId: CHAT_FO, projectId: null },
  [HOOK_FLEET_WILDCARD]: { id: HOOK_FLEET_WILDCARD, userId: USER, targetChatId: CHAT_FLEET, projectId: null },
};

const WATCHES: Record<string, { id: string; userId: string; targetChatId: string }> = {
  [WATCH_OP]: { id: WATCH_OP, userId: USER, targetChatId: CHAT_OP_LANE },
  [WATCH_CM]: { id: WATCH_CM, userId: USER, targetChatId: CHAT_FO },
};

const mockConfirmations = createPendingConfirmationTable();
const FULL_SUPERVISOR_GRANT = {
  allowedTools: [
    'send_chat_message', 'start_coding_session', 'schedule_message', 'cancel_schedule',
    'update_schedule', 'dispatch_platform_task', 'send_to_instance',
    'stop_run', 'answer_chat_question', 'approve_request', 'pause_schedule', 'resume_schedule',
    'set_chat_instructions', 'configure_workspace', 'import_repo',
  ],
  scheduleCap: 1440,
  source: 'manual',
};

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    pendingConfirmation: mockConfirmations.api,
    chatAutonomy: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.chatId === CHAT_OP_SUP || where.chatId === CHAT_FLEET || where.chatId === CHAT_ORDINARY) {
          return FULL_SUPERVISOR_GRANT;
        }
        return null;
      }),
      upsert: jest.fn(),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    activity: { create: jest.fn(async () => ({})) },
    crossModelChat: {
      findUnique: jest.fn(async ({ where }: any) => CHATS[where.id] ?? null),
      findMany: jest.fn(async ({ where, take }: any) =>
        Object.values(CHATS)
          .filter((c) => (!where?.userId || c.userId === where.userId) && (!where?.id?.startsWith || c.id.startsWith(where.id.startsWith)))
          .slice(0, take ?? 50),
      ),
      update: jest.fn(async () => ({})),
      count: jest.fn(async () => 0),
    },
    crossModelProject: {
      findUnique: jest.fn(async ({ where }: any) => PROJECTS[where.id] ?? null),
      findMany: jest.fn(async ({ where, take }: any) =>
        Object.values(PROJECTS)
          .filter((p) => (!where?.userId || p.userId === where.userId) && (!where?.id?.startsWith || p.id.startsWith(where.id.startsWith)))
          .slice(0, take ?? 50),
      ),
    },
    chatSchedule: {
      findUnique: jest.fn(async ({ where }: any) => SCHEDULES[where.id] ?? null),
      findFirst: jest.fn(async ({ where }: any) => {
        const s = SCHEDULES[where.id];
        return s && (!where.userId || s.userId === where.userId) ? s : null;
      }),
      findMany: jest.fn(async ({ where, take }: any) =>
        Object.values(SCHEDULES)
          .filter((s) => (!where?.userId || s.userId === where.userId) && (!where?.id?.startsWith || s.id.startsWith(where.id.startsWith)))
          .slice(0, take ?? 50),
      ),
    },
    eventHook: {
      findUnique: jest.fn(async ({ where }: any) => HOOKS[where.id] ?? null),
      findMany: jest.fn(async ({ where, take }: any) =>
        Object.values(HOOKS)
          .filter((h) => (!where?.userId || h.userId === where.userId) && (!where?.id?.startsWith || h.id.startsWith(where.id.startsWith)))
          .slice(0, take ?? 50),
      ),
    },
    driveWatch: {
      findUnique: jest.fn(async ({ where }: any) => WATCHES[where.id] ?? null),
      findMany: jest.fn(async ({ where, take }: any) =>
        Object.values(WATCHES)
          .filter((w) => (!where?.userId || w.userId === where.userId) && (!where?.id?.startsWith || w.id.startsWith(where.id.startsWith)))
          .slice(0, take ?? 50),
      ),
    },
  },
}));

import { executePlatformTool, executeConfirmedPlatformTool } from './platform-tools';
import { checkProjectSupervisorScope } from './autonomy.service';
import prisma from '../../../config/database';
import { ToolContext } from '../coding/tools';

function makeCtx(sessionId: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    worktree: '/wt',
    sessionId,
    userId: USER,
    permissionMode: 'auto',
    agentSurface: 'chat',
    emit: () => {},
    alwaysAllow: new Set<string>(),
    requestApproval: async () => 'allow' as const,
    execShell: async () => ({ stdout: '', stderr: '' }),
    ...overrides,
  } as unknown as ToolContext;
}

const humanTurn = (sessionId: string): ToolContext =>
  makeCtx(sessionId, { userTurnAt: new Date('2026-12-17T00:51:34Z'), machineTriggered: false });

const machineTurn = (sessionId: string): ToolContext =>
  makeCtx(sessionId, { userTurnAt: undefined, machineTriggered: true });

beforeEach(() => {
  jest.clearAllMocks();
  mockConfirmations.reset();
  svc.sendChatMessage.mockResolvedValue({ queued: true, chatId: 'x', mode: 'single_thinking' });
  svc.getChatStatus.mockImplementation(async ({ chatId }: any) => {
    const c = CHATS[chatId];
    return c ? { id: c.id, title: c.title, coding: null } : null;
  });
  svc.setChatScheduleEnabled.mockResolvedValue({ changed: true, schedule: { id: 's', enabled: false, lastStatus: 'paused', nextRunAt: null } });
  svc.updateProject.mockImplementation(async ({ projectId }: any) => ({ id: projectId, name: PROJECTS[projectId]?.name ?? projectId }));
  svc.archiveChat.mockImplementation(async ({ chatId, archived }: any) => ({ id: chatId, archived: archived !== false }));
  hooksSvc.updateHook.mockImplementation(async ({ hookId, enabled }: any) => ({ id: hookId, targetChatId: HOOKS[hookId]?.targetChatId ?? 'x', projectId: HOOKS[hookId]?.projectId ?? null, sourceChatId: null, eventTypes: ['run_completed'], debounceSec: 60, enabled: enabled !== false }));
  hooksSvc.unsubscribeHook.mockResolvedValue(true);
  driveWatchSvc.removeDriveWatch.mockResolvedValue(true);
  schedSvc.resolveScheduleIdForUser.mockImplementation(async (_u: string, raw: string) => {
    if (SCHEDULES[raw]) return raw;
    const m = Object.keys(SCHEDULES).filter((k) => k.startsWith(raw));
    return m.length === 1 ? m[0] : null;
  });
});

describe('Project Supervisor cross-project scope boundary', () => {
  describe('peer coordination & own-project autonomy stay frictionless', () => {
    it('allows send_chat_message to ANOTHER Project Supervisor card-free (peer synergy/coordination)', async () => {
      const out = await executePlatformTool(machineTurn(CHAT_OP_SUP), 'send_chat_message', {
        chatId: CHAT_CM_SUP,
        message: 'Coordinating shared API contract between One Piece TCG and crossmodel.',
      });
      expect(svc.sendChatMessage).toHaveBeenCalledTimes(1);
      expect(out).not.toContain('needsConfirmation');
      expect(out).not.toContain('cross_project_supervisor_scope');
    });

    it('allows send_chat_message to Fleet Supervisor card-free (report-up)', async () => {
      const out = await executePlatformTool(machineTurn(CHAT_OP_SUP), 'send_chat_message', {
        chatId: CHAT_FLEET,
        message: 'Escalating cross-project dependency for Fleet arbitration.',
      });
      expect(svc.sendChatMessage).toHaveBeenCalledTimes(1);
      expect(out).not.toContain('needsConfirmation');
      expect(out).not.toContain('cross_project_supervisor_scope');
    });

    it('allows control, schedule, project, hook, archive, and drive-watch mutations inside OWN project and nested child folders', async () => {
      // Own project schedule pause
      const r1 = await executePlatformTool(humanTurn(CHAT_OP_SUP), 'pause_schedule', { id: SCHED_OP });
      expect(JSON.parse(r1).ok).toBe(true);
      expect(svc.setChatScheduleEnabled).toHaveBeenCalledTimes(1);

      // Own project update_project
      const r2 = await executePlatformTool(humanTurn(CHAT_OP_SUP), 'update_project', { projectId: PROJ_OP, projectSupervisorEnabled: false });
      expect(r2).toContain('Updated project');
      expect(svc.updateProject).toHaveBeenCalledTimes(1);

      // Nested child folder update_project & archive_chat
      const r3 = await executePlatformTool(machineTurn(CHAT_OP_SUP), 'update_project', { projectId: PROJ_OP_CHILD, description: 'nested' });
      expect(r3).toContain('Updated project');
      const r4 = await executePlatformTool(machineTurn(CHAT_OP_SUP), 'archive_chat', { chatId: CHAT_OP_SUBFOLDER_LANE });
      expect(r4).toContain('Archived chat');

      // Own project hook_update
      const r5 = await executePlatformTool(machineTurn(CHAT_OP_SUP), 'hook_update', { hookId: HOOK_OP, enabled: false });
      expect(r5).toContain('PAUSED');
      expect(hooksSvc.updateHook).toHaveBeenCalledTimes(1);

      // Own project unsubscribe_drive_watch
      const r6 = await executePlatformTool(machineTurn(CHAT_OP_SUP), 'unsubscribe_drive_watch', { watchId: WATCH_OP });
      expect(r6).toContain('Removed Drive watch');
      expect(driveWatchSvc.removeDriveWatch).toHaveBeenCalledTimes(1);

      // Direct first-degree child spawned in another project stays controllable
      const vChild = await checkProjectSupervisorScope({ callerChatId: CHAT_OP_SUP, userId: USER, tool: 'stop_run', args: { chatId: CHAT_OP_CROSS_CHILD } });
      expect(vChild).toEqual({ allowed: true });
    });

    it('leaves Fleet Supervisor (isSupervisor: true) completely unrestricted across all projects', async () => {
      const r1 = await executePlatformTool(humanTurn(CHAT_FLEET), 'pause_schedule', { id: SCHED_CM_SUP });
      expect(JSON.parse(r1).ok).toBe(true);
      expect(svc.setChatScheduleEnabled).toHaveBeenCalledTimes(1);

      const r2 = await executePlatformTool(humanTurn(CHAT_FLEET), 'update_project', { projectId: PROJ_CM, projectSupervisorEnabled: false });
      expect(r2).toContain('Updated project');
      expect(svc.updateProject).toHaveBeenCalledTimes(1);

      const r3 = await executePlatformTool(humanTurn(CHAT_FLEET), 'hook_update', { hookId: HOOK_CM_WILDCARD, enabled: false });
      expect(r3).toContain('PAUSED');
      expect(hooksSvc.updateHook).toHaveBeenCalledTimes(1);
    });

    it('leaves ordinary non-supervisor chats with manual grants untouched', async () => {
      const v = await checkProjectSupervisorScope({ callerChatId: CHAT_ORDINARY, userId: USER, tool: 'pause_schedule', args: { id: SCHED_CM_SUP } });
      expect(v).toEqual({ allowed: true });
    });
  });

  describe('Dec 16 incident replay: cross-project control & shutdown mutations are fenced', () => {
    it('on a HUMAN turn, pause_schedule on another project (full id OR 8-char prefix) stages a [Cross-project] card instead of bypassing via pre-granted autonomy', async () => {
      const out = await executePlatformTool(humanTurn(CHAT_OP_SUP), 'pause_schedule', { id: SCHED_CM_SUP.slice(0, 8) });
      const parsed = JSON.parse(out);
      expect(parsed.ok).toBe(false);
      expect(parsed.needsConfirmation).toBe(true);
      expect(parsed.summary).toContain('[Cross-project: One Piece TCG → crossmodel]');
      expect(svc.setChatScheduleEnabled).not.toHaveBeenCalled();

      // Explicit owner confirmation executes cleanly on the next user turn (userTurnAt > card createdAt)
      const confirmed = await executePlatformTool(
        makeCtx(CHAT_OP_SUP, { userTurnAt: new Date(Date.now() + 60_000), machineTriggered: false }),
        'pause_schedule',
        { confirmationId: parsed.confirmationId },
      );
      expect(JSON.parse(confirmed).ok).toBe(true);
      expect(svc.setChatScheduleEnabled).toHaveBeenCalledTimes(1);
    });

    it('on a HUMAN turn, stop_run targeting Fleet Supervisor or Framework Operator stages a [Cross-project] card', async () => {
      const outFleet = JSON.parse(await executePlatformTool(humanTurn(CHAT_OP_SUP), 'stop_run', { chatId: CHAT_FLEET }));
      expect(outFleet.needsConfirmation).toBe(true);
      expect(outFleet.summary).toContain('[Cross-project: One Piece TCG → Fleet Supervisor]');

      const outFo = JSON.parse(await executePlatformTool(humanTurn(CHAT_OP_SUP), 'stop_run', { chatId: CHAT_FO }));
      expect(outFo.needsConfirmation).toBe(true);
      expect(outFo.summary).toContain('[Cross-project: One Piece TCG → crossmodel]');
    });

    it('on a MACHINE turn, cross-project pause_schedule / stop_run / send_chat_message-to-worker refuse cleanly with peer-coordination hint (no card spam)', async () => {
      const outSched = JSON.parse(await executePlatformTool(machineTurn(CHAT_OP_SUP), 'pause_schedule', { id: SCHED_FO }));
      expect(outSched.ok).toBe(false);
      expect(outSched.reason).toBe('cross_project_supervisor_scope');
      expect(outSched.needsConfirmation).toBeUndefined();
      expect(outSched.message).toMatch(/Project Supervisor.*send_chat_message.*Fleet Supervisor/i);
      expect(svc.setChatScheduleEnabled).not.toHaveBeenCalled();

      // Direct message to another project's non-supervisor worker lane is refused on machine turn
      const outWorker = JSON.parse(await executePlatformTool(machineTurn(CHAT_OP_SUP), 'send_chat_message', { chatId: CHAT_FO, message: 'Stop work' }));
      expect(outWorker.ok).toBe(false);
      expect(outWorker.reason).toBe('cross_project_supervisor_scope');
      expect(outWorker.message).toMatch(/Project Supervisor directly/i);
      expect(svc.sendChatMessage).not.toHaveBeenCalled();

      // Ungrouped Workspace chat is also outside project scope
      const vWs = await checkProjectSupervisorScope({ callerChatId: CHAT_OP_SUP, userId: USER, tool: 'stop_run', args: { chatId: CHAT_WORKSPACE } });
      expect(vWs.allowed).toBe(false);
      if (!vWs.allowed) expect(vWs.targetProjectName).toBe('ungrouped / Workspace');
    });

    it('refuses cross-project update_project, hook_update (full & 8-char prefix), hook_unsubscribe, archive_chat, and unsubscribe_drive_watch', async () => {
      const rProj = JSON.parse(await executePlatformTool(humanTurn(CHAT_OP_SUP), 'update_project', { projectId: PROJ_CM, projectSupervisorEnabled: false }));
      expect(rProj.ok).toBe(false);
      expect(rProj.reason).toBe('cross_project_supervisor_scope');
      expect(svc.updateProject).not.toHaveBeenCalled();

      // 8-char prefix on crossmodel wildcard hook
      const rHook1 = JSON.parse(await executePlatformTool(humanTurn(CHAT_OP_SUP), 'hook_update', { hookId: HOOK_CM_WILDCARD.slice(0, 8), enabled: false }));
      expect(rHook1.ok).toBe(false);
      expect(rHook1.reason).toBe('cross_project_supervisor_scope');
      expect(hooksSvc.updateHook).not.toHaveBeenCalled();

      // Direct-wake hook on Framework Operator (projectId: null, targetChat in crossmodel)
      const rHook2 = JSON.parse(await executePlatformTool(humanTurn(CHAT_OP_SUP), 'hook_unsubscribe', { hookId: HOOK_FO_DIRECT }));
      expect(rHook2.ok).toBe(false);
      expect(rHook2.reason).toBe('cross_project_supervisor_scope');
      expect(hooksSvc.unsubscribeHook).not.toHaveBeenCalled();

      // Fleet Supervisor wildcard hook
      const rHook3 = JSON.parse(await executePlatformTool(humanTurn(CHAT_OP_SUP), 'hook_update', { hookId: HOOK_FLEET_WILDCARD, enabled: false }));
      expect(rHook3.ok).toBe(false);
      expect(rHook3.reason).toBe('cross_project_supervisor_scope');
      expect(hooksSvc.updateHook).not.toHaveBeenCalled();

      // Archive another project's chat
      const rArch = JSON.parse(await executePlatformTool(humanTurn(CHAT_OP_SUP), 'archive_chat', { chatId: CHAT_FO }));
      expect(rArch.ok).toBe(false);
      expect(rArch.reason).toBe('cross_project_supervisor_scope');
      expect(svc.archiveChat).not.toHaveBeenCalled();

      // Remove another project's Drive watch
      const rWatch = JSON.parse(await executePlatformTool(humanTurn(CHAT_OP_SUP), 'unsubscribe_drive_watch', { watchId: WATCH_CM }));
      expect(rWatch.ok).toBe(false);
      expect(rWatch.reason).toBe('cross_project_supervisor_scope');
      expect(driveWatchSvc.removeDriveWatch).not.toHaveBeenCalled();
    });

    it('honors explicit owner confirmation (ownerConfirmed: true — REST confirm / post-card consume) for the fenced direct mutators instead of dead-ending', async () => {
      const confirmedCtx = makeCtx(CHAT_OP_SUP, {
        userTurnAt: new Date(Date.now() + 60_000),
        machineTriggered: false,
        ownerConfirmed: true,
      });

      const rProj = await executeConfirmedPlatformTool(confirmedCtx, 'update_project', { projectId: PROJ_CM, projectSupervisorEnabled: false });
      expect(rProj).toContain('Updated project');
      expect(svc.updateProject).toHaveBeenCalledTimes(1);

      const rArch = await executeConfirmedPlatformTool(confirmedCtx, 'archive_chat', { chatId: CHAT_FO });
      expect(rArch).toContain('Archived chat');
      expect(svc.archiveChat).toHaveBeenCalledTimes(1);

      const rHook = await executeConfirmedPlatformTool(confirmedCtx, 'hook_update', { hookId: HOOK_CM_WILDCARD, enabled: false });
      expect(rHook).toContain('PAUSED');
      expect(hooksSvc.updateHook).toHaveBeenCalledTimes(1);

      const rWatch = await executeConfirmedPlatformTool(confirmedCtx, 'unsubscribe_drive_watch', { watchId: WATCH_CM });
      expect(rWatch).toContain('Removed Drive watch');
      expect(driveWatchSvc.removeDriveWatch).toHaveBeenCalledTimes(1);
    });

    it('fails closed when the caller-row DB lookup throws a transient error', async () => {
      (prisma.crossModelChat.findUnique as jest.Mock).mockRejectedValueOnce(new Error('transient connection reset'));
      const verdict = await checkProjectSupervisorScope({
        callerChatId: CHAT_OP_SUP,
        userId: USER,
        tool: 'pause_schedule',
        args: { id: SCHED_CM_SUP },
      });
      expect(verdict.allowed).toBe(false);
      if (!verdict.allowed) {
        expect(verdict.reason).toBe('project supervisor scope verification failed');
      }
    });
  });
});
