/**
 * SUP-6 — per-app identity at the agent-loop seam, over a REAL agent loop and
 * a mocked model turn (the CHAT-14 shared-tools.agent-loop harness; its mock
 * header is reused verbatim, re-pathed). Enforced twice in coding/agent.ts:
 * the tool list a team member's run is offered, and every call at execution.
 */

jest.mock('../../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() },
}));
jest.mock('../../github/github-mcp', () => ({ searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn() }));
jest.mock('../../google/google-mcp', () => ({
  resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(),
  getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(),
  getDocContent: jest.fn(), getSheetData: jest.fn(),
}));
jest.mock('../../slack/slack-mcp', () => ({ searchMessages: jest.fn(), listChannels: jest.fn(), getChannelHistory: jest.fn() }));
jest.mock('../../asana/asana-mcp', () => ({ searchTasks: jest.fn(), listMyTasks: jest.fn(), listProjects: jest.fn() }));
jest.mock('../../x/x-mcp', () => ({ search: jest.fn(), getUserProfile: jest.fn(), getTrends: jest.fn() }));
jest.mock('../../xero/xero-mcp', () => ({ getOrganisation: jest.fn(), getContacts: jest.fn(), getInvoices: jest.fn() }));
jest.mock('../../plaid/plaid-mcp', () => ({ getAccounts: jest.fn(), getBalances: jest.fn(), getTransactions: jest.fn() }));
jest.mock('../../imessage/imessage.service', () => ({ getPrimaryAgent: jest.fn(), isOnline: jest.fn() }));
jest.mock('../../imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));

const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('../../../digby/coding/coding-model', () => {
  const actual = jest.requireActual('../../../digby/coding/coding-model');
  return { ...actual, seatUnservableReason: async () => null, runModelTurn: (...a: any[]) => mockRunModelTurn(...a) };
});
const mockExecuteCodingTool: jest.Mock = jest.fn(async () => 'ok');
jest.mock('../../../digby/coding/tools', () => {
  const actual = jest.requireActual('../../../digby/coding/tools');
  return { ...actual, executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...a) };
});
const _store = new Map<string, any>();
jest.mock('../../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, value); }),
}));
jest.mock('../../../digby/coding/run-journal.service', () => ({ __esModule: true, getRecentJournalEntries: jest.fn(async () => []), formatJournalBlock: jest.fn(() => '') }));
jest.mock('../../../digby/coding/coding-memory.service', () => ({
  __esModule: true,
  getUserCodingMemory: jest.fn(async () => null),
  getProjectMemory: jest.fn(async () => null),
  getSessionMemory: jest.fn(async () => null),
  formatCodingMemoryBlock: jest.fn(() => ''),
}));
jest.mock('../../../digby/coding/scaffolding.service', () => ({
  __esModule: true,
  assessDocsHealth: jest.fn(async () => ({ drift: [], nudgeSilenced: true, commandsUserOwned: false, autoRefreshable: true })),
}));
jest.mock('../../../digby/coding/container.service', () => ({ __esModule: true, ensureSessionContainer: jest.fn(async () => false), execInContainer: jest.fn(), isContainerMode: jest.fn(() => false) }));
jest.mock('../../../digby/coding/session-credentials', () => ({ __esModule: true, gatherSessionCredentialEnv: jest.fn(async () => ({})), credentialEnvNote: jest.fn(() => '') }));
jest.mock('../../../digby/coding/code-index.service', () => ({ __esModule: true, kickCodeIndexSync: jest.fn(), buildCodeMatchesBlock: jest.fn(async () => '') }));
jest.mock('../../github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('../../../digby/coding/datetime-context', () => ({
  __esModule: true,
  loadUserTimezone: jest.fn(async () => 'UTC'),
  buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('../../../digby/coding/coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0), buildSessionMemoryInventory: jest.fn(async () => '') }));
jest.mock('../../../digby/coding/verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('../../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordRunSpend: jest.fn(),
  noteSeatFallback: jest.fn(),
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', GOAL_CONTINUE: 'goal_continue', NO_PROGRESS_BRAKE: 'no_progress_brake', CONTEXT_BUDGET: 'context_budget' },
}));
jest.mock('../../../digby/coding/plan.service', () => ({ __esModule: true, ...(jest.requireActual('../../../digby/coding/plan.service')), getPlan: jest.fn(async () => null) }));

