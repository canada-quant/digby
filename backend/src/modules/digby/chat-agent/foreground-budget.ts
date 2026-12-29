/**
 * FOREGROUND BUDGET — every normal chat answers inside a time limit, and long
 * work moves to the background (owner 2026-11-23: "users get responses quickly
 * while background work continues … do this exactly").
 *
 * WHAT WAS MEASURED (goal "Responsive ordinary chats"): the slowest tenth of
 * plain-chat turns kept the user waiting 74 s or more for a first word, and the
 * wait was the lead's own tool loop on ordinary (non-quick) turns — a research
 * turn ran its whole council on the user's stream for minutes. The one piece of
 * the framework that already bounded this was the supervisor-chat answer-first
 * split (owner-answer-first.ts): past ~45 s the tool rounds end, the answer is
 * written with what the run holds, and the rest runs as a turn continuation
 * with a task card. It covered two supervisor chats.
 *
 * WHAT THIS DOES — two rules, both on HUMAN turns of PLAIN chats only (never a
 * supervisor chat, a machine wake, a Dig-deeper rung, a continuation round, a
 * shared-chat participant's turn, a ghost chat or a Telegram send):
 *
 *   1. THE TIME LIMIT. About CHAT_FOREGROUND_BUDGET_MS (45 s) into the turn the
 *      agent loop's `endTurnAfterToolRound` hook ends the tool rounds at the
 *      next step boundary; the model answers with what it holds and closes with
 *      ONE "Follow-through: …" line. "Follow-through: none" ⇒ the answer is
 *      complete and the line is dropped. Named items ⇒ the EXISTING turn
 *      continuation (turn-continuation.ts, reason 'answer_first_split') runs
 *      them in the background of the same chat, with the task card, and posts
 *      the result as a new message. A missing line arms nothing by itself — the
 *      ordinary plain-chat verdict (classifyRunEnd) decides, so a complete
 *      answer is never rewritten to "still working".
 *
 *   2. RESEARCH IS A BACKGROUND TASK. A turn the router sent to research
 *      (mode deep_research — the council) no longer runs the council on the
 *      user's stream. The turn itself becomes a QUICK TAKE (Level 1 shape, the
 *      time limit above applies, a doctrine note says a full research run
 *      follows), and the council runs as ONE background continuation round
 *      (reason 'research_handoff', mode deep_research, never re-armed) that
 *      posts the full findings as a new message. A quick take that ends in a
 *      genuine question for the user (credentials, an ambiguous target) starts
 *      no research — the user answers first.
 *
 * A background round of either kind carries the `answerFirst` stash, so the
 * machinery the supervisor follow-through already has applies unchanged: a
 * newer user message never DROPS the round (it runs after that turn), a user
 * message that PREEMPTS a running round re-queues it (≤ ANSWER_FIRST_MAX_RESUMES,
 * held so the user's own turn starts first), a deploy cut re-queues it, and a
 * lost Redis stash is rebuilt from the prompt marker. The chat stays usable
 * while the work runs.
 *
 * Kill switches (each restores the previous behaviour on its own):
 *   CHAT_FOREGROUND_BUDGET_DISABLED=1      — no time limit, no split (rule 1);
 *   RESEARCH_BACKGROUND_HANDOFF_DISABLED=1 — a research turn runs its council
 *                                            on the user's stream again (rule 2).
 * Both are held OFF while turn continuation cannot run
 * (TURN_CONTINUATION_DISABLED=1 / CONTINUATION_MAX_ROUNDS=0) — a split with no
 * follow-through would drop the user's work. CHAT_FOREGROUND_BUDGET_MS tunes
 * the limit (default 45 000, clamped 15 000 – 600 000).
 *
 * THE LIMIT IS THE WHOLE TURN, AND A RUNNING LOOKUP CANNOT OUTLAST IT
 * (2026-11-24 — the first production run measured 227.8 s and 240.5 s on two
 * turns that split correctly: each had ONE web lookup running 200+ s, and a
 * limit that acts only between steps waits for it). Two changes:
 *   - the limit is split into a LOOKUP WINDOW and an ANSWER RESERVE
 *     (CHAT_FOREGROUND_ANSWER_RESERVE_MS, default 45 000, at most half the
 *     limit): tool rounds end at limit − reserve, so the answer is written
 *     INSIDE the limit instead of starting at it;
 *   - a read still running at the end of the lookup window — a web read, or
 *     (2026-11-26, FB-1 lever 1) a read-only connector read — is no longer
 *     waited for (coding/tool-wait-bound.ts — the read is never cancelled, only
 *     the wait ends; a read not yet started is not started). The model gets a
 *     short note in place of the result and names the lookup on its
 *     Follow-through line, so the background round runs it.
 *   Kill switch for the second: TOOL_WAIT_BOUND_DISABLED=1 (the loop waits for
 *   every tool call again; the window and the reserve still apply between steps).
 *
 * Telemetry (loop_metrics): `chat_foreground_budget` — ONE row per eligible
 * human turn; value = the turn's answer-or-hand-off time in ms (the bar: 95 %
 * of turns ≤ the limit), meta carries the first-word ms (the bar: half of turns
 * ≤ 3 s), where the split fired, the follow-through line and what was armed.
 * `turn_continuation` rows of these rounds carry `foregroundBudget: true`.
 *
 * Pure apart from the env reads — the chat-agent run-start path loads it under
 * thin mocks.
 */
import { CONTINUATION_LINE, continuationItemsUserClean, localizedContinuationLine, type RunEndVerdict } from './turn-continuation';
import type { UiLocale } from '../ui-locale';
import type { AnswerFirstObserver, FollowThrough } from './owner-answer-first';
import type { ToolWaitLimit } from '../coding/tool-wait-bound';
import { lateLookupsBriefLine } from './late-lookups';

export const CHAT_FOREGROUND_BUDGET_DISABLED_ENV = 'CHAT_FOREGROUND_BUDGET_DISABLED';
export const RESEARCH_BACKGROUND_HANDOFF_DISABLED_ENV = 'RESEARCH_BACKGROUND_HANDOFF_DISABLED';
export const CHAT_FOREGROUND_BUDGET_MS_ENV = 'CHAT_FOREGROUND_BUDGET_MS';
/** The time limit (from post-context loop start) after which tool rounds wrap up and the answer is written with what the run holds.
 * Raised from 45 s to 120 s (2026-11-30): thinking lead models have a ~15 s median TTFT and multi-tool turns routinely take 35–80 s;
 * a 30 s lookup window split 56–78% of real human turns into empty stubs. */
export const CHAT_FOREGROUND_BUDGET_MS_DEFAULT = 120_000;
export const CHAT_FOREGROUND_BUDGET_MS_MIN = 15_000;
export const CHAT_FOREGROUND_BUDGET_MS_MAX = 600_000;
/** The part of the limit kept for WRITING the answer: tool rounds end at limit − reserve.
 * Raised from 20 s to 45 s (2026-12-04, ticket 8e81002f): the wrap-up beat is a thinking lead's
 * FINAL answer — measured 7–36 s to its first word plus 15–40 s of stream, so a 20 s reserve had
 * split turns starting the answer AT the limit and routinely landing 121–170 s (17 of the 20 misses
 * in the 2026-12-04 24 h breach window, all split=true cap overshoot). 45 s keeps the lookup window
 * at 75 s — still 2.5× the 30 s window that over-split turns into empty stubs on 2026-11-30 — and
 * gives the wrap-up beat room to LAND inside the limit; whatever it names on its Follow-through
 * line continues in the background either way. */
