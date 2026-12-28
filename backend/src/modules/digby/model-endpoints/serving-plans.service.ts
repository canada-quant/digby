/**
 * AI SERVING PLANS (ticket 255b8910, owner directive 2026-11-12 — the lab
 * power event that killed llm.example.test): per-provider dual-credential quota
 * ladder, IN-BACKEND, zero lab dependency.
 *
 * What the owner asked for, and how this module maps to it:
 *   "build a CLOUD-HOSTED LiteLLM-equivalent as a first-class platform service,
 *    and productize the quota-ladder routing logic the lab LiteLLM used"
 *
 * The ladder logic ships INSIDE the backend + worker containers (the cloud
 * stack), not as a separate container: stock LiteLLM fails over on 429/5xx but
 * PASSES quota-worded 403s straight through (provider-quota.ts documents the
 * 2026-09-29 incident: 148 rejections, 100 needless shrinks, 48 runs given up)
 * — deploying another stock LiteLLM would reproduce the exact defect class
 * this ticket exists to fix. We already own the missing classifier
 * (isProviderQuotaRejection). A second gateway would also be a new SPOF (the
 * current one is mid 1033/530-storm), would keep keys in its own DB outside
 * our AES-256-GCM credential store, and box C reachability + compose env
 * plumbing would fan out across four files — this repo's #1 recurring defect
 * class. Self-hosters who specifically want LiteLLM get an OPT-IN compose
 * profile (docker-compose.selfhost.yml `llm-router`, pinned image) to run or
 * point at their own; production never depends on it.
 *
 * CONTRACT (owner wording "serve each seat from the plan key first while
 * inside the plan's quota … fall over to the direct API key for the SAME
 * model; auto-revert to the plan key when the quota resets; the existing
 * built-in direct-provider chains remain the final safety net beneath both"):
 *
 *   storage   ['instance','model-roles'] / 'serving-plans'
 *             = { enabled, providers: { [envKey]: { enabled, planKeyEnc,
 *               directKeyEnc, thresholds {rpm, rpd, tpd} } }, updatedAt,
 *               updatedBy } — the model-roles namespace, its own key (the
 *               same deliberate-namespace rule as ghost-endpoint /
 *               reflection-council). Keys AES-256-GCM at rest, the SAME
 *               scheme as model_endpoints.apiKeyEnc (credentials.service).
 *             ['instance','model-roles'] / 'serving-plans-state'
 *             = { providers: { [envKey]: { leg, flippedAt, flippedReason,
 *               counters: { [YYYY-MM-DD]: { requests, tokens } } } } }
 *             30 s config cache / 5 s state cache, both fail-open.
 *   resolve   every provider the built-in table serves (matched by its
 *             envKey — MOONSHOT_API_KEY, DASHSCOPE_API_KEY, ZAI_API_KEY,
 *             DEEPSEEK_API_KEY) is re-keyed: the plan key while the stored
 *             leg is 'plan', the direct key once the leg is 'direct'.
 *   flip      AUTHORITATIVE, rare, persisted: a classified quota rejection
 *             (402/403/429 + quota wording), a 401 on the plan leg, or a
 *             billing-worded rejection flips plan→direct — the provider's
 *             own answer is exact and self-correcting. NOT a bare 5xx (a
 *             second key on the same vendor buys nothing). Idempotent: two
 *             boxes flipping simultaneously write the same value.
 *   thresholds SOFT, NEVER persisted: rpm is a per-minute in-process counter;
 *             rpd/tpd read the state row's today counters (5 s cache). Over
 *             threshold ⇒ the resolution PREFERS direct for that call only —
 *             no DB write, no stranding; when the minute/day rolls the plan
 *             leg resumes by construction.
 *   revert    PERIODIC RE-PROBE + LAZY ROLLOVER: while the stored leg is
 *             'direct', one background one-token probe per provider per 30 min
 *             asks the plan endpoint whether its quota is usable again
 *             (served ⇒ flip back to 'plan' and clear any recorded plan quota
 *             hold — rolling intra-day windows like Z.AI's 5 h limit recover
 *             within 30 min instead of staying pinned on pay-as-you-go until
 *             UTC midnight). As a safety net, a direct flip that predates the
 *             current UTC day also lazily reverts to 'plan' on the next
 *             resolve and drops pre-today counter buckets.
 *   fail-open EVERYWHERE a read can fail (unreadable row, kill switch,
 *             decrypt failure — a JWT_SECRET rotation orphans the stored
 *             ciphertext): the leg is treated as unconfigured, the env
 *             built-in key stands, one warn, surfaced in the status route.
 *             A misbehaving ladder must never make a seat "not servable".
 *
 * Dark-ship: with no config row (or SERVING_PLANS_DISABLED=1),
 * applyServingPlanToProvider() returns the provider UNCHANGED — byte-identical
 * resolution; the fleet keeps its env keys until an operator configures the
 * ladder in Account → Admin → Endpoints → AI serving plans.
 *
 * Counters: requests counted per resolution (pre-call — servability probes
 * over-count slightly, accepted: thresholds are advisory); tokens counted
 * post-response from the stream's usage block. Increments go through
 * storeIncrementJsonPath (atomic, nested-path) — the request path NEVER
 * whole-row storePuts the state row, so a concurrent leg flip is never
 * clobbered (the documented context-store race class).
 */

import logger from '../../../utils/logger';
import { storeGet, storePut, storeIncrementJsonPath } from '../memory/context-store';
import { encryptValue, decryptValue } from '../coding/credentials.service';
import { recordLoopMetric } from '../platform/loop-metrics.service';
import { LOOP_METRIC_KINDS } from '../platform/loop-metric-kinds';
import { isProviderQuotaRejection, isProviderPlanWindowQuota, parseQuotaResetText, LEAD_BILLING_RE, quotaObservationHoldUntil, quotaResetEpochMs } from '../coding/provider-quota';
import { registerServingPlansHooks, servingPlanRowDirectLatched, type ServingPlansHooks } from '../coding/serving-plans-hook';
import { providerAuthHeaders, redactProviderKeys } from '../coding/provider-key-pool';

/** decryptValue THROWS on undecryptable input (wrong key / garbage ciphertext)
 * — it does not return null. Every read here must be fail-open, so this
 * wrapper converts the throw into a null. */
