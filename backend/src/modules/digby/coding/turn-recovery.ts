/**
 * Truncated-thinking recovery (2026-09-11 — owner: "we wanted the supervisor
 * on glm-5.3 max thinking; figure out what went wrong").
 *
 * On thinking models the reasoning stream counts against the per-turn output
 * cap. GLM-5.3 at reasoning_effort 'max' spent the whole 16k per-turn default
 * reasoning about a long supervisor note and returned finish_reason 'length'
 * with EMPTY content; the loop treated that as "the model answered nothing"
 * and the run ended with no final (23 of 124 supervisor wakes after the 09-10
 * seat swap). These helpers are pure so the decision and the reshaped provider
 * extras are unit-tested without the agent loop's module graph.
 *
 * Review 2026-09-13 issue 6: the cap key is PROVIDER-SPECIFIC. Kimi K3's
 * contract is `max_completion_tokens` and its ProviderConfig strips
 * `max_tokens` via omitParams, so the original recovery (which only raised
 * `max_tokens`) was a no-op on Kimi — 4 recoveries on 09-13 re-rolled the same
 * 16,384 budget (reasoning 67-71k chars each). The recovery now raises whichever
 * key the seat actually honours. Kimi K3's documented `max_completion_tokens`
 * range is default 131,072 / max 1,048,576 (platform.kimi.ai K3 quickstart,
 * checked 2026-09-13), so doubling to the 65,536 floor is well inside the cap.
 */

export interface TurnToolCallLike {
  id?: string;
  name?: string | null;
  arguments?: string | null;
}

export interface TurnLike {
  content?: string | null;
  reasoning?: string | null;
  finishReason?: string | null;
  toolCalls?: ReadonlyArray<TurnToolCallLike | unknown>;
  /** Optional remaining prompt headroom (tokens) for length-truncated prose continuations. */
  promptHeadroomTokens?: number | null;
}

/** An answer-less turn whose budget went to thinking: no tool calls, no prose,
 *  and either the provider said 'length' or it streamed reasoning only. */
export function isEmptyTruncatedTurn(turn: TurnLike): boolean {
  if ((turn.toolCalls?.length ?? 0) > 0) return false;
  if ((turn.content ?? '').trim()) return false;
  if (turn.finishReason === 'cancelled' || turn.finishReason === 'error') return false;
  return turn.finishReason === 'length' || (turn.reasoning ?? '').length > 0;
}

/** Recovery floor for the retried turn's output budget. */
export const TRUNCATION_RECOVERY_MIN_MAX_TOKENS = 65_536;

/** The per-turn output-cap keys a seat may honour. */
export type OutputCapKey = 'max_tokens' | 'max_completion_tokens';

/**
 * Review 2026-09-13 issue 6: which payload key bounds this seat's output.
 * `max_completion_tokens` when the seat already carries it OR strips
 * `max_tokens` via omitParams (Kimi K3 does both); `max_tokens` otherwise
 * (GLM-5.3, DeepSeek, Qwen, custom endpoints — the runModelTurn default).
 */
export function truncationCapKey(extra: Record<string, any> | undefined, omitParams?: readonly string[]): OutputCapKey {
  const prev = extra ?? {};
  if (prev.max_completion_tokens !== undefined) return 'max_completion_tokens';
  if (omitParams?.includes('max_tokens')) return 'max_completion_tokens';
  return 'max_tokens';
}

/**
 * Provider extras for the retry: at least double the output budget (floor
 * 65,536) on the cap key the seat honours and, when the seat runs at
 * reasoning_effort 'max', one notch less thinking ('high'). Every other extra
 * is preserved; the input is not mutated.
 *
 * Review 2026-09-13 issue 6: takes the provider's omitParams so a seat that
 * strips `max_tokens` gets `max_completion_tokens` raised instead of a key the
 * payload assembly deletes.
 */
