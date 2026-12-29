/**
 * Freshness by default (ticket d894f163, 2026-12-19).
 *
 * The owner, in a quick-take chat: "Ridiculous that I need to channel you for accuracy." Digby
 * answered a time-sensitive question (cash guidance, a Canadian cyber checklist) from memory
 * with stale facts and only checked after the owner explicitly said "check". The inverse of
 * ticket 99e2f880 (slow lookups): this is SKIPPING the lookup and being confidently stale.
 *
 * Why the existing guards missed it:
 *  - chatFastAnswerDoctrineLine told the fast-answer model "answer now with what you already
 *    know. Only if the question is genuinely time-sensitive make ONE quick lookup" -- the lookup
 *    was optional and left to the fast model's own judgment, which skipped it.
 *  - quickLaneSkippedLiveLookup (ticket 16882195) re-runs a skipped lookup ONLY when the Quick
 *    lane led AND the turn plan's needs_live_web trait is >= 0.8. A quick-take chat turn on the
 *    standard lead (or with the trait below the floor / null) had no backstop at all.
 *
 * This leaf is PURE (no env, no IO): a deterministic time-sensitive-question cue, the
 * freshness-default doctrine note, the skipped-check guard, and the single-pass re-run notice.
 * chat-agent.service.ts wires them: the note rides the doctrine on a cued human turn, and a
 * first pass that answered a cued question from memory (NO tool call of any kind) is re-run
 * ONCE with FRESHNESS_LOOKUP_NOTICE (one search, no chaining -- bounded like the Quick-lane guard).
 *
 * Two review-driven carve-outs (independent review of e7013cef, ticket d894f163):
 *  - The cue reads the user's QUESTION TEXT only (ctx.queryMessage), never the appended
 *    documentText -- a contract mentioning a 2026 date or "rates" is not a time-sensitive question.
 *  - The guard arms only on a ZERO-tool-call first pass: a pass that called ANY tool (web,
 *    connector like calendar_list_events, a file read) grounded its answer in data, not memory,
 *    and must not get a second lead pass with a web-search order. Bare deictic time words
 *    (today / this week / recently) cue only together with a changing-facts topic, so
 *    "what's on my calendar today?" never cues.
 */

/** Strong temporal markers that alone make a question current-facts-shaped (news / latest / current / prices ...). */
const FRESHNESS_MARKERS_RE = /\b(?:latest|current|currently|as of|right now|announced|announcement(?:s)?|news|priced?|prices?|pricing|inflation|interest rates?|mortgage rates?|exchange rates?|minimum wage|elections?|weather|forecast)\b/i;

/** Bare deictic time words -- only cue when the question ALSO names a changing-facts topic. */
const DEICTIC_TIME_RE = /\b(?:today|tonight|this (?:morning|afternoon|evening|week|month|quarter|year)|recent(?:ly)?|upcoming|so far)\b/i;

/** Topic nouns that mark a question current-facts-shaped when the message reads as a question or an ask for the artifact. */
const FRESHNESS_TOPICS_RE = /\b(?:policy|policies|regulations?|legislation|tariffs?|guidance|guidelines?|requirements?|deadlines?|eligib(?:le|ility)|benefits?|credits?|tax(?:es|ed|ing|year)?|rebates?|subsid(?:y|ies|iz\w*)|checklist|rates?|fees?|programs?|budgets?|rules? changed)\b/i;

/** Interrogative shape ("what is...", "does...", trailing "?") -- separates a question from an imperative. */
const QUESTION_SHAPE_RE = /\?|\b(?:what|who|when|where|why|how|which|is|are|was|were|do|does|did|can|could|should|would|will|has|have|any)\b/i;

/** "give me the checklist / guidance" -- an explicit ask for the current artifact. */
const GET_ARTIFACT_RE = /\b(?:give|get|send|show|find|pull|share)\b[^.!?\n]{0,60}\b(?:checklist|guidance|guidelines?|rules|policy|policies|requirements|deadlines?)\b/i;

