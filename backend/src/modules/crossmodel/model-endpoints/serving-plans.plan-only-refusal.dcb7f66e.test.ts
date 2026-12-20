/**
 * dcb7f66e-df71-4574-b801-26f52bee367f — the plan-quota direct leg must never
 * silently swap to a pay-as-you-go key that cannot serve the model.
 *
 * REPLAY (prod, 2026-11-25): while the Z.AI coding-plan quota hold was live
 * (429/1310 recorded 2026-11-25T01:21:55Z, stated reset 2026-11-26T02:33:09Z),
 * planRegistryDirectLeg re-pointed 'zai-plan:glm-5.4' at the PAYG endpoint
 * (https://api.z.ai/api/paas/v4/chat/completions) with the stored DIRECT key
 * — and glm-5.4 is CODING-PLAN-ONLY: the pay-as-you-go Model API 403s it
 * (code 1220) even though the pay-as-you-go /models catalog LISTS it. A
 * HEALTHY registry row therefore served a wrong-key-shaped 403/1220 for the
 * whole window, and the misdirection cost a multi-lane diagnosis two
 * disproven premises ("the row binds the wrong key", "no quota hold in
 * force").
 *
 * Contract pinned here (serving-plans.service.ts):
 *   - a KNOWN coding-plan-only model never gets a pay-as-you-go leg — the
 *     spec resolves to its plan row, whose quota hold carries the honest
 *     state (verdict 'plan_only', and NO network call at all: the gate
 *     precedes the direct-catalog read)
 *   - a 401/402/403 seen on the direct leg is recorded SHARED, cross-process
 *     (state row, 24 h TTL) and keeps the leg off that spec (verdict
 *     'direct_refused') — the general net for plan-only ids nobody seeded
 *   - a 5xx or a 429 never records a refusal (transient classes stay on the
 *     process-local 15-min latch)
 *   - the refusal survives a quota re-observation, lapses with its TTL, and
 *     clears with the operator's leg reset
 *   - planRowsHeldWithoutLeg reports plan-only and refused specs (the
 *     automatic pickers skip them), and the spent-plan hint names the reason
 */
// JWT_SECRET must exist BEFORE the credential store derives its AES key.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/env', () => ({ env: { NODE_ENV: 'test' } }));
const mockRecordLoopMetric = jest.fn((_row: any) => Promise.resolve());
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  recordLoopMetric: (row: any) => mockRecordLoopMetric(row),
}));

const store: Record<string, any> = {};
jest.mock('../memory/context-store', () => ({
  storeGet: jest.fn(async (ns: string[], key: string) => JSON.parse(JSON.stringify(store[`${ns.join(':')}/${key}`] ?? null))),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { store[`${ns.join(':')}/${key}`] = JSON.parse(JSON.stringify(value)); }),
  storeIncrementJsonPath: jest.fn(async () => true),
}));

const mockResolveRegistryModel = jest.fn();
jest.mock('./model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistryModel(...a),
  listEndpoints: async () => [],
}));

let mockSeats: { overrides: Record<string, string>; fallbacks: Record<string, string> } = { overrides: {}, fallbacks: {} };
jest.mock('./model-roles.service', () => ({
  __esModule: true,
  getModelRoleConfig: async () => mockSeats,
  MODEL_ROLES: [
    { key: 'double_checker', persona: 'Double Checker' },
    { key: 'kids', persona: 'Digby Kids' },
  ],
}));

import {
  saveServingPlans,
  getServingPlansView,
  clearServingPlansCache,
  clearLastResolutions,
  clearPlanModelMisses,
  clearPlanRowDirectCaches,
  notePlanRegistryFailure,
  notePlanRowDirectRefusal,
  planRegistryQuotaHoldUntil,
  planRegistryDirectLeg,
  planRowDirectTarget,
  planRowsHeldWithoutLeg,
  resetServingPlanLeg,
  PLAN_ONLY_MODEL_IDS,
} from './serving-plans.service';

const STATE_ROW_KEY = 'instance:model-roles/serving-plans-state';

// gitleaks-safe fixtures: assembled at runtime, never a token-shaped literal.
const PLAN_KEY = ['sk-plan-zai', '0123456789abcdef'].join('-');
const DIRECT_KEY = ['sk-direct-zai', 'fedcba9876543210'].join('-');

const SPEC = 'zai-plan:glm-5.4';            // the ticket's spec: coding-plan-only
const SERVABLE_SPEC = 'zai-plan:glm-5.3';   // a model the PAYG key IS entitled to

const stampIn = (ms: number) => new Date(Date.now() + ms).toISOString().slice(0, 19).replace('T', ' ');
const ZAI_SPENT = (stamp = stampIn(3 * 24 * 60 * 60_000)) =>
  `{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at ${stamp}"}}`;
const ZAI_NOT_ENTITLED = '{"error":{"code":"1220","message":"The model glm-5.4 is not available on the pay-as-you-go API for your account"}}';