export function recoveryExtras(extra: Record<string, any> | undefined, omitParams?: readonly string[]): Record<string, any> {
  const prev = extra ?? {};
  const capKey = truncationCapKey(prev, omitParams);
  // 16,384 is the runModelTurn `max_tokens` default — the budget the failed
  // turn actually ran with whenever the seat set no cap of its own.
  const prevMax = Number(prev[capKey]) || 16_384;
  return {
    ...prev,
    [capKey]: Math.max(prevMax * 2, TRUNCATION_RECOVERY_MIN_MAX_TOKENS),
    ...(prev.reasoning_effort === 'max' ? { reasoning_effort: 'high' } : {}),
  };
}

/**
 * Proactive step-budget wrap-up notice for bounded top-level chat and coding
 * runs (`stepBudget >= 10`). Fires at most once when remaining tool-enabled
 * steps `(stepBudget - 1) - step` drop to `<= clamp(floor(stepBudget * 0.1), 3, 5)`
 * (e.g. 5 tool steps left on a 60-step run, 3 on a 15–30 step run), never
 * duplicates a wall-clock wrap-up notice, and leaves short (< 10 step)
 * runs/checkers untouched. Pure.
 */
export const STEP_BUDGET_WRAPUP_MIN_BUDGET = 10;
export const STEP_BUDGET_WRAPUP_MIN_REMAINING = 3;
export const STEP_BUDGET_WRAPUP_MAX_REMAINING = 5;
export const STEP_BUDGET_WRAPUP_FRACTION = 0.1;

export function shouldEmitStepBudgetWrapUpNotice(o: {
  profileKind: string;
  step: number;
  stepBudget: number;
  alreadyEmitted: boolean;
  wrapUpNoticeEmitted: boolean;
  lastStep: boolean;
  deadlineHit: boolean;
  hasTools: boolean;
}): { emit: boolean; remainingToolSteps: number } {
  if (
    o.alreadyEmitted
    || o.wrapUpNoticeEmitted
    || o.lastStep
    || o.deadlineHit
    || !o.hasTools
    || (o.profileKind !== 'coding' && o.profileKind !== 'chat')
  ) {
    return { emit: false, remainingToolSteps: 0 };
  }
  if (!Number.isFinite(o.stepBudget) || o.stepBudget < STEP_BUDGET_WRAPUP_MIN_BUDGET) {
    return { emit: false, remainingToolSteps: 0 };
  }
  if (!Number.isFinite(o.step) || o.step <= 0) {
    return { emit: false, remainingToolSteps: 0 };
  }
  const remainingToolSteps = Math.floor(o.stepBudget) - 1 - Math.floor(o.step);
  if (remainingToolSteps <= 0) return { emit: false, remainingToolSteps: 0 };
  const threshold = Math.min(
    STEP_BUDGET_WRAPUP_MAX_REMAINING,
    Math.max(STEP_BUDGET_WRAPUP_MIN_REMAINING, Math.floor(o.stepBudget * STEP_BUDGET_WRAPUP_FRACTION)),
  );
  if (remainingToolSteps > threshold) {
    return { emit: false, remainingToolSteps };
  }
  return { emit: true, remainingToolSteps };
}

export function buildStepBudgetWrapUpNotice(
  profileKind: string,
  remainingToolSteps: number,
): string {
  const n = Math.max(1, Math.floor(remainingToolSteps));
  const stepWord = n === 1 ? 'step remains' : 'steps remain';
  if (profileKind === 'coding') {
    return `[HARNESS STEP BUDGET — not typed by the user] Only ${n} tool-calling ${stepWord} before tool calls close. Stop further exploration and immediately write, verify, and finalize your requested deliverables now.`;
  }
  return `[HARNESS STEP BUDGET — not typed by the user] Only ${n} tool-calling ${stepWord} before tool calls close. Stop redundant read/search/pagination loops and immediately execute any remaining required actions (writes, edits, messages, or replies) now.`;
}

/**
 * Universal chat tool-round wind-down & reserved delivery-slot helpers.
 */
export const CHAT_FINAL_ROUND_MIN_BUDGET = 4;

