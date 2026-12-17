/**
 * SERVING PLANS HOOK LEAF (ticket 255b8910) — the import-free seam between the
 * coding run path and the serving-plans ladder service.
 *
 * WHY A LEAF: coding-model.ts / agent.ts / helper-completion.ts sit at the
 * bottom of the import graph, and their test suites are deliberately
 * light-mocked (a suite mocks `loop-metrics.service` and `axios`, NOT the
 * whole module graph). A STATIC import of serving-plans.service from those
 * files drags credentials.service → config/database → config/env into every
 * one of them, and config/env process.exit(1)s in a Jest worker when its
 * validation runs (no DATABASE_URL in a unit test). The loop-metric-kinds
 * leaf (ticket 6665fff6) is the established fix for exactly this shape.
 *
 * SO: the hot-path files import ONLY this leaf (zero transitive deps beyond
 * node builtins), and the process entrypoints (server, worker, relay) import
 * serving-plans.service once at boot so the real implementation registers
 * itself here. In production the hook is always registered before the first
 * model call. In a unit test without registration, every hook is a NO-OP
 * returning the unchanged provider / null / undefined — byte-identical to the
 * dark-ship default, so the light-mocked suites keep passing without knowing
 * the ladder exists.
 *
 * The service ALSO re-registers on every call it receives (idempotent), so a
 * lazily-loaded backend (route-level import) self-wires the first time an
 * admin touches the panel.
 */

import { sovereignStrictMode } from '../platform/sovereign-strict';

export interface ServingPlanProviderRef {
  apiKey?: string;
  envKey?: string;
  label?: string;
  url?: string;
  model?: string;
  /** Present only while the ladder's PLAN leg re-pointed url/model to the
   *  plan's own endpoint: the direct-leg values to put back. */
  servingPlanOrig?: { url?: string; model?: string };
}

export interface ServingPlanFailureReport {
  errorStatus?: number;
  errorMessage?: string;
  providerError?: string;
}

export interface ServingPlanLegInfo {
  leg: 'plan' | 'direct' | null;
  decryptFailure: boolean;
  thresholdPreferred: boolean;
}

/** The built-in provider table's env keys the ladder is keyed on (moved here
 *  from the service so validation files can build their zod enum WITHOUT
 *  importing the service — which drags config/env into light-mocked suites
 *  and process.exit(1)s a Jest worker). Single source of truth; the service
 *  re-exports these. */
export type PlanProviderEnvKey =
  | 'MOONSHOT_API_KEY'
  | 'DASHSCOPE_API_KEY'
  | 'ZAI_API_KEY'
  | 'DEEPSEEK_API_KEY';

export const PLAN_PROVIDER_ENV_KEYS: readonly PlanProviderEnvKey[] = [
  'MOONSHOT_API_KEY', 'DASHSCOPE_API_KEY', 'ZAI_API_KEY', 'DEEPSEEK_API_KEY',
];

/** cac38620 (2026-12-07): a '<vendor>-plan:…' registry spec's provider env
 * key ('dashscope-plan:qwen3.6-flash' → 'DASHSCOPE_API_KEY'). The
 * coding-model seam counts each plan-row resolution on the provider's
 * per-leg request counters, and the registry label is the env key's vendor
 * with '-plan' appended (planRegistryLabel) — this is its inverse. Null for
 * anything that is not a plan-row spec. */
export function planSpecEnvKeyOf(spec: string | undefined | null): PlanProviderEnvKey | null {
  const prefix = String(spec ?? '').split(':')[0];
  if (!prefix.endsWith('-plan')) return null;
  const envKey = `${prefix.slice(0, -'-plan'.length).toUpperCase()}_API_KEY` as PlanProviderEnvKey;
  return PLAN_PROVIDER_ENV_KEYS.includes(envKey) ? envKey : null;
}

