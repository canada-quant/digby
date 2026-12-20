/**
 * ENG-4 (2026-11-19) — the REAL agent loop on a CODING profile: the compaction
 * budget comes from the resolved seat's window (agent-profiles.codingContextCharBudget).
 *
 *  - a custom endpoint with a PROBED small window no longer runs at the 160k
 *    registry floor; a probed large window keeps today's 2 × window; built-ins
 *    and inferred sizings are unchanged; a seat with no budget at all keeps the
 *    profile's 90k (the old fixed ~22k-token budget);
 *  - the budget is re-derived against THIS run's offered tool schema and logged
 *    once per run — orchestrator AND every worker, each on its own seat;
 *  - a large-window seat does not compact a ~113k-char transcript (past the old
 *    ~63k trigger) while an unknown-window or a small-window seat does;
 *  - CODING_CONTEXT_MODEL_SIZED_DISABLED=1 restores `seat ?? profile` exactly.
 *
 * Harness: agent-context.c.test.ts / agent-delegation.test.ts (repo-standard stand-ins).
 */

const mockUtilityChat: jest.Mock = jest.fn(async () => 'RECAP: searched four sources.');
jest.mock('../../../utils/utility-llm', () => ({
  ...jest.requireActual('../../../utils/utility-llm'),
  utilityChat: (...a: any[]) => mockUtilityChat(...a),
}));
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

// MCP integration modules (the coding-integrations import chain).
jest.mock('../../crossmodel/github/github-mcp', () => ({
  searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn(),
}));
jest.mock('../../crossmodel/google/google-mcp', () => ({
  resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(),
  getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(),
  getDocContent: jest.fn(), getSheetData: jest.fn(),
}));
jest.mock('../../crossmodel/slack/slack-mcp', () => ({
  searchMessages: jest.fn(), listChannels: jest.fn(), getChannelHistory: jest.fn(),
}));
jest.mock('../../crossmodel/asana/asana-mcp', () => ({
  searchTasks: jest.fn(), listMyTasks: jest.fn(), listProjects: jest.fn(),
}));
jest.mock('../../crossmodel/x/x-mcp', () => ({
  search: jest.fn(), getUserProfile: jest.fn(), getTrends: jest.fn(),
}));
jest.mock('../../crossmodel/xero/xero-mcp', () => ({
  getOrganisation: jest.fn(), getContacts: jest.fn(), getInvoices: jest.fn(),
}));
jest.mock('../../crossmodel/plaid/plaid-mcp', () => ({
  getAccounts: jest.fn(), getBalances: jest.fn(), getTransactions: jest.fn(),
}));
jest.mock('../../crossmodel/imessage/imessage.service', () => ({
  getPrimaryAgent: jest.fn(), isOnline: jest.fn(),
}));
jest.mock('../../crossmodel/imessage/agent-link', () => ({
  agentBroker: { dispatch: jest.fn() },
}));

// The model turn: ONE mock drives every case. A spec with NO budget at all
// ('raw:no-budget') stands in for a seat that carries none — the only way the
// profile's 90k can bind on the real run path.
const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return {
    ...actual,
    seatUnservableReason: async () => null,
    runModelTurn: (...a: any[]) => mockRunModelTurn(...a),
    resolveProviderForRun: async (model: string, ...rest: any[]) => (model === 'raw:no-budget'
      ? { url: 'http://raw.test/v1/chat/completions', apiKey: 'k', model: 'no-budget', label: 'raw (custom endpoint)', extra: {} }
      : actual.resolveProviderForRun(model, ...rest)),
  };
});

const mockExecuteCodingTool: jest.Mock = jest.fn(async () => 'small result');
jest.mock('./tools', () => {
  const actual = jest.requireActual('./tools');
  return { ...actual, executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...a) };
});

const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  recordRunSpend: jest.fn(),
  noteSeatFallback: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', GUARD_MISS: 'guard_miss', CONTEXT_BUDGET: 'context_budget', CONTEXT_COMPACTION: 'context_compaction' },
}));