export function shouldEmitChatFinalToolRoundNotice(o: {
  profileKind: string;
  step: number;
  stepBudget: number;
  lastStep: boolean;
  deadlineHit: boolean;
  hasTools: boolean;
  emittedAtRemaining?: number | null;
}): { emit: boolean; remainingToolSteps: number; isFinalToolRound: boolean } {
  if (
    o.profileKind !== 'chat'
    || o.lastStep
    || o.deadlineHit
    || !o.hasTools
    || !Number.isFinite(o.stepBudget)
    || o.stepBudget < CHAT_FINAL_ROUND_MIN_BUDGET
    || !Number.isFinite(o.step)
    || o.step < 0
  ) {
    return { emit: false, remainingToolSteps: 0, isFinalToolRound: false };
  }
  const remainingToolSteps = Math.floor(o.stepBudget) - 1 - Math.floor(o.step);
  if (remainingToolSteps <= 0) {
    return { emit: false, remainingToolSteps: 0, isFinalToolRound: false };
  }
  const isFinalToolRound = remainingToolSteps === 1;
  if (remainingToolSteps > 2) {
    return { emit: false, remainingToolSteps, isFinalToolRound: false };
  }
  if (typeof o.emittedAtRemaining === 'number' && o.emittedAtRemaining === remainingToolSteps) {
    return { emit: false, remainingToolSteps, isFinalToolRound };
  }
  return { emit: true, remainingToolSteps, isFinalToolRound };
}

export function buildChatFinalToolRoundNotice(remainingToolSteps: number): string {
  const n = Math.max(1, Math.floor(remainingToolSteps));
  if (n === 1) {
    return '[HARNESS FINAL TOOL ROUND — not typed by the user] This is your FINAL tool-calling round before tools close. Do NOT start another search or read — execute any required delivery, message, email, file, or canvas action RIGHT NOW in this turn.';
  }
  return `[HARNESS TOOL BUDGET — not typed by the user] Only ${n} tool-calling rounds remain before tools close. Wrap up reads/searches immediately and execute any requested delivery, message, email, file, or canvas action now.`;
}

const PURE_READ_ONLY_TOOL_NAMES = new Set([
  'web_pipe',
  'youtube_pipe',
  'search_engine',
  'search_memory',
  'list_memory',
  'recall_past_chats',
  'query_knowledge_graph',
  'get_document_outline',
  'list_learnings',
  'fetch_image',
  'browser_task',
]);

const DELIVERY_EXACT_NAMES = new Set([
  'notify_user',
  'ask_user',
  'write_file',
  'edit_file',
  'apply_patch',
  'fill_pdf_form',
  'create_canvas',
  'update_canvas',
  'patch_canvas',
  'create_document',
  'update_document',
  'create_note',
  'edit_note',
  'schedule_message',
  'schedule_self',
  'update_schedule',
  'open_pull_request',
  'generate_image',
  'generate_video',
  'image_generate',
  'video_generate',
]);

const DELIVERY_VERB_RE = new RegExp(
  [
    '^(?:send_|deliver_|notify_|post_|reply_)',
    '(?:_send_|_reply|_post_|_create_draft|_send$|_post$|_deliver$)',
    '(?:^|_)(?:create_event|update_event|create_task|update_task|create_issue|create_comment|add_comment|create_pull_request|send_email|send_mail|send_message|post_message)$',
  ].join('|'),
  'i',
);

const READ_OR_SEARCH_TOOL_RE = new RegExp(
  [
    '^(?:web_pipe|scrape_|fetch_|web_search|search_web|web_fetch|read_|get_|list_|search_|query_|find_|describe_|inspect_|lookup_|recall_|glob|grep|ast_search|local_read_|local_search_)',
    '(?:_list_|_search_|_get_|_read_|_fetch_|_query_|_find_|_describe_|_inspect_|_lookup_|_recall_)',
    '(?:_list|_search|_get|_read|_fetch|_query|_find|_describe|_inspect|_lookup|_recall|_metrics|_history|_thread|_details|_outline|_status)$',
  ].join('|'),
  'i',
);