export const CHAT_FOREGROUND_ANSWER_RESERVE_MS_ENV = 'CHAT_FOREGROUND_ANSWER_RESERVE_MS';
export const CHAT_FOREGROUND_ANSWER_RESERVE_MS_DEFAULT = 45_000;
/** The grace past the limit for legacy answer-beat limit helpers (retained for pure helper/test compatibility). */
export const CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_ENV = 'CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS';
export const CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_DEFAULT = 2_000;
export const CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_MIN = 0;
export const CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_MAX = 30_000;
/**
 * Ticket a63a0c1f (defect 2, 2026-12-06): the bounded COMPLETION GRACE granted
 * to a mid-loop model turn that is actively streaming tool-call ARGUMENT bytes
 * when the model-beat cut (the lookup window, default 75 s) fires. Without it
 * the cut destroys the stream mid-argument: every accumulated byte of a
 * 24-53 KB update_canvas JSON payload is discarded (fr=cancelled /
 * no_complete_payload) and the turn splits into a background continuation
 * that re-reads the canvas and re-streams the whole payload — 2x tokens and
 * 2-5 min latency per edit (chat 39722782, 8 of 9 edit turns in 2 h).
 *
 * The grace is NOT a budget raise: it only holds the cut while argument bytes
 * keep arriving (see coding-model TOOL_ARG_ACTIVE_WINDOW_MS), a user Stop is
 * never delayed, and the hold is bounded by this value. 0 restores abort-at-
 * once (the pre-a63a0c1f behaviour) exactly. A config VALUE, not a switch —
 * unregistered by the registry naming rule, compose-forwarded like
 * CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS.
 */
export const CHAT_FOREGROUND_TOOL_ARG_GRACE_MS_ENV = 'CHAT_FOREGROUND_TOOL_ARG_GRACE_MS';
export const CHAT_FOREGROUND_TOOL_ARG_GRACE_MS_DEFAULT = 30_000;
export const CHAT_FOREGROUND_TOOL_ARG_GRACE_MS_MIN = 0;
export const CHAT_FOREGROUND_TOOL_ARG_GRACE_MS_MAX = 120_000;
/**
 * FB-1 lever 3 (2026-11-30): the MID-LOOP MODEL BEAT bound. The 2026-11-30 owner retirement (5b45066a9e) killed
 * the FINAL-answer cut permanently; the residual it left is a model turn still in flight when the LOOKUP WINDOW
 * ends — the budget hook (endTurnAfterToolRound) fires only at step boundaries, so the in-flight beat held the
 * turn 20-40 s past the window with NO split and NO follow-through armed (2026-11-30T21:19Z probe: 6/16
 * cap-overshoot misses had split:false). This switch is the named kill: =1|true|on restores fire-at-boundary-only
 * (the mid-loop beat is never cut at the window again) byte-for-byte — the bound is simply never handed to the loop.
 */
export const CHAT_FOREGROUND_MODEL_BEAT_DISABLED_ENV = 'CHAT_FOREGROUND_MODEL_BEAT_DISABLED';

/** FB-1 lever 3: CHAT_FOREGROUND_MODEL_BEAT_DISABLED=1|true|on ⇒ mid-loop model turns are never cut at the lookup window again (fire-at-boundary-only, the pre-lever behaviour). Fail-open: a throw reads as disabled. */
export function chatForegroundModelBeatDisabled(env: Record<string, string | undefined> = process.env): boolean {
  try {
    return on(env[CHAT_FOREGROUND_MODEL_BEAT_DISABLED_ENV]);
  } catch {
    return true; // a switch read that cannot happen leaves the bound ABSENT — the pre-lever behaviour, never a new failure mode
  }
}
/** The lookup window never shrinks below this, whatever the reserve says. */
export const CHAT_FOREGROUND_LOOKUP_WINDOW_MS_MIN = 10_000;
/** The first-word target the metric row is read against (ms). */
export const CHAT_FIRST_WORD_TARGET_MS = 3_000;
/** The loop_metrics kind of the per-turn row. */
export const CHAT_FOREGROUND_BUDGET_METRIC = 'chat_foreground_budget';
/** Ticket 77ab2033 (2026-12-01): release switch for the row's executed-lane stamping + pre-token split. */
export const FOREGROUND_BUDGET_RAN_LANE_DISABLED_ENV = 'FOREGROUND_BUDGET_RAN_LANE_DISABLED';

/** The one line a quick take closes with once its research run is armed. Never a question. */
export const RESEARCH_HANDOFF_LINE = "I'm digging deeper into this in the background and will post the full findings here once they're ready. Feel free to keep chatting in the meantime.";
export const RESEARCH_HANDOFF_LINE_FR = "Je fais une recherche plus approfondie en arrière-plan et je publierai les résultats complets ici dès qu’ils seront prêts. Vous pouvez continuer à discuter entre-temps.";

export function localizedResearchHandoffLine(locale?: UiLocale | null): string {
  return locale === 'fr-CA' ? RESEARCH_HANDOFF_LINE_FR : RESEARCH_HANDOFF_LINE;
}

const on = (v: unknown): boolean => {
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'on';
};

/** CHAT_FOREGROUND_BUDGET_DISABLED=1|true|on ⇒ no time limit on plain-chat turns (rule 1 off). */
export function chatForegroundBudgetDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return on(env[CHAT_FOREGROUND_BUDGET_DISABLED_ENV]);
}

/** FOREGROUND_BUDGET_RAN_LANE_DISABLED=1|true|on ⇒ the chat_foreground_budget row reverts to its pre-77ab2033
 *  shape: `lane` = the turn plan's CLASSIFIED (planned) lane, no planLane / preModelMs / modelMs fields. */
export function foregroundBudgetRanLaneDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return on(env[FOREGROUND_BUDGET_RAN_LANE_DISABLED_ENV]);
}

/** RESEARCH_BACKGROUND_HANDOFF_DISABLED=1|true|on ⇒ a research turn runs its council on the user's stream (rule 2 off). */
export function researchBackgroundHandoffDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return on(env[RESEARCH_BACKGROUND_HANDOFF_DISABLED_ENV]);
}

/** CHAT_FOREGROUND_BUDGET_MS — default 45 000, clamped to [15 000, 600 000]; blank / NaN reads as the default. */
export function chatForegroundBudgetMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[CHAT_FOREGROUND_BUDGET_MS_ENV];
  if (raw == null || String(raw).trim() === '') return CHAT_FOREGROUND_BUDGET_MS_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return CHAT_FOREGROUND_BUDGET_MS_DEFAULT;
  return Math.max(CHAT_FOREGROUND_BUDGET_MS_MIN, Math.min(CHAT_FOREGROUND_BUDGET_MS_MAX, Math.floor(n)));
}

/** The answer reserve (ms): 0 … half the limit. Unset / junk ⇒ the default (also capped at half the limit). */
export function chatForegroundAnswerReserveMs(env: Record<string, string | undefined> = process.env): number {
  const half = Math.floor(chatForegroundBudgetMs(env) / 2);
  const raw = env[CHAT_FOREGROUND_ANSWER_RESERVE_MS_ENV];
  const n = raw == null || String(raw).trim() === '' ? NaN : Number(raw);
  const want = Number.isFinite(n) ? Math.floor(n) : CHAT_FOREGROUND_ANSWER_RESERVE_MS_DEFAULT;
  return Math.max(0, Math.min(half, want));
}

/** The grace (ms) past the limit for chatBudgetAnswerBeatLimit. Default 2 000, clamped [0, 30 000]; blank / NaN ⇒ the default. */
export function chatForegroundAnswerBeatGraceMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_ENV];
  const n = raw == null || String(raw).trim() === '' ? NaN : Number(raw);
  const want = Number.isFinite(n) ? Math.floor(n) : CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_DEFAULT;
  return Math.max(CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_MIN, Math.min(CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_MAX, want));
}

