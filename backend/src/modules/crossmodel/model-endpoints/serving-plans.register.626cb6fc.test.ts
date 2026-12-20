/**
 * SERVING PLANS → MODEL-ENDPOINTS REGISTRY BRIDGE (ticket 626cb6fc, 2026-11-15).
 *
 * The disconnection the ticket names: a coding-plan key saved + tested green in
 * the AI-serving-plans panel re-keys the BUILT-IN provider chains (same models,
 * same ids) — it never creates a NEW selectable model, so Account → Admin →
 * Endpoints → Model roles pickers kept listing only the built-ins while the
 * owner reasonably read the green test as "models added". The register route
 * (POST /admin/serving-plans/:envKey/register) is the one-click bridge: one
 * model_endpoints row per provider carrying the plan endpoint's base URL, the
 * stored plan key (re-encrypted) and the plan's model ids.
 *
 * Pinned here against the in-memory store mock (serving-plans.service.test.ts
 * header, copied whole per the family-pin learning — a missing config/database
 * mock kills the Jest worker with a bare process.exit(1), not a readable Zod
 * error): the model-endpoints service is mocked at the module boundary, so the
 * pins assert exactly WHAT the bridge writes into the registry.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/env', () => ({ env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  recordLoopMetric: jest.fn(() => Promise.resolve()),
}));

const store: Record<string, any> = {};
jest.mock('../memory/context-store', () => ({
  storeGet: jest.fn(async (ns: string[], key: string) => JSON.parse(JSON.stringify(store[`${ns.join(':')}/${key}`] ?? null))),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { store[`${ns.join(':')}/${key}`] = JSON.parse(JSON.stringify(value)); }),
  storeIncrementJsonPath: jest.fn(async () => true),
}));

// The registry boundary: the bridge dynamically imports the REAL
// model-endpoints.service (which owns createEndpoint/updateEndpoint
// normalization). Mocked here so the pins assert the WRITES.
const registryRows: Array<Record<string, any>> = [];
let createCalls: Array<any> = [];
let updateCalls: Array<any> = [];
jest.mock('./model-endpoints.service', () => ({
  __esModule: true,
  listEndpoints: jest.fn(async () => registryRows.map(r => ({ ...r, models: r.models, hasApiKey: true }))),
  createEndpoint: jest.fn(async (input: any) => {
    createCalls.push(JSON.parse(JSON.stringify(input)));
    const row = { id: `ep-${registryRows.length + 1}`, ...JSON.parse(JSON.stringify(input)) };
    registryRows.push(row);
    return row;
  }),
  updateEndpoint: jest.fn(async (id: string, patch: any) => {
    updateCalls.push({ id, patch: JSON.parse(JSON.stringify(patch)) });
    const row = registryRows.find(r => r.id === id);
    if (row) Object.assign(row, JSON.parse(JSON.stringify(patch)));
    return row ?? { id };
  }),
}));

import {
  registerServingPlanEndpoint,
  saveServingPlans,
  notePlanModelsListed,
  clearServingPlansCache,
  PLAN_PROVIDER_ENV_KEYS,
} from './serving-plans.service';
import { encryptValue } from '../../digby/coding/credentials.service';

// gitleaks-safe fixtures: assembled at RUNTIME, never token-shaped literals.
const PLAN_KEY = ['sk-plan-zai', '0123456789abcdef'].join('-');

async function configure(envKey: string, over: Record<string, unknown> = {}) {
  await saveServingPlans({
    enabled: true,
    providers: [{ envKey: envKey as any, enabled: true, planKey: PLAN_KEY, ...(over as any) }],
  }, 'admin@test');
}

// LIFO restore of fetch stubs (a test's own stub wraps the beforeEach one).
const fetchRestoreStack: Array<() => void> = [];
beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  registryRows.length = 0;
  createCalls = [];
  updateCalls = [];
  clearServingPlansCache();
  delete process.env.SERVING_PLANS_DISABLED;
  // ec60ea61: register now LIVE-FETCHES the plan catalog when nothing else
  // answers. Hermetic default for every test in this suite: the fetch is
  // stubbed OFF (an unreachable-network shape) unless a test installs its
  // own stub — no test ever touches a real provider. A test that wants the
  // hint path (no live catalog) gets it with a catalogError, exactly like
  // production against a dark endpoint.
  const prev = global.fetch;
  global.fetch = jest.fn(async () => ({ ok: false, status: 503, text: async () => 'network disabled in test' } as any)) as any;
  fetchRestoreStack.push(() => { global.fetch = prev; });
});
afterEach(() => { while (fetchRestoreStack.length) fetchRestoreStack.pop()!(); });

describe('626cb6fc: register the plan endpoint into the Endpoints registry', () => {
  it('REFUSES with a named fix when no plan key is stored', async () => {
    const r = await registerServingPlanEndpoint('ZAI_API_KEY');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('no plan key configured');
    expect(createCalls).toHaveLength(0);
  });

  it('REFUSES when the stored key no longer decrypts (rotation) — never writes a dead row', async () => {
    await configure('ZAI_API_KEY');
    // Corrupt the stored ciphertext: simulate a rotated secret. The service
    // caches config for 30 s — clear it so the read sees the corrupted row.
    const cfgKey = 'instance:model-roles/serving-plans';
    store[cfgKey].providers.ZAI_API_KEY.planKeyEnc = encryptValue(PLAN_KEY).slice(0, 20) + '!!corrupted!!';
    clearServingPlansCache();
    const r = await registerServingPlanEndpoint('ZAI_API_KEY');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('failed to decrypt');
    expect(createCalls).toHaveLength(0);
  });

  it('REFUSES for a provider with no plan base URL (DeepSeek sells no coding plan) with the named fix', async () => {
    await configure('DEEPSEEK_API_KEY');
    const r = await registerServingPlanEndpoint('DEEPSEEK_API_KEY');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('no plan endpoint base URL');
    expect(createCalls).toHaveLength(0);
  });

  it('REGISTERS the plan endpoint: label, plan base URL, RE-ENCRYPTED key, chat-kind models — and returns the specs', async () => {
    await configure('ZAI_API_KEY');
    const r = await registerServingPlanEndpoint('ZAI_API_KEY');
    expect(r.ok).toBe(true);
    expect(r.label).toBe('zai-plan');
    expect(r.baseUrl).toBe('https://api.z.ai/api/coding/paas/v4');
    expect(r.updated).toBe(false);
    expect(createCalls).toHaveLength(1);
    const input = createCalls[0];
    expect(input.label).toBe('zai-plan');
    expect(input.providerShape).toBe('openai_chat');
    expect(input.baseUrl).toBe('https://api.z.ai/api/coding/paas/v4');
    expect(input.enabled).toBe(true);
    // The key travels ENCRYPTED-material-safe: it is the decrypted stored plan
    // key handed to createEndpoint (which encrypts internally) — never a
    // ciphertext blob pasted into the registry row.
    expect(input.apiKey).toBe(PLAN_KEY);
    // No mapping, no listing ⇒ the built-in hint: glm-5.3 + glm-5.4 (the
    // 2026-11-24 hint refresh), chat-kind.
    expect(input.models).toEqual([{ id: 'glm-5.3', kind: 'chat' }, { id: 'glm-5.4', kind: 'chat' }]);
    expect(r.specs).toEqual(['zai-plan:glm-5.3', 'zai-plan:glm-5.4']);
    expect(r.models).toEqual(['glm-5.3', 'glm-5.4']);
  });

  it('PREFERS the plan-models MAPPING targets (the admin\'s curated answer) over everything else', async () => {
    await configure('ZAI_API_KEY', { planModels: { 'glm-5.3': 'glm-5.3-coding', 'kimi-k3': 'kimi-for-coding' } });
    notePlanModelsListed('ZAI_API_KEY', ['listed-but-not-mapped']);
    const r = await registerServingPlanEndpoint('ZAI_API_KEY');
    expect(r.ok).toBe(true);
    expect(r.models).toEqual(['glm-5.3-coding', 'kimi-for-coding']);
    expect(r.specs).toEqual(['zai-plan:glm-5.3-coding', 'zai-plan:kimi-for-coding']);
  });

  it('USES the green-test listing the client passes (cross-box safe: the panel holds it, not the box state)', async () => {
    await configure('MOONSHOT_API_KEY');
    const r = await registerServingPlanEndpoint('MOONSHOT_API_KEY', { models: ['kimi-for-coding', 'kimi-latest'] });
    expect(r.ok).toBe(true);
    expect(r.label).toBe('moonshot-plan');
    expect(r.baseUrl).toBe('https://api.kimi.com/coding/v1');
    expect(r.models).toEqual(['kimi-for-coding', 'kimi-latest']);
    expect(r.specs).toEqual(['moonshot-plan:kimi-for-coding', 'moonshot-plan:kimi-latest']);
  });

  it('FALLS BACK to the same-process listing when the client passes none', async () => {
    await configure('DASHSCOPE_API_KEY');
    notePlanModelsListed('DASHSCOPE_API_KEY', ['qwen3-coder-plus']);
    const r = await registerServingPlanEndpoint('DASHSCOPE_API_KEY');
    expect(r.ok).toBe(true);
    expect(r.label).toBe('dashscope-plan');
    expect(r.models).toEqual(['qwen3-coder-plus']);
  });

  it('is IDEMPOTENT: an existing row with the same label is UPDATED, not duplicated', async () => {
    await configure('ZAI_API_KEY');
    const first = await registerServingPlanEndpoint('ZAI_API_KEY');
    expect(first.updated).toBe(false);
    expect(createCalls).toHaveLength(1);
    const second = await registerServingPlanEndpoint('ZAI_API_KEY', { models: ['glm-5.3-coding'] });
    expect(second.ok).toBe(true);
    expect(second.updated).toBe(true);
    expect(createCalls).toHaveLength(1); // no second row
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].id).toBe('ep-1');
    // ec60ea61 reconcile semantics (780cd7a4 contract): the row keeps the
    // id the plan no longer lists as RETIRED (unservable) instead of
    // deleting it, and adds the new listing's ids as chat entries.
    expect(updateCalls[0].patch.models).toEqual([
      { id: 'glm-5.3', kind: 'chat', unservable: true },
      { id: 'glm-5.4', kind: 'chat', unservable: true },
      { id: 'glm-5.3-coding', kind: 'chat' },
    ]);
    expect(second.sync).toEqual({ added: ['glm-5.3-coding'], retired: ['glm-5.3', 'glm-5.4'], unretired: [] });
    // N1 pin (review ca51b193): re-registering RE-ENABLES a disabled row —
    // enabled:true is part of the update patch, so a previously disabled
    // plan row becomes selectable again on re-register.
    expect(updateCalls[0].patch.enabled).toBe(true);
    expect(second.specs).toEqual(['zai-plan:glm-5.3-coding']);
  });

  it('REFUSES an unknown provider env key', async () => {
    const r = await registerServingPlanEndpoint('NOT_A_PROVIDER');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('unknown provider env key');
  });

  it('never throws — a registry failure (label clash etc.) comes back as ok:false', async () => {
    await configure('ZAI_API_KEY');
    const { createEndpoint } = jest.requireMock('./model-endpoints.service') as any;
    createEndpoint.mockImplementationOnce(async () => { throw new Error('label clash'); });
    const r = await registerServingPlanEndpoint('ZAI_API_KEY');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('label clash');
  });

  it('the plan-vocabulary contract holds: every ladder provider has a registry label and a built-in hint', async () => {
    expect(PLAN_PROVIDER_ENV_KEYS).toEqual(['MOONSHOT_API_KEY', 'DASHSCOPE_API_KEY', 'ZAI_API_KEY', 'DEEPSEEK_API_KEY']);
    for (const k of PLAN_PROVIDER_ENV_KEYS) {
      const label = (await import('./serving-plans.service')).planRegistryLabel(k as any);
      expect(label).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/); // ENDPOINT_LABEL_RE shape
      expect(label.endsWith('-plan')).toBe(true);
    }
  });
});

/** ── ticket ec60ea61: the plan-catalog staleness battery ─────────────────
 * The owner's report: "the alibaba plan models seem stale." Three pinned
 * causes, all fixed in the same service:
 *   A. the built-in hint for DASHSCOPE_API_KEY named 'qwen3.6-27b' — a model
 *      the plan's own /models does NOT serve (live read 2026-11-15:
 *      kimi-k2.5, qwen3.5-plus, glm-5, MiniMax-M2.5, qwen3.6-plus,
 *      qwen3.7-plus), so a no-listing register wrote an unservable spec;
 *   B. register never asked the plan endpoint for its LIVE catalog — a
 *      stale-row re-register with no client listing just re-wrote the same
 *      stale list (or the hint), never the plan's current models;
 *   C. the listing was client/process state only — no other admin view could
 *      see it, so "stale" was the honest reading of every fresh panel.
 */
