/**
 * CHAT-14 — the SHARED-SAFE tool policy at the agent-loop seam, over a REAL
 * agent loop and a mocked model turn (the assistant-tools.agent-loop harness;
 * the mock header below is that suite's, verbatim).
 *
 * Pins:
 *  - a participant's turn is OFFERED only web search + planning + the run's
 *    own extra tools (the chat-scoped file tools) — none of the owner's
 *    connectors, memory, document, chat, schedule, coding, browser or
 *    delegation tools; the owner's skills are not even loaded;
 *  - a by-name call outside the policy is REFUSED, never executed;
 *  - the owner's widen toggle adds the connected apps and nothing else;
 *  - a worker inherits the policy (its role tools are filtered too);
 *  - no policy = the default list (byte-identical).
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
import { SHARED_SAFE_TOOL_NAMES, sharedToolPolicyFor } from './shared-tools';
import { chatFileToolsFor } from './chat-file-tools';

const SHARED_ALLOWED: readonly string[] = SHARED_SAFE_TOOL_NAMES;
const USER = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHAT: AgentProfile = {
  kind: 'chat', maxSteps: 6, maxDelegations: 0, contextCharBudget: 1_000_000, runDeadlineMs: 480_000,
  workspaceTools: false, planReminders: false, memorySource: 'chat',
};

const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: '', sessionId: 'chat-shared-1', projectId: 'p1', userId: USER,
  permissionMode: 'auto', model: 'kimi-k3', projectName: 'chat', branch: 'chat',
  profile: CHAT, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Find us a hotel in Lisbon.',
  emit: jest.fn(), ...over,
});
const call = (id: string, name: string, args: Record<string, unknown>) => ({ content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
const textTurn = (t: string) => ({ content: t, reasoning: '', toolCalls: [], finishReason: 'stop' });
const script = (turns: any[]) => {
  let i = 0;
  mockRunModelTurn.mockImplementation(async (_p: any, _m: any, tools: any) => (tools && i < turns.length ? turns[i++] : textTurn('done')));
};
const toolNamesOf = (c: any[]): string[] => ((c[2] ?? []) as any[]).map((t) => t?.function?.name).filter(Boolean);
const systemOf = (c: any[]): string => String(((c[1] ?? []) as any[]).find((m: any) => m?.role === 'system')?.content ?? '');
const firstToolNames = async (over: Partial<AgentRunInput>): Promise<string[]> => {
  mockRunModelTurn.mockReset();
  script([]);
  await runCodingAgent(makeInput(over));
  return toolNamesOf(mockRunModelTurn.mock.calls[0]);
};
const fileTools = chatFileToolsFor('chat-shared-1', {
  listFiles: async () => [{ id: 'f1', filename: 'itinerary.txt', mimeType: 'text/plain', sizeBytes: 12, createdAt: new Date() }],
  readFile: async (_c, id) => (id === 'f1' ? { id: 'f1', filename: 'itinerary.txt', mimeType: 'text/plain', sizeBytes: 12, data: Buffer.from('Day 1: Belem') } : null),
  extractText: async () => null,
});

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

describe('CHAT-14 shared-safe tool policy × the agent loop', () => {
  it('a participant turn is offered web search, planning and the chat-file tools — nothing of the owner\'s', async () => {
    const full = await firstToolNames({ userTurnAt: new Date() });
    expect(full).toEqual(expect.arrayContaining(['search_engine', 'list_files', 'read_document', 'list_chats', 'browser_task', 'search_memory']));
    mockUserSkillIndex.mockClear();
    const shared = await firstToolNames({ sharedToolPolicy: sharedToolPolicyFor(false), extraTools: fileTools });
    expect(shared).toEqual(expect.arrayContaining(['search_engine', 'scrape_as_markdown', 'list_chat_files', 'read_chat_file']));
    for (const gone of ['list_files', 'read_document', 'update_document', 'create_document', 'search_memory', 'remember_fact', 'list_chats',
      'send_chat_message', 'schedule_message', 'start_coding_session', 'browser_task', 'computer_task', 'generate_image', 'run_python',
      'delegate', 'ask_user', 'load_skill', 'gmail_search', 'gmail_send_email', 'calendar_create_event']) {
      expect([gone, shared.includes(gone)]).toEqual([gone, false]);
    }
    for (const n of shared) expect(SHARED_ALLOWED).toContain(n);
    expect(systemOf(mockRunModelTurn.mock.calls[0])).not.toContain('## Skills');
    expect(mockUserSkillIndex).not.toHaveBeenCalled();
  });

  it('a by-name call outside the policy is refused, never executed; the chat-file tools run', async () => {
    script([call('m1', 'remember_fact', { key: 'diet', value: 'vegan' }), call('f1', 'read_chat_file', { fileId: 'f1' })]);
    const r = await runCodingAgent(makeInput({ sharedToolPolicy: sharedToolPolicyFor(false), extraTools: fileTools }));
    expect(r.finalText).toBe('done');
    expect(mockExecuteCodingTool).not.toHaveBeenCalledWith(expect.anything(), 'remember_fact', expect.anything());
    const seen = mockRunModelTurn.mock.calls.flatMap((c: any) => (c[1] as any[]).map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))).join('\n');
    expect(seen).toContain('Day 1: Belem');
  });

  it('the owner\'s toggle widens to connected apps and nothing else', async () => {
    const widened = await firstToolNames({ sharedToolPolicy: sharedToolPolicyFor(true), extraTools: fileTools });
    const safe = await firstToolNames({ sharedToolPolicy: sharedToolPolicyFor(false), extraTools: fileTools });
    for (const n of safe) expect(widened).toContain(n);
    for (const extra of widened.filter((n) => !safe.includes(n))) {
      expect([extra, /^(gmail|drive|calendar|docs|sheets|slides|github|slack|asana|x|xero|plaid|imessage|mac_calendar|discord|outlook|teams|onedrive|sharepoint|mcp)_/.test(extra)]).toEqual([extra, true]);
    }
    for (const gone of ['remember_fact', 'search_memory', 'list_files', 'browser_task', 'run_python', 'delegate', 'list_chats']) expect(widened).not.toContain(gone);
  });

  it('a worker inherits the policy: its role tools are filtered too', async () => {
    mockRunModelTurn.mockReset();
    script([]);
    await runChatWorker(makeInput({ sharedToolPolicy: sharedToolPolicyFor(false) }), 'web_researcher');
    const names = toolNamesOf(mockRunModelTurn.mock.calls[0]);
    expect(names).toContain('search_engine');
    for (const n of names) expect(SHARED_ALLOWED).toContain(n);
  });

  it('no policy = the default list', async () => {
    const a = await firstToolNames({});
    const b = await firstToolNames({ sharedToolPolicy: null });
    expect(b).toEqual(a);
  });
});