// The user-skill STORAGE reads (the only stub on the skills path).
const mockUserSkillIndex: jest.Mock = jest.fn();
const mockUserSkillBody: jest.Mock = jest.fn();
jest.mock('../../skills/user-skills.service', () => ({
  __esModule: true,
  userSkillIndexForRun: (...a: any[]) => mockUserSkillIndex(...a),
  userSkillBodyForRun: (...a: any[]) => mockUserSkillBody(...a),
}));


const mockExecuteIntegrationTool: jest.Mock = jest.fn(async (userId: string, tool: string) => JSON.stringify({ ok: true, tool, ranAs: userId }));
jest.mock('../../../digby/coding/coding-integrations', () => {
  const actual = jest.requireActual('../../../digby/coding/coding-integrations');
  return { ...actual, executeIntegrationTool: (...a: any[]) => mockExecuteIntegrationTool(...a) };
});
const mockRegister: jest.Mock = jest.fn(async (input: any) => ({ confirmationId: 'cf_owner_1', summary: input.summary, expiresInMinutes: 10, expiresAt: 1 }));
jest.mock('../../../digby/platform/pending-confirmations', () => ({
  ...jest.requireActual('../../../digby/platform/pending-confirmations'),
  registerPendingConfirmation: (...a: any[]) => mockRegister(...a),
}));
const mockBotPost: jest.Mock = jest.fn(async () => '1700.01');
jest.mock('../../channel-agents/slack-teammate', () => ({ slackPostTeammate: (...a: any[]) => mockBotPost(...a) }));

import { runCodingAgent, runChatWorker } from '../../../digby/coding/agent';
import type { AgentRunInput } from '../../../digby/coding/agent';
import type { AgentProfile } from '../../../digby/coding/agent-profiles';
import type { TeamIdentityPolicy } from './team-identity';

const CARL = 'cccccccc-0000-4000-8000-000000000003';
const OLIVIA = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHAT: AgentProfile = {
  kind: 'chat', maxSteps: 6, maxDelegations: 0, contextCharBudget: 1_000_000, runDeadlineMs: 480_000,
  workspaceTools: false, planReminders: false, memorySource: 'chat',
};
const policy = (modes: TeamIdentityPolicy['modes']): TeamIdentityPolicy => ({
  agentId: 'ag', agentName: 'Ops buddy', agentEmoji: null, ownerId: OLIVIA, ownerName: 'Olivia', requesterId: CARL, requesterName: 'Carl',
  homeChatId: 'olivia-home', modes, botSlackChannels: ['C0TEAM'],
});
const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: '', sessionId: 'carl-thread', projectId: 'chat', userId: CARL,
  permissionMode: 'auto', model: 'kimi-k3', projectName: 'chat', branch: 'chat',
  profile: CHAT, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Check the inbox.', userTurnAt: new Date(Date.now() - 1000),
  emit: jest.fn(), ...over,
});
const call = (id: string, name: string, args: Record<string, unknown>) => ({ content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
const textTurn = (t: string) => ({ content: t, reasoning: '', toolCalls: [], finishReason: 'stop' });
const script = (turns: any[]) => {
  let i = 0;
  mockRunModelTurn.mockImplementation(async (_p: any, _m: any, tools: any) => (tools && i < turns.length ? turns[i++] : textTurn('done')));
};
const toolNamesOf = (c: any[]): string[] => ((c[2] ?? []) as any[]).map((t) => t?.function?.name).filter(Boolean);
const firstToolNames = async (over: Partial<AgentRunInput>): Promise<string[]> => {
  mockRunModelTurn.mockReset();
  script([]);
  await runCodingAgent(makeInput(over));
  return toolNamesOf(mockRunModelTurn.mock.calls[0]);
};
const toolResults = (): string => mockRunModelTurn.mock.calls.flatMap((c: any) => (c[1] as any[]).filter((m: any) => m.role === 'tool').map((m: any) => String(m.content))).join('\n');

const ENV = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  _store.clear();
  process.env = { ...ENV };
  delete process.env.TOOL_GROUPS_ALWAYS;
  delete process.env.TOOL_GROUPS_DISABLED;
  delete process.env.DATABASE_URL;
  mockUserSkillIndex.mockResolvedValue({ isChild: false, skills: [] });
  mockUserSkillBody.mockResolvedValue(null);
});
afterEach(() => { process.env = ENV; });