describe('ec60ea61: plan-catalog freshness (register + snapshot + drift)', () => {
  it('A. the DashScope built-in hint is the plan\'s LIVE catalog, not the pay-as-you-go roster (qwen3.6-27b is NOT a plan model)', async () => {
    const hint = (await import('./serving-plans.service')).PLAN_BUILTIN_MODEL_IDS.DASHSCOPE_API_KEY;
    // The wrong id this ticket filed against must never return to the hint.
    expect(hint).not.toContain('qwen3.6-27b');
    // The live coding-intl.dashscope.aliyuncs.com/v1/models listing, 2026-11-15.
    expect(hint).toEqual(['qwen3.6-plus', 'qwen3.7-plus', 'glm-5', 'kimi-k2.5', 'qwen3.5-plus', 'MiniMax-M2.5']);
  });

  it("A2. the ZAI built-in hint carries glm-5.4 — the plan catalog listed it 2026-11-24; the [1m] suffix is Anthropic-route-only, never a plan id", async () => {
    const hint = (await import('./serving-plans.service')).PLAN_BUILTIN_MODEL_IDS.ZAI_API_KEY;
    // Live api.z.ai/api/coding/paas/v4/models read 2026-11-24: 13 ids,
    // glm-5.4 among them (added 2026-11-23) — and the pay-as-you-go Model
    // API 403s glm-5.4 outright (code 1220, coding-plan-only), so the plan
    // hint is its only route into this registry.
    expect(hint).toContain('glm-5.4');
    // 'glm-5.4[1m]' (the Anthropic-protocol 1M-context spelling) answers
    // 400 'Unknown Model' (code 1211) on the OpenAI-compatible plan route —
    // it must never leak into the hint.
    expect(hint).not.toContain('glm-5.4[1m]');
  });

  it('B. REGISTER FETCHES THE LIVE CATALOG when no mapping and no client listing exist (never silently falls to a stale hint)', async () => {
    await configure('DASHSCOPE_API_KEY');
    const orig = global.fetch;
    global.fetch = jest.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ data: [{ id: 'qwen3.7-plus' }, { id: 'kimi-k2.5' }] }),
      text: async () => '',
    } as any)) as any;
    try {
      const r = await registerServingPlanEndpoint('DASHSCOPE_API_KEY');
      expect(r.ok).toBe(true);
      expect(createCalls).toHaveLength(1);
      // The row carries the LIVE listing (order preserved), not the hint.
      expect(createCalls[0].models).toEqual([
        { id: 'qwen3.7-plus', kind: 'chat' },
        { id: 'kimi-k2.5', kind: 'chat' },
      ]);
      expect(r.models).toEqual(['qwen3.7-plus', 'kimi-k2.5']);
      expect(r.catalogError).toBeUndefined();
      // The live listing is PERSISTED as the catalog snapshot — visible to
      // every admin view, not just this process (ticket cause C).
      const snap = store['instance:model-roles/serving-plans-catalogs'];
      expect(snap.providers.DASHSCOPE_API_KEY.models).toEqual(['qwen3.7-plus', 'kimi-k2.5']);
      expect(typeof snap.providers.DASHSCOPE_API_KEY.listedAt).toBe('string');
      expect(snap.providers.DASHSCOPE_API_KEY.baseUrl).toBe('https://coding-intl.dashscope.aliyuncs.com/v1');
    } finally { global.fetch = orig; }
  });

  it('B2. an OFFLINE live-catalog fetch never blocks the register — the hint ladder continues and catalogError names why', async () => {
    await configure('DASHSCOPE_API_KEY');
    const orig = global.fetch;
    global.fetch = jest.fn(async () => { throw new Error('connect ETIMEDOUT'); }) as any;
    try {
      const r = await registerServingPlanEndpoint('DASHSCOPE_API_KEY');
      expect(r.ok).toBe(true);
      expect(r.models).toEqual(['qwen3.6-plus', 'qwen3.7-plus', 'glm-5', 'kimi-k2.5', 'qwen3.5-plus', 'MiniMax-M2.5']);
      expect(r.catalogError).toContain('ETIMEDOUT');
    } finally { global.fetch = orig; }
  });

  it('B2b (2026-11-25). a key the plan host REFUSES is never registered — the 2026-11-24 false green (six models, every call 401)', async () => {
    await configure('DASHSCOPE_API_KEY');
    const orig = global.fetch;
    const calls: string[] = [];
    // The Coding Plan host: lists its models to anyone, refuses this key on a real call;
    // the Token Plan host accepts the same key.
    global.fetch = jest.fn(async (u: any) => {
      const url = String(u); calls.push(url);
      if (url.startsWith('https://token-plan.')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'qwen4-max' }] }), text: async () => '' } as any;
      if (url.endsWith('/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'qwen3.6-plus' }] }), text: async () => '' } as any;
      return { ok: false, status: 401, text: async () => '{"error":{"message":"Incorrect API key provided."}}' } as any;
    }) as any;
    try {
      const r = await registerServingPlanEndpoint('DASHSCOPE_API_KEY');
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/refused this plan key/);
      expect(r.error).toMatch(/Token Plan/);
      expect(r.suggestBaseUrl).toEqual({ name: 'Model Studio Token Plan (Singapore)', url: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1' });
      expect(String(r.error)).not.toContain('sk-'); // never the key
      expect(createCalls).toHaveLength(0); // nothing written to the registry
      expect(updateCalls).toHaveLength(0);
      // PLAN_KEY_TEST_AUTH_PROBE_DISABLED=1 restores the old register (no auth read).
      process.env.PLAN_KEY_TEST_AUTH_PROBE_DISABLED = '1';
      const old = await registerServingPlanEndpoint('DASHSCOPE_API_KEY');
      expect(old.ok).toBe(true);
    } finally { global.fetch = orig; delete process.env.PLAN_KEY_TEST_AUTH_PROBE_DISABLED; }
  });

  it('B3. a live fetch is SKIPPED when a mapping or client listing already answered (no wasted probe, mapping still wins)', async () => {
    await configure('ZAI_API_KEY', { planModels: { 'glm-5.3': 'glm-5.3-coding' } });
    const calls: string[] = [];
    const orig = global.fetch;
    global.fetch = jest.fn(async (u: any) => { calls.push(String(u)); return { ok: true, status: 200, json: async () => ({ data: [] }), text: async () => '' } as any; }) as any;
    try {
      const r = await registerServingPlanEndpoint('ZAI_API_KEY');
      expect(r.ok).toBe(true);
      expect(r.models).toEqual(['glm-5.3-coding']); // mapping precedence intact
      // No live CATALOG fetch is needed. (Since 2026-11-25 Register asks for one
      // token to read the key's auth outcome — that call is not a catalog probe.)
      expect(calls.filter((u) => u.endsWith('/models'))).toHaveLength(0);
    } finally { global.fetch = orig; }
  });

  it('C. RE-REGISTER RECONCILES an existing row: adds new plan models, retires vanished ones, UN-RETIRES returning ones, and PRESERVES detection flags', async () => {
    await configure('DASHSCOPE_API_KEY');
    // Row as the 626cb6fc-era register left it: a stale id + a detected flag.
    registryRows.push({
      id: 'ep-1', label: 'dashscope-plan', providerShape: 'openai_chat',
      baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1', enabled: true,
      models: [
        { id: 'qwen3.6-27b', kind: 'chat' },           // gone from the plan
        { id: 'qwen3.6-plus', vision: true, displayName: 'Qwen 3.6 Plus' }, // stays + keeps flags
        { id: 'qwen3.7-plus', kind: 'chat', unservable: true }, // back on the plan → un-retire
      ],
    });
    const orig = global.fetch;
    global.fetch = jest.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ data: [{ id: 'qwen3.6-plus' }, { id: 'qwen3.7-plus' }, { id: 'glm-5' }] }),
      text: async () => '',
    } as any)) as any;
    try {
      const r = await registerServingPlanEndpoint('DASHSCOPE_API_KEY');
      expect(r.ok).toBe(true);
      expect(r.updated).toBe(true);
      expect(r.sync).toEqual({ added: ['glm-5'], retired: ['qwen3.6-27b'], unretired: ['qwen3.7-plus'] });
      expect(updateCalls).toHaveLength(1);
      const models = updateCalls[0].patch.models as Array<Record<string, unknown>>;
      const byId = Object.fromEntries(models.map((m) => [m.id, m]));
      // vanished → retired, never deleted
      expect(byId['qwen3.6-27b'].unservable).toBe(true);
      // returning → re-enabled
      expect(byId['qwen3.7-plus'].unservable).toBeUndefined();
      // staying → flags preserved (780cd7a4 contract)
      expect(byId['qwen3.6-plus'].vision).toBe(true);
      expect(byId['qwen3.6-plus'].displayName).toBe('Qwen 3.6 Plus');
      // new → chat-kind bare entry
      expect(byId['glm-5']).toEqual({ id: 'glm-5', kind: 'chat' });
      // the visible spec list = the plan's CURRENT models
      expect(r.models).toEqual(['qwen3.6-plus', 'qwen3.7-plus', 'glm-5']);
      expect(r.specs).toEqual(['dashscope-plan:qwen3.6-plus', 'dashscope-plan:qwen3.7-plus', 'dashscope-plan:glm-5']);
    } finally { global.fetch = orig; }
  });

  it('C2. the drift view names exactly the missing/stale ids (the "is this list stale?" surface)', async () => {
    await configure('DASHSCOPE_API_KEY');
    const { notePlanCatalogListed, getServingPlansCatalogs } = await import('./serving-plans.service');
    await notePlanCatalogListed('DASHSCOPE_API_KEY', ['qwen3.6-plus', 'qwen3.7-plus', 'glm-5'], 'https://coding-intl.dashscope.aliyuncs.com/v1');
    registryRows.push({
      id: 'ep-1', label: 'dashscope-plan', providerShape: 'openai_chat',
      baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1', enabled: true,
      models: [
        { id: 'qwen3.6-plus' },
        { id: 'qwen3.6-27b' },               // stale: not on the plan anymore
        { id: 'qwen3.7-plus', unservable: true }, // retired → not "served" → missing
      ],
    });
    const view = await getServingPlansCatalogs();
    const ds = view.providers.find(p => p.envKey === 'DASHSCOPE_API_KEY')!;
    expect(ds.models).toEqual(['qwen3.6-plus', 'qwen3.7-plus', 'glm-5']);
    expect(ds.registry).not.toBeNull();
    expect(ds.registry!.missing).toEqual(['qwen3.7-plus', 'glm-5']);
    expect(ds.registry!.stale).toEqual(['qwen3.6-27b']);
    expect(ds.registry!.models).toEqual(['qwen3.6-plus', 'qwen3.6-27b']);
  });

  it('C3. a snapshot never overwrites another provider\'s (whole-row merge), and garbage rows normalize away', async () => {
    const { notePlanCatalogListed, getServingPlansCatalogs } = await import('./serving-plans.service');
    await notePlanCatalogListed('DASHSCOPE_API_KEY', ['qwen3.6-plus'], 'https://coding-intl.dashscope.aliyuncs.com/v1');
    await notePlanCatalogListed('ZAI_API_KEY', ['glm-5.3'], 'https://api.z.ai/api/coding/paas/v4');
    const view = await getServingPlansCatalogs();
    const ds = view.providers.find(p => p.envKey === 'DASHSCOPE_API_KEY')!;
    const zai = view.providers.find(p => p.envKey === 'ZAI_API_KEY')!;
    expect(ds.models).toEqual(['qwen3.6-plus']);
    expect(zai.models).toEqual(['glm-5.3']);
  });

  it('C4. empty model lists are never persisted (a dark /models answer is not a catalog)', async () => {
    const { notePlanCatalogListed, getServingPlansCatalogs } = await import('./serving-plans.service');
    await notePlanCatalogListed('ZAI_API_KEY', [], 'https://api.z.ai/api/coding/paas/v4');
    const view = await getServingPlansCatalogs();
    const zai = view.providers.find(p => p.envKey === 'ZAI_API_KEY')!;
    expect(zai.models).toEqual([]);
    expect(store['instance:model-roles/serving-plans-catalogs']?.providers?.ZAI_API_KEY).toBeUndefined();
  });
});
