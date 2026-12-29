/**
 * Explicit Reasoning-Effort Policy (Consolidated Cohesion Wave 2).
 *
 * Replaces the six stacked effort layers (`chat-agent/human-turn-effort.ts`,
 * `coding/effort-cap.ts`, `coding/machine-firing-effort.ts`,
 * `coding/supervisor-max-effort.ts`, regex low-stakes downgrades, and the
 * `CHAT_LEAD_EFFORT_AB_SHARE` FNV-1a hash split) with ONE leaf, zero-side-effect
 * policy evaluated at the single provider invocation seam
 * (`applyRunProviderExtras` / `model-roles.service.ts`).
 *
 * Three explicit tiers (`EffortTier`):
 *   - `'interactive'` — interactive human plain-chat lead turns & bounded
 *     interactive chat checkers → `'high'` (respecting `effort-latch.ts`,
 *     `reasoningEffort: 'unsupported'`, and documented no-effort tables).
 *   - `'max'` — Deep Research / Dig deeper, coding & workspace runs, background
 *     agent runs, machine wakes, and Fleet / Project Supervisors (both human
 *     and machine turns) → highest supported (`reasoning_effort: 'max'` on
 *     GLM/DeepSeek/Kimi/custom endpoints, `enable_thinking: true` on DashScope
 *     Qwen3/4; respecting `effort-latch.ts`, `reasoningEffort: 'unsupported'`,
 *     and documented no-effort tables).
 *   - `'fast'` — fast utility, helper workers, OCR / vision-describe, and the
 *     Quick lane → thinking off / `'low'` (keeping `fastSeatProvider`,
 *     DeepSeek `thinking: { type: 'disabled' }`, and `DASHSCOPE_THINKING_OFF_EXTRA`
 *     intact).
 *
 * Wire-hygiene invariants strictly preserved:
 *   - Vendor-documented no-effort models (`MOONSHOT_PLAN_EFFORT` / `DOCUMENTED_NO_EFFORT_IDS`)
 *     NEVER receive `reasoning_effort` from any caller, role, or tier — any
 *     inherited key is stripped.
 *   - Custom endpoints flagged `reasoningEffort: 'unsupported'` or latched
 *     `'omit'` NEVER receive `reasoning_effort`.
 *   - Process/Redis latches (`coding/effort-latch.ts`) are honored: a lower
 *     latched rung caps both `'max'` and `'interactive'` (`'none'` stays
 *     `'none'`, `'omit'` omits).
 *   - Built-in DashScope Qwen3/4 documents no `reasoning_effort`; stale keys
 *     carried from another seat are stripped (`stripStaleReasoningEffort`).
 *   - Unswapped serving-plan legs remapped onto a different model are unknown
 *     targets (`capabilityModelId` returns `''`) — never guessed or stripped.
 *
 * Pure leaf module: type-only import of `coding-model`, zero runtime side-effects.
 */

import type { ProviderConfig, ReasoningEffortLatch } from './coding-model';

/**
 * Moonshot Kimi Code Plan reasoning capability table (exact IDs, never prefix guesses).
 * `null` = documented as having no adjustable reasoning_effort parameter.
 */
export const MOONSHOT_PLAN_EFFORT: Readonly<Record<string, 'max' | null>> = {
  'k3.1-pro': 'max',
  'k3.1-pro-highspeed': 'max',
  'k3': 'max',
  'k3-256k': 'max',
  'kimi-for-coding': 'max',
  'kimi-for-coding-highspeed': null,
};

/**
 * Direct-API model IDs explicitly documented by their vendor as having NO
 * `reasoning_effort` parameter.
 */
export const DOCUMENTED_NO_EFFORT_IDS: Readonly<Record<string, { url: string; read: string }>> = {
  'kimi-k2.5': { url: 'https://www.alibabacloud.com/help/en/model-studio/kimi-k2-5', read: '2026-12-14' },
  'kimi-k2.6': { url: 'https://platform.kimi.ai/docs/api/models-overview', read: '2026-12-14' },
  'kimi-k2.7-code': { url: 'https://platform.kimi.ai/docs/api/models-overview', read: '2026-12-14' },
  'kimi-k2.7-code-highspeed': { url: 'https://platform.kimi.ai/docs/api/models-overview', read: '2026-12-14' },
};

