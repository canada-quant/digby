/**
 * ENG-14 — apply_patch through the REAL agent loop (the agent-roles.eng8 /
 * agent-delegation harness: one mocked model drives the orchestrator and its
 * workers in call order). Pins:
 *  - a CODER worker is offered apply_patch, patches two files in one call, and
 *    sees the "Patched …" receipt on its next turn — the files really change;
 *  - a read-only worker (reviewer) is never offered it, and a hallucinated
 *    apply_patch call from it does not execute (the policy is enforced, not
 *    just advertised);
 *  - the default coding doctrine tells the model when to prefer it.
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
import { ROLES } from './roles';

const CODING_TEST_PROFILE: AgentProfile = {
  kind: 'coding', maxSteps: 6, maxDelegations: 4, contextCharBudget: 500_000,
  workspaceTools: false, planReminders: false, memorySource: 'coding',
};

let worktree: string;
const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree, sessionId: 'sess-eng14-1', projectId: 'p1', userId: 'u1', permissionMode: 'auto', model: 'glm-5.2',
  projectName: 'test', branch: 'main', profile: CODING_TEST_PROFILE, doctrineOverride: 'You are a test orchestrator.',
  history: [], userMessage: 'do the thing', emit: jest.fn(), ...over,
});
const orchTurn = (toolCalls: any[]) => ({ content: '', reasoning: '', toolCalls, finishReason: 'tool_calls' });
const finalTurn = (content: string) => ({ content, reasoning: '', toolCalls: [], finishReason: 'stop' });
const call = (name: string, args: any, id = 'tc1') => ({ id, name, arguments: JSON.stringify(args) });
const DONE = 'Patched both files.\n```json\n{"status":"done"}\n```';
const toolNames = (turn: any[]) => ((turn[2] ?? []) as any[]).map((t) => t.function?.name);
const systemOf = (turn: any[]) => String((turn[1] as any[])[0].content);
const toolResults = (turn: any[]) => (turn[1] as any[]).filter((m) => m.role === 'tool').map((m) => String(m.content));
const allText = (turn: any[]) => (turn[1] as any[]).map((m) => String(m.content)).join('\n');

const A = 'export const limit = 10;\nexport function check(n: number) {\n  return n < limit;\n}\n';
const B = '# Limits\n\nThe limit is 10.\n';
const PATCH = { edits: [
  { path: 'src/limits.ts', hunks: [
    { old_string: 'export const limit = 10;', new_string: 'export const limit = 20;' },
    { old_string: '  return n < limit;', new_string: '  return n <= limit;' },
  ] },
  { path: 'docs/limits.md', hunks: [{ old_string: 'The limit is 10.', new_string: 'The limit is 20 (inclusive).' }] },
] };

beforeEach(async () => {
  jest.clearAllMocks();
  _store.clear();
  clearCodingRolesCache();
  resetActiveRoles();
  worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-eng14-agent-'));
  await fs.mkdir(path.join(worktree, 'src'));
  await fs.mkdir(path.join(worktree, 'docs'));
  await fs.writeFile(path.join(worktree, 'src/limits.ts'), A, 'utf8');
  await fs.writeFile(path.join(worktree, 'docs/limits.md'), B, 'utf8');
});
afterEach(async () => { await fs.rm(worktree, { recursive: true, force: true }); });

describe('ENG-14 — a worker patches through the real agent loop', () => {
  it('a coder worker is offered apply_patch, patches two files in one call, and sees the receipt', async () => {
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'coder', task: 'Raise the limit to 20 (inclusive) in code and docs.', title: 'Raise limit' })]))
      .mockResolvedValueOnce(orchTurn([call('apply_patch', PATCH, 'w1')]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    const input = makeInput();
    await runCodingAgent(input);

    expect(mockRunModelTurn).toHaveBeenCalledTimes(4);
    const worker = mockRunModelTurn.mock.calls[1];
    expect(toolNames(worker)).toContain('apply_patch');
    expect(toolNames(worker)).toContain('edit_file');
    expect(systemOf(worker)).toContain(ROLES.coder.prompt);
    expect(ROLES.coder.prompt).toContain('apply_patch');
    // the worker's next turn carries the executor's receipt
    const receipt = toolResults(mockRunModelTurn.mock.calls[2]).find((t) => t.startsWith('Patched'));
    expect(receipt).toBeDefined();
    expect(receipt!.split('\n').slice(0, 3)).toEqual([
      'Patched 2 files (3 hunks, +3 −3).',
      '- src/limits.ts: 2 hunks, +2 −2',
      '- docs/limits.md: 1 hunk, +1 −1',
    ]);
    expect(await fs.readFile(path.join(worktree, 'src/limits.ts'), 'utf8')).toBe('export const limit = 20;\nexport function check(n: number) {\n  return n <= limit;\n}\n');
    expect(await fs.readFile(path.join(worktree, 'docs/limits.md'), 'utf8')).toBe('# Limits\n\nThe limit is 20 (inclusive).\n');
    expect((input.emit as jest.Mock).mock.calls).toEqual(expect.arrayContaining([
      ['subagent_start', expect.objectContaining({ role: 'coder' })],
    ]));
  });

  it('an atomic refusal reaches the worker as a failure and leaves BOTH files untouched', async () => {
    const bad = { edits: [PATCH.edits[0], { path: 'docs/limits.md', hunks: [{ old_string: 'The limit is 99.', new_string: 'x' }] }] };
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'coder', task: 'Raise the limit.' })]))
      .mockResolvedValueOnce(orchTurn([call('apply_patch', bad, 'w1')]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    await runCodingAgent(makeInput());
    const refusal = toolResults(mockRunModelTurn.mock.calls[2]).find((t) => t.startsWith('Tool apply_patch failed'));
    expect(refusal).toContain('- docs/limits.md hunk 1/1 (hunks[0]): old_string not found');
    expect(await fs.readFile(path.join(worktree, 'src/limits.ts'), 'utf8')).toBe(A);
    expect(await fs.readFile(path.join(worktree, 'docs/limits.md'), 'utf8')).toBe(B);
  });

  it('a read-only worker (reviewer) is never offered apply_patch, and a hallucinated call does not execute', async () => {
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'reviewer', task: 'Review the limits module.' })]))
      .mockResolvedValueOnce(orchTurn([call('apply_patch', PATCH, 'w1')]))
      .mockResolvedValueOnce(finalTurn('Reviewed.\n```json\n{"status":"done"}\n```'))
      .mockResolvedValueOnce(finalTurn('All done.'));
    await runCodingAgent(makeInput());
    const worker = mockRunModelTurn.mock.calls[1];
    expect(toolNames(worker)).not.toContain('apply_patch');
    expect(toolNames(worker)).not.toContain('edit_file');
    expect(allText(mockRunModelTurn.mock.calls[2])).toContain('your last function call (apply_patch) did not execute');
    expect(await fs.readFile(path.join(worktree, 'src/limits.ts'), 'utf8')).toBe(A);
    expect(await fs.readFile(path.join(worktree, 'docs/limits.md'), 'utf8')).toBe(B);
  });

  it('the default coding doctrine tells the model when to prefer apply_patch over a chain of edit_file calls', async () => {
    mockRunModelTurn.mockResolvedValueOnce(finalTurn('done'));
    await runCodingAgent(makeInput({ doctrineOverride: undefined }));
    const orch = mockRunModelTurn.mock.calls[0];
    expect(toolNames(orch)).toContain('apply_patch');
    const sys = systemOf(orch);
    expect(sys).toContain('make them in ONE apply_patch call');
    expect(sys).toContain('every write_file / edit_file / apply_patch you make is snapshotted per step');
  });
});
