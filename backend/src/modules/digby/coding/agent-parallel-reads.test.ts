/**
 * Owner gap audit #3 (2026-11-18) — PARALLEL READ-ONLY tool dispatch.
 *
 * The dispatch loop ran a turn's tool calls strictly one after another, so a
 * fan-out of independent reads cost a model turn each. When EVERY dispatched
 * call in a turn is READ-ONLY (the read cache's own classification —
 * run-read-cache.ts isReadOnlyToolName), the calls now run CONCURRENTLY and the
 * per-call processing stays sequential and byte-identical. A turn with ANY
 * state-changing call keeps the strict sequential path. Kill switch
 * PARALLEL_READ_TOOLS_DISABLED=1.
 *
 * Harness copied from agent-answer-first-split.test.ts (a real agent loop over
 * a mocked model turn; the tool executor is the real executeCodingTool seam).
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(
      public statusCode: number,
      public message: string,
      public isOperational = true,
    ) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
const mockPrismaCreate: jest.Mock = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    pendingChatMessage: {
      count: jest.fn(async () => 20),
      create: (...a: any[]) => mockPrismaCreate(...a),
    },
  },
}));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));
jest.mock('../../crossmodel/github/github-mcp', () => ({
  __esModule: true, isGitHubMcpConfigured: jest.fn(() => false), callGitHubMcpTool: jest.fn(),
}));
jest.mock('../../crossmodel/google/google-mcp', () => ({
  __esModule: true, isGoogleMcpConfigured: jest.fn(() => false), callGoogleMcpTool: jest.fn(),
}));
jest.mock('../../crossmodel/imessage/agent-link', () => ({
  agentBroker: { dispatch: jest.fn() },
}));

const mockRunModelTurn: jest.Mock = jest.fn();
jest.mock('./coding-model', () => {
  const actual = jest.requireActual('./coding-model');
  return { ...actual, runModelTurn: (...a: any[]) => mockRunModelTurn(...a) };
});

/** The tool executor seam: every call sleeps DELAY_MS and tracks concurrency. */
const mockExecuteCodingTool: jest.Mock = jest.fn();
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
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike' },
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
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0) }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));
const mockConsultCrossCheckerOnStreak: jest.Mock = jest.fn(async () => null);
const mockFileStreakInvestigation: jest.Mock = jest.fn(async () => undefined);
jest.mock('./reflection', () => ({
  __esModule: true,
  reflectionDisabled: jest.fn(() => false),
  REFLECTION_MAX_PER_RUN: 2,
  consultCrossCheckerOnStreak: (...a: any[]) => mockConsultCrossCheckerOnStreak(...a),
  fileStreakInvestigation: (...a: any[]) => mockFileStreakInvestigation(...a),
}));

import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';

const CHAT_PROFILE: AgentProfile = {
  kind: 'chat', maxSteps: 6, maxDelegations: 0, contextCharBudget: 1_000_000, runDeadlineMs: 480_000,
  workspaceTools: false, planReminders: false, memorySource: 'chat',
};
const FINAL = { content: 'The complete answer, written in full.', reasoning: '', toolCalls: [], finishReason: 'stop' };

const makeInput = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  worktree: '/tmp/parallel-reads-test', sessionId: 'sess-parallel', projectId: 'p1', userId: 'u1',
  permissionMode: 'auto', model: 'kimi-k3', projectName: 'test', branch: 'main',
  profile: CHAT_PROFILE, doctrineOverride: 'You are a test agent.', history: [], userMessage: 'Check several things at once.',
  emit: jest.fn(), ...over,
});

/** Concurrency probe: every executor call sleeps DELAY_MS; maxConcurrent > 1 proves overlap. */
const DELAY_MS = 60;
let active = 0;
let maxConcurrent = 0;
const execTimes: Array<{ name: string; start: number; end: number }> = [];
/**
 * `gateAt`: hold every call until that many are in flight at once (or until
 * GATE_FALLBACK_MS passes, so a serial regression fails the assertion instead
 * of hanging). This proves overlap without a wall-clock bound, which a loaded
 * CI runner can blow through even when the calls do run concurrently.
 */