function safeDecrypt(enc: string | undefined): string | null {
  if (!enc) return null;
  try {
    const v = decryptValue(enc);
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

const STORE_NS = ['instance', 'model-roles'];
const CONFIG_KEY = 'serving-plans';
const STATE_KEY = 'serving-plans-state';
const CONFIG_CACHE_TTL_MS = 30_000;
const STATE_CACHE_TTL_MS = 5_000;

// The env-key vocabulary lives in the ZERO-DEP LEAF (serving-plans-hook.ts)
// so the validation file can import it without dragging this service (and
// its config/env import chain) into light-mocked test suites. Re-exported
// here for the existing call sites.
export { PLAN_PROVIDER_ENV_KEYS } from '../coding/serving-plans-hook';
import { PLAN_PROVIDER_ENV_KEYS, type PlanProviderEnvKey } from '../coding/serving-plans-hook';

/** Human labels the admin UI shows next to each env key. */
export const PLAN_PROVIDER_LABELS: Record<PlanProviderEnvKey, string> = {
  MOONSHOT_API_KEY: 'Moonshot (Kimi — chat lead, supervisor seats)',
  DASHSCOPE_API_KEY: 'Alibaba / DashScope (Qwen — helper, kids, utility safety net)',
  ZAI_API_KEY: 'Z.AI (GLM — coding default, vision seats)',
  DEEPSEEK_API_KEY: 'DeepSeek (DeepSeek V4.1 Flash — ensemble + DeepSeek seats)',
};

/** ── PLAN-LEG ENDPOINT (fix 2026-11-14) ───────────────────────────────────
 * A coding-plan key is NOT a second key on the pay-as-you-go endpoint: every
 * vendor serves its plan from a SEPARATE base URL and rejects the plan key on
 * the general one with a 401 (the incident: a DashScope `sk-sp-…` plan key
 * probed against dashscope-intl/compatible-mode ⇒ "Incorrect API key
 * provided"). So the plan leg carries its own base URL (admin-editable; these
 * are the vendors' documented international defaults) and, where the plan
 * names its models differently, a model map. DeepSeek sells no coding plan —
 * no default; its plan leg stays on the direct URL unless the admin sets one. */
export const PLAN_DEFAULT_BASE_URLS: Partial<Record<PlanProviderEnvKey, string>> = {
  MOONSHOT_API_KEY: 'https://api.kimi.com/coding/v1',
  DASHSCOPE_API_KEY: 'https://coding-intl.dashscope.aliyuncs.com/v1',
  ZAI_API_KEY: 'https://api.z.ai/api/coding/paas/v4',
};

/** ── A vendor's OTHER plan products (2026-11-25) ──────────────────────────
 * Alibaba sells two plans whose keys look the same (`sk-sp-…`) and are served
 * from different hosts: the Coding Plan (the default above) and the Model
 * Studio TOKEN PLAN. Prod 2026-11-24: a Token Plan key was saved against the
 * Coding Plan default — the Coding Plan host lists its models WITHOUT checking
 * the key, so the key test went green, Register wrote the Coding Plan's six
 * old models, and every real call 401'd (2,192 requests, 0 tokens) until the
 * base URL was changed by hand. The panel now offers these as one-click base
 * URLs, and a key the default host refuses is tried against them. */
export const PLAN_ALT_BASE_URLS: Partial<Record<PlanProviderEnvKey, Array<{ name: string; url: string }>>> = {
  DASHSCOPE_API_KEY: [
    { name: 'Model Studio Token Plan (Singapore)', url: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1' },
  ],
};

/** The key test asks for one token and reads the AUTH outcome (2026-11-25):
 * an endpoint that lists its models without checking the key cannot vouch for
 * the key. Kill switch PLAN_KEY_TEST_AUTH_PROBE_DISABLED=1 (the listing alone
 * decides, as before). */
export function planKeyTestAuthProbeDisabled(): boolean {
  const v = String(process.env.PLAN_KEY_TEST_AUTH_PROBE_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** A response that says THE KEY was refused: any 401, or a 403 whose body is
 * about the key / authentication (a 403 for quota, region or a model the plan
 * does not include is not an auth verdict). Pure. */
export function isPlanKeyRejected(status: number, body: string): boolean {
  if (status === 401) return true;
  if (status !== 403) return false;
  return /\b(invalid|incorrect|unknown|wrong|expired|revoked)\b[^.]{0,40}\b(api[ _-]?key|key|token|credential)|\bauthenticat|\bunauthori[sz]ed\b|\bapi[ _-]?key\b[^.]{0,40}\b(invalid|incorrect|not (?:found|valid|exist))/i.test(body);
}

/** Strip whitespace, trailing slashes and a pasted `/chat/completions` tail. */
export function normalizePlanBaseUrl(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
  return /^https:\/\/[^\s]+$/i.test(t) ? t : undefined;
}

function normalizePlanModels(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const from = k.trim();
    const to = typeof val === 'string' ? val.trim() : '';
    if (from && to && Object.keys(out).length < 50) out[from] = to;
  }
  return out;
}

/** The plan leg's effective base URL: the admin's, else the vendor default,
 * else undefined (= the provider's own direct URL). */
function effectivePlanBaseUrl(envKey: PlanProviderEnvKey, pc?: ServingPlanProviderConfig): string | undefined {
  return pc?.planBaseUrl ?? PLAN_DEFAULT_BASE_URLS[envKey];
}

export interface ServingPlanThresholds {
  /** Requests per minute before PREFERRING direct (soft). */
  rpm?: number;
  /** Requests per UTC day before PREFERRING direct (soft). */
  rpd?: number;
  /** Tokens per UTC day before PREFERRING direct (soft). */
  tpd?: number;
}

export interface ServingPlanProviderConfig {
  enabled: boolean;
  /** AES-256-GCM ciphertext of the coding-plan/subscription key. Never in any API response. */
  planKeyEnc?: string;
  /** AES-256-GCM ciphertext of the direct pay-as-you-go key. Never in any API response. */
  directKeyEnc?: string;
  thresholds?: ServingPlanThresholds;
  /** Plan-leg base URL override (unset ⇒ PLAN_DEFAULT_BASE_URLS). */
  planBaseUrl?: string;
  /** Built-in model id → the id the PLAN serves it under. Non-empty ⇒ the plan
   * leg serves ONLY the listed models (others go straight to direct). */
  planModels?: Record<string, string>;
}

export interface ServingPlansConfig {
  enabled: boolean;
  providers: Partial<Record<PlanProviderEnvKey, ServingPlanProviderConfig>>;
  updatedAt?: string;
  updatedBy?: string | null;
}

/** One leg's day counters — the per-leg split of a provider's day
 * (cac38620, 2026-12-07). */
export interface ServingPlanDayCounters {
  requests: number;
  tokens: number;
  /** Per-leg split of the SAME day: the provider watch's dead-plan bar and
   * the providers telemetry view read plan/direct requests today, and the
   * flat shape alone always answered 0 there. */
  legs?: { plan?: ServingPlanDayCounters; direct?: ServingPlanDayCounters };
}

/** One provider's runtime leg state (the serving-plans-state row). */
export interface ServingPlanLegState {
  leg: 'plan' | 'direct';
  flippedAt?: string;
  flippedReason?: string;
  /** Date-keyed daily counters: '2026-11-13' → { requests, tokens }. */
  counters?: Record<string, ServingPlanDayCounters>;
  /** The last PLAN-WINDOW quota verdict the provider gave for the plan key
   * (see notePlanQuotaObservation). Independent of `leg`: it survives a leg
   * change and is cleared only by a served plan call, a green plan probe, the
   * operator's "switch back to plan", or its own expiry. */
  planQuota?: ServingPlanQuotaObservation;
  /** dcb7f66e (2026-11-25): model ids the vendor's DIRECT (pay-as-you-go)
   * endpoint refused to serve on the direct key while a plan-row leg was in
   * force — the ENTITLEMENT class (401/402/403), not a plan-window quota.
   * Keyed by the spec's model id. A fresh entry keeps the pay-as-you-go leg
   * OFF that spec, so a healthy plan row surfaces its own 429 + reset instead
   * of a wrong-key-shaped 403 for the whole quota window. Cleared by the
   * operator's leg reset, or by its own TTL. */
  directRefused?: Record<string, ServingPlanDirectRefusal>;
}

/** One recorded refusal of a plan-row spec's pay-as-you-go leg (the state-row
 * side of dcb7f66e: the direct endpoint 401/402/403'd this model on the
 * direct key). */
export interface ServingPlanDirectRefusal {
  /** ISO time the direct endpoint refused the model. */
  at: string;
  /** The HTTP status (401/402/403). */
  status?: number;
  /** The provider's message (clipped, key-scrubbed by the caller). */
  message: string;
  /** Where it was seen, human-readable. */
  source: string;
}

/** ── PLAN QUOTA OBSERVATION (2026-11-17) ─────────────────────────────────
 * The owner's screenshot: the Quick answers seat (pinned to the registry row
 * `zai-plan:glm-5.3-flash`) failing with Z.AI's "Weekly/Monthly Limit
 * Exhausted … reset at 2026-11-19" while this panel said "serving: plan key"
 * and the Plan test toasted green. All three were individually true and
 * together useless: the leg badge is the LADDER's stored leg (built-in chains
 * only — a registry row never touches it), and the key test listed /models,
 * which a spent plan still answers. Nothing recorded WHAT THE PROVIDER SAID
 * about the plan's quota. This is that record — the provider's own words and
 * reset stamp, where it was seen — so the panel can say it. */
export interface ServingPlanQuotaObservation {
  /** ISO time we saw the rejection. */
  at: string;
  status?: number;
  /** The provider's message (key-scrubbed by the caller, clipped). */
  message: string;
  /** The reset stamp exactly as the provider wrote it (no zone — not guessed). */
  resetText?: string;
  /** Where it was seen, human-readable ("built-in chain", "Model roles test — zai-plan:glm-5.3-flash", "plan key test"). */
  source: string;
}

/** The view's plan-quota verdict (ticket 55677384, 2026-12-03): the stored
 * observation plus `holdUntil`, the epoch-ms end the ONE shared stamp
 * interpretation (quotaObservationHoldUntil) gives the runtime hold —
 * surfaced so the panel can render the window's end next to a sighting that
 * can now be days old under the 7-day hold. */
export interface ServingPlanQuotaView extends ServingPlanQuotaObservation {
  /** The runtime hold's epoch-ms end (present exactly while the verdict is
   * current — the same non-null read planQuotaActive gates on). */
  holdUntil: number;
}

/** Still worth showing? Ticket 55677384 (2026-12-03): the verdict is the ONE
 * shared stamp interpretation — quotaObservationHoldUntil (provider-quota.ts)
 * — so the panel card and the runtime ladder hold can never disagree about
 * what a reset stamp means. This used to hand-parse `resetText` itself and
 * could not read DashScope's yearless `MM-DD HH:MM:SS UTC` token-plan stamp
 * (Date.parse → NaN), so the panel verdict fell back to the 24 h sighting TTL
 * and reported the quota recovered while the runtime still held the 7-day
 * window (reviewer probe on the 70fe57a5 branch: panel inactive at seen+29 h,
 * runtime hold alive). Delegating inherits the yearless Dec→Jan rollover, the
 * 7-day stamp ceiling, and the same 24 h no-stamp TTL
 * (PROVIDER_QUOTA_HOLD_NO_RESET_MS — the removed PLAN_QUOTA_NO_RESET_TTL_MS,
 * same value). A served plan call clears the record exactly; a PAST-dated
 * stamp now keeps the row for the same 24 h TTL the runtime gives it (the
 * write path's own rule: "a past-dated stamp while still 429ing is not a
 * future expiry either — it keeps the live hold") instead of dropping it at
 * once. */
export function planQuotaActive(q: ServingPlanQuotaObservation | undefined | null, now = Date.now()): boolean {
  return quotaObservationHoldUntil(q, now) !== null;
}

function normalizePlanQuota(v: unknown): ServingPlanQuotaObservation | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const q = v as Partial<ServingPlanQuotaObservation>;
  if (typeof q.at !== 'string' || typeof q.message !== 'string') return undefined;
  return {
    at: q.at,
    ...(typeof q.status === 'number' ? { status: q.status } : {}),
    message: q.message.slice(0, 400),
    ...(typeof q.resetText === 'string' && q.resetText ? { resetText: q.resetText.slice(0, 40) } : {}),
    source: typeof q.source === 'string' ? q.source.slice(0, 120) : 'unknown',
  };
}

export interface ServingPlansState {
  providers: Partial<Record<PlanProviderEnvKey, ServingPlanLegState>>;
}

/** ── kill switch (release: restores byte-identical env-key resolution) ──── */
export function servingPlansDisabled(): boolean {
  const v = String(process.env.SERVING_PLANS_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** ── config row (30 s cache, fail-open) ─────────────────────────────────── */
let configCache: { at: number; value: ServingPlansConfig | null } | null = null;
let stateCache: { at: number; value: ServingPlansState | null } | null = null;

/** Test hook — drop both cached rows, the process-local plan listings
 * (register's same-process fallback — cross-test leakage otherwise), and the
 * built-in re-probe throttle state. */
export function clearServingPlansCache(): void {
  configCache = null;
  stateCache = null;
  catalogCache = null;
  lastPlanModels.clear();
  builtInPlanReprobeAt.clear();
  builtInPlanReprobeInflight.clear();
}

function normalizeConfig(row: unknown): ServingPlansConfig | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Partial<ServingPlansConfig>;
  const providers: Partial<Record<PlanProviderEnvKey, ServingPlanProviderConfig>> = {};
  if (r.providers && typeof r.providers === 'object') {
    for (const k of PLAN_PROVIDER_ENV_KEYS) {
      const p = (r.providers as Record<string, unknown>)[k];
      if (!p || typeof p !== 'object') continue;
      const pc = p as Partial<ServingPlanProviderConfig>;
      providers[k] = {
        enabled: pc.enabled !== false,
        ...(typeof pc.planKeyEnc === 'string' && pc.planKeyEnc ? { planKeyEnc: pc.planKeyEnc } : {}),
        ...(typeof pc.directKeyEnc === 'string' && pc.directKeyEnc ? { directKeyEnc: pc.directKeyEnc } : {}),
        ...(pc.thresholds && typeof pc.thresholds === 'object' ? { thresholds: normalizeThresholds(pc.thresholds) } : {}),
        ...(normalizePlanBaseUrl(pc.planBaseUrl) ? { planBaseUrl: normalizePlanBaseUrl(pc.planBaseUrl) } : {}),
        ...(Object.keys(normalizePlanModels(pc.planModels)).length ? { planModels: normalizePlanModels(pc.planModels) } : {}),
      };
    }
  }
  return {
    enabled: r.enabled === true,
    providers,
    ...(typeof r.updatedAt === 'string' ? { updatedAt: r.updatedAt } : {}),
    ...(r.updatedBy !== undefined ? { updatedBy: r.updatedBy ?? null } : {}),
  };
}

function normalizeThresholds(t: Partial<ServingPlanThresholds>): ServingPlanThresholds {
  const out: ServingPlanThresholds = {};
  for (const k of ['rpm', 'rpd', 'tpd'] as const) {
    const v = Number(t[k]);
    if (Number.isFinite(v) && v > 0) out[k] = Math.floor(v);
  }
  return out;
}

async function getConfigRow(): Promise<ServingPlansConfig | null> {
  if (servingPlansDisabled()) return null;
  if (configCache && Date.now() - configCache.at < CONFIG_CACHE_TTL_MS) return configCache.value;
  const row = await storeGet(STORE_NS, CONFIG_KEY).catch(() => null) as ServingPlansConfig | null;
  const value = normalizeConfig(row);
  configCache = { at: Date.now(), value };
  return value;
}

/** The write path (admin UI save) — the ONLY strict one. Key fields are
 * patch-semantics (the model-endpoints apiKey contract): a non-empty string
 * replaces, '' via clear*Key removes, omitted keeps the stored ciphertext. */
export interface ServingPlansWrite {
  enabled?: boolean;
  providers?: Array<{
    envKey: PlanProviderEnvKey;
    enabled?: boolean;
    planKey?: string;
    directKey?: string;
    clearPlanKey?: boolean;
    clearDirectKey?: boolean;
    thresholds?: ServingPlanThresholds | null;
    /** A URL sets it; null / '' restores the vendor default; omitted keeps. */
    planBaseUrl?: string | null;
    /** A map replaces; null clears; omitted keeps. */
    planModels?: Record<string, string> | null;
  }>;
}

export async function saveServingPlans(write: ServingPlansWrite, updatedBy?: string): Promise<ServingPlansConfig> {
  const current = normalizeConfig(await storeGet(STORE_NS, CONFIG_KEY).catch(() => null)) ?? { enabled: false, providers: {} };
  const next: ServingPlansConfig = {
    enabled: write.enabled !== undefined ? write.enabled === true : current.enabled,
    providers: { ...current.providers },
  };
  if (write.providers) {
    const byKey = new Map(write.providers.map((p) => [p.envKey, p]));
    for (const k of PLAN_PROVIDER_ENV_KEYS) {
      const p = byKey.get(k);
      if (!p) continue; // absent from the write ⇒ stored config untouched (patch)
      const prev = next.providers[k] ?? { enabled: false };
      next.providers[k] = {
        enabled: p.enabled !== undefined ? p.enabled === true : prev.enabled,
        ...(p.clearPlanKey
          ? {}
          : (typeof p.planKey === 'string' && p.planKey.trim()
              ? { planKeyEnc: encryptValue(p.planKey.trim()) }
              : (prev.planKeyEnc ? { planKeyEnc: prev.planKeyEnc } : {}))),
        ...(p.clearDirectKey
          ? {}
          : (typeof p.directKey === 'string' && p.directKey.trim()
              ? { directKeyEnc: encryptValue(p.directKey.trim()) }
              : (prev.directKeyEnc ? { directKeyEnc: prev.directKeyEnc } : {}))),
        ...(p.thresholds === null
          ? {}
          : (p.thresholds
              ? { thresholds: normalizeThresholds(p.thresholds) }
              : (prev.thresholds ? { thresholds: prev.thresholds } : {}))),
        ...(p.planBaseUrl === undefined
          ? (prev.planBaseUrl ? { planBaseUrl: prev.planBaseUrl } : {})
          : (normalizePlanBaseUrl(p.planBaseUrl) ? { planBaseUrl: normalizePlanBaseUrl(p.planBaseUrl) } : {})),
        ...(p.planModels === undefined
          ? (prev.planModels ? { planModels: prev.planModels } : {})
          : (Object.keys(normalizePlanModels(p.planModels)).length ? { planModels: normalizePlanModels(p.planModels) } : {})),
      };
    }
  }
  next.updatedAt = new Date().toISOString();
  next.updatedBy = updatedBy ?? null;
  await storePut(STORE_NS, CONFIG_KEY, next as unknown as Record<string, unknown>);
  configCache = { at: Date.now(), value: next };
  planModelMisses.clear(); // a new URL / model map deserves a fresh try
  return next;
}

/** Masked preview of a ciphertext (write-only contract: presence + mask only).
 * A ciphertext that no longer decrypts (JWT_SECRET rotation) is shown as
 * stored-but-unreadable — never a hard error. */
function maskKey(enc?: string): { present: boolean; preview: string | null; readable: boolean } {
  if (!enc) return { present: false, preview: null, readable: true };
  const plain = safeDecrypt(enc);
  if (plain === null || plain === undefined) return { present: true, preview: '•••• (stored, unreadable)', readable: false };
  return { present: true, preview: plain.length > 8 ? `••••${plain.slice(-4)}` : '••••', readable: true };
}

/** API view: everything EXCEPT key material (presence + masked preview). */
export async function getServingPlansView(): Promise<{
  enabled: boolean;
  killed: boolean;
  providers: Array<{
    envKey: PlanProviderEnvKey;
    label: string;
    enabled: boolean;
    planKey: { present: boolean; preview: string | null };
    directKey: { present: boolean; preview: string | null };
    thresholds: ServingPlanThresholds;
    /** The plan leg's effective base URL (null = the provider's direct URL). */
    planBaseUrl: string | null;
    planBaseUrlDefault: string | null;
    planBaseUrlCustom: boolean;
    /** The vendor's OTHER plan products' base URLs (one-click choices). */
    planBaseUrlAlternatives: Array<{ name: string; url: string }>;
    planModels: Record<string, string>;
    leg: 'plan' | 'direct' | null;
    legSince: string | null;
    legReason: string | null;
    /** cac38620: flat day totals plus the per-leg split — the provider watch
     * reads today.plan/direct.requests and the flat shape always answered 0. */
    today: { requests: number; tokens: number; plan: { requests: number; tokens: number } | null; direct: { requests: number; tokens: number } | null } | null;
    thresholdPreferred: boolean;
    decryptFailure: boolean;
    /** The provider's last plan-quota verdict while still current, else null
     * (55677384: carries holdUntil — the runtime hold's epoch-ms end). */
    planQuota: ServingPlanQuotaView | null;
    /** The registry row Register created ('zai-plan'), and the seats pinned
     * to one of ITS models — those call the plan endpoint directly and have
     * NO pay-as-you-go failover (the ladder only re-keys built-in models). */
    registryLabel: string;
    /** `directLeg` (2026-11-25): whether that spec has a pay-as-you-go leg of
     * its own while the plan is spent ('ok'), and why not when it has none;
     * `directModel` only when the direct API knows the model under another id. */
    pinnedSeats: Array<{ seat: string; spec: string; slot: 'model' | 'fallback'; directLeg?: PlanRowDirectVerdict; directModel?: string }>;
  }>;
  updatedAt?: string;
  updatedBy?: string | null;
}> {
  const killed = servingPlansDisabled();
  const [cfg, state, pinnedRaw] = await Promise.all([getConfigRow(), getStateRow(), seatsPinnedToPlanRows()]);
  // Each pinned spec's pay-as-you-go verdict (one direct-catalog read per
  // provider, cached 6 h, bounded 6 s; an unreadable catalog says so).
  const pinned: Record<string, Array<{ seat: string; spec: string; slot: 'model' | 'fallback'; directLeg?: PlanRowDirectVerdict; directModel?: string }>> = {};
  await Promise.all(Object.entries(pinnedRaw).map(async ([label, seats]) => {
    pinned[label] = await Promise.all(seats.map(async (x) => {
      const t = await planRowDirectTarget(x.spec);
      return { ...x, directLeg: t.verdict, ...(t.directModel && t.directModel !== t.planModel ? { directModel: t.directModel } : {}) };
    }));
  }));
  const today = utcDateKey();
  const providers = PLAN_PROVIDER_ENV_KEYS.map((k) => {
    const p = cfg?.providers[k];
    const st = state?.providers[k];
    const planMask = maskKey(p?.planKeyEnc);
    const directMask = maskKey(p?.directKeyEnc);
    const todayCounters = st?.counters?.[today] ?? null;
    // 55677384: the view verdict AND the surfaced window end come from the ONE
    // shared stamp interpretation — planQuotaActive now delegates to
    // quotaObservationHoldUntil — so the panel card and the runtime ladder
    // hold can never disagree about a stamp. holdUntil (epoch ms) is the end
    // the ladder itself holds to: under the 7-day hold the sighting can be
    // days old, so "Seen {at}" is no longer the only clock the card shows.
    const quota = st?.planQuota ?? null;
    const quotaHold = quota ? quotaObservationHoldUntil(quota) : null;
    // The EFFECTIVE leg, not the raw state: no state row yet ⇒ the ladder
    // serves 'plan' by default (a freshly-configured ladder must not render
    // "no key configured"); a direct flip that predates today is already
    // logically reverted (the runtime reverts it on the next resolve) —
    // EXCEPT while the recorded quota hold is still current (cac38620): the
    // runtime HOLDS direct through the provider's own reset stamp then, and
    // the panel must agree with it (a card saying "plan" beside a runtime
    // serving direct is exactly the confusion this fixes).
    const configured = cfg?.enabled === true && p?.enabled === true && (planMask.present || directMask.present);
    let leg: 'plan' | 'direct' | null = null;
    if (configured) {
      const flipDay = typeof st?.flippedAt === 'string' ? st.flippedAt.slice(0, 10) : undefined;
      leg = st?.leg === 'direct' && ((flipDay && flipDay >= today) || quotaHold !== null) ? 'direct' : 'plan';
    }
    return {
      envKey: k,
      label: PLAN_PROVIDER_LABELS[k],
      enabled: p?.enabled === true,
      planKey: { present: planMask.present, preview: planMask.preview },
      directKey: { present: directMask.present, preview: directMask.preview },
      thresholds: p?.thresholds ?? {},
      planBaseUrl: effectivePlanBaseUrl(k, p) ?? null,
      planBaseUrlDefault: PLAN_DEFAULT_BASE_URLS[k] ?? null,
      planBaseUrlCustom: !!p?.planBaseUrl,
      planBaseUrlAlternatives: PLAN_ALT_BASE_URLS[k] ?? [],
      planModels: p?.planModels ?? {},
      leg,
      legSince: leg === 'direct' ? (st?.flippedAt ?? null) : null,
      legReason: leg === 'direct' ? (st?.flippedReason ?? null) : null,
      // cac38620: per-leg split of the same day — flat totals for the soft
    // thresholds, plan/direct for the provider watch's dead-plan bar (which
    // read a hard 0 from the flat shape).
    today: todayCounters
      ? {
        requests: todayCounters.requests,
        tokens: todayCounters.tokens,
        plan: todayCounters.legs?.plan ?? null,
        direct: todayCounters.legs?.direct ?? null,
      }
      : null,
      thresholdPreferred: thresholdsPreferred(p, todayCounters, currentRpm(k)),
      decryptFailure: !planMask.readable || !directMask.readable,
      planQuota: quota && quotaHold !== null ? { ...quota, holdUntil: quotaHold } : null,
      registryLabel: planRegistryLabel(k),
      pinnedSeats: pinned[planRegistryLabel(k)] ?? [],
    };
  });
  return {
    enabled: cfg?.enabled === true,
    killed,
    providers,
    ...(cfg?.updatedAt ? { updatedAt: cfg.updatedAt } : {}),
    ...(cfg?.updatedBy !== undefined ? { updatedBy: cfg.updatedBy ?? null } : {}),
  };
}

/** Seats (Model roles) whose model or custom fallback is a '<vendor>-plan:*'
 * registry spec, grouped by registry label. Fail-open to {} — the panel then
 * simply omits the list. Dynamic import: model-roles.service is heavy and
 * this module sits under the hot-path hook. */
async function seatsPinnedToPlanRows(): Promise<Record<string, Array<{ seat: string; spec: string; slot: 'model' | 'fallback' }>>> {
  const out: Record<string, Array<{ seat: string; spec: string; slot: 'model' | 'fallback' }>> = {};
  try {
    const roles = await import('./model-roles.service');
    const { overrides, fallbacks } = await roles.getModelRoleConfig();
    const labels = new Set(PLAN_PROVIDER_ENV_KEYS.map(planRegistryLabel));
    const persona = new Map(roles.MODEL_ROLES.map((r) => [r.key as string, r.persona]));
    const seen = new Map<string, Set<string>>();
    const add = (key: string, spec: unknown, slot: 'model' | 'fallback') => {
      if (typeof spec !== 'string') return;
      const label = spec.split(':')[0];
      if (!spec.includes(':') || !labels.has(label)) return;
      // cac38620 (2026-12-07): count a SEAT once per provider. A seat whose
      // model AND fallback are both pinned to the same vendor's plan rows
      // (prod: Project Supervisor, primary + fallback on dashscope-plan)
      // used to list twice — the concentration count read 16 pinned /
      // 17 total for 15 seats. Overrides iterate first, so the model slot
      // wins; the seat's fallback pin is the same provider dependency
      // either way.
      const seats = seen.get(label) ?? new Set<string>();
      if (seats.has(key)) return;
      seats.add(key);
      seen.set(label, seats);
      (out[label] ??= []).push({ seat: persona.get(key) ?? key, spec, slot });
    };
    for (const [k, v] of Object.entries(overrides ?? {})) add(k, v, 'model');
    for (const [k, v] of Object.entries(fallbacks ?? {})) add(k, v, 'fallback');
  } catch { /* fail-open */ }
  return out;
}

/** ── state row (5 s cache — the runtime path reads it per resolution) ───── */
async function getStateRow(): Promise<ServingPlansState | null> {
  if (stateCache && Date.now() - stateCache.at < STATE_CACHE_TTL_MS) return stateCache.value;
  const row = await storeGet(STORE_NS, STATE_KEY).catch(() => null) as ServingPlansState | null;
  const value = normalizeState(row);
  stateCache = { at: Date.now(), value };
  return value;
}

function normalizeState(row: unknown): ServingPlansState | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Partial<ServingPlansState>;
  const providers: Partial<Record<PlanProviderEnvKey, ServingPlanLegState>> = {};
  if (r.providers && typeof r.providers === 'object') {
    for (const k of PLAN_PROVIDER_ENV_KEYS) {
      const p = (r.providers as Record<string, unknown>)[k];
      if (!p || typeof p !== 'object') continue;
      const ps = p as Partial<ServingPlanLegState>;
      const counters: Record<string, ServingPlanDayCounters> = {};
      if (ps.counters && typeof ps.counters === 'object') {
        for (const [d, c] of Object.entries(ps.counters as Record<string, unknown>)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !c || typeof c !== 'object') continue;
          const cc = c as { requests?: unknown; tokens?: unknown; legs?: unknown };
          const day: ServingPlanDayCounters = { requests: numOrZero(cc.requests), tokens: numOrZero(cc.tokens) };
          // cac38620: preserve the per-leg split (today.plan/direct.requests).
          if (cc.legs && typeof cc.legs === 'object') {
            const legs: NonNullable<ServingPlanDayCounters['legs']> = {};
            for (const lg of ['plan', 'direct'] as const) {
              const lc = (cc.legs as Record<string, unknown>)[lg];
              if (lc && typeof lc === 'object') {
                const l = lc as { requests?: unknown; tokens?: unknown };
                legs[lg] = { requests: numOrZero(l.requests), tokens: numOrZero(l.tokens) };
              }
            }
            if (legs.plan || legs.direct) day.legs = legs;
          }
          counters[d] = day;
        }
      }
      providers[k] = {
        leg: ps.leg === 'direct' ? 'direct' : 'plan',
        ...(typeof ps.flippedAt === 'string' ? { flippedAt: ps.flippedAt } : {}),
        ...(typeof ps.flippedReason === 'string' ? { flippedReason: ps.flippedReason } : {}),
        ...(Object.keys(counters).length ? { counters } : {}),
        ...(normalizePlanQuota(ps.planQuota) ? { planQuota: normalizePlanQuota(ps.planQuota) } : {}),
        ...(normalizeDirectRefused(ps.directRefused) ? { directRefused: normalizeDirectRefused(ps.directRefused) } : {}),
      };
    }
  }
  return { providers };
}

/** dcb7f66e: parse the recorded direct-leg refusals (bad shapes dropped). */
function normalizeDirectRefused(v: unknown): Record<string, ServingPlanDirectRefusal> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const out: Record<string, ServingPlanDirectRefusal> = {};
  for (const [model, r] of Object.entries(v as Record<string, unknown>)) {
    if (!model || !r || typeof r !== 'object') continue;
    const rr = r as { at?: unknown; status?: unknown; message?: unknown; source?: unknown };
    if (typeof rr.at !== 'string' || !Number.isFinite(Date.parse(rr.at))) continue;
    if (typeof rr.message !== 'string' || !rr.message.trim()) continue;
    out[model] = {
      at: rr.at,
      ...(typeof rr.status === 'number' ? { status: rr.status } : {}),
      message: rr.message.slice(0, 400),
      source: typeof rr.source === 'string' ? rr.source.slice(0, 120) : '',
    };
  }
  return Object.keys(out).length ? out : undefined;
}

function numOrZero(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function utcDateKey(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

/** ── THE RESOLUTION SEAM ──────────────────────────────────────────────────
 * Called by resolveProviderForRunInner AFTER the built-in table produced a
 * ProviderConfig. Returns the provider UNCHANGED unless the ladder is
 * configured + enabled for this provider and the chosen leg's key decrypts.
 * The plan key is the PREFERRED spend: when the ladder applies it replaces the
 * env key (that is the ticket's core ask — spend the coding-plan quota first).
 * Generic over the provider shape so callers pass/receive their OWN typed
 * provider objects with no casts (coding-model.ts ProviderConfig et al). */
export interface ServingPlanProviderShape {
  apiKey?: string;
  envKey?: string;
  label?: string;
  url?: string;
  model?: string;
  /** Set ONLY while the plan leg re-pointed url/model: the direct-leg values
   * the retry / restore lanes put back. */
  servingPlanOrig?: { url?: string; model?: string };
}

/** Undo a plan-leg re-point: the provider back on its direct URL + model. */
function onDirectEndpoint<T extends ServingPlanProviderShape>(p: T): T {
  if (!p.servingPlanOrig) return p;
  const { servingPlanOrig, ...rest } = p;
  return { ...rest, url: servingPlanOrig.url, model: servingPlanOrig.model } as T;
}

/** Models the plan endpoint answered "no such model" for (per process, 1 h):
 * the plan leg is skipped for them instead of paying a dead attempt per call. */
const planModelMisses = new Map<string, number>();
const PLAN_MODEL_MISS_TTL_MS = 60 * 60_000;
function planModelMissed(envKey: string, model: string | undefined): boolean {
  const at = planModelMisses.get(`${envKey}:${model ?? ''}`);
  return at !== undefined && Date.now() - at < PLAN_MODEL_MISS_TTL_MS;
}
/** Consecutive plan-endpoint request rejections per provider:model (a plan
 * hosted by ANOTHER vendor — e.g. DeepSeek served from an Alibaba plan — may
 * refuse a request parameter the direct API accepts). Three in a row with no
 * plan-leg success between them latches the model off the plan for an hour. */
const planRejectStreak = new Map<string, number>();
const PLAN_REJECT_LATCH_AFTER = 3;
/** Test hook. */
export function clearPlanModelMisses(): void {
  planModelMisses.clear();
  planRejectStreak.clear();
}

export interface ServingPlanResolution {
  /** The leg this resolution used; null when the ladder did not apply. */
  leg: 'plan' | 'direct' | null;
  /** True when a decrypt failure forced the env built-in key (fail-open). */
  decryptFailure: boolean;
  /** True when the SOFT thresholds preferred the direct leg this call. */
  thresholdPreferred: boolean;
}

const lastResolutions = new Map<string, { res: ServingPlanResolution; at: number }>();
const RESOLUTION_TTL_MS = 60_000;

/** The most recent resolution result for a provider — the agent loop's usage
 * accounting reads this (cheap; no second state read). Null when stale. */
export function lastServingPlanResolution(envKey: string): ServingPlanResolution | null {
  const e = lastResolutions.get(envKey);
  if (!e || Date.now() - e.at > RESOLUTION_TTL_MS) return null;
  return e.res;
}

/** Test hook. */
export function clearLastResolutions(): void {
  lastResolutions.clear();
}

/** ── THE ENV-KEY RESTORE (MAJOR-3 net) ────────────────────────────────────
 * A wrong-but-decryptable ladder key (a typo at save time passes every gate:
 * encryption covers the string, not its validity) replaces a WORKING env
 * built-in key — and when BOTH legs 401, no failure lane claims a bare 401,
 * so without this net the provider is dead for every seat until an operator
 * intervenes. The agent loop calls this when the direct-leg retry ALSO
 * auth-fails: it strips the ladder key so the provider object serves on the
 * env built-in key again (resolveProvider's original), once per run. Also
 * used after a save-time probe failure flips the config off. Never throws. */
export async function restoreServingPlanEnvKey<T extends ServingPlanProviderShape>(p: T): Promise<T> {
  try {
    const envKey = typeof p?.envKey === 'string' ? p.envKey : undefined;
    if (!envKey || !PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) return p;
    // Strip the ladder key: the caller re-resolves the BUILT-IN provider (its
    // env key) by clearing the apiKey field the seam overwrote — implemented
    // as returning the provider WITHOUT an apiKey override so the caller's
    // pre-ladder object (the env-keyed original it captured at run start)
    // stands. Keep every other field identical.
    return { ...onDirectEndpoint(p), apiKey: process.env[envKey] };
  } catch {
    return p; // fail-open — the caller's lanes stand
  }
}

export async function applyServingPlanToProvider<T extends ServingPlanProviderShape>(p: T): Promise<T> {
  const envKey = typeof p?.envKey === 'string' ? p.envKey : undefined;
  if (!envKey || !PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) return p;

  const cfg = await getConfigRow().catch(() => null);
  if (!cfg || !cfg.enabled) {
    lastResolutions.set(envKey, { res: { leg: null, decryptFailure: false, thresholdPreferred: false }, at: Date.now() });
    return p;
  }
  const pc = cfg.providers[envKey as PlanProviderEnvKey];
  if (!pc || !pc.enabled || (!pc.planKeyEnc && !pc.directKeyEnc)) {
    lastResolutions.set(envKey, { res: { leg: null, decryptFailure: false, thresholdPreferred: false }, at: Date.now() });
    return p;
  }

  // Decrypt both legs (null on failure — fail-open below).
  let decryptFailure = false;
  const planKey = safeDecrypt(pc.planKeyEnc);
  if (pc.planKeyEnc && !planKey) decryptFailure = true;
  const directKey = safeDecrypt(pc.directKeyEnc);
  if (pc.directKeyEnc && !directKey) decryptFailure = true;

  const st = await getStateRow().catch(() => null);
  const stateEntry = st?.providers[envKey as PlanProviderEnvKey];
  const today = utcDateKey();

  // Lazy revert: direct leg whose flip predates today ⇒ the plan's quota
  // window has rolled — flip back to plan, drop pre-today counters.
  // cac38620 (2026-12-07): the UTC day rolling is NOT evidence the PROVIDER's
  // quota window rolled. DashScope's token plan is a 1-MONTH window ("The
  // quota will reset at 12-23 16:00:00 UTC.") and Z.AI's coding plan is
  // weekly/monthly ("Your limit will reset at 2026-12-10 02:33:09") — the
  // daily assumption reverted direct→plan at the first resolve after
  // midnight, the first calls on the plan leg 429'd, and quota_rejection
  // flipped straight back (prod 07:18Z: revert at 15.830, rejection at
  // 17.073 — 1.2 s of thrash). While the recorded plan-quota observation
  // still holds (the provider's OWN reset stamp, through the ONE shared
  // quotaObservationHoldUntil read), the plan leg is still spent: HOLD
  // direct. The 30-min reprobe stays the path back to plan when the plan
  // recovers early; the revert fires as before once the hold lapses.
  let leg: 'plan' | 'direct' = stateEntry?.leg === 'direct' ? 'direct' : 'plan';
  let persistedDirect = leg === 'direct';
  if (leg === 'direct' && !planQuotaActive(stateEntry?.planQuota)) {
    const flipDay = typeof stateEntry?.flippedAt === 'string' ? stateEntry.flippedAt.slice(0, 10) : undefined;
    if (!flipDay || flipDay < today) {
      leg = 'plan';
      persistedDirect = false;
      await writeLegState(envKey as PlanProviderEnvKey, 'plan', undefined, undefined, stateEntry?.counters, today)
        .catch(() => {});
      builtInPlanReprobeAt.delete(envKey as PlanProviderEnvKey);
      noteLegChangeMetric(envKey, 'direct', 'plan', 'window_rollover_revert');
    }
  }

  // Soft threshold preference — NEVER persisted: this resolution only.
  const todayCounters = stateEntry?.counters?.[today] ?? null;
  const softPreferred = thresholdsPreferred(pc, todayCounters, currentRpm(envKey));
  if (leg === 'plan' && softPreferred && directKey) leg = 'direct';

  // Does the PLAN serve this model? A configured model map is an allow-list;
  // a model the plan endpoint already refused is skipped for an hour.
  // cac38620 (2026-12-07): an UNCONFIGURED map is NOT an open catalog. Every
  // vendor's plan endpoint serves a finite list — DashScope's coding/token
  // plans serve six ids and answer 404 "Model not exist." for anything else,
  // so the built-in qwen3.6-27b / qwen3.6-flash legs re-pointed at the plan
  // URL died with exactly that 404 while the same ids answer on the
  // pay-as-you-go endpoint (live read 2026-12-07: coding-intl lists
  // qwen3.6-plus, qwen3.7-plus, glm-5, kimi-k2.5, qwen3.5-plus, MiniMax-M2.5
  // — no qwen3.6-27b, no qwen3.6-flash; dashscope-intl serves both). The
  // allow-list when the admin has not mapped models explicitly is the
  // PERSISTED plan-leg catalog snapshot (GET /models on the plan endpoint —
  // written by Register and the plan-leg test, cross-process, 5 s cache).
  // PLAN_BUILTIN_MODEL_IDS is only the last-resort hint when NO snapshot
  // exists: Z.AI's hint lists 2 of the plan's 13 live ids, and a snapshot-less
  // box must not send plan-served models to pay-as-you-go on the hint's word
  // alone — but a hint that is missing a model only costs money (the direct
  // leg serves it), never availability, and Register/Test refreshes the
  // snapshot. A configured map still wins, and the learned planModelMisses
  // net still applies on top.
  const planModels = pc.planModels && Object.keys(pc.planModels).length ? pc.planModels : null;
  const origModel = typeof p.model === 'string' ? p.model : undefined;
  let defaultPlanIds: readonly string[] | null = null;
  if (!planModels) {
    const catalogs = await getCatalogsRow().catch(() => null);
    const snapshot = catalogs?.providers[envKey as PlanProviderEnvKey];
    // A snapshot recorded against a DIFFERENT plan product (the admin
    // switched planBaseUrl coding↔token) is the wrong catalog for the leg
    // being served — the hint is the fallback until Test/Register re-lists
    // against the new base (review cac38620 re-review minor 1).
    const snapshotBase = snapshot?.baseUrl;
    const effectiveBase = effectivePlanBaseUrl(envKey as PlanProviderEnvKey, pc);
    const listed = snapshot && (!snapshotBase || !effectiveBase || snapshotBase === effectiveBase) ? snapshot.models : null;
    defaultPlanIds = listed && listed.length ? listed : (PLAN_BUILTIN_MODEL_IDS[envKey as PlanProviderEnvKey] ?? null);
  }
  const planServesModel = !planModelMissed(envKey, origModel)
    && (origModel === undefined
      ? !planModels
      : planModels
        ? planModels[origModel] !== undefined
        : (defaultPlanIds ?? []).includes(origModel));
  if (leg === 'plan' && !planServesModel) {
    if (!directKey) {
      lastResolutions.set(envKey, { res: { leg: null, decryptFailure, thresholdPreferred: softPreferred }, at: Date.now() });
      return p; // plan can't serve it, no direct key ⇒ the env built-in key stands
    }
    leg = 'direct';
  }

  // Effective leg honors what is actually configured: with only one key,
  // that key serves regardless of stored leg state.
  let useLeg: 'plan' | 'direct' = leg;
  if (useLeg === 'plan' && !planKey && directKey) useLeg = 'direct';
  if (useLeg === 'direct' && !directKey && planKey && planServesModel) useLeg = 'plan';
  const chosenKey = useLeg === 'plan' ? planKey : directKey;

  if (!chosenKey) {
    // Nothing usable (unconfigured legs or decrypt failure): fail OPEN to the
    // env built-in key — a broken ladder must never make a seat unservable.
    if (decryptFailure) {
      logger.warn(
        `serving-plans: ${envKey} key material failed to decrypt (JWT_SECRET rotation?) — serving on the env built-in key; re-enter the keys under Account → Admin → Endpoints → AI serving plans`,
        { source: 'serving-plans' },
      );
    }
    lastResolutions.set(envKey, { res: { leg: null, decryptFailure, thresholdPreferred: softPreferred }, at: Date.now() });
    return p;
  }

  lastResolutions.set(envKey, { res: { leg: useLeg, decryptFailure: false, thresholdPreferred: softPreferred }, at: Date.now() });
  if (useLeg === 'direct') {
    // While stuck on the persisted direct leg, periodically re-probe the plan
    // endpoint in the background (1 token / 30 min) so rolling intra-day quota
    // windows revert to the prepaid plan without waiting for UTC midnight.
    if (persistedDirect && planKey && planServesModel) {
      const planBase = effectivePlanBaseUrl(envKey as PlanProviderEnvKey, pc);
      const probeUrl = planBase
        ? `${planBase}/chat/completions`
        : (typeof p.url === 'string' ? p.url : undefined);
      const probeModel = (origModel !== undefined && planModels?.[origModel]) || origModel;
      if (probeUrl && probeModel) {
        scheduleBuiltInPlanReprobe(envKey as PlanProviderEnvKey, { url: probeUrl, model: probeModel }, stateEntry?.flippedAt);
      }
    }
    return { ...p, apiKey: chosenKey };
  }

  // PLAN leg: the plan key only works on the plan's own endpoint (and, where
  // mapped, under the plan's model id). The direct values ride along so the
  // retry / restore lanes can put them back.
  const planBase = effectivePlanBaseUrl(envKey as PlanProviderEnvKey, pc);
  const planModel = (origModel !== undefined && planModels?.[origModel]) || origModel;
  const repointed = (planBase && typeof p.url === 'string') || planModel !== origModel;
  return {
    ...p,
    apiKey: chosenKey,
    ...(planBase && typeof p.url === 'string' ? { url: `${planBase}/chat/completions` } : {}),
    ...(planModel !== origModel ? { model: planModel } : {}),
    ...(repointed ? { servingPlanOrig: { url: p.url, model: origModel } } : {}),
  };
}

function thresholdsPreferred(
  pc: ServingPlanProviderConfig | undefined,
  today: { requests: number; tokens: number } | null,
  rpmNow?: number,
): boolean {
  const th = pc?.thresholds;
  if (!th) return false;
  // rpm (MINOR-1): the in-process per-minute counter, read at resolution
  // time (it lags one call by construction — the bump happens post-resolution
  // in noteServingPlanRequest; advisory by design, same as rpd/tpd).
  if (typeof th.rpm === 'number' && typeof rpmNow === 'number' && rpmNow >= th.rpm) return true;
  if (!today) return false;
  if (typeof th.rpd === 'number' && today.requests >= th.rpd) return true;
  if (typeof th.tpd === 'number' && today.tokens >= th.tpd) return true;
  return false;
}

/** ── per-minute in-process RPM counter (soft threshold) ─────────────────── */
const rpmCounters = new Map<string, { minute: string; count: number }>();

function bumpRpm(envKey: string): number {
  const minute = new Date().toISOString().slice(0, 16); // YYYY-MM-DDTHH:MM
  const cur = rpmCounters.get(envKey);
  if (!cur || cur.minute !== minute) {
    rpmCounters.set(envKey, { minute, count: 1 });
    return 1;
  }
  cur.count += 1;
  return cur.count;
}

/** The current in-process RPM count for a provider (test/inspection hook). */
export function currentRpm(envKey: string): number {
  const minute = new Date().toISOString().slice(0, 16);
  const cur = rpmCounters.get(envKey);
  return cur && cur.minute === minute ? cur.count : 0;
}

/** Requests counted per resolution (pre-call). Fire-and-forget; never blocks. */
export function noteServingPlanRequest(envKey: string, leg: 'plan' | 'direct'): void {
  void bumpCounter(envKey, leg, 'requests', 1).catch(() => {});
  bumpRpm(envKey);
}

/** Tokens counted post-response (the stream's usage block). Fire-and-forget. */
export function noteServingPlanUsage(envKey: string, leg: 'plan' | 'direct', tokens: number): void {
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  if (leg === 'plan') { // a served plan turn ends any rejection streak
    for (const k of planRejectStreak.keys()) if (k.startsWith(`${envKey}:`)) planRejectStreak.delete(k);
    // …and proves the plan's quota is back: drop a recorded exhaustion (only
    // when the cached row carries one — never a write on the ordinary path).
    if (stateCache?.value?.providers[envKey as PlanProviderEnvKey]?.planQuota) {
      void clearPlanQuotaObservation(envKey).catch(() => {});
    }
  }
  void bumpCounter(envKey, leg, 'tokens', Math.floor(tokens)).catch(() => {});
}

async function bumpCounter(envKey: string, leg: 'plan' | 'direct', field: 'requests' | 'tokens', n: number): Promise<void> {
  if (servingPlansDisabled()) return;
  if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) return;
  const cfg = await getConfigRow().catch(() => null);
  if (!cfg?.enabled) return;
  const pc = cfg.providers[envKey as PlanProviderEnvKey];
  if (!pc?.enabled) return;
  const today = utcDateKey();
  // Atomic nested-path increment — no read-modify-write clobber window.
  const ok = await storeIncrementJsonPath(STORE_NS, STATE_KEY, `providers.${envKey}.counters.${today}.${field}`, n).catch(() => false);
  // cac38620: the per-leg split of the same day (the provider watch's
  // dead-plan bar reads today.plan/direct.requests — the flat shape alone
  // always answered 0 there).
  const okLeg = await storeIncrementJsonPath(STORE_NS, STATE_KEY, `providers.${envKey}.counters.${today}.legs.${leg}.${field}`, n).catch(() => false);
  if ((ok || okLeg) && stateCache?.value) {
    // MINOR-6: patch the cached today-bucket IN PLACE instead of dropping the
    // whole cache (nulling it made every increment cost the next resolve a
    // fresh state read — the 5 s cache defeated itself on the hot path). Other
    // fields stay as cached; the TTL still bounds staleness against other
    // boxes' writes, and soft thresholds only read this bucket. Each shape is
    // patched only when ITS store write landed (review cac38620 finding 3: a
    // partial write failure must not patch the cache for a number the store
    // never took).
    const providers = stateCache.value.providers as Partial<Record<PlanProviderEnvKey, ServingPlanLegState>>;
    const entry = (providers[envKey as PlanProviderEnvKey] ??= { leg: 'plan' });
    const bucket = (entry.counters ??= {});
    bucket[today] = bucket[today] ?? { requests: 0, tokens: 0 };
    if (ok) bucket[today][field] += n;
    if (okLeg) {
      const legBucket = (bucket[today].legs ??= {})[leg] ??= { requests: 0, tokens: 0 };
      legBucket[field] += n;
    }
  }
  // The rpm soft threshold rides the in-process counter only — never persisted.
}

/** ── THE FLIP (authoritative) ─────────────────────────────────────────────
 * Called by the failure lanes (agent.ts lead-HTTP lane, seat-call, utility)
 * with the classified rejection. Only a quota rejection (402/403/429 + quota
 * wording), a 401, or a billing-worded rejection flips — NOT a bare 5xx (a
 * second key on the same vendor buys nothing there). No-op when already on
 * direct, when the ladder is off, or when no direct key is configured
 * (nothing to flip TO). Idempotent: two boxes flipping simultaneously write
 * the same value. */
export async function noteServingPlanFailure(
  envKey: string,
  turn: { errorStatus?: number; errorMessage?: string; providerError?: string },
): Promise<void> {
  if (servingPlansDisabled()) return;
  if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) return;
  const cfg = await getConfigRow().catch(() => null);
  if (!cfg?.enabled) return;
  const pc = cfg.providers[envKey as PlanProviderEnvKey];
  if (!pc?.enabled) return;

  const st = await getStateRow().catch(() => null);
  if (st?.providers[envKey as PlanProviderEnvKey]?.leg === 'direct') return; // already flipped
  // The failing call ran on the PLAN leg: record what the provider said about
  // the plan's quota BEFORE the "nothing to flip to" exit — a plan-only config
  // is exactly where the operator most needs to be told.
  if (pc.planKeyEnc) await notePlanQuotaObservation(envKey, turn, 'built-in chain').catch(() => {});
  if (!pc.directKeyEnc) return; // nothing to flip TO

  const status = turn?.errorStatus;
  const text = `${turn?.providerError ?? ''} ${turn?.errorMessage ?? ''}`;
  const quota = status !== undefined && isProviderQuotaRejection(turn);
  const auth401 = status === 401;
  // Billing wording (LEAD_BILLING_RE's class — insufficient balance / suspended
  // etc.): the plan leg's ACCOUNT is dead, spend direct. Single source in
  // provider-quota.ts (MINOR-9).
  const billing = LEAD_BILLING_RE.test(text);
  if (!quota && !auth401 && !billing) return;

  const reason = quota ? `quota rejection (HTTP ${status})` : auth401 ? 'plan key 401' : 'billing-worded rejection';
  await writeLegState(envKey as PlanProviderEnvKey, 'direct', new Date().toISOString(), reason, st?.providers[envKey as PlanProviderEnvKey]?.counters, utcDateKey())
    .catch(() => {});
  builtInPlanReprobeAt.set(envKey as PlanProviderEnvKey, Date.now());
  noteLegChangeMetric(envKey, 'plan', 'direct', quota ? 'quota_rejection' : auth401 ? 'auth_401' : 'billing');
}

/** A flip-class rejection (quota / 401 / billing) that the retry lane did NOT
 * act on, with the reason — the row that was missing when prod fell back to
 * another model 64 times with nothing recorded about why the ladder stood
 * still. Rides the leg-change kind (from === to) so it shows in the panel's
 * "Recent leg changes"; one row per provider + reason per 10 minutes per
 * process. Never throws. */
const retrySkipNotedAt = new Map<string, number>();
const RETRY_SKIP_NOTE_INTERVAL_MS = 10 * 60_000;
function noteRetrySkipped(envKey: string, reason: string, status: number | undefined): void {
  try {
    const k = `${envKey}:${reason}`;
    const last = retrySkipNotedAt.get(k) ?? 0;
    if (Date.now() - last < RETRY_SKIP_NOTE_INTERVAL_MS) return;
    retrySkipNotedAt.set(k, Date.now());
    const leg = reason === 'direct_leg_failed' ? 'direct' : 'plan';
    void recordLoopMetric({
      kind: LOOP_METRIC_KINDS.SERVING_PLAN_LEG_CHANGE,
      meta: { provider: envKey, from: leg, to: leg, reason: `retry_skipped:${reason}`, ...(status !== undefined ? { httpStatus: status } : {}) },
    });
  } catch { /* telemetry is best-effort */ }
}
/** Test hook. */
export function clearRetrySkipNotes(): void { retrySkipNotedAt.clear(); }

function noteLegChangeMetric(envKey: string, from: 'plan' | 'direct', to: 'plan' | 'direct', reason: string): void {
  try {
    void recordLoopMetric({
      kind: LOOP_METRIC_KINDS.SERVING_PLAN_LEG_CHANGE,
      meta: { provider: envKey, from, to, reason },
    });
  } catch { /* telemetry is best-effort */ }
}

/** ── THE RETRY LANE (agent.ts / helper-completion flip) ───────────────────
 * A lead turn failed with a classified ladder-worthy rejection. Record the
 * failure, flip the provider's leg if applicable, and return the SAME
 * provider re-keyed to the OTHER leg — or null when the ladder does not
 * apply (nothing configured / already on direct / not a flip-class failure),
 * so the caller falls through to its existing fallback lanes unchanged.
 * The returned provider is a SHALLOW CLONE: the caller's `provider` variable
 * is reassigned, the original object never mutated mid-turn. */
export async function servingPlanRetryProvider<T extends ServingPlanProviderShape>(
  p: T,
  turn: { errorStatus?: number; errorMessage?: string; providerError?: string },
): Promise<T | null> {
  const envKey = typeof p?.envKey === 'string' ? p.envKey : undefined;
  if (!envKey || !PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) return null;
  if (servingPlansDisabled()) return null;
  const cfg = await getConfigRow().catch(() => null);
  if (!cfg?.enabled) return null;
  const pc = cfg.providers[envKey as PlanProviderEnvKey];
  if (!pc?.enabled) return null;

  // Classify: only quota / 401 / billing flips (mirror of noteServingPlanFailure).
  const status = turn?.errorStatus;
  const text = `${turn?.providerError ?? ''} ${turn?.errorMessage ?? ''}`;
  const quota = status !== undefined && isProviderQuotaRejection(turn);
  const auth401 = status === 401;
  const billing = LEAD_BILLING_RE.test(text); // single source (provider-quota.ts, MINOR-9)
  // The plan endpoint does not serve this model (a 404, or a model-worded
  // 400): not a quota event — serve THIS model on direct without flipping the
  // provider, and remember it so the plan leg is skipped for it.
  const modelMiss = !!p.servingPlanOrig
    && (status === 404 || (status === 400 && /model/i.test(text)));
  // Any OTHER request rejection (400/422) from a re-pointed plan endpoint: the
  // direct API may well accept the same request, so try it there once.
  const planReject = !!p.servingPlanOrig && !modelMiss && (status === 400 || status === 422);
  if (!quota && !auth401 && !billing && !modelMiss && !planReject) return null;

  // Which leg did the FAILING TURN actually run on? THE PROVIDER OBJECT ANSWERS
  // IT (2026-11-17, ticket 80b51e0b): it is the one the failed turn used, so
  // its key — and whether it was re-pointed at the plan endpoint — settle the
  // question exactly. The per-process side-map used to be consulted FIRST, and
  // it is keyed by PROVIDER, not by run or model: any other resolution of the
  // same provider in the last 60 s (a helper / vision call, another lane, a
  // model the plan does not serve resolving straight to direct, or an earlier
  // ladder retry) overwrote it, and a fresh 'direct' entry made this lane
  // answer "already on direct" for a turn that had just failed ON THE PLAN
  // KEY. Prod: 64 coding turns failed with Z.AI's plan-quota 429 in three
  // hours AFTER the classifier fix deployed, every one fell through to the
  // lead-seat fallback (another model), and the leg never flipped. The
  // side-map is now only the tie-breaker when the keys cannot decide (a
  // decrypt failure, or an env-keyed turn).
  const failedKey = typeof p?.apiKey === 'string' ? p.apiKey : undefined;
  const planKey = safeDecrypt(pc.planKeyEnc);
  const directKeyNow = safeDecrypt(pc.directKeyEnc);
  const flipClass = quota || auth401 || billing;
  const skip = (reason: string): null => {
    if (flipClass) noteRetrySkipped(envKey, reason, status);
    return null;
  };
  let onPlan: boolean;
  if (failedKey && planKey && failedKey === planKey && (failedKey !== directKeyNow || !!p.servingPlanOrig)) {
    // The plan key — or, when ONE key is stored for both legs (a vendor whose
    // key works on both endpoints), a turn that ran on the plan ENDPOINT.
    onPlan = true;
  } else if (failedKey && directKeyNow && failedKey === directKeyNow) {
    return skip('direct_leg_failed'); // the direct leg itself was rejected — nothing left on this vendor
  } else {
    const res = lastServingPlanResolution(envKey);
    onPlan = res?.leg === 'plan';
  }
  if (!onPlan) return skip('not_on_plan');

  // Flip + re-key.
  const directKey = directKeyNow;
  if (!directKey) {
    // No direct leg to flip to — the existing lanes stand, but say what the
    // provider said about the plan (the operator has nowhere else to see it).
    if (quota) await notePlanQuotaObservation(envKey, turn, 'built-in chain').catch(() => {});
    return skip('no_direct_key');
  }
  if (planReject && !quota && !auth401 && !billing) {
    const k = `${envKey}:${p.servingPlanOrig?.model ?? ''}`;
    const streak = (planRejectStreak.get(k) ?? 0) + 1;
    planRejectStreak.set(k, streak);
    if (streak >= PLAN_REJECT_LATCH_AFTER) {
      planRejectStreak.delete(k);
      planModelMisses.set(k, Date.now());
    }
    logger.warn(
      `serving-plans: ${envKey} plan endpoint rejected a "${p.model}" request (HTTP ${status}: ${text.trim().slice(0, 200)}) — retrying on the direct key${streak >= PLAN_REJECT_LATCH_AFTER ? '; plan leg skipped for this model for 1 h' : ''}`,
      { source: 'serving-plans' },
    );
  } else if (modelMiss && !quota && !auth401 && !billing) {
    planModelMisses.set(`${envKey}:${p.servingPlanOrig?.model ?? ''}`, Date.now());
    logger.warn(
      `serving-plans: ${envKey} plan endpoint does not serve model "${p.model}" (HTTP ${status}) — serving it on the direct key; map it under Account → Admin → Endpoints → AI serving plans → Plan models`,
      { source: 'serving-plans' },
    );
  } else {
    await noteServingPlanFailure(envKey, turn); // records the persisted flip + metric
  }
  lastResolutions.set(envKey, { res: { leg: 'direct', decryptFailure: false, thresholdPreferred: false }, at: Date.now() });
  noteServingPlanRequest(envKey, 'direct');
  return { ...onDirectEndpoint(p), apiKey: directKey };
}

/** Write a leg change (the rare, authoritative path — a whole-row write is
 * safe here: it is idempotent, and a counter increment landing between the
 * read and write costs at most one soft-threshold tick; the AUTHORITATIVE
 * flip signal is the provider's own rejection, not the counters). Prunes
 * counter buckets strictly older than `today`. */
async function writeLegState(
  envKey: PlanProviderEnvKey,
  leg: 'plan' | 'direct',
  flippedAt: string | undefined,
  flippedReason: string | undefined,
  counters: Record<string, ServingPlanDayCounters> | undefined,
  today: string,
): Promise<void> {
  const current = normalizeState(await storeGet(STORE_NS, STATE_KEY).catch(() => null)) ?? { providers: {} };
  const merged = pruneCounters(counters ?? current.providers[envKey]?.counters, today);
  const keptQuota = current.providers[envKey]?.planQuota;
  // dcb7f66e: a leg flip must not drop the learned direct-leg refusals.
  const keptRefusals = current.providers[envKey]?.directRefused;
  current.providers[envKey] = {
    leg,
    ...(flippedAt ? { flippedAt } : {}),
    ...(flippedReason ? { flippedReason } : {}),
    ...(Object.keys(merged).length ? { counters: merged } : {}),
    ...(keptQuota ? { planQuota: keptQuota } : {}),
    ...(keptRefusals ? { directRefused: keptRefusals } : {}),
  };
  await storePut(STORE_NS, STATE_KEY, current as unknown as Record<string, unknown>);
  stateCache = null;
}

/** Record a PLAN-WINDOW quota verdict for a provider's plan key. Only the
 * plan-window class (isProviderPlanWindowQuota) — a per-minute rate limit is
 * not "the plan is spent". Rare, idempotent whole-row write (the writeLegState
 * rationale). Returns whether one was recorded. Never throws. */
export async function notePlanQuotaObservation(
  envKey: string,
  turn: { errorStatus?: number; errorMessage?: string; providerError?: string },
  source: string,
): Promise<boolean> {
  try {
    if (servingPlansDisabled()) return false;
    if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) return false;
    if (!isProviderPlanWindowQuota(turn)) return false;
    const text = `${turn.providerError ?? ''} ${turn.errorMessage ?? ''}`.trim();
    const resetText = parseQuotaResetText(text);
    const current = normalizeState(await storeGet(STORE_NS, STATE_KEY).catch(() => null)) ?? { providers: {} };
    const entry = current.providers[envKey as PlanProviderEnvKey] ?? { leg: 'plan' as const };
    // Ticket 5443e744: only the provider's OWN words move a live hold. A
    // resetless re-confirmation (DashScope's token-plan 429 carries no reset
    // stamp) used to rewrite `at`, sliding the 24 h TTL end forward on every
    // re-probe and re-arm — a sliding end is not "the hold's stated expiry"
    // (it never lapsed, and every spec re-emitted a plan_row_quota_hold leg-
    // change row per process per hour while the window was active). Keep the
    // existing entry until it lapses or a stamped verdict replaces it. A
    // past-dated stamp while still 429ing is not a future expiry either — it
    // keeps the live hold, and the lapse cycle recovers one window later.
    if (!resetText && quotaObservationHoldUntil(entry.planQuota) !== null) return true;
    // Ticket 70fe57a5: a STAMPED re-confirmation naming the SAME window (the
    // same parsed reset epoch — DashScope's monthly 429 repeats its reset
    // words verbatim on every ~30-min re-probe) is the same hold too. The
    // 5443e744 guard above only covered the resetless shape; a stamped
    // re-429 still rewrote `at`, which slides the 7-day cap end
    // (quotaObservationHoldUntil anchors it to `at`) forward in lockstep
    // with the re-probes and re-defeats the materiality dedupe ~1 row per
    // spec per process per hour (prod 2026-12-03: 253
    // serving_plan_leg_change rows in 24 h). Keep the existing entry until
    // it lapses; only a genuinely NEW window (a different parsed epoch)
    // replaces it.
    const existingStamp = entry.planQuota?.resetText ? quotaResetEpochMs(entry.planQuota.resetText) : null;
    if (
      resetText && existingStamp !== null && existingStamp === quotaResetEpochMs(resetText)
      && quotaObservationHoldUntil(entry.planQuota) !== null
    ) return true;
    entry.planQuota = {
      at: new Date().toISOString(),
      ...(typeof turn.errorStatus === 'number' ? { status: turn.errorStatus } : {}),
      message: (turn.providerError || turn.errorMessage || '').trim().slice(0, 400),
      ...(resetText ? { resetText } : {}),
      source: source.slice(0, 120),
    };
    current.providers[envKey as PlanProviderEnvKey] = entry;
    await storePut(STORE_NS, STATE_KEY, current as unknown as Record<string, unknown>);
    stateCache = null;
    return true;
  } catch {
    return false;
  }
}

