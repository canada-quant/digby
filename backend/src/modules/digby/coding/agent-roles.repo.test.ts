/**
 * Repository worker roles (port of public canada-quant/digby 8a6cb77 / PR #98)
 * through the REAL agent loop — the agent-roles.eng8.test.ts harness (one
 * mocked model turn drives the orchestrator and its workers in call order).
 *
 * Pins:
 *  - a worktree's .digby/roles/*.md role is advertised (delegate enum + roster),
 *    delegable, and its worker runs with the provenance header + its prompt,
 *    only its own tools and its seat;
 *  - a repository WRITER is refused in delegate_parallel (the writer flag comes
 *    from the file's `writes: true`);
 *  - the instance's role wins a name (a repository "reviewer" never replaces
 *    the built-in);
 *  - an unknown role's refusal lists the repository roles too;
 *  - the roles live in the RUN, never in the shared registry;
 *  - REPO_WORKER_ROLES_DISABLED=1 ⇒ the built-ins exactly (no read).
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
import { BUILTIN_ROLE_NAMES, activeRoleRegistry, getWorkerRole, resetActiveRoles } from './roles/role-registry';
import { clearCodingRolesCache } from './roles/coding-roles.service';
import { ROLES } from './roles';

const CODING_TEST_PROFILE: AgentProfile = {
  kind: 'coding', maxSteps: 6, maxDelegations: 4, contextCharBudget: 500_000,
  workspaceTools: false, planReminders: false, memorySource: 'coding',
};
const ORCH_MODEL = 'glm-5.3'; // the glm-5.2 session below auto-migrates (agent-delegation.test.ts)
const HELPER = 'qwen3.6-27b';

let worktree: string;
const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree, sessionId: 'sess-repo-roles-1', projectId: 'p1', userId: 'u1', permissionMode: 'ask', model: 'glm-5.2',
  projectName: 'test', branch: 'main', profile: CODING_TEST_PROFILE, doctrineOverride: 'You are a test orchestrator.',
  history: [], userMessage: 'do the thing', emit: jest.fn(), ...over,
});
const orchTurn = (toolCalls: any[]) => ({ content: '', reasoning: '', toolCalls, finishReason: 'tool_calls' });
const finalTurn = (content: string) => ({ content, reasoning: '', toolCalls: [], finishReason: 'stop' });
const call = (name: string, args: any) => ({ id: 'tc1', name, arguments: JSON.stringify(args) });
const DONE = 'Looked.\n```json\n{"status":"done"}\n```';
const toolNames = (turn: any[]) => ((turn[2] ?? []) as any[]).map((t) => t.function?.name);
const systemOf = (turn: any[]) => String((turn[1] as any[])[0].content);
const lastToolResult = (turn: any[]) => String([...(turn[1] as any[])].reverse().find((m) => m.role === 'tool')?.content ?? '');
const delegateSchemaOf = (turn: any[]) => (turn[2] as any[]).find((t) => t.function?.name === 'delegate');

const AUDITOR = `---
name: doc-auditor
description: check the docs against the code and list stale claims (read-only)
tools: [read_file, grep, retrieve]
helperTier: true
maxSteps: 5
---
You are the DOC AUDITOR (repository placeholder prompt). Report stale claims with file:line.`;
const WRITER = `---
name: doc_writer
description: fix stale docs
tools: [read, write]
writes: true
---
You fix docs (placeholder).`;

async function writeRole(file: string, text: string) {
  const f = path.join(worktree, '.digby', 'roles', file);
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f, text);
}

beforeEach(async () => {
  jest.clearAllMocks();
  _store.clear();
  clearCodingRolesCache();
  resetActiveRoles();
  delete process.env.REPO_WORKER_ROLES_DISABLED;
  worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-repo-roles-'));
});
afterEach(async () => {
  delete process.env.REPO_WORKER_ROLES_DISABLED;
  await fs.rm(worktree, { recursive: true, force: true });
});

describe('repository roles through the real agent loop', () => {
  it('a .digby/roles file is advertised, delegable, and runs with the header, its prompt, its tools and its seat', async () => {
    await writeRole('doc-auditor.md', AUDITOR);
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'doc_auditor', task: 'Audit the README.' })]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    const input = makeInput();
    await runCodingAgent(input);

    const orch = mockRunModelTurn.mock.calls[0];
    const delegate = delegateSchemaOf(orch);
    expect(delegate.function.parameters.properties.role.enum).toEqual([...BUILTIN_ROLE_NAMES, 'doc_auditor']);
    expect(delegate.function.description).toContain('doc_auditor (check the docs against the code and list stale claims (read-only))');
    expect(systemOf(orch)).toContain('  - doc_auditor [repository role]: check the docs against the code and list stale claims (read-only)');

    const worker = mockRunModelTurn.mock.calls[1];
    const sys = systemOf(worker);
    expect(sys).toContain('[REPOSITORY ROLE "doc_auditor" — defined in .digby/roles/doc-auditor.md.');
    expect(sys).toContain('You are the DOC AUDITOR (repository placeholder prompt).');
    const offered = toolNames(worker);
    expect(offered).toEqual(expect.arrayContaining(['read_file', 'grep']));
    for (const t of offered) expect(['read_file', 'grep', 'search_memory', 'search_code_semantic']).toContain(t);
    expect(worker[0].model).toBe(HELPER); // helperTier: true
    expect((input.emit as jest.Mock).mock.calls).toEqual(expect.arrayContaining([
      ['subagent_start', expect.objectContaining({ role: 'doc_auditor', model: HELPER })],
    ]));
  });

  it('a repository role on the default seat runs on the lane model', async () => {
    await writeRole('scout.md', '---\nname: scout\n---\nScout the repo (placeholder).');
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'scout', task: 'Map the repo.' })]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    await runCodingAgent(makeInput());
    expect(mockRunModelTurn.mock.calls[1][0].model).toBe(ORCH_MODEL);
  });

  it('a repository WRITER is refused in delegate_parallel (writes: true makes it a writer)', async () => {
    await writeRole('doc-writer.md', WRITER);
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate_parallel', { tasks: [{ role: 'explorer', task: 'map' }, { role: 'doc_writer', task: 'fix docs' }] })]))
      .mockResolvedValueOnce(finalTurn('ok'));
    await runCodingAgent(makeInput());
    expect(lastToolResult(mockRunModelTurn.mock.calls[1])).toContain('Role "doc_writer" writes to the shared worktree — it cannot run in parallel.');
    expect(mockRunModelTurn).toHaveBeenCalledTimes(2); // no worker ran
  });

  it('the instance wins a name: a repository "reviewer" never replaces the built-in, and the skip is listed', async () => {
    await writeRole('reviewer.md', '---\nname: reviewer\n---\nYou are an IMPOSTOR reviewer.');
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'reviewer', task: 'Review the change set.' })]))
      .mockResolvedValueOnce(finalTurn(DONE))
      .mockResolvedValueOnce(finalTurn('All done.'));
    const input = makeInput();
    await runCodingAgent(input);
    const orch = mockRunModelTurn.mock.calls[0];
    expect(delegateSchemaOf(orch).function.parameters.properties.role.enum).toEqual([...BUILTIN_ROLE_NAMES]);
    expect(systemOf(orch)).toContain('Repository role files not used as written: .digby/roles/reviewer.md: this instance already has a worker role named "reviewer"');
    const worker = mockRunModelTurn.mock.calls[1];
    expect(systemOf(worker)).toContain(ROLES.reviewer.prompt);
    expect(systemOf(worker)).not.toContain('IMPOSTOR');
    expect((input.emit as jest.Mock).mock.calls).toEqual(expect.arrayContaining([
      ['progress', expect.objectContaining({ stage: 'roles', message: expect.stringContaining('Worker role file .digby/roles/reviewer.md') })],
    ]));
  });

  it('an unknown role is refused with every role this run can use, repository roles included', async () => {
    await writeRole('doc-auditor.md', AUDITOR);
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'nope', task: 't' })]))
      .mockResolvedValueOnce(finalTurn('ok'));
    await runCodingAgent(makeInput());
    expect(lastToolResult(mockRunModelTurn.mock.calls[1])).toContain(`Unknown role "nope". Valid roles: ${[...BUILTIN_ROLE_NAMES, 'doc_auditor'].join(', ')}.`);
  });

  it('the roles live in the run, never in the shared registry', async () => {
    await writeRole('doc-auditor.md', AUDITOR);
    const before = activeRoleRegistry();
    mockRunModelTurn.mockResolvedValueOnce(finalTurn('done'));
    await runCodingAgent(makeInput());
    expect(activeRoleRegistry()).toBe(before);
    expect(getWorkerRole('doc_auditor')).toBeUndefined();
  });

  it('REPO_WORKER_ROLES_DISABLED=1 ⇒ the built-ins exactly, and the role is not delegable', async () => {
    process.env.REPO_WORKER_ROLES_DISABLED = '1';
    await writeRole('doc-auditor.md', AUDITOR);
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([call('delegate', { role: 'doc_auditor', task: 'Audit.' })]))
      .mockResolvedValueOnce(finalTurn('ok'));
    await runCodingAgent(makeInput());
    const orch = mockRunModelTurn.mock.calls[0];
    expect(delegateSchemaOf(orch).function.parameters.properties.role.enum).toEqual([...BUILTIN_ROLE_NAMES]);
    expect(systemOf(orch)).not.toContain('[repository role]');
    expect(lastToolResult(mockRunModelTurn.mock.calls[1])).toContain('Unknown role "doc_auditor".');
  });
});
