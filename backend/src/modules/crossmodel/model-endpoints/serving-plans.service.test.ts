/**
 * AI SERVING PLANS (ticket 255b8910) — the LADDER TRANSITION battery.
 *
 * Acceptance (e) of the ticket: "regression tests cover the ladder
 * transitions". Pinned here, against the in-memory store mock
 * (ghost-endpoint.service.test.ts pattern):
 *
 *   1. DARK SHIP     — no config row ⇒ applyServingPlanToProvider returns the
 *                      provider UNCHANGED (byte-identical resolution).
 *   2. KILL SWITCH   — SERVING_PLANS_DISABLED=1 ⇒ same, even with a config.
 *   3. PLAN LEG      — configured + enabled ⇒ the plan key replaces the env
 *                      key on the SAME provider object.
 *   4. THE FLIP      — a classified quota rejection / 401 / billing-worded
 *                      rejection flips the leg plan→direct; the direct key
 *                      then serves.
 *   5. NO FLIP       — a bare 500 does NOT flip (a second key on the same
 *                      vendor buys nothing).
 *   6. AUTO-REVERT   — a direct flip that predates today flips BACK on the
 *                      next resolve (the plan's quota window rolled).
 *   7. RETRY LANE    — servingPlanRetryProvider re-keys ONLY the plan leg and
 *                      ONLY for flip-class failures (null otherwise).
 *   8. DECRYPT FAIL  — a ciphertext that no longer decrypts fails OPEN to the
 *                      env key (never unservable), flagged in the view.
 *   9. WRITE-ONLY   — saveServingPlans patch semantics: a non-empty key
 *                      replaces, clear removes, omitted keeps; the VIEW never
 *                      carries key material.
 *  10. SOFT THRESHOLD — rpd/tpd over-threshold prefers direct for THAT call
 *                      only (nothing persisted).
 *  11. SINGLE KEY    — only a direct key configured ⇒ the direct key serves
 *                      (a one-key config is legitimate).
 */

// JWT_SECRET must exist BEFORE the credential store derives its AES key —
// and config/env validation must never process.exit(1) a Jest worker.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/env', () => ({ env: { NODE_ENV: 'test' } }));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  recordLoopMetric: jest.fn(() => Promise.resolve()),
}));

const store: Record<string, any> = {};
jest.mock('../memory/context-store', () => ({
  storeGet: jest.fn(async (ns: string[], key: string) => JSON.parse(JSON.stringify(store[`${ns.join(':')}/${key}`] ?? null))),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { store[`${ns.join(':')}/${key}`] = JSON.parse(JSON.stringify(value)); }),
  storeIncrementJsonPath: jest.fn(async (ns: string[], key: string, path: string, n: number) => {
    const rowKey = `${ns.join(':')}/${key}`;
    if (!store[rowKey] || typeof store[rowKey] !== 'object') store[rowKey] = {};
    let cur: any = store[rowKey];
    const parts = path.split('.');
    for (let i = 0; i < parts.length; i++) {
      const k = parts[i];
      if (i === parts.length - 1) {
        cur[k] = (typeof cur[k] === 'number' ? cur[k] : 0) + n;
      } else {
        if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {};
        cur = cur[k];
      }
    }
    return true;
  }),
}));

import {
  applyServingPlanToProvider,
  saveServingPlans,
  getServingPlansView,
  noteServingPlanFailure,
  servingPlanRetryProvider,
  clearServingPlansCache,
  clearLastResolutions,
  lastServingPlanResolution,
  restoreServingPlanEnvKey,
  testServingPlanLeg,
  resetServingPlanLeg,
  clearPlanModelMisses,
  notePlanRegistryFailure,
  planRegistryQuotaHoldUntil,
  noteServingPlanUsage,
  planQuotaActive,
  clearRetrySkipNotes,
  reprobeBuiltInPlanLeg,
  PLAN_PROVIDER_ENV_KEYS,
} from './serving-plans.service';
import { encryptValue, decryptValue } from '../../digby/coding/credentials.service';

const ENV_KEY = 'ZAI_API_KEY';
const provider = (apiKey = 'env-key-original') => ({ apiKey, envKey: ENV_KEY, label: 'Z.AI (GLM)', url: 'https://api.z.ai/api/paas/v4/chat/completions', model: 'glm-5.3' }) as any;

// gitleaks-safe fixtures (review MINOR-5): assembled at RUNTIME so the
// scrubber sees the same key-shaped strings in tests without token-shaped
// literals sitting in the tree.
const PLAN_KEY = ['sk-plan-zai', '0123456789abcdef'].join('-');
const DIRECT_KEY = ['sk-direct-zai', 'fedcba9876543210'].join('-');

async function configureLadder(over: Record<string, unknown> = {}) {
  await saveServingPlans({
    enabled: true,
    providers: [{
      envKey: ENV_KEY as any,
      enabled: true,
      planKey: PLAN_KEY,
      directKey: DIRECT_KEY,
      ...(over as any),
    }],
  }, 'admin@test');
}

async function currentLeg(): Promise<'plan' | 'direct' | null> {
  const view = await getServingPlansView();
  return view.providers.find((p) => p.envKey === ENV_KEY)?.leg ?? null;
}

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  clearServingPlansCache();
  clearLastResolutions();
  clearPlanModelMisses();
  delete process.env.SERVING_PLANS_DISABLED;
});