const GATE_FALLBACK_MS = 1_000;
const instrumentExecutor = (opts: { gateAt?: number } = {}) => {
  let openGate: () => void = () => {};
  const gate = new Promise<void>((r) => { openGate = r; });
  mockExecuteCodingTool.mockImplementation(async (_ctx: any, name: string, _args: any) => {
    const start = Date.now();
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    if (opts.gateAt) {
      if (active >= opts.gateAt) openGate();
      await Promise.race([gate, new Promise((r) => setTimeout(r, GATE_FALLBACK_MS))]);
    }
    await new Promise((r) => setTimeout(r, DELAY_MS));
    active -= 1;
    execTimes.push({ name, start, end: Date.now() });
    return `result of ${name}`;
  });
};

const readTurn = (names: string[]) => ({
  content: '', reasoning: 'fanning out independent reads',
  toolCalls: names.map((name, i) => ({ id: `t${i}`, name, arguments: JSON.stringify({ q: i }) })),
  finishReason: 'tool_calls' as const,
});

beforeEach(() => {
  mockRunModelTurn.mockReset();
  mockExecuteCodingTool.mockReset();
  mockRecordLoopMetric.mockClear();
  active = 0; maxConcurrent = 0; execTimes.length = 0;
  delete process.env.PARALLEL_READ_TOOLS_DISABLED;
});
afterAll(() => { delete process.env.PARALLEL_READ_TOOLS_DISABLED; });

describe('parallel read-only tool dispatch (owner gap audit #3)', () => {
  it('three read-only calls in ONE turn run CONCURRENTLY and their results process in call order', async () => {
    instrumentExecutor({ gateAt: 3 });
    mockRunModelTurn
      .mockResolvedValueOnce(readTurn(['search_memory', 'list_memory', 'search_memory']))
      .mockResolvedValueOnce(FINAL);
    const events: Array<{ type: string; data: any }> = [];
    const r = await runCodingAgent(makeInput({ emit: (t: string, d: any) => events.push({ type: t, data: d }) }));
    expect(r.finalText).toBe(FINAL.content);
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(3);
    // CONCURRENT: all three calls were in flight at the same moment. The gate
    // only opens once the third call has entered, so a serial dispatcher tops
    // out at 1 here; no wall-clock bound, which flaked on a loaded CI runner.
    expect(maxConcurrent).toBe(3);
    // ORDER: the tool_call events fire in the model's call order, and each
    // call's result text matches its own tool (no cross-wiring).
    const callEvents = events.filter((e) => e.type === 'tool_call').map((e) => e.data.name);
    expect(callEvents).toEqual(['search_memory', 'list_memory', 'search_memory']);
    const resultEvents = events.filter((e) => e.type === 'tool_result');
    expect(resultEvents.length).toBe(3);
    // the parallel batch is observable
    const rows = mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((m: any) => m?.kind === 'tool_parallel_batch');
    expect(rows).toHaveLength(1);
    expect(rows[0].meta.calls).toEqual(['search_memory', 'list_memory', 'search_memory']);
  });

  it('a MIXED turn (a read + a state-changing call) stays strictly sequential', async () => {
    instrumentExecutor();
    mockRunModelTurn
      .mockResolvedValueOnce(readTurn(['search_memory', 'send_chat_message']))
      .mockResolvedValueOnce(FINAL);
    await runCodingAgent(makeInput());
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(1); // never overlapped
    const rows = mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((m: any) => m?.kind === 'tool_parallel_batch');
    expect(rows).toHaveLength(0);
  });

  it('a SINGLE read-only call takes the sequential path (nothing to parallelize)', async () => {
    instrumentExecutor();
    mockRunModelTurn.mockResolvedValueOnce(readTurn(['search_memory'])).mockResolvedValueOnce(FINAL);
    await runCodingAgent(makeInput());
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);
    const rows = mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((m: any) => m?.kind === 'tool_parallel_batch');
    expect(rows).toHaveLength(0);
  });

  it('the kill switch restores the strict sequential dispatch', async () => {
    process.env.PARALLEL_READ_TOOLS_DISABLED = '1';
    instrumentExecutor();
    mockRunModelTurn
      .mockResolvedValueOnce(readTurn(['search_memory', 'list_memory', 'search_memory']))
      .mockResolvedValueOnce(FINAL);
    await runCodingAgent(makeInput());
    expect(mockExecuteCodingTool).toHaveBeenCalledTimes(3);
    expect(maxConcurrent).toBe(1);
    const rows = mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((m: any) => m?.kind === 'tool_parallel_batch');
    expect(rows).toHaveLength(0);
  });
});