/** Drop a recorded exhaustion (a served plan call / green plan probe / the
 * operator's reset proved or declared the quota usable). Never throws. */
export async function clearPlanQuotaObservation(envKey: string): Promise<void> {
  try {
    if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) return;
    const current = normalizeState(await storeGet(STORE_NS, STATE_KEY).catch(() => null));
    const entry = current?.providers[envKey as PlanProviderEnvKey];
    if (!current || !entry?.planQuota) return;
    delete entry.planQuota;
    await storePut(STORE_NS, STATE_KEY, current as unknown as Record<string, unknown>);
    stateCache = null;
  } catch { /* best-effort */ }
}

/** dcb7f66e — how long a recorded direct-leg refusal keeps the
 * pay-as-you-go leg off a spec: long enough to cover a whole plan-quota
 * window (the leg only exists while one is live), short enough that a vendor
 * granting the entitlement — or a re-keyed direct key — recovers by itself.
 * The operator's "switch back to plan now" clears it at once. */
const PLAN_DIRECT_REFUSAL_TTL_MS = 24 * 60 * 60_000;

function directRefusalLive(ref: ServingPlanDirectRefusal | undefined, now = Date.now()): boolean {
  if (!ref) return false;
  const at = Date.parse(ref.at);
  return Number.isFinite(at) && now - at < PLAN_DIRECT_REFUSAL_TTL_MS;
}

