/**
 * 2026-09-27 seat/provider limits — pickLeadFallback's two new behaviours:
 * (1) `seatRole` names WHOSE admin custom fallback is consulted (a supervisor
 * chat's 'supervisor' seat, not always coding_default's); (2) a candidate that
 * is LATCHED off by a deterministic invalid-request rejection is skipped like an
 * unservable one — a fallback that 400s deterministically is no fallback.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));

const mockResolveRoleFallback = jest.fn(async (_k: string): Promise<string> => '');
const mockResolveRoleModel = jest.fn(async (_k: string): Promise<string> => '');
jest.mock('../model-endpoints/model-roles.service', () => ({
  __esModule: true,
  resolveRoleModel: (...a: any[]) => mockResolveRoleModel(...(a as [string])),
  resolveRoleFallback: (...a: any[]) => mockResolveRoleFallback(...(a as [string])),
}));

const REGISTRY: Record<string, any> = {
  'exampleorg:astra': { url: 'https://llm.example.test/v1/chat/completions', baseUrl: 'https://llm.example.test/v1', apiKey: 'sk', model: 'api-openai-gpt-6-astra', label: 'exampleorg', supportsVision: false, coding: true, chatCapable: true, thinkingOff: false },
  'exampleorg:claude': { url: 'https://llm.example.test/v1/chat/completions', baseUrl: 'https://llm.example.test/v1', apiKey: 'sk', model: 'api-anthropic-claude-fable-5-1', label: 'exampleorg', supportsVision: false, coding: true, chatCapable: true, thinkingOff: false },
};
jest.mock('../model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: jest.fn(async (spec: string) => REGISTRY[spec] ?? null),
}));
jest.mock('../platform/loop-metrics.service', () => ({ __esModule: true, noteSeatFallback: jest.fn() }));
const mockStoreGet = jest.fn(async (_ns: string[], _key: string): Promise<any> => null);
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => (mockStoreGet as any)(...a),
  storePut: jest.fn(async () => undefined),
  storeListNamespace: jest.fn(async () => []),
}));

import { pickLeadFallback, LEAD_SEAT_ROLE, QUICK_SEAT_ROLE } from './helper-seat';
import { classifyInvalidRequest, latchSeatInvalidRequest, __resetSeatInvalidRequestLatchesForTests } from './seat-invalid-request';
import { __resetProviderCooldownForTests, noteProviderRejection } from './provider-cooldown';
import { registerServingPlansHooks, clearServingPlansHooks, clearPlanRowDirectLatches } from './serving-plans-hook';

beforeEach(() => {
  jest.clearAllMocks();
  __resetSeatInvalidRequestLatchesForTests();
  __resetProviderCooldownForTests();
  clearServingPlansHooks();
  clearPlanRowDirectLatches();
  mockStoreGet.mockReset();
  mockStoreGet.mockResolvedValue(null);
  process.env.ZAI_API_KEY = 'zai';
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.MOONSHOT_API_KEY;
  mockResolveRoleFallback.mockImplementation(async (k: string) => (k === 'supervisor' ? 'exampleorg:claude' : ''));
});
afterEach(() => { delete process.env.ZAI_API_KEY; delete process.env.DEEPSEEK_API_KEY; clearServingPlansHooks(); });

describe('pickLeadFallback — seat role + latched candidates', () => {
  it("consults the named seat's custom fallback; omitted = coding_default (byte-identical)", async () => {
    const sup = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'supervisor');
    expect(mockResolveRoleFallback).toHaveBeenLastCalledWith('supervisor');
    expect(sup).toMatchObject({ model: 'exampleorg:claude', custom: true });
    const def = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1');
    expect(mockResolveRoleFallback).toHaveBeenLastCalledWith(LEAD_SEAT_ROLE);
    expect(def).toMatchObject({ model: 'glm-5.3', custom: false });
  });

  it('skips a custom fallback that is latched off (deterministic 400) and names why; the built-in order follows', async () => {
    const cls = classifyInvalidRequest({ errorStatus: 400, providerError: 'Function tools with reasoning_effort are not supported' })!;
    latchSeatInvalidRequest('exampleorg:claude', cls);
    const pick = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'supervisor');
    expect(pick).toMatchObject({ model: 'glm-5.3', custom: false });
    expect(pick!.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: 'exampleorg:claude', reason: expect.stringMatching(/^latched off until \d{2}:\d{2}:\d{2}Z \(reasoning_effort_unsupported\)$/) }),
    ]));
    // the latch is honoured as before
    const skip = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'supervisor');
    expect(skip).toMatchObject({ model: 'glm-5.3', custom: false });
  });
});

describe('pickLeadFallback — the Quick answers seat hands off to the Digby seat (dynamic roster 2026-10-03)', () => {
  it('no custom fallback on chat_quick: the Digby seat model is tried first, NOT marked custom', async () => {
    mockResolveRoleFallback.mockImplementation(async () => '');
    mockResolveRoleModel.mockImplementation(async (k: string) => (k === 'chat_orchestrator' ? 'exampleorg:astra' : ''));
    const pick = await pickLeadFallback('exampleorg:claude', 'api-anthropic-claude-fable-5-1', 'u1', QUICK_SEAT_ROLE);
    expect(pick).toMatchObject({ model: 'exampleorg:astra', custom: false });
  });
  it('a custom fallback on chat_quick wins over the hand-off', async () => {
    mockResolveRoleFallback.mockImplementation(async (k: string) => (k === QUICK_SEAT_ROLE ? 'exampleorg:claude' : ''));
    mockResolveRoleModel.mockImplementation(async () => 'exampleorg:astra');
    const pick = await pickLeadFallback('qwen3.6-27b', 'qwen3.6-27b', 'u1', QUICK_SEAT_ROLE);
    expect(pick).toMatchObject({ model: 'exampleorg:claude', custom: true });
  });
  it('other seats never consult the Digby seat', async () => {
    mockResolveRoleFallback.mockImplementation(async () => '');
    mockResolveRoleModel.mockImplementation(async () => 'exampleorg:claude');
    const pick = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'supervisor');
    expect(pick).toMatchObject({ model: 'glm-5.3', custom: false });
  });
});

describe('pickLeadFallback health guards — storm cooldown, seat-breaker quarantine, plan-window quota & built-in order', () => {
  it('prefers deepseek-flash first in LEAD_BUILTIN_FALLBACK_ORDER when both DEEPSEEK_API_KEY and ZAI_API_KEY are set', async () => {
    process.env.DEEPSEEK_API_KEY = 'ds';
    mockResolveRoleFallback.mockImplementation(async () => '');
    const pick = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'supervisor');
    expect(pick).toMatchObject({ model: 'deepseek-flash', custom: false });
  });

  it('skips a storm-cooled custom fallback in favor of a healthy candidate and records why', async () => {
    process.env.DEEPSEEK_API_KEY = 'ds';
    for (let i = 0; i < 3; i++) noteProviderRejection('exampleorg (custom endpoint)');
    const pick = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'supervisor');
    expect(pick).toMatchObject({ model: 'deepseek-flash', custom: false });
    expect(pick!.skipped.find((s) => s.to === 'exampleorg:claude')?.reason).toMatch(/^provider cooldown until /);
  });

  it('skips a seat-breaker-quarantined candidate when a healthy candidate exists', async () => {
    process.env.DEEPSEEK_API_KEY = 'ds';
    const until = Date.now() + 600_000;
    mockStoreGet.mockImplementation(async (_ns: string[], key: string) =>
      key === 'supervisor::exampleorg:claude'
        ? { consecutiveHard: 3, trips: 1, quarantineUntil: until, lastHardReason: 'HTTP 503' }
        : null,
    );
    const pick = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'supervisor');
    expect(pick).toMatchObject({ model: 'deepseek-flash', custom: false });
    expect(pick!.skipped.find((s) => s.to === 'exampleorg:claude')?.reason).toMatch(/^seat breaker quarantined until .*HTTP 503/);
  });

  it('skips a spent plan-window quota candidate without probing it', async () => {
    process.env.DEEPSEEK_API_KEY = 'ds';
    const hold = Date.now() + 3_600_000;
    registerServingPlansHooks({
      applyToProvider: async (p) => p,
      retryProvider: async () => null,
      restoreEnvKey: async (p) => p,
      noteFailure: async () => undefined,
      noteUsage: () => undefined,
      noteRequest: () => undefined,
      lastLeg: () => null,
      notePlanRegistryFailure: async () => null,
      planRegistryQuotaHoldUntil: async (spec) => (spec === 'exampleorg:claude' ? hold : null),
      planRegistryDirectLeg: async () => null,
    });
    const pick = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'supervisor');
    expect(pick).toMatchObject({ model: 'deepseek-flash', custom: false });
    expect(pick!.skipped.find((s) => s.to === 'exampleorg:claude')?.reason).toBe(`plan-window quota hold until ${new Date(hold).toISOString()}`);
  });

  it('multi-hop excludeSpecs skips ALL already-tried specs without bouncing back to hop 0 / hop 1', async () => {
    process.env.DEEPSEEK_API_KEY = 'ds';
    process.env.MOONSHOT_API_KEY = 'ms';
    try {
      const tried = new Set<string>(['glm-5.3']);
      const hop1 = await pickLeadFallback('glm-5.3', 'glm-5.3', 'u1', 'coding_default', { excludeSpecs: tried });
      expect(hop1).toMatchObject({ model: 'deepseek-flash' });
      tried.add(hop1!.model);
      const hop2 = await pickLeadFallback('deepseek-flash', 'deepseek-flash', 'u1', 'coding_default', { excludeSpecs: tried });
      expect(hop2).toMatchObject({ model: 'kimi-k3' });
      tried.add(hop2!.model);
      expect(await pickLeadFallback('kimi-k3', 'kimi-k3', 'u1', 'coding_default', { excludeSpecs: tried })).toBeNull();
    } finally {
      delete process.env.MOONSHOT_API_KEY;
    }
  });

  it('defers avoidModel BEFORE consulting seat-breaker and preserves sameAsAvoided:true when all candidates are degraded', async () => {
    process.env.DEEPSEEK_API_KEY = 'ds';
    mockResolveRoleFallback.mockImplementation(async (k: string) => (k === 'coding_reviewer' ? 'glm-5.3' : ''));
    const healthyPick = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'coding_reviewer', {
      laneSeatRole: 'coding_default', avoidModel: 'glm-5.3',
    });
    expect(healthyPick).toMatchObject({ model: 'deepseek-flash' });
    expect(healthyPick!.sameAsAvoided).toBeUndefined();
    expect(mockStoreGet.mock.calls.some((c) => c[1] === 'coding_reviewer::glm-5.3')).toBe(false);

    // When both avoided and independent candidates are storm-cooled, prefer the non-avoided degraded candidate.
    for (let i = 0; i < 3; i++) {
      noteProviderRejection('ZAI direct');
      noteProviderRejection('DeepSeek direct');
    }
    const indepDegraded = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'coding_reviewer', {
      laneSeatRole: 'coding_default', avoidModel: 'glm-5.3',
    });
    expect(indepDegraded).toMatchObject({ model: 'deepseek-flash' });
    expect(indepDegraded!.sameAsAvoided).toBeUndefined();

    // When ONLY the avoided candidate is servable and degraded, still preserve sameAsAvoided:true.
    delete process.env.DEEPSEEK_API_KEY;
    const onlyAvoided = await pickLeadFallback('exampleorg:astra', 'api-openai-gpt-6-astra', 'u1', 'coding_reviewer', {
      laneSeatRole: 'coding_default', avoidModel: 'glm-5.3',
    });
    expect(onlyAvoided).toMatchObject({ model: 'glm-5.3', sameAsAvoided: true });
  });
});