describe('1+2. dark ship + kill switch — byte-identical resolution', () => {
  it('no config row ⇒ the provider comes back UNCHANGED (same object, same key)', async () => {
    const p = provider();
    const out = await applyServingPlanToProvider(p);
    expect(out).toBe(p); // SAME reference — nothing touched the resolution
    expect(out.apiKey).toBe('env-key-original');
    expect(lastServingPlanResolution(ENV_KEY)?.leg).toBeNull();
  });

  it('SERVING_PLANS_DISABLED=1 ⇒ unchanged even with a fully configured ladder', async () => {
    await configureLadder();
    process.env.SERVING_PLANS_DISABLED = '1';
    clearServingPlansCache();
    const p = provider();
    const out = await applyServingPlanToProvider(p);
    expect(out).toBe(p);
    // the failure lane is inert too
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 403, providerError: 'Quota exceeded for this plan' });
    expect(await currentLeg()).toBeNull();
    expect(await servingPlanRetryProvider(provider(), { errorStatus: 403, providerError: 'quota exceeded' })).toBeNull();
  });
});

describe('3+4+5. the plan leg, the flip, and no-flip-on-5xx', () => {
  it('configured ⇒ the plan key replaces the env key', async () => {
    await configureLadder();
    const out = await applyServingPlanToProvider(provider());
    expect(out).not.toBeNull();
    expect(out.apiKey).toBe(PLAN_KEY);
    expect(lastServingPlanResolution(ENV_KEY)?.leg).toBe('plan');
  });

  it('a classified quota rejection flips plan→direct and the direct key serves', async () => {
    await configureLadder();
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(PLAN_KEY);
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 403, providerError: 'You have exceeded your current quota' });
    expect(await currentLeg()).toBe('direct');
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(DIRECT_KEY);
  });

  it('a 401 on the plan key flips; a billing-worded rejection flips', async () => {
    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 401, providerError: 'invalid api key' });
    expect(await currentLeg()).toBe('direct');

    // fresh ladder, billing wording
    for (const k of Object.keys(store)) delete store[k];
    clearServingPlansCache();
    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 403, providerError: 'Account suspended due to unpaid balance. Please add billing details.' });
    expect(await currentLeg()).toBe('direct');
  });

  it('a bare 500 does NOT flip (a second key on the same vendor buys nothing)', async () => {
    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 500, providerError: 'internal server error' });
    expect(await currentLeg()).toBe('plan');
    // and a 403 WITHOUT quota wording is not a quota rejection either
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 403, providerError: 'model not allowed for this account' });
    expect(await currentLeg()).toBe('plan');
  });
});

describe('6. auto-revert on quota-window rollover', () => {
  it('a direct flip from YESTERDAY reverts to plan on the next resolve', async () => {
    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 403, providerError: 'exceeded your current quota' });
    expect(await currentLeg()).toBe('direct');
    // Backdate the flip to yesterday (UTC): the state row's flippedAt — AND
    // the quota observation's sighting past its 24 h no-stamp TTL (cac38620:
    // a still-current observation HOLDS direct through the provider's own
    // reset stamp; the revert is the quota-window-rolled probe, and only a
    // LAPSED hold says the window may have rolled).
    const nsKey = 'instance:model-roles/serving-plans-state';
    const st = store[nsKey];
    st.providers[ENV_KEY].flippedAt = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    st.providers[ENV_KEY].planQuota.at = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
    clearServingPlansCache();
    // The next resolution sees the rolled window and reverts.
    const out = await applyServingPlanToProvider(provider());
    expect(out.apiKey).toBe(PLAN_KEY);
    expect(await currentLeg()).toBe('plan');
  });
});

describe('7. the retry lane (agent flip)', () => {
  it('a quota rejection on the plan leg returns the provider re-keyed to direct', async () => {
    await configureLadder();
    await applyServingPlanToProvider(provider()); // plan leg live, resolution noted
    const retry = await servingPlanRetryProvider(provider(PLAN_KEY), { errorStatus: 429, providerError: 'rate limit reached, quota exceeded' });
    expect(retry).not.toBeNull();
    expect(retry!.apiKey).toBe(DIRECT_KEY);
    expect(retry!.model).toBe('glm-5.3'); // SAME model — only the key changed
    expect(await currentLeg()).toBe('direct');
  });

  it('returns null when already on direct (the existing fallback lanes stand)', async () => {
    await configureLadder();
    await applyServingPlanToProvider(provider());
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 403, providerError: 'quota exceeded' });
    clearLastResolutions(); // simulate the passage of the resolution map
    const retry = await servingPlanRetryProvider(provider(DIRECT_KEY), { errorStatus: 429, providerError: 'quota exceeded' });
    expect(retry).toBeNull();
  });

  it('returns null for a non-flip-class failure (bare 5xx)', async () => {
    await configureLadder();
    await applyServingPlanToProvider(provider());
    expect(await servingPlanRetryProvider(provider(PLAN_KEY), { errorStatus: 502, providerError: 'bad gateway' })).toBeNull();
    expect(await currentLeg()).toBe('plan');
  });

  it('returns null when no direct key is configured (nothing to flip TO)', async () => {
    await configureLadder({ directKey: undefined });
    await applyServingPlanToProvider(provider());
    expect(await servingPlanRetryProvider(provider(PLAN_KEY), { errorStatus: 403, providerError: 'quota exceeded' })).toBeNull();
  });
});