/** a63a0c1f: the tool-argument completion grace (ms) granted to a soft-cancelled turn still actively streaming tool-call argument bytes. Default 30 000, clamped [0, 120 000]; blank / NaN ⇒ the default; 0 ⇒ abort at once (the pre-fix behaviour). */
export function chatForegroundToolArgGraceMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[CHAT_FOREGROUND_TOOL_ARG_GRACE_MS_ENV];
  const n = raw == null || String(raw).trim() === '' ? NaN : Number(raw);
  const want = Number.isFinite(n) ? Math.floor(n) : CHAT_FOREGROUND_TOOL_ARG_GRACE_MS_DEFAULT;
  return Math.max(CHAT_FOREGROUND_TOOL_ARG_GRACE_MS_MIN, Math.min(CHAT_FOREGROUND_TOOL_ARG_GRACE_MS_MAX, want));
}

/**
 * The LOOKUP WINDOW (ms from the turn's start): tool rounds end here and a wait-bounded read still running
 * (web, or a read-only connector read since 2026-11-26) is no longer waited for, so the answer can be written
 * inside the limit. limit − reserve, never below the floor, never above the limit.
 */
export function chatForegroundLookupWindowMs(env: Record<string, string | undefined> = process.env): number {
  const limit = chatForegroundBudgetMs(env);
  return Math.min(limit, Math.max(CHAT_FOREGROUND_LOOKUP_WINDOW_MS_MIN, limit - chatForegroundAnswerReserveMs(env)));
}

// ── Eligibility ─────────────────────────────────────────────────────────────

export interface ForegroundTurnFacts {
  /** A persisted chat (guests have none — nothing could post a result later). */
  hasChat: boolean;
  hasUser: boolean;
  supervisorChat: boolean;
  /** A machine wake / schedule / hook / agent / webhook run. */
  machine: boolean;
  /** A Dig-deeper rung. */
  escalation: boolean;
  /** A continuation round (the background work itself). */
  continuation: boolean;
  /** A shared-chat PARTICIPANT's turn (a background round would run as the owner). */
  sharedParticipant: boolean;
  /** Ghost mode — one private inference, nothing runs behind it. */
  ghost: boolean;
  /** A channel that delivers one reply (Telegram) — a later result would never reach it. */
  singleReplyChannel: boolean;
  /** The message origin when set — only an owner-TYPED turn has somebody waiting. */
  messageOrigin?: string | null;
  /** Turn continuation can run (not disabled, cap > 0). */
  continuationAvailable: boolean;
}

/** A human turn on a plain chat that somebody is waiting on, with a place to post a later result. Pure. */
export function foregroundTurnEligible(f: ForegroundTurnFacts): boolean {
  return f.hasChat && f.hasUser && !f.supervisorChat && !f.machine && !f.escalation && !f.continuation
    && !f.sharedParticipant && !f.ghost && !f.singleReplyChannel
    && (!f.messageOrigin || f.messageOrigin === 'user')
    && f.continuationAvailable;
}

/** Rule 2: this turn was routed to research and its council moves to the background. Pure apart from the env read. */
export function researchHandoffApplies(f: ForegroundTurnFacts & { councilMode: boolean }, env: Record<string, string | undefined> = process.env): boolean {
  return f.councilMode && !researchBackgroundHandoffDisabled(env) && foregroundTurnEligible(f);
}

/** Rule 1: the time limit applies to this turn (never to a council that still runs on the stream). Pure apart from the env read. */
export function foregroundBudgetApplies(f: ForegroundTurnFacts & { councilMode: boolean }, env: Record<string, string | undefined> = process.env): boolean {
  return !f.councilMode && !chatForegroundBudgetDisabled(env) && foregroundTurnEligible(f);
}

// ── Doctrine + the split notices ────────────────────────────────────────────

const secs = (ms: number): number => Math.max(1, Math.round(ms / 1000));

/**
 * Replaces the plain time-budget line of the chat doctrine on a turn the limit governs.
 * `limitMs` is the whole turn; `lookupMs` (default: the limit) is when the tool rounds end.
 */
export function chatBudgetDoctrineLine(limitMs: number, maxSteps: number, lookupMs: number = limitMs): string {
  const s = secs(limitMs);
  const l = secs(Math.min(limitMs, lookupMs));
  return `- ANSWER WITHIN ABOUT ${s} s — the user is waiting on this reply. Make the lookups the question itself needs (at most ${maxSteps} tool rounds), then answer. About ${l} s into this turn the harness ends your tool rounds — a lookup still running then (a web page or a connector read like gmail_search) is not waited for — and you write the answer with what you hold. Start with the quickest lookup that could answer (a search before a multi-page read), so you hold something when that moment comes. Whatever is genuinely still left then runs automatically as a background follow-through on this chat and posts its result here — never hold the answer for it, and never ask the user to confirm it or to say the word.`;
}

/** The tools-off FINAL-TURN notice of the time limit. Starts with the FINAL TURN prefix so a correction round splices it (agent.ts grantToolRound). */
export function chatBudgetSplitNotice(elapsedMs: number): string {
  const s = secs(elapsedMs);
  return `[HARNESS NOTICE — not typed by the user] FINAL TURN: ANSWER NOW — the user has waited ${s} s, so tool calls end here and this answer goes to them now. Lead with the answer from what you hold, then say plainly what is NOT done or not yet verified. Report only what the tool results above show — never describe a search, send, change or check as done unless its tool result is above; a lookup marked [TIME LIMIT] returned NOTHING, so give no figures for what it was meant to find and say it is still running. End with ONE line in exactly this form: "Follow-through: <the remaining work, separated by ';'>" — or "Follow-through: none" when this answer is complete (name remaining work only when the user's request truly needs it). The harness runs any follow-through in the background right after this answer and posts its result in this chat; do not ask the user to confirm, say the word or check back.`;
}

/** The doctrine block of a QUICK TAKE (rule 2) — rides the cross-check slot of the chat doctrine. */
export function researchQuickTakeNote(): string {
  return [
    '## Quick take first (this turn)',
    'A full background research run on this question starts automatically right after this answer and posts its complete findings in this chat. Your job now is the SHORT VERSION the user can read at once:',
    '- Give the direct answer or your best current take in a few tight paragraphs; make at most one or two quick lookups, and only for a fact the take depends on.',
    '- Say plainly what is still uncertain — the research run settles it. Do not attempt the full research here.',
    '- Do not start a sub-session, do not ask whether to proceed, and do not promise anything beyond "the full findings follow in this chat".',
    '- Ask a question back ONLY when the request cannot be researched without the user (credentials, or a target that is genuinely ambiguous between named options) — then ask that one question and nothing else.',
  ].join('\n');
}

/** The tools-off FINAL-TURN notice of a quick take that reached the time limit — no follow-through line: the research run is the follow-through. */
export function researchQuickTakeSplitNotice(elapsedMs: number): string {
  const s = secs(elapsedMs);
  return `[HARNESS NOTICE — not typed by the user] FINAL TURN: ANSWER NOW — the user has waited ${s} s, so tool calls end here and this quick take goes to them now. Give the short version from what you hold and say plainly what is still uncertain. Report only what the tool results above show. The full research run starts in the background right after this answer and posts its findings in this chat — do not attempt it here, and do not ask the user to confirm, say the word or check back.`;
}

// ── A lookup the limit did not wait for (coding/tool-wait-bound.ts) ─────────

/** The prefix every stand-in result of a cut lookup starts with. */
export const TOOL_CUT_PREFIX = '[TIME LIMIT — not a tool error]';