// Custom endpoints: a self-hosted 32k model whose window Detect capabilities
// PROBED, a 1M-window model (probed), and the gateway glm-5.3 with no window
// (family-sized to 4M — an inferred sizing, unchanged).
const REG = (model: string, label: string, extra: Record<string, any> = {}) => ({
  url: `http://${label}.test/v1/chat/completions`, apiKey: 'sk', model, label, supportsVision: false, coding: true, chatCapable: true, ...extra,
});
const SMALL = 'vllm-small:qwen3-coder-32k';
const LARGE = 'vllm-large:big-coder-1m';
const GATEWAY_GLM = 'exampleorg-litellm:api-optimize-zai-glm-5.3';
const mockResolveRegistryModel: jest.Mock = jest.fn(async (spec: string) => {
  if (spec === SMALL) return REG('qwen3-coder-32k', 'vllm-small', { contextWindow: 32_768, contextWindowSource: 'probed' });
  if (spec === LARGE) return REG('big-coder-1m', 'vllm-large', { contextWindow: 1_000_000, contextWindowSource: 'probed' });
  if (spec === GATEWAY_GLM) return REG('api-optimize-zai-glm-5.3', 'exampleorg-litellm');
  return null;
});
jest.mock('../../crossmodel/model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistryModel(...a),
}));
// The Helper seat (helper-tier workers, e.g. the verifier) is set per test.
let mockHelperSeat = '';
jest.mock('../../crossmodel/model-endpoints/model-roles.service', () => ({
  __esModule: true,
  resolveRoleModel: async (role: string) => (role === 'coding_helper' ? mockHelperSeat : ''),
}));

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
  JOURNAL_ENTRIES_N: 6,
  MACHINE_JOURNAL_ENTRIES_N: 10,
  MACHINE_JOURNAL_BLOCK_CAP: 4000,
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
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  storeFindings: jest.fn(async () => 1),
  buildSessionMemoryInventory: jest.fn(async () => ''),
}));
jest.mock('./run-receipts.service', () => ({ __esModule: true, recordRunReceiptAsync: jest.fn() }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));

import logger from '../../../utils/logger';
import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import { CODING_PROFILE, CODING_CONTEXT_CHAR_FLOOR, codingContextCharBudget, type AgentProfile } from './agent-profiles';
import { __resetContextCharCeilingsForTests, registryContextChars } from './coding-model';
import { __resetSeatInvalidRequestLatchesForTests } from './seat-invalid-request';

// The REAL coding budgets (90k profile constant) with the workspace machinery
// off — the budget path is profile-kind driven; the worktree / container /
// plan seams have their own suites.
const CODING: AgentProfile = { ...CODING_PROFILE, maxSteps: 8, maxDelegations: 4, workspaceTools: false, planReminders: false };

const makeInput = (model: string): AgentRunInput => ({
  worktree: '/tmp/eng4-context-test', sessionId: 'sess-eng4-ctx', projectId: 'p1', userId: 'u1',
  permissionMode: 'auto', model, projectName: 'test', branch: 'main', profile: CODING,
  doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Fix the parser.', emit: jest.fn(),
});
const FINAL = { content: 'Done.', reasoning: '', toolCalls: [], finishReason: 'stop' };
const contextEvents = (input: AgentRunInput) => (input.emit as jest.Mock).mock.calls.filter((c) => c[0] === 'context').map((c) => c[1]);
const rows = (kind: string) => mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r?.kind === kind);
/** The once-per-run budget log lines (object form: message + contextBudget meta). */
const budgetLogs = () => (logger.info as jest.Mock).mock.calls.map((c) => c[0]).filter((o) => o && typeof o === 'object' && /context budget/.test(String(o.message)));

beforeEach(() => {
  jest.clearAllMocks();
  _store.clear();
  mockHelperSeat = '';
  delete process.env.CODING_CONTEXT_MODEL_SIZED_DISABLED;
  delete process.env.REGISTRY_CONTEXT_FAMILY_DISABLED;
  __resetContextCharCeilingsForTests();
  __resetSeatInvalidRequestLatchesForTests();
});