describe('8+9. decrypt failure fails open; the write-only contract', () => {
  it('a ciphertext encrypted under a different key fails OPEN to the env key and flags the view', async () => {
    // Store a plan key ciphertext that cannot decrypt under this JWT_SECRET.
    const poison = 'bm90LWdpdmJ5LWNpcGhlcnRleHQ='; // base64 garbage
    await saveServingPlans({ enabled: true, providers: [{ envKey: ENV_KEY as any, enabled: true }] });
    // Directly plant the poison ciphertext in the row.
    const nsKey = 'instance:model-roles/serving-plans';
    store[nsKey].providers[ENV_KEY].planKeyEnc = poison;
    store[nsKey].providers[ENV_KEY].directKeyEnc = poison;
    clearServingPlansCache();
    const p = provider();
    const out = await applyServingPlanToProvider(p);
    expect(out.apiKey).toBe('env-key-original'); // fail OPEN — env key stands
    const view = await getServingPlansView();
    const row = view.providers.find((r) => r.envKey === ENV_KEY)!;
    expect(row.decryptFailure).toBe(true);
  });

  it('save/patch semantics: replace, keep, clear; the view never carries key material', async () => {
    await configureLadder();
    // omitted ⇒ kept
    await saveServingPlans({ providers: [{ envKey: ENV_KEY as any, enabled: true, thresholds: { rpm: 10 } }] });
    let view = await getServingPlansView();
    let row = view.providers.find((r) => r.envKey === ENV_KEY)!;
    expect(row.planKey.present).toBe(true);
    expect(row.directKey.present).toBe(true);
    expect(row.thresholds.rpm).toBe(10);
    // clear ⇒ gone
    await saveServingPlans({ providers: [{ envKey: ENV_KEY as any, clearPlanKey: true, clearDirectKey: true }] });
    view = await getServingPlansView();
    row = view.providers.find((r) => r.envKey === ENV_KEY)!;
    expect(row.planKey.present).toBe(false);
    expect(row.directKey.present).toBe(false);
    // The stored ciphertext round-trips through the real encrypt/decrypt.
    await configureLadder();
    const cfg = store['instance:model-roles/serving-plans'];
    expect(decryptValue(cfg.providers[ENV_KEY].planKeyEnc)).toBe(PLAN_KEY);
    expect(decryptValue(cfg.providers[ENV_KEY].directKeyEnc)).toBe(DIRECT_KEY);
    // And NO view output ever contains the raw keys.
    const serialized = JSON.stringify(await getServingPlansView());
    expect(serialized).not.toContain(PLAN_KEY);
    expect(serialized).not.toContain(DIRECT_KEY);
  });
});

describe('10+11. soft thresholds + single-key configs', () => {
  it('over rpd ⇒ direct preferred for THAT call, nothing persisted', async () => {
    await configureLadder({ thresholds: { rpd: 2 } });
    // Simulate 2 requests today already counted.
    const stKey = 'instance:model-roles/serving-plans-state';
    store[stKey] = { providers: { [ENV_KEY]: { leg: 'plan', counters: { [new Date().toISOString().slice(0, 10)]: { requests: 2, tokens: 0 } } } } };
    clearServingPlansCache();
    const out = await applyServingPlanToProvider(provider());
    expect(out.apiKey).toBe(DIRECT_KEY); // preferred direct
    expect(lastServingPlanResolution(ENV_KEY)?.thresholdPreferred).toBe(true);
    // But the STATE row leg is still 'plan' — the preference was never persisted.
    expect(store[stKey].providers[ENV_KEY].leg).toBe('plan');
  });

  it('only a direct key configured ⇒ the direct key serves', async () => {
    await saveServingPlans({ enabled: true, providers: [{ envKey: ENV_KEY as any, enabled: true, directKey: DIRECT_KEY }] });
    const out = await applyServingPlanToProvider(provider());
    expect(out.apiKey).toBe(DIRECT_KEY);
    expect(lastServingPlanResolution(ENV_KEY)?.leg).toBe('direct');
  });
});

describe('misc. contract', () => {
  it('the provider list is exactly the four laddered env keys', () => {
    expect([...PLAN_PROVIDER_ENV_KEYS]).toEqual(['MOONSHOT_API_KEY', 'DASHSCOPE_API_KEY', 'ZAI_API_KEY', 'DEEPSEEK_API_KEY']);
  });

  it('an unknown env key passes through untouched', async () => {
    const p = { apiKey: 'x', envKey: 'OPENAI_API_KEY' } as any;
    expect(await applyServingPlanToProvider(p)).toBe(p);
  });

  it('encrypt/decrypt round-trips (the credential-store scheme)', () => {
    const enc = encryptValue('sk-roundtrip');
    expect(enc).not.toContain('sk-roundtrip');
    expect(decryptValue(enc)).toBe('sk-roundtrip');
  });
});

