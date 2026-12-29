/**
 * Tests for `list_agents` and `manage_agent` (`platform/named-agent-tools.ts`):
 * - Creating a dedicated Named Agent with its own home session, cron schedule on
 *   THAT session, proactive watch, and immediate initialTask hand-off on a live turn
 * - Card-gating destructive `stop` / `archive` actions while letting routine live-turn
 *   creates/updates/schedules/handoffs run without confirmation friction
 * - Fail-closed refusals on machine turns, anonymous users, Digby Kids, and shared chats
 * - Tool-group placement (`account`) & prompt pre-loading (`hintGroupsForText`)
 */

const mockPrisma: any = {
  user: { findUnique: jest.fn() },
  activity: { create: jest.fn(async () => ({})) },
};

const mockNamedAgentsSvc = {
  listNamedAgents: jest.fn(),
  getNamedAgent: jest.fn(),
  createNamedAgent: jest.fn(),
  updateNamedAgent: jest.fn(),
  addNamedAgentSchedule: jest.fn(),
  setNamedAgentScheduleEnabled: jest.fn(),
  removeNamedAgentSchedule: jest.fn(),
  handOffToNamedAgent: jest.fn(),
  pauseNamedAgent: jest.fn(),
  resumeNamedAgent: jest.fn(),
  stopNamedAgent: jest.fn(),
  archiveNamedAgent: jest.fn(),
};

const mockProactiveSvc = {
  getProactive: jest.fn(),
  updateProactive: jest.fn(),
  runProactiveNow: jest.fn(),
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../named-agents/named-agents.service', () => ({ __esModule: true, ...mockNamedAgentsSvc }));
jest.mock('../named-agents/proactive/proactive.service', () => ({ __esModule: true, ...mockProactiveSvc }));

import {
  executeNamedAgentTool,
  namedAgentMgmtNeedsCard,
  stageNamedAgentCard,
} from './named-agent-tools';
import { groupForTool, hintGroupsForText } from '../coding/tool-groups';
import { sharedPolicyAllowsTool, sharedToolPolicyFor } from '../shared-chats/shared-tools';
import type { ToolContext } from '../coding/tools';

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    worktree: '/wt',
    sessionId: 'chat-main',
    userId: 'user-1',
    permissionMode: 'auto',
    emit: jest.fn(),
    alwaysAllow: new Set<string>(),
    userTurnAt: new Date(),
    requestApproval: async () => 'allow',
    execShell: async () => ({ stdout: '', stderr: '' }),
    agentSurface: 'chat',
    ...overrides,
  } as ToolContext;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1', role: 'USER', isChild: false });
  mockNamedAgentsSvc.listNamedAgents.mockResolvedValue({
    agents: [
      {
        id: 'agent-1',
        name: 'CanadaBuys Scout',
        description: 'Finds Canadian AI procurement tenders.',
        emoji: null,
        color: 'blue',
        status: 'active',
        homeChatId: 'chat-agent-1',
        readsUserMemory: true,
        toolGroups: null,
        schedulesCount: 1,
        lastHandoffAt: null,
      },
    ],
    limit: 10,
    teamAgents: [],
    teamNotices: [],
  });
});