/** "has the policy changed", "did the fee go up" -- an explicit ask about change. */
const CHANGE_ASK_RE = /\b(?:has|have|did|is|are|was|were)\b[^.!?\n]{0,80}\b(?:chang\w+|updat\w+|increas\w+|reduc\w+|lower\w+|rais\w+|cut|drop(?:ped)?|expir\w+)\b/i;

/** A near-future year in the message ("2026 limits", "2027 rates") -- current-facts framing. */
const FRESHNESS_YEAR_RE = /\b20(?:2[5-9]|3\d)\b/;

/** A message that needs current facts: news, government announcements, prices, policy, guidance, checklists. */
export function timeSensitiveQuestion(text: string | null | undefined): boolean {
  const t = String(text ?? '');
  if (!t.trim()) return false;
  if (FRESHNESS_MARKERS_RE.test(t) || FRESHNESS_YEAR_RE.test(t) || CHANGE_ASK_RE.test(t)) return true;
  if (GET_ARTIFACT_RE.test(t)) return true;
  if (!FRESHNESS_TOPICS_RE.test(t)) return false;
  return QUESTION_SHAPE_RE.test(t) || DEICTIC_TIME_RE.test(t);
}

export interface FreshnessLookupInput {
  /** The user's QUESTION text for this turn (ctx.queryMessage -- never the appended documentText). */
  message: string | null | undefined;
  /** The first pass's result.parts (tool_call entries). */
  parts: unknown[] | null | undefined;
  /** Instance has web search configured (webSearchMissingOnInstance() === false). */
  webSearchConfigured: boolean;
}

/**
 * The freshness guard: a time-sensitive question was answered from MEMORY -- the first pass
 * made NO tool call of any kind. A pass that called ANY tool (a web search, a connector like
 * calendar_list_events / plaid_get_transactions, a file read) grounded its answer in data,
 * not memory: re-running those with a web-search order would double-call the lead and
 * contradict the quick-lane brief's own-data carve-out. Only fires when web search exists.
 */
export function freshnessLookupSkipped(i: FreshnessLookupInput): boolean {
  if (!i.webSearchConfigured) return false;
  if (!timeSensitiveQuestion(i.message)) return false;
  return !(i.parts || []).some((p: any) => p?.type === 'tool_call');
}

/**
 * The doctrine note appended on a cued human turn: accuracy on current facts is the DEFAULT
 * (one bounded lookup before answering), and an answer from memory must lead with its
 * uncertainty instead of asserting stale facts.
 */
export function freshnessDefaultNote(opts: { webSearchConfigured?: boolean } = {}): string {
  const noWeb = opts.webSearchConfigured === false;
  const lines = [
    '## Freshness by default (this turn)',
    'This question touches things that change (news, prices, rates, rules, policy, government guidance or programs, deadlines). Accuracy on current facts is the DEFAULT -- never something the user must ask you for.',
    noWeb
      ? '- This instance has NO live web search, so verify what you can from the user\'s own files and accounts; when the answer depends on current facts you could not verify, OPEN the answer by saying plainly which parts are from memory and may be out of date.'
      : [
        '- Make ONE quick search_engine lookup BEFORE you answer, and answer from its results (name the source). Single pass: one search, no chaining -- this stays fast.',
        '- Never assert a current figure, rule, deadline or status from memory. If you answer from memory without a lookup, OPEN with that uncertainty: say plainly it is from memory and may be out of date, instead of presenting it as current fact.',
      ].join('\n'),
  ];
  return lines.join('\n');
}

/** The one-shot re-run notice: orders the single bounded search the first pass skipped. */
export const FRESHNESS_LOOKUP_NOTICE =
  '[HARNESS NOTE -- FRESHNESS CHECK NOT DONE: your previous attempt answered this time-sensitive question from memory with NO web search. '
  + 'Current facts are the default here -- the user should never have to ask you to check. '
  + 'Call search_engine ONCE now (single pass -- no chaining), then answer the question from its results (name the source). '
  + 'If the search fails or does not settle it, answer what you can and OPEN with what is unverified: say plainly which parts are from memory and may be out of date.]';