// 2026-11-14: a coding-plan key is only valid on the plan's OWN base URL — the
// incident was a DashScope plan key probed (and served) on the pay-as-you-go
// endpoint ⇒ HTTP 401 "Incorrect API key provided".
describe('12. the plan leg runs on the plan endpoint', () => {
  const PLAN_URL = 'https://api.z.ai/api/coding/paas/v4';
  const DIRECT_URL = 'https://api.z.ai/api/paas/v4/chat/completions';

  it('plan leg ⇒ the vendor default plan URL; the direct values ride along', async () => {
    await configureLadder();
    const out = await applyServingPlanToProvider(provider());
    expect(out.apiKey).toBe(PLAN_KEY);
    expect(out.url).toBe(`${PLAN_URL}/chat/completions`);
    expect(out.servingPlanOrig).toEqual({ url: DIRECT_URL, model: 'glm-5.3' });
  });

  it('an admin base URL overrides the default (trailing junk normalized); null restores it', async () => {
    await configureLadder({ planBaseUrl: 'https://plan.example.com/v1/chat/completions/' });
    expect((await applyServingPlanToProvider(provider())).url).toBe('https://plan.example.com/v1/chat/completions');
    await saveServingPlans({ providers: [{ envKey: ENV_KEY as any, planBaseUrl: null }] });
    expect((await applyServingPlanToProvider(provider())).url).toBe(`${PLAN_URL}/chat/completions`);
  });

  it('the failover puts the DIRECT url + model back', async () => {
    await configureLadder({ planModels: { 'glm-5.3': 'glm-plan-id' } });
    const onPlan = await applyServingPlanToProvider(provider());
    expect(onPlan.model).toBe('glm-plan-id');
    const retry = await servingPlanRetryProvider(onPlan, { errorStatus: 429, providerError: 'quota exceeded' });
    expect(retry).toMatchObject({ apiKey: DIRECT_KEY, url: DIRECT_URL, model: 'glm-5.3' });
    expect(retry!.servingPlanOrig).toBeUndefined();
    process.env[ENV_KEY] = 'env-key-original';
    const restored = await restoreServingPlanEnvKey(onPlan);
    expect(restored).toMatchObject({ apiKey: 'env-key-original', url: DIRECT_URL, model: 'glm-5.3' });
    delete process.env[ENV_KEY];
  });

  it('a model map is an allow-list: an unlisted model goes straight to direct on the direct URL', async () => {
    await configureLadder({ planModels: { 'glm-5.3-flash': 'glm-5.3-flash' } });
    const out = await applyServingPlanToProvider(provider());
    expect(out).toMatchObject({ apiKey: DIRECT_KEY, url: DIRECT_URL, model: 'glm-5.3' });
    expect(await currentLeg()).toBe('plan'); // nothing persisted
  });

  it('a model the plan refuses is served on direct WITHOUT flipping, then skipped', async () => {
    await configureLadder();
    const onPlan = await applyServingPlanToProvider(provider());
    const retry = await servingPlanRetryProvider(onPlan, { errorStatus: 400, providerError: 'model glm-5.3 not found' });
    expect(retry).toMatchObject({ apiKey: DIRECT_KEY, url: DIRECT_URL });
    expect(await currentLeg()).toBe('plan');
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(DIRECT_KEY);
  });

  it('the probe hits each leg on its own endpoint', async () => {
    await configureLadder();
    const calls: string[] = [];
    const orig = global.fetch;
    global.fetch = jest.fn(async (u: any) => { calls.push(String(u)); return { ok: true, status: 200, text: async () => '' } as any; }) as any;
    try {
      expect((await testServingPlanLeg(ENV_KEY, 'plan')).ok).toBe(true);
      expect((await testServingPlanLeg(ENV_KEY, 'direct')).ok).toBe(true);
    } finally { global.fetch = orig; }
    // Plan leg: the listing, THEN a one-token completion (2026-11-17 — a spent
    // plan still lists its models, so the listing alone cannot say "usable").
    expect(calls).toEqual([`${PLAN_URL}/models`, `${PLAN_URL}/chat/completions`, 'https://api.z.ai/api/paas/v4/models']);
  });
});

describe('13. switch back to plan now + cross-vendor plan legs', () => {
  it('a manual reset undoes a same-day flip to direct, keeping the counters', async () => {
    await configureLadder();
    await applyServingPlanToProvider(provider());
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 401, providerError: 'Incorrect API key provided' });
    expect(await currentLeg()).toBe('direct');
    expect(await resetServingPlanLeg(ENV_KEY)).toEqual({ ok: true });
    expect(await currentLeg()).toBe('plan');
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(PLAN_KEY);
    expect((await resetServingPlanLeg('NOPE_API_KEY')).ok).toBe(false);
  });

  it('a plan endpoint that rejects the request retries on direct; three in a row skip the plan', async () => {
    await configureLadder();
    for (let i = 0; i < 3; i++) {
      const onPlan = await applyServingPlanToProvider(provider());
      expect(onPlan.apiKey).toBe(PLAN_KEY);
      const retry = await servingPlanRetryProvider(onPlan, { errorStatus: 400, providerError: 'unsupported parameter: thinking' });
      expect(retry).toMatchObject({ apiKey: DIRECT_KEY, url: 'https://api.z.ai/api/paas/v4/chat/completions' });
    }
    expect(await currentLeg()).toBe('plan'); // never a persisted flip
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(DIRECT_KEY);
  });

  it('the plan probe returns the model ids the plan lists', async () => {
    await configureLadder();
    const orig = global.fetch;
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'a' }, { id: 'b' }] }), text: async () => '' } as any)) as any;
    try {
      expect((await testServingPlanLeg(ENV_KEY, 'plan')).models).toEqual(['a', 'b']);
    } finally { global.fetch = orig; }
  });
});

