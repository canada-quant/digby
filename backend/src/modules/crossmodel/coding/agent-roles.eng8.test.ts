/**
 * ENG-8 — worker roles as validated definitions, through the REAL agent loop
 * (the agent-delegation.test.ts harness: one mocked model turn drives the
 * orchestrator and its workers in call order; the instance context store is an
 * in-memory map).
 *
 * Pins:
 *  - the delegation path resolves EVERY built-in role: the worker runs with the
 *    role's prompt, only the role's tools (never an orchestrator-only one) and
 *    the role's model tier;
 *  - the delegate schema's role enum + roster are the built-ins exactly (the
 *    pre-refactor fixture), and grow by the instance's custom roles;
 *  - an admin override (stored row, applied at run start) changes the worker's
 *    prompt; a custom role is delegable with its own prompt, tools and seat;
 *  - the dispatch rules read the definition: a custom WRITER is refused in
 *    delegate_parallel and in the background; a custom role without chatLane
 *    is refused in a chat-mode run, one with chatLane is offered there;
 *  - the worker-grantable model seats are real model-roles keys.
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
jest.mock('../github/github-mcp', () => ({
  searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn(),
}));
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
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return {
    ...actual,
    seatUnservableReason: async () => null, // every seat is servable in this suite
    runModelTurn: (...a: any[]) => mockRunModelTurn(...a),
  };
});

const _store = new Map<string, any>();
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, value); }),
}));
jest.mock('./run-journal.service', () => ({
  __esModule: true,
  getRecentJournalEntries: jest.fn(async () => []),
  formatJournalBlock: jest.fn(() => ''),
}));
jest.mock('./container.service', () => ({
  __esModule: true,
  ensureSessionContainer: jest.fn(async () => false),
  execInContainer: jest.fn(),
  isContainerMode: jest.fn(() => false),
}));
jest.mock('./session-credentials', () => ({
  __esModule: true,
  gatherSessionCredentialEnv: jest.fn(async () => ({})),
  credentialEnvNote: jest.fn(() => ''),
}));
jest.mock('./code-index.service', () => ({ __esModule: true, kickCodeIndexSync: jest.fn() }));
jest.mock('../github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('./datetime-context', () => ({
  __esModule: true,
  loadUserTimezone: jest.fn(async () => 'UTC'),
  buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => '[HARNESS CLOCK] test'),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./run-receipts.service', () => ({ __esModule: true, recordRunReceiptAsync: jest.fn() }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
const mockStoreFindings: jest.Mock = jest.fn(async () => 1);
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: (...a: any[]) => mockStoreFindings(...a) }));
jest.mock('./plan.service', () => ({
  __esModule: true,
  getPlan: jest.fn(async () => ({ goal: 'g', acceptanceCriteria: [], steps: [] })),
  applyPlan: jest.fn(async (_s: string, _w: string, u: any) => ({ plan: u })),
  planToUpdate: jest.fn((p: any) => ({ goal: p.goal, steps: p.steps.map((s: any) => ({ ...s })) })),
  renderPlanReminder: jest.fn(() => '<plan>x</plan>'),
}));

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import fixture from './roles/__fixtures__/pre-eng8-roles.snapshot.json';
import { BUILTIN_ROLE_NAMES, builtinRole, resetActiveRoles } from './roles/role-registry';
import { CODING_ROLES_STORE_NS, CODING_ROLES_STORE_KEY, clearCodingRolesCache } from './roles/coding-roles.service';
import { WORKER_MODEL_ROLES, ORCHESTRATOR_ONLY_TOOLS } from './roles/role-schema';
import { ROLES, ROLE_TOOLS } from './roles';

const CODING_TEST_PROFILE: AgentProfile = {
  kind: 'coding', maxSteps: 6, maxDelegations: 4, contextCharBudget: 500_000,
  workspaceTools: false, planReminders: false, memorySource: 'coding',
};
const CHAT_TEST_PROFILE: AgentProfile = {
  kind: 'chat', maxSteps: 4, maxDelegations: 2, contextCharBudget: 500_000,
  workspaceTools: false, planReminders: false, memorySource: 'chat',
};
const STORE_KEY = `${CODING_ROLES_STORE_NS.join('/')}::${CODING_ROLES_STORE_KEY}`;
const ORCH_MODEL = 'glm-5.3'; // the glm-5.2 session below auto-migrates (agent-delegation.test.ts)
const HELPER = 'qwen3.6-27b';

let worktree: string;
const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree, sessionId: 'sess-eng8-1', projectId: 'p1', userId: 'u1', permissionMode: 'ask', model: 'glm-5.2',
  projectName: 'test', branch: 'main', profile: CODING_TEST_PROFILE, doctrineOverride: 'You are a test orchestrator.',
  history: [], userMessage: 'do the thing', emit: jest.fn(), ...over,
});
const orchTurn = (toolCalls: any[]) => ({ content: '', reasoning: '', toolCalls, finishReason: 'tool_calls' });
const finalTurn = (content: string) => ({ content, reasoning: '', toolCalls: [], finishReason: 'stop' });
const call = (name: string, args: any) => ({ id: 'tc1', name, arguments: JSON.stringify(args) });
const DONE = 'Looked.\n```json\n{"status":"done"}\n```';
const toolNames = (turn: any[]) => ((turn[2] ?? []) as any[]).map((t) => t.function?.name);
const systemOf = (turn: any[]) => String((turn[1] as any[])[0].content);
/** The tool result the orchestrator saw for its last tool call (the message list of its next turn). */
const lastToolResult = (turn: any[]) => String([...(turn[1] as any[])].reverse().find((m) => m.role === 'tool')?.content ?? '');