/** The live recorded refusal for a plan-row spec's model, else undefined. */
async function liveDirectRefusal(envKey: PlanProviderEnvKey, planModel: string): Promise<ServingPlanDirectRefusal | undefined> {
  const st = await getStateRow().catch(() => null);
  const ref = st?.providers[envKey]?.directRefused?.[planModel];
  return directRefusalLive(ref) ? ref : undefined;
}

/** dcb7f66e (2026-11-25): record that a plan-row spec's PAY-AS-YOU-GO leg was
 * REFUSED by the vendor's direct endpoint — the entitlement class (401/402/403;
 * Z.AI answers 403 code 1220 for coding-plan-only models like glm-5.4, which
 * the direct /models catalog still LISTS — a listing is not an entitlement).
 * With the refusal recorded (shared, cross-process), every process resolves
 * the spec to its plan row, whose own quota hold says the honest state (the
 * provider's 429 + reset) instead of a wrong-key-shaped 403 for the whole
 * window. Key-level statuses only: a 5xx or a rate/quota 429 is transient and
 * stays on the process-local 15-min failure latch. Rare, idempotent whole-row
 * write (the writeLegState rationale). Never throws. */
export async function notePlanRowDirectRefusal(
  spec: string | undefined | null,
  turn: { errorStatus?: number; errorMessage?: string; providerError?: string },
  source: string,
): Promise<boolean> {
  try {
    if (servingPlansDisabled()) return false;
    const s = String(spec ?? '');
    if (!s.includes(':')) return false;
    const label = s.split(':')[0];
    const envKey = PLAN_PROVIDER_ENV_KEYS.find((k) => planRegistryLabel(k) === label);
    if (!envKey) return false;
    const status = turn.errorStatus;
    if (status !== 401 && status !== 402 && status !== 403) return false;
    const planModel = s.slice(label.length + 1);
    const current = normalizeState(await storeGet(STORE_NS, STATE_KEY).catch(() => null)) ?? { providers: {} };
    const entry = current.providers[envKey] ?? { leg: 'plan' as const };
    entry.directRefused = {
      ...(entry.directRefused ?? {}),
      [planModel]: { at: new Date().toISOString(), status, message: (turn.providerError || turn.errorMessage || '').trim().slice(0, 400), source: source.slice(0, 120) },
    };
    current.providers[envKey] = entry;
    await storePut(STORE_NS, STATE_KEY, current as unknown as Record<string, unknown>);
    stateCache = null;
    void recordLoopMetric({
      kind: LOOP_METRIC_KINDS.SERVING_PLAN_LEG_CHANGE,
      meta: { provider: envKey, from: 'direct', to: 'plan', reason: 'plan_row_direct_refusal', spec: s, errorStatus: status },
    });
    logger.info(`serving-plans: ${s}'s pay-as-you-go leg was refused by the direct endpoint (HTTP ${status}) — the leg stays off this spec until the refusal clears; the plan row's own quota state is the honest failure`, { source: 'serving-plans' });
    return true;
  } catch {
    return false;
  }
}