// 2026-11-17 — the owner's screenshot: the Quick answers seat (pinned to the
// registry row zai-plan:glm-5.3-flash) failing with Z.AI code 1310 while the
// panel said "serving: plan key" and the Plan test toasted green.
describe('14. plan quota observation — the panel says what the provider said', () => {
  const ZAI_1310 = '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2999-11-19 02:33:09"}}';
  const quotaOf = async () => (await getServingPlansView()).providers.find((p) => p.envKey === ENV_KEY)!.planQuota;

  it('code 1310 on the built-in chain flips the ladder AND records the verdict + reset stamp', async () => {
    await configureLadder();
    await applyServingPlanToProvider(provider());
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 429, providerError: ZAI_1310 });
    expect(await currentLeg()).toBe('direct');
    expect(await quotaOf()).toMatchObject({ status: 429, resetText: '2999-11-19 02:33:09', source: 'built-in chain' });
  });

  it('a plan-only config (nothing to flip to) still records it', async () => {
    await saveServingPlans({ enabled: true, providers: [{ envKey: ENV_KEY as any, enabled: true, planKey: PLAN_KEY }] }, 'admin@test');
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 429, providerError: ZAI_1310 });
    expect(await currentLeg()).toBe('plan');
    expect((await quotaOf())?.resetText).toBe('2999-11-19 02:33:09');
  });

  it('a per-minute rate limit or a 401 is NOT recorded as plan exhaustion', async () => {
    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 429, providerError: 'Rate limit reached for requests' });
    expect(await quotaOf()).toBeNull();
  });

  it('a failed seat test on the plan REGISTRY row records it (the ladder leg is untouched) and returns a hint', async () => {
    await configureLadder();
    const hint = await notePlanRegistryFailure('zai-plan:glm-5.3-flash', { errorStatus: 429, providerError: ZAI_1310 }, 'Model roles test');
    expect(hint).toContain('NO pay-as-you-go failover');
    expect(hint).toContain('built-in "glm-5.3-flash"');
    expect(await currentLeg()).toBe('plan');
    expect((await quotaOf())?.source).toBe('Model roles test — zai-plan:glm-5.3-flash');
    // Not a plan row / not a quota verdict ⇒ nothing.
    expect(await notePlanRegistryFailure('my-ollama:qwen3', { errorStatus: 429, providerError: ZAI_1310 }, 't')).toBeNull();
    expect(await notePlanRegistryFailure('zai-plan:glm-5.3', { errorStatus: 500, providerError: 'boom' }, 't')).toBeNull();
  });

  it('the plan key test: listing green + completion refused for quota ⇒ ok WITH quota; a served completion clears it', async () => {
    await configureLadder();
    const orig = global.fetch;
    global.fetch = jest.fn(async (u: any) => String(u).endsWith('/models')
      ? ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'glm-5.3' }] }), text: async () => '' } as any)
      : ({ ok: false, status: 429, text: async () => ZAI_1310 } as any)) as any;
    try {
      const r = await testServingPlanLeg(ENV_KEY, 'plan');
      expect(r.ok).toBe(true);
      expect(r.quota).toMatchObject({ status: 429, resetText: '2999-11-19 02:33:09', source: 'plan key test' });
      expect(await quotaOf()).not.toBeNull();
      global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'glm-5.3' }] }), text: async () => '' } as any)) as any;
      expect((await testServingPlanLeg(ENV_KEY, 'plan')).quota).toBeUndefined();
      expect(await quotaOf()).toBeNull();
    } finally { global.fetch = orig; }
  });

  it('survives a leg change; cleared by a served plan call and by "switch back to plan"', async () => {
    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 429, providerError: ZAI_1310 });
    expect(await quotaOf()).not.toBeNull(); // written before the flip, kept by it
    await resetServingPlanLeg(ENV_KEY);
    expect(await quotaOf()).toBeNull();
    await notePlanRegistryFailure('zai-plan:glm-5.3', { errorStatus: 429, providerError: ZAI_1310 }, 't');
    await getServingPlansView(); // warm the state cache the usage path reads
    noteServingPlanUsage(ENV_KEY, 'plan', 10);
    await new Promise((r) => setTimeout(r, 20));
    clearServingPlansCache();
    expect(await quotaOf()).toBeNull();
  });

  it('expires at the provider reset stamp, or after 24 h without one', () => {
    const at = new Date().toISOString();
    // 55677384: a PAST-dated stamp now keeps the row for the same 24 h TTL
    // the runtime hold gives it — quotaObservationHoldUntil's own rule (the
    // write path: "a past-dated stamp while still 429ing is not a future
    // expiry either — it keeps the live hold"). The old hand-parse dropped the
    // panel row at once and diverged from the ladder here too.
    expect(planQuotaActive({ at, message: 'x', source: 's', resetText: '2000-01-01 00:00:00' })).toBe(true);
    expect(planQuotaActive({ at, message: 'x', source: 's', resetText: '2999-01-01 00:00:00' })).toBe(true);
    expect(planQuotaActive({ at, message: 'x', source: 's' })).toBe(true);
    expect(planQuotaActive({ at: '2000-01-01T00:00:00Z', message: 'x', source: 's' })).toBe(false);
    expect(planQuotaActive(null)).toBe(false);
  });

  // ── 55677384: the panel verdict IS the runtime hold's own stamp read ────
  it('reads the yearless MM-DD stamp exactly as the runtime hold does (ticket 55677384)', () => {
    // The reviewer probe shape (upstream PR review, 2026-12-03): DashScope's
    // token-plan 429 seen 2026-12-03T18:40:19Z with its reset stamped
    // `12-23 16:00:00 UTC` — yearless. The old hand-parse turned that into
    // `12-23T16:00:00 UTCZ` → Date.parse NaN → the panel verdict fell back to
    // the 24 h sighting TTL and said "recovered" 24 h in, while the runtime
    // (quotaObservationHoldUntil → quotaResetEpochMs, the yearless-aware ONE
    // shared interpretation) held the 7-day window.
    const SEEN = Date.parse('2026-12-03T18:40:19.073Z');
    const obs = { at: new Date(SEEN).toISOString(), message: 'x', source: 's', resetText: '12-23 16:00:00 UTC' };
    expect(planQuotaActive(obs, SEEN)).toBe(true);
    // The reviewer's probe point — seen+29 h: the OLD verdict said inactive
    // (the 24 h TTL had passed) while the runtime still held. Unified: active.
    expect(planQuotaActive(obs, SEEN + 29 * 60 * 60_000)).toBe(true);
    // Deep inside the hold window the panel stays up with the ladder.
    expect(planQuotaActive(obs, SEEN + 6 * 24 * 60 * 60_000)).toBe(true);
    // Dec→Jan rollover: seen Dec 28, reset stamped 01-05 — resolves into the
    // NEXT UTC year, so the panel stays up across the year boundary.
    const dec28 = Date.parse('2026-12-28T12:00:00Z');
    const rollover = { at: new Date(dec28).toISOString(), message: 'x', source: 's', resetText: '01-05 00:00:00 UTC' };
    expect(planQuotaActive(rollover, dec28)).toBe(true);
    // A stamped window within 7 d of the sighting is honored verbatim, and
    // the row expires once that stamp (and the 24 h TTL) has passed.
    const shortObs = { at: new Date(SEEN).toISOString(), message: 'x', source: 's', resetText: '2026-12-05 12:00:00' };
    expect(planQuotaActive(shortObs, SEEN)).toBe(true);
    expect(planQuotaActive(shortObs, Date.parse('2026-12-05T12:00:01Z'))).toBe(false);
  });

  it('the view surfaces the window end the runtime hold itself uses (55677384)', async () => {
    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 429, providerError: ZAI_1310 });
    const q = await quotaOf();
    // holdUntil is the ONE shared interpretation's end: finite, in the
    // future, and never past the 7-day ceiling — the same read the ladder's
    // own hold makes, which is the whole point of the unification.
    expect(Number.isFinite(q?.holdUntil)).toBe(true);
    expect(q!.holdUntil!).toBeGreaterThan(Date.now());
    expect(q!.holdUntil!).toBeLessThanOrEqual(Date.now() + 7 * 24 * 3600_000 + 1000);
  });
});