/**
 * The Moonshot plan capability a model id names, or undefined when it is not
 * a plan model: the plan's own id, or the direct API's `kimi-`-prefixed
 * spelling of one (`kimi-k3.1-pro` ↔ `k3.1-pro`).
 */
export function moonshotPlanEffort(model: string | undefined): 'max' | null | undefined {
  const id = String(model ?? '').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MOONSHOT_PLAN_EFFORT, id)) return MOONSHOT_PLAN_EFFORT[id];
  if (id.startsWith('kimi-') && Object.prototype.hasOwnProperty.call(MOONSHOT_PLAN_EFFORT, id.slice(5))) {
    return MOONSHOT_PLAN_EFFORT[id.slice(5)];
  }
  return undefined;
}

/** True when a vendor documents that `model` accepts no `reasoning_effort` parameter. */
export function documentedNoEffort(model: string | undefined): boolean {
  const id = String(model ?? '').toLowerCase();
  if (!id) return false;
  if (Object.prototype.hasOwnProperty.call(DOCUMENTED_NO_EFFORT_IDS, id)) return true;
  return moonshotPlanEffort(id) === null;
}

/** The three explicit reasoning-effort tiers across Digby. */
export type EffortTier = 'interactive' | 'max' | 'fast';

/** Explicit lower-only effort cap (used by turn-recovery / final-turn / benchmark CLI `--effort-cap`). */
export type EffortCap = 'low' | 'medium' | 'high';

/** Reasoning-effort rung values on the standard ladder. */
export type ReasoningEffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Wire-learned effort latch values from `coding-model.ts` / `effort-latch.ts`. */
export type EffortLatch = ReasoningEffortLatch;

export type EffortPolicyProvider = Pick<ProviderConfig, 'model' | 'label' | 'reasoningEffort'> & {
  servingPlanOrig?: { url?: string; model?: string } | null;
};

export interface EffortTierContext {
  fastSeat?: boolean;
  profileKind?: string;
  isSupervisor?: boolean;
  role?: string | null;
  machineTriggered?: boolean;
  deepResearch?: boolean;
}

export interface EffortPolicyOptions {
  /** Mirrors `FAST_SEAT_QWEN_THINKING_OFF_DISABLED=1` so pure policy respects the release switch. */
  qwenThinkingOffDisabled?: boolean;
}

/** The two supervisor roles — ALWAYS tier `'max'`, never lowered by caps or recovery ladders. */
export const SUPERVISOR_ROLES: ReadonlySet<string> = new Set(['supervisor', 'project_supervisor']);

export type SupervisorRole = 'supervisor' | 'project_supervisor';

/** Fast/utility seat roles that default to `'fast'` tier. */
export const FAST_ROLES: ReadonlySet<string> = new Set([
  'chat_quick',
  'coding_helper',
  'helper',
  'utility',
  'vision_describe',
  'pdf_ocr',
  'kids',
  'grounding',
]);

/** Max-effort agent/coding/supervision seat roles. */
export const MAX_ROLES: ReadonlySet<string> = new Set([
  'supervisor',
  'project_supervisor',
  'coding_default',
  'coding_reviewer',
  'coding_architect',
  'coding_explorer',
  'deep_research',
]);

/** Interactive human-facing chat seat roles that default to `'interactive'` (`'high'`). */
export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'chat_orchestrator',
  'double_checker',
  'triple_checker',
  'browser_agent',
  'computer_vision',
]);

/** True when `role` is one of the two supervisor seats. Pure, null-safe. */
export function isSupervisorRole(role: unknown): role is SupervisorRole {
  return typeof role === 'string' && SUPERVISOR_ROLES.has(role.trim());
}

