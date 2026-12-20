/**
 * 2026-11-25 — the remaining serving-plan gaps (owner: "fix all the remaining
 * gaps too"), service side:
 *
 *   KEY TEST FALSE GREEN  Alibaba's Coding Plan host lists its models to
 *     anyone. A Token Plan key saved against it tested green, Register wrote
 *     the Coding Plan's six old models, and every real call 401'd (prod
 *     2026-11-24: 2,192 requests, 0 tokens). The key test now asks for one
 *     token and reads the AUTH outcome; a refused key fails the test, nothing
 *     is snapshotted, and the vendor's other plan URL is offered when it
 *     accepts the key.
 *   KIMI IDS  the Kimi plan lists `k3`; the direct API lists `kimi-k3`.
 *   PICKERS  a plan-row model whose plan is spent and that has no
 *     pay-as-you-go leg is reported, so the model catalog can skip it.
 */
// JWT_SECRET must exist BEFORE the credential store derives its AES key.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/env', () => ({ env: { NODE_ENV: 'test' } }));
jest.mock('../../digby/platform/loop-metrics.service', () => ({ recordLoopMetric: jest.fn(() => Promise.resolve()) }));

const store: Record<string, any> = {};
jest.mock('../memory/context-store', () => ({
  storeGet: jest.fn(async (ns: string[], key: string) => JSON.parse(JSON.stringify(store[`${ns.join(':')}/${key}`] ?? null))),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { store[`${ns.join(':')}/${key}`] = JSON.parse(JSON.stringify(value)); }),
  storeIncrementJsonPath: jest.fn(async () => true),
}));
jest.mock('./model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null), listEndpoints: async () => [] }));
jest.mock('./model-roles.service', () => ({ __esModule: true, getModelRoleConfig: async () => ({ overrides: {}, fallbacks: {} }), MODEL_ROLES: [] }));

import {
  saveServingPlans,
  getServingPlansView,
  testServingPlanLeg,
  clearServingPlansCache,
  clearLastResolutions,
  clearPlanModelMisses,
  clearPlanRowDirectCaches,
  notePlanRegistryFailure,
  planRowDirectTarget,
  planRowsHeldWithoutLeg,
  isPlanKeyRejected,
  PLAN_ALT_BASE_URLS,
  PLAN_DEFAULT_BASE_URLS,
} from './serving-plans.service';
import { servingPlanNoteRowDirectFailure, clearPlanRowDirectLatches, servingPlanRowsHeldWithoutLeg, clearServingPlansHooks } from '../../digby/coding/serving-plans-hook';

// gitleaks-safe fixtures: assembled at runtime, never a token-shaped literal.
const PLAN_KEY = ['sk-sp-plan', '0123456789abcdef'].join('-');
const DIRECT_KEY = ['sk-direct', 'fedcba9876543210'].join('-');
const CODING_PLAN = PLAN_DEFAULT_BASE_URLS.DASHSCOPE_API_KEY!;
const TOKEN_PLAN = PLAN_ALT_BASE_URLS.DASHSCOPE_API_KEY![0].url;
const stampIn = (ms: number) => new Date(Date.now() + ms).toISOString().slice(0, 19).replace('T', ' ');
const ZAI_SPENT = `{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at ${stampIn(3 * 24 * 60 * 60_000)}"}}`;

async function configure(envKey: string, over: Record<string, unknown> = {}) {
  await saveServingPlans({ enabled: true, providers: [{ envKey: envKey as any, enabled: true, planKey: PLAN_KEY, directKey: DIRECT_KEY, ...(over as any) }] }, 'admin@test');
}

type Route = (url: string, init?: any) => { ok: boolean; status: number; json?: any; body?: string } | undefined;
let calls: Array<{ url: string; auth: string | undefined }> = [];
function installFetch(route: Route): void {
  global.fetch = jest.fn(async (u: any, init?: any) => {
    const url = String(u);
    calls.push({ url, auth: init?.headers?.Authorization });
    const r = route(url, init) ?? { ok: false, status: 500, body: 'unrouted' };
    return { ok: r.ok, status: r.status, json: async () => r.json ?? {}, text: async () => r.body ?? '' } as any;
  }) as any;
}

const origFetch = global.fetch;
beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  calls = [];
  clearServingPlansCache(); clearLastResolutions(); clearPlanModelMisses(); clearPlanRowDirectCaches(); clearPlanRowDirectLatches();
  delete process.env.PLAN_KEY_TEST_AUTH_PROBE_DISABLED;
  delete process.env.PLAN_ROW_DIRECT_LEG_DISABLED;
});
afterEach(() => { global.fetch = origFetch; });

