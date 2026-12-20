/**
 * The REAL agent loop measures each provider request against the seat's
 * input window before sending it (input-budget.ts).
 *
 *  - a seat whose window is KNOWN (here: a probed 32k self-hosted model) never
 *    receives a request larger than its allowance — the run switches to
 *    progressive tool disclosure first, and the guard bounds what is left;
 *  - a seat whose window is UNKNOWN (the 160k default sizing) gets exactly the
 *    request it got before — no window is invented from the default floor;
 *  - a window the provider NAMED in an earlier rejection counts as known.
 *
 * Harness: agent-context-budget.eng4.test.ts (repo-standard stand-ins).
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
const UNKNOWN = 'vllm-unknown:mystery-model';
const mockResolveRegistryModel: jest.Mock = jest.fn(async (spec: string) => {
  if (spec === SMALL) return REG('qwen3-coder-32k', 'vllm-small', { contextWindow: 32_768, contextWindowSource: 'probed' });
  if (spec === LARGE) return REG('big-coder-1m', 'vllm-large', { contextWindow: 1_000_000, contextWindowSource: 'probed' });
  if (spec === GATEWAY_GLM) return REG('api-optimize-zai-glm-5.3', 'exampleorg-litellm');
  if (spec === UNKNOWN) return REG('mystery-model', 'vllm-unknown');
  return null;
});
jest.mock('../../crossmodel/model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistryModel(...a),
}));
// The Helper seat (helper-tier workers, e.g. the verifier) is set per test.
const mockHelperSeat = '';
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

import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import { CODING_PROFILE, type AgentProfile } from './agent-profiles';
import { __resetContextCharCeilingsForTests, __resetThinkingBudgetLatchForTests, learnContextWindow, resolveProviderForRun } from './coding-model';
import { __resetSeatInvalidRequestLatchesForTests } from './seat-invalid-request';
import { messagesTokens, toolsTokens, resolveInputBudget } from './input-budget';

const CODING: AgentProfile = { ...CODING_PROFILE, maxSteps: 4, maxDelegations: 0, workspaceTools: false, planReminders: false };
const makeInput = (model: string): AgentRunInput => ({
  worktree: '/tmp/input-budget-test', sessionId: 'sess-input-budget', projectId: 'p1', userId: 'u1',
  permissionMode: 'auto', model, projectName: 'test', branch: 'main', profile: CODING,
  doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Fix the parser.', emit: jest.fn(),
});
const FINAL = { content: 'Done.', reasoning: '', toolCalls: [], finishReason: 'stop' };
/** runModelTurn(provider, messages, tools, …) — the payload the guard bounded. */
const sentTokens = (call: any[]) => messagesTokens(call[1]) + toolsTokens(call[2]);
const sentToolNames = (call: any[]) => (call[2] ?? []).map((t: any) => t.function.name);
const budgetRows = () => mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r?.kind === 'context_budget');

beforeEach(() => {
  jest.clearAllMocks();
  _store.clear();
  __resetContextCharCeilingsForTests();
  __resetThinkingBudgetLatchForTests(); // clears learned context windows too
  __resetSeatInvalidRequestLatchesForTests();
});

describe('pre-send input budget on the real agent loop', () => {
  it('a KNOWN 32k window: progressive disclosure first, and the request sent fits the allowance', async () => {
    mockRunModelTurn.mockResolvedValueOnce(FINAL);
    await runCodingAgent(makeInput(SMALL));
    const call = mockRunModelTurn.mock.calls[0];
    const allowance = resolveInputBudget({ tokens: 32_768, measured: false }).inputTokens;
    expect(sentTokens(call)).toBeLessThanOrEqual(allowance);
    expect(sentToolNames(call)).toContain('read_file'); // the core survives
    expect(budgetRows().some((r) => r.meta?.outcome === 'tool_groups_forced' && r.meta?.trigger === 'preflight' && r.meta?.windowTokens === 32_768)).toBe(true);
  });

  it('an UNKNOWN window (default sizing): the request is sent exactly as before — no window is invented', async () => {
    const p = await resolveProviderForRun(UNKNOWN, 'u1');
    expect(p.contextCharsSource).toBe('default'); // premise: the 160k floor, not a window
    expect(p.contextWindowTokens).toBeUndefined();
    mockRunModelTurn.mockResolvedValueOnce(FINAL);
    await runCodingAgent(makeInput(UNKNOWN));
    const call = mockRunModelTurn.mock.calls[0];
    // The same request would have been cut on a 32k window — here it is not.
    expect(sentTokens(call)).toBeGreaterThan(resolveInputBudget({ tokens: 32_768, measured: false }).inputTokens);
    expect(sentToolNames(call)).not.toContain('load_tools'); // no forced disclosure
    expect(budgetRows().some((r) => r.meta?.outcome === 'tool_groups_forced' || String(r.meta?.outcome).startsWith('input_budget'))).toBe(false);
  });

  it('a window the provider NAMED in an earlier rejection is a known window', async () => {
    const p = await resolveProviderForRun(UNKNOWN, 'u1');
    learnContextWindow(p, 32_768);
    mockRunModelTurn.mockResolvedValueOnce(FINAL);
    await runCodingAgent(makeInput(UNKNOWN));
    const call = mockRunModelTurn.mock.calls[0];
    expect(sentTokens(call)).toBeLessThanOrEqual(resolveInputBudget({ tokens: 32_768, measured: true }).inputTokens);
    expect(budgetRows().some((r) => r.meta?.trigger === 'preflight' && r.meta?.windowSource === 'provider_error')).toBe(true);
  });
});