/**
 * What stands in for the result of a read (web or read-only connector) the turn did not wait for. Never a failure shape
 * (learnings-index FAILURE_MARKERS): the read did not fail, the turn ran out of lookup time.
 * `started` false = the read was never started.
 */
export function chatBudgetToolCutNote(tool: string, lookupMs: number, started: boolean, research = false): string {
  const s = secs(lookupMs);
  const what = started
    ? `"${tool}" was still running when this turn's lookup time (${s} s) ran out, so its result is not part of this turn`
    : `"${tool}" was not run — this turn's lookup time (${s} s) had already run out`;
  const next = research
    ? 'Do not call it again in this turn. The background research run that follows this quick take makes this lookup itself; write the quick take from what you hold and say what is still uncertain.'
    : 'You hold NO result from it: do not say or imply it was done, and give no figures, quotes or links it was meant to fetch — not from memory and not from earlier conversations. Do not call it again in this turn. Answer only what your other results support, and name this lookup on the Follow-through line so it runs in the background and its result is posted in this chat.';
  return `${TOOL_CUT_PREFIX} ${what}. ${next}`;
}

/** True for the stand-in result of a lookup the turn did not wait for. */
export function isToolCutNote(result: unknown): boolean {
  return typeof result === 'string' && result.startsWith(TOOL_CUT_PREFIX);
}

// ── The whole request moves to the background (every lookup was cut) ────────

/**
 * The ONE line of a turn whose lookups ALL ran past the window. Written by the harness — the model gets no turn
 * (coding/agent.ts endRunAfterToolRound). First production run of the wait bound: a model told to "answer from
 * what you hold" while holding no lookup result wrote an eight-row table from stale context and said every city
 * had been checked. A line the harness writes cannot invent. A statement — never a question, never an offer.
 * Since 2026-11-30 (ticket 59a7f33a, the uxFriction empty-spillover storm) the live line is wholeHandoffLine():
 * it NAMES the cut lookups and says WHEN the answer lands; this constant is the no-names fallback.
 */
export const WHOLE_HANDOFF_LINE = "This is taking a bit longer to look up, so I'm finishing it in the background and the full answer will be posted here as soon as it's ready. Feel free to keep chatting in the meantime.";
export const WHOLE_HANDOFF_LINE_FR = "La recherche prend un peu plus de temps que prévu, je la termine donc en arrière-plan et la réponse complète sera publiée ici dès qu'elle sera prête. Vous pouvez continuer à discuter entre-temps.";

/**
 * Friendly user-facing names for the lookup tools a whole hand-off can name. An unknown tool falls back to its
 * bare name with underscores as spaces, clamped short so the line stays bounded.
 */
const LOOKUP_LABELS: Record<string, string> = {
  search_engine: 'web search', web_search: 'web search', web_fetch: 'web read',
  scrape_as_markdown: 'page read', scrape_as_html: 'page read', scrape_batch: 'page read',
  web_pipe: 'web research', youtube_pipe: 'web research', browser_task: 'browser read',
  gmail_search: 'Gmail search', gmail_get_message: 'Gmail read', gmail_get_message_html: 'Gmail read', gmail_get_attachment: 'Gmail read',
  drive_search: 'Drive search', drive_get_doc: 'Drive read', sheets_get_data: 'sheet read',
  slack_search: 'Slack search', slack_get_channel_history: 'Slack read',
  asana_search: 'Asana read', calendar_list_events: 'calendar read', calendar_free_busy: 'calendar availability', x_search: 'X search',
  github_get_file_contents: 'GitHub read', github_search_code: 'GitHub read',
  xero_get_invoices: 'Xero read', plaid_get_transactions: 'bank read',
  imessage_get_messages: 'iMessage read', discord_channel_history: 'Discord read',
};

/** `web_pipe` → "web research"; an unknown tool keeps a readable, clamped, underscore-free name. */
export function friendlyLookupLabel(tool: string): string {
  const t = String(tool ?? '').trim().toLowerCase();
  if (!t) return '';
  return (LOOKUP_LABELS[t] ?? t.replace(/[_\s]+/g, ' ')).slice(0, 24);
}

const LOOKUP_LABELS_FR: Record<string, string> = {
  search_engine: 'la recherche Web', web_search: 'la recherche Web', web_fetch: 'la lecture Web',
  scrape_as_markdown: 'la lecture de page', scrape_as_html: 'la lecture de page', scrape_batch: 'la lecture de page',
  web_pipe: 'la recherche Web', youtube_pipe: 'la recherche Web', browser_task: 'la lecture navigateur',
  gmail_search: 'la recherche Gmail', gmail_get_message: 'la lecture Gmail', gmail_get_message_html: 'la lecture Gmail', gmail_get_attachment: 'la lecture Gmail',
  drive_search: 'la recherche Drive', drive_get_doc: 'la lecture Drive', sheets_get_data: 'la lecture de feuille',
  slack_search: 'la recherche Slack', slack_get_channel_history: 'la lecture Slack',
  asana_search: 'la lecture Asana', calendar_list_events: 'la lecture du calendrier', calendar_free_busy: 'les disponibilités du calendrier', x_search: 'la recherche X',
  github_get_file_contents: 'la lecture GitHub', github_search_code: 'la lecture GitHub',
  xero_get_invoices: 'la lecture Xero', plaid_get_transactions: 'la lecture bancaire',
  imessage_get_messages: 'la lecture iMessage', discord_channel_history: 'la lecture Discord',
};

function friendlyLookupLabelFr(tool: string): string {
  const t = String(tool ?? '').trim().toLowerCase();
  if (!t) return '';
  return (LOOKUP_LABELS_FR[t] ?? t.replace(/[_\s]+/g, ' ')).slice(0, 32);
}

/**
 * The whole hand-off line the harness ends the turn with (ticket 59a7f33a: the 2026-11-30 uxFriction alert measured
 * 35 empty foreground spillovers across 19 human chats in 24 h — every one ended the turn with ONLY the hand-off
 * copy, which named neither WHAT is being finished nor WHEN the answer lands). With no cut-lookup names it is
 * exactly WHOLE_HANDOFF_LINE (today's behaviour); with names it says which lookups are being finished and that
 * the answer lands "in the next few minutes" — the honest ETA: the measured follow-through on production is
 * ~4.5 min after the line (chat d73368ee 11-29: line 18:18:52, full answer 18:23:24) with multi-pass tails.
 * At most TWO named lookups plus "N more", and the line stays under 260 chars BY CONSTRUCTION — the uxFriction
 * empty-spillover classifier only reads assistant messages under 260 chars, so it must keep seeing its own line.
 * Still a statement: never a question, never an offer, same closing voice as the static line.
 */
export function wholeHandoffLine(cutLookups: readonly string[] = []): string {
  const distinct = [...new Set(cutLookups.map(friendlyLookupLabel).filter(Boolean))];
  if (!distinct.length) return WHOLE_HANDOFF_LINE;
  const parts = distinct.slice(0, 2);
  if (distinct.length > 2) parts.push(`${distinct.length - 2} more lookup${distinct.length > 3 ? 's' : ''}`);
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `This is taking a bit longer to look up, so I'm finishing the ${list} in the background and the full answer will be posted here in the next few minutes. Feel free to keep chatting in the meantime.`;
}