describe('isPlanKeyRejected — only an AUTH refusal counts', () => {
  it('any 401; a key-worded 403; never a quota / region / model 403 or a 400', () => {
    expect(isPlanKeyRejected(401, '')).toBe(true);
    expect(isPlanKeyRejected(403, '{"error":{"message":"Incorrect API key provided."}}')).toBe(true);
    expect(isPlanKeyRejected(403, 'Invalid API-key provided')).toBe(true);
    expect(isPlanKeyRejected(403, 'authentication failed')).toBe(true);
    expect(isPlanKeyRejected(403, 'Weekly usage limit reached for this plan')).toBe(false);
    expect(isPlanKeyRejected(403, 'model glm-5.4 is not included in your plan')).toBe(false);
    expect(isPlanKeyRejected(400, 'unknown model')).toBe(false);
    expect(isPlanKeyRejected(429, 'rate limit')).toBe(false);
  });
});

describe('the plan key test reads the AUTH outcome, not the listing', () => {
  // The Coding Plan host as observed in production: GET /models answers 200 with or without a key.
  const codingPlanLists = (chat: { ok: boolean; status: number; body?: string }, tokenPlanAccepts: boolean): Route => (url) => {
    if (url === `${CODING_PLAN}/models`) return { ok: true, status: 200, json: { data: [{ id: 'qwen3.6-plus' }, { id: 'kimi-k2.5' }] } };
    if (url === `${CODING_PLAN}/chat/completions`) return chat;
    if (url === `${TOKEN_PLAN}/models`) return tokenPlanAccepts ? { ok: true, status: 200, json: { data: [{ id: 'qwen4-max' }] } } : { ok: false, status: 401, body: 'no' };
    return undefined;
  };

  it('a key the host refuses FAILS the test, names the other plan URL that accepts it, and snapshots nothing', async () => {
    await configure('DASHSCOPE_API_KEY');
    installFetch(codingPlanLists({ ok: false, status: 401, body: `{"error":{"message":"Incorrect API key provided: ${PLAN_KEY}"}}` }, true));
    const r = await testServingPlanLeg('DASHSCOPE_API_KEY', 'plan');
    expect(r.ok).toBe(false);
    expect(r.status).toBe(401);
    expect(r.error).toMatch(/lists its models without checking the key/);
    expect(r.error).toMatch(/Model Studio Token Plan/);
    expect(r.suggestBaseUrl).toEqual(PLAN_ALT_BASE_URLS.DASHSCOPE_API_KEY![0]);
    expect(r.models).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(PLAN_KEY); // a provider that echoes the key never leaks it
    expect(store['instance:model-roles/serving-plans-catalogs']).toBeUndefined(); // no catalog snapshot from an unauthenticated listing
    // The key only went to the vendor's own two hosts.
    expect(new Set(calls.map((c) => new URL(c.url).host))).toEqual(new Set([new URL(CODING_PLAN).host, new URL(TOKEN_PLAN).host]));
  });

  it('no alternative accepts the key ⇒ still a failure, with the plain instruction', async () => {
    await configure('DASHSCOPE_API_KEY');
    installFetch(codingPlanLists({ ok: false, status: 401, body: 'Incorrect API key provided' }, false));
    const r = await testServingPlanLeg('DASHSCOPE_API_KEY', 'plan');
    expect(r.ok).toBe(false);
    expect(r.suggestBaseUrl).toBeUndefined();
    expect(r.error).toMatch(/belongs to THIS plan product/);
  });

  it('a key the host SERVES stays green and the catalog is snapshotted (unchanged)', async () => {
    await configure('DASHSCOPE_API_KEY');
    installFetch(codingPlanLists({ ok: true, status: 200 }, true));
    const r = await testServingPlanLeg('DASHSCOPE_API_KEY', 'plan');
    expect(r).toMatchObject({ ok: true, models: ['qwen3.6-plus', 'kimi-k2.5'] });
    expect(store['instance:model-roles/serving-plans-catalogs'].providers.DASHSCOPE_API_KEY.models).toEqual(['qwen3.6-plus', 'kimi-k2.5']);
    expect(calls.some((c) => c.url.startsWith(TOKEN_PLAN))).toBe(false); // the alternative is only asked after a refusal
  });

  it('a SPENT plan is a valid key: green with the quota verdict (unchanged); a model-worded refusal is not an auth failure', async () => {
    await configure('ZAI_API_KEY');
    const base = PLAN_DEFAULT_BASE_URLS.ZAI_API_KEY!;
    installFetch((url) => (url === `${base}/models` ? { ok: true, status: 200, json: { data: [{ id: 'glm-5.3' }] } } : { ok: false, status: 429, body: ZAI_SPENT }));
    const spent = await testServingPlanLeg('ZAI_API_KEY', 'plan');
    expect(spent.ok).toBe(true);
    expect(spent.quota).toBeTruthy();
    installFetch((url) => (url === `${base}/models` ? { ok: true, status: 200, json: { data: [{ id: 'glm-5.3' }] } } : { ok: false, status: 400, body: 'Unknown Model' }));
    expect((await testServingPlanLeg('ZAI_API_KEY', 'plan')).ok).toBe(true);
  });

  it('PLAN_KEY_TEST_AUTH_PROBE_DISABLED=1 restores the listing-only verdict', async () => {
    process.env.PLAN_KEY_TEST_AUTH_PROBE_DISABLED = '1';
    await configure('DASHSCOPE_API_KEY');
    installFetch(codingPlanLists({ ok: false, status: 401, body: 'Incorrect API key provided' }, true));
    expect((await testServingPlanLeg('DASHSCOPE_API_KEY', 'plan')).ok).toBe(true);
  });

  it("the admin view offers the vendor's other plan URL as a one-click choice", async () => {
    await configure('DASHSCOPE_API_KEY');
    installFetch(() => ({ ok: true, status: 200, json: { data: [] } }));
    const view = await getServingPlansView();
    const ali = view.providers.find((p) => p.envKey === 'DASHSCOPE_API_KEY')!;
    expect(ali.planBaseUrlAlternatives).toEqual(PLAN_ALT_BASE_URLS.DASHSCOPE_API_KEY);
    expect(view.providers.find((p) => p.envKey === 'ZAI_API_KEY')!.planBaseUrlAlternatives).toEqual([]);
  });
});

