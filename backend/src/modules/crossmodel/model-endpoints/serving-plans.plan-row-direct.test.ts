/**
 * 2026-11-25 — a plan REGISTRY spec's pay-as-you-go leg (the service side).
 *
 * Owner: "the proper coding → payg routing works no matter what so we save
 * money whenever possible". Before this a seat pinned to 'zai-plan:glm-5.3'
 * had no pay-as-you-go leg: with the plan's window spent it ran on its seat
 * fallback — a different model — until the reset.
 *
 * Contract pinned here (planRegistryDirectLeg / planRowDirectTarget /
 * reprobePlanRow in serving-plans.service.ts):
 *   - plan healthy            → null, and NO network call (the plan row serves)
 *   - plan spent + listed     → the vendor's direct URL + direct key + same model
 *   - plan spent + not listed → null (the seat's fallback chain stands)
 *   - ids that differ         → the "Plan models" map, read backwards
 *   - kill switch / ladder off / no key / unreadable catalog → null, with a
 *     verdict that says which
 *   - back to the plan        → the hold lapses, or a re-probe is served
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
  noteServingPlanFailure,
  notePlanRegistryFailure,
  planRegistryQuotaHoldUntil,
  planRegistryDirectLeg,
  planRowDirectTarget,
  reprobePlanRow,
  __setPlanRowNoteRedisForTest,
  PLAN_DIRECT_BASE_URLS,
} from './serving-plans.service';

// gitleaks-safe fixtures: assembled at runtime, never a token-shaped literal.
const PLAN_KEY = ['sk-plan-zai', '0123456789abcdef'].join('-');
const DIRECT_KEY = ['sk-direct-zai', 'fedcba9876543210'].join('-');
const ENV_FALLBACK_KEY = ['sk-env-zai', '0011223344556677'].join('-');

const SPEC = 'zai-plan:glm-5.3';
const stampIn = (ms: number) => new Date(Date.now() + ms).toISOString().slice(0, 19).replace('T', ' ');
const ZAI_SPENT = (stamp = stampIn(3 * 24 * 60 * 60_000)) =>
  `{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at ${stamp}"}}`;
const KIMI_SPENT = '{"error":{"message":"You\'ve reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends."}}';

async function configure(envKey: string, over: Record<string, unknown> = {}) {
  await saveServingPlans({
    enabled: true,
    providers: [{ envKey: envKey as any, enabled: true, planKey: PLAN_KEY, directKey: DIRECT_KEY, ...(over as any) }],
  }, 'admin@test');
}
const spend = (spec = SPEC, body = ZAI_SPENT()) => notePlanRegistryFailure(spec, { errorStatus: 429, providerError: body }, 'coding lead seat (test)');

/** global.fetch double: `/models` answers the direct catalog, anything else the chat reply. */
type Reply = { ok: boolean; status: number; body?: string };
let calls: Array<{ url: string; auth: string | undefined; body?: any }> = [];
function installFetch(catalog: string[] | null, chat: Reply = { ok: true, status: 200 }): jest.Mock {
  const fn = jest.fn(async (u: any, init?: any) => {
    const url = String(u);
    calls.push({ url, auth: init?.headers?.Authorization, body: init?.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith('/models')) {
      if (!catalog) return { ok: false, status: 500, json: async () => ({}), text: async () => 'upstream down' } as any;
      return { ok: true, status: 200, json: async () => ({ data: catalog.map((id) => ({ id })) }), text: async () => '' } as any;
    }
    return { ok: chat.ok, status: chat.status, json: async () => ({}), text: async () => chat.body ?? '' } as any;
  });
  global.fetch = fn as any;
  return fn;
}

const origFetch = global.fetch;
const SAVED_ENV = { ZAI_API_KEY: process.env.ZAI_API_KEY, MOONSHOT_API_KEY: process.env.MOONSHOT_API_KEY };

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
  delete process.env.MOONSHOT_API_KEY;
});
afterEach(() => { global.fetch = origFetch; });
afterAll(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('planRegistryDirectLeg — the runtime read', () => {
  it('plan NOT known spent → null and no network call: the plan row is the prepaid, cheapest leg', async () => {
    await configure('ZAI_API_KEY');
    const fetchFn = installFetch(['glm-5.3']);
    expect(await planRegistryDirectLeg(SPEC)).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('plan spent + the direct API lists the model → the direct URL, the direct key, the same model', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3', 'glm-5.3-flash']);
    await spend();
    const hold = await planRegistryQuotaHoldUntil(SPEC);
    const leg = await planRegistryDirectLeg(SPEC);
    expect(leg).toEqual({
      envKey: 'ZAI_API_KEY',
      url: 'https://api.z.ai/api/paas/v4/chat/completions',
      apiKey: DIRECT_KEY,
      model: 'glm-5.3',
      planModel: 'glm-5.3',
      holdUntil: hold,
    });
    // The catalog was asked on the DIRECT host with the DIRECT key — never the plan key.
    const catalogCalls = calls.filter((c) => c.url.endsWith('/models'));
    expect(catalogCalls).toEqual([{ url: 'https://api.z.ai/api/paas/v4/models', auth: `Bearer ${DIRECT_KEY}`, body: undefined }]);
    expect(leg!.url.startsWith(PLAN_DIRECT_BASE_URLS.ZAI_API_KEY)).toBe(true);
  });

  it('the catalog is read once per provider and the leg-change row is written once per spec', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3', 'glm-5.3-flash']);
    await spend();
    await planRegistryDirectLeg(SPEC);
    await planRegistryDirectLeg(SPEC);
    await planRegistryDirectLeg('zai-plan:glm-5.3-flash');
    expect(calls.filter((c) => c.url.endsWith('/models'))).toHaveLength(1);
    const rows = mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r: any) => r?.meta?.reason === 'plan_row_quota_hold');
    expect(rows.map((r: any) => r.meta.spec).sort()).toEqual(['zai-plan:glm-5.3', 'zai-plan:glm-5.3-flash']);
    expect(rows[0].meta).toMatchObject({ provider: 'ZAI_API_KEY', from: 'plan', to: 'direct', directModel: 'glm-5.3' });
    // No re-probe on first sight: the verdict is fresh.
    expect(calls.filter((c) => c.url.endsWith('/chat/completions'))).toHaveLength(0);
  });

  it('plan spent but the direct API does NOT list the model → null (the seat fallback chain stands)', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-4.6']);
    await spend();
    expect(await planRegistryDirectLeg(SPEC)).toBeNull();
    expect(await planRowDirectTarget(SPEC)).toMatchObject({ verdict: 'not_listed', envKey: 'ZAI_API_KEY', planModel: 'glm-5.3' });
  });

  it('ids that differ: the "Plan models" map (ours=plan id) is read backwards for the direct id', async () => {
    await configure('MOONSHOT_API_KEY', { planModels: { 'kimi-k3': 'k3.1-pro' } });
    installFetch(['kimi-k3', 'kimi-k2.6']);
    await spend('moonshot-plan:k3.1-pro', KIMI_SPENT);
    const leg = await planRegistryDirectLeg('moonshot-plan:k3.1-pro');
    expect(leg).toMatchObject({ envKey: 'MOONSHOT_API_KEY', url: 'https://api.moonshot.ai/v1/chat/completions', model: 'kimi-k3', planModel: 'k3.1-pro' });
    // The plan id itself wins when the direct API lists it under the same name.
    clearPlanRowDirectCaches();
    installFetch(['kimi-k3', 'k3.1-pro']);
    expect(await planRegistryDirectLeg('moonshot-plan:k3.1-pro')).toMatchObject({ model: 'k3.1-pro' });
  });

  it("the asking process's own hold is enough — no shared row yet (or a failed store write)", async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    expect(await planRegistryQuotaHoldUntil(SPEC)).toBeNull();
    const local = Date.now() + 60 * 60_000;
    expect(await planRegistryDirectLeg(SPEC, { localHoldUntil: local })).toMatchObject({ model: 'glm-5.3', holdUntil: local });
    // An expired local hold is no hold.
    expect(await planRegistryDirectLeg(SPEC, { localHoldUntil: Date.now() - 1 })).toBeNull();
  });

  it('never a leg for a non-plan spec or a built-in id', async () => {
    await configure('ZAI_API_KEY');
    const fetchFn = installFetch(['glm-5.3']);
    await spend();
    expect(await planRegistryDirectLeg('my-ollama:glm-5.3')).toBeNull();
    expect(await planRegistryDirectLeg('glm-5.3')).toBeNull();
    expect(await planRegistryDirectLeg(undefined)).toBeNull();
    expect(await planRowDirectTarget('my-ollama:glm-5.3')).toEqual({ verdict: 'not_plan_row' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('why a spec has no leg — every refusal is named', () => {
  it('PLAN_ROW_DIRECT_LEG_DISABLED=1 → null, verdict off (plan rows call the plan endpoint only)', async () => {
    await configure('ZAI_API_KEY');
    const fetchFn = installFetch(['glm-5.3']);
    await spend();
    process.env.PLAN_ROW_DIRECT_LEG_DISABLED = '1';
    expect(await planRegistryDirectLeg(SPEC)).toBeNull();
    expect(await planRowDirectTarget(SPEC)).toEqual({ verdict: 'off' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('the provider switched off in the ladder → ladder_off', async () => {
    await configure('ZAI_API_KEY', { enabled: false });
    installFetch(['glm-5.3']);
    expect(await planRowDirectTarget(SPEC)).toMatchObject({ verdict: 'ladder_off' });
    expect(await planRegistryDirectLeg(SPEC, { localHoldUntil: Date.now() + 60_000 })).toBeNull();
  });

  it('no stored direct key: the env built-in key IS the pay-as-you-go key; neither → no_direct_key', async () => {
    await configure('ZAI_API_KEY', { directKey: undefined });
    installFetch(['glm-5.3']);
    expect(await planRowDirectTarget(SPEC)).toMatchObject({ verdict: 'no_direct_key' });
    process.env.ZAI_API_KEY = ENV_FALLBACK_KEY;
    expect(await planRowDirectTarget(SPEC)).toMatchObject({ verdict: 'ok', apiKey: ENV_FALLBACK_KEY, directModel: 'glm-5.3' });
  });

  it('an unreadable direct catalog → catalog_unknown, no leg, and no retry storm (10 min negative cache)', async () => {
    await configure('ZAI_API_KEY');
    installFetch(null);
    await spend();
    expect(await planRegistryDirectLeg(SPEC)).toBeNull();
    expect(await planRowDirectTarget(SPEC)).toMatchObject({ verdict: 'catalog_unknown' });
    expect(calls.filter((c) => c.url.endsWith('/models'))).toHaveLength(1);
  });
});

describe('back to the plan by itself', () => {
  const planRow = { url: 'https://api.z.ai/api/coding/paas/v4/chat/completions', apiKey: PLAN_KEY, model: 'glm-5.3', label: 'zai-plan' };

  it('a re-probe the plan SERVES clears the hold — every spec returns to the plan leg', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3'], { ok: true, status: 200 });
    mockResolveRegistryModel.mockResolvedValue(planRow);
    await spend();
    expect(await planRegistryDirectLeg(SPEC)).not.toBeNull();

    expect(await reprobePlanRow('ZAI_API_KEY', SPEC)).toBe('served');
    // One token, on the PLAN row, with the PLAN key.
    const probe = calls.find((c) => c.url.endsWith('/chat/completions'))!;
    expect(probe).toMatchObject({ url: planRow.url, auth: `Bearer ${PLAN_KEY}`, body: { model: 'glm-5.3', max_tokens: 1 } });
    expect(await planRegistryQuotaHoldUntil(SPEC)).toBeNull();
    expect(await planRegistryDirectLeg(SPEC)).toBeNull();
    expect(mockRecordLoopMetric.mock.calls.map((c) => c[0].meta?.reason)).toContain('plan_row_reprobe_served');
  });

  it('a served plan-row re-probe also reverts a persisted built-in direct leg for the same provider', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3'], { ok: true, status: 200 });
    mockResolveRegistryModel.mockResolvedValue(planRow);
    await noteServingPlanFailure('ZAI_API_KEY', { errorStatus: 429, providerError: ZAI_SPENT() });
    expect((await getServingPlansView()).providers.find((p) => p.envKey === 'ZAI_API_KEY')!.leg).toBe('direct');

    expect(await reprobePlanRow('ZAI_API_KEY', SPEC)).toBe('served');
    expect((await getServingPlansView()).providers.find((p) => p.envKey === 'ZAI_API_KEY')!.leg).toBe('plan');
    expect(await planRegistryQuotaHoldUntil(SPEC)).toBeNull();
  });

  it('a re-probe refused for QUOTA keeps the hold (refreshed with the provider\'s current words)', async () => {
    await configure('ZAI_API_KEY');
    const later = stampIn(5 * 24 * 60 * 60_000);
    installFetch(['glm-5.3'], { ok: false, status: 429, body: ZAI_SPENT(later) });
    mockResolveRegistryModel.mockResolvedValue(planRow);
    await spend();
    expect(await reprobePlanRow('ZAI_API_KEY', SPEC)).toBe('spent');
    const until = await planRegistryQuotaHoldUntil(SPEC);
    expect(Math.abs(until! - Date.parse(`${later.replace(' ', 'T')}Z`))).toBeLessThan(60_000);
    expect(await planRegistryDirectLeg(SPEC)).not.toBeNull();
  });

  it('any other answer (a 500, a keyless row, an unresolvable spec) changes nothing', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3'], { ok: false, status: 500, body: 'upstream error' });
    await spend();
    const before = await planRegistryQuotaHoldUntil(SPEC);
    mockResolveRegistryModel.mockResolvedValue(planRow);
    expect(await reprobePlanRow('ZAI_API_KEY', SPEC)).toBe('unknown');
    mockResolveRegistryModel.mockResolvedValue({ ...planRow, apiKey: undefined });
    expect(await reprobePlanRow('ZAI_API_KEY', SPEC)).toBe('unknown');
    mockResolveRegistryModel.mockResolvedValue(null);
    expect(await reprobePlanRow('ZAI_API_KEY', SPEC)).toBe('unknown');
    expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(before);
  });
});

describe('what the admin is told', () => {
  it('the spent-plan hint names the pay-as-you-go leg once the direct catalog is known; a cold cache keeps the old line and makes NO network call', async () => {
    await configure('ZAI_API_KEY');
    const fetchFn = installFetch(['glm-5.3']);
    const cold = await spend();
    expect(cold).toContain('NO pay-as-you-go failover');
    expect(fetchFn).not.toHaveBeenCalled();

    await planRegistryDirectLeg(SPEC); // the run path reads the catalog
    const warm = await spend();
    expect(warm).toContain('now serves the same model on the pay-as-you-go key');
    expect(warm).not.toContain('NO pay-as-you-go failover');
    // A model the direct API does not list is told so.
    const missing = await spend('zai-plan:glm-9-preview');
    expect(missing).toContain('the pay-as-you-go API does not list that model');
  });

  it('the panel view prints each pinned seat\'s verdict', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    mockSeats = { overrides: { double_checker: 'zai-plan:glm-5.3', kids: 'zai-plan:glm-9-preview' }, fallbacks: {} };
    const view = await getServingPlansView();
    const zai = view.providers.find((p) => p.envKey === 'ZAI_API_KEY')!;
    expect(zai.pinnedSeats).toEqual([
      { seat: 'Double Checker', spec: 'zai-plan:glm-5.3', slot: 'model', directLeg: 'ok' },
      { seat: 'Digby Kids', spec: 'zai-plan:glm-9-preview', slot: 'model', directLeg: 'not_listed' },
    ]);
  });
});

describe('ticket 5443e744 — one hold window, one row; the stated end is stable', () => {
  const legChangeRows = () =>
    mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r: any) => r?.meta?.reason === 'plan_row_quota_hold');
  // Matches PROVIDER_PLAN_WINDOW_QUOTA_RE ('limit exhausted') with NO
  // parseable reset stamp — the DashScope token-plan 429 shape.
  const RESETLESS = '{"error":{"code":"Arrearage","message":"token-plan 1-month limit exhausted, renew the plan to continue"}}';

  it('the leg-change row fires once per hold WINDOW, not per wall-clock hour: repeated reads under the same hold stay at one row, and a materially different end emits exactly one new row', async () => {
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(); // ZAI_SPENT(): a stamped verdict 3 days out
    expect(await planRegistryDirectLeg(SPEC)).toMatchObject({ model: 'glm-5.3' });
    await planRegistryDirectLeg(SPEC);
    await planRegistryDirectLeg(SPEC);
    expect(legChangeRows()).toHaveLength(1);

    // A materially different end — a FRESH stamped verdict 5 days out — is a
    // new window and emits exactly one new row (never one per call).
    await spend(SPEC, ZAI_SPENT(stampIn(5 * 24 * 60 * 60_000)));
    const stampedHold = await planRegistryQuotaHoldUntil(SPEC);
    await planRegistryDirectLeg(SPEC);
    await planRegistryDirectLeg(SPEC);
    const rows = legChangeRows();
    expect(rows).toHaveLength(2);
    expect(rows[1].meta.spec).toBe(SPEC);
    expect(rows[1].meta.holdUntil).toBe(new Date(stampedHold!).toISOString());
  });

  it('a resetless re-confirmation does NOT slide the hold end — only the provider\'s own stamp moves a live hold (the sliding TTL never lapsed and re-emitted a row per hour per process)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    try {
      await configure('ZAI_API_KEY');
      installFetch(['glm-5.3']);
      await spend(SPEC, RESETLESS); // no parseable stamp → the 24 h TTL
      const first = await planRegistryQuotaHoldUntil(SPEC);
      expect(first).toBe(Date.parse('2026-12-01T00:00:00Z'));
      expect(await planRegistryDirectLeg(SPEC)).toMatchObject({ model: 'glm-5.3' });
      expect(legChangeRows()).toHaveLength(1);

      // Two hours of re-probes / re-arms inside the window: the end does NOT
      // move forward and no new row is emitted (this is the exact churn the
      // ticket filed — dashscope-plan flipped 7× in 2.3 h under one hold).
      jest.setSystemTime(new Date('2026-11-30T02:00:00Z'));
      await spend(SPEC, RESETLESS);
      await spend(SPEC, RESETLESS);
      expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(first);
      await planRegistryDirectLeg(SPEC);
      await planRegistryDirectLeg(SPEC);
      expect(legChangeRows()).toHaveLength(1);

      // The provider\'s own words still win: a stamped verdict REPLACES the TTL.
      jest.setSystemTime(new Date('2026-11-30T03:00:00Z'));
      await spend(SPEC, ZAI_SPENT(stampIn(5 * 24 * 60 * 60_000)));
      expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(Date.parse('2026-12-05T03:00:00Z'));
      await planRegistryDirectLeg(SPEC);
      expect(legChangeRows()).toHaveLength(2);

      // A lapsed hold re-arms fresh: after the window ends, a resetless 429
      // arms a NEW 24 h TTL from that moment (one discovery per lapse —
      // the plan leg is never re-attempted per call).
      jest.setSystemTime(new Date('2026-12-05T04:00:00Z'));
      await spend(SPEC, RESETLESS);
      expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(Date.parse('2026-12-06T04:00:00Z'));
      await planRegistryDirectLeg(SPEC);
      expect(legChangeRows()).toHaveLength(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('the re-probe refused for quota with NO stamp keeps the existing end (a refresh with no words is not a new verdict)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    try {
      const planRow = { url: 'https://api.z.ai/api/coding/paas/v4/chat/completions', apiKey: PLAN_KEY, model: 'glm-5.3', label: 'zai-plan' };
      await configure('ZAI_API_KEY');
      installFetch(['glm-5.3'], { ok: false, status: 429, body: RESETLESS });
      mockResolveRegistryModel.mockResolvedValue(planRow);
      await spend(SPEC, RESETLESS);
      const first = await planRegistryQuotaHoldUntil(SPEC);
      jest.setSystemTime(new Date('2026-11-30T01:00:00Z'));
      expect(await reprobePlanRow('ZAI_API_KEY', SPEC)).toBe('spent');
      expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(first);
      // A stamped refusal still refreshes with the provider's current words.
      installFetch(['glm-5.3'], { ok: false, status: 429, body: ZAI_SPENT(stampIn(5 * 24 * 60 * 60_000)) });
      expect(await reprobePlanRow('ZAI_API_KEY', SPEC)).toBe('spent');
      expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(Date.parse('2026-12-05T01:00:00Z'));
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('ticket 70fe57a5 — a capped (>7d) stamp holds a CONSTANT end; the re-probe re-429 does not slide it', () => {
  const legRows = (spec: string) =>
    mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r: any) => r?.meta?.reason === 'plan_row_quota_hold' && r?.meta?.spec === spec);
  // The exact prod shape of the filing (253 serving_plan_leg_change rows in
  // 24 h): DashScope's monthly token-plan 429, reset stamped 20 days out
  // (12-23 16:00 UTC), first seen 2026-12-03T18:40Z — the filing's first row.
  const MONTHLY = 'Your token-plan 1-month quota has been exhausted. The quota will reset at 12-23 16:00:00 UTC.';
  const SPEC2 = 'zai-plan:glm-4.6'; // NOT in PLAN_ONLY_MODEL_IDS (glm-5.4 is plan-only and has no direct leg)
  const planRow = { url: 'https://api.z.ai/api/coding/paas/v4/chat/completions', apiKey: PLAN_KEY, model: 'glm-5.3', label: 'zai-plan' };

  it('ONE leg-change row per spec per process for the whole hold window across 2+ h of advancing clock, repeated reads AND repeated re-probes', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-03T18:40:00Z'));
    try {
      await configure('ZAI_API_KEY');
      installFetch(['glm-5.3', 'glm-4.6'], { ok: false, status: 429, body: MONTHLY });
      mockResolveRegistryModel.mockResolvedValue(planRow);
      await spend(SPEC, MONTHLY);
      await spend(SPEC2, MONTHLY);
      // The cap anchors to the SIGHTING: seen + 7d, not now + 7d — and it
      // stays exactly this value for the whole window.
      const hold = await planRegistryQuotaHoldUntil(SPEC);
      expect(hold).toBe(Date.parse('2026-12-10T18:40:00.000Z'));

      expect(await planRegistryDirectLeg(SPEC)).toMatchObject({ model: 'glm-5.3' });
      expect(await planRegistryDirectLeg(SPEC2)).toMatchObject({ model: 'glm-4.6' });
      expect(legRows(SPEC)).toHaveLength(1);
      expect(legRows(SPEC2)).toHaveLength(1);
      expect(legRows(SPEC)[0].meta.holdUntil).toBe('2026-12-10T18:40:00.000Z');

      // The filing's exact cadence — re-probes and re-reads at 19:40, 19:50,
      // 20:04 (and past 2 h). Under the sliding cap each of these emitted a
      // NEW row (holdUntil moved to now + 7d on every read); now the end is
      // constant and the same-window re-429 KEEPS the observation.
      for (const t of ['2026-12-03T19:40:41Z', '2026-12-03T19:50:34Z', '2026-12-03T20:04:26Z', '2026-12-03T21:30:00Z']) {
        jest.setSystemTime(new Date(t));
        expect(await reprobePlanRow('ZAI_API_KEY', SPEC)).toBe('spent');
        expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(hold);
        await planRegistryDirectLeg(SPEC);
        await planRegistryDirectLeg(SPEC2);
        expect(legRows(SPEC)).toHaveLength(1);
        expect(legRows(SPEC2)).toHaveLength(1);
      }

      // 7 days later the cap LAPSES (the old sliding cap never could until
      // the stamp itself passed): the plan row serves again...
      jest.setSystemTime(new Date('2026-12-10T18:41:00Z'));
      expect(await planRegistryQuotaHoldUntil(SPEC)).toBeNull();
      expect(await planRegistryDirectLeg(SPEC)).toBeNull();
      // ...one discovery 429 re-arms it — the same monthly words are now a
      // NEW window 7d out from the new sighting — and exactly ONE new row
      // per spec carries it (the 7-day ladder toward the 12-23 reset).
      await spend(SPEC, MONTHLY);
      expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(Date.parse('2026-12-17T18:41:00.000Z'));
      expect(await planRegistryDirectLeg(SPEC)).toMatchObject({ model: 'glm-5.3' });
      expect(legRows(SPEC)).toHaveLength(2);
      expect(legRows(SPEC)[1].meta.holdUntil).toBe('2026-12-17T18:41:00.000Z');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('ticket 70fe57a5 fix-forward — the window reservation is DURABLE: a restarted process re-emits ZERO rows', () => {
  const legRows = (spec: string) =>
    mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r: any) => r?.meta?.reason === 'plan_row_quota_hold' && r?.meta?.spec === spec);
  // The filing's monthly shape, reset stamped 20 days out — the capped
  // (constant) hold-end class the durable reservation is keyed on.
  const MONTHLY = 'Your token-plan 1-month quota has been exhausted. The quota will reset at 12-23 16:00:00 UTC.';
  const SPEC2 = 'zai-plan:glm-4.6';
  const planRow = { url: 'https://api.z.ai/api/coding/paas/v4/chat/completions', apiKey: PLAN_KEY, model: 'glm-5.3', label: 'zai-plan' };

  /** In-memory SET-NX double — the SHARED Redis every "process" in a test sees. */
  class FakeNoteRedis {
    isReady = true;
    readonly claims = new Map<string, { value: string; ex: number }>();
    failEverySet = false;
    async set(key: string, value: string, opts: { NX: true; EX: number }): Promise<'OK' | null> {
      if (this.failEverySet) throw new Error('redis unavailable (test)');
      if (opts.NX && this.claims.has(key)) return null; // SET NX: an existing key is not acquired
      this.claims.set(key, { value, ex: opts.EX });
      return 'OK';
    }
  }
  /** Drain the reservation→emit microtask chain (pure microtasks: works under fake timers). */
  const flushNotes = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await Promise.resolve(); };

  afterEach(() => { __setPlanRowNoteRedisForTest(undefined); });

  it('two sequential processes over the SAME shared state → exactly ONE row per spec per window (reservation keyed on spec + the CONSTANT hold end, TTL to the window)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-03T18:40:00Z'));
    const redis = new FakeNoteRedis();
    __setPlanRowNoteRedisForTest(redis);
    try {
      await configure('ZAI_API_KEY');
      installFetch(['glm-5.3', 'glm-4.6'], { ok: false, status: 429, body: MONTHLY });
      mockResolveRegistryModel.mockResolvedValue(planRow);
      await spend(SPEC, MONTHLY);
      await spend(SPEC2, MONTHLY);
      const hold = await planRegistryQuotaHoldUntil(SPEC);
      expect(hold).toBe(Date.parse('2026-12-10T18:40:00.000Z'));

      // "Process 1" — the filing's cadence (reads + re-probes) emits ONE row per spec…
      expect(await planRegistryDirectLeg(SPEC)).toMatchObject({ model: 'glm-5.3' });
      expect(await planRegistryDirectLeg(SPEC2)).toMatchObject({ model: 'glm-4.6' });
      for (const t of ['2026-12-03T19:40:41Z', '2026-12-03T19:50:34Z']) {
        jest.setSystemTime(new Date(t));
        await reprobePlanRow('ZAI_API_KEY', SPEC);
        await planRegistryDirectLeg(SPEC);
        await planRegistryDirectLeg(SPEC2);
      }
      await flushNotes();
      expect(legRows(SPEC)).toHaveLength(1);
      expect(legRows(SPEC2)).toHaveLength(1);
      // …and the reservation is keyed on the STABLE identity (spec + the constant
      // hold end), TTL'd exactly to the window's end:
      const claim = redis.claims.get(`cm:plan-row-note:${SPEC}:${hold}`);
      expect(claim).toBeDefined();
      expect(claim!.ex).toBe(7 * 24 * 60 * 60); // hold − the 18:40 sighting

      // "Process 2" — the deploy wave bounced the worker: every in-process map
      // is EMPTY (clearPlanRowDirectCaches) while the shared observation — and
      // the shared RESERVATION — survive.
      clearPlanRowDirectCaches();
      jest.setSystemTime(new Date('2026-12-03T21:30:00Z'));
      await reprobePlanRow('ZAI_API_KEY', SPEC);
      expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(hold);
      expect(await planRegistryDirectLeg(SPEC)).toMatchObject({ model: 'glm-5.3' });
      expect(await planRegistryDirectLeg(SPEC2)).toMatchObject({ model: 'glm-4.6' });
      await flushNotes();
      // NOT ONE new row — the restarted process found the window claimed.
      expect(legRows(SPEC)).toHaveLength(1);
      expect(legRows(SPEC2)).toHaveLength(1);

      // A genuinely NEW window (a different stamped end) still emits exactly
      // once — and its reservation is durable too: a THIRD process stays silent.
      jest.setSystemTime(new Date('2026-12-03T22:00:00Z'));
      await spend(SPEC, ZAI_SPENT(stampIn(5 * 24 * 60 * 60_000)));
      // Keep the provider "saying" the SAME new window: the direct-leg call
      // schedules a 30-min re-probe whose 429 must re-confirm THIS epoch (the
      // 5443e744/70fe57a5 same-epoch guard), never the old monthly one —
      // otherwise the observation legitimately ladders to a third window.
      installFetch(['glm-5.3', 'glm-4.6'], { ok: false, status: 429, body: ZAI_SPENT(stampIn(5 * 24 * 60 * 60_000)) });
      expect(await planRegistryQuotaHoldUntil(SPEC)).toBe(Date.parse('2026-12-08T22:00:00Z'));
      await planRegistryDirectLeg(SPEC);
      await flushNotes();
      expect(legRows(SPEC)).toHaveLength(2);
      expect(legRows(SPEC)[1].meta.holdUntil).toBe('2026-12-08T22:00:00.000Z');
      clearPlanRowDirectCaches();
      await planRegistryDirectLeg(SPEC);
      await flushNotes();
      expect(legRows(SPEC)).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('Redis unavailable (every SET throws) ⇒ fail-OPEN to today\'s per-process semantics: never a crash, never a suppressed row', async () => {
    const redis = new FakeNoteRedis();
    redis.failEverySet = true;
    __setPlanRowNoteRedisForTest(redis);
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(SPEC, MONTHLY);
    expect(await planRegistryDirectLeg(SPEC)).toMatchObject({ model: 'glm-5.3' });
    await flushNotes();
    expect(legRows(SPEC)).toHaveLength(1);
    // A restarted process with the durable layer down behaves exactly as
    // before the fix — one row per process per window (the documented
    // degradation, nothing worse).
    clearPlanRowDirectCaches();
    await planRegistryDirectLeg(SPEC);
    await flushNotes();
    expect(legRows(SPEC)).toHaveLength(2);
    expect(redis.claims.size).toBe(0);
  });

  it('no durable layer at all (no Redis) ⇒ the same per-process semantics — the boundary the reservation exists to close', async () => {
    __setPlanRowNoteRedisForTest(null);
    await configure('ZAI_API_KEY');
    installFetch(['glm-5.3']);
    await spend(SPEC, MONTHLY);
    expect(await planRegistryDirectLeg(SPEC)).toMatchObject({ model: 'glm-5.3' });
    clearPlanRowDirectCaches();
    await planRegistryDirectLeg(SPEC);
    await flushNotes();
    expect(legRows(SPEC)).toHaveLength(2); // one per "process" — the pre-fix shape
  });
});