/** Locale-aware sibling of wholeHandoffLine (defaulting to en-CA byte-identically). Pure. */
export function localizedWholeHandoffLine(cutLookups: readonly string[] = [], locale?: UiLocale | null): string {
  if (locale !== 'fr-CA') return wholeHandoffLine(cutLookups);
  const distinct = [...new Set(cutLookups.map(friendlyLookupLabelFr).filter(Boolean))];
  if (!distinct.length) return WHOLE_HANDOFF_LINE_FR;
  const parts = distinct.slice(0, 2);
  if (distinct.length > 2) parts.push(`${distinct.length - 2} autre${distinct.length > 3 ? 's' : ''} recherche${distinct.length > 3 ? 's' : ''}`);
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} et ${parts[parts.length - 1]}`;
  return `La recherche prend un peu plus de temps que prévu, je termine donc ${list} en arrière-plan et la réponse complète sera publiée ici d'ici quelques minutes. Vous pouvez continuer à discuter entre-temps.`;
}

/**
 * The retraction of a whole hand-off whose background round never armed. Goal 931216c4 (2026-12-02): the FB-1
 * held/stopped swap (chat-agent.service.ts finalize) gated on `answerBeatCut` only, so a WHOLE HAND-OFF turn —
 * whose entire visible text IS the promise (no answer beat exists by construction) — kept the standing promise
 * "the full answer will be posted here" with NO round behind it when the arm threw or never ran, and a plain
 * split whose model wrote its own Follow-through line kept the same promise for the same reason. Measured on
 * prod (scripts/framework-audit/probe-931216c4.js, box A, 72h to 2026-12-02): turn_continuation outcomes
 * stopped 1 / cap 4 / failed 1 / waiting_user 1 of 286, and the whole-handoff arm-failure path left a bare
 * promise with no retraction at all. Same opening as the promise family — the uxFriction empty-spillover
 * classifier (which anchors on this prefix) keeps counting the now honestly-terminal message, which is
 * correct: a retracted promise is still an unanswered turn. A statement — never a question, never an offer.
 * Under 260 chars by construction, same convention as wholeHandoffLine.
 */
export const WHOLE_HANDOFF_STOPPED_LINE = "This is taking a bit longer to look up, and the background follow-through could not start, so the full answer will not be posted here. Send a quick follow-up to pick up where it left off.";
export const WHOLE_HANDOFF_STOPPED_LINE_FR = "La recherche prend un peu plus de temps que prévu, et la poursuite en arrière-plan n'a pas pu démarrer ; la réponse complète ne sera donc pas publiée ici. Envoyez un bref message pour reprendre.";

export function localizedWholeHandoffStoppedLine(locale?: UiLocale | null): string {
  return locale === 'fr-CA' ? WHOLE_HANDOFF_STOPPED_LINE_FR : WHOLE_HANDOFF_STOPPED_LINE;
}

/**
 * The whole request moves to the background when at least one lookup was cut and NOTHING else came back this turn.
 * With any real result in hand the model writes the partial answer (the split notice) and names the rest.
 */
export function wholeHandoffApplies(input: { lookupsCut: number; toolResults: number }): boolean {
  return input.lookupsCut > 0 && input.toolResults === 0;
}

/**
 * A WHOLE HAND-OFF TURN IS NOT CROSS-CHECKED (2026-11-24, owner: "stop the double answer").
 *
 * Seen on production: the harness ended a long turn with WHOLE_HANDOFF_LINE (every lookup cut, nothing to answer
 * from) — and minutes later the Double Checker's late pass REPLACED that line with the checker's own full answer
 * (check state 'updated', "contradicts"), then the background round posted the answer again. Two answers to one
 * question, the first written by the model that was never the lead, on the row that said the answer was coming.
 * A harness line is not an answer: there is nothing in it to check, and "the checker found more than the lead"
 * is exactly what a hand-off looks like. The background round IS the answer (and runs its own check).
 *
 * So on such a turn the checker is stopped at its next step, no late pass is armed and the pill reads "skipped".
 * A split turn (a partial answer + a Follow-through line) is a real answer and is still checked.
 * Kill switch WHOLE_HANDOFF_CHECK_SKIP_DISABLED=1 — the late pass runs on a whole hand-off again.
 */
export const WHOLE_HANDOFF_CHECK_SKIP_DISABLED_ENV = 'WHOLE_HANDOFF_CHECK_SKIP_DISABLED';

export function wholeHandoffCheckSkipDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return String(env[WHOLE_HANDOFF_CHECK_SKIP_DISABLED_ENV] ?? '').trim() === '1';
}

/** True when this turn's cross-check must be skipped: a checker was started AND the harness handed the turn off whole or cut its answer beat (so the background round is the real answer — never post a duplicate Double Checker "Update to an earlier answer" against a stub). */
export function skipCheckOnWholeHandoff(input: { wholeHandoff: boolean; answerBeatCut?: boolean; checkerStarted: boolean }, env: Record<string, string | undefined> = process.env): boolean {
  return (input.wholeHandoff || input.answerBeatCut === true) && input.checkerStarted && !wholeHandoffCheckSkipDisabled(env);
}

/**
 * The note appended to the prompt of the background round that runs a whole request. `lateLookups`: the earlier
 * turn left lookups running and the harness hands their results over before the round's first step (late-lookups.ts).
 */
export function chatBudgetWholeHandoffNote(opts: { lateLookups?: boolean } = {}): string {
  return [
    'BACKGROUND RUN OF THE WHOLE REQUEST: the previous turn ran out of lookup time before any lookup returned, so the user has NO answer yet — only a line saying the full answer will be posted here.',
    opts.lateLookups
      ? `Do the request in full now and post the complete answer as your reply. ${lateLookupsBriefLine()} Make only the lookups that are still missing. Nothing may be reported as looked up unless its tool result is in THIS run or in that block.`
      : 'Do the request in full now: make every lookup it needs, then post the complete answer as your reply. Nothing from the previous turn counts as done, and nothing may be reported as looked up unless its tool result is in THIS run.',
    'If the user has written since, their newest message governs: change or drop this work to match it and say so in one line.',
  ].join('\n');
}

/**
 * The per-call wait limit the agent loop asks for on a turn the time limit governs: every wait-bounded read
 * (web, or a read-only connector read since 2026-11-26) is waited for until the end of the lookup window,
 * counted from the turn's start.
 */
export function chatBudgetToolWaitLimit(input: { turnStartedAt: number; lookupMs: number; research?: boolean }): (tool: string) => ToolWaitLimit {
  // +50 ms: the read gets its whole window, and the step-boundary poll that follows a cut is strictly past the window.
  const cutAt = input.turnStartedAt + input.lookupMs + 50;
  return (tool: string) => ({ cutAt, note: (started: boolean) => chatBudgetToolCutNote(tool, input.lookupMs, started, input.research === true) });
}

// ── FB-1 (2026-11-26): the FINAL-ANSWER BEAT bound ───────────────────────────
// The split notice ends the tool rounds at the lookup window and the model writes the answer in ONE
// more model call — which nothing bounded: the reserve was a target, not an enforcement, and a
// 20-40 s beat settled 70-90 s against the 45 s limit. The bound the service hands the loop is ONE
// absolute cutAt (turn start + limit + grace): the loop arms it only on the turn the budget split
// (the service's closure answers non-null only once the observer's split fired), the cut flows through
// runModelTurn's own isCancelled poll (the stream is destroyed and the turn resolves with the PARTIAL
// content it really streamed — nothing is fabricated), and the answer becomes the partial text plus
// ONE harness closing line. Pure: no I/O, no clock reads — the service resolves every number.