/** The registered implementation surface (serving-plans.service.ts). */
export interface ServingPlansHooks {
  applyToProvider: <T extends ServingPlanProviderRef>(p: T) => Promise<T>;
  retryProvider: <T extends ServingPlanProviderRef>(p: T, failure: ServingPlanFailureReport) => Promise<T | null>;
  restoreEnvKey: <T extends ServingPlanProviderRef>(p: T) => Promise<T>;
  noteFailure: (envKey: string, failure: ServingPlanFailureReport) => Promise<void>;
  noteUsage: (envKey: string, leg: 'plan' | 'direct', tokens: number) => void;
  noteRequest: (envKey: string, leg: 'plan' | 'direct') => void;
  lastLeg: (envKey: string) => ServingPlanLegInfo | null;
  /** fed575f9: record a plan-window quota verdict seen against a REGISTRY spec
   *  ('moonshot-plan:k3.1-pro') into the shared cross-process state row.
   *  Returns the hint text when one was recorded, else null. Never throws. */
  notePlanRegistryFailure: (spec: string | undefined | null, failure: ServingPlanFailureReport, source: string) => Promise<string | null>;
  /** fed575f9: the SHARED plan-quota latch's hold end (epoch ms) for a
   *  registry label's provider ('moonshot-plan'), else null. Never throws. */
  planRegistryQuotaHoldUntil: (spec: string | undefined | null) => Promise<number | null>;
  /** 2026-11-25: the PAY-AS-YOU-GO leg of a plan REGISTRY spec — the same
   *  model on the vendor's direct endpoint with the direct key — while that
   *  plan's quota hold is live; null in every other case (then the plan row
   *  itself serves, exactly as before). Optional so a partial test double
   *  stays valid. Never throws. */
  planRegistryDirectLeg?: (spec: string | undefined | null, opts?: { localHoldUntil?: number | null }) => Promise<PlanRowDirectLegRef | null>;
  /** 2026-11-25: plan-row specs that cannot answer right now (plan spent, no
   *  pay-as-you-go leg): spec → hold end (epoch ms). Optional so a partial
   *  test double stays valid. Never throws. */
  planRowsHeldWithoutLeg?: (specs: readonly string[]) => Promise<Map<string, number>>;
  /** dcb7f66e (2026-11-25): record that a plan row's PAY-AS-YOU-GO leg was
   *  REFUSED by the vendor's direct endpoint — the entitlement class
   *  (401/402/403; Z.AI 403/1220 for coding-plan-only models) — into the
   *  shared cross-process state row, so every process stops re-pointing this
   *  spec at a key that cannot serve the model. Returns whether one was
   *  recorded. Never throws. */
  notePlanRowDirectRefusal?: (spec: string | undefined | null, failure: ServingPlanFailureReport, source: string) => Promise<boolean>;
}

/** What the resolver needs to serve a plan-row spec on pay-as-you-go. */
export interface PlanRowDirectLegRef {
  envKey: PlanProviderEnvKey;
  /** The vendor's direct chat-completions URL. */
  url: string;
  /** The direct (pay-as-you-go) key. */
  apiKey: string;
  /** The model id on the direct endpoint (the plan id, or its mapped twin). */
  model: string;
  /** The model id on the plan row. */
  planModel: string;
  /** Epoch ms the plan's quota hold ends (the leg lapses with it). */
  holdUntil: number;
}

let hooks: ServingPlansHooks | null = null;

/** Serving-plans.service registers here at module load (idempotent). */
export function registerServingPlansHooks(h: ServingPlansHooks): void {
  hooks = h;
}

/** Test hook: detach (restores the unregistered no-op behavior). */
export function clearServingPlansHooks(): void {
  hooks = null;
}

function unregistered(): ServingPlansHooks {
  // Byte-identical dark-ship behavior: unchanged provider, no retry lane, no
  // accounting. A unit test that never imports the service sees exactly this.
  return {
    applyToProvider: async (p) => p,
    retryProvider: async () => null,
    restoreEnvKey: async (p) => p,
    noteFailure: async () => undefined,
    noteUsage: () => undefined,
    noteRequest: () => undefined,
    lastLeg: () => null,
    notePlanRegistryFailure: async () => null,
    planRegistryQuotaHoldUntil: async () => null,
    notePlanRowDirectRefusal: async () => false,
  };
}

function impl(): ServingPlansHooks {
  return hooks ?? unregistered();
}

/** The resolution seam: re-key a built-in provider per the ladder, or return
 *  it unchanged when the ladder is dark/unregistered/failed. Never throws. */