export function isDeliveryOrSideEffectTool(name: string): boolean {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n) return false;
  if (PURE_READ_ONLY_TOOL_NAMES.has(n)) return false;
  if (DELIVERY_EXACT_NAMES.has(n)) return true;
  if (READ_OR_SEARCH_TOOL_RE.test(n)) return false;
  if (DELIVERY_VERB_RE.test(n)) return true;
  return false;
}

export function filterDeliveryOnlyTools<T extends { function?: { name?: string } }>(
  tools: readonly T[],
): T[] {
  return tools.filter((t) => isDeliveryOrSideEffectTool(String(t?.function?.name ?? '')));
}

/** Max output-cap boost retries on `finish_reason='length'` (exponential 2^attempt up to ceiling). */
export const MAX_OUTPUT_CAP_RETRIES = 3;

/** Minimum remaining prompt headroom (tokens) required to safely request a prose continuation. */
export const TRUNCATED_PROSE_MIN_HEADROOM_TOKENS = 512;

/** Default minimum character overlap considered a duplicated seam between truncated prose parts. */
export const DEFAULT_MIN_CONTINUATION_OVERLAP = 32;

/**
 * True when a `finish_reason === 'length'` turn emitted one or more tool calls whose
 * arguments or structure were truncated/incomplete (missing name, empty args, or
 * unparseable/non-object JSON arguments). Pure.
 */
