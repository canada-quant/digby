/**
 * cac38620 (2026-12-07) — serving-plan failover correctness battery.
 *
 * The ticket's acceptance criteria, pinned against the in-memory store mock
 * (serving-plans.service.test.ts pattern):
 *
 *  (a) a parsed multi-day / monthly 429 reset stamp (DashScope yearless
 *      "MM-DD HH:MM:SS UTC", Z.AI "YYYY-MM-DD HH:MM:SS") HOLDS the direct
 *      leg past the UTC-day rollover of flippedAt — no premature
 *      window_rollover_revert; the revert still fires once the hold lapses.
 *  (b) a built-in (env-keyed) provider's plan-window quota verdict flips the
 *      ladder plan→direct and the NEXT resolution serves the pay-as-you-go
 *      key (the kids path re-discovered the spent plan on every call).
 *  (c) the plan leg only re-points models it actually serves: built-in
 *      qwen3.6-27b / qwen3.6-flash are NOT in the DashScope plan catalog and
 *      resolve straight to the PAYG leg (prod: 404 "Model not exist." /
 *      token-plan 429) — a configured planModels map still wins.
 *  (d) per-leg request/token counters land in the state row and the view
 *      emits today.plan/direct; a seat pinned by model AND fallback to the
 *      same vendor counts ONCE.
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

// seatsPinnedToPlanRows resolves seat pins through the model-roles module —
// a deterministic mock (NOT the prisma-backed real one) pins one seat twice
// to the same vendor's plan rows, the exact prod shape the ticket reported
// (Project Supervisor: model AND fallback both dashscope-plan).
jest.mock('./model-roles.service', () => ({
  MODEL_ROLES: [
    { key: 'project_supervisor', persona: 'Project Supervisor' },
    { key: 'fleet_supervisor', persona: 'Fleet Supervisor' },
  ],
  getModelRoleConfig: jest.fn(async () => ({
    overrides: { project_supervisor: 'dashscope-plan:qwen3.6-plus' },
    fallbacks: { project_supervisor: 'dashscope-plan:qwen3.5-plus' },
  })),
}));

import {
  applyServingPlanToProvider,
  saveServingPlans,
  getServingPlansView,
  noteServingPlanFailure,
  noteServingPlanRequest,
  noteServingPlanUsage,
  clearServingPlansCache,
  clearLastResolutions,
  clearPlanModelMisses,
} from './serving-plans.service';

const ZAI = 'ZAI_API_KEY';
const DASHSCOPE = 'DASHSCOPE_API_KEY';

// gitleaks-safe fixtures (serving-plans.service.test.ts MINOR-5 idiom):
// runtime-joined so no token-shaped literal sits in the tree.
const PLAN_KEY = (vendor: string) => ['sk-plan', vendor, '0123456789abcdef'].join('-');
const DIRECT_KEY = (vendor: string) => ['sk-direct', vendor, 'fedcba9876543210'].join('-');

const zaiProvider = (model = 'glm-5.3', apiKey = 'env-key-original') =>
  ({ apiKey, envKey: ZAI, label: 'Z.AI (GLM)', url: 'https://api.z.ai/api/paas/v4/chat/completions', model }) as any;
const dashscopeProvider = (model: string, apiKey = 'env-key-original') =>
  ({ apiKey, envKey: DASHSCOPE, label: 'DashScope (Qwen)', url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions', model }) as any;

async function configureLadder(envKey: string, over: Record<string, unknown> = {}) {
  await saveServingPlans({
    enabled: true,
    providers: [{
      envKey: envKey as any,
      enabled: true,
      planKey: PLAN_KEY(envKey),
      directKey: DIRECT_KEY(envKey),
      ...(over as any),
    }],
  }, 'admin@test');
}

async function currentLeg(envKey: string): Promise<'plan' | 'direct' | null> {
  const view = await getServingPlansView();
  return view.providers.find((p) => p.envKey === envKey)?.leg ?? null;
}

/** Backdate the state row's flippedAt (the lazy-revert reads its UTC day). */
function backdateFlip(envKey: string, ms: number) {
  const st = store['instance:model-roles/serving-plans-state'];
  st.providers[envKey].flippedAt = new Date(Date.now() - ms).toISOString();
}

/** The provider's 429 body, DashScope token-plan (1-MONTH) wording, with a
 * yearless reset stamp — the exact prod shape from the ticket. */