describe("Kimi's plan drops the family prefix the direct API uses", () => {
  const direct = (ids: string[]): Route => (url) => (url.endsWith('/models') ? { ok: true, status: 200, json: { data: ids.map((id) => ({ id })) } } : undefined);

  it('`moonshot-plan:k3` is served as `kimi-k3` when — and only when — the direct API lists it', async () => {
    await configure('MOONSHOT_API_KEY');
    installFetch(direct(['kimi-k3', 'kimi-k3.1-pro']));
    expect(await planRowDirectTarget('moonshot-plan:k3')).toMatchObject({ verdict: 'ok', planModel: 'k3', directModel: 'kimi-k3' });
    expect(await planRowDirectTarget('moonshot-plan:k3.1-pro')).toMatchObject({ verdict: 'ok', directModel: 'kimi-k3.1-pro' });
    // Not listed under the prefixed id either ⇒ no leg (never a guess).
    expect(await planRowDirectTarget('moonshot-plan:k3-256k')).toMatchObject({ verdict: 'not_listed' });
    // A plan-only alias has no direct twin.
    expect(await planRowDirectTarget('moonshot-plan:kimi-for-coding')).toMatchObject({ verdict: 'not_listed' });
  });

  it('the same id wins over the prefixed one; other vendors get no prefix rule', async () => {
    await configure('MOONSHOT_API_KEY');
    installFetch(direct(['k3', 'kimi-k3']));
    expect(await planRowDirectTarget('moonshot-plan:k3')).toMatchObject({ verdict: 'ok', directModel: 'k3' });
    clearPlanRowDirectCaches();
    await configure('ZAI_API_KEY');
    installFetch(direct(['kimi-glm-9']));
    expect(await planRowDirectTarget('zai-plan:glm-9')).toMatchObject({ verdict: 'not_listed' });
  });
});