export function isTruncatedToolCallTurn(turn: TurnLike): boolean {
  if (turn.finishReason !== 'length') return false;
  const calls = turn.toolCalls;
  if (!Array.isArray(calls) || calls.length === 0) return false;
  for (const tc of calls) {
    if (!tc || typeof tc !== 'object') return true;
    const rec = tc as TurnToolCallLike;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name) return true;
    if (typeof rec.arguments !== 'string') return true;
    const trimmed = rec.arguments.trim();
    if (!trimmed) return true;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * True when a `finish_reason === 'length'` turn produced non-empty prose with zero
 * tool calls and enough remaining prompt headroom (`>= 512` tokens) to continue
 * seamlessly. Pure.
 */
export function isTruncatedProseTurn(
  turn: TurnLike,
  optsOrHeadroom?: number | null | { promptHeadroomTokens?: number | null; minHeadroomTokens?: number },
): boolean {
  if (turn.finishReason !== 'length') return false;
  if ((turn.toolCalls?.length ?? 0) > 0) return false;
  if (!(turn.content ?? '').trim()) return false;

  const minHeadroom =
    optsOrHeadroom && typeof optsOrHeadroom === 'object' && typeof optsOrHeadroom.minHeadroomTokens === 'number' && Number.isFinite(optsOrHeadroom.minHeadroomTokens)
      ? Math.max(0, Math.floor(optsOrHeadroom.minHeadroomTokens))
      : TRUNCATED_PROSE_MIN_HEADROOM_TOKENS;

  const headroom =
    typeof optsOrHeadroom === 'number' || optsOrHeadroom === null
      ? optsOrHeadroom
      : optsOrHeadroom && typeof optsOrHeadroom === 'object' && optsOrHeadroom.promptHeadroomTokens !== undefined
        ? optsOrHeadroom.promptHeadroomTokens
        : turn.promptHeadroomTokens;

  if (headroom === null) return false;
  if (headroom !== undefined) {
    if (typeof headroom !== 'number' || !Number.isFinite(headroom) || headroom < minHeadroom) {
      return false;
    }
  }
  return true;
}

/**
 * KMP prefix-function seam-overlap finder: returns the length of the longest
 * prefix of `next` that matches a suffix of `prev` (or `0` if shorter than
 * `minOverlap`, default 32). Runs in O(|prev| + |next|) time. Pure.
 */
export function findContinuationOverlap(
  prev: string,
  next: string,
  minOverlap = DEFAULT_MIN_CONTINUATION_OVERLAP,
): number {
  const min = Number.isFinite(minOverlap) && minOverlap > 0 ? Math.floor(minOverlap) : DEFAULT_MIN_CONTINUATION_OVERLAP;
  if (!prev || !next || prev.length < min || next.length < min) return 0;

  const prevTail = prev.length > next.length ? prev.slice(prev.length - next.length) : prev;
  const m = next.length;
  const pi = new Int32Array(m);

  let matched = 0;
  for (let i = 1; i < m; i++) {
    while (matched > 0 && next.charCodeAt(i) !== next.charCodeAt(matched)) {
      matched = pi[matched - 1];
    }
    if (next.charCodeAt(i) === next.charCodeAt(matched)) {
      matched += 1;
      pi[i] = matched;
    }
  }

  matched = 0;
  const lastIdx = prevTail.length - 1;
  for (let i = 0; i <= lastIdx; i++) {
    const ch = prevTail.charCodeAt(i);
    while (matched > 0 && ch !== next.charCodeAt(matched)) {
      matched = pi[matched - 1];
    }
    if (ch === next.charCodeAt(matched)) {
      matched += 1;
      if (matched === m) {
        if (i === lastIdx) return matched;
        matched = pi[matched - 1];
      }
    }
  }

  return matched >= min ? matched : 0;
}

/**
 * Cleanly stitch two partial prose fragments produced across a `finish_reason='length'`
 * continuation, removing duplicated seam text via `findContinuationOverlap`. Pure.
 */
export function joinTruncatedParts(
  prev: string,
  next: string,
  minOverlap = DEFAULT_MIN_CONTINUATION_OVERLAP,
): string {
  if (!prev) return next || '';
  if (!next) return prev;

  const overlap = findContinuationOverlap(prev, next, minOverlap);
  if (overlap > 0) {
    const tail = next.slice(overlap);
    return tail ? prev + tail : prev;
  }

  if (/\s$/.test(prev) || /^\s/.test(next)) {
    return prev + next;
  }
  if (/[.!?:;]$/.test(prev) || /^(?:#|\*|-|\d+\.|```|\|)/.test(next)) {
    return `${prev}\n${next}`;
  }
  return prev + next;
}

/**
 * Exponential `2^attempt` output-cap escalation up to `ceiling`, bounded at
 * `MAX_OUTPUT_CAP_RETRIES` (3). Pure.
 */
export function boostedOutputCap(currentCap: number, attempt: number, ceiling: number): number {
  const safeCeiling =
    typeof ceiling === 'number' && Number.isFinite(ceiling) && ceiling > 0
      ? Math.floor(ceiling)
      : TRUNCATION_RECOVERY_MIN_MAX_TOKENS;
  const safeCap =
    typeof currentCap === 'number' && Number.isFinite(currentCap) && currentCap > 0
      ? Math.floor(currentCap)
      : 16_384;
  if (!Number.isFinite(attempt) || attempt <= 0) {
    return Math.min(safeCap, safeCeiling);
  }
  const boundedAttempt = Math.min(MAX_OUTPUT_CAP_RETRIES, Math.floor(attempt));
  const escalated = safeCap * Math.pow(2, boundedAttempt);
  return Math.min(safeCeiling, Math.floor(escalated));
}

/**
 * Whether a `finish_reason='length'` retry should disable thinking (where the seat
 * supports it) so the full output ceiling is available for tool calls / prose.
 * True once the cap is already at/above `ceiling` on retry >= 2, or on the final
 * retry attempt (`>= MAX_OUTPUT_CAP_RETRIES`). Pure.
 */
export function shouldDisableThinkingOnRetry(
  attempt: number,
  currentCap: number,
  ceiling: number,
): boolean {
  if (!Number.isFinite(attempt) || attempt <= 0) return false;
  const a = Math.floor(attempt);
  if (a >= MAX_OUTPUT_CAP_RETRIES) return true;
  if (
    a >= 2 &&
    Number.isFinite(currentCap) &&
    Number.isFinite(ceiling) &&
    ceiling > 0 &&
    currentCap >= ceiling
  ) {
    return true;
  }
  return false;
}