async function configure(envKey: string, over: Record<string, unknown> = {}) {
  await saveServingPlans({
    enabled: true,
    providers: [{ envKey: envKey as any, enabled: true, planKey: PLAN_KEY, directKey: DIRECT_KEY, ...(over as any) }],
  }, 'admin@test');
}
const spend = (spec = SPEC, body = ZAI_SPENT()) => notePlanRegistryFailure(spec, { errorStatus: 429, providerError: body }, 'coding lead seat (test)');
const refuse = (spec = SERVABLE_SPEC, status = 403, body = ZAI_NOT_ENTITLED) =>
  notePlanRowDirectRefusal(spec, { errorStatus: status, providerError: body }, 'Model roles test (test)');

/** global.fetch double: `/models` answers the direct catalog, anything else the chat reply. */
let calls: Array<{ url: string; auth: string | undefined }> = [];
function installFetch(catalog: string[] | null, chat: { ok: boolean; status: number } = { ok: true, status: 200 }): jest.Mock {
  const fn = jest.fn(async (u: any, init?: any) => {
    const url = String(u);
    calls.push({ url, auth: init?.headers?.Authorization });
    if (url.endsWith('/models')) {
      if (!catalog) return { ok: false, status: 500, json: async () => ({}), text: async () => 'upstream down' } as any;
      return { ok: true, status: 200, json: async () => ({ data: catalog.map((id) => ({ id })) }), text: async () => '' } as any;
    }
    return { ok: chat.ok, status: chat.status, json: async () => ({}), text: async () => '' } as any;
  });
  global.fetch = fn as any;
  return fn;
}