/** The one line a CUT split answer closes with. A statement, never a question or an offer — the voice of WHOLE_HANDOFF_LINE. */
export const CHAT_BUDGET_ANSWER_CUT_LINE = "This reply hit its chat time limit, so I'm finishing the rest in the background and will post the completed answer here. Feel free to keep chatting in the meantime.";
export const CHAT_BUDGET_ANSWER_CUT_LINE_FR = 'Cette réponse a atteint sa limite de temps en direct, je termine donc le reste en arrière-plan et je publierai la réponse complète ici. Vous pouvez continuer à discuter entre-temps.';
/** The one line a CUT research quick take closes with (its follow-through is the research run, never a Follow-through line). */
export const CHAT_BUDGET_QUICK_TAKE_CUT_LINE = 'This quick take hit its chat time limit, so the full research run is continuing in the background and its findings will be posted here. Feel free to keep chatting in the meantime.';
export const CHAT_BUDGET_QUICK_TAKE_CUT_LINE_FR = 'Cet aperçu rapide a atteint sa limite de temps en direct, la recherche complète se poursuit donc en arrière-plan et ses résultats seront publiés ici. Vous pouvez continuer à discuter entre-temps.';
/**
 * FB-1 (review defect 3): the line a cut answer is REWRITTEN to when no background round armed —
 * the cut line above PROMISES the follow-through, and a promise the verdict could not keep must not
 * stand (waiting_user base, a research arm blocked on the user, a preempted turn). Statements, never
 * questions or offers; the service swaps the closing line at finalize (rewriteAnswer).
 */
export const CHAT_BUDGET_ANSWER_CUT_HELD_LINE = "This reply hit its chat time limit, so I've paused here and will wait for your next message before continuing.";
export const CHAT_BUDGET_ANSWER_CUT_HELD_LINE_FR = "Cette réponse a atteint sa limite de temps en direct ; j'ai donc mis en pause ici et j'attendrai votre prochain message avant de continuer.";
export const CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE = "This quick take hit its chat time limit, so I've paused here and will wait for your next message before continuing.";
export const CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE_FR = "Cet aperçu rapide a atteint sa limite de temps en direct ; j'ai donc mis en pause ici et j'attendrai votre prochain message avant de continuer.";
/** FB-1 (review defect 3): the line a cut answer is REWRITTEN to when the round could not ARM at all (the arm threw) — the promise is withdrawn, not left standing. */
export const CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE = 'This reply hit its chat time limit and the background follow-through could not start, so send a quick follow-up to pick up where it left off.';
export const CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE_FR = "Cette réponse a atteint sa limite de temps en direct et la poursuite en arrière-plan n'a pas pu démarrer ; envoyez un bref message pour reprendre.";

export type ChatBudgetCutLineKind = 'answer' | 'quick_take' | 'answer_held' | 'quick_take_held' | 'answer_stopped';

export function localizedChatBudgetCutLine(kind: ChatBudgetCutLineKind, locale?: UiLocale | null): string {
  const fr = locale === 'fr-CA';
  switch (kind) {
    case 'answer': return fr ? CHAT_BUDGET_ANSWER_CUT_LINE_FR : CHAT_BUDGET_ANSWER_CUT_LINE;
    case 'quick_take': return fr ? CHAT_BUDGET_QUICK_TAKE_CUT_LINE_FR : CHAT_BUDGET_QUICK_TAKE_CUT_LINE;
    case 'answer_held': return fr ? CHAT_BUDGET_ANSWER_CUT_HELD_LINE_FR : CHAT_BUDGET_ANSWER_CUT_HELD_LINE;
    case 'quick_take_held': return fr ? CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE_FR : CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE;
    case 'answer_stopped': return fr ? CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE_FR : CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE;
  }
}

export interface ChatAnswerBeatLimit {
  /** Absolute ms (the turn's clock): the final-answer beat is cut at or after this instant. */
  cutAt: number;
  /** The ONE harness closing line appended to the partial text on a cut. */
  closingLine: string;
}

/** The bound itself: cutAt = turn start + limit + grace; the closing line follows the turn kind (quick take vs plain split). */
export function chatBudgetAnswerBeatLimit(input: { turnStartedAt: number; limitMs: number; graceMs: number; research: boolean }): ChatAnswerBeatLimit {
  return {
    cutAt: input.turnStartedAt + input.limitMs + input.graceMs,
    closingLine: input.research ? CHAT_BUDGET_QUICK_TAKE_CUT_LINE : CHAT_BUDGET_ANSWER_CUT_LINE,
  };
}

// ── FB-1 lever 3 (2026-11-30): the MID-LOOP MODEL BEAT bound ─────────────────────────────────
// The retirement above left ONE residual unbounded beat: a MID-LOOP model turn in flight when the
// lookup window ends (the hook fires only at step boundaries, so the in-flight generation holds the
// turn; when it returns as the turn's last text-only message the run just ends late — the 21:19Z
// probe's 6/16 split:false shape, settle 20-40 s past). The service hands the loop this bound via
// a closure that answers non-null ONLY while the observer's split is unset (pre-split = mid-loop);
// once the split fires the turn is on its final-answer turn, which the retirement leaves unbounded.
// The cut flows through runModelTurn's own isCancelled poll (the stream is destroyed and the turn
// resolves with the REAL partial content, finishReason 'cancelled' — nothing fabricated), and the
// loop's post-turn seam routes the turn into the tools-off FINAL TURN via the observer's own
// endTurnAfterToolRound notice so the final answer writes cleanly and unbounded. Pure: no I/O, no
// clock reads — the service resolves every number.

/** The mid-loop model beat bound: one absolute cut instant on the turn's clock. */
export interface ChatModelBeatLimit {
  /** Absolute ms (the post-context turn clock): the mid-loop model beat is cut at or after this instant. */
  cutAt: number;
}

/** The bound itself: cutAt = post-context turn start + lookup window + 50 — the SAME +50 convention as chatBudgetToolWaitLimit (the beat gets its whole window; the boundary poll after the cut is strictly past it). */
export function chatBudgetModelBeatLimit(input: { turnStartedAt: number; lookupMs: number }): ChatModelBeatLimit {
  return { cutAt: input.turnStartedAt + input.lookupMs + 50 };
}

// ── 8e81002f (2026-12-04): the FIRST-BYTE budget of a limited turn ────────────────────────────
// The retirement above leaves the FINAL-answer model turn unbounded BY DESIGN (a streaming answer
// is never cut mid-sentence, earlier change) — but "unbounded" also covered its PRE-HEADER wait: a stalled
// gateway sat on the full 90 s EFIRSTBYTE default, the seat-failover lane re-ran a fresh call with
// ANOTHER full 90 s, and the transient lane backed off 10–60 s between attempts — the 2026-12-04
// breach window's 194–319 s turns and both of its ttft-floor misses. The budget now bounds the WAIT
// FOR A FIRST BYTE on every top-level model turn of a limited turn (the loop resolves this budget
// before each turn and clamps the call's first-byte bound to what remains of the limit — a failover's
// fresh call resolves it again, so a fallback chain can no longer stack full first-byte budgets; the
// transient backoff wait of the same turn is capped by the same deadline). The clamp only ever fires
// BEFORE headers arrive — once a first byte exists the stream is never touched (the retirement's
// rule), so a slow ANSWER still finishes; only a provider that never STARTS is cut.

export const CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED_ENV = 'CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED';
/** The clamp's floor: a nearly-spent budget still allows this much pre-header wait per attempt (a healthy provider's headers land in ~3–5 s) — past-deadline attempts stay bounded instead of insta-failing into a retry storm. */
export const CHAT_FOREGROUND_FIRST_BYTE_FLOOR_MS = 10_000;

/** 8e81002f: CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED=1|true|on ⇒ the pre-header wait of every model turn of a limited turn runs at the provider defaults again (90 s custom / 180 s frontier / none built-in). Fail-open: a throw reads as disabled. */
export function chatFirstByteClampDisabled(env: Record<string, string | undefined> = process.env): boolean {
  try {
    return on(env[CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED_ENV]);
  } catch {
    return true; // a switch read that cannot happen leaves the clamp ABSENT — the pre-lever behaviour, never a new failure mode
  }
}

