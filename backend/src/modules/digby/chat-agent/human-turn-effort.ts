/**
 * Reasoning effort for the orchestrator on a HUMAN-typed chat turn (owner
 * 2026-09-22, after a 10-minute wait for "have you served glm5.3?": 48 h p50
 * 655 s / p90 851 s from question to answer across the supervisor chats, 14 of
 * 19 over five minutes — the orchestrator itself thinking at
 * reasoning_effort 'max' over ~215k tokens of context). Built-in glm/deepseek
 * seats answer a HUMAN turn at CHAT_HUMAN_TURN_EFFORT (default 'high' ≈ 3
 * min/turn vs 'max' ≈ 12 on glm-5.3); machine wakes keep 'max' (nobody is
 * waiting). Leaf module (no imports) so tests never load the chat-agent chain.
 */
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max';

/** env CHAT_HUMAN_TURN_EFFORT; default 'high'; 'max' restores the 2026-09-03 everywhere-max behaviour. */
export function humanTurnEffort(): ReasoningEffort {
  const v = String(process.env.CHAT_HUMAN_TURN_EFFORT || 'high').trim().toLowerCase();
  return v === 'low' || v === 'medium' || v === 'high' || v === 'max' ? v : 'high';
}

/**
 * Per-run provider override for a human-typed turn: built-in glm-* / deepseek-*
 * seats take `reasoning_effort` (the same param the seat already sends at
 * 'max'); kimi-k3 and custom endpoints are left alone (unknown param support —
 * a 400 there would cost the whole answer). Machine turns: no override. Pure.
 */
export function humanTurnProviderExtra(model: string, machineTriggered: boolean): { providerExtra?: Record<string, any> } {
  if (machineTriggered) return {};
  return effortProviderExtra(model, humanTurnEffort());
}

/**
 * The provider override for ONE effort level on ONE model — the model rule
 * shared by the human-turn path above and the N9 machine-wake effort gate
 * (platform/wake-effort.ts): built-in glm-* / deepseek-* seats take
 * `reasoning_effort`; kimi-k3 and custom endpoints ('label:model') are left
 * alone; 'max' (the seat's own default) and null send nothing. Pure.
 */
export function effortProviderExtra(model: string, effort: ReasoningEffort | null | undefined): { providerExtra?: Record<string, any> } {
  if (!effort || effort === 'max') return {};
  const m = String(model || '').toLowerCase();
  if (!m || m.includes(':')) return {};
  if (m.startsWith('glm') || m.startsWith('deepseek')) return { providerExtra: { reasoning_effort: effort } };
  return {};
}

/**
 * LEAD-EFFORT A/B (owner 2026-10-04, "A/B lower lead effort"). Real users' first token on the custom-endpoint
 * lead (`exampleorg-litellm:api-optimize-zai-glm-5.3-flash`) was L1 p50 152 s / L2 p50 183 s (p90 677 s) over 7 days: the
 * human-turn cut above never reaches a custom endpoint, so every human turn reasoned at 'max'. A stable per-turn
 * hash puts CHAT_LEAD_EFFORT_AB_SHARE (default 0.5) of eligible human turns in arm 'high' — the agent loop CAPS
 * the lead's already-sent reasoning_effort to 'high' (coding/effort-cap.ts; never adds the param) — and the rest in
 * the 'max' control. The arm rides metadata.ux.effortArm + the ux_ttft row; the nightly live-chat audit and the
 * query suite compare first-token time and outcome labels by arm. CHAT_LEAD_EFFORT_AB_DISABLED=1 → null (no arm,
 * today's behaviour); CHAT_LEAD_EFFORT_AB_SHARE=1 → every eligible turn capped (the "keep it" setting). Pure.
 */
export type LeadEffortArm = 'high' | 'max';

export function leadEffortAbShare(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CHAT_LEAD_EFFORT_AB_SHARE;
  if (raw === undefined || String(raw).trim() === '') return 1;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
}

/** FNV-1a over the key → [0, 1). Pure. */
export function stableUnit(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h / 0x100000000;
}