/**
 * Resolve the explicit `EffortTier` for a run or seat probe. Pure.
 *
 * Precedence:
 *   1. `fastSeat` or fast seat role → `'fast'`
 *   2. Supervisor (`isSupervisor` or supervisor role) → `'max'`
 *   3. Deep Research / Dig deeper or machine-triggered wake/run → `'max'`
 *   4. Coding / workspace / supervisor / council profile or max role → `'max'`
 *   5. Interactive chat profile or interactive role → `'interactive'`
 *   6. Default → `'max'`
 */
export function resolveEffortTier(ctx: EffortTierContext): EffortTier {
  if (ctx.fastSeat) return 'fast';
  const role = typeof ctx.role === 'string' ? ctx.role.trim() : '';
  if (FAST_ROLES.has(role)) return 'fast';
  if (ctx.isSupervisor || isSupervisorRole(role)) return 'max';
  if (ctx.deepResearch || ctx.machineTriggered) return 'max';
  const kind = typeof ctx.profileKind === 'string' ? ctx.profileKind.trim().toLowerCase() : '';
  if (kind === 'coding' || kind === 'chat_research' || kind === 'supervisor' || kind === 'council') return 'max';
  if (MAX_ROLES.has(role)) return 'max';
  if (kind === 'chat' || INTERACTIVE_ROLES.has(role)) return 'interactive';
  return 'max';
}

const EFFORT_RANK: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

const isCustomEndpoint = (p: Pick<ProviderConfig, 'label'> | null | undefined): boolean =>
  String(p?.label ?? '').endsWith('(custom endpoint)');

/** Direct-family prefixes the serving-plan resolver strips to form a same-model plan alias. */
const PLAN_ALIAS_DIRECT_PREFIXES: readonly string[] = ['kimi-'];

/**
 * The model id whose documented CAPABILITY decides the request extras.
 * - Direct built-in seat: its own wire name.
 * - Serving-plan leg on a same-model prefix alias (`kimi-k3` → `k3`): the
 *   original built-in id.
 * - Serving-plan leg remapped onto a DIFFERENT model without a contract swap:
 *   `''` (unknown target — never guess or strip).
 */
export function capabilityModelId(provider: EffortPolicyProvider): string {
  const wire = String(provider?.model ?? '').toLowerCase();
  const orig = String(provider?.servingPlanOrig?.model ?? '').toLowerCase();
  if (!orig || wire === orig) return wire;
  const alias = PLAN_ALIAS_DIRECT_PREFIXES.some((p) => orig.startsWith(p) && orig.slice(p.length) === wire);
  return alias ? orig : '';
}

const isDashScopeQwenId = (id: string): boolean => id.startsWith('qwen3') || id.startsWith('qwen4');

/** Lower of `wanted` and `latch` on the effort ladder (`'omit'` / `'none'` always win). */
function clampToLatch(wanted: 'high' | 'max', latch: EffortLatch): 'none' | 'omit' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  if (latch === 'omit' || latch === 'none') return latch;
  return EFFORT_RANK[wanted] <= EFFORT_RANK[latch] ? wanted : latch;
}

/**
 * Provider extras dictated by `tier` for `provider` (respecting documented
 * no-effort tables, `reasoningEffort: 'unsupported'`, and `effort-latch.ts`).
 * Empty object = this provider/tier requests no effort parameter (never guesses).
 * Pure.
 */
