/**
 * A 401 AUTH REJECTION FAILS FAST WITH THE FIX NAMED (2026-12-02 self-host
 * kimi-401 incident).
 *
 * Machine runs on a self-host whose models are its own custom endpoints (every
 * built-in provider key empty) landed on the built-in kimi-k3 — the hardcoded
 * AGENT_FALLBACK_MODEL_ID last resort — and Moonshot 401'd every call
 * ("Incorrect API key provided", MOONSHOT_API_KEY empty). Across consecutive
 * 401 failures, each run died `model provider killed the run
 * (size failure, HTTP 401)` after compact-and-retrying an 86–98k transcript
 * TWICE against a deterministic rejection, and each unfinished-plan
 * continuation re-queued into the same dead seat — a 3-run death loop with a
 * wrong verdict in the session UI and no pointer to the fix.
 *
 * The fix pinned here (agent.ts AUTH lane, ModelErrorKind 'auth'):
 *  - ONE model call — no compact-and-retry, no backoff (a wrong key is
 *    deterministic; the size lane's shrinks were pure waste);
 *  - the note names the EXACT fix (the built-in's envKey via provider.envKey,
 *    or the endpoint's stored key page) so it is actionable from the UI;
 *  - one deduped owner-action ticket (same doctrine as the billing lane);
 *  - status-gated: a 5xx gateway whose body merely SAYS "Unauthorized" stays
 *    TRANSIENT (fe6f0b0b class); a 403 with a quota body stays BILLING.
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

// Keyed-shell determinism (same reason as the throttle suite): pin the
// keyless instance these tests describe.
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
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import { Readable } from 'stream';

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
    worktree: '/tmp/kimi401-auth-test',
    sessionId: 'sess-kimi401-auth',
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

/** The incident's rejection: Moonshot's keyless-401 body. */
const auth401 = () => Object.assign(new Error('Request failed with status code 401'), {
  response: { status: 401, data: Readable.from(['{"error":{"message":"Incorrect API key provided","type":"incorrect_api_key_error"}}']) },
});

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

describe('a 401 auth rejection fails fast with the fix named (never the size lane)', () => {
  it('one 401 on a keyless built-in (kimi-k3) → kind auth, ONE call (no shrink, no backoff), the note names MOONSHOT_API_KEY + the admin page', async () => {
    mockRunModelTurn.mockImplementation(async () => { throw auth401(); });
    const { input, emit } = makeInput({ model: 'kimi-k3', machineTriggered: true }); // the incident's machine runs on the keyless built-in

    const result = await runCodingAgent(input);

    expect(result.modelErrored).toBe(true);
    expect(result.modelErrorKind).toBe('auth'); // the fix: 'size' before, with 2 pointless shrinks
    expect(mockRunModelTurn).toHaveBeenCalledTimes(1); // deterministic — fail fast, no compact-and-retry
    expect(result.finalText).toContain('PROVIDER AUTH REJECTED (HTTP 401)');
    expect(result.finalText).toContain('MOONSHOT_API_KEY'); // the EXACT env var (provider.envKey)
    expect(result.finalText).toContain('Account → Admin → Model roles'); // actionable from the UI
    expect(result.finalText).not.toContain('Incorrect API key provided'); // raw provider body never echoed into user-visible chat
    const progress = progressLines(emit);
    expect(progress.some((m) => m.includes('shrank context'))).toBe(false); // never the size lane
    expect(progress.some((m) => m.includes('backing off'))).toBe(false); // never the backoff lane
    // One deduped owner-action ticket (title dedup collapses the death loop).
    expect(mockFileFeedbackTicket).toHaveBeenCalledTimes(1);
    expect(mockFileFeedbackTicket.mock.calls[0][0]).toMatchObject({ area: 'owner-action' });
    // Telemetry: the give-up row is filed under the AUTH lane.
    const gaveUp = mockRecordLoopMetric.mock.calls
      .map((c) => c[0])
      .filter((m: any) => m?.kind === 'provider_rejected' && m?.meta?.outcome === 'gave_up');
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0].meta.lane).toBe('auth');
    expect(gaveUp[0].meta.envKey).toBe('MOONSHOT_API_KEY');
  });

  it('a 5xx gateway whose body merely SAYS "Unauthorized" stays TRANSIENT (status-gated, never auth)', async () => {
    process.env.AGENT_TRANSIENT_BACKOFF_MACHINE_MS = '1,1,1,1,1';
    mockRunModelTurn.mockImplementation(async () => {
      throw Object.assign(new Error('Request failed with status code 503'), {
        response: { status: 503, data: Readable.from(['{"error":{"message":"Unauthorized: model group unavailable"}}']) },
      });
    });
    const { input } = makeInput({ machineTriggered: true });

    const result = await runCodingAgent(input);

    expect(result.modelErrored).toBe(true);
    expect(result.modelErrorKind).toBe('transient'); // the fe6f0b0b gateway-5xx class, not auth
    expect(mockRunModelTurn).toHaveBeenCalledTimes(6); // 1 + 5 machine backoffs
    expect(result.finalText).not.toContain('PROVIDER AUTH REJECTED');
  });

  it('a 403 whose body names a QUOTA stays off the auth lane (the billing lane owns it)', async () => {
    process.env.AGENT_TRANSIENT_BACKOFF_MACHINE_MS = '1,1,1,1,1';
    mockRunModelTurn.mockImplementation(async () => {
      throw Object.assign(new Error('Request failed with status code 403'), {
        response: { status: 403, data: Readable.from(['{"error":{"message":"exceeded_current_quota","type":"quota_error"}}']) },
      });
    });
    const { input } = makeInput({ machineTriggered: true });

    const result = await runCodingAgent(input);

    expect(result.modelErrored).toBe(true);
    // The billing lane owns quota bodies (fail-fast owner-action) — never auth.
    expect(result.modelErrorKind).toBe('billing');
    expect(result.finalText).not.toContain('PROVIDER AUTH REJECTED');
  });

  it('never leaks echoed credentials from a raw 401 provider body into user-visible text, logs, or tickets', async () => {
    mockRunModelTurn.mockImplementation(async () => {
      throw Object.assign(new Error('Request failed with status code 401'), {
        response: {
          status: 401,
          data: Readable.from(['{"error":{"message":"Invalid API key: sk-secret-99999999 (Authorization: Bearer tok_supersecret_abc)"}}']),
        },
      });
    });
    const { input } = makeInput({ model: 'kimi-k3', machineTriggered: true });

    const result = await runCodingAgent(input);

    expect(result.modelErrored).toBe(true);
    expect(result.modelErrorKind).toBe('auth');
    expect(result.finalText).not.toContain('sk-secret-99999999');
    expect(result.finalText).not.toContain('tok_supersecret_abc');
    expect(mockFileFeedbackTicket).toHaveBeenCalledTimes(1);
    const ticketDesc = String(mockFileFeedbackTicket.mock.calls[0][0]?.description ?? '');
    expect(ticketDesc).not.toContain('sk-secret-99999999');
    expect(ticketDesc).not.toContain('tok_supersecret_abc');
  });
});