// ── 14.5 fed575f9: the SHARED cross-process plan-quota latch ───────────────
// notePlanRegistryFailure records a registry-row quota verdict into this
// state row; planRegistryQuotaHoldUntil is the read the coding run path makes
// at run start so a spent plan window ONE process discovered is never
// re-probed by another (log-signal cddb0ebf: 3–5 independent process-local
// breakers each paid their own discovery 429 against the same spent key).
describe('14.5. the shared plan-quota latch (fed575f9): planRegistryQuotaHoldUntil', () => {
  const ZAI_1310 = '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2999-11-19 02:33:09"}}';

  it('null while no verdict holds; a recorded verdict holds until its stamp', async () => {
    await configureLadder();
    expect(await planRegistryQuotaHoldUntil('zai-plan:glm-5.3-flash')).toBeNull();
    // A stamp INSIDE the 7-day cap (a real weekly window): 3 days out, written
    // exactly as the provider writes it (zone-less).
    const stamp = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const zai = `{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at ${stamp}"}}`;
    await notePlanRegistryFailure('zai-plan:glm-5.3-flash', { errorStatus: 429, providerError: zai }, 'coding lead seat (Digby)');
    const until = await planRegistryQuotaHoldUntil('zai-plan:glm-5.3-flash');
    expect(until).not.toBeNull();
    expect(Math.abs(until! - Date.parse(`${stamp.replace(' ', 'T')}Z`))).toBeLessThan(60_000);
    // ANY spec on the same registry label shares the provider's verdict.
    expect(await planRegistryQuotaHoldUntil('zai-plan:glm-5.3')).toBe(until);
    // A stamp BEYOND the cap is capped at now + 7 d (leaf-tested; pinned here
    // through the shared read so the two can never disagree).
    const far = await notePlanRegistryFailure('zai-plan:glm-5.3-flash', { errorStatus: 429, providerError: ZAI_1310 }, 't');
    expect(far).not.toBeNull();
    const capped = await planRegistryQuotaHoldUntil('zai-plan:glm-5.3-flash');
    expect(capped!).toBeLessThanOrEqual(Date.now() + 7 * 24 * 60 * 60_000 + 60_000);
  });

  it('a non-plan spec, a non-registry label, and a bare model id are null — never a hold', async () => {
    await configureLadder();
    await notePlanRegistryFailure('zai-plan:glm-5.3-flash', { errorStatus: 429, providerError: ZAI_1310 }, 't');
    expect(await planRegistryQuotaHoldUntil('my-ollama:qwen3')).toBeNull(); // not a plan registry row
    expect(await planRegistryQuotaHoldUntil('glm-5.3')).toBeNull(); // built-in: no ':'
    expect(await planRegistryQuotaHoldUntil(undefined)).toBeNull();
    expect(await planRegistryQuotaHoldUntil('zai-plan-unknown:never-registered')).toBeNull();
  });

  it('a served plan call / "switch back to plan" clears the latch (the operator and the provider outrank the verdict)', async () => {
    await configureLadder();
    await notePlanRegistryFailure('zai-plan:glm-5.3-flash', { errorStatus: 429, providerError: ZAI_1310 }, 't');
    expect(await planRegistryQuotaHoldUntil('zai-plan:glm-5.3-flash')).not.toBeNull();
    await resetServingPlanLeg(ENV_KEY);
    expect(await planRegistryQuotaHoldUntil('zai-plan:glm-5.3-flash')).toBeNull();
  });
});

