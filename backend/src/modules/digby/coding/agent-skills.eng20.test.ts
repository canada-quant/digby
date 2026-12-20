/**
 * ENG-20 — propose_skill at the agent-loop seam, over a REAL agent loop and a
 * mocked model turn (the ENG-6 agent-skills harness). The run-skills loader and
 * the proposal executor run for real; the stubs are the user-skill index, the
 * registry index, the chat / agent reads and the suggestion write.
 *
 * Pins:
 *  - an ATTENDED chat lead is offered propose_skill (with the prompt guide),
 *    even when the owner has no skills, and a call lands as a pending
 *    suggestion with the chat as its source — the explicit-request trigger
 *    reads the owner's own message; the multi-step trigger counts the run's
 *    real tool calls;
 *  - a named agent's proposal carries the agent;
 *  - UNATTENDED runs (no user turn, a machine trigger, an owner dispatch), a
 *    GHOST chat, a Digby KIDS account, a worker and a shared-chat
 *    participant's turn are never offered it.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockChatFind: jest.Mock = jest.fn();
const mockAgentFind: jest.Mock = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { crossModelChat: { findFirst: (...a: any[]) => mockChatFind(...a) }, namedAgent: { findFirst: (...a: any[]) => mockAgentFind(...a) } },
}));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() },
}));
jest.mock('../../crossmodel/github/github-mcp', () => ({ searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn() }));
jest.mock('../../crossmodel/google/google-mcp', () => ({
  resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(),
  getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(),
  getDocContent: jest.fn(), getSheetData: jest.fn(),
}));
jest.mock('../../crossmodel/slack/slack-mcp', () => ({ searchMessages: jest.fn(), listChannels: jest.fn(), getChannelHistory: jest.fn() }));
jest.mock('../../crossmodel/asana/asana-mcp', () => ({ searchTasks: jest.fn(), listMyTasks: jest.fn(), listProjects: jest.fn() }));
jest.mock('../../crossmodel/x/x-mcp', () => ({ search: jest.fn(), getUserProfile: jest.fn(), getTrends: jest.fn() }));
jest.mock('../../crossmodel/xero/xero-mcp', () => ({ getOrganisation: jest.fn(), getContacts: jest.fn(), getInvoices: jest.fn() }));
jest.mock('../../crossmodel/plaid/plaid-mcp', () => ({ getAccounts: jest.fn(), getBalances: jest.fn(), getTransactions: jest.fn() }));
jest.mock('../../crossmodel/imessage/imessage.service', () => ({ getPrimaryAgent: jest.fn(), isOnline: jest.fn() }));
jest.mock('../../crossmodel/imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));

const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return { ...actual, seatUnservableReason: async () => null, runModelTurn: (...a: any[]) => mockRunModelTurn(...a) };
});
const mockExecuteCodingTool: jest.Mock = jest.fn(async () => 'ok');
jest.mock('./tools', () => {
  const actual = jest.requireActual('./tools');
  return { ...actual, executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...a) };
});
const _store = new Map<string, any>();
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, value); }),
}));
jest.mock('./run-journal.service', () => ({ __esModule: true, getRecentJournalEntries: jest.fn(async () => []), formatJournalBlock: jest.fn(() => '') }));
jest.mock('./coding-memory.service', () => ({
  __esModule: true,
  getUserCodingMemory: jest.fn(async () => null),
  getProjectMemory: jest.fn(async () => null),
  getSessionMemory: jest.fn(async () => null),
  formatCodingMemoryBlock: jest.fn(() => ''),
}));
jest.mock('./scaffolding.service', () => ({
  __esModule: true,
  assessDocsHealth: jest.fn(async () => ({ drift: [], nudgeSilenced: true, commandsUserOwned: false, autoRefreshable: true })),
}));
jest.mock('./container.service', () => ({ __esModule: true, ensureSessionContainer: jest.fn(async () => false), execInContainer: jest.fn(), isContainerMode: jest.fn(() => false) }));
jest.mock('./session-credentials', () => ({ __esModule: true, gatherSessionCredentialEnv: jest.fn(async () => ({})), credentialEnvNote: jest.fn(() => '') }));
jest.mock('./code-index.service', () => ({ __esModule: true, kickCodeIndexSync: jest.fn(), buildCodeMatchesBlock: jest.fn(async () => '') }));
jest.mock('../../crossmodel/github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('./datetime-context', () => ({
  __esModule: true,
  loadUserTimezone: jest.fn(async () => 'UTC'),
  buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0), buildSessionMemoryInventory: jest.fn(async () => '') }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordRunSpend: jest.fn(),
  noteSeatFallback: jest.fn(),
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', GOAL_CONTINUE: 'goal_continue', NO_PROGRESS_BRAKE: 'no_progress_brake', CONTEXT_BUDGET: 'context_budget' },
}));
jest.mock('./plan.service', () => ({ __esModule: true, ...(jest.requireActual('./plan.service')), getPlan: jest.fn(async () => null) }));

// The storage reads / writes on the skills path (everything else runs for real).
const mockUserSkillIndex: jest.Mock = jest.fn();
jest.mock('../../crossmodel/skills/user-skills.service', () => ({
  __esModule: true,
  userSkillIndexForRun: (...a: any[]) => mockUserSkillIndex(...a),
  userSkillBodyForRun: jest.fn(async () => null),
  createUserSkill: jest.fn(),
}));
jest.mock('../../crossmodel/skills/skill-registry.service', () => ({
  __esModule: true,
  registrySkillIndexForRun: jest.fn(async () => ({ entries: [], refused: [] })),
  registrySkillBodyForRun: jest.fn(),
}));
const mockCreateSuggestion: jest.Mock = jest.fn();
jest.mock('../../crossmodel/skills/skill-suggestions.service', () => {
  const actual = jest.requireActual('../../crossmodel/skills/skill-suggestions.service');
  return { ...actual, createSuggestionFromRun: (...a: any[]) => mockCreateSuggestion(...a) };
});

import os from 'os';
import { runCodingAgent, runChatWorker } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';

const USER = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHAT: AgentProfile = {
  kind: 'chat', maxSteps: 8, maxDelegations: 0, contextCharBudget: 1_000_000, runDeadlineMs: 480_000,
  workspaceTools: false, planReminders: false, memorySource: 'chat',
};
const CHATS: Record<string, { id: string; ghostMode: boolean; namedAgentId: string | null }> = {
  'chat-1': { id: 'chat-1', ghostMode: false, namedAgentId: null },
  'chat-ghost': { id: 'chat-ghost', ghostMode: true, namedAgentId: null },
  'chat-agent': { id: 'chat-agent', ghostMode: false, namedAgentId: 'agent-1' },
};

const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: os.tmpdir(), sessionId: 'chat-1', projectId: 'p1', userId: USER,
  permissionMode: 'ask', model: 'kimi-k3', projectName: 'test', branch: 'main',
  profile: CHAT, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Build the weekly report.',
  userTurnAt: new Date('2026-11-20T12:00:00Z'), emit: jest.fn(), ...over,
});
const call = (id: string, name: string, args: Record<string, unknown>) => ({ content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
const textTurn = (t: string) => ({ content: t, reasoning: '', toolCalls: [], finishReason: 'stop' });
const script = (turns: any[]) => {
  let i = 0;
  mockRunModelTurn.mockImplementation(async (_p: any, _m: any, tools: any) => (tools && i < turns.length ? turns[i++] : textTurn('done')));
};
const toolNamesOf = (c: any[]): string[] => ((c[2] ?? []) as any[]).map((t) => t?.function?.name).filter(Boolean);
const systemOf = (c: any[]): string => String(((c[1] ?? []) as any[]).find((m: any) => m?.role === 'system')?.content ?? '');
const toolResult = (id: string): string => {
  for (const c of mockRunModelTurn.mock.calls) {
    const m = ((c[1] ?? []) as any[]).find((x: any) => x?.role === 'tool' && x?.tool_call_id === id);
    if (m) return typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  }
  return '';
};
const DRAFT = { name: 'weekly-report', description: 'Build the weekly sales report.', instructions: '1. Export.\n2. Chart.', reason: 'Recurring.' };

const ENV = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  _store.clear();
  process.env = { ...ENV };
  delete process.env.TOOL_GROUPS_ALWAYS;
  delete process.env.TOOL_GROUPS_DISABLED;
  mockUserSkillIndex.mockResolvedValue({ isChild: false, skills: [] });
  mockChatFind.mockImplementation(async ({ where }: any) => CHATS[where.id] ?? null);
  mockAgentFind.mockResolvedValue({ id: 'agent-1', name: 'Sales Scout' });
  mockCreateSuggestion.mockResolvedValue({ ok: true, suggestionId: 'sug-1', duplicate: false, scan: { verdict: 'clean', counts: { block: 0, warn: 0 } } });
});
afterEach(() => { process.env = ENV; });

describe('ENG-20 propose_skill × the agent loop', () => {
  it('an attended chat lead with no skills is offered propose_skill; the owner\'s request lands as a pending suggestion', async () => {
    script([call('p1', 'propose_skill', { ...DRAFT, trigger: 'user_request' })]);
    await runCodingAgent(makeInput({ userMessage: 'That worked — save this as a skill.' }));
    const first = mockRunModelTurn.mock.calls[0];
    expect(toolNamesOf(first)).toContain('propose_skill');
    expect(toolNamesOf(first)).not.toContain('load_skill');
    expect(systemOf(first)).toContain('## Proposing skills');
    expect(systemOf(first)).not.toContain('## Skills (load on demand)');
    expect(mockCreateSuggestion).toHaveBeenCalledWith(
      { userId: USER, sourceChatId: 'chat-1', agent: null },
      expect.objectContaining({ name: 'weekly-report', trigger: 'user_request', rationale: 'Recurring.' }),
    );
    expect(JSON.parse(toolResult('p1'))).toMatchObject({ ok: true, status: 'pending', suggestionId: 'sug-1' });
  });

  it('"reusable" counts the run\'s real tool calls: refused at the start, accepted after three', async () => {
    script([
      call('r0', 'propose_skill', { ...DRAFT, trigger: 'reusable' }),
      call('a', 'search_memory', { query: 'q1' }),
      call('b', 'search_memory', { query: 'q2' }),
      call('c', 'search_memory', { query: 'q3' }),
      call('r1', 'propose_skill', { ...DRAFT, trigger: 'reusable' }),
    ]);
    await runCodingAgent(makeInput());
    expect(JSON.parse(toolResult('r0'))).toMatchObject({ ok: false, reason: 'trigger_not_met' });
    expect(JSON.parse(toolResult('r1'))).toMatchObject({ ok: true });
    expect(mockCreateSuggestion).toHaveBeenCalledTimes(1);
  });

  it('a named agent\'s proposal is labelled with the agent', async () => {
    script([call('p1', 'propose_skill', { ...DRAFT, trigger: 'user_request' })]);
    await runCodingAgent(makeInput({ sessionId: 'chat-agent', userMessage: 'Save that as a skill.' }));
    expect(mockCreateSuggestion).toHaveBeenCalledWith({ userId: USER, sourceChatId: 'chat-agent', agent: { id: 'agent-1', name: 'Sales Scout' } }, expect.anything());
  });

  it.each([
    ['an unattended run (no user turn)', { userTurnAt: undefined }],
    ['a machine-triggered run', { machineTriggered: true }],
    ['an owner dispatch', { ownerDispatch: true }],
    ['a ghost chat', { sessionId: 'chat-ghost' }],
    ['a shared-chat participant\'s turn (even a widened one that keeps the skills group)', { sharedToolPolicy: { names: ['propose_skill', 'load_skill'], groups: ['skills'], widened: true } }],
  ])('%s is never offered propose_skill', async (_label, over) => {
    script([call('x', 'propose_skill', { ...DRAFT, trigger: 'user_request' })]);
    await runCodingAgent(makeInput({ userMessage: 'save this as a skill', ...(over as Partial<AgentRunInput>) }));
    for (const c of mockRunModelTurn.mock.calls) {
      expect(toolNamesOf(c)).not.toContain('propose_skill');
      expect(systemOf(c)).not.toContain('## Proposing skills');
    }
    expect(mockCreateSuggestion).not.toHaveBeenCalled();
  });

  it('a Digby Kids account and a worker are never offered it', async () => {
    script([]);
    mockUserSkillIndex.mockResolvedValue({ isChild: true, skills: [] });
    await runCodingAgent(makeInput({ userMessage: 'save this as a skill' }));
    mockUserSkillIndex.mockResolvedValue({ isChild: false, skills: [] });
    await runChatWorker(makeInput({ userMessage: 'save this as a skill' }), 'web_researcher');
    for (const c of mockRunModelTurn.mock.calls) expect(toolNamesOf(c)).not.toContain('propose_skill');
    expect(mockCreateSuggestion).not.toHaveBeenCalled();
  });
});