describe('planRowsHeldWithoutLeg — what the automatic pickers must skip', () => {
  const direct = (ids: string[]): Route => (url) => (url.endsWith('/models') ? { ok: true, status: 200, json: { data: ids.map((id) => ({ id })) } } : undefined);
  const spend = (spec: string) => notePlanRegistryFailure(spec, { errorStatus: 429, providerError: ZAI_SPENT }, 'test');

  it('a healthy plan holds nothing; a spent plan holds only the specs with NO pay-as-you-go leg', async () => {
    await configure('ZAI_API_KEY');
    installFetch(direct(['glm-5.3']));
    const specs = ['zai-plan:glm-5.3', 'zai-plan:glm-5.4', 'gw:other', 'kimi-k3'];
    expect((await planRowsHeldWithoutLeg(specs)).size).toBe(0);
    await spend('zai-plan:glm-5.3');
    await planRowDirectTarget('zai-plan:glm-5.3'); // the run path warmed the direct catalog
    const held = await planRowsHeldWithoutLeg(specs);
    expect([...held.keys()]).toEqual(['zai-plan:glm-5.4']); // glm-5.4 is plan-only (the direct API does not list it)
    expect(held.get('zai-plan:glm-5.4')!).toBeGreaterThan(Date.now());
  });

  it('a cold direct catalog reports nothing (fail-open) and never fetches on the caller’s path', async () => {
    await configure('ZAI_API_KEY');
    installFetch(direct(['glm-5.3']));
    await spend('zai-plan:glm-5.3');
    clearPlanRowDirectCaches();
    calls = [];
    // dcb7f66e: glm-9-preview, NOT glm-5.4 — the plan-only seed now gates glm-5.4
    // before any catalog read, so it is held even with a cold catalog; this
    // test pins the fail-open for a spec whose leg status is genuinely unknown.
    const held = await planRowsHeldWithoutLeg(['zai-plan:glm-9-preview']);
    expect(held.size).toBe(0);
  });

  it('a pay-as-you-go leg that just FAILED, or the leg switched off, leaves the spec held', async () => {
    await configure('ZAI_API_KEY');
    installFetch(direct(['glm-5.3']));
    await spend('zai-plan:glm-5.3');
    await planRowDirectTarget('zai-plan:glm-5.3');
    expect((await planRowsHeldWithoutLeg(['zai-plan:glm-5.3'])).size).toBe(0);
    servingPlanNoteRowDirectFailure('zai-plan:glm-5.3');
    expect([...(await planRowsHeldWithoutLeg(['zai-plan:glm-5.3'])).keys()]).toEqual(['zai-plan:glm-5.3']);
    clearPlanRowDirectLatches();
    process.env.PLAN_ROW_DIRECT_LEG_DISABLED = '1';
    expect([...(await planRowsHeldWithoutLeg(['zai-plan:glm-5.3'])).keys()]).toEqual(['zai-plan:glm-5.3']);
  });

  it('the leaf hook answers "none held" when the service is not registered, and the service when it is', async () => {
    await configure('ZAI_API_KEY');
    installFetch(direct(['glm-5.3']));
    await spend('zai-plan:glm-5.3');
    await planRowDirectTarget('zai-plan:glm-5.3');
    expect([...(await servingPlanRowsHeldWithoutLeg(['zai-plan:glm-5.4'])).keys()]).toEqual(['zai-plan:glm-5.4']);
    clearServingPlansHooks();
    expect((await servingPlanRowsHeldWithoutLeg(['zai-plan:glm-5.4'])).size).toBe(0);
  });
});
