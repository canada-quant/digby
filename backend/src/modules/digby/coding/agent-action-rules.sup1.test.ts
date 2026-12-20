/**
 * SUP-1 — the user's approval rules at the agent loop's write seams
 * (coding/agent.ts), over a REAL agent loop with a mocked model turn (the
 * agent-user-mcp.e294f9a4 harness):
 *   - a CONNECTOR write (gmail_send_email) under an Ask rule stages a card
 *     and never reaches the integration executor; under no rule it executes
 *     exactly as before; under Hand off the model gets the draft;
 *   - a user-MCP write under a Hand-off rule returns the draft (never runs);
 *     under an Ask rule an unattended run auto-denies NAMING the rule; with
 *     no rule Auto mode still runs it (parity);
 *   - an MCP tool whose name reads as a payment is never auto-approved by an
 *     allow rule (it keeps the permission mode: Ask asks).
 */

import { createPendingConfirmationTable } from '../platform/pending-confirmations.testkit';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
const mockConfirmations = createPendingConfirmationTable();
jest.mock('../../../config/database', () => ({ __esModule: true, default: { pendingConfirmation: mockConfirmations.api } }));
jest.mock('../../crossmodel/push/web-push.service', () => ({ __esModule: true, notifyWebPush: jest.fn() }));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));
jest.mock('../../crossmodel/github/github-mcp', () => ({ __esModule: true, isGitHubMcpConfigured: jest.fn(() => false), callGitHubMcpTool: jest.fn() }));
jest.mock('../../crossmodel/google/google-mcp', () => ({ __esModule: true, isGoogleMcpConfigured: jest.fn(() => false), callGoogleMcpTool: jest.fn() }));
jest.mock('../../crossmodel/imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));

const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return { ...actual, runModelTurn: (...a: any[]) => mockRunModelTurn(...a) };
});
const mockExecuteCodingTool: jest.Mock = jest.fn(async () => 'probe result: ok');
jest.mock('./tools', () => {
  const actual = jest.requireActual('./tools');
  return { ...actual, executeCodingTool: (...a: any[]) => mockExecuteCodingTool(...a) };
});
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  recordRunSpend: jest.fn(),
  noteSeatFallback: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike' },
}));
const _store = new Map<string, any>();
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { _store.set(ns.join('/') + '::' + key, value); }),
}));
jest.mock('./run-journal.service', () => ({ __esModule: true, getRecentJournalEntries: jest.fn(async () => []), formatJournalBlock: jest.fn(() => '') }));
jest.mock('./container.service', () => ({ __esModule: true, ensureSessionContainer: jest.fn(async () => false), execInContainer: jest.fn(), isContainerMode: jest.fn(() => false) }));
jest.mock('./session-credentials', () => ({ __esModule: true, gatherSessionCredentialEnv: jest.fn(async () => ({})), credentialEnvNote: jest.fn(() => '') }));
jest.mock('./code-index.service', () => ({ __esModule: true, kickCodeIndexSync: jest.fn() }));
jest.mock('../../crossmodel/github/token-manager', () => ({ __esModule: true, getValidToken: jest.fn(async () => null) }));
jest.mock('./datetime-context', () => ({
  __esModule: true,
  loadUserTimezone: jest.fn(async () => 'UTC'),
  buildCodingDateTimeBlock: jest.fn(() => ''),
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0) }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
jest.mock('./reflection', () => ({
  __esModule: true,
  reflectionDisabled: jest.fn(() => false),
  REFLECTION_MAX_PER_RUN: 2,
  consultCrossCheckerOnStreak: jest.fn(async () => null),
  fileStreakInvestigation: jest.fn(async () => undefined),
}));

const mockExecuteIntegration: jest.Mock = jest.fn(async () => JSON.stringify({ ok: true, tool: 'gmail_send_email', ids: {}, message: 'Sent.' }));
jest.mock('./coding-integrations', () => {
  const actual = jest.requireActual('./coding-integrations');
  return { ...actual, executeIntegrationTool: (...a: any[]) => mockExecuteIntegration(...a) };
});

const MCP_SCHEMA = {
  type: 'function' as const,
  function: { name: 'mcp_linear_list_issues', description: '[MCP · Linear · read-only] List issues', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
};
const mockMcpExecute: jest.Mock = jest.fn(async () => '[MCP · Linear · list_issues]\nISSUE-7 open');
const mockLoadUserMcpRunTools: jest.Mock = jest.fn();
jest.mock('../../crossmodel/user-mcp/user-mcp.service', () => ({
  __esModule: true,
  loadUserMcpRunTools: (...a: any[]) => mockLoadUserMcpRunTools(...a),
}));

import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import { __setActionGateDepsForTests } from '../../crossmodel/action-rules/action-gate';
import type { PolicyRule } from '../../crossmodel/action-rules/action-policy';

const CHAT_PROFILE: AgentProfile = {
  kind: 'chat', maxSteps: 6, maxDelegations: 0, contextCharBudget: 1_000_000, runDeadlineMs: 480_000,
  workspaceTools: false, planReminders: false, memorySource: 'chat',
};
const FINAL = { content: 'Done.', reasoning: '', toolCalls: [], finishReason: 'stop' };
const call = (name: string, args: any) => ({ content: '', reasoning: 'act', toolCalls: [{ id: 'c1', name, arguments: JSON.stringify(args) }], finishReason: 'tool_calls' });

const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: '/tmp/agent-action-rules-test', sessionId: 'chat-rules-1', projectId: 'p1', userId: 'user-1',
  permissionMode: 'auto', model: 'kimi-k3', projectName: 'test', branch: 'main',
  profile: CHAT_PROFILE, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Send it',
  userTurnAt: new Date('2026-11-19T12:00:00Z'),
  emit: jest.fn(), ...over,
});
const WRITE = 'mcp_linear_create_issue';
const PAY = 'mcp_stripe_create_payment';
const runTools = () => ({
  schemas: [MCP_SCHEMA, { ...MCP_SCHEMA, function: { ...MCP_SCHEMA.function, name: WRITE } }, { ...MCP_SCHEMA, function: { ...MCP_SCHEMA.function, name: PAY } }],
  names: new Set(['mcp_linear_list_issues', WRITE, PAY]),
  doctrine: '',
  statusLines: [],
  serverHints: ['linear', 'stripe'],
  toolCount: 3,
  isReadOnly: (name: string) => (name === 'mcp_linear_list_issues' ? true : name === WRITE || name === PAY ? false : undefined),
  execute: mockMcpExecute,
});
const resultOf = (): string => JSON.stringify(mockRunModelTurn.mock.calls[1][1]);