/** Drop a provider's recorded direct-leg refusals (the operator's leg reset —
 * a fixed direct key or a granted entitlement re-arms the pay-as-you-go
 * leg). Never throws. */
async function clearPlanDirectRefusals(envKey: string): Promise<void> {
  try {
    if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) return;
    const current = normalizeState(await storeGet(STORE_NS, STATE_KEY).catch(() => null));
    const entry = current?.providers[envKey as PlanProviderEnvKey];
    if (!current || !entry?.directRefused) return;
    delete entry.directRefused;
    await storePut(STORE_NS, STATE_KEY, current as unknown as Record<string, unknown>);
    stateCache = null;
  } catch { /* best-effort */ }
}

/** A failed call against a REGISTRY spec ('zai-plan:glm-5.3-flash' — the row
 * Register created; it calls the plan endpoint with the plan key directly and
 * never passes through the ladder). When its label is a plan row and the
 * failure is a plan-window verdict, record it for that provider and return a
 * plain-language hint for the caller's error line; else null. */
export async function notePlanRegistryFailure(
  spec: string | undefined | null,
  turn: { errorStatus?: number; errorMessage?: string; providerError?: string },
  source: string,
): Promise<string | null> {
  const s = String(spec ?? '');
  if (!s.includes(':')) return null;
  const label = s.split(':')[0];
  const envKey = PLAN_PROVIDER_ENV_KEYS.find((k) => planRegistryLabel(k) === label);
  if (!envKey) return null;
  const recorded = await notePlanQuotaObservation(envKey, turn, `${source} — ${s}`);
  if (!recorded) return null;
  const cfg = await getConfigRow().catch(() => null);
  const hasDirect = !!cfg?.enabled && !!cfg.providers[envKey]?.enabled && !!cfg.providers[envKey]?.directKeyEnc;
  const modelId = s.slice(label.length + 1);
  // 2026-11-25: a plan row now has a pay-as-you-go leg of its own. Say so when
  // it applies — the old line told the admin to re-seat for nothing.
  const direct = await planRowDirectTarget(s, { cachedOnly: true }).catch(() => ({ verdict: 'catalog_unknown' as PlanRowDirectVerdict, directModel: undefined as string | undefined }));
  if (direct.verdict === 'ok') {
    return `The coding plan's quota is spent. This seat ("${s}") now serves the same model on the pay-as-you-go key${direct.directModel && direct.directModel !== modelId ? ` (as "${direct.directModel}")` : ''} until the plan resets, then returns to the plan by itself — the call that hit the limit finished on the seat's fallback.`;
  }
  const whyNoLeg = direct.verdict === 'not_listed'
    ? ` for "${modelId}" (the pay-as-you-go API does not list that model)`
    : direct.verdict === 'plan_only'
      ? ` for "${modelId}" (that model is coding-plan-only — the pay-as-you-go key is not entitled to serve it)`
      : direct.verdict === 'direct_refused'
        ? ` for "${modelId}" (the pay-as-you-go endpoint refused it on the direct key — the refusal is recorded and clears with the leg reset)`
        : '';
  return `The coding plan's quota is spent. This seat is pinned to the plan endpoint ("${label}"), which has NO pay-as-you-go failover${whyNoLeg} — it fails until the plan resets. `
    + (hasDirect
      ? `To keep it serving now, pick the built-in "${modelId}" instead (if listed): built-in models fail over to the direct key automatically — or add a custom fallback.`
      : `Add a direct pay-as-you-go key under AI serving plans and pick the built-in "${modelId}" (if listed), or add a custom fallback.`);
}

/** fed575f9: the SHARED plan-quota latch's hold end (epoch ms) for a REGISTRY
 * spec's provider ('moonshot-plan:k3.1-pro' → MOONSHOT_API_KEY's state row),
 * or null when no live verdict holds. The runtime read of the reset stamp is
 * quotaObservationHoldUntil (the ONE shared interpretation — the same UTC
 * read planQuotaActive documents), so the process-local cooldown breaker and
 * this cross-process row can never disagree about when a plan window ends.
 * Never throws. */
export async function planRegistryQuotaHoldUntil(spec: string | undefined | null): Promise<number | null> {
  try {
    const s = String(spec ?? '');
    if (!s.includes(':')) return null;
    const label = s.split(':')[0];
    const envKey = PLAN_PROVIDER_ENV_KEYS.find((k) => planRegistryLabel(k) === label);
    if (!envKey) return null;
    const st = await getStateRow().catch(() => null);
    const quota = st?.providers[envKey]?.planQuota ?? null;
    return quotaObservationHoldUntil(quota);
  } catch {
    return null;
  }
}

/** ── A PLAN ROW'S PAY-AS-YOU-GO LEG (owner 2026-11-25: "the proper coding →
 * payg routing works no matter what so we save money whenever possible") ────
 * A seat pinned to a plan REGISTRY spec ('zai-plan:glm-5.3',
 * 'dashscope-plan:qwen4-max') called the plan endpoint and nothing else: when
 * the plan's window was spent it ran on its seat fallback — a DIFFERENT model
 * — until the reset, while the same vendor's pay-as-you-go key sat unused
 * (prod 2026-11-25: Z.AI and Moonshot both at their weekly limits, the
 * Reviewer finishing on another model). The built-in ladder above could not
 * help: it re-keys BUILT-IN model ids only.
 *
 * Now the resolver (coding-model.ts) asks planRegistryDirectLeg(spec) for
 * every plan-row spec. It answers with the vendor's direct endpoint + the
 * direct key + the same model ONLY while all of these hold:
 *   - the plan's quota hold is live (the shared state row above, or the
 *     asking process's own breaker) — otherwise the plan row serves, which is
 *     the prepaid, cheapest leg;
 *   - the provider's ladder is enabled and a direct key exists (the stored
 *     one, else the env built-in key);
 *   - the vendor's direct API LISTS the model (its own GET /models, cached
 *     6 h) — under the same id, or under the id the "Plan models" map names
 *     for it (that map reads ours=plan id, so it also translates backwards).
 * A model the direct API does not list keeps today's behaviour (the seat's
 * fallback chain). Nothing is hardcoded per model: whatever a plan row lists
 * gets the leg, including models registered later.
 *
 * Back to the plan by itself: the leg lapses with the hold, and while it is
 * in use one background one-token call per provider per 30 min asks the plan
 * row whether its quota is usable again (served ⇒ the hold is cleared and
 * every spec returns to the plan; refused for quota ⇒ the hold is refreshed).
 * Kill switch: PLAN_ROW_DIRECT_LEG_DISABLED=1 (plan rows call the plan
 * endpoint only, exactly as before). */