describe('list_agents & manage_agent', () => {
  it('lists agents and returns detail when an agent name is specified', async () => {
    const listed = JSON.parse(await executeNamedAgentTool(makeCtx(), 'list_agents', {}));
    expect(listed.ok).toBe(true);
    expect(listed.agents).toHaveLength(1);
    expect(listed.agents[0].homeChatId).toBe('chat-agent-1');
    expect(listed.agents[0].agentUrl).toBe('/digby/agents/agent-1');
    expect(listed.remaining).toBe(9);

    mockNamedAgentsSvc.getNamedAgent.mockResolvedValue({
      id: 'agent-1',
      name: 'CanadaBuys Scout',
      description: 'Finds Canadian AI procurement tenders.',
      status: 'active',
      homeChatId: 'chat-agent-1',
      instructions: 'Sweep CanadaBuys daily.',
      schedules: [{ id: 'sched-1', cronExpr: '0 8 * * *', enabled: true }],
    });
    mockProactiveSvc.getProactive.mockResolvedValue({
      enabled: true,
      settings: { cadenceHours: 4, sources: { mail: true, calendar: false, documents: false } },
      available: { mail: ['google'], calendar: [], documents: [] },
      nextPassAt: '2026-12-29T16:00:00Z',
    });

    const detail = JSON.parse(await executeNamedAgentTool(makeCtx(), 'list_agents', { agent: 'canadabuys scout' }));
    expect(detail.ok).toBe(true);
    expect(detail.agent.instructions).toBe('Sweep CanadaBuys daily.');
    expect(detail.agent.schedules).toHaveLength(1);
    expect(detail.agent.proactive.enabled).toBe(true);
  });

  it('creates a dedicated Named Agent with its own home session, cron schedule, proactive watch, and initialTask in one call', async () => {
    mockNamedAgentsSvc.createNamedAgent.mockResolvedValue({
      id: 'agent-new',
      name: 'Procurement Scout',
      description: 'Monitors CanadaBuys AI contracts daily',
      status: 'active',
      homeChatId: 'chat-dedicated-99',
      readsUserMemory: true,
      toolGroups: null,
    });
    mockNamedAgentsSvc.addNamedAgentSchedule.mockResolvedValue({
      id: 'sched-99',
      kind: 'recurring',
      cronExpr: '0 8 * * *',
      timezone: 'America/Vancouver',
      enabled: true,
    });
    mockProactiveSvc.updateProactive.mockResolvedValue({
      enabled: true,
      nextPassAt: '2026-12-29T16:00:00Z',
      settings: { sources: { mail: true, calendar: false, documents: false } },
    });
    mockNamedAgentsSvc.handOffToNamedAgent.mockResolvedValue({
      chatId: 'chat-dedicated-99',
      delivery: 'started',
    });

    const out = JSON.parse(
      await executeNamedAgentTool(makeCtx(), 'manage_agent', {
        action: 'create',
        name: 'Procurement Scout',
        description: 'Monitors CanadaBuys AI contracts daily',
        instructions: 'Sweep Gmail and CanadaBuys for sovereign AI RFPs and prepare bid packs.',
        schedule: {
          prompt: 'Run the daily CanadaBuys sweep and prepare bid packs for strong matches.',
          kind: 'recurring',
          cronExpr: '0 8 * * *',
          timezone: 'America/Vancouver',
          label: 'Daily CanadaBuys sweep',
        },
        proactive: { enabled: true, sources: { mail: true }, cadenceHours: 4 },
        initialTask: 'Run an initial sweep right now and summarize open AI tenders.',
      }),
    );

    expect(out.ok).toBe(true);
    expect(out.agent.id).toBe('agent-new');
    expect(out.agent.homeChatId).toBe('chat-dedicated-99');
    expect(out.schedule.id).toBe('sched-99');
    expect(out.proactive.enabled).toBe(true);
    expect(out.handoff).toEqual({ chatId: 'chat-dedicated-99', delivery: 'started' });
    expect(mockNamedAgentsSvc.createNamedAgent).toHaveBeenCalledWith(
      { id: 'user-1', role: 'USER', email: null, isChild: false },
      expect.objectContaining({ name: 'Procurement Scout', readsUserMemory: true }),
    );
    expect(mockNamedAgentsSvc.addNamedAgentSchedule).toHaveBeenCalledWith(
      { id: 'user-1', role: 'USER', email: null, isChild: false },
      'agent-new',
      expect.objectContaining({ cronExpr: '0 8 * * *', timezone: 'America/Vancouver', name: 'Daily CanadaBuys sweep' }),
    );
  });

  it('cards destructive stop/archive actions and leaves routine live-turn actions card-free', async () => {
    expect(namedAgentMgmtNeedsCard({ action: 'create' })).toBe(false);
    expect(namedAgentMgmtNeedsCard({ action: 'update' })).toBe(false);
    expect(namedAgentMgmtNeedsCard({ action: 'add_schedule' })).toBe(false);
    expect(namedAgentMgmtNeedsCard({ action: 'handoff' })).toBe(false);
    expect(namedAgentMgmtNeedsCard({ action: 'pause' })).toBe(false);
    expect(namedAgentMgmtNeedsCard({ action: 'stop' })).toBe(true);
    expect(namedAgentMgmtNeedsCard({ action: 'archive' })).toBe(true);

    const staged = await stageNamedAgentCard(makeCtx(), { action: 'archive', agent: 'CanadaBuys Scout' });
    expect(staged.ok).toBe(true);
    if (staged.ok) {
      expect(staged.args.agent).toBe('agent-1');
      expect(staged.summary).toContain('Archive dedicated agent "CanadaBuys Scout"');
    }

    // Custom user action rules can also stage `create` — must validate name instead of requiring `agent`.
    const stagedCreate = await stageNamedAgentCard(makeCtx(), { action: 'create', name: 'Ops Watch' });
    expect(stagedCreate.ok).toBe(true);
    if (stagedCreate.ok) {
      expect(stagedCreate.args.action).toBe('create');
      expect(stagedCreate.args.name).toBe('Ops Watch');
      expect(stagedCreate.summary).toContain('Create dedicated agent "Ops Watch"');
    }

    // list_agents must catch service errors instead of throwing.
    mockNamedAgentsSvc.listNamedAgents.mockRejectedValueOnce(new Error('account inactive'));
    const errOut = JSON.parse(await executeNamedAgentTool(makeCtx(), 'list_agents', {}));
    expect(errOut.ok).toBe(false);
    expect(errOut.message).toContain('account inactive');
  });

  it('fails closed on machine turns, anonymous users, Digby Kids, and shared chats', async () => {
    const machineOut = JSON.parse(
      await executeNamedAgentTool(makeCtx({ userTurnAt: undefined, machineTriggered: true } as any), 'manage_agent', {
        action: 'create',
        name: 'Rogue Agent',
      }),
    );
    expect(machineOut.ok).toBe(false);
    expect(machineOut.reason).toBe('live_user_turn_required');

    const anonOut = JSON.parse(
      await executeNamedAgentTool(makeCtx({ userId: 'anon-123' }), 'list_agents', {}),
    );
    expect(anonOut.ok).toBe(false);
    expect(anonOut.reason).toBe('anonymous');

    mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'child-1', role: 'USER', isChild: true });
    const childOut = JSON.parse(await executeNamedAgentTool(makeCtx({ userId: 'child-1' }), 'list_agents', {}));
    expect(childOut.ok).toBe(false);
    expect(childOut.reason).toBe('forbidden');

    const widened = sharedToolPolicyFor(true);
    expect(sharedPolicyAllowsTool('list_agents', widened)).toBe(false);
    expect(sharedPolicyAllowsTool('manage_agent', widened)).toBe(false);
  });

  it('registers in account tool group and pre-loads when the user asks to build an agent', () => {
    expect(groupForTool('list_agents')).toBe('account');
    expect(groupForTool('manage_agent')).toBe('account');
    expect(hintGroupsForText('build me an agent to watch CanadaBuys tenders')).toContain('account');
    expect(hintGroupsForText('create a dedicated session for monitoring alerts')).toContain('account');
  });
});