let rules: PolicyRule[] = [];
const r = (scope: PolicyRule['scope'], match: string, decision: PolicyRule['decision']): PolicyRule => ({ id: `${scope}-${match}`, scope, match, decision });
const EMAIL = { to: 'ann@acme.com', subject: 'Q3', body: 'Numbers attached.' };

beforeEach(() => {
  mockRunModelTurn.mockReset();
  mockMcpExecute.mockClear();
  mockExecuteIntegration.mockClear();
  mockLoadUserMcpRunTools.mockReset();
  mockLoadUserMcpRunTools.mockResolvedValue(runTools());
  mockConfirmations.reset();
  rules = [];
  __setActionGateDepsForTests({
    loadRules: async () => ({ isChild: false, rules }),
    loadPolicy: async () => ({}),
    utilityChat: async () => '{"appropriate": true, "concerns": []}',
    isGhost: async () => false,
  });
});
afterAll(() => __setActionGateDepsForTests(null));

describe('connector writes at the agent seam', () => {
  it('no rule: gmail_send_email executes exactly as before', async () => {
    mockRunModelTurn.mockResolvedValueOnce(call('gmail_send_email', EMAIL)).mockResolvedValue(FINAL);
    await runCodingAgent(makeInput());
    expect(mockExecuteIntegration).toHaveBeenCalledWith('user-1', 'gmail_send_email', EMAIL, expect.objectContaining({ userTurnAt: new Date('2026-11-19T12:00:00Z') }));
    expect(mockConfirmations.rows).toHaveLength(0);
  });

  it('an Ask rule stages a card; the integration executor is never reached', async () => {
    rules = [r('category', 'email_send', 'ask')];
    mockRunModelTurn.mockResolvedValueOnce(call('gmail_send_email', EMAIL)).mockResolvedValue(FINAL);
    await runCodingAgent(makeInput());
    expect(mockExecuteIntegration).not.toHaveBeenCalled();
    expect(resultOf()).toContain('needsConfirmation');
    expect(mockConfirmations.rows[0]).toMatchObject({ tool: 'gmail_send_email', args: EMAIL, triggeredBy: 'Your rule: Sending email → Ask' });
  });

  it('a Hand-off rule returns the draft; nothing executes, nothing is staged', async () => {
    rules = [r('tool', 'gmail_send_email', 'handoff')];
    mockRunModelTurn.mockResolvedValueOnce(call('gmail_send_email', EMAIL)).mockResolvedValue(FINAL);
    await runCodingAgent(makeInput());
    expect(mockExecuteIntegration).not.toHaveBeenCalled();
    expect(resultOf()).toContain('mailto:ann%40acme.com');
    expect(mockConfirmations.rows).toHaveLength(0);
  });
});

describe('user-MCP writes at the agent seam', () => {
  it('no rule: Auto mode runs the write (parity)', async () => {
    mockRunModelTurn.mockResolvedValueOnce(call(WRITE, { title: 'x' })).mockResolvedValue(FINAL);
    await runCodingAgent(makeInput());
    expect(mockMcpExecute).toHaveBeenLastCalledWith(WRITE, { title: 'x' }, expect.anything());
  });

  it('a Hand-off rule on "Your MCP servers" returns the draft and never runs the tool', async () => {
    rules = [r('category', 'mcp_write', 'handoff')];
    mockRunModelTurn.mockResolvedValueOnce(call(WRITE, { title: 'x' })).mockResolvedValue(FINAL);
    await runCodingAgent(makeInput());
    expect(mockMcpExecute).not.toHaveBeenCalled();
    expect(resultOf()).toContain('handoff');
  });

  it('an Ask rule on an unattended run auto-denies, naming the rule (machine runs follow the rules)', async () => {
    rules = [r('tool', WRITE, 'ask')];
    mockRunModelTurn.mockResolvedValueOnce(call(WRITE, { title: 'x' })).mockResolvedValue(FINAL);
    await runCodingAgent(makeInput({ userTurnAt: undefined, machineTriggered: true }));
    expect(mockMcpExecute).not.toHaveBeenCalled();
    expect(resultOf()).toContain(`AUTO-DENIED: ${WRITE} needs the owner's approval click (Your rule: ${WRITE} → Ask)`);
  });

  it('a payment-shaped MCP tool is never auto-approved by an allow rule: Ask mode still asks (unattended → auto-denied)', async () => {
    rules = [r('category', 'payments', 'allow'), r('tool', PAY, 'allow')];
    mockRunModelTurn.mockResolvedValueOnce(call(PAY, { amount: 100 })).mockResolvedValue(FINAL);
    await runCodingAgent(makeInput({ permissionMode: 'ask', userTurnAt: undefined, machineTriggered: true }));
    expect(mockMcpExecute).not.toHaveBeenCalled();
    expect(resultOf()).toContain(`AUTO-DENIED: ${PAY} changes data and needs a human approval click`);
  });
});
