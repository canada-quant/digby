/**
 * SUPERVISOR MAX-REASONING INVARIANT (owner ask 2026-11-09, fleet scope):
 * "Fleet Supervisor and Project Supervisor must ALWAYS use the maximum
 * reasoning effort supported by whichever model is selected for those roles,
 * including fallbacks. No decision-model or A/B path may reduce them."
 *
 * WHY THIS EXISTS AS A SEAM AND NOT AS A SETTING. The two supervisor seats are
 * the framework's own decision-makers: a reduced Effort there does not just
 * make an answer slower, it makes the fleet's supervision shallower. Four
 * separate seams could each lower them, and every one of them was reachable
 * from a supervisor turn:
 *
 *   1. `wake_effort` act (platform/wake-effort.ts) → 'high' on a machine wake;
 *      `chatKind` already rode the decision as fleet_supervisor /
 *      project_supervisor but NOTHING consumed it.
 *   2. `CHAT_HUMAN_TURN_EFFORT` (default 'high') → a supervisor OWNER turn is a
 *      human turn, so the latency cut applied to it like any lane.
 *   3. the lead-effort A/B (`CHAT_LEAD_EFFORT_AB_SHARE`, cap 'high') → armed for
 *      a supervisor owner turn (only an escalation/stakes plan excluded it), so
 *      half of an owner's supervisor turns reasoned at 'high' by a stable hash.
 *   4. any future knob added to the same lower-only cap (machine-firing cap,
 *      a new rail) — the class, not the instance.
 *
 * Turning `wake_effort` off by hand (act → off, the prior owner-answer turn)
 * fixed ONE of them and left 2 and 3 live; that is a settings write, not a
 * safeguard. This module is the safeguard: a role-scoped guarantee applied at
 * the single seam every serving provider (primary AND every failover leg)
 * passes through — `applyRunProviderExtras` in coding/agent.ts.
 *
 * IT SETS, IT DOES NOT CAP. `capReasoningEffort` (coding/effort-cap.ts) only
 * ever LOWERS what the seat already sends, so a seat that sends nothing (the
 * built-in kimi-k3 entry omits the param and relies on the server default)
 * was invisible to it — which is exactly what the owner's live probe saw:
 * `callShape: reasoning_effort=omitted` on BOTH supervisor roles on kimi-k3.
 * Here the highest SUPPORTED setting is asked for EXPLICITLY per selected
 * model, from that model's documented capability:
 *
 *   - glm-5.3 / glm-5.3-flash / deepseek-flash  → reasoning_effort 'max'
 *     (vendor-documented low|high|max; the built-in entries already send it,
 *     and the human-turn / A-B / wake_effort cuts would have lowered it)
 *   - kimi-k3 / kimi-k2.6 → reasoning_effort 'max' SENT, not omitted
 *     (platform.kimi.ai accepts low|high|max, default max — verified
 *     2026-09-20; sending it makes the highest setting observable in the
 *     request instead of an undocumented server default)
 *   - qwen3.* (DashScope) → enable_thinking TRUE — this family has no
 *     documented reasoning_effort at all; its documented reasoning switch is
 *     the thinking toggle, so the highest SUPPORTED equivalent is thinking ON
 *     (and never an invented reasoning_effort the provider would 400 on)
 *   - a custom endpoint ('label:model') → reasoning_effort 'max', which is
 *     the shape the run path already sends (customEndpointEffortExtra)
 *   - an endpoint the admin flagged reasoningEffort:'unsupported' → NOTHING.
 *     The owner's "no unsupported-parameter guessing" is explicit: an admin
 *     opt-out is a capability statement, and inventing a param there costs the
 *     whole turn.
 *   - a latched effort (coding-model.ts reasoningEffortLatches — the
 *     provider's OWN answer to "what is the highest you accept") → that rung
 *     ('xhigh'/'high'/'medium'/'low'), 'none' when effort cannot ride with
 *     tools, nothing when the server does not know the parameter. The latch is
 *     the capability-specific highest equivalent, learned from the wire.
 *   - an unknown built-in → NOTHING (never guess).
 *
 * Kill switch SUPERVISOR_MAX_EFFORT_DISABLED=1 restores the pre-change shape
 * byte-for-byte (needed to A/B the cost of a max-effort supervisor fleet).
 * Leaf module: type-only imports, so tests and the probe can load it without
 * the agent loop.
 */

import type { ProviderConfig } from './coding-model';

/** The two roles the invariant covers — the fleet's own decision-makers. */
export const SUPERVISOR_MAX_EFFORT_ROLES: ReadonlySet<string> = new Set(['supervisor', 'project_supervisor']);

export type SupervisorEffortRole = 'supervisor' | 'project_supervisor';

