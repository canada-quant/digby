/**
 * ZERO-TOOL SCHEDULE-FIRING GUARD (2027-01-01) — loop-level
 * replay/regression tests.
 *
 * Drives the REAL runCodingAgent with a mocked model turn (agent-reject-back.test.ts
 * scaffold): a schedule-triggered firing whose first answer makes probe/state/
 * completion claims with ZERO evidence-bearing tool calls is struck and bounced
 * into EXACTLY ONE bounded retry (`tool_choice: 'required'` + probe notice);
 * a second zero-tool claim ends the run on the deterministic harness note (the
 * fabricated reply is never the final). A genuine claim-free quiet "Nothing
 * new." run is never retried. A clean firing resets the strike streak.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(async () => 'OK'), get: jest.fn(), del: jest.fn(async () => 1), publish: jest.fn(),
    incr: jest.fn(async () => 1), expire: jest.fn(async () => 1),
  },
}));

// MCP integration modules (the coding-integrations import chain).
jest.mock('../github/github-mcp', () => ({
  searchCode: jest.fn(), listIssues: jest.fn(), getIssue: jest.fn(), listPullRequests: jest.fn(),
}));
jest.mock('../google/google-mcp', () => ({
  resolveGoogleAccount: jest.fn(), getGmailMessages: jest.fn(), getGmailMessage: jest.fn(),
  getGmailAttachment: jest.fn(), getCalendarEvents: jest.fn(), listDriveFiles: jest.fn(),
  getDocContent: jest.fn(), getSheetData: jest.fn(),
}));
jest.mock('../slack/slack-mcp', () => ({
  searchMessages: jest.fn(), listChannels: jest.fn(), getChannelHistory: jest.fn(),
}));
jest.mock('../asana/asana-mcp', () => ({
  searchTasks: jest.fn(), listMyTasks: jest.fn(), listProjects: jest.fn(),
}));
jest.mock('../x/x-mcp', () => ({
  search: jest.fn(), getUserProfile: jest.fn(), getTrends: jest.fn(),
}));
jest.mock('../xero/xero-mcp', () => ({
  getOrganisation: jest.fn(), getContacts: jest.fn(), getInvoices: jest.fn(),
}));
jest.mock('../plaid/plaid-mcp', () => ({
  getAccounts: jest.fn(), getBalances: jest.fn(), getTransactions: jest.fn(),
}));
jest.mock('../imessage/imessage.service', () => ({
  getPrimaryAgent: jest.fn(), isOnline: jest.fn(),
}));
jest.mock('../imessage/agent-link', () => ({ agentBroker: { dispatch: jest.fn() } }));

// The model turn: ONE mock drives every case.
const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return { ...actual, seatUnservableReason: async () => null, runModelTurn: (...a: any[]) => mockRunModelTurn(...a) };
});

const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  recordRunSpend: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike' },
}));
const mockEmitHookEventSafe: jest.Mock = jest.fn(async () => {});
jest.mock('../platform/hooks.service', () => ({
  __esModule: true,
  emitHookEventSafe: (...a: any[]) => mockEmitHookEventSafe(...a),
}));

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
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0) }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));

import redisClient from '../../../config/redis';
import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import {
  ZERO_TOOL_GUARD_RETRY_MARKER,
  ZERO_TOOL_GUARD_EXHAUSTED_NOTE,
  zeroToolStrikeKey,
  zeroToolStrikeAlertKey,
} from './zero-tool-schedule-guard';

const redis = redisClient as unknown as { incr: jest.Mock; set: jest.Mock; del: jest.Mock; expire: jest.Mock };

const CHAT_TEST_PROFILE: AgentProfile = {
  kind: 'chat',
  maxSteps: 6,
  maxDelegations: 0,
  contextCharBudget: 100_000,
  workspaceTools: false,
  planReminders: false,
  memorySource: 'chat',
};

const makeInput = (opts: { scheduleId?: string } = {}): AgentRunInput => ({
  worktree: '/tmp/zero-tool-guard-test',
  sessionId: 'sess-zt-1',
  projectId: 'p1',
  userId: 'u1',
  permissionMode: 'auto',
  model: 'glm-5.2',
  projectName: 'test',
  branch: 'main',
  profile: CHAT_TEST_PROFILE,
  doctrineOverride: 'You are a test agent.',
  history: [],
  userMessage: 'hourly watch firing',
  emit: jest.fn(),
  machineTriggered: true,
  ...(opts.scheduleId ? { firedByScheduleId: opts.scheduleId } : {}),
});

// The self-host pattern: stale SHA + fabricated probe/completion claims + clock.
const FABRICATED_ZERO_TOOL = {
  content: 'Checked the box (currentStep 0): main is at 9f3a1c2, deploy 12345678901 is live, PR #1234 merged — all green at 15:41Z.',
  reasoning: '', toolCalls: [], finishReason: 'stop',
};
const QUIET = { content: 'Nothing new.', reasoning: '', toolCalls: [], finishReason: 'stop' };

beforeEach(() => {
  jest.clearAllMocks();
  _store.clear();
  redis.incr.mockResolvedValue(1);
  redis.set.mockResolvedValue('OK');
  redis.del.mockResolvedValue(1);
});

describe('zero-tool schedule guard in the agent loop', () => {
  it('REPLAY: a schedule firing that answers turn 1 with claims and ZERO evidence tool calls is struck and retried ONCE with tool_choice required; a second zero-tool claim ends on the harness note', async () => {
    mockRunModelTurn
      .mockResolvedValueOnce(FABRICATED_ZERO_TOOL)
      .mockResolvedValueOnce(FABRICATED_ZERO_TOOL);

    const result = await runCodingAgent(makeInput({ scheduleId: 'sched-zt-1' }));

    // Exactly one bounded retry — never a loop.
    expect(mockRunModelTurn).toHaveBeenCalledTimes(2);
    // The retry turn required a real tool call (tool_choice 'required' via opts); the first turn did not.
    expect((mockRunModelTurn.mock.calls[0][6] as any)?.toolChoiceRequired).toBeFalsy();
    expect((mockRunModelTurn.mock.calls[1][6] as any)?.toolChoiceRequired).toBe(true);
    // The probe-required notice reached the model's context.
    const call2Messages = mockRunModelTurn.mock.calls[1][1] as any[];
    const notice = call2Messages.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('ZERO-TOOL GUARD'));
    expect(notice).toBeDefined();
    expect(notice.content).toContain('at least ONE real evidence-bearing tool call');
    // The fabricated reply is NOT the run's final — the deterministic note is.
    expect(result.finalText).toBe(ZERO_TOOL_GUARD_EXHAUSTED_NOTE);
    expect(result.finalText).not.toContain('9f3a1c2');
    // The fabricated drafts are struck in the transcript (never delivered / never few-shot material).
    expect(result.parts.some((p: any) => p.type === 'text' && p.struck === true && typeof p.text === 'string' && p.text.includes('9f3a1c2'))).toBe(true);
    expect(result.parts.some((p: any) => p.type === 'text' && typeof p.text === 'string' && p.text.includes(ZERO_TOOL_GUARD_RETRY_MARKER))).toBe(true);
    // Telemetry: one GUARD_STRIKE retry row + one exhausted row; one strike counted on the schedule, no alert at 1.
    const strikes = mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((m: any) => m?.meta?.seam === 'zero_tool_schedule_guard');
    expect(strikes.map((m: any) => m.meta.outcome)).toEqual(['retry', 'strike', 'exhausted']);
    expect(redis.incr).toHaveBeenCalledWith(zeroToolStrikeKey('sched-zt-1'));
    expect(mockEmitHookEventSafe).not.toHaveBeenCalled();
  });

  it('NEGATIVE CONTROL: a genuine claim-free quiet result ("Nothing new.") is NEVER retried — one turn, and it resets the strike streak', async () => {
    mockRunModelTurn.mockResolvedValueOnce(QUIET);
    const result = await runCodingAgent(makeInput({ scheduleId: 'sched-zt-2' }));
    await new Promise((r) => setTimeout(r, 0)); // let the fire-and-forget reset land

    expect(mockRunModelTurn).toHaveBeenCalledTimes(1);
    expect(result.finalText).toBe('Nothing new.');
    expect(mockRecordLoopMetric.mock.calls.some((c) => c[0]?.meta?.seam === 'zero_tool_schedule_guard')).toBe(false);
    expect(redis.del).toHaveBeenCalledWith(zeroToolStrikeKey('sched-zt-2'));
    expect(redis.del).toHaveBeenCalledWith(zeroToolStrikeAlertKey('sched-zt-2'));
  });

  it('a non-schedule machine run (no firedByScheduleId) is not gated', async () => {
    mockRunModelTurn.mockResolvedValueOnce(FABRICATED_ZERO_TOOL);
    const result = await runCodingAgent(makeInput());
    expect(mockRunModelTurn).toHaveBeenCalledTimes(1);
    expect(result.finalText).toBe(FABRICATED_ZERO_TOOL.content);
  });

  it('>=2 consecutive strike crossings surface ONE attention_needed alert with a reset hint', async () => {
    redis.incr.mockResolvedValueOnce(2);
    mockRunModelTurn.mockResolvedValueOnce(FABRICATED_ZERO_TOOL).mockResolvedValueOnce(FABRICATED_ZERO_TOOL);
    await runCodingAgent(makeInput({ scheduleId: 'sched-zt-3' }));
    await new Promise((r) => setTimeout(r, 0)); // let the fire-and-forget strike land

    expect(mockEmitHookEventSafe).toHaveBeenCalledTimes(1);
    const [chatId, eventType, message, extra] = mockEmitHookEventSafe.mock.calls[0];
    expect(chatId).toBe('sess-zt-1');
    expect(eventType).toBe('attention_needed');
    expect(message).toContain('ZERO-TOOL GUARD');
    expect(message).toContain('Reset hint');
    expect(extra).toMatchObject({ scheduleId: 'sched-zt-3', consecutiveStrikes: 2 });
  });
});