/** The turn's arm, or null when the A/B is off / the turn is not eligible (the caller decides eligibility). Pure. */
export function leadEffortArm(turnKey: string, env: Record<string, string | undefined> = process.env): LeadEffortArm | null {
  if (env.CHAT_LEAD_EFFORT_AB_DISABLED === '1' || !turnKey) return null;
  return stableUnit(`lead-effort-ab:${turnKey}`) < leadEffortAbShare(env) ? 'high' : 'max';
}

/**
 * Low-stakes single-step effort cap for straightforward human `standard` plain-chat turns:
 * when the turn classifier answered all three safety traits low (`stakes < 0.35`,
 * `contested < 0.20`, `multiStep < 0.50`) and placed >= 90% probability mass in
 * `quick + standard` (no checked/research signal), capping reasoning_effort to `'low'`
 * trims 6–12 s of hidden over-thinking while leaving complex, multi-step, contested,
 * high-stakes, checked, research, supervisor, and machine turns untouched. Pure.
 */
export function lowStakesStandardEffortCap(cls: {
  lane?: string | null;
  laneProbs?: Partial<Record<'quick' | 'standard' | 'checked' | 'research', number>> | null;
  stakes?: number | null;
  contested?: number | null;
  multiStep?: number | null;
} | null | undefined): 'low' | null {
  if (!cls || (cls.lane !== 'standard' && cls.lane !== 'quick')) return null;
  const { stakes, contested, multiStep, laneProbs } = cls;
  if (typeof stakes !== 'number' || !Number.isFinite(stakes)) return null;
  if (typeof contested !== 'number' || !Number.isFinite(contested)) return null;
  if (typeof multiStep !== 'number' || !Number.isFinite(multiStep)) return null;
  const pQuick = typeof laneProbs?.quick === 'number' && Number.isFinite(laneProbs.quick) ? laneProbs.quick : 0;
  const pStd = typeof laneProbs?.standard === 'number' && Number.isFinite(laneProbs.standard) ? laneProbs.standard : 0;
  if (pQuick + pStd < 0.90 - 1e-9) return null;
  return stakes < 0.35 && contested < 0.20 && multiStep < 0.50 ? 'low' : null;
}

const COMPLEX_OR_HIGH_STAKES_RE = new RegExp(
  [
    '```',
    '(?:^|\\n)\\s*(?:[-*•]|\\d+[.)])\\s+',
    '\\b(?:architect(?:ure)?|audit|refactor|debug|implement|migration|benchmark|contract|legal|lawsuit|medical|diagnosis|prescription|tax|investment|portfolio|security|vulnerability|exploit|compare|trade-?offs?|step[- ]by[- ]step|comprehensive|in[- ]depth|thorough|analyze|analyse|design|strategy|proposal|report|essay|research|plan)\\b',
    '(?:\\/[a-z0-9._-]+){2,}',
  ].join('|'),
  'i',
);

export function deterministicLowStakesEffortCap(input: {
  message: string;
  hasAttachments?: boolean;
  mode?: string | null;
} | null | undefined): 'low' | null {
  if (!input) return null;
  if (input.hasAttachments) return null;
  const mode = String(input.mode ?? 'thinking').trim().toLowerCase();
  if (mode && mode !== 'thinking' && mode !== 'single_thinking' && mode !== 'quick' && mode !== 'standard') {
    return null;
  }
  const text = String(input.message ?? '').trim();
  if (!text || text.length > 160) return null;
  if (text.includes('\n')) return null;
  if (COMPLEX_OR_HIGH_STAKES_RE.test(text)) return null;
  const questionMarks = (text.match(/\?/g) ?? []).length;
  if (questionMarks > 1) return null;
  return 'low';
}

export function resolveLowStakesEffortCap(
  cls: Parameters<typeof lowStakesStandardEffortCap>[0],
  fallback?: Parameters<typeof deterministicLowStakesEffortCap>[0],
): 'low' | null {
  const hasClassifierTraits = Boolean(
    cls
    && typeof cls.stakes === 'number' && Number.isFinite(cls.stakes)
    && typeof cls.contested === 'number' && Number.isFinite(cls.contested)
    && typeof cls.multiStep === 'number' && Number.isFinite(cls.multiStep),
  );
  if (hasClassifierTraits) {
    return lowStakesStandardEffortCap(cls);
  }
  return deterministicLowStakesEffortCap(fallback);
}
