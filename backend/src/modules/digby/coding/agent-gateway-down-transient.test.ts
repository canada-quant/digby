/**
 * CONNECT-TIME REFUSALS AND REQUEST TIMEOUTS TAKE THE TRANSIENT LANE
 * (incident 2026-12-02, self-host lab).
 *
 * The gateway (a LiteLLM proxy over a private mesh, 100.127.254.254:4001) restarted
 * through a deploy window. Every model call during that window failed with
 * `connect ECONNREFUSED 100.127.254.254:4001` — the TCP stack saying the server
 * is not there — and, because agent.ts's transport regex covered
 * ECONNRESET|ETIMEDOUT but NOT the connect-time codes nor axios's timeout
 * message shape (`timeout of 600000ms exceeded`, whose ECONNABORTED code
 * never reaches the string), the failure fell to the SIZE lane: 10 runs
 * (chat AND coding, transcripts 108k–155k vs a 2097k budget) each shrank a
 * transcript the server never saw, twice, then died `model provider killed
 * the run (size failure)` — no backoff, no seat failover (gated on
 * `transient`), no transient auto-resume (transient-resume.ts /
 * run-executor key on modelErrorKind === 'transient'). Evidence:
 * loop_metrics provider_rejected rows lane:'size' outcome:'gave_up'
 * (03:00–04:00 and 16:00 windows) + the verbatim agent_runs error strings.
 *
 * The fix pinned here: the transient classifier's transport regex now also
 * matches ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|timeout of Nms
 * exceeded — the same connect-time set helper-seat.ts CONNECTION_CODES
 * already treats as connection-level failures. The log-signal sweep
 * deliberately keeps these rows sweep-VISIBLE (retried ≠ demoted; pins
 * cf7baffd / 598c6299 / turn-failure-classification.ts) — that half of the
 * adjudication is asserted below too, so this suite owns BOTH halves.
 *
 * Scaffold mirrors agent-429-throttle.cffaa701.test.ts (same mock set).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({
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

const mockExecuteCodingTool: jest.Mock = jest.fn(async () => 'probe result: ok');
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
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike', PROVIDER_REJECTED: 'provider_rejected' },
}));

// Keyed-shell determinism (same reason as the throttle suite): the lead-seat
// fallback serves built-ins only when provider keys exist — pin the keyless
// instance so the give-up lanes here are deterministic in CI.
const SEAT_FALLBACK_ENV_KEYS = ['ZAI_API_KEY', 'DEEPSEEK_API_KEY', 'MOONSHOT_API_KEY'];
const savedSeatFallbackEnv = SEAT_FALLBACK_ENV_KEYS.map((k) => ({ k, v: process.env[k] }));
beforeAll(() => { for (const { k } of savedSeatFallbackEnv) delete process.env[k]; });
afterAll(() => { for (const { k, v } of savedSeatFallbackEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

const mockFileFeedbackTicket: jest.Mock = jest.fn(async () => ({ id: 'ticket-1' }));
jest.mock('../../crossmodel/feedback/feedback.service', () => {
  const actual = jest.requireActual('../../crossmodel/feedback/feedback.service');
  return { ...actual, fileFeedbackTicket: (...a: any[]) => mockFileFeedbackTicket(...a) };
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
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0) }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));

import { runCodingAgent } from './agent';
import { isExternalTransportFailure } from './turn-failure-classification';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import fs from 'fs';
import path from 'path';

const CODING_TEST_PROFILE: AgentProfile = {
  kind: 'coding',
  maxSteps: 10,
  maxDelegations: 0,
  contextCharBudget: 90_000,
  workspaceTools: false,
  planReminders: false,
  memorySource: 'coding',
};

const makeInput = (extra?: Partial<AgentRunInput>): { input: AgentRunInput; emit: jest.Mock } => {
  const emit = jest.fn();
  const input: AgentRunInput = {
    worktree: '/tmp/gateway-down-transient',
    sessionId: 'sess-gateway-down',
    projectId: 'p1',
    userId: 'u1',
    permissionMode: 'auto',
    model: 'glm-5.3',
    projectName: 'test',
    branch: 'main',
    profile: CODING_TEST_PROFILE,
    doctrineOverride: 'You are a test agent.',
    history: [
      { role: 'assistant', content: 'earlier answer' },
      { role: 'user', content: 'earlier question' },
    ] as any,
    userMessage: 'continue the run',
    emit,
    ...(extra ?? {}),
  } as AgentRunInput;
  return { input, emit };
};

/** The incident's connect refusal: no response object, no status, no body. */
const connRefused = () => new Error('connect ECONNREFUSED 100.127.254.254:4001');

/** The incident's axios timeout shape — the code (ECONNABORTED) never reaches the string. */
const axiosTimeout = () => new Error('timeout of 600000ms exceeded');

const GOOD_FINAL = { content: 'Here is the answer.', reasoning: '', toolCalls: [], finishReason: 'stop' };

const ENV_KEYS = ['AGENT_TRANSIENT_BACKOFF_MS', 'AGENT_TRANSIENT_BACKOFF_MACHINE_MS'] as const;