export async function servingPlanApply<T extends ServingPlanProviderRef>(p: T): Promise<T> {
  if (sovereignStrictMode()) return p;
  try {
    return await impl().applyToProvider(p);
  } catch {
    return p; // fail-open — the built-in key stands
  }
}

/** The agent flip lane: the SAME provider re-keyed to the other leg, or null
 *  when the ladder does not apply (then the existing fallback lanes stand). */
export async function servingPlanRetry<T extends ServingPlanProviderRef>(p: T, failure: ServingPlanFailureReport): Promise<T | null> {
  if (sovereignStrictMode()) return null;
  try {
    return await impl().retryProvider(p, failure);
  } catch {
    return null;
  }
}

/** The env-key restore net (MAJOR-3): strip a failing ladder key so the
 *  caller falls back to the provider's env built-in key. Never throws. */
export async function servingPlanRestoreEnvKey<T extends ServingPlanProviderRef>(p: T): Promise<T> {
  try {
    return await impl().restoreEnvKey(p);
  } catch {
    return p;
  }
}

/** Record a failure for the ladder (helper/capability/utility seats). Fire-and-forget. */
export function servingPlanNoteFailure(envKey: string | undefined, failure: ServingPlanFailureReport): void {
  if (!envKey) return;
  void impl().noteFailure(envKey, failure).catch(() => {});
}

/** Token accounting post-response (soft tpd). Fire-and-forget. */
export function servingPlanNoteUsage(envKey: string | undefined, leg: 'plan' | 'direct', tokens: number): void {
  if (!envKey) return;
  try {
    impl().noteUsage(envKey, leg, tokens);
  } catch { /* best-effort */ }
}

/** Request accounting pre-call (soft rpm/rpd). Fire-and-forget. */
export function servingPlanNoteRequest(envKey: string | undefined, leg: 'plan' | 'direct'): void {
  if (!envKey) return;
  try {
    impl().noteRequest(envKey, leg);
  } catch { /* best-effort */ }
}

/** The most recent resolution's leg for a provider (cheap, no state read). */
export function servingPlanLastLeg(envKey: string | undefined): ServingPlanLegInfo | null {
  if (!envKey) return null;
  try {
    return impl().lastLeg(envKey);
  } catch {
    return null;
  }
}

// ── fed575f9: the SHARED plan-quota latch (cross-process) ──────────────────
// The process-local cooldown breaker bounds ONE process's probing; prod ran
// 3–5 independent breakers against the same spent plan key, each discovering
// it alone (log-signal cddb0ebf: 134 trips / 461 rejections in 24 h). These
// two seams share ONE verdict: a rejection seen against a registry spec is
// recorded once into the serving-plans state row (the admin panel already
// reads it), and every process consults it before probing.

/** Record a plan-window quota verdict seen against a REGISTRY spec
 *  ('moonshot-plan:k3.1-pro'). Fire-and-forget, never throws. */
export function servingPlanNoteRegistryQuota(spec: string | undefined | null, failure: ServingPlanFailureReport, source: string): void {
  if (!spec || !spec.includes(':')) return;
  void impl().notePlanRegistryFailure(spec, failure, source).catch(() => {});
}

/** 2026-11-25 — plan-row specs that cannot answer right now (their plan is
 *  spent and they have no pay-as-you-go leg): spec → hold end. The model
 *  catalog reads it through this leaf so a caller that never loaded the
 *  serving-plans service (a unit test, a cold process) sees "none held".
 *  Never throws. */
export async function servingPlanRowsHeldWithoutLeg(specs: readonly string[]): Promise<Map<string, number>> {
  try {
    const fn = impl().planRowsHeldWithoutLeg;
    return fn ? await fn(specs) : new Map();
  } catch {
    return new Map();
  }
}

/** 2026-11-25 — the non-chat seats (image / video / speech) read the registry
 *  themselves and fall to a built-in chain when their override fails. While
 *  the override's PLAN is known spent they skip that leg instead of paying a
 *  refused call first. Returns the hold's end (epoch ms) or null. Kill switch
 *  NONCHAT_PLAN_HOLD_SKIP_DISABLED=1 (always try the override, as before).
 *  Never throws. */