const origFetch = global.fetch;
const SAVED_ENV = { ZAI_API_KEY: process.env.ZAI_API_KEY };

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  calls = [];
  mockSeats = { overrides: {}, fallbacks: {} };
  mockRecordLoopMetric.mockClear();
  mockResolveRegistryModel.mockReset();
  clearServingPlansCache();
  clearLastResolutions();
  clearPlanModelMisses();
  clearPlanRowDirectCaches();
  delete process.env.SERVING_PLANS_DISABLED;
  delete process.env.PLAN_ROW_DIRECT_LEG_DISABLED;
  delete process.env.ZAI_API_KEY;
});
afterEach(() => { global.fetch = origFetch; });
afterAll(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('dcb7f66e — a coding-plan-only model during a live plan-quota hold', () => {
  it('glm-5.4 is seeded plan-only and NEVER gets a pay-as-you-go leg — even though the direct catalog LISTS it — and no network call is made at all', async () => {
    expect(PLAN_ONLY_MODEL_IDS.ZAI_API_KEY).toContain('glm-5.4');
    await configure('ZAI_API_KEY');
    // The trap: the PAYG /models catalog lists the plan-only id (a listing is
    // not an entitlement — that is exactly the dcb7f66e defect).
    const fetchFn = installFetch(['glm-5.4', 'glm-5.3']);
    await spend();
    expect(await planRegistryQuotaHoldUntil(SPEC)).not.toBeNull(); // the hold is live
    expect(await planRegistryDirectLeg(SPEC)).toBeNull();
    expect(await planRowDirectTarget(SPEC)).toMatchObject({ verdict: 'plan_only', envKey: 'ZAI_API_KEY', planModel: 'glm-5.4' });
    expect(fetchFn).not.toHaveBeenCalled(); // the gate precedes the catalog read
  });

  it('a model the direct key CAN serve still gets the leg while the hold lasts (the 2026-11-25 money-saving behaviour stands)', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3', 'glm-5.4']);
    await spend(SERVABLE_SPEC);
    const leg = await planRegistryDirectLeg(SERVABLE_SPEC);
    expect(leg).toMatchObject({
      envKey: 'ZAI_API_KEY',
      url: 'https://api.z.ai/api/paas/v4/chat/completions',
      apiKey: DIRECT_KEY,
      model: 'glm-5.3',
      planModel: 'glm-5.3',
    });
  });

  it('the spent-plan hint names the coding-plan-only reason (not a generic "not listed")', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.4']);
    const hint = await spend();
    expect(hint).toContain('NO pay-as-you-go failover');
    expect(hint).toContain('coding-plan-only');
    expect(hint).toContain('not entitled to serve it');
  });

  it('planRowsHeldWithoutLeg reports the plan-only spec — the automatic pickers skip it', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3', 'glm-5.4']);
    await spend();
    const held = await planRowsHeldWithoutLeg(['zai-plan:glm-5.4', 'zai-plan:glm-5.3', 'kimi-k3']);
    expect([...held.keys()]).toEqual(['zai-plan:glm-5.4']);
    expect(held.get('zai-plan:glm-5.4')!).toBeGreaterThan(Date.now());
  });

  it('the admin panel prints the plan_only verdict for a pinned seat', async () => {
    await configure('ZAI_API_KEY');
    const fetchFn = installFetch(['glm-5.4']);
    mockSeats = { overrides: { double_checker: 'zai-plan:glm-5.4' }, fallbacks: {} };
    const view = await getServingPlansView();
    const zai = view.providers.find((p) => p.envKey === 'ZAI_API_KEY')!;
    expect(zai.pinnedSeats).toEqual([
      { seat: 'Double Checker', spec: 'zai-plan:glm-5.4', slot: 'model', directLeg: 'plan_only' },
    ]);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('dcb7f66e — the learned refusal: 401/402/403 on the direct key, shared cross-process', () => {
  it('a 403/1220 seen on the leg records a shared refusal and the leg goes dark for that spec', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(SERVABLE_SPEC);
    expect(await planRegistryDirectLeg(SERVABLE_SPEC)).not.toBeNull(); // the leg fired first
    expect(await refuse()).toBe(true);
    expect(await planRegistryDirectLeg(SERVABLE_SPEC)).toBeNull();
    expect(await planRowDirectTarget(SERVABLE_SPEC)).toMatchObject({ verdict: 'direct_refused', envKey: 'ZAI_API_KEY', planModel: 'glm-5.3' });
    // The refusal lives in the SHARED state row, keyed by the spec's model.
    expect(store[STATE_ROW_KEY].providers.ZAI_API_KEY.directRefused['glm-5.3']).toMatchObject({ status: 403, message: expect.stringContaining('1220') });
    // And it is never silent: exactly one leg-change metric row.
    const rows = mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r: any) => r?.meta?.reason === 'plan_row_direct_refusal');
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ provider: 'ZAI_API_KEY', spec: SERVABLE_SPEC, errorStatus: 403, to: 'plan' });
  });

  it('only key-level statuses record — a 5xx or a rate/quota 429 never poisons the leg', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(SERVABLE_SPEC);
    expect(await refuse(SERVABLE_SPEC, 500, 'upstream error')).toBe(false);
    expect(await refuse(SERVABLE_SPEC, 429, ZAI_SPENT())).toBe(false);
    expect(await planRegistryDirectLeg(SERVABLE_SPEC)).not.toBeNull(); // the leg stands
  });

  it('the refusal survives a later whole-row quota re-observation (nothing drops it in flight)', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(SERVABLE_SPEC);
    await refuse();
    await notePlanRegistryFailure(SERVABLE_SPEC, { errorStatus: 429, providerError: ZAI_SPENT(stampIn(5 * 24 * 60 * 60_000)) }, 're-observed (test)');
    expect(await planRegistryDirectLeg(SERVABLE_SPEC)).toBeNull(); // still refused
    expect(store[STATE_ROW_KEY].providers.ZAI_API_KEY.planQuota).toBeTruthy(); // and the quota is recorded too
  });

  it('the refusal lapses with its 24 h TTL — a granted entitlement recovers by itself', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(SERVABLE_SPEC);
    await refuse();
    const row = JSON.parse(JSON.stringify(store[STATE_ROW_KEY]));
    row.providers.ZAI_API_KEY.directRefused['glm-5.3'].at = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    store[STATE_ROW_KEY] = row;
    clearServingPlansCache();
    expect(await planRegistryDirectLeg(SERVABLE_SPEC)).not.toBeNull();
  });

  it("the operator's leg reset clears the refusals and re-arms the leg", async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(SERVABLE_SPEC);
    await refuse();
    await resetServingPlanLeg('ZAI_API_KEY');
    await spend(SERVABLE_SPEC); // re-arm the hold (the reset cleared the quota observation too)
    expect(await planRegistryDirectLeg(SERVABLE_SPEC)).not.toBeNull();
  });

  it('a hand-written state row round-trips through normalization (bad entries dropped)', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(SERVABLE_SPEC);
    store[STATE_ROW_KEY] = { providers: { ZAI_API_KEY: { leg: 'plan', directRefused: {
      'glm-5.3': { at: new Date().toISOString(), status: 403, message: 'not entitled', source: 'hand-written' },
      'glm-9-preview': { at: 'not-a-date', message: 'bad entry' },
    } } } };
    clearServingPlansCache();
    expect(await planRowDirectTarget('zai-plan:glm-5.3')).toMatchObject({ verdict: 'direct_refused' });
    expect(await planRowDirectTarget('zai-plan:glm-9-preview')).toMatchObject({ verdict: 'not_listed' });
  });

  it('planRowsHeldWithoutLeg also reports a LEARNED-refused spec', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3', 'glm-5.4']);
    await spend(SERVABLE_SPEC);
    await refuse();
    const held = await planRowsHeldWithoutLeg(['zai-plan:glm-5.3', 'zai-plan:glm-5.4']);
    expect([...held.keys()].sort()).toEqual(['zai-plan:glm-5.3', 'zai-plan:glm-5.4']);
  });

  it('the spent-plan hint names a learned refusal distinctly', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(SERVABLE_SPEC);
    await refuse();
    const hint = await spend(SERVABLE_SPEC, ZAI_SPENT(stampIn(5 * 24 * 60 * 60_000)));
    expect(hint).toContain('the pay-as-you-go endpoint refused it on the direct key');
  });
});