// 2026-11-17 (ticket 80b51e0b, post-deploy read): 64 coding turns failed with
// the plan-quota 429 in three hours AFTER the classifier fix shipped; every
// one fell through to another model and the leg never flipped.
describe('15. the retry lane reads the FAILED PROVIDER, not a per-provider side-map', () => {
  const ZAI_1310 = 'Weekly/Monthly Limit Exhausted. Your limit will reset at 2999-11-19 02:33:09';
  const { recordLoopMetric } = jest.requireMock('../../digby/platform/loop-metrics.service') as { recordLoopMetric: jest.Mock };
  beforeEach(() => { clearRetrySkipNotes(); recordLoopMetric.mockClear(); });

  it('DISCRIMINATOR: another resolution of the same provider landing on direct no longer blocks the flip', async () => {
    // The plan serves glm-5.3 only; glm-5.3-flash resolves straight to direct.
    await configureLadder({ planModels: { 'glm-5.3': 'glm-5.3' } });
    const onPlan = await applyServingPlanToProvider(provider());
    expect(onPlan.apiKey).toBe(PLAN_KEY);
    // …a helper / vision call for another model resolves the SAME provider to direct (fresh side-map entry).
    const other = await applyServingPlanToProvider({ ...provider(), model: 'glm-5.3-flash' });
    expect(other.apiKey).toBe(DIRECT_KEY);
    expect(lastServingPlanResolution(ENV_KEY)?.leg).toBe('direct');
    // The lane's turn then fails ON THE PLAN KEY with the quota verdict: it must retry on direct and flip.
    const retry = await servingPlanRetryProvider(onPlan, { errorStatus: 429, providerError: ZAI_1310 });
    expect(retry).toMatchObject({ apiKey: DIRECT_KEY, url: 'https://api.z.ai/api/paas/v4/chat/completions', model: 'glm-5.3' });
    expect(await currentLeg()).toBe('direct');
  });

  it('a quota rejection on the DIRECT key is not retried, and the reason is recorded once', async () => {
    await configureLadder();
    const onDirect = { ...provider(), apiKey: DIRECT_KEY };
    expect(await servingPlanRetryProvider(onDirect, { errorStatus: 429, providerError: ZAI_1310 })).toBeNull();
    expect(await servingPlanRetryProvider(onDirect, { errorStatus: 429, providerError: ZAI_1310 })).toBeNull();
    const skips = recordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => String(r?.meta?.reason).startsWith('retry_skipped:'));
    expect(skips).toHaveLength(1);
    expect(skips[0].meta).toMatchObject({ provider: ENV_KEY, from: 'direct', to: 'direct', reason: 'retry_skipped:direct_leg_failed', httpStatus: 429 });
  });

  it('ONE key stored for both legs: a turn on the plan ENDPOINT still moves to the direct endpoint', async () => {
    await saveServingPlans({ enabled: true, providers: [{ envKey: ENV_KEY as any, enabled: true, planKey: PLAN_KEY, directKey: PLAN_KEY }] }, 'admin@test');
    const onPlan = await applyServingPlanToProvider(provider());
    expect(onPlan.url).toBe('https://api.z.ai/api/coding/paas/v4/chat/completions');
    const retry = await servingPlanRetryProvider(onPlan, { errorStatus: 429, providerError: ZAI_1310 });
    expect(retry).toMatchObject({ apiKey: PLAN_KEY, url: 'https://api.z.ai/api/paas/v4/chat/completions' });
  });

  it('a plan-only config records the provider verdict and the reason instead of standing silent', async () => {
    await saveServingPlans({ enabled: true, providers: [{ envKey: ENV_KEY as any, enabled: true, planKey: PLAN_KEY }] }, 'admin@test');
    const onPlan = await applyServingPlanToProvider(provider());
    expect(await servingPlanRetryProvider(onPlan, { errorStatus: 429, providerError: ZAI_1310 })).toBeNull();
    const view = await getServingPlansView();
    expect(view.providers.find((p) => p.envKey === ENV_KEY)!.planQuota?.resetText).toBe('2999-11-19 02:33:09');
    expect(recordLoopMetric.mock.calls.map((c) => c[0]).some((r) => r?.meta?.reason === 'retry_skipped:no_direct_key')).toBe(true);
  });
});