function dashscopeTokenPlan429(resetInDays: number): string {
  const d = new Date(Date.now() + resetInDays * 86400_000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `{"error":{"message":"Your token-plan 1-month quota has been exhausted. The quota will reset at ${mm}-${dd} 16:00:00 UTC.","type":"insufficient_quota"}}`;
}

/** The provider's 429 body, Z.AI weekly wording (code 1310), with a
 * YYYY-MM-DD reset stamp — the exact prod shape from the ticket. */
function zaiWeekly429(resetInDays: number): string {
  const d = new Date(Date.now() + resetInDays * 86400_000);
  const iso = d.toISOString().slice(0, 19);
  return `{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at ${iso}"}}`;
}

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  clearServingPlansCache();
  clearLastResolutions();
  clearPlanModelMisses();
  delete process.env.SERVING_PLANS_DISABLED;
});

// (a) — the lazy revert must honor the provider's OWN reset stamp.
describe('cac38620 (a): window_rollover_revert honors the provider reset stamp', () => {
  it('a Z.AI weekly stamp (YYYY-MM-DD) holds direct past the UTC-day flip', async () => {
    await configureLadder(ZAI);
    await applyServingPlanToProvider(zaiProvider()); // plan leg live
    await noteServingPlanFailure(ZAI, { errorStatus: 429, providerError: zaiWeekly429(3) });
    expect(await currentLeg(ZAI)).toBe('direct');
    // The flip predates TODAY (prod: revert fired at the first resolve after
    // midnight, 1.2 s before quota_rejection flipped it back).
    backdateFlip(ZAI, 48 * 3600_000);
    clearServingPlansCache();
    const out = await applyServingPlanToProvider(zaiProvider());
    expect(out.apiKey).toBe(DIRECT_KEY(ZAI)); // HELD — no premature revert
    expect(await currentLeg(ZAI)).toBe('direct');
  });

  it('a DashScope 1-month stamp (yearless MM-DD) holds direct past the UTC-day flip', async () => {
    await configureLadder(DASHSCOPE);
    await applyServingPlanToProvider(dashscopeProvider('qwen3.6-plus')); // catalog model on the plan leg
    await noteServingPlanFailure(DASHSCOPE, { errorStatus: 429, providerError: dashscopeTokenPlan429(5) });
    expect(await currentLeg(DASHSCOPE)).toBe('direct');
    backdateFlip(DASHSCOPE, 48 * 3600_000);
    clearServingPlansCache();
    const out = await applyServingPlanToProvider(dashscopeProvider('qwen3.6-plus'));
    expect(out.apiKey).toBe(DIRECT_KEY(DASHSCOPE)); // HELD — the plan window is 1 month, not 1 day
    expect(await currentLeg(DASHSCOPE)).toBe('direct');
  });

  it('once the hold lapses (no reset, seen >24h ago) the revert fires as before', async () => {
    await configureLadder(ZAI);
    await applyServingPlanToProvider(zaiProvider());
    await noteServingPlanFailure(ZAI, { errorStatus: 429, providerError: 'You have exceeded your current quota' });
    expect(await currentLeg(ZAI)).toBe('direct');
    // Backdate BOTH the flip AND the observation: the 24h no-stamp TTL has
    // lapsed, so the next resolve probes the plan again (the designed path).
    backdateFlip(ZAI, 48 * 3600_000);
    const st = store['instance:model-roles/serving-plans-state'];
    st.providers[ZAI].planQuota.at = new Date(Date.now() - 25 * 3600_000).toISOString();
    clearServingPlansCache();
    const out = await applyServingPlanToProvider(zaiProvider());
    expect(out.apiKey).toBe(PLAN_KEY(ZAI)); // reverted — the quota window rolled
    expect(await currentLeg(ZAI)).toBe('plan');
  });

  it('the panel view agrees with the runtime: leg reads direct while the hold is live', async () => {
    await configureLadder(ZAI);
    await applyServingPlanToProvider(zaiProvider());
    await noteServingPlanFailure(ZAI, { errorStatus: 429, providerError: zaiWeekly429(3) });
    backdateFlip(ZAI, 48 * 3600_000);
    clearServingPlansCache();
    const view = await getServingPlansView();
    const p = view.providers.find((x) => x.envKey === ZAI)!;
    expect(p.leg).toBe('direct'); // not "plan" beside a runtime serving direct
    expect(p.planQuota?.holdUntil).not.toBeNull();
  });
});