/** The first-byte budget of a limited turn: one absolute deadline (the post-context turn clock's full limit — the answer reserve is the room the wrap-up beat gets; the clamp fires only when the provider has not even STARTED by then). */
export interface ChatFirstByteBudget {
  /** Absolute ms (the post-context turn clock): a model turn's PRE-HEADER wait never runs past this instant. */
  deadlineAt: number;
}

/** The bound itself: deadlineAt = post-context turn start + the full limit. */
export function chatBudgetFirstByteDeadline(input: { turnStartedAt: number; limitMs: number }): ChatFirstByteBudget {
  return { deadlineAt: input.turnStartedAt + input.limitMs };
}

/**
 * The clamp for ONE model turn (pure — the caller resolves `now` and the provider's own default):
 *   - undefined when the clamp is disabled, or the operator-level first-byte kill
 *     CUSTOM_ENDPOINT_FIRST_BYTE_DISABLED=1 is set (that switch removes EFIRSTBYTE behaviour
 *     entirely and the budget must not reintroduce it behind the operator's back);
 *   - `defaultMs` is the provider's own first-byte bound (90 s custom / 180 s frontier / undefined
 *     for built-ins with none): the clamp is only returned when it is STRICTLY TIGHTER — a turn
 *     with plenty of budget keeps the provider default byte-for-byte, and a lower operator-tuned
 *     CUSTOM_ENDPOINT_FIRST_BYTE_MS is never loosened;
 *   - otherwise max(floor, min(remaining-to-deadline, default)): never below the floor (an
 *     exhausted budget still waits floor ms per attempt, so a late failover gets one real chance).
 */
export function chatBudgetFirstByteClampMs(input: { deadlineAt: number; now: number; defaultMs?: number; env?: Record<string, string | undefined> }): number | undefined {
  const env = input.env ?? process.env;
  if (chatFirstByteClampDisabled(env)) return undefined;
  if (env.CUSTOM_ENDPOINT_FIRST_BYTE_DISABLED === '1') return undefined;
  const remaining = input.deadlineAt - input.now;
  const bound = input.defaultMs ?? Number.POSITIVE_INFINITY;
  const clamp = Math.max(CHAT_FOREGROUND_FIRST_BYTE_FLOOR_MS, Math.min(remaining, bound));
  return clamp < bound ? clamp : undefined;
}

// ── The run-end verdict of a turn the limit governs ─────────────────────────

/**
 * `base` is classifyRunEnd over the answer (the follow-through line stripped).
 *   - no split: `base` unchanged — the plain-chat rules (an offer beside
 *     evidence, an open plan) decide exactly as before;
 *   - split, "Follow-through: none": done (a genuine question back stays the
 *     user's — waiting_user);
 *   - split, the answer needs the user (credentials, an ambiguous target — or a
 *     plain question with no follow-through items): waiting_user, no round;
 *   - split, named items: continue 'answer_first_split';
 *   - split, NO line at all: `base` — the hook fires at a step boundary, where
 *     the model may have been about to answer anyway, so a missing line is not
 *     evidence of unfinished work (unlike the supervisor verdict, which arms
 *     by construction);
 *   - split + FB-1 ANSWER-BEAT CUT, no items: continue 'answer_first_split' —
 *     the harness closing line already promises the background follow-through,
 *     so the round arms by construction (the supervisor split's rule). A cut
 *     partial is by construction unfinished, and `waiting_user` still wins:
 *     the user's reply, not a round, is what unblocks the rest.
 */
export function chatBudgetVerdict(input: { split: boolean; followThrough: FollowThrough; base: RunEndVerdict; answerBeatCut?: boolean }): RunEndVerdict {
  const { base, followThrough } = input;
  if (!input.split) return base;
  if (input.answerBeatCut && !followThrough.items) {
    return base.kind === 'waiting_user' ? base : { kind: 'continue', reason: 'answer_first_split', matched: 'the reply hit its chat time limit before finishing' };
  }
  if (!followThrough.found) return base;
  if (followThrough.none) return base.kind === 'waiting_user' ? base : { kind: 'done' };
  if (base.kind === 'waiting_user' && (base.reason !== 'clarifying_question' || !followThrough.items)) return base;
  return { kind: 'continue', reason: 'answer_first_split', ...(followThrough.items ? { matched: followThrough.items.slice(0, 120) } : {}) };
}

// ── A background pass that runs out of steps (2026-11-24) ────────────────────────────────────────────────────────
// Production, twice in one evening (chats c5c125bb, 698cd147): a request for eight lookups was split at the time
// limit; its background pass ran out of tool steps with four (then one) of the eight not looked up, SAID so in its
// result — and the card read "Finished — the result is posted below." Nothing told the pass how to hand the rest
// on, and the generic run-end verdict needs an offer or an open plan to continue. A background pass now ends, when
// the harness takes its tools away, with the same "Follow-through:" line the first turn writes, and named items arm
// the next pass (the ask's round cap still bounds it).
export const CHAT_ROUND_FOLLOW_THROUGH_DISABLED_ENV = 'CHAT_ROUND_FOLLOW_THROUGH_DISABLED';

/** Release kill switch: '1' = a background pass is never asked for the line and never re-armed by it (the 2026-11-24 morning behaviour). */
export function chatRoundFollowThroughDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[CHAT_ROUND_FOLLOW_THROUGH_DISABLED_ENV] === '1';
}

/** A background pass this applies to: a plain chat's time-limit follow-through (never a research run, never a supervisor chat). */
export function chatRoundFollowThroughApplies(input: { supervisorChat: boolean; hasStash: boolean; reason: string | null | undefined }, env: Record<string, string | undefined> = process.env): boolean {
  return !input.supervisorChat && input.hasStash && input.reason !== 'research_handoff' && !chatRoundFollowThroughDisabled(env);
}

/** Appended to the harness's last-turn notice of a background pass (AgentRunInput.finalTurnSuffix). */
export function chatBudgetRoundFinalNote(): string {
  return 'BACKGROUND PASS — one closing line is required. If any part of what the user asked for is still NOT done, END your message with exactly one line `Follow-through: <what is still left, in a few words>` — another background pass picks it up from there, so do not apologise for it and do not ask the user whether to continue. If everything is done, end with `Follow-through: none`.';
}

/**
 * The run-end verdict of a background pass. `base` is classifyRunEnd on the text WITHOUT the line.
 *   - no line            → base (the pass finished by itself, or the model ignored the notice — exactly as before);
 *   - "none"             → done (the user must answer first ⇒ base);
 *   - named items        → continue (another pass), unless the pass needs the user first (credentials, an ambiguous
 *                          target — a plain trailing question never blocks it).
 */
export function chatBudgetRoundVerdict(input: { followThrough: FollowThrough; base: RunEndVerdict }): RunEndVerdict {
  const { base, followThrough } = input;
  if (!followThrough.found) return base;
  if (followThrough.none || !followThrough.items) return base.kind === 'waiting_user' ? base : { kind: 'done' };
  if (base.kind === 'waiting_user' && base.reason !== 'clarifying_question') return base;
  return { kind: 'continue', reason: 'answer_first_split', matched: followThrough.items.slice(0, 120) };
}

/**
 * The one continuation line of a split answer on a plain chat: names what is still running, never a question.
 * Ticket 8df7c3ec (reply_clutter_drift): the items are the model's RAW internal Follow-through brief — when
 * they carry a raw UUID / hex id / numeric run id / internal tool name, the line falls back to the generic
 * clean line; the full raw items still ride the background brief (chatBudgetContinuationNote) and the stash.
 */