export function resolveProviderEffortExtra(
  provider: EffortPolicyProvider,
  tier: EffortTier,
  latch?: EffortLatch | null,
  opts?: EffortPolicyOptions,
): Record<string, any> {
  if (documentedNoEffort(provider?.model)) return {};

  const custom = isCustomEndpoint(provider);
  if (tier === 'fast') {
    if (custom) return {};
    const capId = capabilityModelId(provider);
    if (!capId) return {};
    if (capId.startsWith('deepseek')) return { thinking: { type: 'disabled' } };
    if (isDashScopeQwenId(capId)) return opts?.qwenThinkingOffDisabled ? {} : { enable_thinking: false };
    if (capId.startsWith('glm')) return { reasoning_effort: 'low' };
    const planEff = moonshotPlanEffort(capId);
    if (planEff) return { reasoning_effort: 'low' };
    return {};
  }

  const target: 'high' | 'max' = tier === 'max' ? 'max' : 'high';
  if (custom) {
    if (latch === 'omit') return {};
    if (latch === 'none') return { reasoning_effort: 'none' };
    if (latch) return { reasoning_effort: clampToLatch(target, latch) };
    if (provider.reasoningEffort === 'unsupported') return {};
    return { reasoning_effort: target };
  }

  const capId = capabilityModelId(provider);
  if (!capId) return {};
  if (isDashScopeQwenId(capId)) {
    // DashScope Qwen3/4 documents no `reasoning_effort`; its documented
    // reasoning switch is `enable_thinking`. `'max'` enables it explicitly;
    // `'interactive'` leaves the model's native default untouched.
    return tier === 'max' ? { enable_thinking: true } : {};
  }
  const planEff = moonshotPlanEffort(capId);
  if (planEff !== undefined) {
    return planEff ? { reasoning_effort: target } : {};
  }
  if (capId.startsWith('glm') || capId.startsWith('deepseek')) {
    return { reasoning_effort: target };
  }
  return {};
}

/**
 * Built-in DashScope Qwen3/4 documents NO `reasoning_effort`. Strip any stale
 * `reasoning_effort` key carried from another seat (failover, recovery restore,
 * caller `providerExtra`). Returns the SAME object reference when clean or on
 * custom endpoints / unknown plan targets. Pure.
 */
export function stripStaleReasoningEffort<T extends Record<string, any> | undefined>(
  extra: T,
  provider: EffortPolicyProvider,
): T {
  if (!extra || typeof extra !== 'object' || !('reasoning_effort' in extra)) return extra;
  if (isCustomEndpoint(provider) || !isDashScopeQwenId(capabilityModelId(provider))) return extra;
  const next = { ...extra } as Record<string, any>;
  delete next.reasoning_effort;
  return next as T;
}

/**
 * Apply the explicit `EffortTier` policy onto `baseExtra` for `provider`.
 * Preserves unrelated keys (`max_tokens`, `temperature`, `thinking`,
 * `chat_template_kwargs`, …), enforces all wire-hygiene strips (`documentedNoEffort`,
 * `reasoningEffort: 'unsupported'`, latched `'omit'`, built-in Qwen3/4 stale
 * `reasoning_effort`), and honors `effort-latch.ts`. Pure.
 */
export function applyEffortPolicy(
  baseExtra: Record<string, any> | undefined,
  provider: EffortPolicyProvider,
  tier: EffortTier,
  latch?: EffortLatch | null,
  opts?: EffortPolicyOptions,
): Record<string, any> {
  const base = baseExtra && typeof baseExtra === 'object' ? baseExtra : {};

  // 1. Vendor-documented no-effort models NEVER receive reasoning_effort on any tier.
  if (documentedNoEffort(provider?.model)) {
    if ('reasoning_effort' in base) {
      const stripped = { ...base };
      delete stripped.reasoning_effort;
      return stripped;
    }
    return base;
  }

  const custom = isCustomEndpoint(provider);
  const want = resolveProviderEffortExtra(provider, tier, latch, opts);

  // 2. Fast tier: strip reasoning_effort unless the model's fast path explicitly sets it (e.g., GLM/Kimi 'low').
  if (tier === 'fast') {
    const next: Record<string, any> = { ...base };
    if (!('reasoning_effort' in want)) delete next.reasoning_effort;
    Object.assign(next, want);
    return stripStaleReasoningEffort(next, provider) ?? next;
  }

  // 3. Custom endpoint flagged unsupported or latched 'omit': never carry or add reasoning_effort.
  if (custom && (latch === 'omit' || (!latch && provider.reasoningEffort === 'unsupported'))) {
    if ('reasoning_effort' in base) {
      const stripped = { ...base };
      delete stripped.reasoning_effort;
      return stripped;
    }
    return base;
  }

  // 4. Unknown target (remapped plan leg / unknown built-in) or Qwen interactive: never invent a param.
  if (!Object.keys(want).length) {
    return stripStaleReasoningEffort(base, provider) ?? base;
  }

  // 5. Merge policy extras and strip any stale reasoning_effort on built-in Qwen3/4.
  const merged = { ...base, ...want };
  if (stripStaleReasoningEffort(merged, provider) !== merged) delete merged.reasoning_effort;
  return merged;
}