describe('SUP-6 per-app identity × the agent loop (tool list AND execution)', () => {
  it('user mode: the list is the default one and a call runs as the REQUESTER', async () => {
    const plain = await firstToolNames({});
    const user = await firstToolNames({ teamIdentity: policy({}) });
    expect(user).toEqual(plain);
    script([call('g1', 'gmail_search', { query: 'invoice' })]);
    await runCodingAgent(makeInput({ teamIdentity: policy({}) }));
    expect(mockExecuteIntegrationTool).toHaveBeenCalledWith(CARL, 'gmail_search', { query: 'invoice' }, expect.anything());
    expect(mockExecuteIntegrationTool).not.toHaveBeenCalledWith(OLIVIA, expect.anything(), expect.anything(), expect.anything());
  });

  it('owner mode: a read runs as the OWNER; a write stages the OWNER\'s approval card and never executes', async () => {
    const owner = await firstToolNames({ teamIdentity: policy({ connector_google: 'owner' }) });
    expect(owner).toEqual(expect.arrayContaining(['gmail_search', 'gmail_send_email']));
    script([call('g1', 'gmail_search', { query: 'invoice' }), call('g2', 'gmail_send_email', { to: 'x@y.test', subject: 'Hi', body: 'Hello' })]);
    await runCodingAgent(makeInput({ teamIdentity: policy({ connector_google: 'owner' }) }));
    expect(mockExecuteIntegrationTool).toHaveBeenCalledWith(OLIVIA, 'gmail_search', { query: 'invoice' }, { sessionId: 'olivia-home' });
    expect(mockExecuteIntegrationTool).not.toHaveBeenCalledWith(expect.anything(), 'gmail_send_email', expect.anything(), expect.anything());
    expect(mockRegister).toHaveBeenCalledWith(expect.objectContaining({ userId: OLIVIA, sessionId: 'olivia-home', tool: 'gmail_send_email', origin: 'machine' }));
    expect(toolResults()).toContain('waits for Olivia');
  });

  it('owner mode: the member re-calling with the confirmation id cannot run it', async () => {
    script([call('g2', 'gmail_send_email', { confirmationId: 'cf_owner_1', to: 'x@y.test', subject: 'Hi', body: 'Hello' })]);
    await runCodingAgent(makeInput({ teamIdentity: policy({ connector_google: 'owner' }) }));
    expect(mockExecuteIntegrationTool).not.toHaveBeenCalled();
    expect(toolResults()).toContain('owner_approval_only');
  });

  it('bot mode: the list keeps only the bot\'s Slack tool; a by-name call to another is refused; a post goes through the bot', async () => {
    const plain = await firstToolNames({});
    const bot = await firstToolNames({ teamIdentity: policy({ connector_slack: 'bot' }) });
    expect(plain).toEqual(expect.arrayContaining(['slack_search', 'slack_post_message']));
    expect(bot).toContain('slack_post_message');
    expect(bot).not.toContain('slack_search');
    expect(bot).not.toContain('slack_list_channels');
    script([call('s1', 'slack_search', { query: 'x' }), call('s2', 'slack_post_message', { channel: 'C0TEAM', text: 'Shipped!' })]);
    await runCodingAgent(makeInput({ teamIdentity: policy({ connector_slack: 'bot' }) }));
    expect(mockExecuteIntegrationTool).not.toHaveBeenCalled();
    expect(mockBotPost).toHaveBeenCalledWith({ channelId: 'C0TEAM', threadTs: '' }, 'Shipped!', { username: 'Ops buddy (Digby)' });
    // slack_search was never offered, and never reached the user's Slack: the loop does not run a tool outside the list.
    expect(toolResults()).not.toContain('"tool":"slack_search"');
  });

  it('the execution fence holds even where a by-name call reaches executeTool (progressive tool groups)', async () => {
    process.env.TOOL_GROUPS_ALWAYS = '1';
    script([call('s1', 'slack_get_channel_history', { channel: 'C0TEAM' }), call('g1', 'gmail_send_email', { to: 'x@y.test', subject: 'Hi', body: 'Hello' })]);
    await runCodingAgent(makeInput({ teamIdentity: policy({ connector_slack: 'bot', connector_google: 'owner' }) }));
    expect(mockExecuteIntegrationTool).not.toHaveBeenCalled();
    const results = toolResults();
    if (results.includes('slack_get_channel_history')) expect(results).toContain('team_identity');
    expect(mockRegister).toHaveBeenCalledWith(expect.objectContaining({ userId: OLIVIA, tool: 'gmail_send_email' }));
  });

  it('a worker inherits the policy', async () => {
    mockRunModelTurn.mockReset();
    script([]);
    await runChatWorker(makeInput({ teamIdentity: policy({ connector_slack: 'bot' }) }), 'web_researcher');
    for (const n of toolNamesOf(mockRunModelTurn.mock.calls[0])) expect(['slack_search', 'slack_list_channels', 'slack_get_channel_history']).not.toContain(n);
  });
});