// 2026-12-03: a single 00:17Z 429 on built-in glm-5.3 used to leave the
// built-in ladder pinned on pay-as-you-go until the next UTC midnight (23h43m)
// even after Z.AI's rolling 5h window reset. Mirror reprobePlanRow's 30-min
// background re-probe so rolling intra-day windows revert automatically.
describe('16. built-in ladder 30-min auto-reprobe (intra-day recovery)', () => {
  const { recordLoopMetric } = jest.requireMock('../../digby/platform/loop-metrics.service') as { recordLoopMetric: jest.Mock };
  const origFetch = global.fetch;

  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };

  afterEach(() => {
    global.fetch = origFetch;
    jest.useRealTimers();
  });

  beforeEach(() => {
    recordLoopMetric.mockClear();
  });

  it('reprobeBuiltInPlanLeg served ⇒ flips direct→plan, clears planQuota, emits builtin_plan_reprobe_served', async () => {
    const calls: Array<{ url: string; auth: string | undefined; body: any }> = [];
    global.fetch = jest.fn(async (u: any, init?: any) => {
      calls.push({ url: String(u), auth: init?.headers?.Authorization, body: init?.body ? JSON.parse(init.body) : undefined });
      return { ok: true, status: 200, text: async () => '' } as any;
    }) as any;

    await configureLadder();
    const stamp = new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
    await noteServingPlanFailure(ENV_KEY, {
      errorStatus: 429,
      providerError: `{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at ${stamp}"}}`,
    });
    expect(await currentLeg()).toBe('direct');
    expect((await getServingPlansView()).providers.find((p) => p.envKey === ENV_KEY)!.planQuota).not.toBeNull();

    expect(await reprobeBuiltInPlanLeg(ENV_KEY)).toBe('served');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://api.z.ai/api/coding/paas/v4/chat/completions',
      auth: `Bearer ${PLAN_KEY}`,
      body: { model: 'glm-5.3', max_tokens: 1 },
    });
    expect(await currentLeg()).toBe('plan');
    expect((await getServingPlansView()).providers.find((p) => p.envKey === ENV_KEY)!.planQuota).toBeNull();
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(PLAN_KEY);
    expect(recordLoopMetric.mock.calls.map((c) => c[0]).some((r) => r?.meta?.reason === 'builtin_plan_reprobe_served')).toBe(true);
  });

  it('reprobeBuiltInPlanLeg quota refusal keeps direct; 5xx/already-on-plan/disabled are no-ops', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: false,
      status: 429,
      text: async () => '{"error":{"message":"You have exceeded your current quota"}}',
    }));
    global.fetch = fetchMock as any;

    await configureLadder();
    // Already on plan → zero network calls.
    expect(await reprobeBuiltInPlanLeg(ENV_KEY)).toBe('unknown');
    expect(fetchMock).not.toHaveBeenCalled();

    await noteServingPlanFailure(ENV_KEY, { errorStatus: 429, providerError: 'quota exceeded' });
    expect(await reprobeBuiltInPlanLeg(ENV_KEY)).toBe('spent');
    expect(await currentLeg()).toBe('direct');

    // Transient 500 → unknown, stays direct.
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'upstream error' });
    expect(await reprobeBuiltInPlanLeg(ENV_KEY)).toBe('unknown');
    expect(await currentLeg()).toBe('direct');

    // Disabled → unknown, zero network calls.
    fetchMock.mockClear();
    process.env.SERVING_PLANS_DISABLED = '1';
    expect(await reprobeBuiltInPlanLeg(ENV_KEY)).toBe('unknown');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('applyServingPlanToProvider schedules a background re-probe after 30 min on the SAME UTC day and reverts automatically', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-03T00:17:00Z'));

    const fetchMock = jest.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    global.fetch = fetchMock as any;

    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 429, providerError: 'quota exceeded' });
    expect(await currentLeg()).toBe('direct');

    // 13 min after flip: still inside the 30-min cooldown → direct key, ZERO probes.
    jest.setSystemTime(new Date('2026-12-03T00:30:00Z'));
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(DIRECT_KEY);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();

    // 31 min after flip (same UTC day!): returns direct immediately AND fires 1 background probe.
    jest.setSystemTime(new Date('2026-12-03T00:48:00Z'));
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(DIRECT_KEY);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Probe succeeded → leg reverted to plan; next turn uses the prepaid plan key!
    expect(await currentLeg()).toBe('plan');
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(PLAN_KEY);
  });

  it('throttles repeated background re-probes to at most once per 30 min when the plan stays spent', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-03T00:17:00Z'));

    const fetchMock = jest.fn(async () => ({
      ok: false,
      status: 429,
      text: async () => '{"error":{"message":"quota exceeded"}}',
    }));
    global.fetch = fetchMock as any;

    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 429, providerError: 'quota exceeded' });

    // 31 min later → 1 probe (still spent).
    jest.setSystemTime(new Date('2026-12-03T00:48:00Z'));
    await applyServingPlanToProvider(provider());
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 5 min later → throttled, no probe storm.
    jest.setSystemTime(new Date('2026-12-03T00:53:00Z'));
    await applyServingPlanToProvider(provider());
    await applyServingPlanToProvider(provider());
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Another 30 min later → 2nd probe fires and succeeds.
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' });
    jest.setSystemTime(new Date('2026-12-03T01:19:00Z'));
    await applyServingPlanToProvider(provider());
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await currentLeg()).toBe('plan');
  });

  it('a fresh process seeing a >=30-min-old same-day flip probes once immediately instead of waiting another 30 min', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-03T00:17:00Z'));

    const fetchMock = jest.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    global.fetch = fetchMock as any;

    await configureLadder();
    await noteServingPlanFailure(ENV_KEY, { errorStatus: 429, providerError: 'quota exceeded' });

    // Simulate a fresh worker process starting 45 min later (same UTC day).
    clearServingPlansCache();
    jest.setSystemTime(new Date('2026-12-03T01:02:00Z'));
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(DIRECT_KEY);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await currentLeg()).toBe('plan');
  });

  it('soft threshold preference (non-persisted direct) never schedules a plan re-probe', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-03T01:00:00Z'));

    const fetchMock = jest.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    global.fetch = fetchMock as any;

    await configureLadder({ thresholds: { rpd: 1 } });
    // Seed today's counter >= rpd without flipping the persisted leg.
    store['instance:model-roles/serving-plans-state'] = {
      providers: { [ENV_KEY]: { leg: 'plan', counters: { '2026-12-03': { requests: 5, tokens: 0 } } } },
    };
    clearServingPlansCache();

    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(DIRECT_KEY);
    jest.setSystemTime(new Date('2026-12-03T02:00:00Z'));
    expect((await applyServingPlanToProvider(provider())).apiKey).toBe(DIRECT_KEY);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