/** A custom role (low-entropy placeholders). */
function customRole(over: Record<string, any> = {}) {
  const { permissions, ...rest } = over;
  return {
    name: 'doc_auditor', label: 'Doc auditor',
    description: 'check the docs against the code and list stale claims (read-only)',
    prompt: 'You are the DOC AUDITOR (placeholder prompt). Report stale claims with file:line.',
    tools: ['read_file', 'grep', '@retrieve', '@feedback'], modelRole: 'coding_helper',
    permissions: { writesWorktree: false, runCommands: false, web: 'none', connectors: 'none', editPlan: false, chatLane: false, ...(permissions ?? {}) },
    limits: { maxSteps: 5 }, offloadToMemory: false, ...rest,
  };
}

beforeAll(async () => {
  worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-eng8-roles-'));
});
afterAll(async () => { await fs.rm(worktree, { recursive: true, force: true }); });
beforeEach(() => {
  jest.clearAllMocks();
  _store.clear();
  clearCodingRolesCache();
  resetActiveRoles();
});

describe('the delegation path resolves every built-in role', () => {
  it.each([...BUILTIN_ROLE_NAMES])('%s: the worker gets the role prompt, only the role tools and the role tier', async (role) => {
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role, task: 'Look at the project and summarize what you find.', title: `T ${role}` })]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    const input = makeInput();
    await runCodingAgent(input);

    expect(mockRunModelTurn).toHaveBeenCalledTimes(3);
    const worker = mockRunModelTurn.mock.calls[1];
    expect(systemOf(worker)).toContain(ROLES[role].prompt);
    const offered = toolNames(worker);
    expect(offered.length).toBeGreaterThan(0);
    for (const t of offered) expect(ROLE_TOOLS[role]).toContain(t);
    for (const t of ORCHESTRATOR_ONLY_TOOLS.keys()) expect(offered).not.toContain(t);
    if (ROLES[role].helperTier) expect(worker[0].model).toBe(HELPER);
    expect((input.emit as jest.Mock).mock.calls).toEqual(expect.arrayContaining([
      ['subagent_start', expect.objectContaining({ role, title: `T ${role}` })],
    ]));
  });

  it('the delegate schema advertises exactly the built-ins (pre-refactor order and roster line)', async () => {
    mockRunModelTurn.mockResolvedValueOnce(finalTurn('done'));
    await runCodingAgent(makeInput());
    const tools = mockRunModelTurn.mock.calls[0][2] as any[];
    const delegate = tools.find((t) => t.function?.name === 'delegate');
    const parallel = tools.find((t) => t.function?.name === 'delegate_parallel');
    const before = fixture.roles as Array<{ role: string; purpose: string }>;
    expect(delegate.function.parameters.properties.role.enum).toEqual(before.map((r) => r.role));
    expect(parallel.function.parameters.properties.tasks.items.properties.role.enum).toEqual(before.map((r) => r.role));
    expect(delegate.function.description).toContain(`Roles: ${before.map((r) => `${r.role} (${r.purpose})`).join('; ')}.`);
  });
});

