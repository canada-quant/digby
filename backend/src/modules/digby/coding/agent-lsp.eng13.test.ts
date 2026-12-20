/**
 * ENG-13 — the language-server tools through the REAL agent loop (the
 * agent-apply-patch.eng14 harness: one mocked model drives the orchestrator
 * and its workers in call order). Pins the role gating:
 *  - a CODER worker (writesWorktree) is offered lsp_rename and the queries;
 *  - a read-only worker (reviewer) is offered the queries (@read) but NOT
 *    lsp_rename, and a hallucinated lsp_rename from it does not execute;
 *  - the default coding doctrine names the tools.
 * (The test profile has no workspace tools, so no server is wired: a coder's
 * lsp call degrades to "language server not available" — the run goes on.)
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
jest.mock('../../crossmodel/github/github-mcp', () => ({
  searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn(),
}));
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
  return {
    ...actual,
    seatUnservableReason: async () => null,
    runModelTurn: (...a: any[]) => mockRunModelTurn(...a),
  };
});

const _store = new Map<string, any>();
jest.mock('../../crossmodel/memory/context-store', () => ({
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
jest.mock('../../crossmodel/github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('./datetime-context', () => ({
  __esModule: true,
  loadUserTimezone: jest.fn(async () => 'UTC'),
  buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => '[HARNESS CLOCK] test'),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./run-receipts.service', () => ({ __esModule: true, recordRunReceiptAsync: jest.fn() }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 1) }));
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
import { resetActiveRoles } from './roles/role-registry';
import { clearCodingRolesCache } from './roles/coding-roles.service';

const CODING_TEST_PROFILE: AgentProfile = {
  kind: 'coding', maxSteps: 6, maxDelegations: 4, contextCharBudget: 500_000,
  workspaceTools: false, planReminders: false, memorySource: 'coding',
};

let worktree: string;
const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree, sessionId: 'sess-eng13-1', projectId: 'p1', userId: 'u1', permissionMode: 'auto', model: 'glm-5.2',
  projectName: 'test', branch: 'main', profile: CODING_TEST_PROFILE, doctrineOverride: 'You are a test orchestrator.',
  history: [], userMessage: 'do the thing', emit: jest.fn(), ...over,
});
const orchTurn = (toolCalls: any[]) => ({ content: '', reasoning: '', toolCalls, finishReason: 'tool_calls' });
const finalTurn = (content: string) => ({ content, reasoning: '', toolCalls: [], finishReason: 'stop' });
const call = (name: string, args: any, id = 'tc1') => ({ id, name, arguments: JSON.stringify(args) });
const toolNames = (turn: any[]) => ((turn[2] ?? []) as any[]).map((t) => t.function?.name);
const systemOf = (turn: any[]) => String((turn[1] as any[])[0].content);
const toolResults = (turn: any[]) => (turn[1] as any[]).filter((m) => m.role === 'tool').map((m) => String(m.content));
const allText = (turn: any[]) => (turn[1] as any[]).map((m) => String(m.content)).join('\n');

const A = 'export function greet() {\n  return 1;\n}\n';
const RENAME = { path: 'src/a.ts', line: 1, column: 17, newName: 'welcome' };

beforeEach(async () => {
  jest.clearAllMocks();
  _store.clear();
  clearCodingRolesCache();
  resetActiveRoles();
  worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-eng13-agent-'));
  await fs.mkdir(path.join(worktree, 'src'));
  await fs.writeFile(path.join(worktree, 'src/a.ts'), A, 'utf8');
});
afterEach(async () => { await fs.rm(worktree, { recursive: true, force: true }); });

describe('ENG-13 — role gating through the real agent loop', () => {
  it('a coder worker is offered lsp_rename and the queries; with no server wired its call degrades and the run continues', async () => {
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'coder', task: 'Rename greet to welcome.', title: 'Rename' })]))
      .mockResolvedValueOnce(orchTurn([call('lsp_rename', RENAME, 'w1')]))
      .mockResolvedValueOnce(finalTurn('No language server here.\n```json\n{"status":"done"}\n```'))
      .mockResolvedValueOnce(finalTurn('All done.'));
    await runCodingAgent(makeInput());
    const worker = mockRunModelTurn.mock.calls[1];
    for (const t of ['lsp_rename', 'lsp_definition', 'lsp_references', 'lsp_diagnostics']) expect(toolNames(worker)).toContain(t);
    expect(toolResults(mockRunModelTurn.mock.calls[2])).toContain('language server not available for typescript (no language server in this run) — continue with grep / read_file / verify.');
    expect(await fs.readFile(path.join(worktree, 'src/a.ts'), 'utf8')).toBe(A);
  });

  it('a read-only worker (reviewer) gets the queries but never lsp_rename, and a hallucinated rename does not execute', async () => {
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'reviewer', task: 'Review the greet module.' })]))
      .mockResolvedValueOnce(orchTurn([call('lsp_rename', RENAME, 'w1')]))
      .mockResolvedValueOnce(finalTurn('Reviewed.\n```json\n{"status":"done"}\n```'))
      .mockResolvedValueOnce(finalTurn('All done.'));
    await runCodingAgent(makeInput());
    const worker = mockRunModelTurn.mock.calls[1];
    expect(toolNames(worker)).not.toContain('lsp_rename');
    for (const t of ['lsp_definition', 'lsp_references', 'lsp_diagnostics']) expect(toolNames(worker)).toContain(t);
    expect(allText(mockRunModelTurn.mock.calls[2])).toContain('your last function call (lsp_rename) did not execute');
    expect(await fs.readFile(path.join(worktree, 'src/a.ts'), 'utf8')).toBe(A);
  });

  it('the default coding doctrine tells the model what the language-server tools are for', async () => {
    mockRunModelTurn.mockResolvedValueOnce(finalTurn('done'));
    await runCodingAgent(makeInput({ doctrineOverride: undefined }));
    const orch = mockRunModelTurn.mock.calls[0];
    expect(toolNames(orch)).toContain('lsp_rename');
    const sys = systemOf(orch);
    expect(sys).toContain('**Language server (TypeScript/JavaScript, Python):**');
    expect(sys).toContain('"language server not available" means fall back to grep / verify');
  });
});