describe('a coding run sizes its budget to the resolved seat', () => {
  it('a PROBED 32k window: below the old 160k floor, derived against the run\'s own tool schema, logged once with its source', async () => {
    mockRunModelTurn.mockResolvedValueOnce(FINAL);
    const input = makeInput(SMALL);
    await runCodingAgent(input);
    const logs = budgetLogs();
    expect(logs).toHaveLength(1);
    const meta = logs[0].contextBudget;
    expect(meta).toMatchObject({ budgetSource: 'probed_window', seatContextChars: 160_000, seatContextSource: 'registry', windowTokens: 32_768, outputReserveTokens: 8_192, worker: false });
    expect(meta.toolSchemaChars).toBeGreaterThan(50_000); // the orchestrator offers the whole coding tool set
    // exactly the pure mapping over what the run offered
    const expected = codingContextCharBudget(90_000, { contextChars: 160_000, windowTokens: 32_768, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: meta.toolSchemaChars });
    expect(meta.chars).toBe(expected.chars);
    expect(meta.chars).toBe(CODING_CONTEXT_CHAR_FLOOR); // the orchestrator's schema alone overflows a 32k window
    expect(String(logs[0].message)).toMatch(/context budget 32000 chars on vllm-small:qwen3-coder-32k — probed_window: 32768-token window/);
    // the event and the context_budget row carry the budget the run compacts against, and name the seat
    expect(contextEvents(input)[0]).toMatchObject({ budget: 32_000, budgetSource: 'registry', seatContextSource: 'registry' });
    expect(rows('context_budget')[0]).toMatchObject({ value: 32_000, meta: { budget: 32_000, seatContextChars: 160_000, codingBudgetSource: 'probed_window', windowTokens: 32_768, windowSource: 'probed', outcome: 'run_start' } });
  });

  it('a PROBED 1M window keeps today\'s 2 × window (2M chars) — the share binds', async () => {
    mockRunModelTurn.mockResolvedValueOnce(FINAL);
    const input = makeInput(LARGE);
    await runCodingAgent(input);
    expect(budgetLogs()[0].contextBudget).toMatchObject({ chars: 2_000_000, budgetSource: 'probed_window', windowTokens: 1_000_000 });
    expect(contextEvents(input)[0]).toMatchObject({ budget: registryContextChars(1_000_000) });
  });

  it('built-in seats and inferred sizings are unchanged: kimi-k3 800k, glm-5.3 4M, gateway glm (family) 4M', async () => {
    for (const [model, chars, seatSource] of [['kimi-k3', 800_000, 'builtin'], ['glm-5.3', 4_000_000, 'builtin'], [GATEWAY_GLM, 4_000_000, 'family']] as const) {
      jest.clearAllMocks();
      mockRunModelTurn.mockResolvedValueOnce(FINAL);
      const input = makeInput(model);
      await runCodingAgent(input);
      expect(budgetLogs()[0].contextBudget).toMatchObject({ chars, budgetSource: 'seat', seatContextSource: seatSource, windowTokens: null });
      expect(contextEvents(input)[0].budget).toBe(chars);
    }
  });

  it('a seat with no budget at all keeps the profile\'s 90k (the old fixed ~22k-token budget)', async () => {
    mockRunModelTurn.mockResolvedValueOnce(FINAL);
    const input = makeInput('raw:no-budget');
    await runCodingAgent(input);
    expect(budgetLogs()[0].contextBudget).toMatchObject({ chars: 90_000, budgetSource: 'profile' });
    expect(contextEvents(input)[0]).toMatchObject({ budget: 90_000, budgetSource: 'profile' });
  });

  it('kill switch CODING_CONTEXT_MODEL_SIZED_DISABLED=1 restores `seat ?? profile` exactly (160k on the 32k seat)', async () => {
    process.env.CODING_CONTEXT_MODEL_SIZED_DISABLED = '1';
    mockRunModelTurn.mockResolvedValueOnce(FINAL).mockResolvedValueOnce(FINAL);
    const small = makeInput(SMALL);
    await runCodingAgent(small);
    expect(contextEvents(small)[0]).toMatchObject({ budget: 160_000, budgetSource: 'registry' });
    expect(String(budgetLogs()[0].message)).toContain('CODING_CONTEXT_MODEL_SIZED_DISABLED');
    const raw = makeInput('raw:no-budget');
    await runCodingAgent(raw);
    expect(contextEvents(raw)[0].budget).toBe(90_000);
  });
});