/**
 * Lower-only effort cap: lowers an already-present `reasoning_effort` above
 * `cap`; never adds the parameter when absent. Pure.
 */
export function capEffortExtra<T extends Record<string, any> | undefined>(
  extra: T,
  cap: EffortCap | null | undefined,
): T {
  if (!cap || !extra || typeof extra !== 'object') return extra;
  const cur = (extra as Record<string, any>).reasoning_effort;
  if (typeof cur !== 'string' || !(cur in EFFORT_RANK)) return extra;
  return EFFORT_RANK[cur] > EFFORT_RANK[cap]
    ? ({ ...extra, reasoning_effort: cap } as T)
    : extra;
}

/**
 * Per-turn lower-only cap (bounded tools-off final turn, wrap-up window,
 * `finish_run` nudge): supervisors are NEVER capped (re-applies `'max'` when
 * capability is known, or passes through untouched on an unknown remapped plan
 * target); every other seat receives `capEffortExtra`. Pure.
 */
export function applyTurnEffortCap<T extends Record<string, any> | undefined>(
  extra: T,
  provider: EffortPolicyProvider,
  cap: EffortCap | null | undefined,
  opts: { isSupervisor?: boolean; role?: string | null; latch?: EffortLatch | null } = {},
): T {
  if (opts.isSupervisor || isSupervisorRole(opts.role)) {
    return Object.keys(resolveProviderEffortExtra(provider, 'max', opts.latch)).length
      ? (applyEffortPolicy(extra, provider, 'max', opts.latch) as T)
      : extra;
  }
  return capEffortExtra(extra, cap);
}

const VALID_TIERS: ReadonlySet<string> = new Set(['interactive', 'max', 'fast']);

function tierFromRoleOrTier(roleOrTier: EffortTier | string | null | undefined): EffortTier | null {
  if (typeof roleOrTier !== 'string') return null;
  const trimmed = roleOrTier.trim();
  if (!trimmed) return null;
  if (VALID_TIERS.has(trimmed)) return trimmed as EffortTier;
  return resolveEffortTier({ role: trimmed });
}

/**
 * One-line call-shape provenance for the Admin Model Roles Test button across
 * every role / effort tier (replaces `supervisorMaxEffortShapeNote`). Pure.
 */
export function effortPolicyShapeNote(
  provider: EffortPolicyProvider,
  roleOrTier: EffortTier | string | null | undefined,
  latch?: EffortLatch | null,
  opts?: EffortPolicyOptions,
): string {
  const tier = tierFromRoleOrTier(roleOrTier);
  if (!tier) return '';
  const sup = isSupervisorRole(roleOrTier);
  const label = sup ? `effort policy (${tier}, supervisor)` : `effort policy (${tier})`;
  if (documentedNoEffort(provider?.model)) {
    return ` — ${label}: this model documents no reasoning_effort parameter, so none is sent`;
  }
  const want = resolveProviderEffortExtra(provider, tier, latch, opts);
  if (!Object.keys(want).length) {
    if (tier === 'fast') {
      return ` — ${label}: fast tier (thinking off / no reasoning_effort)`;
    }
    return isCustomEndpoint(provider)
      ? ` — ${label}: ${latch === 'omit' ? 'endpoint latched reasoning_effort-omit' : 'endpoint is flagged reasoning_effort-unsupported'}, so no effort param is sent`
      : ` — ${label}: this model documents no reasoning parameter for this tier, so none is sent`;
  }
  const kv = Object.entries(want).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
  return ` — ${label}: ${kv}`;
}