/** Kill switch: restore the pre-2026-11-09 shape (no role-scoped forcing). */
export function supervisorMaxEffortDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = String(env.SUPERVISOR_MAX_EFFORT_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** True when `role` is one of the two supervisor seats. Pure, null-safe. */
export function isSupervisorMaxEffortRole(role: unknown): role is SupervisorEffortRole {
  return typeof role === 'string' && SUPERVISOR_MAX_EFFORT_ROLES.has(role.trim());
}

/**
 * Accepts a seat role OR an explicit `true` flag. The chat agent passes the
 * role (durable: it is the seat the turn resolves), and additionally carries a
 * `supervisorMaxEffort` boolean derived from the supervisor-chat predicate so a
 * future change to seat-key plumbing cannot silently drop the invariant.
 */
function appliesTo(roleOrFlag: string | boolean | null | undefined): boolean {
  return roleOrFlag === true || isSupervisorMaxEffortRole(roleOrFlag);
}

const isCustom = (p: Pick<ProviderConfig, 'label'>): boolean => String(p?.label ?? '').endsWith('(custom endpoint)');

/**
 * The provider extras that ask for THIS model's highest SUPPORTED reasoning
 * setting. Empty object = "this capability has no such parameter, send
 * nothing" (never a guess). `latch` is the process-local effort the provider
 * itself taught us (coding-model.ts reasoningEffortLatch); omit for 'max'.
 */
export function supervisorMaxEffortExtra(
  provider: Pick<ProviderConfig, 'model' | 'label' | 'reasoningEffort'>,
  latch?: 'none' | 'omit' | 'xhigh' | 'high' | 'medium' | 'low' | null,
): Record<string, any> {
  if (isCustom(provider)) {
    // The provider's own answer wins over any assumption: a latch is a
    // capability fact learned from a real 400 on this (endpoint, model).
    if (latch === 'omit') return {};
    if (latch === 'none') return { reasoning_effort: 'none' };
    if (latch) return { reasoning_effort: latch };
    // An admin's explicit 'unsupported' opt-out is a capability statement —
    // sending the param there 400s the turn (owner: no unsupported guessing).
    if (provider.reasoningEffort === 'unsupported') return {};
    return { reasoning_effort: 'max' };
  }
  const model = String(provider?.model ?? '').toLowerCase();
  if (!model) return {};
  // DashScope's Qwen3 family: no documented reasoning_effort; the documented
  // reasoning switch is the thinking toggle (see DASHSCOPE_THINKING_OFF_EXTRA
  // in coding-model.ts). Highest supported = thinking ON.
  if (model.startsWith('qwen3')) return { enable_thinking: true };
  // Vendors documented low|high|max; 'max' is the highest. kimi-k3's built-in
  // entry OMITS the param and leans on a max server default — sending it
  // explicitly is what makes the highest setting observable on the wire
  // (the owner's `callShape: reasoning_effort=omitted` finding).
  if (model.startsWith('glm') || model.startsWith('deepseek') || model.startsWith('kimi')) {
    return { reasoning_effort: 'max' };
  }
  return {};
}

/**
 * Apply the invariant to one serving provider's extras. Returns `extra`
 * UNCHANGED (same reference) for every non-supervisor role, so ordinary lanes
 * are byte-identical to the pre-change payload.
 *
 * Ordering matters: call this AFTER every lower-only cap, so a cap can never
 * win. Unrelated keys of `extra` are preserved (max_tokens, thinking,
 * temperature, enable_thinking for non-qwen seats...).
 */
export function mergeSupervisorMaxEffort(
  extra: Record<string, any>,
  provider: Pick<ProviderConfig, 'model' | 'label' | 'reasoningEffort'>,
  roleOrFlag: string | boolean | null | undefined,
  latch?: 'none' | 'omit' | 'xhigh' | 'high' | 'medium' | 'low' | null,
): Record<string, any> {
  const base = extra && typeof extra === 'object' ? extra : {};
  if (!appliesTo(roleOrFlag) || supervisorMaxEffortDisabled()) return base;
  const want = supervisorMaxEffortExtra(provider, latch);
  if (!Object.keys(want).length) return base;
  return { ...base, ...want };
}

/** One-line provenance for the call-shape string the admin Test button shows. */
export function supervisorMaxEffortShapeNote(
  provider: Pick<ProviderConfig, 'model' | 'label' | 'reasoningEffort'>,
  roleOrFlag: string | boolean | null | undefined,
  latch?: 'none' | 'omit' | 'xhigh' | 'high' | 'medium' | 'low' | null,
): string {
  if (!appliesTo(roleOrFlag)) return '';
  if (supervisorMaxEffortDisabled()) return ' — supervisor max-effort invariant DISABLED (SUPERVISOR_MAX_EFFORT_DISABLED)';
  const want = supervisorMaxEffortExtra(provider, latch);
  if (!Object.keys(want).length) {
    return isCustom(provider)
      ? ' — supervisor max-reasoning: this endpoint is flagged reasoning_effort-unsupported, so no effort param is sent'
      : ' — supervisor max-reasoning: this model documents no reasoning parameter, so none is sent';
  }
  const kv = Object.entries(want).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
  return ` — supervisor max-reasoning invariant: ${kv}`;
}