export function planRowDirectLegDisabled(): boolean {
  const v = String(process.env.PLAN_ROW_DIRECT_LEG_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** Each vendor's direct (pay-as-you-go) OpenAI-compatible base URL — the same
 * hosts the built-in provider table calls (coding-model.ts resolveProvider). */
export const PLAN_DIRECT_BASE_URLS: Record<PlanProviderEnvKey, string> = {
  MOONSHOT_API_KEY: 'https://api.moonshot.ai/v1',
  DASHSCOPE_API_KEY: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  ZAI_API_KEY: 'https://api.z.ai/api/paas/v4',
  DEEPSEEK_API_KEY: 'https://api.deepseek.com',
};

/** The family prefix a vendor's DIRECT API puts on ids its plan lists without
 * it. Verified 2026-11-25 (prod read ATP1125C): the Kimi plan lists `k3`,
 * `k3-256k`, `k3.1-pro`, `k3.1-pro-highspeed`; the direct API's built-in is
 * `kimi-k3`. Plan-only aliases (`kimi-for-coding`) have no direct twin and
 * keep the "Plan models" map as their only route. */
export const PLAN_DIRECT_ID_PREFIXES: Partial<Record<PlanProviderEnvKey, string>> = {
  MOONSHOT_API_KEY: 'kimi-',
};

/** Why a plan-row spec has (or lacks) a pay-as-you-go leg — the admin panel
 * prints it per pinned seat, so "no leg" is never a silent state. */
export type PlanRowDirectVerdict =
  | 'ok'               // the direct API lists the model — the leg serves while the plan is spent
  | 'off'              // kill switch / serving plans disabled
  | 'not_plan_row'     // not a '<vendor>-plan:<model>' spec
  | 'ladder_off'       // the provider (or the whole ladder) is not enabled
  | 'no_direct_key'    // neither a stored direct key nor the env key
  | 'catalog_unknown'  // the direct API's model list could not be read just now
  | 'not_listed'       // the direct API does not list this model (nor its mapped id)
  | 'plan_only'        // dcb7f66e: coding-plan-only model — the direct key is NOT entitled to serve it (Z.AI glm-5.4, 403/1220)
  | 'direct_refused';  // dcb7f66e: the direct endpoint refused this model on the direct key (recorded, shared, TTL)

const DIRECT_CATALOG_TTL_MS = 6 * 60 * 60_000;
const DIRECT_CATALOG_RETRY_MS = 10 * 60_000;
const directCatalogs = new Map<PlanProviderEnvKey, { at: number; ids: Set<string> | null }>();
const directCatalogInflight = new Map<PlanProviderEnvKey, Promise<Set<string> | null>>();

/** The model ids the vendor's DIRECT API lists (null = could not be read;
 * retried after 10 min). One fetch per provider per process per 6 h; callers
 * racing a cold cache share the one request. Never throws. */
async function directCatalogIds(envKey: PlanProviderEnvKey, directKey: string): Promise<Set<string> | null> {
  const hit = directCatalogs.get(envKey);
  if (hit && Date.now() - hit.at < (hit.ids ? DIRECT_CATALOG_TTL_MS : DIRECT_CATALOG_RETRY_MS)) return hit.ids;
  const running = directCatalogInflight.get(envKey);
  if (running) return running;
  const fetched = (async (): Promise<Set<string> | null> => {
    let ids: Set<string> | null = null;
    try {
      const res = await fetch(providerModelsUrl(envKey), { headers: providerAuthHeaders(directKey, envKey), signal: AbortSignal.timeout(6_000) });
      if (res.ok) {
        const j = await Promise.resolve().then(() => res.json()).catch(() => null) as { data?: Array<{ id?: unknown }> } | null;
        const list = Array.isArray(j?.data) ? j!.data!.map((m) => m?.id).filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
        if (list.length) ids = new Set(list);
      }
    } catch {
      ids = null;
    }
    directCatalogs.set(envKey, { at: Date.now(), ids });
    directCatalogInflight.delete(envKey);
    return ids;
  })();
  directCatalogInflight.set(envKey, fetched);
  return fetched;
}

/** Where a plan-row spec would be served on pay-as-you-go, and why not when
 * it would not. Ignores the quota hold (the panel asks this while the plan is
 * healthy too). Never throws. */
export async function planRowDirectTarget(spec: string | undefined | null, opts?: { cachedOnly?: boolean }): Promise<{
  verdict: PlanRowDirectVerdict;
  envKey?: PlanProviderEnvKey;
  planModel?: string;
  directModel?: string;
  apiKey?: string;
}> {
  try {
    if (planRowDirectLegDisabled() || servingPlansDisabled()) return { verdict: 'off' };
    const s = String(spec ?? '');
    const at = s.indexOf(':');
    if (at <= 0) return { verdict: 'not_plan_row' };
    const label = s.slice(0, at);
    const envKey = PLAN_PROVIDER_ENV_KEYS.find((k) => planRegistryLabel(k) === label);
    if (!envKey) return { verdict: 'not_plan_row' };
    const planModel = s.slice(at + 1);
    const cfg = await getConfigRow().catch(() => null);
    const pc = cfg?.providers[envKey];
    if (!cfg?.enabled || !pc?.enabled) return { verdict: 'ladder_off', envKey, planModel };
    const apiKey = safeDecrypt(pc.directKeyEnc) ?? (process.env[envKey] || null);
    if (!apiKey) return { verdict: 'no_direct_key', envKey, planModel };
    // dcb7f66e: a catalog LISTING is not an ENTITLEMENT. Known coding-plan-
    // only models first (no network call), then the learned shared refusal —
    // either way the pay-as-you-go leg stays OFF this spec: it resolves to
    // its plan row, whose quota hold carries the honest state (429 + reset)
    // instead of a wrong-key-shaped 403 for the whole quota window.
    if (PLAN_ONLY_MODEL_IDS[envKey]?.includes(planModel)) return { verdict: 'plan_only', envKey, planModel };
    const refusal = await liveDirectRefusal(envKey, planModel);
    if (refusal) return { verdict: 'direct_refused', envKey, planModel };
    // cachedOnly: a caller on an error path (the spent-plan hint) must never
    // add a network call of its own — it reads what the run path already fetched.
    const ids = opts?.cachedOnly ? (directCatalogs.get(envKey)?.ids ?? null) : await directCatalogIds(envKey, apiKey);
    if (!ids) return { verdict: 'catalog_unknown', envKey, planModel };
    // "Plan models" maps OURS → the plan's id; read backwards it names the
    // direct id of a plan model that is called something else over there.
    const mapped = Object.entries(pc.planModels ?? {}).find(([, planId]) => planId === planModel)?.[0];
    // 2026-11-25: a vendor whose plan drops its family prefix (Kimi's coding
    // plan lists `k3`, the direct API `kimi-k3`) — the prefixed id counts only
    // when the direct API itself lists it.
    const prefix = PLAN_DIRECT_ID_PREFIXES[envKey];
    const prefixed = prefix && !planModel.toLowerCase().startsWith(prefix) ? `${prefix}${planModel}` : undefined;
    const directModel = ids.has(planModel) ? planModel : mapped && ids.has(mapped) ? mapped : prefixed && ids.has(prefixed) ? prefixed : undefined;
    if (!directModel) return { verdict: 'not_listed', envKey, planModel };
    return { verdict: 'ok', envKey, planModel, directModel, apiKey };
  } catch {
    return { verdict: 'catalog_unknown' };
  }
}

/** Ticket 5443e744: how far a hold's end must move (either direction) before
 * the note below treats it as a DIFFERENT window. A TTL refresh that slides
 * the end by minutes, or a re-probe that re-arms within the same window, is
 * the same hold; a fresh verdict (a new stamped end, or a re-arm after a
 * lapse) is materially different and emits exactly one new row. */
const PLAN_ROW_DIRECT_NOTE_MATERIAL_MS = 60 * 60_000;
const planRowDirectNotedAt = new Map<string, { at: number; holdUntil: number }>();

/** Ticket 70fe57a5 fix-forward (2026-12-05): the materiality map above is
 * per-PROCESS, and prod kept churning anyway — every deploy wave bounces the
 * workers, and a fresh process starts with an EMPTY map, so it re-emits one
 * row per live spec per window (measured 2026-12-04→05: five waves in 6 h →
 * 44 rows/6 h vs the ≤40 bar, every residual row restart-shaped, the hold
 * ends themselves constant since 93935af). The reservation below closes that
 * hole across processes: a Redis SET NX EX on the STABLE window identity
 * (spec + hold-end epoch — the value the sighting-anchored cap made
 * constant), TTL'd until the hold ends, so a genuinely new window (a new
 * stamped end, or a re-arm after a lapse) still emits exactly one row.
 *
 * Fail-OPEN on every miss shape — no REDIS_URL, a jest worker, a client that
 * is not ready, any error, a 3 s timeout: the note degrades to the
 * per-process map alone (never worse than before this fix, and a telemetry
 * reservation must never block or delay a turn). The lazy require is the
 * effort-latch idiom: config/redis validates the whole env at import and
 * process.exit(1)s on a ZodError, which no jest worker may ever hit.
 *
 * Degradation ladder, completed (review NIT-4): prod Redis runs with
 * `maxmemory 256mb allkeys-lru`, so under memory pressure a claim can be
 * EVICTED early — that re-emits one duplicate row per eviction (the
 * fail-open direction, never suppression), bounded by the pre-change
 * per-process volume. A Redis restart (the blue-green flip keeps the shared
 * admin-redis-prod container + appendonly volume running) is the covered
 * case: claims survive exactly the restart class this exists to dedupe. */
const PLAN_ROW_NOTE_REDIS_TIMEOUT_MS = 3_000;
/** The reservation lives exactly as long as the window it names (capped): a
 * re-arm after a lapse is a NEW occurrence of even the same epoch and must
 * emit again. Plan holds are ≤7 d, so the cap is belt-and-braces. */
const PLAN_ROW_NOTE_TTL_CAP_MS = 30 * 24 * 60 * 60_000;
const PLAN_ROW_NOTE_REDIS_PREFIX = 'cm:plan-row-note:';

/** The slice of the node-redis v4 client this reservation needs (tests inject a fake). */
export interface PlanRowNoteRedis {
  isReady?: boolean;
  set(key: string, value: string, opts: { NX: true; EX: number }): Promise<unknown>;
}

let planRowNoteRedisOverride: PlanRowNoteRedis | null | undefined;
/** Test seam: a fake client (or null = "no Redis"); undefined restores the real lookup. */
export function __setPlanRowNoteRedisForTest(client: PlanRowNoteRedis | null | undefined): void {
  planRowNoteRedisOverride = client;
}

function planRowNoteRedis(): PlanRowNoteRedis | null {
  if (planRowNoteRedisOverride !== undefined) return planRowNoteRedisOverride;
  if (process.env.JEST_WORKER_ID) return null;
  if (!process.env.REDIS_URL) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const client = require('../../../config/redis').default as PlanRowNoteRedis | undefined;
    // node-redis queues commands while disconnected — a not-ready client would park the note forever: fail open instead.
    return client && client.isReady === true && typeof client.set === 'function' ? client : null;
  } catch { return null; }
}

/** Reserve the right to emit the row for THIS window (spec + hold end). True
 * = this process emits (reservation acquired, or no durable layer → today's
 * per-process semantics); false = another process already emitted this exact
 * window — the restart churn this exists to stop. Never throws. */
async function reservePlanRowDirectNote(spec: string, holdUntil: number): Promise<boolean> {
  try {
    const redis = planRowNoteRedis();
    if (!redis) return true;
    const ttlMs = Math.min(Math.max(holdUntil - Date.now(), 1_000), PLAN_ROW_NOTE_TTL_CAP_MS);
    const key = `${PLAN_ROW_NOTE_REDIS_PREFIX}${spec}:${holdUntil}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply: unknown = await Promise.race([
      redis.set(key, String(process.pid), { NX: true, EX: Math.ceil(ttlMs / 1000) }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`plan-row-note redis set exceeded ${PLAN_ROW_NOTE_REDIS_TIMEOUT_MS}ms`)), PLAN_ROW_NOTE_REDIS_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    return reply === 'OK'; // null ⇒ the window is already claimed by another process
  } catch {
    return true; // fail-open: an unavailable durable layer never suppresses a row
  }
}

/** One leg-change row per spec per HOLD WINDOW, not per wall-clock hour and
 * never per call: the row says "this spec is served on the direct key while
 * the plan's quota hold lasts" — an ongoing state, not an event. Prod ran 3+
 * processes each re-emitting per spec per hour (dashscope-plan 2026-11-29:
 * ~25 rows in 3 h for 5 specs, read as repeated plan→direct "flips" inside
 * ONE hold window), so the dedupe keys on the hold's END: the same window
 * (an unchanged end, or one that moved by less than the materiality
 * threshold) never re-emits; a materially different end emits one row — and
 * since the 70fe57a5 fix-forward (2026-12-05), ONE per window per FLEET, not
 * per process: the Redis reservation above makes a restarted process find
 * the window already claimed and stay silent. The row carries the window's
 * end so the reader can see WHICH window it belongs to. */
function notePlanRowDirectServe(envKey: PlanProviderEnvKey, spec: string, directModel: string, holdUntil: number): void {
  try {
    const last = planRowDirectNotedAt.get(spec);
    if (last && Math.abs(holdUntil - last.holdUntil) < PLAN_ROW_DIRECT_NOTE_MATERIAL_MS) return;
    // Mark the process-local window SYNCHRONOUSLY (the fast path above keeps
    // answering without a Redis round-trip), then let the durable reservation
    // decide whether THIS process is the one that emits.
    planRowDirectNotedAt.set(spec, { at: Date.now(), holdUntil });
    void reservePlanRowDirectNote(spec, holdUntil)
      .then((reserved) => {
        if (!reserved) return; // another process already emitted this exact window
        void recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SERVING_PLAN_LEG_CHANGE,
          meta: { provider: envKey, from: 'plan', to: 'direct', reason: 'plan_row_quota_hold', spec, directModel, holdUntil: new Date(holdUntil).toISOString() },
        });
        logger.info(`serving-plans: ${spec} is served on the ${envKey} pay-as-you-go key (model "${directModel}") until the plan's quota hold ends (${new Date(holdUntil).toISOString()})`, { source: 'serving-plans' });
      })
      .catch(() => { /* telemetry is best-effort */ });
  } catch { /* telemetry is best-effort */ }
}

const PLAN_ROW_REPROBE_INTERVAL_MS = 30 * 60_000;
const planRowReprobeAt = new Map<PlanProviderEnvKey, number>();
const builtInPlanReprobeAt = new Map<PlanProviderEnvKey, number>();
const builtInPlanReprobeInflight = new Set<PlanProviderEnvKey>();

/** Ask the built-in ladder's PLAN endpoint, with one token, whether the
 * provider's plan leg is usable again (mirror of reprobePlanRow for built-in
 * seats so a single intra-day 429 never strands the ladder on pay-as-you-go
 * until UTC midnight). Served ⇒ reverts leg 'direct'→'plan' and clears any
 * recorded plan quota observation; quota/401/billing refusal ⇒ keeps 'direct'
 * and records any stamped quota observation (without sliding resetless TTLs);
 * anything else ⇒ no-op. Never throws. */
export async function reprobeBuiltInPlanLeg(
  envKey: PlanProviderEnvKey,
  target?: { url?: string; model?: string },
): Promise<'served' | 'spent' | 'unknown'> {
  if (servingPlansDisabled()) return 'unknown';
  if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey)) return 'unknown';
  if (builtInPlanReprobeInflight.has(envKey)) return 'unknown';
  builtInPlanReprobeInflight.add(envKey);
  try {
    const cfg = await getConfigRow().catch(() => null);
    if (!cfg?.enabled) return 'unknown';
    const pc = cfg.providers[envKey];
    if (!pc?.enabled) return 'unknown';
    const planKey = safeDecrypt(pc.planKeyEnc);
    if (!planKey) return 'unknown';
    const st = await getStateRow().catch(() => null);
    if (st?.providers[envKey]?.leg !== 'direct') return 'unknown';

    const planBase = effectivePlanBaseUrl(envKey, pc);
    const url = target?.url || (planBase ? `${planBase}/chat/completions` : `${PLAN_DIRECT_BASE_URLS[envKey]}/chat/completions`);
    const mappedFirst = pc.planModels ? Object.values(pc.planModels).find((m) => typeof m === 'string' && m.trim()) : undefined;
    const model = target?.model || mappedFirst || PLAN_BUILTIN_MODEL_IDS[envKey]?.[0];
    if (!url || !model) return 'unknown';

    const res = await fetch(url, {
      method: 'POST',
      headers: providerAuthHeaders(planKey, url, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      await writeLegState(envKey, 'plan', undefined, undefined, st.providers[envKey]?.counters, utcDateKey());
      await clearPlanQuotaObservation(envKey);
      lastResolutions.delete(envKey);
      builtInPlanReprobeAt.delete(envKey);
      noteLegChangeMetric(envKey, 'direct', 'plan', 'builtin_plan_reprobe_served');
      logger.info(
        `serving-plans: ${envKey} built-in plan leg re-probe succeeded (model "${model}") — reverted from direct back to plan`,
        { source: 'serving-plans' },
      );
      return 'served';
    }
    const body = await res.text().catch(() => '');
    const safeBody = safeBodySlice(body, planKey);
    const turn = { errorStatus: res.status, providerError: safeBody };
    const recorded = await notePlanQuotaObservation(envKey, turn, `built-in ladder re-probe — ${model}`);
    const stillFlipClass = recorded || isProviderQuotaRejection(turn) || res.status === 401 || LEAD_BILLING_RE.test(safeBody);
    return stillFlipClass ? 'spent' : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    builtInPlanReprobeInflight.delete(envKey);
  }
}

function scheduleBuiltInPlanReprobe(
  envKey: PlanProviderEnvKey,
  target: { url: string; model: string },
  flippedAt?: string,
): void {
  const now = Date.now();
  const last = builtInPlanReprobeAt.get(envKey);
  if (last === undefined) {
    const flippedAtMs = typeof flippedAt === 'string' ? Date.parse(flippedAt) : NaN;
    if (!Number.isFinite(flippedAtMs)) {
      builtInPlanReprobeAt.set(envKey, now);
      return;
    }
    if (now - flippedAtMs < PLAN_ROW_REPROBE_INTERVAL_MS) {
      builtInPlanReprobeAt.set(envKey, flippedAtMs);
      return;
    }
  } else if (now - last < PLAN_ROW_REPROBE_INTERVAL_MS) {
    return;
  }
  if (builtInPlanReprobeInflight.has(envKey)) return;
  builtInPlanReprobeAt.set(envKey, now);
  void reprobeBuiltInPlanLeg(envKey, target).catch(() => undefined);
}

/** Ask the plan row itself, with one token, whether its quota is usable
 * again. Served ⇒ the recorded exhaustion is cleared (every spec on that plan
 * returns to the plan leg, and any persisted built-in 'direct' leg for the
 * same provider also reverts to 'plan'); refused for quota ⇒ a verdict
 * carrying a DIFFERENT reset epoch refreshes the hold with those words,
 * while a same-epoch or resetless refusal keeps the existing end (tickets
 * 5443e744 and 70fe57a5 — the end must never slide forward per re-probe);
 * anything else ⇒ nothing changes. Never throws. */
export async function reprobePlanRow(envKey: PlanProviderEnvKey, spec: string): Promise<'served' | 'spent' | 'unknown'> {
  try {
    const ep = await import('./model-endpoints.service');
    const reg = await ep.resolveRegistryModel(spec).catch(() => null);
    if (!reg || !reg.apiKey || !reg.url) return 'unknown';
    const res = await fetch(reg.url, {
      method: 'POST',
      headers: providerAuthHeaders(reg.apiKey, reg.url, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: reg.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      await clearPlanQuotaObservation(envKey);
      const st = await getStateRow().catch(() => null);
      if (st?.providers[envKey]?.leg === 'direct') {
        await writeLegState(envKey, 'plan', undefined, undefined, st.providers[envKey]?.counters, utcDateKey()).catch(() => {});
        lastResolutions.delete(envKey);
        builtInPlanReprobeAt.delete(envKey);
      }
      void recordLoopMetric({
        kind: LOOP_METRIC_KINDS.SERVING_PLAN_LEG_CHANGE,
        meta: { provider: envKey, from: 'direct', to: 'plan', reason: 'plan_row_reprobe_served', spec },
      });
      return 'served';
    }
    const body = await res.text().catch(() => '');
    const recorded = await notePlanQuotaObservation(envKey, { errorStatus: res.status, providerError: safeBodySlice(body, reg.apiKey) }, `plan row re-probe — ${spec}`);
    return recorded ? 'spent' : 'unknown';
  } catch {
    return 'unknown';
  }
}

function schedulePlanRowReprobe(envKey: PlanProviderEnvKey, spec: string): void {
  const now = Date.now();
  const last = planRowReprobeAt.get(envKey);
  // First sight in this process: the verdict is fresh, so the first re-probe
  // waits one full interval.
  if (last === undefined) { planRowReprobeAt.set(envKey, now); return; }
  if (now - last < PLAN_ROW_REPROBE_INTERVAL_MS) return;
  planRowReprobeAt.set(envKey, now);
  void reprobePlanRow(envKey, spec).catch(() => undefined);
}

/** Test hook. */
export function clearPlanRowDirectCaches(): void {
  directCatalogs.clear();
  directCatalogInflight.clear();
  planRowDirectNotedAt.clear();
  planRowReprobeAt.clear();
  builtInPlanReprobeAt.clear();
  builtInPlanReprobeInflight.clear();
}

/** 2026-11-25 — plan-row specs that cannot answer right now: their plan's
 * quota hold is live AND they have no pay-as-you-go leg (the direct API does
 * not list them, no direct key, the leg is switched off, or the leg just
 * failed). spec → hold end (epoch ms). The model catalog marks these
 * unservable so no automatic picker chooses them. Reads cached verdicts only
 * (never a network call on a turn's path); a spec whose direct catalog has not
 * been read yet is NOT reported (fail-open) and is warmed in the background.
 * Never throws. */
export async function planRowsHeldWithoutLeg(specs: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const holdByLabel = new Map<string, number | null>();
    for (const spec of specs) {
      const at = spec.indexOf(':');
      if (at <= 0) continue;
      const label = spec.slice(0, at);
      if (!PLAN_PROVIDER_ENV_KEYS.some((k) => planRegistryLabel(k) === label)) continue;
      if (!holdByLabel.has(label)) holdByLabel.set(label, await planRegistryQuotaHoldUntil(spec).catch(() => null));
      const hold = holdByLabel.get(label);
      if (!hold) continue;
      const t = await planRowDirectTarget(spec, { cachedOnly: true });
      if (t.verdict === 'catalog_unknown') { void planRowDirectTarget(spec).catch(() => undefined); continue; }
      if (t.verdict === 'ok' && !servingPlanRowDirectLatched(spec, Date.now())) continue;
      if (t.verdict === 'not_plan_row') continue;
      out.set(spec, hold);
    }
  } catch { /* fail-open: report nothing */ }
  return out;
}

/** The runtime read: the pay-as-you-go leg for this plan-row spec while its
 * plan's quota hold is live, else null. `localHoldUntil` is the asking
 * process's own breaker hold for the plan row (the process that SAW the
 * rejection holds it before — or even without — the shared row). Never throws. */
export async function planRegistryDirectLeg(
  spec: string | undefined | null,
  opts?: { localHoldUntil?: number | null },
): Promise<{ envKey: PlanProviderEnvKey; url: string; apiKey: string; model: string; planModel: string; holdUntil: number } | null> {
  try {
    const s = String(spec ?? '');
    if (!s.includes(':') || planRowDirectLegDisabled()) return null;
    const shared = await planRegistryQuotaHoldUntil(s);
    const local = typeof opts?.localHoldUntil === 'number' && opts.localHoldUntil > Date.now() ? opts.localHoldUntil : null;
    const holdUntil = shared ?? local;
    if (!holdUntil) return null; // the plan is not known spent — the plan row serves
    const t = await planRowDirectTarget(s);
    if (t.verdict !== 'ok' || !t.envKey || !t.directModel || !t.apiKey || !t.planModel) return null;
    notePlanRowDirectServe(t.envKey, s, t.directModel, holdUntil);
    schedulePlanRowReprobe(t.envKey, s);
    return {
      envKey: t.envKey,
      url: `${PLAN_DIRECT_BASE_URLS[t.envKey]}/chat/completions`,
      apiKey: t.apiKey,
      model: t.directModel,
      planModel: t.planModel,
      holdUntil,
    };
  } catch {
    return null;
  }
}

function pruneCounters(counters: Record<string, ServingPlanDayCounters> | undefined, keepFrom: string): Record<string, ServingPlanDayCounters> {
  const out: Record<string, ServingPlanDayCounters> = {};
  if (counters) {
    for (const [d, c] of Object.entries(counters)) {
      if (d >= keepFrom) out[d] = c;
    }
  }
  return out;
}

/** ── admin: "switch back to plan now" (POST /admin/serving-plans/:envKey/reset-leg)
 * A plan→direct flip otherwise stands until the UTC day rolls — right for a
 * spent quota, wrong after the operator FIXED the cause (a corrected key or
 * base URL). Puts the provider back on the plan leg at once, keeping today's
 * counters; other processes follow within the 5 s state cache. If the quota
 * really is spent, the provider's next rejection simply flips it again. */
export async function resetServingPlanLeg(envKey: string): Promise<{ ok: boolean; error?: string }> {
  if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) return { ok: false, error: 'unknown provider env key' };
  const st = await getStateRow().catch(() => null);
  const was = st?.providers[envKey as PlanProviderEnvKey]?.leg === 'direct' ? 'direct' : 'plan';
  await writeLegState(envKey as PlanProviderEnvKey, 'plan', undefined, undefined, st?.providers[envKey as PlanProviderEnvKey]?.counters, utcDateKey());
  await clearPlanQuotaObservation(envKey); // the operator declared the plan usable; a real rejection re-records it
  await clearPlanDirectRefusals(envKey); // dcb7f66e: a fixed direct key / granted entitlement re-arms the pay-as-you-go leg
  for (const k of [...planModelMisses.keys(), ...planRejectStreak.keys()]) {
    if (k.startsWith(`${envKey}:`)) { planModelMisses.delete(k); planRejectStreak.delete(k); }
  }
  lastResolutions.delete(envKey);
  builtInPlanReprobeAt.delete(envKey as PlanProviderEnvKey);
  if (was === 'direct') noteLegChangeMetric(envKey, 'direct', 'plan', 'manual_reset');
  return { ok: true };
}

/** ── admin: register the PLAN endpoint into the model-endpoints registry
 * (ticket 626cb6fc, POST /admin/serving-plans/:envKey/register) ────────────
 *
 * The disconnection this closes: the ladder re-keys the BUILT-IN table's env
 * keys (same models, same built-in ids) — it never creates a NEW selectable
 * model. An owner who filled in a coding-plan key and watched the leg test
 * go green reasonably read that as "the plan's models were added platform-
 * wide", but Account → Admin → Endpoints → Model roles still listed only the
 * built-ins + whatever was already in model_endpoints: a green test proved
 * the KEY and registered NOTHING.
 *
 * This is the SUGGESTION-1 half of the ticket (one-click "Register this
 * model for seats" next to the green test — NOT auto-registration on test:
 * a test is a read-only probe and must stay one; which plan models deserve
 * SEATS is an operator judgment this button records). It creates ONE
 * model_endpoints row per provider:
 *   label        'moonshot-plan' | 'dashscope-plan' | 'zai-plan' | 'deepseek-plan'
 *   baseUrl      the plan leg's effective base URL (the ladder probes this
 *                exact URL — the registry row serves the same endpoint)
 *   apiKey       the stored PLAN key, re-encrypted into the registry's own
 *                ciphertext (the two stores share the AES scheme; a future
 *                rotation of one leaves the other fail-open, never poison)
 *   models       the provider's planModels MAPPING TARGETS when set (the ids
 *                the plan actually serves — kimi-for-coding etc.), else the
 *                ids the client watched the leg test list green (passed by
 *                the panel) or this process's last green listing, else the
 *                built-in id table as a hint. Each entry is chat-kind (the
 *                admin's Detect/refresh flow refines capabilities later).
 *
 * Idempotent: an existing row with the same label UPDATES (baseUrl / key /
 * models refreshed, enabled set true — re-registering a plan you want
 * selectable re-enables a previously disabled row), so the button is safe to
 * press again after re-keying the plan. The response names the specs to pick
 * from. */
export interface ServingPlanRegisterResult {
  ok: boolean;
  label?: string;
  baseUrl?: string;
  /** The full '<label>:<modelId>' specs the row now offers. */
  specs?: string[];
  /** The model ids on the row (short form, for the toast). */
  models?: string[];
  updated?: boolean;
  /** Ticket ec60ea61 — the reconcile diff when an existing row was updated
   * from a listing (added / retired / unretired ids; absent on a create). */
  sync?: { added: string[]; retired: string[]; unretired: string[] };
  /** Why the LIVE catalog fetch was skipped or failed (the register still
   * completed from the mapping / client listing / built-in hint). */
  catalogError?: string;
  error?: string;
  /** 2026-11-25: the configured plan host refused the key, but another plan
   * product of the same vendor accepts it — the base URL to switch to. */
  suggestBaseUrl?: { name: string; url: string };
}

/** The registry label this provider's plan endpoint registers under. */
export function planRegistryLabel(envKey: PlanProviderEnvKey): string {
  const vendor = envKey.replace(/_API_KEY$/, '').toLowerCase();
  return `${vendor}-plan`;
}

/** Built-in model ids each provider's plan leg is known to serve — the LAST
 * RESORT when neither a mapping, nor a client/same-process listing, nor a
 * live catalog fetch produced one (an offline plan endpoint at register
 * time). Verified against each plan's LIVE GET /models on 2026-11-15
 * (ticket ec60ea61 — the previous DashScope hint 'qwen3.6-27b' is NOT on
 * the plan's own catalog, so a no-listing register wrote a model the plan
 * cannot serve; the plan serves the 6 models below, 2026-11-15 read).
 * ZAI re-read 2026-11-24: the live coding-plan /models catalog lists 13 ids —
 * glm-5.4 joined 2026-11-23 and is CODING-PLAN-ONLY (the pay-as-you-go Model
 * API 403s it, code 1220), which is exactly this plan-route hint's job;
 * 'glm-5.4[1m]' is the Anthropic-route 1M-context spelling and answers 400
 * 'Unknown Model' (code 1211) on the OpenAI-compatible plan route, so it
 * must never appear here.
 * Order = suggestion order. Staleness here is surfaced (never silent) by
 * the catalog staleness note — press Register or Test to refresh. */
export const PLAN_BUILTIN_MODEL_IDS: Record<PlanProviderEnvKey, string[]> = {
  MOONSHOT_API_KEY: ['kimi-k3'],
  DASHSCOPE_API_KEY: ['qwen3.6-plus', 'qwen3.7-plus', 'glm-5', 'kimi-k2.5', 'qwen3.5-plus', 'MiniMax-M2.5'],
  ZAI_API_KEY: ['glm-5.3', 'glm-5.4'],
  DEEPSEEK_API_KEY: ['deepseek-flash'],
};

/** dcb7f66e (2026-11-25): model ids each vendor's DIRECT (pay-as-you-go) API
 * is known NOT to serve on the direct key — CODING-PLAN-ONLY models. The
 * direct /models catalog LISTS them (Z.AI lists glm-5.4) but the account is
 * not entitled (HTTP 403, code 1220), so a catalog listing is NOT an
 * entitlement: the pay-as-you-go leg must never re-point a request at a key
 * that cannot serve the model, or a HEALTHY plan row serves a wrong-key-
 * shaped 403 for the whole quota window (ticket dcb7f66e — a multi-agent
 * diagnosis chased "the row binds the wrong key" while the row was fine).
 * The LEARNED record (notePlanRowDirectRefusal — any 401/402/403 seen on the
 * direct leg, shared cross-process) is the general net for ids not listed
 * here; this seed keeps the KNOWN plan-only ids honest from the FIRST call.
 * Same verification basis as PLAN_BUILTIN_MODEL_IDS (live catalog read
 * 2026-11-24). */
export const PLAN_ONLY_MODEL_IDS: Partial<Record<PlanProviderEnvKey, string[]>> = {
  ZAI_API_KEY: ['glm-5.4'],
};

/** The last successful plan-leg model listing per envKey (the test route
 * refreshes it; register reads it when no mapping is set). Process-local. */
const lastPlanModels = new Map<PlanProviderEnvKey, string[]>();

export function notePlanModelsListed(envKey: PlanProviderEnvKey, models: string[]): void {
  lastPlanModels.set(envKey, models.slice(0, 200));
}

/** ── plan catalog snapshots (ticket ec60ea61) ────────────────────────────
 * A green plan listing used to live ONLY in the pressing admin's browser tab
 * (client state) and in the pressing process's memory — every other view of
 * the panel rendered "not fetched yet" forever, which read as "the plan's
 * model list is stale" even on the box that listed it minutes ago. The
 * listing is now also persisted (instance-wide store row, same shape as the
 * config/state rows) so ANY admin view can render the plan's catalog with
 * its age — staleness becomes VISIBLE instead of inferred. */
const CATALOG_KEY = 'serving-plans-catalogs';
const CATALOG_CACHE_TTL_MS = 5_000;
let catalogCache: { at: number; value: ServingPlansCatalogsRow | null } | null = null;

export interface ServingPlanCatalogSnapshot {
  /** Model ids the plan endpoint listed, in the server's order. */
  models: string[];
  /** ISO time the listing was obtained ('' = unknown/legacy). */
  listedAt: string;
  /** The plan base URL the listing came from (a plan key only works there). */
  baseUrl: string;
}

interface ServingPlansCatalogsRow {
  providers: Partial<Record<PlanProviderEnvKey, ServingPlanCatalogSnapshot>>;
}

function normalizeCatalogs(row: unknown): ServingPlansCatalogsRow | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as { providers?: unknown };
  if (!r.providers || typeof r.providers !== 'object') return null;
  const providers: ServingPlansCatalogsRow['providers'] = {};
  for (const k of PLAN_PROVIDER_ENV_KEYS) {
    const p = (r.providers as Record<string, unknown>)[k];
    if (!p || typeof p !== 'object') continue;
    const s = p as Partial<ServingPlanCatalogSnapshot>;
    const models = Array.isArray(s.models)
      ? s.models.filter((m): m is string => typeof m === 'string' && !!m.trim()).slice(0, 200)
      : [];
    if (!models.length) continue;
    providers[k] = {
      models,
      listedAt: typeof s.listedAt === 'string' ? s.listedAt : '',
      baseUrl: typeof s.baseUrl === 'string' ? s.baseUrl : '',
    };
  }
  return { providers };
}

