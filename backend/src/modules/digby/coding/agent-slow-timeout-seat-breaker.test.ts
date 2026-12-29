/**
 * Slow-timeout cooldown, mid-run FBTIMEOUT stall-sticky, and cross-process
 * seat-breaker wiring in coding/agent.ts.
 *
 * Ensures a local or slow custom endpoint that repeatedly stalls pre-header
 * (EFIRSTBYTE / FBTIMEOUT, 90 s each) does NOT pay 90 s of dead wait on every
 * step of a multi-step autonomous run:
 *   1. After 2 pre-header FBTIMEOUTs in the same run, the fallback latches
 *      sticky for the rest of THAT run (no per-step revert-and-timeout loop).
 *   2. Slow-timeout rejections count over PROVIDER_COOLDOWN_SLOW_WINDOW_MS
 *      (10 min) instead of the 120 s burst window, AND feed the cross-process
 *      seat breaker so subsequent runs start directly on the healthy fallback
 *      with zero dead-primary probes until quarantine lapses.
 *   3. A healthy turn on the primary after quarantine resets the seat breaker.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));
jest.mock('../github/github-mcp', () => ({
  __esModule: true, isGitHubMcpConfigured: jest.fn(() => false), callGitHubMcpTool: jest.fn(),
}));
jest.mock('../google/google-mcp', () => ({
  __esModule: true, isGoogleMcpConfigured: jest.fn(() => false), callGoogleMcpTool: jest.fn(),
}));
jest.mock('../imessage/agent-link', () => ({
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
const mockNoteSeatFallback: jest.Mock = jest.fn();
jest.mock('../platform/loop-metric-kinds', () => jest.requireActual('../platform/loop-metric-kinds'));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  noteSeatFallback: (...a: any[]) => mockNoteSeatFallback(...a),
  recordRunSpend: jest.fn(),
  LOOP_METRIC_KINDS: jest.requireActual('../platform/loop-metric-kinds').LOOP_METRIC_KINDS,
}));

jest.mock('../feedback/feedback.service', () => {
  const actual = jest.requireActual('../feedback/feedback.service');
  return { ...actual, fileFeedbackTicket: jest.fn(async () => ({ id: 'ticket-1' })) };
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
  buildCodingClockNote: jest.fn(() => ''),
  buildChatWakeClockNote: jest.fn(() => ''),
}));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 0) }));
jest.mock('./verify-state', () => ({ __esModule: true, recordVerify: jest.fn(async () => {}) }));

const LOCAL_GW_URL = 'https://local-gw.example.test/v1/chat/completions';
const FALLBACK_GW_URL = 'https://fallback-gw.example.test/v1/chat/completions';
const REGISTRY: Record<string, any> = {
  'local-gw:open-30b': {
    url: LOCAL_GW_URL, apiKey: 'placeholder-value-for-local-gw', model: 'open-30b', label: 'local-gw',
    coding: true, thinkingOff: false, supportsVision: false,
  },
  'fallback-gw:fast-model': {
    url: FALLBACK_GW_URL, apiKey: 'placeholder-value-for-fallback-gw', model: 'fast-model', label: 'fallback-gw',
    coding: true, thinkingOff: false, supportsVision: false,
  },
};

const mockResolveRegistryModel: jest.Mock = jest.fn();
jest.mock('../model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistryModel(...a),
}));

const mockResolveRoleFallback: jest.Mock = jest.fn();
const mockResolveRoleModel: jest.Mock = jest.fn();
jest.mock('../model-endpoints/model-roles.service', () => ({
  __esModule: true,
  resolveRoleFallback: (...a: any[]) => mockResolveRoleFallback(...a),
  resolveRoleModel: (...a: any[]) => mockResolveRoleModel(...a),
}));

import { runCodingAgent } from './agent';
import type { AgentRunInput } from './agent';
import type { AgentProfile } from './agent-profiles';
import { __resetProviderCooldownForTests } from './provider-cooldown';
import { seatBreakerConsult } from './seat-breaker';
import logger from '../../../utils/logger';

const CODING_TEST_PROFILE: AgentProfile = {
  kind: 'coding',
  maxSteps: 10,
  maxDelegations: 0,
  contextCharBudget: 90_000,
  workspaceTools: false,
  planReminders: false,
  memorySource: 'coding',
};

const makeInput = (extra?: Partial<AgentRunInput>): AgentRunInput => ({
  worktree: '/tmp/wt-slow-timeout-test',
  sessionId: 'sess-slow-timeout-1',
  projectId: 'p1',
  userId: 'u1',
  permissionMode: 'auto',
  model: 'local-gw:open-30b',
  projectName: 'test',
  branch: 'main',
  profile: CODING_TEST_PROFILE,
  doctrineOverride: 'You are a test agent.',
  history: [
    { role: 'assistant', content: 'earlier answer' },
    { role: 'user', content: 'earlier question' },
  ] as any,
  userMessage: 'Inspect the repo and summarize status.',
  emit: jest.fn(),
  ...extra,
});

const fbTimeoutError = () =>
  new Error('EFIRSTBYTE: local-gw (custom endpoint) (open-30b) sent no response headers within 90000 ms — the gateway/upstream never started the turn');

const toolTurn = (id: string) => ({
  content: '',
  reasoning: '',
  toolCalls: [{ id, name: 'list_files', arguments: JSON.stringify({ path: '.' }) }],
  finishReason: 'tool_calls',
});

const FINAL_TURN = {
  content: 'Completed review cleanly on fallback seat.',
  reasoning: '',
  toolCalls: [],
  finishReason: 'stop',
};

const warnMessages = (): string[] => (logger.warn as unknown as jest.Mock).mock.calls.map((c: any[]) => String(c[0]?.message ?? c[0] ?? ''));

beforeEach(() => {
  jest.clearAllMocks();
  _store.clear();
  __resetProviderCooldownForTests();
  process.env.AGENT_TRANSIENT_BACKOFF_MS = '1,1,1';
  process.env.ZAI_API_KEY = 'placeholder-value-for-zai';
  delete process.env.LEAD_SEAT_FALLBACK_DISABLED;
  delete process.env.CODING_SEAT_FALLBACK_DISABLED;
  delete process.env.SEAT_BREAKER_THRESHOLD;
  delete process.env.SEAT_BREAKER_QUARANTINE_MS;
  mockExecuteCodingTool.mockResolvedValue('probe result: ok');
  mockResolveRegistryModel.mockImplementation(async (spec: string) => REGISTRY[spec] ?? null);
  mockResolveRoleFallback.mockImplementation(async () => 'fallback-gw:fast-model');
  mockResolveRoleModel.mockImplementation(async () => '');
});

afterEach(() => {
  delete process.env.AGENT_TRANSIENT_BACKOFF_MS;
  delete process.env.ZAI_API_KEY;
  delete process.env.LEAD_SEAT_FALLBACK_DISABLED;
  delete process.env.CODING_SEAT_FALLBACK_DISABLED;
  __resetProviderCooldownForTests();
});

describe('slow-timeout cooldown, stallSticky, and seat-breaker wiring in coding/agent.ts', () => {
  it('latches sticky after 2 pre-header FBTIMEOUTs in one run so steps 3..N stay on fallback without more 90 s waits', async () => {
    mockRunModelTurn
      .mockImplementationOnce(async () => { throw fbTimeoutError(); })
      .mockResolvedValueOnce(toolTurn('tc-1'))
      .mockImplementationOnce(async () => { throw fbTimeoutError(); })
      .mockResolvedValueOnce(toolTurn('tc-2'))
      .mockResolvedValueOnce(toolTurn('tc-3'))
      .mockResolvedValueOnce(FINAL_TURN);

    const input = makeInput();
    const result = await runCodingAgent(input);

    expect(result.modelErrored ?? false).toBe(false);
    expect(result.finalText).toContain('Completed review cleanly on fallback seat.');

    const urls = mockRunModelTurn.mock.calls.map((c: any[]) => c[0]?.url);
    expect(urls).toEqual([
      LOCAL_GW_URL,    // step 1 primary FBTIMEOUT #1
      FALLBACK_GW_URL, // step 1 fallback tool call 1
      LOCAL_GW_URL,    // step 2 primary FBTIMEOUT #2 -> stallSticky!
      FALLBACK_GW_URL, // step 2 fallback tool call 2
      FALLBACK_GW_URL, // step 3 sticky on fallback (zero primary probes)
      FALLBACK_GW_URL, // step 4 sticky on fallback (zero primary probes)
    ]);

    const progressMsgs = (input.emit as jest.Mock).mock.calls
      .filter((c: any[]) => c[0] === 'progress')
      .map((c: any[]) => String(c[1]?.message ?? ''));
    expect(progressMsgs.some((m) => m.includes('repeatedly timed out/stalled') && m.includes('rest of this run'))).toBe(true);
  });

  it('counts slow FBTIMEOUT rejections over the 10 min slow window, trips BOTH provider cooldown and seat breaker, and resets after a healthy post-quarantine turn', async () => {
    const baseNow = Date.now();
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      // Three single-strike runs spaced 150 s apart (> 120 s fast window, < 600 s slow window).
      for (let i = 0; i < 3; i += 1) {
        nowSpy.mockReturnValue(baseNow + i * 150_000);
        mockRunModelTurn
          .mockImplementationOnce(async () => { throw fbTimeoutError(); })
          .mockResolvedValueOnce(FINAL_TURN);
        const r = await runCodingAgent(makeInput());
        expect(r.finalText).toContain('Completed review cleanly on fallback seat.');
        mockRunModelTurn.mockClear();
      }

      const warns = warnMessages();
      expect(warns.some((w) => w.includes('tripped the cooldown breaker') && w.includes('slow-timeout class'))).toBe(true);
      expect(warns.some((w) => w.includes('seat breaker quarantined coding_default spec local-gw:open-30b'))).toBe(true);

      const kinds = mockRecordLoopMetric.mock.calls.map((c: any[]) => c[0]?.kind);
      expect(kinds).toContain('provider_cooldown');
      expect(kinds).toContain('seat_quarantine');

      // 4th run starts directly on fallback with ZERO probes of local-gw.
      const t4 = baseNow + 3 * 150_000;
      nowSpy.mockReturnValue(t4);
      mockRunModelTurn.mockResolvedValueOnce(FINAL_TURN);
      const r4 = await runCodingAgent(makeInput());
      expect(r4.finalText).toContain('Completed review cleanly on fallback seat.');
      expect(mockRunModelTurn).toHaveBeenCalledTimes(1);
      expect(mockRunModelTurn.mock.calls[0][0].url).toBe(FALLBACK_GW_URL);
      expect(await seatBreakerConsult('coding_default', 'local-gw:open-30b', t4)).not.toBeNull();

      // 5th run after quarantine + cooldown expire: primary is half-open re-probed and healthy turn resets breaker.
      const t5 = baseNow + 20 * 60_000;
      nowSpy.mockReturnValue(t5);
      mockRunModelTurn.mockClear();
      mockRunModelTurn.mockResolvedValueOnce(FINAL_TURN);
      const r5 = await runCodingAgent(makeInput());
      expect(r5.finalText).toContain('Completed review cleanly on fallback seat.');
      expect(mockRunModelTurn).toHaveBeenCalledTimes(1);
      expect(mockRunModelTurn.mock.calls[0][0].url).toBe(LOCAL_GW_URL);
      expect(await seatBreakerConsult('coding_default', 'local-gw:open-30b', t5)).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });
});