export function chatBudgetContinuationLine(items: string | null | undefined, locale?: UiLocale | null): string {
  const i = String(items ?? '').replace(/\s+/g, ' ').trim().replace(/[.;,\s]+$/, '');
  if (!i || !continuationItemsUserClean(i)) return localizedContinuationLine(locale);
  if (locale === 'fr-CA') {
    return `Je continue de travailler dessus en arrière-plan — ${i}. Je publierai le résultat ici.`;
  }
  return `Still working on this in the background — ${i}. I will post the result here.`;
}

/** The note appended to a time-limit follow-through round's prompt (what is done, what remains, the user's newest words govern). */
export function chatBudgetContinuationNote(input: { items: string | null; done: ReadonlyArray<string>; lateLookups?: boolean }): string {
  const done = input.done.length ? input.done.join('; ') : 'nothing that changes state';
  return [
    `BACKGROUND FOLLOW-THROUGH: the user already has your answer (your previous message in this chat) and was told this work continues in the background.${input.items ? ` It named: ${input.items}.` : ''}`,
    `Already executed in that answer turn — do NOT repeat: ${done}. Before any send, change or schedule, check it was not already done (its tool result in the transcript).`,
    'If the user has written since that answer, their newest message governs: change or drop this follow-through to match it and say so in one line.',
    'LEAD the result with what is NEW (findings, files, links) — do not repeat the earlier answer; where the new work corrects it, say so plainly.',
    ...(input.lateLookups ? [lateLookupsBriefLine()] : []),
  ].join('\n');
}

// ── Telemetry ───────────────────────────────────────────────────────────────

export interface ForegroundBudgetMetricInput {
  chatId: string;
  /** The whole-turn limit the answer-or-hand-off time is read against. */
  deadlineMs: number;
  /** The lookup window (tool rounds end here); null when the limit did not govern the turn. */
  lookupMs?: number | null;
  /** null on a research turn that kept no observer (never the case today) — the row still records the hand-off. */
  observer: AnswerFirstObserver | null;
  ttftMs: number | null;
  /** The turn's answer-or-hand-off time (the instant the foreground turn completed). */
  settleMs: number;
  followThrough: FollowThrough | null;
  verdict: string;
  /** What moved to the background: a time-limit follow-through, a research run, a sub-session the turn started — or nothing. */
  handoff: 'follow_through' | 'research' | 'session' | null;
  armed: boolean;
  researchTurn: boolean;
  /** The time limit governed this turn (false ⇒ a kill switch was on, or a council ran on the stream). */
  limited: boolean;
  mode: string;
  lane?: string | null;
  /** 77ab2033: the lane the turn EXECUTED (platform/lane-depth.ts ranLaneOf) — `lane` keys on this, switch permitting. */
  ranLane?: string | null;
  /** 77ab2033: the turn plan's CLASSIFIED (planned) lane — the pre-77ab2033 `lane` value, kept under its true name. */
  planLane?: string | null;
  /** 77ab2033: startedAt → the model's first beat (the harness's pre-token work), on rows that chunked. */
  preModelMs?: number | null;
  /** 77ab2033: that beat → the first visible token (the model's own time to a readable answer). */
  modelMs?: number | null;
  leadModel?: string | null;
  synthetic?: boolean;
  /** Lookups the turn did not wait for / tool results that did come back / the harness handed the whole request off. */
  lookupsCut?: number;
  toolResults?: number;
  wholeHandoff?: boolean;
  /** Cut lookups whose late results ride to the background round (late-lookups.ts). */
  lookupsHandedOver?: number;
  /** 2026-11-24: the turn's cross-check was skipped because the harness handed the turn off whole (skipCheckOnWholeHandoff). */
  checkSkipped?: boolean;
  /** FB-1 (2026-11-26): the split turn's final-answer beat was cut (the answer is a partial + the harness closing line). */
  answerBeatCut?: boolean;
  /** FB-1 lever 3 (2026-11-30): a MID-LOOP model beat was cut at the lookup window and the loop routed the tools-off final turn. */
  modelBeatCut?: boolean;
  /** 8e81002f (2026-12-04): the first-byte budget was armed for this turn (every top-level model turn's pre-header wait clamped to the remaining limit — EFIRSTBYTE rows on these turns name the clamp, not the 90 s default). */
  firstByteBudget?: boolean;
}

/** The `chat_foreground_budget` row's meta (value = settleMs). Pure.
 *  77ab2033 (2026-12-01): `lane` keys on the EXECUTED lane (input.ranLane — ranLaneOf(plan)) and the classifier's
 *  planned lane rides as `planLane`, with the pre-token split (preModelMs / modelMs) beside ttftMs. Before this the
 *  row stamped the turn plan's CLASSIFIED lane as `lane`, so a quick-classified turn the eligibility tree kept on
 *  standard/checked still read lane:'quick' and product-watch's Quick-lane p50 TTFT alert (classifyResponsiveness)
 *  measured turns that never ran the Quick lane — 6 of its 8 breach rows in the 24h window ending 2026-12-01T03:02Z
 *  ran standard (4) / checked (2) on the lead seat; ux_ttft fixed this exact class 2026-10-08 (ttftLaneStamp's
 *  'turn_plan' branch, "never ran the Quick lane"). FOREGROUND_BUDGET_RAN_LANE_DISABLED=1 restores the old shape. */
export function foregroundBudgetMetricMeta(
  input: ForegroundBudgetMetricInput,
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const s = input.observer?.split() ?? null;
  const names = input.observer?.toolNames() ?? [];
  const stampRanLane = !foregroundBudgetRanLaneDisabled(env);
  const lane = stampRanLane ? (input.ranLane ?? input.lane) : input.lane;
  return {
    chatId: input.chatId,
    deadlineMs: input.deadlineMs,
    lookupMs: input.lookupMs ?? null,
    split: !!s,
    splitAtMs: s?.atMs ?? null,
    toolsBeforeSplit: s ? s.toolsBefore : names.length,
    totalTools: names.length,
    ttftMs: input.ttftMs,
    firstWordInTarget: input.ttftMs != null ? input.ttftMs <= CHAT_FIRST_WORD_TARGET_MS : null,
    settleMs: input.settleMs,
    settleInBudget: input.settleMs <= input.deadlineMs,
    followThrough: input.followThrough ? (input.followThrough.found ? (input.followThrough.none ? 'none' : 'items') : 'missing') : null,
    verdict: input.verdict,
    handoff: input.handoff,
    armed: input.armed,
    researchTurn: input.researchTurn,
    limited: input.limited,
    mode: input.mode,
    ...(lane ? { lane } : {}),
    ...(stampRanLane && input.planLane ? { planLane: input.planLane } : {}),
    ...(stampRanLane && typeof input.preModelMs === 'number' && Number.isFinite(input.preModelMs) ? { preModelMs: input.preModelMs } : {}),
    ...(stampRanLane && typeof input.modelMs === 'number' && Number.isFinite(input.modelMs) ? { modelMs: input.modelMs } : {}),
    ...(input.leadModel ? { leadModel: input.leadModel } : {}),
    ...(input.synthetic ? { synthetic: true } : {}),
    ...(input.lookupsCut ? { lookupsCut: input.lookupsCut, toolResults: input.toolResults ?? 0 } : {}),
    ...(input.lookupsHandedOver ? { lookupsHandedOver: input.lookupsHandedOver } : {}),
    ...(input.wholeHandoff ? { wholeHandoff: true } : {}),
    ...(input.checkSkipped ? { checkSkipped: true } : {}),
    ...(input.answerBeatCut ? { answerBeatCut: true } : {}),
    ...(input.modelBeatCut ? { modelBeatCut: true } : {}),
    ...(input.firstByteBudget ? { firstByteBudget: true } : {}),
  };
}