async function getCatalogsRow(): Promise<ServingPlansCatalogsRow | null> {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_CACHE_TTL_MS) return catalogCache.value;
  const row = await storeGet(STORE_NS, CATALOG_KEY).catch(() => null);
  const value = normalizeCatalogs(row);
  catalogCache = { at: Date.now(), value };
  return value;
}

/** Persist a plan-leg listing (idempotent full replace for that provider).
 * Called by the plan-leg test and by register's live fetch — the two places
 * a listing is actually obtained. Never throws: a snapshot write failure must
 * not fail the probe that produced the listing. */
export async function notePlanCatalogListed(envKey: PlanProviderEnvKey, models: string[], baseUrl: string): Promise<void> {
  if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey) || !models.length) return;
  const current = normalizeCatalogs(await storeGet(STORE_NS, CATALOG_KEY).catch(() => null)) ?? { providers: {} };
  current.providers[envKey] = { models: models.slice(0, 200), listedAt: new Date().toISOString(), baseUrl };
  await storePut(STORE_NS, CATALOG_KEY, current as unknown as Record<string, unknown>).catch(() => {});
  catalogCache = null;
}

/** GET /admin/serving-plans/catalog — every provider's persisted plan catalog
 * snapshot PLUS its drift against the registry row register created (the row
 * Model roles / Coding settings pickers read — a FROZEN snapshot by design,
 * ticket 780cd7a4). The drift is the answer to "is this list stale": it names
 * exactly which ids the plan now serves that the registry lacks (missing) and
 * which registry ids the plan no longer lists (stale). Registry read failures
 * fail open to registry:null (the catalog itself still renders). */
export interface ServingPlanCatalogRegistryView {
  label: string;
  /** Ids on the registry row the plan still serves. */
  models: string[];
  /** On the plan's catalog, ABSENT from the registry row — press Register. */
  missing: string[];
  /** On the registry row (and served), ABSENT from the plan's catalog. */
  stale: string[];
  updatedAt: string | null;
}

export async function getServingPlansCatalogs(): Promise<{
  providers: Array<ServingPlanCatalogSnapshot & { envKey: PlanProviderEnvKey; registry: ServingPlanCatalogRegistryView | null }>;
}> {
  const row = await getCatalogsRow();
  let registryRows: Array<{ label: string; models: Array<{ id: string; unservable?: boolean }>; updatedAt: Date | string | null }> | null = null;
  try {
    const ep = await import('./model-endpoints.service');
    registryRows = await ep.listEndpoints();
  } catch { registryRows = null; }
  const providers = PLAN_PROVIDER_ENV_KEYS.map((k) => {
    const snap = row?.providers[k];
    const registry: ServingPlanCatalogRegistryView | null = (() => {
      const found = registryRows?.find((r) => r.label === planRegistryLabel(k));
      if (!found) return null;
      const served = (found.models ?? []).filter((m) => m.unservable !== true).map((m) => m.id);
      const snapSet = new Set(snap?.models ?? []);
      const servedSet = new Set(served);
      return {
        label: found.label,
        models: served,
        missing: (snap?.models ?? []).filter((id) => !servedSet.has(id)),
        stale: served.filter((id) => !snapSet.has(id)),
        updatedAt: found.updatedAt instanceof Date ? found.updatedAt.toISOString() : (found.updatedAt ?? null),
      };
    })();
    return {
      envKey: k,
      models: snap?.models ?? [],
      listedAt: snap?.listedAt ?? '',
      baseUrl: snap?.baseUrl ?? '',
      registry,
    };
  });
  return { providers };
}

/** Fetch the plan endpoint's LIVE model listing (GET {planBase}/models with
 * the stored plan key). Mirrors the plan-leg test probe: on 404/405 (a plan
 * endpoint that does not list models) falls back to the one-token chat probe,
 * which proves the KEY but yields no ids — returned as models:null so callers
 * keep their fallback rather than registering an empty list. Never throws. */
async function fetchPlanCatalogLive(key: PlanProviderEnvKey, pc?: ServingPlanProviderConfig): Promise<{ models: string[] | null; error?: string; url?: string }> {
  const enc = pc?.planKeyEnc;
  if (!enc) return { models: null, error: 'no plan key configured' };
  const planKey = safeDecrypt(enc);
  if (!planKey) return { models: null, error: 'stored plan key failed to decrypt' };
  const planBase = effectivePlanBaseUrl(key, pc);
  if (!planBase) return { models: null, error: 'no plan endpoint base URL' };
  const url = `${planBase}/models`;
  const headers = providerAuthHeaders(planKey, planBase);
  try {
    let res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    let probed = url;
    if (res.status === 404 || res.status === 405) {
      const model = Object.values(pc?.planModels ?? {})[0] ?? PLAN_PROBE_MODELS[key];
      probed = `${planBase}/chat/completions`;
      res = await fetch(probed, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return { models: null, error: safeBodySlice(body, planKey) || `HTTP ${res.status}`, url: probed };
      }
      return { models: null, url: probed }; // key accepted; this endpoint lists no models
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { models: null, error: safeBodySlice(body, planKey) || `HTTP ${res.status}`, url: probed };
    }
    const j = await Promise.resolve().then(() => res.json()).catch(() => null) as { data?: Array<{ id?: unknown }> } | null;
    const ids = Array.isArray(j?.data) ? j!.data!.map((m) => m?.id).filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
    if (!ids.length) return { models: null, error: 'the plan endpoint listed ZERO models', url: probed };
    return { models: [...new Set(ids)].slice(0, 200), url: probed };
  } catch (e: unknown) {
    return { models: null, error: e instanceof Error ? e.message : String(e), url };
  }
}

export function registerServingPlanEndpoint(envKey: string, opts?: { models?: string[] }): Promise<ServingPlanRegisterResult> {
  return registerServingPlanEndpointInner(envKey, opts).catch((e: unknown): ServingPlanRegisterResult => ({
    ok: false,
    error: e instanceof Error ? e.message : String(e),
  }));
}