// (b) — the built-in (env-keyed) quota verdict flips the ladder; the next
// resolution of ANY seat on the provider serves the pay-as-you-go key.
describe('cac38620 (b): a built-in plan-window 429 flips plan→direct for every seat', () => {
  it('the DashScope token-plan verdict flips the leg and the next resolution serves PAYG', async () => {
    await configureLadder(DASHSCOPE);
    await applyServingPlanToProvider(dashscopeProvider('qwen3.6-plus')); // plan leg live
    // The kids seat's failing call (prod: two qwen3.6-flash 429s, leg never flipped).
    await noteServingPlanFailure(DASHSCOPE, { errorStatus: 429, providerError: dashscopeTokenPlan429(16) });
    expect(await currentLeg(DASHSCOPE)).toBe('direct');
    const out = await applyServingPlanToProvider(dashscopeProvider('qwen3.6-plus'));
    expect(out.apiKey).toBe(DIRECT_KEY(DASHSCOPE));
    expect(out.model).toBe('qwen3.6-plus'); // same model — only the key changed
  });
});

// (c) — the plan leg only re-points models it serves.
describe('cac38620 (c): non-catalog built-ins resolve straight to the PAYG leg (no 404)', () => {
  it('built-in qwen3.6-27b serves on the direct key at the provider\'s OWN (intl) URL', async () => {
    await configureLadder(DASHSCOPE);
    const p = dashscopeProvider('qwen3.6-27b');
    const out = await applyServingPlanToProvider(p);
    expect(out.apiKey).toBe(DIRECT_KEY(DASHSCOPE)); // never the plan key
    expect(out.url).toBe(p.url); // dashscope-intl — the plan URL would 404 "Model not exist."
    expect((out as any).servingPlanOrig).toBeUndefined(); // not re-pointed
  });

  it('built-in qwen3.6-flash (the Digby Kids default) serves on the direct key too', async () => {
    await configureLadder(DASHSCOPE);
    const p = dashscopeProvider('qwen3.6-flash');
    const out = await applyServingPlanToProvider(p);
    expect(out.apiKey).toBe(DIRECT_KEY(DASHSCOPE));
    expect(out.url).toBe(p.url);
  });

  it('a catalog model (qwen3.6-plus) still serves the plan leg — the allow-list does not over-widen', async () => {
    await configureLadder(DASHSCOPE);
    const out = await applyServingPlanToProvider(dashscopeProvider('qwen3.6-plus'));
    expect(out.apiKey).toBe(PLAN_KEY(DASHSCOPE));
    expect(out.url).not.toBe(dashscopeProvider('qwen3.6-plus').url); // re-pointed at the plan base
  });

  it('a configured planModels map still wins over the default catalog', async () => {
    await configureLadder(DASHSCOPE, { planModels: { 'qwen3.6-27b': 'qwen3.6-plus' } });
    const out = await applyServingPlanToProvider(dashscopeProvider('qwen3.6-27b'));
    expect(out.apiKey).toBe(PLAN_KEY(DASHSCOPE)); // the explicit map remaps and serves the plan
    expect(out.model).toBe('qwen3.6-plus');
  });

  it('with NO direct key, a non-catalog model stays on the env built-in (unchanged resolution)', async () => {
    await saveServingPlans({ enabled: true, providers: [{ envKey: DASHSCOPE as any, enabled: true, planKey: PLAN_KEY(DASHSCOPE) }] }, 'admin@test');
    const p = dashscopeProvider('qwen3.6-27b');
    const out = await applyServingPlanToProvider(p);
    expect(out.apiKey).toBe('env-key-original'); // nothing to fail over TO — the env key stands
  });

  it('review cac38620: a PERSISTED plan-catalog snapshot is the allow-list — a Z.AI plan-served model (glm-5.3-flash, 13 live ids) KEEPS the plan leg', async () => {
    await configureLadder(ZAI);
    // The persisted catalog snapshot Register / the plan-leg test writes
    // (serving-plans-catalogs row) — Z.AI's live coding-plan listing. The
    // 2-id PLAN_BUILTIN_MODEL_IDS hint must NOT demote plan-served models
    // to pay-as-you-go when it exists.
    store['instance:model-roles/serving-plans-catalogs'] = {
      providers: {
        ZAI_API_KEY: { models: ['glm-5.3', 'glm-5.3-flash', 'glm-5.4', 'glm-5.4-flash', 'glm-5.5', 'kimi-k2.6', 'deepseek-v3.2', 'qwen3.6-max', 'qwen3.6-flash', 'qwen3.6-plus', 'glm-5.3-max', 'glm-5.3v', 'kimi-k3'], listedAt: new Date().toISOString(), baseUrl: 'https://api.z.ai/api/coding/paas/v4' },
      },
    };
    const out = await applyServingPlanToProvider(zaiProvider('glm-5.3-flash'));
    expect(out.apiKey).toBe(PLAN_KEY(ZAI)); // plan leg — NOT silently rerouted to PAYG
    // and a model even the 13-id live catalog does not serve still goes PAYG
    const out2 = await applyServingPlanToProvider(zaiProvider('glm-5.3-flash-9999'));
    expect(out2.apiKey).toBe(DIRECT_KEY(ZAI));
  });

  it('with NO snapshot and NO map, the default hint is the last resort (conservative: cost, never availability)', async () => {
    await configureLadder(ZAI);
    // glm-5.3-flash is NOT in ZAI's 2-id hint — the hint sends it PAYG
    // (cost-only; Register/plan-leg test writes the snapshot that widens
    // the allow-list back to the live catalog).
    const out = await applyServingPlanToProvider(zaiProvider('glm-5.3-flash'));
    expect(out.apiKey).toBe(DIRECT_KEY(ZAI));
    // the hint's own ids still serve the plan leg
    const out2 = await applyServingPlanToProvider(zaiProvider('glm-5.3'));
    expect(out2.apiKey).toBe(PLAN_KEY(ZAI));
  });

  it('a DashScope snapshot listing the six plan ids behaves the same as the hint', async () => {
    await configureLadder(DASHSCOPE);
    store['instance:model-roles/serving-plans-catalogs'] = {
      providers: {
        DASHSCOPE_API_KEY: { models: ['kimi-k2.5', 'qwen3.5-plus', 'glm-5', 'MiniMax-M2.5', 'qwen3.6-plus', 'qwen3.7-plus'], listedAt: new Date().toISOString(), baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1' },
      },
    };
    const out = await applyServingPlanToProvider(dashscopeProvider('qwen3.6-27b'));
    expect(out.apiKey).toBe(DIRECT_KEY(DASHSCOPE)); // live catalog: not plan-served → PAYG
    const out2 = await applyServingPlanToProvider(dashscopeProvider('qwen3.6-plus'));
    expect(out2.apiKey).toBe(PLAN_KEY(DASHSCOPE)); // plan-served → plan leg
  });
});

// (d) — per-leg counters + deduplicated concentration seats.
describe('cac38620 (d): per-leg request counters and deduped pinned seats', () => {
  it('requests/tokens land in the per-leg split and the view emits today.plan/direct', async () => {
    await configureLadder(ZAI);
    await applyServingPlanToProvider(zaiProvider()); // plan leg resolution
    noteServingPlanRequest(ZAI, 'plan');
    noteServingPlanUsage(ZAI, 'plan', 10);
    await new Promise((r) => setTimeout(r, 20));
    const st = store['instance:model-roles/serving-plans-state'];
    const today = new Date().toISOString().slice(0, 10);
    expect(st.providers[ZAI].counters[today].requests).toBe(1); // flat total (soft thresholds)
    expect(st.providers[ZAI].counters[today].legs.plan).toMatchObject({ requests: 1, tokens: 10 });
    expect(st.providers[ZAI].counters[today].legs.direct).toBeUndefined();
    // the direct leg counts separately after a flip (re-read the row: the
    // flip's writeLegState REPLACES the store row — storePut deep-copies)
    await noteServingPlanFailure(ZAI, { errorStatus: 429, providerError: zaiWeekly429(3) });
    noteServingPlanRequest(ZAI, 'direct');
    await new Promise((r) => setTimeout(r, 20));
    expect(store['instance:model-roles/serving-plans-state'].providers[ZAI].counters[today].legs.direct.requests).toBe(1);
    // the view emits the split the provider watch reads (was flat-only ⇒ 0)
    clearServingPlansCache();
    const view = await getServingPlansView();
    const p = view.providers.find((x) => x.envKey === ZAI)!;
    expect(p.today).toMatchObject({ requests: 2, tokens: 10 });
    expect(p.today!.plan).toMatchObject({ requests: 1, tokens: 10 });
    expect(p.today!.direct).toMatchObject({ requests: 1, tokens: 0 });
  });

  it('a seat pinned by model AND fallback to the same vendor counts ONCE (slot: model wins)', async () => {
    const view = await getServingPlansView();
    const p = view.providers.find((x) => x.envKey === DASHSCOPE)!;
    const seats = p.pinnedSeats.filter((s) => s.seat === 'Project Supervisor');
    expect(seats).toHaveLength(1);
    expect(seats[0].slot).toBe('model');
    expect(seats[0].spec).toBe('dashscope-plan:qwen3.6-plus');
  });
});
