/**
 * CHAT-11 — an assistant's TOOL NARROWING at the agent-loop seam, over a REAL
 * agent loop and a mocked model turn (the agent-skills.eng6.test.ts harness).
 *
 * Pins:
 *  - a chat lead narrowed to some groups is OFFERED only those groups plus the
 *    always-on base — web, browser, images and platform tools leave the list
 *    when their group is off; with every group on, or no assistant, the list
 *    is exactly the default one (narrowing never widens);
 *  - a by-name call to a tool outside the assistant's groups is REFUSED, never
 *    executed (the schema filter is not the only fence);
 *  - the user's skills are not even loaded (no index, no load_skill) when the
 *    assistant drops the `skills` group;
 *  - a worker inherits the narrowing (its role tools are filtered too).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() },
}));
jest.mock('../github/github-mcp', () => ({ searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn() }));
jest.mock('../google/google-mcp', () => ({
  resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(),
  getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(),
  getDocContent: jest.fn(), getSheetData: jest.fn(),
}));
jest.mock('../slack/slack-mcp', () => ({ searchMessages: jest.fn(), listChannels: jest.fn(), getChannelHistory: jest.fn() }));
jest.mock('../asana/asana-mcp', () => ({ searchTasks: jest.fn(), listMyTasks: jest.fn(), listProjects: jest.fn() }));
jest.mock('../x/x-mcp', () => ({ search: jest.fn(), getUserProfile: jest.fn(), getTrends: jest.fn() }));
jest.mock('../xero/xero-mcp', () => ({ getOrganisation: jest.fn(), getContacts: jest.fn(), getInvoices: jest.fn() }));
jest.mock('../plaid/plaid-mcp', () => ({ getAccounts: jest.fn(), getBalances: jest.fn(), getTransactions: jest.fn() }));
jest.mock('../imessage/imessage.service', () => ({ getPrimaryAgent: jest.fn(), isOnline: jest.fn() }));
jest.mock('../imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));

const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('../../digby/coding/coding-model', () => {
  const actual = jest.requireActual('../../digby/coding/coding-model');
  return { ...actual, seatUnservableReason: async () => null, runModelTurn: (...a: any[]) => mockRunModelTurn(...a) };
});
const mockExecuteCodingTool: jest.Mock = jest.fn(async () => 'ok');
jest.mock('../../digby/coding/tools', () => {
  const actual = jest.requireActual('../../digby/coding/tools');
  return { ...actual, executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...a) };
});
const _store = new Map<string, any>();
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, value); }),
}));
jest.mock('../../digby/coding/run-journal.service', () => ({ __esModule: true, getRecentJournalEntries: jest.fn(async () => []), formatJournalBlock: jest.fn(() => '') }));
jest.mock('../../digby/coding/coding-memory.service', () => ({
  __esModule: true,
  getUserCodingMemory: jest.fn(async () => null),
  getProjectMemory: jest.fn(async () => null),
  getSessionMemory: jest.fn(async () => null),
  formatCodingMemoryBlock: jest.fn(() => ''),
}));
jest.mock('../../digby/coding/scaffolding.service', () => ({
  __esModule: true,
  assessDocsHealth: jest.fn(async () => ({ drift: [], nudgeSilenced: true, commandsUserOwned: false, autoRefreshable: true })),
}));
jest.mock('../../digby/coding/container.service', () => ({ __esModule: true, ensureSessionContainer: jest.fn(async () => false), execInContainer: jest.fn(), isContainerMode: jest.fn(() => false) }));
jest.mock('../../digby/coding/session-credentials', () => ({ __esModule: true, gatherSessionCredentialEnv: jest.fn(async () => ({})), credentialEnvNote: jest.fn(() => '') }));
jest.mock('../../digby/coding/code-index.service', () => ({ __esModule: true, kickCodeIndexSync: jest.fn(), buildCodeMatchesBlock: jest.fn(async () => '') }));
jest.mock('../github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('../../digby/coding/datetime-context', () => ({
  __esModule: true,
  loadUserTimezone: jest.fn(async () => 'UTC'),
  buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('../../digby/coding/coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0), buildSessionMemoryInventory: jest.fn(async () => '') }));
jest.mock('../../digby/coding/verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordRunSpend: jest.fn(),
  noteSeatFallback: jest.fn(),
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', GOAL_CONTINUE: 'goal_continue', NO_PROGRESS_BRAKE: 'no_progress_brake', CONTEXT_BUDGET: 'context_budget' },
}));
jest.mock('../../digby/coding/plan.service', () => ({ __esModule: true, ...(jest.requireActual('../../digby/coding/plan.service')), getPlan: jest.fn(async () => null) }));

// The user-skill STORAGE reads (the only stub on the skills path).
const mockUserSkillIndex: jest.Mock = jest.fn();
const mockUserSkillBody: jest.Mock = jest.fn();
jest.mock('../skills/user-skills.service', () => ({
  __esModule: true,
  userSkillIndexForRun: (...a: any[]) => mockUserSkillIndex(...a),
  userSkillBodyForRun: (...a: any[]) => mockUserSkillBody(...a),
}));

import { runCodingAgent, runChatWorker } from '../../digby/coding/agent';
import type { AgentRunInput } from '../../digby/coding/agent';
import type { AgentProfile } from '../../digby/coding/agent-profiles';
import { ASSISTANT_TOOL_GROUP_IDS } from './assistant-tools';

const USER = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHAT: AgentProfile = {
  kind: 'chat', maxSteps: 6, maxDelegations: 0, contextCharBudget: 1_000_000, runDeadlineMs: 480_000,
  workspaceTools: false, planReminders: false, memorySource: 'chat',
};

const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: '', sessionId: 'chat-asst-1', projectId: 'p1', userId: USER,
  permissionMode: 'auto', model: 'kimi-k3', projectName: 'chat', branch: 'chat',
  profile: CHAT, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Help me with my taxes.',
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
const firstToolNames = async (over: Partial<AgentRunInput>): Promise<string[]> => {
  mockRunModelTurn.mockReset();
  script([]);
  await runCodingAgent(makeInput(over));
  return toolNamesOf(mockRunModelTurn.mock.calls[0]);
};

const ENV = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  _store.clear();
  process.env = { ...ENV };
  delete process.env.TOOL_GROUPS_ALWAYS;
  delete process.env.TOOL_GROUPS_DISABLED;
  mockUserSkillIndex.mockResolvedValue({ isChild: false, skills: [{ name: 'standup', description: 'Write the daily standup.' }] });
  mockUserSkillBody.mockResolvedValue(null);
});
afterEach(() => { process.env = ENV; });

describe('CHAT-11 assistant tool narrowing × the agent loop', () => {
  it('the lead is offered only the assistant\'s groups plus the base; no assistant = the default list', async () => {
    const full = await firstToolNames({});
    expect(full).toEqual(expect.arrayContaining(['search_engine', 'browser_task', 'generate_image', 'create_document', 'list_chats']));
    const narrowed = await firstToolNames({ assistantToolGroups: ['images'] });
    expect(narrowed).toContain('generate_image');
    expect(narrowed).toContain('create_document'); // base
    for (const gone of ['search_engine', 'scrape_as_markdown', 'browser_task', 'computer_task', 'list_chats', 'send_chat_message', 'load_skill']) {
      expect(narrowed).not.toContain(gone);
    }
    for (const n of narrowed) expect(full).toContain(n); // never widens
  });

  it('every group on ⇒ exactly the default list (same names, same order); null ⇒ the default list', async () => {
    const full = await firstToolNames({});
    expect(await firstToolNames({ assistantToolGroups: [...ASSISTANT_TOOL_GROUP_IDS] })).toEqual(full);
    expect(await firstToolNames({ assistantToolGroups: null })).toEqual(full);
  });

  it('a by-name call to a tool outside the assistant\'s groups is refused, never executed', async () => {
    script([call('w1', 'search_engine', { query: 'tax brackets 2026' }), call('b1', 'browser_task', { task: 'open the tax site' })]);
    const r = await runCodingAgent(makeInput({ assistantToolGroups: [] }));
    expect(r.finalText).toBe('done');
    // The harness refuses both calls (the slip is removed from the transcript and the model is told) …
    const seen = mockRunModelTurn.mock.calls.flatMap((c: any) => (c[1] as any[]).map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))).join('\n');
    expect(seen).toContain('your last function call (search_engine) did not execute — that tool is not in your tool list');
    expect(seen).toContain('your last function call (browser_task) did not execute — that tool is not in your tool list');
    // … and the run's ACTUAL list is the always-on base only.
    expect(seen).toMatch(/Your ACTUAL tool list for the rest of this run is exactly: ask_user, create_document, fill_pdf_form, list_files, read_document, search_code_semantic, search_memory, update_document\./);
    expect(toolResult('w1')).toBe(''); // never executed — no tool result exists
    expect(mockExecuteCodingTool).not.toHaveBeenCalledWith(expect.anything(), 'search_engine', expect.anything());
    expect(mockExecuteCodingTool).not.toHaveBeenCalledWith(expect.anything(), 'browser_task', expect.anything());
  });

  it('dropping `skills` means the user\'s skills are never loaded (no index, no load_skill)', async () => {
    const withSkills = await firstToolNames({ assistantToolGroups: ['skills'] });
    expect(withSkills).toContain('load_skill');
    expect(systemOf(mockRunModelTurn.mock.calls[0])).toContain('## Skills');
    mockUserSkillIndex.mockClear();
    const without = await firstToolNames({ assistantToolGroups: ['web'] });
    expect(without).not.toContain('load_skill');
    expect(systemOf(mockRunModelTurn.mock.calls[0])).not.toContain('## Skills');
    expect(mockUserSkillIndex).not.toHaveBeenCalled();
  });

  it('a worker inherits the narrowing: its role tools are filtered too', async () => {
    mockRunModelTurn.mockReset();
    script([]);
    await runChatWorker(makeInput({ assistantToolGroups: ['memory'], noWebTools: true }), 'web_researcher');
    const names = toolNamesOf(mockRunModelTurn.mock.calls[0]);
    for (const gone of ['search_engine', 'scrape_as_markdown', 'web_pipe', 'browser_task']) expect(names).not.toContain(gone);
    mockRunModelTurn.mockReset();
    script([]);
    await runChatWorker(makeInput(), 'web_researcher');
    expect(toolNamesOf(mockRunModelTurn.mock.calls[0])).toContain('search_engine');
  });
});