async function registerServingPlanEndpointInner(envKey: string, opts?: { models?: string[] }): Promise<ServingPlanRegisterResult> {
  if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) {
    return { ok: false, error: 'unknown provider env key' };
  }
  const key = envKey as PlanProviderEnvKey;
  const cfg = await getConfigRow();
  const pc = cfg?.providers[key];
  const enc = pc?.planKeyEnc;
  if (!enc) return { ok: false, error: 'no plan key configured — save the plan key first' };
  const planKey = safeDecrypt(enc);
  if (!planKey) return { ok: false, error: 'stored plan key failed to decrypt (re-enter it)' };
  const baseUrl = effectivePlanBaseUrl(key, pc);
  if (!baseUrl) {
    return { ok: false, error: 'this provider has no plan endpoint base URL — set the Plan base URL first (DeepSeek sells no coding plan by default)' };
  }
  // 2026-11-25: never write a registry row for a key the plan host REFUSES.
  // An endpoint that lists its models to anyone would otherwise register a
  // catalog this key cannot use (prod 2026-11-24: six models, every call 401).
  // A spent plan, a model-worded refusal or a timeout does not block Register.
  if (!planKeyTestAuthProbeDisabled()) {
    const probe = await probePlanQuota(key, baseUrl, planKey, pc, opts?.models?.length ? opts.models : lastPlanModels.get(key));
    if (probe.keyRejected) {
      const alt = await planKeyAcceptedElsewhere(key, baseUrl, planKey);
      return {
        ok: false,
        error: `Not registered: ${baseUrl} refused this plan key when asked for one token (HTTP ${probe.keyRejected.status}${probe.keyRejected.body ? ` — ${probe.keyRejected.body}` : ''}).`
          + (alt
            ? ` The same key is accepted by ${alt.name}: set the Plan base URL to ${alt.url}, save, then Register again.`
            : ' Check that the key belongs to this plan product and that the Plan base URL is the one shown on the plan\'s own page.'),
        ...(alt ? { suggestBaseUrl: alt } : {}),
      };
    }
  }

  // The model ids the plan serves, in precedence order (ticket ec60ea61 —
  // the LIVE catalog is now fetched BEFORE falling back to the built-in hint,
  // so registering with no mapping and no client listing writes what the
  // plan ACTUALLY serves today, not a possibly-stale compiled hint):
  //   1. the mapping targets when set (the admin's own curated answer),
  //   2. the ids the CLIENT just watched the leg test list green (cross-box
  //      safe — the panel holds its own last listing),
  //   3. a remembered same-process listing,
  //   4. the plan endpoint's LIVE /models listing (fetched now, persisted as
  //      the catalog snapshot — the same staleness surface the panel shows),
  //   5. the built-in hint table (offline last resort).
  // A live fetch that FAILS (offline endpoint, auth) never blocks the
  // register: the fallback ladder continues and `catalogError` says why.
  const mappingTargets = Object.values(pc?.planModels ?? {}).filter(Boolean);
  const listed = (opts?.models?.length ? opts.models : lastPlanModels.get(key) ?? []).filter((m) => typeof m === 'string' && m.trim());
  let liveListed: string[] = [];
  let catalogError: string | undefined;
  if (!mappingTargets.length && !listed.length) {
    const live = await fetchPlanCatalogLive(key, pc);
    if (live.models?.length) liveListed = live.models;
    else catalogError = live.error;
  }
  const modelIds = (mappingTargets.length ? mappingTargets : listed.length ? listed : liveListed.length ? liveListed : PLAN_BUILTIN_MODEL_IDS[key]).slice(0, 50);
  if (!modelIds.length) return { ok: false, error: 'no plan models to register — set a Plan models mapping or run the plan-leg Test first' };

  // Dynamic import: serving-plans.service must not statically depend on
  // model-endpoints.service (circular — model-endpoints imports nothing from
  // here, but the leaf/hook layering keeps the test graph light).
  const ep = await import('./model-endpoints.service');
  const label = planRegistryLabel(key);
  const liveSet = new Set(liveListed.length ? liveListed : listed.length ? listed : mappingTargets.length ? mappingTargets : []);

  // Ticket ec60ea61 — reconcile, don't overwrite: the registry row preserves
  // per-model detection flags (vision / thinking / displayName — 780cd7a4's
  // refresh contract), so an UPDATE merges the new id list INTO the row
  // instead of flattening it to bare chat entries: ids the plan still serves
  // keep their existing entry (and are UN-RETIRED — pressing Register is the
  // explicit "make these selectable" action, deliberately friendlier than the
  // registry refresh route's keep-retired-until-hand rule), new ids arrive as
  // chat-kind, ids the listing no longer carries are retired (unservable) —
  // never deleted, exactly the sync semantics the registry's own refresh
  // route uses.
  const existing = await ep.listEndpoints().then((rows) => rows.find((r) => r.label === label)).catch(() => undefined);
  let models: Array<{ id: string; kind?: 'chat' }>;
  let sync: { added: string[]; retired: string[]; unretired: string[] } | undefined;
  if (existing && liveSet.size) {
    const current = Array.isArray(existing.models) ? (existing.models as Array<Record<string, unknown> & { id: string; unservable?: boolean }>) : [];
    const haveIds = new Set(current.map((m) => m.id));
    const next: Array<{ id: string; unservable?: boolean; [k: string]: unknown }> = [];
    const added: string[] = [];
    const retired: string[] = [];
    const unretired: string[] = [];
    for (const m of current) {
      if (!liveSet.has(m.id)) {
        if (m.unservable !== true) { next.push({ ...m, unservable: true }); retired.push(m.id); }
        else next.push(m);
      } else if (m.unservable === true) {
        const restored: typeof m = { ...m };
        delete restored.unservable;
        next.push(restored);
        unretired.push(m.id);
      } else next.push(m);
    }
    for (const id of modelIds) {
      if (!haveIds.has(id)) { next.push({ id, kind: 'chat' }); added.push(id); }
    }
    models = next;
    sync = { added, retired, unretired };
  } else {
    models = modelIds.map((id) => ({ id, kind: 'chat' as const }));
  }
  const input = { label, providerShape: 'openai_chat' as const, baseUrl, apiKey: planKey, models, enabled: true };
  await (existing
    ? ep.updateEndpoint(existing.id, input)
    : ep.createEndpoint(input));

  // Persist the catalog snapshot the register acted on, so every admin view
  // (not just this process) sees the plan's listing + its age. The snapshot
  // is what the plan SERVED at register time — the row's source of truth.
  if (liveListed.length || listed.length) {
    await notePlanCatalogListed(key, liveListed.length ? liveListed : listed, baseUrl).catch(() => {});
  }
  return {
    ok: true,
    label,
    baseUrl,
    models: modelIds,
    specs: modelIds.map((id) => `${label}:${id}`),
    updated: !!existing,
    ...(sync ? { sync } : {}),
    ...(catalogError ? { catalogError } : {}),
  };
}

/** Key-safe error body slice (the safeTestError contract — a provider that
 * echoes the Authorization header or key back in an error body must not leak
 * it into the admin UI; review N1, ticket ec60ea61). */
function safeBodySlice(body: string, apiKey: string): string {
  return redactProviderKeys(body, apiKey).slice(0, 300);
}

/** ── admin: the leg test probe (POST /admin/serving-plans/:envKey/test) ─── */
export async function testServingPlanLeg(envKey: string, leg: 'plan' | 'direct'): Promise<{
  ok: boolean; leg: 'plan' | 'direct'; status?: number; error?: string; latencyMs?: number; url?: string; note?: string;
  /** Model ids the endpoint lists (what to put on the right of a Plan models mapping). */
  models?: string[];
  /** Plan leg only: the key authenticated, but a one-token completion was
   * refused with a plan-window quota verdict — the key is VALID and the plan
   * is SPENT (a /models listing alone cannot tell these apart). */
  quota?: ServingPlanQuotaObservation;
  /** Plan leg only (2026-11-25): the key was REFUSED here but another plan
   * product of the same vendor accepts it — the base URL to switch to. */
  suggestBaseUrl?: { name: string; url: string };
}> {
  if (!PLAN_PROVIDER_ENV_KEYS.includes(envKey as PlanProviderEnvKey)) {
    return { ok: false, leg, error: 'unknown provider env key' };
  }
  const cfg = await getConfigRow();
  const pc = cfg?.providers[envKey as PlanProviderEnvKey];
  const enc = leg === 'plan' ? pc?.planKeyEnc : pc?.directKeyEnc;
  if (!enc) return { ok: false, leg, error: `no ${leg} key configured` };
  const key = safeDecrypt(enc);
  if (!key) return { ok: false, leg, error: 'stored key failed to decrypt (re-enter it)' };
  // Each leg is probed on ITS OWN endpoint — a plan key is only valid on the
  // plan's base URL (probing it on the pay-as-you-go URL is the 401 that
  // prompted this fix).
  const planBase = leg === 'plan' ? effectivePlanBaseUrl(envKey as PlanProviderEnvKey, pc) : undefined;
  const url = planBase ? `${planBase}/models` : providerModelsUrl(envKey as PlanProviderEnvKey);
  const headers = providerAuthHeaders(key, url);
  const started = Date.now();
  try {
    let res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    let probed = url;
    let note: string | undefined;
    if (planBase && (res.status === 404 || res.status === 405)) {
      // Not every plan endpoint lists models — ask for one token instead. A
      // model-worded 400/404 still proves the KEY was accepted.
      const model = Object.values(pc?.planModels ?? {})[0] ?? PLAN_PROBE_MODELS[envKey as PlanProviderEnvKey];
      probed = `${planBase}/chat/completions`;
      res = await fetch(probed, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 400 || res.status === 404) {
        const body = await res.text().catch(() => '');
        if (/model/i.test(body)) {
          note = `key accepted, but the plan does not serve "${model}" — add a Plan models mapping`;
          return { ok: true, leg, status: res.status, latencyMs: Date.now() - started, url: probed, note };
        }
        return { ok: false, leg, status: res.status, error: safeBodySlice(body, key) || `HTTP ${res.status}`, latencyMs: Date.now() - started, url: probed };
      }
    }
    const latencyMs = Date.now() - started;
    if (res.ok) {
      let models: string[] | undefined;
      if (probed.endsWith('/models')) {
        const j = await Promise.resolve().then(() => res.json()).catch(() => null) as { data?: Array<{ id?: unknown }> } | null;
        const ids = Array.isArray(j?.data) ? j!.data!.map((m) => m?.id).filter((x): x is string => typeof x === 'string') : [];
        if (ids.length) models = ids.slice(0, 200);
      }
      // 2026-11-25: a listing proves nothing about the KEY on an endpoint
      // that lists its models to anyone (Alibaba's Coding Plan host answers
      // GET /models 200 with no key at all). Ask for one token FIRST and read
      // the auth outcome: a refused key fails the test, and nothing the
      // listing returned is remembered or snapshotted as this plan's catalog.
      let probe: PlanTokenProbe | undefined;
      if (leg === 'plan' && planBase && probed.endsWith('/models')) {
        probe = await probePlanQuota(envKey as PlanProviderEnvKey, planBase, key, pc, models);
        if (probe.keyRejected && !planKeyTestAuthProbeDisabled()) {
          const suggestBaseUrl = await planKeyAcceptedElsewhere(envKey as PlanProviderEnvKey, planBase, key);
          return {
            ok: false, leg, status: probe.keyRejected.status, latencyMs: Date.now() - started, url: `${planBase}/chat/completions`,
            error: `This endpoint lists its models without checking the key, and it REFUSED the key when asked for one token (HTTP ${probe.keyRejected.status}${probe.keyRejected.body ? ` — ${probe.keyRejected.body}` : ''}).`
              + (suggestBaseUrl
                ? ` The same key is accepted by ${suggestBaseUrl.name}: set the Plan base URL to ${suggestBaseUrl.url}, save, test again, then Register.`
                : ' Check that the key belongs to THIS plan product and that the Plan base URL is the one shown on the plan\'s own page.'),
            ...(suggestBaseUrl ? { suggestBaseUrl } : {}),
          };
        }
      }
      // Ticket 626cb6fc: remember the plan leg's green listing — the register
      // bridge's same-process fallback when no mapping and no client list.
      if (leg === 'plan' && models?.length) notePlanModelsListed(envKey as PlanProviderEnvKey, models);
      // Ticket ec60ea61: also PERSIST the listing (with its base URL + time)
      // so every admin view of the panel renders the plan's catalog and its
      // age — the staleness surface — not just the tab that pressed Test.
      // Only a PLAN-base listing is a plan catalog (a provider without a plan
      // base — DeepSeek — probes its pay-as-you-go /models, which is not the
      // plan's catalog and must not be snapshotted as one).
      if (leg === 'plan' && models?.length && planBase && probed.endsWith('/models')) {
        await notePlanCatalogListed(envKey as PlanProviderEnvKey, models, planBase).catch(() => {});
      }
      // 2026-11-17: a spent plan still LISTS its models, so the listing going
      // green said nothing about whether the plan can serve. Ask for one
      // token too (plan leg, listing path only — the 404/405 branch above
      // already made this call). Only a plan-window verdict is reported; any
      // other outcome of this second call leaves the key verdict untouched.
      const quota: ServingPlanQuotaObservation | undefined = probe?.quota;
      return { ok: true, leg, status: res.status, latencyMs, url: probed, ...(models ? { models } : {}), ...(quota ? { quota } : {}) };
    }
    const body = await res.text().catch(() => '');
    // The 404/405 fallback's own one-token call can be the one refused for quota.
    if (leg === 'plan' && await notePlanQuotaObservation(envKey, { errorStatus: res.status, providerError: safeBodySlice(body, key) }, 'plan key test')) {
      const st = normalizeState(await storeGet(STORE_NS, STATE_KEY).catch(() => null));
      const quota = st?.providers[envKey as PlanProviderEnvKey]?.planQuota;
      if (quota) return { ok: true, leg, status: res.status, latencyMs, url: probed, quota };
    }
    return { ok: false, leg, status: res.status, error: safeBodySlice(body, key) || `HTTP ${res.status}`, latencyMs, url: probed };
  } catch (e: unknown) {
    return { ok: false, leg, error: e instanceof Error ? e.message : String(e), latencyMs: Date.now() - started, url };
  }
}

/** What the one-token plan call said. */
interface PlanTokenProbe {
  /** A plan-window quota verdict (the key is valid, the plan is spent). */
  quota?: ServingPlanQuotaObservation;
  /** The KEY was refused (401, or a key-worded 403) — body key-safe, ≤200 chars. */
  keyRejected?: { status: number; body: string };
}

/** One-token completion on the plan endpoint. Served ⇒ the quota is usable
 * (clears a recorded exhaustion); refused for quota ⇒ recorded + returned;
 * refused for THE KEY ⇒ `keyRejected` (2026-11-25 — the listing above cannot
 * tell); anything else (a model-worded 400, a timeout) ⇒ {} — nothing
 * recorded or cleared. Never throws. */
async function probePlanQuota(
  envKey: PlanProviderEnvKey,
  planBase: string,
  key: string,
  pc: ServingPlanProviderConfig | undefined,
  listed: string[] | undefined,
): Promise<PlanTokenProbe> {
  try {
    const mapped = Object.values(pc?.planModels ?? {})[0];
    const preferred = PLAN_PROBE_MODELS[envKey];
    const model = mapped ?? (listed?.length && !listed.includes(preferred) ? listed[0] : preferred);
    const res = await fetch(`${planBase}/chat/completions`, {
      method: 'POST',
      headers: providerAuthHeaders(key, planBase, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) {
      await clearPlanQuotaObservation(envKey);
      return {};
    }
    const body = await res.text().catch(() => '');
    const recorded = await notePlanQuotaObservation(envKey, { errorStatus: res.status, providerError: safeBodySlice(body, key) }, 'plan key test');
    if (recorded) {
      const quota = normalizeState(await storeGet(STORE_NS, STATE_KEY).catch(() => null))?.providers[envKey]?.planQuota;
      return quota ? { quota } : {};
    }
    if (isPlanKeyRejected(res.status, body)) return { keyRejected: { status: res.status, body: safeBodySlice(body, key).replace(/\s+/g, ' ').trim().slice(0, 200) } };
    return {};
  } catch {
    return {};
  }
}

/** A key the configured plan host refused: does one of the vendor's OTHER plan
 * products accept it? One keyed GET /models per alternative (those hosts check
 * the key on the listing). The key only ever goes to the vendor's own
 * documented hosts. Never throws. */
async function planKeyAcceptedElsewhere(envKey: PlanProviderEnvKey, currentBase: string, key: string): Promise<{ name: string; url: string } | undefined> {
  for (const alt of PLAN_ALT_BASE_URLS[envKey] ?? []) {
    if (alt.url === currentBase) continue;
    try {
      const res = await fetch(`${alt.url}/models`, { headers: providerAuthHeaders(key, alt.url), signal: AbortSignal.timeout(10_000) });
      if (res.ok) return alt;
    } catch { /* unreachable alternative — not a suggestion */ }
  }
  return undefined;
}

/** Model asked for by the one-token plan probe when no Plan models mapping is
 * set (only its auth outcome matters; a model-worded refusal still passes). */
const PLAN_PROBE_MODELS: Record<PlanProviderEnvKey, string> = {
  MOONSHOT_API_KEY: 'kimi-for-coding',
  DASHSCOPE_API_KEY: 'qwen3-coder-plus',
  ZAI_API_KEY: 'glm-5.3',
  DEEPSEEK_API_KEY: 'deepseek-flash',
};

function providerModelsUrl(envKey: PlanProviderEnvKey): string {
  switch (envKey) {
    case 'MOONSHOT_API_KEY': return 'https://api.moonshot.ai/v1/models';
    case 'DASHSCOPE_API_KEY': return 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models';
    case 'ZAI_API_KEY': return 'https://api.z.ai/api/paas/v4/models';
    case 'DEEPSEEK_API_KEY': return 'https://api.deepseek.com/models';
  }
}

/** Recent leg-change telemetry (the UI's failover log) — durable source is
 * loop_metrics kind 'serving_plan_leg_change'. */
export async function recentServingPlanLegChanges(limit = 20): Promise<Array<Record<string, unknown>>> {
  const prisma = (await import('../../../config/database')).default;
  const rows = await prisma.loopMetric.findMany({
    where: { kind: 'serving_plan_leg_change' },
    orderBy: { createdAt: 'desc' },
    take: Math.max(1, Math.min(Math.floor(limit) || 20, 100)),
  }).catch(() => []);
  return rows.map((r: { createdAt?: Date | null; meta?: unknown }) => ({
    at: r.createdAt?.toISOString?.() ?? null,
    ...((r.meta as Record<string, unknown> | undefined) ?? {}),
  }));
}

// ── HOOK REGISTRATION (serving-plans-hook.ts contract) ─────────────────────
// Importing this module (a process entrypoint, or a lazily-loaded admin
// route) wires the hot-path leaf to the real implementation. Idempotent; the
// zero-dep leaf stays import-safe for the light-mocked unit suites that never
// load this module.
registerServingPlansHooks({
  applyToProvider: (p) => applyServingPlanToProvider(p as never) as Promise<never>,
  retryProvider: (p, failure) => servingPlanRetryProvider(p as never, failure) as Promise<never | null>,
  restoreEnvKey: (p) => restoreServingPlanEnvKey(p as never) as Promise<never>,
  noteFailure: (envKey, failure) => noteServingPlanFailure(envKey, failure),
  noteUsage: (envKey, leg, tokens) => noteServingPlanUsage(envKey, leg, tokens),
  noteRequest: (envKey, leg) => noteServingPlanRequest(envKey, leg),
  lastLeg: (envKey) => lastServingPlanResolution(envKey),
  notePlanRegistryFailure: (spec, failure, source) => notePlanRegistryFailure(spec, failure, source),
  planRegistryQuotaHoldUntil: (spec) => planRegistryQuotaHoldUntil(spec),
  planRowsHeldWithoutLeg: (specs) => planRowsHeldWithoutLeg(specs),
  planRegistryDirectLeg: (spec, opts) => planRegistryDirectLeg(spec, opts),
  notePlanRowDirectRefusal: (spec, failure, source) => notePlanRowDirectRefusal(spec, failure, source),
} satisfies ServingPlansHooks);