export async function nonChatPlanRowHeldUntil(spec: string | undefined | null): Promise<number | null> {
  const off = String(process.env.NONCHAT_PLAN_HOLD_SKIP_DISABLED ?? '').trim().toLowerCase();
  if (off === '1' || off === 'true' || off === 'on') return null;
  return servingPlanRegistryQuotaHoldUntil(spec);
}

/** The shared latch's hold end (epoch ms) for this registry spec's provider,
 *  or null when no live verdict holds. Never throws. */
export async function servingPlanRegistryQuotaHoldUntil(spec: string | undefined | null): Promise<number | null> {
  if (!spec || !spec.includes(':')) return null;
  try {
    return await impl().planRegistryQuotaHoldUntil(spec);
  } catch {
    return null;
  }
}

// ── 2026-11-25: a plan row's PAY-AS-YOU-GO leg ─────────────────────────────
// A seat pinned to a plan REGISTRY spec ('zai-plan:glm-5.3') used to have no
// pay-as-you-go leg at all: while the plan's window was spent it ran on its
// fallback chain — a DIFFERENT model — until the reset. The resolver now asks
// here first; while the shared quota hold is live and the vendor's direct API
// serves the same model, the spec resolves to that direct endpoint with the
// direct key, and returns to the plan row by itself when the hold lapses.

/** A direct-leg call that FAILED latches that spec's leg off for this long in
 *  THIS process (pay-as-you-go out of balance, the model not enabled on the
 *  account): the spec then resolves to its plan row again, whose quota hold
 *  starts the run on the seat's fallback chain without a probe — exactly the
 *  behaviour before the leg existed. */
export const PLAN_ROW_DIRECT_FAIL_LATCH_MS = 15 * 60_000;
const planRowDirectFailedAt = new Map<string, number>();

/** Record a failed direct-leg call for this spec (process-local, never throws). */
export function servingPlanNoteRowDirectFailure(spec: string | undefined | null): void {
  if (!spec || !spec.includes(':')) return;
  planRowDirectFailedAt.set(spec, Date.now());
}

/** True while this spec's direct leg is latched off after a failure. */
export function servingPlanRowDirectLatched(spec: string | undefined | null, now: number = Date.now()): boolean {
  if (!spec) return false;
  const at = planRowDirectFailedAt.get(spec);
  if (at === undefined) return false;
  if (now - at < PLAN_ROW_DIRECT_FAIL_LATCH_MS) return true;
  planRowDirectFailedAt.delete(spec);
  return false;
}

/** Test hook. */
export function clearPlanRowDirectLatches(): void {
  planRowDirectFailedAt.clear();
}

/** The pay-as-you-go leg for a plan registry spec, or null (unregistered hook,
 *  no live hold, no direct key, the direct API does not list the model, the
 *  leg is latched off, any error). Never throws. */
export async function servingPlanRegistryDirectLeg(
  spec: string | undefined | null,
  opts?: { localHoldUntil?: number | null },
): Promise<PlanRowDirectLegRef | null> {
  if (sovereignStrictMode()) return null;
  if (!spec || !spec.includes(':')) return null;
  if (servingPlanRowDirectLatched(spec)) return null;
  try {
    const fn = impl().planRegistryDirectLeg;
    return fn ? await fn(spec, opts) : null;
  } catch {
    return null;
  }
}

/** dcb7f66e (2026-11-25): record a direct-leg ENTITLEMENT refusal (401/402/403
 *  on the vendor's direct endpoint) for a plan registry spec, shared
 *  cross-process — every process then resolves that spec to its plan row
 *  (whose quota hold is the honest state) instead of re-pointing it at a
 *  pay-as-you-go key that cannot serve the model. Returns whether one was
 *  recorded. Never throws. */
export async function servingPlanNoteRowDirectRefusal(
  spec: string | undefined | null,
  failure: ServingPlanFailureReport,
  source: string,
): Promise<boolean> {
  if (!spec || !spec.includes(':')) return false;
  try {
    const fn = impl().notePlanRowDirectRefusal;
    return fn ? await fn(spec, failure, source) : false;
  } catch {
    return false;
  }
}
