/**
 * ENG-13 — the language-server wiring of a REAL coding run (workspace tools on,
 * local mode, the real executor), with only the process transport swapped for
 * the fake language server:
 *  - the run's tool ctx carries the session's servers: lsp_definition starts
 *    one (in local mode, with this process's pid as initialize.processId);
 *  - once it runs, an edit_file result carries the server's NEW error;
 *  - when the run ends, its hold is released and the server shuts down.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() } }));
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
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0), buildSessionMemoryInventory: jest.fn(async () => ''), searchMemory: jest.fn(async () => []) }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordRunSpend: jest.fn(),
  noteSeatFallback: jest.fn(),
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', GOAL_CONTINUE: 'goal_continue', NO_PROGRESS_BRAKE: 'no_progress_brake', CONTEXT_BUDGET: 'context_budget' },
}));
jest.mock('./plan.service', () => ({ __esModule: true, ...(jest.requireActual('./plan.service')), getPlan: jest.fn(async () => null) }));
jest.mock('../../crossmodel/skills/user-skills.service', () => ({
  __esModule: true,
  userSkillIndexForRun: jest.fn(async () => ({ isChild: false, skills: [] })),
  userSkillBodyForRun: jest.fn(async () => null),
}));
jest.mock('../../crossmodel/confirm-pending', () => ({ __esModule: true, publishConfirmPending: jest.fn(async () => {}), clearConfirmPending: jest.fn(async () => {}) }));
// The ONE swap: the language server process is the fake one (lsp/__fixtures__/fake-lsp-server.js).
const mockTransportDeps: any[] = [];
const mockSpawners: any[] = [];
const mockFakeEnv: { log?: string } = {};
jest.mock('./lsp/transport', () => {
  const actual = jest.requireActual('./lsp/transport');
  const { fakeSpawner } = jest.requireActual('./lsp/__fixtures__/fake-lsp');
  return {
    ...actual,
    createLspSpawner: (deps: any) => {
      mockTransportDeps.push(deps);
      const s = fakeSpawner(() => ({ FAKE_LSP_LOG: mockFakeEnv.log }));
      mockSpawners.push(s);
      return s;
    },
  };
});

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import { lspSessionFor, __resetLspSessionsForTests } from './lsp/session';
import { exited } from './lsp/__fixtures__/fake-lsp';

const CODING: AgentProfile = {
  kind: 'coding', maxSteps: 8, maxDelegations: 0, contextCharBudget: 1_000_000,
  workspaceTools: true, planReminders: false, memorySource: 'coding',
};

let wt: string;
const SESSION = 'code-lsp-wiring-1';
const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: wt, sessionId: SESSION, projectId: 'p1', userId: 'u1',
  permissionMode: 'auto', model: 'kimi-k3', projectName: 'test', branch: 'main',
  profile: CODING, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Rename things.',
  userTurnAt: new Date('2026-11-19T12:00:00Z'), emit: jest.fn(), ...over,
});
const call = (id: string, name: string, args: Record<string, unknown>) => ({ content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
const textTurn = (t: string) => ({ content: t, reasoning: '', toolCalls: [], finishReason: 'stop' });
let requests: any[][] = [];
const toolResult = (id: string): string => {
  for (const m of requests.flat()) if (m?.role === 'tool' && m?.tool_call_id === id) return String(m.content);
  return '';
};

beforeEach(async () => {
  jest.clearAllMocks();
  _store.clear();
  requests = [];
  mockTransportDeps.length = 0;
  mockSpawners.length = 0;
  delete process.env.LSP_DISABLED;
  wt = await fs.mkdtemp(path.join(os.tmpdir(), 'eng13-wiring-'));
  mockFakeEnv.log = `${wt}.log`;
  await fs.mkdir(path.join(wt, 'src'));
  await fs.writeFile(path.join(wt, 'src/a.ts'), 'export function greet() {\n  return 1;\n}\n', 'utf8');
  await fs.writeFile(path.join(wt, 'src/b.ts'), 'import { greet } from "./a";\ngreet();\n', 'utf8');
});
afterEach(async () => {
  await __resetLspSessionsForTests();
  delete process.env.LSP_DISABLED;
  await fs.rm(wt, { recursive: true, force: true });
  await fs.rm(`${wt}.log`, { force: true });
});

describe('ENG-13 wiring in a real coding run', () => {
  it('a run starts a server on lsp_*, edits carry its new errors, and the run end shuts it down', async () => {
    const turns = [
      call('c1', 'lsp_definition', { path: 'src/b.ts', line: 2, column: 1 }),
      call('c2', 'edit_file', { path: 'src/a.ts', old_string: '  return 1;', new_string: '  return 1; // ERROR_HERE:oops' }),
    ];
    let i = 0;
    mockRunModelTurn.mockImplementation(async (_p: any, m: any, tools: any) => {
      requests.push(JSON.parse(JSON.stringify(m)));
      return tools && i < turns.length ? turns[i++] : textTurn('done');
    });
    await runCodingAgent(makeInput());

    expect(toolResult('c1')).toBe('Definition of `greet` (from src/b.ts:2:1):\nsrc/a.ts:1:17  export function greet() {');
    expect(toolResult('c2')).toMatch(/^Edited src\/a\.ts\n/);
    expect(toolResult('c2')).toContain('[language server] 1 new error after this edit:\n  src/a.ts:2:16 error fake error: oops [fake E1]');

    // local mode: the transport runs on the host, the server watches this process
    expect(mockTransportDeps).toHaveLength(1);
    expect(mockTransportDeps[0].useContainer()).toBe(false);
    expect(mockTransportDeps[0].containerMode()).toBe(false);
    expect(mockSpawners[0].calls).toHaveLength(1);
    expect(await fs.readFile(`${wt}.log`, 'utf8')).toContain(`init-processId ${process.pid}`);

    // the run's hold was released at the end: the server shuts down and the session is gone
    await exited(mockSpawners[0].procs[0]);
    expect(mockSpawners[0].procs[0].exitCode).toBe(0);
    expect(lspSessionFor(SESSION)).toBeUndefined();
  });

  it('LSP_DISABLED=1: no server wiring at all — the tools degrade and edits are untouched', async () => {
    process.env.LSP_DISABLED = '1';
    const turns = [call('c1', 'lsp_references', { path: 'src/b.ts', line: 2, column: 1 })];
    let i = 0;
    mockRunModelTurn.mockImplementation(async (_p: any, m: any, tools: any) => {
      requests.push(JSON.parse(JSON.stringify(m)));
      return tools && i < turns.length ? turns[i++] : textTurn('done');
    });
    await runCodingAgent(makeInput());
    expect(toolResult('c1')).toBe('language server not available for typescript (no language server in this run) — continue with grep / read_file / verify.');
    expect(mockTransportDeps).toHaveLength(0);
  });
});