describe('instance overrides and custom roles (stored row, applied at run start)', () => {
  it('a built-in override changes the worker prompt', async () => {
    _store.set(STORE_KEY, { roles: [{ ...builtinRole('reviewer')!.definition, prompt: 'You are the REVIEWER (instance placeholder).' }] });
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'reviewer', task: 'Review the change set.' })]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    await runCodingAgent(makeInput());
    const worker = mockRunModelTurn.mock.calls[1];
    expect(systemOf(worker)).toContain('You are the REVIEWER (instance placeholder).');
    expect(systemOf(worker)).not.toContain(ROLES.reviewer.prompt);
  });

  it('a custom role is advertised, delegable, and runs with its own prompt, tools and seat', async () => {
    _store.set(STORE_KEY, { roles: [customRole()] });
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'doc_auditor', task: 'Audit the README.' })]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    const input = makeInput();
    await runCodingAgent(input);

    const orch = mockRunModelTurn.mock.calls[0];
    const delegate = (orch[2] as any[]).find((t) => t.function?.name === 'delegate');
    expect(delegate.function.parameters.properties.role.enum).toEqual([...BUILTIN_ROLE_NAMES, 'doc_auditor']);
    expect(delegate.function.description).toContain('doc_auditor (check the docs against the code and list stale claims (read-only))');

    const worker = mockRunModelTurn.mock.calls[1];
    expect(systemOf(worker)).toContain('You are the DOC AUDITOR (placeholder prompt).');
    const offered = toolNames(worker);
    expect(offered).toEqual(expect.arrayContaining(['read_file', 'grep']));
    for (const t of offered) expect(['read_file', 'grep', 'search_memory', 'search_code_semantic', 'file_feedback']).toContain(t);
    expect(worker[0].model).toBe(HELPER); // modelRole coding_helper
    expect((input.emit as jest.Mock).mock.calls).toEqual(expect.arrayContaining([
      ['subagent_start', expect.objectContaining({ role: 'doc_auditor', model: HELPER })],
    ]));
  });

  it('a custom role on coding_default runs on the lane model', async () => {
    _store.set(STORE_KEY, { roles: [customRole({ modelRole: 'coding_default' })] });
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'doc_auditor', task: 'Audit the README.' })]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    await runCodingAgent(makeInput());
    expect(mockRunModelTurn.mock.calls[1][0].model).toBe(ORCH_MODEL);
  });

  it('a tool outside the custom role never executes (the policy is enforced, not just advertised)', async () => {
    _store.set(STORE_KEY, { roles: [customRole()] });
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'doc_auditor', task: 'Audit the README.' })]))
      .mockResolvedValueOnce(orchTurn([call('write_file', { path: 'x.txt', content: 'x' })]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    await runCodingAgent(makeInput());
    // The worker's next turn is told the call did not execute and what its
    // ACTUAL tool list is — exactly the custom role's grants.
    const notices = (mockRunModelTurn.mock.calls[2][1] as any[]).map((m) => String(m.content)).join('\n');
    expect(notices).toContain('your last function call (write_file) did not execute');
    expect(notices).toContain('Your ACTUAL tool list for the rest of this run is exactly: file_feedback, grep, read_file, search_code_semantic, search_memory.');
    await expect(fs.access(path.join(worktree, 'x.txt'))).rejects.toThrow();
  });

  it('a custom WRITER is refused in delegate_parallel (the writer flag comes from the definition)', async () => {
    _store.set(STORE_KEY, { roles: [customRole({ name: 'doc_writer', tools: ['@read', '@write'], modelRole: 'coding_default', permissions: { writesWorktree: true } })] });
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate_parallel', { tasks: [{ role: 'explorer', task: 'map' }, { role: 'doc_writer', task: 'fix docs' }] })]))
      .mockResolvedValueOnce(finalTurn('ok'));
    await runCodingAgent(makeInput());
    expect(lastToolResult(mockRunModelTurn.mock.calls[1])).toContain('Role "doc_writer" writes to the shared worktree — it cannot run in parallel.');
    expect(mockRunModelTurn).toHaveBeenCalledTimes(2); // no worker ran
  });

  it('an unknown role is refused with the active role list', async () => {
    _store.set(STORE_KEY, { roles: [customRole()] });
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'nope', task: 't' })]))
      .mockResolvedValueOnce(finalTurn('ok'));
    await runCodingAgent(makeInput());
    expect(lastToolResult(mockRunModelTurn.mock.calls[1])).toContain(`Unknown role "nope". Valid roles: ${[...BUILTIN_ROLE_NAMES, 'doc_auditor'].join(', ')}.`);
  });
});

describe('chat lane availability comes from the definition', () => {
  it('a custom role without chatLane is refused in a chat-mode run; one with chatLane is listed as available', async () => {
    _store.set(STORE_KEY, { roles: [customRole(), customRole({ name: 'web_scout', tools: ['@web', '@retrieve'], permissions: { web: 'full', chatLane: true } })] });
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'doc_auditor', task: 'look' })]))
      .mockResolvedValueOnce(finalTurn('ok'));
    await runCodingAgent(makeInput({ profile: CHAT_TEST_PROFILE }));
    expect(lastToolResult(mockRunModelTurn.mock.calls[1])).toContain(
      'Role "doc_auditor" is not available in chat mode. Available: web_researcher (external facts + bulk ingestion via web_pipe/youtube_pipe), cross_checker, web_scout.',
    );
  });

  it('with no custom roles the chat-mode refusal is the pre-refactor text', async () => {
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'coder', task: 'look' })]))
      .mockResolvedValueOnce(finalTurn('ok'));
    await runCodingAgent(makeInput({ profile: CHAT_TEST_PROFILE }));
    expect(lastToolResult(mockRunModelTurn.mock.calls[1])).toContain(
      'Role "coder" is not available in chat mode. Available: web_researcher (external facts + bulk ingestion via web_pipe/youtube_pipe), cross_checker.',
    );
  });
});

describe('model seats', () => {
  it('every worker-grantable model seat is a real model-roles key', () => {
    const { MODEL_ROLES } = jest.requireActual('../model-endpoints/model-roles.service') as typeof import('../model-endpoints/model-roles.service');
    const keys = new Set(MODEL_ROLES.map((r) => r.key));
    for (const k of WORKER_MODEL_ROLES) expect(keys.has(k)).toBe(true);
  });
});