beforeEach(() => {
  jest.clearAllMocks();
  _store.clear();
  mockExecuteCodingTool.mockResolvedValue('probe result: ok');
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

const progressLines = (emit: jest.Mock) =>
  emit.mock.calls.filter((c) => c[0] === 'progress').map((c) => String(c[1]?.message ?? ''));

/* ── 1. Recovery: the restart blip is ridden out, nothing shrinks ─────────── */

describe('a connect-time refusal recovers via backoff (the 2026-12-02 incident shape)', () => {
  it('ECONNREFUSED once → transient backoff → SAME request retried → run completes', async () => {
    process.env.AGENT_TRANSIENT_BACKOFF_MS = '1,1,1';
    mockRunModelTurn
      .mockImplementationOnce(async () => { throw connRefused(); })
      .mockResolvedValueOnce(GOOD_FINAL);
    const { input, emit } = makeInput(); // interactive: user table, no seat failover needed

    const result = await runCodingAgent(input);

    expect(result.modelErrored).toBeFalsy();
    expect(result.finalText).toContain('Here is the answer.');
    expect(mockRunModelTurn).toHaveBeenCalledTimes(2); // SAME request resent — no shrink in between
    const progress = progressLines(emit);
    expect(progress.some((m) => m.includes('Provider hiccup') && m.includes('backing off'))).toBe(true);
    expect(progress.some((m) => m.includes('shrank context'))).toBe(false); // never the size lane
  });

  it('the axios timeout shape (`timeout of 600000ms exceeded`) rides the same lane', async () => {
    process.env.AGENT_TRANSIENT_BACKOFF_MS = '1,1,1';
    mockRunModelTurn
      .mockImplementationOnce(async () => { throw axiosTimeout(); })
      .mockResolvedValueOnce(GOOD_FINAL);
    const { input } = makeInput();

    const result = await runCodingAgent(input);

    expect(result.modelErrored).toBeFalsy();
    expect(result.finalText).toContain('Here is the answer.');
    expect(mockRunModelTurn).toHaveBeenCalledTimes(2);
  });
});

/* ── 2. Hard-down: the honest death is TRANSIENT (auto-resume, failover) ──── */

describe('a gateway that stays down dies as transient, not size', () => {
  it('ECONNREFUSED through the whole backoff budget: modelErrorKind transient, lane tagged, note honest', async () => {
    process.env.AGENT_TRANSIENT_BACKOFF_MACHINE_MS = '1,1,1,1,1';
    mockRunModelTurn.mockImplementation(async () => { throw connRefused(); });
    const { input, emit } = makeInput({ machineTriggered: true }); // the incident's scheduled runs

    const result = await runCodingAgent(input);

    expect(result.modelErrored).toBe(true);
    expect(result.modelErrorKind).toBe('transient'); // the fix: 'size' before, no auto-resume / failover
    expect(mockRunModelTurn).toHaveBeenCalledTimes(6); // 1 + 5 machine backoffs
    expect(result.finalText).toContain('connect ECONNREFUSED 100.127.254.254:4001');
    expect(result.finalText).toContain('5 backoff-and-retry attempts exhausted');
    expect(result.finalText).toContain('likely a transient provider issue'); // the note's own verdict
    const progress = progressLines(emit);
    expect(progress.some((m) => m.includes('Provider hiccup') && m.includes('backing off'))).toBe(true);
    expect(progress.some((m) => m.includes('shrank context'))).toBe(false); // the shrink lane never ran
    // Telemetry: the give-up row is filed under the TRANSIENT lane.
    const gaveUp = mockRecordLoopMetric.mock.calls
      .map((c) => c[0])
      .filter((m: any) => m?.kind === 'provider_rejected' && m?.meta?.outcome === 'gave_up');
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0].meta.lane).toBe('transient');
    expect(gaveUp[0].meta.status).toBeUndefined(); // connection-level: the peer never answered
  });

  it('the axios timeout death is transient too (the 294k/158k prod deaths were misfiled size)', async () => {
    process.env.AGENT_TRANSIENT_BACKOFF_MACHINE_MS = '1,1,1,1,1';
    mockRunModelTurn.mockImplementation(async () => { throw axiosTimeout(); });
    const { input } = makeInput({ machineTriggered: true });

    const result = await runCodingAgent(input);

    expect(result.modelErrored).toBe(true);
    expect(result.modelErrorKind).toBe('transient');
    expect(mockRunModelTurn).toHaveBeenCalledTimes(6);
    expect(result.finalText).toContain('timeout of 600000ms exceeded');
  });
});

/* ── 3. The sweep half of the adjudication holds (retried ≠ demoted) ─────── */

describe('the log-signal sweep still files the gateway-down class at full volume', () => {
  it('connect-time codes stay OUT of the external predicate (adjudication 18aa8e12/71c2186f)', () => {
    expect(isExternalTransportFailure({ message: 'connect ECONNREFUSED 100.127.254.254:4001' })).toBe(false);
    expect(isExternalTransportFailure({ message: 'getaddrinfo ENOTFOUND gateway.example.test' })).toBe(false);
    expect(isExternalTransportFailure({ message: 'getaddrinfo EAI_AGAIN gateway.example.test' })).toBe(false);
    expect(isExternalTransportFailure({ message: 'connect EHOSTUNREACH 100.127.254.254:4001' })).toBe(false);
    expect(isExternalTransportFailure({ message: 'timeout of 600000ms exceeded' })).toBe(false);
  });

  it('the lane carries the connect-time set + the axios timeout shape (source pin)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'agent.ts'), 'utf8');
    const lane = src.slice(src.indexOf('const transient = turn.errorStatus === 429'));
    const laneBody = lane.slice(0, 2_000);
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'timeout of \\d+ms exceeded']) {
      expect(laneBody).toContain(code);
    }
  });
});