describe('per worker: a worker on a DIFFERENT seat sizes to its own window', () => {
  const orchTurn = (toolCalls: any[]) => ({ content: '', reasoning: '', toolCalls, finishReason: 'tool_calls' });
  const finalTurn = (content: string) => ({ content, reasoning: '', toolCalls: [], finishReason: 'stop' });

  it('orchestrator on the 1M window (2M chars), its verifier on the Helper seat\'s 32k window — each logs its own budget', async () => {
    mockHelperSeat = SMALL;
    mockRunModelTurn
      .mockResolvedValueOnce(orchTurn([{ id: 'tc1', name: 'delegate', arguments: JSON.stringify({ role: 'verifier', task: 'run the verify chain', title: 'Verify' }) }]))
      .mockResolvedValueOnce(finalTurn('Chain ran; all green.\n```json\n{"status":"done"}\n```'))
      .mockResolvedValueOnce(finalTurn('All done.'));
    await runCodingAgent(makeInput(LARGE));
    expect(mockRunModelTurn.mock.calls.map((c) => c[0].model)).toEqual(['big-coder-1m', 'qwen3-coder-32k', 'big-coder-1m']);
    const logs = budgetLogs().map((l) => l.contextBudget);
    expect(logs).toHaveLength(2);
    const [orch, worker] = [logs.find((l) => !l.worker), logs.find((l) => l.worker)];
    expect(orch).toMatchObject({ chars: 2_000_000, windowTokens: 1_000_000, budgetSource: 'probed_window' });
    expect(worker).toMatchObject({ windowTokens: 32_768, budgetSource: 'probed_window', outputReserveTokens: 8_192 });
    // the worker's role tools are a fraction of the orchestrator's schema, so its budget is NOT the floor
    expect(worker.toolSchemaChars).toBeLessThan(orch.toolSchemaChars);
    expect(worker.chars).toBe(codingContextCharBudget(90_000, { windowTokens: 32_768, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: worker.toolSchemaChars }).chars);
    expect(worker.chars).toBeGreaterThan(CODING_CONTEXT_CHAR_FLOOR);
    expect(worker.chars).toBeLessThan(160_000); // today's registry floor for this seat
  });
});

describe('the compaction trigger: ~113k chars of transcript (past the old ~63k trigger)', () => {
  // 8 distinct search_memory results at the 14,008-char mock body ≈ 113k chars
  // in one round (the transcript keeps the full result).
  const toolTurn = (r: number) => ({
    content: '', reasoning: '', finishReason: 'tool_calls',
    toolCalls: Array.from({ length: 8 }, (_, j) => ({ id: `w${r}-${j}`, name: 'search_memory', arguments: JSON.stringify({ query: `parser-${r}-${j}` }) })),
  });
  const drive = () => {
    mockExecuteCodingTool.mockImplementation(async () => `RESULT ${'y'.repeat(14_000)}`);
    mockRunModelTurn.mockResolvedValueOnce(toolTurn(0)).mockResolvedValueOnce(toolTurn(1)).mockResolvedValueOnce(FINAL);
  };
  const compactions = (input: AgentRunInput) => Math.max(0, ...contextEvents(input).map((e) => Number(e.compactions ?? 0)));

  it('a large-window seat (probed 1M → 2M chars, trigger 1.4M) does NOT compact', async () => {
    drive();
    const input = makeInput(LARGE);
    const result = await runCodingAgent(input);
    expect(result.finalText).toContain('Done.');
    expect(mockUtilityChat).not.toHaveBeenCalled();
    expect(rows('context_compaction')).toEqual([]);
    expect(compactions(input)).toBe(0);
  });

  it('a seat with no budget (the profile\'s 90k, trigger ~63k) DOES compact', async () => {
    drive();
    const input = makeInput('raw:no-budget');
    await runCodingAgent(input);
    expect(mockUtilityChat).toHaveBeenCalled();
    expect(compactions(input)).toBeGreaterThan(0);
  });

  it('a small probed window (32k) DOES compact — before the window fills, not at the 160k floor', async () => {
    drive();
    const input = makeInput(SMALL);
    await runCodingAgent(input);
    expect(mockUtilityChat).toHaveBeenCalled();
    expect(compactions(input)).toBeGreaterThan(0);
  });
});
