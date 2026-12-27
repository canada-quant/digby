/**
 * User Experience & Conversation Friction Sensor (2026-11-30 fleet hardening).
 *
 * WHY THIS EXISTS:
 * Until 2026-11-30, the Fleet Supervisor's entire sensor stack (product-watch,
 * fleet-evolution, log-signal-sweep, productHealth) only inspected mechanical
 * backend metrics (TTFT, slow routes, app_error_logs, loop_metrics, tickets).
 * It NEVER read actual human conversations or thumbs-down feedback, so glaring
 * real-user UI/UX failures slipped past for days until a manual audit found:
 *   - 12 consecutive turns of raw `<u>...</u>` tags in a French grammar chat
 *   - An English photo upload answered in 100% French ("in English again please")
 *   - A user asking "where is it all?" when continuation canvas updates had no card
 *   - 129 empty foreground spillover boilerplate turns across 50 human chats
 *   - 3 human thumbs-down comments + 2h+ coding runs for simple user scripts
 *
 * WHAT THIS DOES:
 * Scans recent non-supervisor human conversations, message_feedback thumbs-down,
 * and user-facing child coding runs for 6 concrete, measurable UX friction
 * classes — strictly scrubbed (no emails, no tokens, short snippets + chat id
 * prefixes only) — and feeds ALL THREE autonomous surfaces:
 *   1. `get_fleet_telemetry({ view: 'productHealth' })` → `uxFriction` summary
 *   2. `product-watch.service.ts` (Signal 5) → `[PRODUCT ALERT — user UX friction]`
 *   3. `fleet-evolution.service.ts` (daily synthesis) → `ux_friction` findings
 *
 * Pure classification + fail-open DB reader; zero new env kill switches (honors
 * existing PRODUCT_WATCH_DISABLED / ATTENTION_WATCHDOG_DISABLED at callers).
 *
 * ADJUDICATION 2026-11-30 (ticket 5c6a2c44, the sensor's first day of readings):
 * reply_clutter_drift fired 66 replies across 21 chats ≈ every active human chat,
 * with zero correlated user pain (0 thumbs-down, 0 repair friction, 0 language
 * mismatch in the same 24h window). Adjudicated dominant class: the em-dash-
 * density-only trigger flagging STYLE — plain well-formed supervisor prose
 * (9–12 em-dashes), the DESIGNED status-card format, and French legal prose
 * (the tiret is standard French typography; chat-voice's "at most one em-dash"
 * cap is an English-voice rule) — while every recorded true positive (the
 * fd31ecae Pizza Comic death spiral) also carries a raw UUID or tool jargon.
 * CALIBRATION: em-dash density alone NEVER counts a reply as clutter; it stays
 * as a sample annotation. The defect classes — raw UUIDs, tool jargon /
 * ops-log walls in human replies — keep firing unchanged.
 *
 * CALIBRATION 2026-12-01 (ticket fe572232): two residual false-positive classes,
 * measured with a shape-only production audit (24h shape-only audit) and calibrated
 * out WITHOUT retiring any true-positive class:
 *   1. reply_clutter_drift fired on normal generated-file deliveries because a
 *      markdown link DESTINATION (`](/api/digby/files/<uuid>/inline)`) — never
 *      rendered as raw text — still matched RAW_UUID_RE. 15 of 19 hits were
 *      exactly this shape. UUID detection now runs on visible prose (link/image
 *      destinations and reference definitions stripped; labels kept), so the 3
 *      genuine prose UUID leaks and the 1 UXC-1 supervisor ops-log hit still count.
 *   2. slow_user_coding fired on chartered autonomous fleet/repo lanes: every
 *      one of the 14 hits was supervisor- or coding-lane-spawned, a repo-backed
 *      github workspace, and machine-triggered. The DB reader now stamps each
 *      row's scope (parent kind, repo-ness, run origin) and the finding counts
 *      only genuine user-facing repo-less plain-chat-spawned sub-sessions —
 *      matching its own action contract ("user-triggered repo-less coding
 *      sub-sessions").
 *
 * CALIBRATION 2026-12-09 (ticket 9d6df725, shape-only prod audit of chat
 * 860af639 — scripts/framework-audit/audit-9d6df725-uxshapes.js): conversation_
 * thrash's artifact-volume arm (>= 6 artifact calls with >= 4 human turns)
 * fired on healthy multi-turn SURGICAL canvas co-editing: 12 human turns, 6
 * canvas artifact calls (create_canvas×2 in one turn, update_canvas×1,
 * patch_canvas×3 — one per run bucket, incl. one cleanly-attributed machine
 * continuation bucket), 0 tool fails, 0 guard strikes, 0 thumbs-down, 0 repair
 * friction (the window's single repair hit belonged to a different chat).
 * Calibrated WITHOUT retiring any true-positive class: generate_image churn
 * keeps firing on volume + turns alone — a blind image-regeneration loop is
 * visible in the count itself and can be entirely "successful" — while
 * canvas/document artifact churn now requires CORROBORATION: user repair
 * friction in the chat, a thumbs-down, repeated whole-doc regenerations
 * (>= 2 update_canvas/update_document calls), or same-turn retry churn
 * (>= 3 calls to one canvas/doc artifact tool inside a single run bucket).
 * The tool-fails (>= 3) and guard-strikes (>= 8) arms are unchanged — the
 * fd31ecae Pizza Comic death spiral replays keep firing on them. The e12bfb21
 * firing adjudicated "DESIGNED / user-driven" in 5c6a2c44 (11 turns of
 * owner-requested plan iteration, no blind retry loop) is now encoded in the
 * classifier as user-driven iteration rather than tolerated as a firing.
 *
 * CALIBRATION 2026-12-09 (UXC-1, Fleet Supervisor P2 product-alert triage
 * 04:24:45Z): the reply-clutter defect scan (BOTH arms) now runs on
 * chrome-stripped VISIBLE prose via splitHarnessChrome — trailing harness chrome
 * (the ACTIONS TAKEN (harness): block applyHarnessReceipts appends, receipt
 * lines, verification footers, claims fences) is peeled by every user-facing
 * surface (web CodeTranscriptMarkdown, mobile rich-message, minimal-view), so
 * it was never user-visible clutter; 13 hits/24h across 2 supervisor chats were
 * exactly this shape (clean owner-answer-first / follow-through prose + the
 * trailing chrome block). PARITY, not suppression: applyHarnessReceipts, the
 * Postgres wake-close record and the collapsed <VerificationFooter> are
 * untouched; visible-prose defect classes (forged/mid-body markers, returned
 * ok: true, "ok": true, raw UUIDs) keep firing — pinned by the UXC-1
 * DETECTOR-RECALL REPLAY block in ux-friction-sensor.test.ts.
 */

import type { EvolutionFinding } from './fleet-evolution.service';
// M1 (review, sub-session 07dcbaae): the platform's OWN human-run classifier —
// the same one the coding executor uses (run-executor.ts). Leaf module, no cycle
// (machine-wake's header pins that fleet modules import it freely).
import { isHumanTypedRunInput } from '../chat-agent/machine-wake';
// UXC-1 (2026-12-09, Fleet Supervisor product-alert triage): the view seam both
// user-facing surfaces and minimal-view render through — same leaf-module
// discipline as machine-wake above (view/harness-chrome-split imports only
// view/claims-split; no cycle).
import { splitHarnessChrome } from '../view/harness-chrome-split';
import { looksClearlyEnglish } from '../chat-agent/reply-language';

export type UxFrictionKind =
  | 'raw_html_leak'
  | 'language_mismatch'
  | 'thumbs_down'
  | 'user_repair_friction'
  | 'empty_spillover_storm'
  | 'slow_user_coding'
  | 'slow_user_chat'
  | 'conversation_thrash'
  | 'reply_clutter_drift';

export type UxLlmDiagnosisClass =
  | 'tool_blindness'
  | 'retry_loop'
  | 'ui_noise'
  | 'persona_drift'
  | 'wrong_artifact'
  | 'unresolved_frustration'
  | 'none';

export interface UxLlmDiagnosis {
  chatId: string;
  failureClass: UxLlmDiagnosisClass;
  severity: number;
  summary: string;
}

export interface UxFrictionSample {
  chatId: string;
  at: string;
  snippet: string;
}

export interface UxFrictionFinding {
  kind: UxFrictionKind;
  priority: 1 | 2 | 3;
  count: number;
  affectedChats: number;
  summary: string;
  action: string;
  samples: UxFrictionSample[];
  /** Optional LLM conversation-level root-cause diagnoses (daily synthesis). */
  diagnoses?: UxLlmDiagnosis[];
}

export interface UxFrictionSummary {
  windowHours: number;
  activeHumanChats: number;
  counts: Record<UxFrictionKind, number>;
  findings: UxFrictionFinding[];
}

export interface UxScanMessageRow {
  chatId: string;
  role: string;
  content: string | null;
  metadata?: unknown;
  createdAt: Date | string;
  ghostMode?: boolean;
  isChild?: boolean;
}

function isPrivacyExcludedMessage(m: UxScanMessageRow): boolean {
  if (m.ghostMode === true || m.isChild === true) return true;
  const md = m.metadata && typeof m.metadata === 'object' ? (m.metadata as Record<string, unknown>) : null;
  return md?.ghostMode === true || md?.ghost === true || md?.isChild === true;
}

export interface UxScanToolReceiptRow {
  chatId: string;
  tool: string;
  ok: boolean;
  /** The ids envelope (staged flags, confirmation ids). A staged row — ok:false
   *  with ids.staged === true — is an intentional confirmation handoff, not a
   *  tool failure (c07e27ed: the sensor counted the parent chat's approve_request
   *  staging as a fail and tripped conversation_thrash on an incident whose only
   *  "failures" were the platform correctly asking the present human to confirm). */
  ids?: unknown;
  /** 9d6df725: the turn telemetry id (chat-<uuid>; null for owner-card
   *  executions). Groups artifact calls into same-turn clusters so canvas/doc
   * co-editing churn can be corroborated by same-turn retry churn. Rows
   * without one are never turn-grouped (never form a cluster). */
  runId?: string | null;
}

export interface UxScanFeedbackRow {
  chatId: string | null;
  type: string;
  reason?: string | null;
  comment?: string | null;
  createdAt: Date | string;
}

export interface UxScanSlowCodingRow {
  chatId: string;
  title?: string | null;
  durationSec: number;
  createdAt: Date | string;
  /**
   * Ticket fe572232 scoping (filled by the DB reader; absent = legacy/test row,
   * assumed user-facing so the 95f877c2 replay shape keeps firing): the origin
   * shape that decides slow_user_coding. The finding's own contract is
   * "user-triggered repo-less coding sub-sessions" — chartered autonomous
   * fleet/project lanes (supervisor- or coding-lane-spawned, repo-backed
   * engineering workspaces, machine-triggered runs) are NOT user UX friction.
   */
  scope?: UxSlowCodingScope;
}

/**
 * Plain-chat completion & Quick-lane routing row (2026-12-24 latency audit —
 * closes the Fleet Supervisor blind spot where slow signed-in AND guest plain
 * chats + Quick-lane starvation went undetected because slow_user_coding only
 * watched repo-less coding sub-sessions and product-watch only tracked TTFT).
 */
export interface UxScanChatLatencyRow {
  sessionId: string;
  completionMs: number;
  ttftMs?: number | null;
  planLane?: string | null;
  ranLane?: string | null;
  mode?: string | null;
  webToolCalls?: number;
  guest?: boolean;
  synthetic?: boolean;
  createdAt: Date | string;
}

/** Origin shape of one slow coding sub-session run (ticket fe572232 — see UxScanSlowCodingRow.scope). */
export interface UxSlowCodingScope {
  /** Parent chat is the Fleet/Project Supervisor (a supervisor-spawned lane). */
  parentIsSupervisor?: boolean;
  /** Parent chat is itself a coding session (a coding-lane-spawned child). */
  parentIsCoding?: boolean;
  /** The session's coding project is a repo-backed workspace ('github'|'git'|'local'). */
  repoBacked?: boolean;
  /** The run was machine-triggered (schedule/hook/agent/webhook — no user turn). */
  machineOrigin?: boolean;
}

/**
 * Ticket fe572232: is this slow coding sub-session genuinely user-facing? True
 * only when the parent is a human plain chat (not a supervisor, not another
 * coding lane), the workspace is repo-less (a net-new build, not an engineering
 * repo), and the run was user-triggered. Any set flag excludes the row — the
 * 24h audit measured ALL 14 production hits failing at least two of these. An
 * absent scope (legacy rows / direct classifyUxFriction callers) stays counted,
 * preserving the 95f877c2 "Color-by-number page generator" replay shape.
 */
export function isUserFacingCodingSubSession(scope?: UxSlowCodingScope): boolean {
  if (!scope) return true;
  return !(scope.parentIsSupervisor || scope.parentIsCoding || scope.repoBacked || scope.machineOrigin);
}

export interface UxScanThresholds {
  rawHtmlMinHits?: number;
  languageMismatchMinHits?: number;
  repairMinChats?: number;
  spilloverMinHits?: number;
  spilloverMinChats?: number;
  slowCodingSec?: number;
  slowCodingVerySlowSec?: number;
  slowCodingMinSessions?: number;
  slowChatOutlierMs?: number;
  slowChatSevereMs?: number;
  slowChatMinSessions?: number;
  slowChatWebMedianMs?: number;
  slowChatWebMinSamples?: number;
  quickStarvationMinSamples?: number;
  quickStarvationMaxRanRate?: number;
  thrashArtifactCallsMin?: number;
  thrashHumanTurnsMin?: number;
  thrashToolFailsMin?: number;
  thrashGuardStrikesMin?: number;
  /** 9d6df725: whole-doc regenerations (update_canvas/update_document) that
   *  corroborate canvas/doc artifact churn (default UX_THRASH_WHOLE_DOC_REGENS_MIN). */
  thrashWholeDocRegensMin?: number;
  /** 9d6df725: same-tool canvas/doc artifact calls inside ONE run bucket that
   *  corroborate churn as same-turn retry churn (default UX_THRASH_SAME_TURN_RETRY_MIN). */
  thrashSameTurnRetryMin?: number;
  clutterMinHits?: number;
  clutterMinChats?: number;
}

export const UX_RAW_HTML_MIN_HITS = 2;
export const UX_LANGUAGE_MISMATCH_MIN_HITS = 1;
export const UX_REPAIR_MIN_CHATS = 2;
export const UX_SPILLOVER_MIN_HITS = 8;
export const UX_SPILLOVER_MIN_CHATS = 3;
export const UX_SLOW_CODING_SEC = 1800; // 30 min
export const UX_SLOW_CODING_VERY_SLOW_SEC = 3600; // 60 min
export const UX_SLOW_CODING_MIN_SESSIONS = 2;
export const UX_SLOW_CHAT_OUTLIER_MS = 120_000; // 2 min on non-research plain chat
export const UX_SLOW_CHAT_SEVERE_MS = 240_000; // 4 min extreme outlier on plain chat
export const UX_SLOW_CHAT_MIN_SESSIONS = 2;
export const UX_SLOW_CHAT_WEB_MEDIAN_MS = 60_000; // 60 s web plain-chat completion p50
export const UX_SLOW_CHAT_WEB_MIN_SAMPLES = 5;
export const UX_QUICK_STARVATION_MIN_SAMPLES = 6;
export const UX_QUICK_STARVATION_MAX_RAN_RATE = 0.35;
export const UX_THRASH_ARTIFACT_CALLS_MIN = 6;
export const UX_THRASH_HUMAN_TURNS_MIN = 4;
export const UX_THRASH_TOOL_FAILS_MIN = 3;
export const UX_THRASH_GUARD_STRIKES_MIN = 8;
/** 9d6df725: canvas/doc artifact churn corroborated by REPEATED whole-doc
 * regenerations — >= 2 update_canvas/update_document calls in the window (the
 * healthy 860af639 co-editing shape carries exactly 1, the initial full write). */
export const UX_THRASH_WHOLE_DOC_REGENS_MIN = 2;
/** 9d6df725: canvas/doc artifact churn corroborated by SAME-TURN retry churn —
 * >= 3 calls to ONE canvas/doc artifact tool inside a single run bucket. 2 is
 * the healthy "two canvases / two-part edit" shape (860af639's create_canvas
 * pair); 3+ re-calls of the same tool in one turn is a retry loop. */
export const UX_THRASH_SAME_TURN_RETRY_MIN = 3;
export const UX_CLUTTER_MIN_HITS = 4;
export const UX_CLUTTER_MIN_CHATS = 2;
/**
 * Em-dash ANNOTATION floor (not a trigger — ticket 5c6a2c44 first-day adjudication):
 * a reply is NEVER counted as reply_clutter_drift for em-dash density alone (style,
 * language-typography dependent — French tirets, status-card bullets — with zero
 * correlated user pain). At or above this count the figure is attached to a
 * sample's why-label when a defect-class trigger (raw UUID / tool jargon) fired
 * on the same reply.
 */
export const UX_CLUTTER_EM_DASH_MIN = 6;

const ARTIFACT_TOOLS: ReadonlySet<string> = new Set([
  'generate_image',
  'create_canvas',
  'update_canvas',
  'patch_canvas',
  'create_document',
  'update_document',
]);
/** 9d6df725: GENERATIVE artifact churn — a generate_image regeneration loop is
 * visible in the call count itself (each regeneration is a churn event even
 * when every call succeeds and nothing else corroborates it), so it keeps the
 * pre-calibration volume+turns arm unchanged. */
const GENERATIVE_ARTIFACT_TOOLS: ReadonlySet<string> = new Set(['generate_image']);
/** 9d6df725: CANVAS/DOCUMENT artifact tools — iterative co-editing surface.
 * High edit volume here is normal multi-turn co-editing UNLESS corroborated
 * (repair friction, thumbs-down, repeated whole-doc regens, same-turn retries). */
const CANVAS_DOC_ARTIFACT_TOOLS: ReadonlySet<string> = new Set([
  'create_canvas',
  'update_canvas',
  'patch_canvas',
  'create_document',
  'update_document',
]);
/** 9d6df725: whole-document regeneration tools (vs surgical patch_canvas edits). */
const WHOLE_DOC_ARTIFACT_TOOLS: ReadonlySet<string> = new Set(['update_canvas', 'update_document']);
const MACHINE_USER_PREFIX_RE = /^\[(?:HARNESS|SCHEDULE|HOOK|WAKE|SYSTEM|CHILD RESULT|AGENT-SENT|MACHINE-TRIGGERED|PROACTIVE PASS)/i;
/** Unrendered HTML tags outside fenced code blocks (excludes `<u>` which rehypeSafeUnderline renders safely). */
const RAW_HTML_LEAK_RE = /<\/?(?:div|span|section|article|table|thead|tbody|tr|td|th|style|script|html|body|h[1-6])\b[^>]*>/i;
const CJK_RUN_RE = /[\u4e00-\u9fff]{4,}/;
/**
 * 028bb2b2 (2026-12-12): a SHORT user message written ENTIRELY in Han characters
 * (plus CJK punctuation) is CJK use even when no contiguous run reaches 4 —
 * "因果？" (2 Han + a CJK question mark) is a Chinese-speaking user asking about
 * a phrase, and an English reply citing the idiom is not language drift.
 *
 * WHITELIST, not a blacklist (review rounds 1-6 converged here): after stripping
 * whitespace, EVERY code point must be either a Han-script letter/number
 * (\p{Script=Han} && (\p{L}|\p{N}) — covers Extension A/B 㐀𠀀, compatibility
 * ideographs 豈, the iteration mark 々 and 〇) or a CJK punctuation mark. Anything
 * else — a letter of ANY other script (Latin/fullwidth/accented/Cyrillic/Hangul/
 * Greek/Arabic/Thai/kana/Bopomofo/Yi…), a digit, an emoji, a squared/circled
 * symbol (🆗 🅾🅺 ⓄⓀ), a radical symbol (⺀⺁ ⼀), a unit (㎡ ℃ ㎞) — means the
 * message is NOT pure Han, so the strict base detection stands. A whitelist
 * cannot be bypassed by an unenumerated symbol class, and there is NO Unicode
 * normalization, so nothing can manufacture Han evidence (NFKC would turn 🉑→可,
 * ㍿→株式会社). Mixed messages like "OK 因果", "12因果", "面积5㎡" keep firing
 * exactly as on base — they are not the audited benign shape.
 *
 * PER TURN, not per chat (round 1): the flag exempts only the assistant reply
 * answering that user row and resets on the next user row of ANY origin (round
 * 2: a machine wake must not carry it into an owner-facing machine reply). It
 * also never applies to a machine-turn reply or an owner-facing assistant row,
 * even one arriving without a scanned wake (round 3). The reply-side run
 * threshold (4+) and stripCjkGlosses are unchanged.
 * Review round 7 (conductor review): the exemption is WITHHELD when
 * (a) the current human turn itself asks for another output language
 * ("用英文" — replyLanguageAsk), or (b) the conversation carries an
 * explicit earlier ask for a non-Han reply language ("Please answer in
 * English."): a quote-only Han turn inside that conversation is a quoted term,
 * not a switch back to Chinese. An ask is content here — it only removes an
 * exemption (strict base detection returns); it never silences detection.
 */
const HAN_SHORT_PUNCT_RE = /[。．！？，；、：「」『』（）〈〉《》【】〔〕…—～·?!.,;:()]/u;
/**
 * 028bb2b2 review round 8 (conductor defects 1 and 3): a non-Han language ask
 * is a REQUEST FORM + a language name. The name alone is content — "「用英文」何解？"
 * quotes the phrase, it does not ask — so quoted spans are ignored and the Han
 * ask needs a request verb (用/请使用/换成/改用/改成/换/说/讲) next to the name.
 * 日文/日语 were missing from the round-7 list; bare Latin "English",
 * "English please" and "Use English" now match too.
 */
const LATIN_BARE_ENGLISH_RE = /^(?:please\s+)?(?:use\s+|speak\s+|in\s+)?english(?:\s+(?:please|now|from now on))?[.!。]?$/i;
/**
 * 028bb2b2 review round 9 (conductor defect 1): the Latin path is generalised over
 * the same language list as the Han path — "<request> in <Language>",
 * "(could you) use <Language>", "<Language> please" — not English only.
 */
const LATIN_LANGUAGE_NAMES = 'english|french|german|russian|korean|japanese|spanish|portuguese|italian|arabic|dutch|thai|vietnamese';
const LATIN_REPLY_IN_LANG_RE = new RegExp(
  String.raw`\b(?:answer|reply|respond|write|speak|say|explain|chat|continue|talk)(?:\s+\w+){0,3}?\s+in\s+(?:${LATIN_LANGUAGE_NAMES})\b`
    + String.raw`|\b(?:use|switch to)\s+(?:${LATIN_LANGUAGE_NAMES})\b`
    + String.raw`|^\s*(?:please\s+)?(?:${LATIN_LANGUAGE_NAMES})(?:\s+please)?\s*[.!。?]?\s*$`,
  'i',
);
const LATIN_NEGATION_RE = /\b(?:do not|don[’']?t|dont|never|stop|quit)\b[^.!?\n]*$/i;
/** Round 9 (defect 5): "用英文 or 中文 both fine" — two languages named as equally fine. */
const HAN_CHINESE_NAME_RE = /中文|汉语|普通话|国语/u;
/** Round 10 (defect 3): a true alternatives marker only — "and" is not one. */
const EITHER_OR_RE = /\bor\b|或|还是|都可以|都行/u;
const LATIN_ANY_LANG_RE = new RegExp(String.raw`\b(?:${LATIN_LANGUAGE_NAMES})\b`, 'i');
export function stripQuotedSpans(text: string): string {
  // Round 9 (defect 4): curly quotes ‘…’ and full-width parens （…） are quoted
  // spans too — "他说‘用英文’" and "（用英文）何解？" talk about the phrase.
  // Round 10 (defect 2): linear scanner — the lazy alternation above was
  // quadratic on an unmatched "(" (50k chars took 2.4 s). Round 10 (defect 5):
  // code spans and straight single quotes are quoted spans too; an apostrophe
  // (don’t / it’s) is not an opener.
  const out: string[] = [];
  const noCloserAfter = new Map<string, number>();
  let copied = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    let closer: string | undefined;
    if (ch === '"' || ch === '`') closer = ch;
    else if (ch === "'") {
      if (i > 0 && /\w/.test(text[i - 1])) continue;
      if (/[\s([]/.test(text[i + 1] ?? ' ')) continue;
      closer = "'";
    } else closer = QUOTE_PAIRS.get(ch);
    if (!closer) continue;
    const failedAt = noCloserAfter.get(ch);
    let j = -1;
    if (failedAt === undefined || i < failedAt) {
      j = closer === "'" ? straightQuoteCloser(text, i + 1) : text.indexOf(closer, i + 1);
      if (j < 0) noCloserAfter.set(ch, i);
    }
    if (j < 0) continue;
    out.push(text.slice(copied, i), ' ');
    copied = j + 1;
    i = j;
  }
  out.push(text.slice(copied));
  return out.join('');
}
/**
 * Round 11 (conductor finding 4): a straight single quote closes only at a
 * real closing quote — an apostrophe between word characters ("Don't") is part
 * of the word, not the closer of "'Don't reply …'".
 */
function straightQuoteCloser(text: string, from: number): number {
  for (let j = text.indexOf("'", from); j >= 0; j = text.indexOf("'", j + 1)) {
    if (!/\w/.test(text[j - 1] ?? '') || !/\w/.test(text[j + 1] ?? '')) return j;
  }
  return -1;
}
/** Opener → closer for the always-paired delimiters. */
const QUOTE_PAIRS: ReadonlyMap<string, string> = new Map([
  ['「', '」'], ['『', '』'], ['“', '”'], ['‘', '’'], ['（', '）'],
]);
/**
 * Round 10 (defect 4): the same text with bracket delimiters dropped but their
 * content KEPT — "Please respond (in English)" carries a real instruction.
 * Only the Latin request forms read this view; a Han phrase in brackets
 * ("（用英文）何解？") stays a quoted term.
 * Round 11 (conductor findings 1 and 5): a LINEAR scanner (the lazy regex was
 * quadratic on an unmatched "("), and only a paren WITHOUT its own request
 * verb is opened — a paren holding a whole verb phrase ("Explain (reply in
 * Japanese)") is a mention of the phrase, not an instruction.
 */
const PAREN_VERB_RE = /^\s*(?:answer|reply|respond|write|speak|say|explain|chat|continue|talk|use|switch)\b/i;
function parensOpened(text: string): string {
  const out: string[] = [];
  let copied = 0;
  for (let i = 0; i < text.length; i += 1) {
    const open = text[i] === '(' ? ')' : text[i] === '（' ? '）' : undefined;
    if (!open) continue;
    const close = text.indexOf(open, i + 1);
    if (close < 0) break; // unmatched: copy the rest as-is
    out.push(text.slice(copied, i), ' ', text.slice(i + 1, close), ' ');
    copied = close + 1;
    i = close;
  }
  out.push(text.slice(copied));
  return out.join('');
}
/**
 * Round 12 (conductor finding 2): a verb-led paren is a mention ONLY when the
 * sentence around it talks ABOUT the phrase ("Explain (reply in Japanese)",
 * "What does (reply in English) mean?"). Led by a real instruction
 * ("Please answer (reply in English)") the paren carries a request and is kept.
 */
const PAREN_MENTION_LEAD_RE = /\b(?:explain|define|translate|the\s+(?:phrase|expression)|what\s+(?:does|do|did|is|was)|how\s+(?:do|does|did)|meaning\s+of)\b[^()]{0,60}$/i;
/**
 * The complementary view: a verb-led paren is a MENTION — blank the whole span
 * so "Explain (reply in Japanese)" reads as "Explain" and sets no preference.
 * Round 12 (conductor finding 3): every branch advances to the closer — the
 * old `continue` re-scanned each nested "(" up to the same ")" (quadratic on
 * balanced nested parens: 1.42 s at 800k).
 */
/**
 * Round 13 (conductor finding 2): a mention-led sentence may still ASK for the
 * phrase — "Please explain (reply in English) and then do it". When the rest of
 * the sentence tells the assistant to perform it, the paren is kept.
 */
const PAREN_PERFORM_TAIL_RE = /\b(?:then|and)\s+(?:(?:actually|please|go|just)\s+)*(?:do|answer|reply|respond|follow)\b|\b(?:do|follow|apply|use)\s+(?:it|that|this|these)\b|\bplease\s+(?:do|answer|reply|respond)\b/i;
const PAREN_TAIL_CAP = 240;
function blankVerbParens(text: string): string {
  const out: string[] = [];
  let copied = 0;
  for (let i = 0; i < text.length; i += 1) {
    const open = text[i] === '(' ? ')' : text[i] === '（' ? '）' : undefined;
    if (!open) continue;
    const close = text.indexOf(open, i + 1);
    if (close < 0) break;
    // Round 14 (conductor finding 1): decide verb-led AND mention-led FIRST;
    // only then read the tail, and read at most PAREN_TAIL_CAP of it. The old
    // order sliced the whole rest of the text for every "(" (quadratic: >12 s
    // on "()".repeat(200000)).
    if (PAREN_VERB_RE.test(text.slice(i + 1, close)) && PAREN_MENTION_LEAD_RE.test(text.slice(Math.max(0, i - 80), i))) {
      const tailWindow = text.slice(close + 1, close + 1 + PAREN_TAIL_CAP);
      const sentenceEnd = tailWindow.search(/[.!\n。！？]/);
      const tail = sentenceEnd < 0 ? tailWindow : tailWindow.slice(0, sentenceEnd);
      if (!PAREN_PERFORM_TAIL_RE.test(tail)) {
        out.push(text.slice(copied, i), ' ');
        copied = close + 1;
      }
    }
    i = close;
  }
  out.push(text.slice(copied));
  return out.join('');
}
/**
 * Round 16 (conductor verdict at dd398f2b52): the Han request form is decided
 * STRUCTURALLY, per clause, on the LAST language-phrase occurrence — no more
 * lead-word list growth.
 *
 * 1. What immediately FOLLOWS the language noun decides first: a mention verb
 *    (提到, 提及), a descriptive/display verb (写成, 显示, 标注 — unless led by an
 *    explicit 请, "请用中文显示") or a question form (吗, 是不是, 为什么) is a
 *    mention; a reply verb (回答, 回复 …) is a request only when nothing
 *    but an optional object-particle follows ("那用中文回答" is an ask,
 *    "学生用中文回答问题" is a statement about someone else).
 * 2. Otherwise what PRECEDES it decides: clause-initial, an explicit request
 *    lead (Han 请/好的…, Latin could/would/can/please/OK/I'll…), or ordinary
 *    adverbial Han running text with the phrase at the clause tail
 *    ("以后都用中文") is a request; a says/mentions verb or a question word
 *    before it is reported speech / a question about the language.
 * 3. A negator (不要, 别, 否认 …) is part of the same occurrence and gets the
 *    SAME lead validation: "回答时不要用英文" rules a language out (a 'han'
 *    ask), "他说不要用英文" / "为何不要用英文" only mention that ruling.
 * 4. Round 17 (reviewer): EVERY language phrase in the clause is classified
 *    this way — Chinese and non-Chinese alike — and the validated readings
 *    are resolved (Chinese ask > negation of Chinese > negation of another
 *    language > ask for another language). No phrase bypasses the classifier.
 */
/**
 * Round 20 (conductor verdict at 88c0fc2ed8): the reply-language classifier is
 * DATA, not a growing list of lead words.
 *
 * (a) LANG_NAMES — every language name token, Han or Latin, maps to a tag:
 *     'zh' (Chinese in any script or variety: Mandarin, Cantonese, Traditional,
 *     Simplified) or 'other'. One alternation is compiled from the table.
 * (b) langReadings — ONE left-to-right pass over the clause finds every token
 *     and reads a BOUNDED left window (60 chars) and right window (40 chars).
 *     Nothing rescans the prefix, so the pass is linear in the clause length.
 * (c) The windows are read by a small fixed set of tests:
 *       right: mention verb / descriptive noun / question particle = mention;
 *              reply verb, a language list, a qualifier or a request tail = ask;
 *              a permission = chineseOk; 不可以/不行 = Chinese ruled out.
 *       left:  negator (不要/别/否认, not/don't) = negation, unless reported
 *              speech or a question precedes it; says/提到/据说 on the left =
 *              reported speech; a modal/polite lead, clause-initial or adverbial
 *              running text = ask; a stated ability (我会) = mention.
 * (d) Resolution per clause: the last affirmative ask wins; a negation only
 *     rules a language out (a lone negation of a non-Chinese language keeps the
 *     ticket's founding reading: English ruled out, Chinese fine).
 */
type LangTag = 'zh' | 'other';
/** [alternation, tag]. Latin names carry their own word boundaries. */
const LANG_NAMES: ReadonlyArray<readonly [string, LangTag]> = [
  ['中文|汉语|漢語|国语|國語|普通话|普通話|华语|華語|粤语|粵語|广东话|廣東話|白话|白話|\\b(?:traditional\\s+|simplified\\s+)?(?:chinese|mandarin|cantonese)\\b', 'zh'],
  ['日语|日語|日文|日本語|\\bjapanese\\b', 'other'],
  ['英文|英语|英語|\\benglish\\b', 'other'],
  ['法文|法语|法語|\\bfrench\\b', 'other'],
  ['德文|德语|德語|\\bgerman\\b', 'other'],
  ['俄文|俄语|俄語|\\brussian\\b', 'other'],
  ['韩文|韩语|韓語|朝鲜语|\\bkorean\\b', 'other'],
  ['西班牙语|西班牙語|\\bspanish\\b', 'other'],
  ['葡萄牙语|\\bportuguese\\b', 'other'],
  ['意大利语|\\bitalian\\b', 'other'],
  ['阿拉伯语|\\barabic\\b', 'other'],
  ['荷兰语|\\bdutch\\b', 'other'],
  ['泰语|\\bthai\\b', 'other'],
  ['越南语|越南文|\\bvietnamese\\b', 'other'],
];
const LANG_ZH_RE = new RegExp(`^(?:${LANG_NAMES[0][0]})$`, 'iu');
const LANG_TOKEN_RE = new RegExp(LANG_NAMES.map(([alt]) => `(?:${alt})`).join('|'), 'giu');
/** Zero-width and other invisible characters never split a language name. */
const INVISIBLES_RE = /[\u200b-\u200f\u2060\ufeff\u00ad]/gu;
const LANG_LEFT_WINDOW = 240;
const LANG_RIGHT_WINDOW = 40;
/** A script/variety qualifier is part of the name ("繁体中文", "(简体)"). */
const LANG_QUALIFIER_BEFORE_RE = /(?:简体|繁体|簡體|繁體|Traditional|Simplified)\s*$/iu;
const LANG_QUALIFIER_AFTER_RE = /^\s*[(（「【『“](?:简体|繁体|簡體|繁體|Simplified|Traditional)[)）」】』”]/u;
/** The use-verb directly before a name, and a negator directly before that. */
const LANG_USE_VERB_RE = /(?:使用|用|讲|說|说|换成|改用|改成|改为|换)\s*$/u;
/** Negator list (conductor round 22): polarity of the clause's language phrase. */
const LANG_NEGATOR_RE = /(?:(?<![要])不要再|(?<![要])不要|不再|不该|别再|别|不用|无需|不必|勿|不能再|不能再(?<![能会])|(?<![能会])不能|(?<!可)不可以|不许|请勿|严禁|禁止|不得|否认|不(?!好|行|要|错|是))\s*$/u;
/** A third-party subject before the phrase states or reports, never asks ("他用中文", "系统默认使用中文"). */
const THIRD_SUBJECT_RE = /(?:他们|她们|它们|他|她|它|系统|学生|老师|用户|人们|大家|对方|客户)(?:每天|平时|通常|总是|经常|一直|已经|也|都|正在|懂得?|默认)?\s*(?:使用)?\s*$/u;
/** A later clause that merely permits another language ("英文也行") keeps the permission reading. */
const CONT_PERMISSION_RE = new RegExp(`^\\s*(?:(?:或者|或|和|与|及|、|\\bor\\b)\\s*)?(?:${LANG_NAMES.map(([a]) => a).join('|')})\\s*(?:也|都)?(?:可以|行|没问题|亦可)`, 'iu');
const LANG_LATIN_NEGATOR_RE = /\b(?:not|don['’]?t|never|stop)\b[^.!?,;]{0,12}$/i;
/** "不要用英文或中文": a negation that lists Chinese after another language. */
const LANG_NEG_LIST_RE = /(?:不要|不该|别再|别|不用|无需|不必|不能|不可以|不许|请勿|否认)[^，,；;]{0,6}?(?:文|语|Chinese|English)[^，,；;]{0,3}?(?:或|或者|和|与|及|\bor\b|\band\b)\s*$/iu;
const SAYS_BEFORE_RE = /(?:说|說|讲|講|宣布|宣佈|写道|写到|提到|提及|据说|據說|是指|说成|称|表示|要求|请求|命令|建议|建議|推荐|規定|规定|嘱咐|吩咐|让|叫|\b(?:says?|said|mentions?|mentioned|means?|meant|notes?|noted|states?|stated|writes?|wrote|explains?|explained|describes?|described|asks\s+about|asked\s+about))\s*[:：]?\s*$/iu;
const LATIN_SAYS_ANY_RE = /\b(?:says?|said|mentions?|mentioned|means?|meant|notes?|noted|states?|stated|writes?|wrote|explains?|explained|describes?|described)\b/i;
/** A direct-ask marker before a trailing report verb means the clause is itself the ask. */
const HAN_ASK_HINT_RE = /请|麻烦|能否|可不可以|能不能|要不要|用|换|改成|回复|回答|希望|我想|\bplease\b/iu;
const QUESTION_BEFORE_RE = /要不要|想不想|为什么|为何|干什么|什么时候|何时|怎么|是否|是不是|难道|谁|哪里|哪儿|哪种|哪个|哪些|什么|么|吗/u;
/** Explicit politeness/intent lead: wins even over a display verb ("请用中文显示"). */
const HAN_STRONG_LEAD_RE = /(?:请|請|麻烦|麻煩|劳驾|勞駕|希望|能否)\s*$/u;
const LATIN_PRE_LEAD_RE = /\b(?:(?:reply|answer|respond|write|speak)\s+in|use|could|would|can|will|shall|may|might|please|okay|ok|now|then|instead|rather|actually|switch\s+to|let['’]s|i['’]ll|i\s+prefer\b|i\s+will|i\s+am\s+going\s+to|i\s+want\s+to|i\s+want\s+you\s+to|i\s+need\s+you\s+to|i\s+need\s+to|i\s+have\s+to|remember\s+to|make\s+sure\s+to|be\s+sure\s+to)\b[^.!?,;\n]*$/i;
const HAN_WEAK_LEAD_RE = /(?:可以|要|想|好的|好|行|那么)\s*$/u;
// --- right-window tests
const R_PREDICATE_RE = /^\s*(?:越来越|很|太|难|容易|普及|重要|有用|流行)/u;
const R_MENTION_RE = /^\s*(?:提到|提及|写道)/u;
const R_PERMISSION_ASK_RE = /^\s*(?:也|都|就)?(?:可以|行|没问题|亦可)(?:吗|么|？|\?)/u;
const R_PERMISSION_RE = /^\s*(?:也|都|就)?(?:可以|行|没问题|亦可)/u;
const R_NOT_OK_RE = /^\s*(?:也|都|就)?(?:不可以|不行|不好)/u;
const R_ABILITY_ASK_RE = /^\s*(?:也|都|就)?吗/u;
const R_ABILITY_LEAD_RE = /(?:能|可以|可不可以|能否|方便|是不是可以)\s*(?:使用|用|改成|改为|换成|换)?\s*$/u;
const R_QUESTION_RE = /^\s*(?<!好)(?:也|都|就)?(?:是不是|为什么|为何|难道|哪个|哪些|哪种|吗|呢)/u;
/** "中文和英文哪个更难": a choice question over a list is not an ask. */
const R_LIST_CHOICE_QUESTION_RE = /^\s*(?:或者|或|和|与|及|、|\/|\bor\b|\band\b)\s*[^，,]{0,8}(?:哪个|哪些|哪种|which\b)/u;
const R_DESCRIPTIVE_RE = /^\s*(?:的|地|写的|写成|显示|展示|标注|命名|版本|标签|标题|名|名称|原文|文本|内容|characters?|words?|text|name|version|label|title)/iu;
const R_REPLY_VERB_RE = /^\s*(?:的时候|时)?(?:回答|回复|回应|说|讲|写|输出|解答|作答|解释|说明)/u;
const R_REPLY_OBJECT_RE = /^\s*(?:问题|作业|考试|题目)/u;
const R_DASH_TAIL_RE = /^\s*[—–－]\s+[A-Za-z]/u;
const R_LIMIT_ONLY_RE = /^\s*(?:only|just)\s+(?:for|in|when|to)\b/iu;
const R_LIST_RE = /^\s*(?:或者|或|和|与|及|\b(?:or|and)\b|\/|、)/u;
/** A request may close with a reply verb + 一下, a thanks, or nothing at all. */
const R_TAIL_RE = /^\s*(?:一下|一些)?(?:我)?\s*(?:吧|啊|呀|了|咯|啦|呢|哦|哎)*\s*(?:谢谢|多谢|麻烦了)?\s*$/u;
const TRAILING_SEP_RE = /[\s:：—–－\-，,。.!！]+$/u;
/** "中文英文都可以" / "用中文或英文都行": Chinese plus other languages, all permitted. */
const R_PERMISSION_LIST_RE = new RegExp(`^\\s*(?:(?:或者|或|和|与|及|、|\\bor\\b|\\band\\b)\\s*)?(?:${LANG_NAMES.slice(1).map(([a]) => a).join('|')})\\s*(?:也|都)?(?:可以|行|没问题|亦可)`, 'iu');
/** "老师要求我用英文" / "他让我以后用日语": someone else's instruction. */
const LANG_REPORTED_RE = /(?:要求|请求|命令|建议|推荐|规定|嘱咐|吩咐|让|叫)\s*[：:]?\s*(?:我|我们)?\s*(?:以后|接下来|之后|今后|从现在起|都)?\s*$/u;
/** A non-Chinese language named before a list connector ("英文或"). */
const OTHER_FIRST_LIST_RE = new RegExp(`(?:${LANG_NAMES.slice(1).map(([a]) => a).join('|')})\\s*(?:或者|或|和|与|及|、|\\bor\\b|/|\\band\\b)\\s*$`, 'iu');
const STATEMENT_LEFT_RE = /(?:每天|每周|每天早上|总是|经常|一直|通常|平时|向来|从来|已经|刚|就是|正是|还是|是)\s*$/u;
/**
 * Reported speech is someone ELSE's words: the report verb must not have the
 * speaker as its own subject. "I wanted you to respond in English" is the
 * user's own request (review round 23); "He asked me to…",
 * "I was told to…" and "my boss wants…" are reports. A first-person subject
 * may carry a modifier ("I really wanted…"); a passive is still a report.
 *
 * Round 25 (conductor defect at 936cba75): a first/second-person subject does
 * NOT make it the user's own ask when the report verb takes a THIRD-PARTY
 * recipient — "I asked my colleague to reply in English", "You said he should
 * reply in English". Only "I asked/told/wanted YOU (or me) to…" is the user's
 * own request.
 */
const LATIN_FIRST_PERSON_REPORT_RE = new RegExp(
  String.raw`\b(?:i|we|you)\s+(?:\w+\s+){0,2}?\b(?:asked|told|said|says|mentioned|mentions|suggested|suggests|recommended|recommends|required|requires|requested|wants|wanted|allowed|advised|advises|insisted|prefers|preferred)\s+(?!(?:you|me|us|to)\b)(?!(?:for\s+)?(?:an?\s+|some\s+)?(?:(?:${LATIN_LANGUAGE_NAMES})\s+)?(?:reply|replies|response|responses|answer|answers|explanation|explanations|summary|summaries|translation|translations|message|messages|note|notes|report|reports|email|emails|letter|letters|document|documents|draft|drafts|brief|briefs|essay|essays)\b(?:\s+of\s+(?:the\s+|an?\s+)?\w+)?)(?!\s*for\s+(?:an?\s+|some\s+)?(?:\w+\s+){0,3}?(?:\w+\s+of\s+)?(?:an?\s+)?\w+\s+(?:\w+\s+){0,3}?in\s+(?:${LATIN_LANGUAGE_NAMES})\b)\w`,
  'i');
const LATIN_REPORTED_RE = /(?<!\b(?:i|we|you)\s+(?!(?:was|were|am|is|are|being|been|got|have|had|has)\b(?!\s+(?:\w+ly|always)\b))(?:\w+\s+){0,2})\b(?:asked|told|said|says|mentioned|mentions|suggested|suggests|recommended|recommends|required|requires|requested|wants|wanted|allowed|advised|advises|insisted|prefers|preferred)\b/i;
/** "Can you write Japanese?": a modal + subject + write directly before a language is a request, not the reported-speech "writes" (round 25). */
const LATIN_MODAL_WRITE_LEAD_RE = /\b(?:can|could|would|will|shall|may|might)\s+(?:i|you|we)\s+(?:\w+\s+){0,2}?write\s*$/i;
/**
 * Round 29 (independent review at 61cc858b8e): a DIRECT ask lead before a reply
 * verb ("please write in Chinese", "could you write in Chinese?", "please explain
 * in Chinese", "please say it in Chinese") is a request, not the reported-speech
 * "writes" / "explains" that LATIN_SAYS_ANY_RE would read it as. The bare
 * statement forms ("He writes in English") keep their statement reading.
 */
const LATIN_DIRECT_ASK_LEAD_RE = /^(?:\s*(?:so|and|then|but|now)\b)*\s*(?:please\s+)?(?:could\s+you|can\s+you|would\s+you|will\s+you|please|kindly)\b(?:\s+(?:please|kindly|just|also|again|now|briefly|clearly|remember\s+to|help\s+me))*\s*(?:reply|answer|respond|write|speak|say|explain|talk|chat|continue)(?:\s+(?:it|this|that|to\s+me|to\s+us))?\s+(?:in\s*)?$/i;
/**
 * 028bb2b2 round 32 (independent review at b1effa0a03, refined at 66aa2add6e): a request
 * ABOUT the phrase is one whose about-verb GOVERNS the language phrase:
 * - the phrase is a thing's state: the copula is the LAST verb before "in"
 *   ("confirm that the reply WAS in German", "check that the manual IS written in
 *   Chinese") — a copula inside an earlier clause ("verify the total is correct
 *   and reply in Chinese") does not govern it;
 * - the user's own present/modal habit ("remember I write in Chinese", "whether I
 *   should explain", "prefer that I write") — a past check ("check I answered in
 *   Chinese") is the user's ask;
 * - a third party's reply: "ask him to", "tell John to write in French".
 * "remember to write" is an ask.
 */
/**
 * Round 34 (independent review at 05be4abad6): an about-verb governing a THAT / WHETHER / IF
 * complement whose verb is a past-tense reply action ("record that I answered in Chinese",
 * "tell me whether she replied", "remember that he wrote") is a statement about a past
 * reply, not an ask — it read null at base and must keep doing so. A bare "check I answered"
 * (no complementiser) stays the user's ask (round 33).
 *
 * Round 35 (conductor review at 30d8bede3f): the verb list also covers "spoke" and a
 * contracted auxiliary ("I've answered"). The guard exempts ONLY ITS OWN SPAN: a real
 * reply-language ask joined to the statement in the same clause ("tell me whether he
 * answered in English and answer in English") keeps its reading — the caller removes
 * the matched span and evaluates the remainder.
 *
 * Round 36 (conductor review at 5f1b18d015): the complement covers the WHOLE coordinated
 * language list ("I spoke in Chinese and English", "in Chinese, French and English") —
 * stopping at the first name left "and English" as an affirmative ask. The remainder
 * is re-read on its own because a says-verb in the statement ("note that he answered
 * in English") otherwise drops a Han ask joined to it ("… and write in Chinese").
 */
const LATIN_ABOUT_COMPLEMENT_RE = new RegExp(
  String.raw`\b(?:check|confirm|verify|record|remember|note|tell|ask|ensure|see)(?!\s+to\b)[^.!?\n]{0,12}?\b(?:that|whether|if)\s+(?:[A-Za-z]+(?:['’][A-Za-z]+)?\s+){0,2}?(?:answered|replied|responded|wrote|spoke|explained|talked|chatted|continued|translated)\b\s+(?:\w+\s+){0,2}?in\s+(?:${LATIN_LANGUAGE_NAMES}|chinese|mandarin|cantonese)(?:\s*,\s*(?:${LATIN_LANGUAGE_NAMES}|chinese|mandarin|cantonese))*(?:\s*,?\s*(?:and|or)\s+(?:${LATIN_LANGUAGE_NAMES}|chinese|mandarin|cantonese))?\b`, 'i');
/** The remainder after removing a matched about-complement span: only punctuation or polite / conjunction filler ("Please", "and then") left ⇒ the clause was a pure statement. */
const ONLY_FILLER_RE = /^(?:\s*(?:please|kindly|just|also|now|then|and|so|but|me|us|to|the|a|an))*[\s\p{P}\p{S}]*$/iu;
const LATIN_ABOUT_GOVERN_RE = /\b(?:check|confirm|verify|record|remember|note|tell|ask|ensure|see|prefer)(?!\s+to\b)(?:\s+(?:him|her|them|(?!me\b|us\b|you\b|my\b|it\b|that\b|this\b)[A-Za-z]+)\s+to\b[^.!?,;\n]*|[^.!?,;\n]*?(?:\b(?:is|was|were|are|am|been|being)\b(?:\s+(?!(?:and|but|or|then)\b)\w+)?(?:\s+in)?\s*$|[^.!?,;\n]*\bI\s+(?:\w+\s+){0,2}?(?:should|ought(?:\s+to)?|will|would|can|could|must|may|might|write|writes|say|says|speak|speaks|reply|replies|answer|answers|explain|explains)\b[^.!?,;\n]*$))$/i;
/**
 * Round 32: the same direct-ask lead may carry ANY short adverbial span before the
 * reply verb ("please at least write", "could you carefully explain", "make sure
 * to write"). It counts as an ask lead only when no about-verb governs the
 * phrase (LATIN_ABOUT_GOVERN_RE), which the caller checks first.
 */
/** Round 36: a conjunction-led bare reply verb before the language ("… and write in Chinese") is the user's ask, not the reported-speech "write". */
const LATIN_CONJ_ASK_LEAD_RE = /^(?:\s*(?:and|then|so|but|now|also)\b)*\s*(?:reply|answer|respond|write|speak|say|explain|talk|chat|continue)\s+in\s*$/i;
const LATIN_DIRECT_ASK_WIDE_RE = /^(?:\s*(?:so|and|then|but|now)\b)*\s*(?:could\s+you|can\s+you|would\s+you|will\s+you|please|kindly)\b[^.!?,;\n]{0,60}?\b(?:reply|answer|respond|write|speak|say|explain|talk|chat|continue)(?:\s+(?:it|this|that|to\s+me|to\s+us))?\s+(?:in\s*)?$/i;
/** A question about a third party is not an ask ("Why did you use English?", "Can he read Chinese?"). */
const LATIN_THIRD_PARTY_RE = /^(?:why|who|whom|whose|what|when|where|which|how\s+(?!about)|did|does|is|are|was|were|has|have|do(?!\s+not\b))\b|^(?:explain|describe|show)\s+(?:how|what|why)\s+to\b|^(?:can|could|would|will|shall)\s+(?!(?:you|we|i)\b)/i;
/** Round 28: a bare "Do you speak English?" is a request to the assistant; with a modifier ("fluently") it is an ability question. */
const LATIN_DO_YOU_SPEAK_RE = new RegExp(String.raw`^\s*do\s+you\s+speak\s+(?:${LATIN_LANGUAGE_NAMES})\s*[.!?。]?$`, 'i');
/** Round 28: "review the French report" names a thing's language; only a produce verb makes a language-modified noun an ask. */
const LATIN_ARTICLE_BEFORE_RE = /\b(?:the|a|an|this|that|these|those)\s*$/i;
const LATIN_PRODUCE_LEAD_RE = /\b(?:write|writes|writing|written|wrote|draft(?:ed|ing)?|translat(?:e|ed|ing)|summar(?:ize|ize|ised|ized|ising|izing)|repl(?:y|ies|ied|ying)|answer(?:ed|ing)?|respond(?:ed|ing)?|compos(?:e|ed|ing)|produc(?:e|ed|ing)|prepar(?:e|ed|ing)|redo|rewrit(?:e|ing|ten)|reword(?:ed|ing)?)\b/i;
/** "I use English every day": a statement of habit is not an ask. */
const LATIN_STATEMENT_RE = /\b(?:use|uses|using|speak|speaks|speaking|read|reads)\b[^.!?,;]{0,40}\b(?:every|each|daily|at\s+work|all\s+the\s+time|usually|normally|often|always)\b/i;
/** "English please" / "Chinese please": the bare name plus a please is the ask. */
const LATIN_NAME_PLEASE_RE = /^\s*(chinese|mandarin|cantonese|english|japanese|french|german|korean|spanish)\b[^.!?,;]{0,10}\bplease\b/i;
/**
 * A modal ABILITY question about someone ("can you understand Chinese?",
 * "could he read it") is not an ask. A bare read/understand anywhere is not
 * enough: "Please respond in English so I can understand" is a request
 * (review round 23). A modal directly followed by the
 * ability verb has its subject BEFORE the modal ("My colleague can read
 * English") or is a clause-initial question ("Can you understand Chinese?");
 * only the speaker's own "(so) I can understand" names its subject between.
 * The statement form takes the language as its object ("My colleague can
 * read English"); a rationale reads "it" or nothing.
 */
const LATIN_ABILITY_RE = new RegExp(
  String.raw`^\s*(?:can|could|does|do|did|is|are|was|were|will|would|am)\s+(?:i|you|he|she|it|they|we)\b[^.!?,;]{0,20}\b(?:read|reads|understand|understands)\b`
    + String.raw`|\b(?:cannot|can['’]?t|can\s+not)\s+(?:read|reads|understand|understands)\b|\b(?:can|could)\s+(?:read|reads|understand|understands)\s+(?:\w+\s+){0,2}?(?:${LATIN_LANGUAGE_NAMES})\b`, 'i');
/** A clause that OPENS with an explicit reply-language verb is a request even when it closes with an ability statement ("Use English because I cannot read Chinese"). */
const LATIN_ASK_LEAD_ANCHOR_RE = /^\s*(?:please\s+)?(?:use|reply|answer|respond|write|switch\s+to)\b/i;
/**
 * Round 24 (independent review at ebcfa44b): a Latin request that FOLLOWS an
 * ability statement in the same clause is still a request ("I can't read Chinese
 * so reply in English") — the ability statement is its rationale, not a veto.
 */
function latinRequestAfterAbility(clause: string): boolean {
  const ability = new RegExp(LATIN_ABILITY_RE.source, 'i').exec(clause);
  const request = new RegExp(LATIN_REPLY_IN_LANG_RE.source, 'i').exec(clause);
  return !!ability && !!request && request.index >= ability.index + ability[0].length;
}
/** Round 28: an explicit ask (in any language, Chinese included) that FOLLOWS a statement match in the same clause still wins. */
const LATIN_REQUEST_ANY_LANG_RE = new RegExp(LATIN_REPLY_IN_LANG_RE.source.split(LATIN_LANGUAGE_NAMES).join(`(?:${LATIN_LANGUAGE_NAMES}|chinese|mandarin|cantonese)`), 'i');
function latinRequestAfterStatement(clause: string): boolean {
  const statement = LATIN_ACTION_STATEMENT_RE.exec(clause);
  const request = LATIN_REQUEST_ANY_LANG_RE.exec(clause);
  return !!statement && !!request && request.index >= statement.index + statement[0].length;
}
/**
 * Round 24: a language that is the OBJECT of an ability STATEMENT ("I cannot
 * read Chinese", "I can read English") is content, not an ask and not a
 * negation; so is a language named in the rationale that follows a Latin request
 * for another language ("Reply in English so I can read French", "Use English
 * because Chinese is hard"). An affirmative modal with another subject ("Can you
 * speak French?", "Please could you read French?") is a request, not a statement.
 */
const ABILITY_OBJECT_LEFT_RE = /\b(?:(?:cannot|can['’]?t|can\s+not|do\s+not|don['’]?t|does\s+not|doesn['’]?t|unable\s+to)|(?:i|we)\s+(?:can|could|do|does|did|am\s+able\s+to)|\w+\s+(?:\w+\s+)?(?:can|could)(?!\s+(?:i|you|we)\b))\s+(?:\w+\s+){0,2}?(?:read|reads|understand|understands|speak|speaks|write|writes|reply|replies|answer|answers|respond|responds|explain|explains|talk|talks|chat|chats|continue|continues|say|says)\s*$/i;
/**
 * Round 27 (independent review at 57cdd95c): a modal ABILITY statement whose verb
 * is a reply verb is a statement, not an ask — "My colleague can reply in
 * English", "The notes say you can reply in English". The subject sits before the
 * modal ("My colleague can …", "I can …") or after it under a report lead ("say
 * you can …"); a clause-initial "Can you reply in English?" stays a request.
 */
const LATIN_ABILITY_REPLY_STATEMENT_RE = new RegExp(
  String.raw`^\s*(?:\w+\s+){1,3}?(?<!\b(?:you|i|we)\s+)(?:can|could)\s+(?!(?:i|you|we)\b)\s*(?:\w+\s+){0,2}?(?:reply|answer|respond|explain|talk|chat|continue|say|write|speak|read|understand)\s+(?:\w+\s+){0,2}?in\s+(?:${LATIN_LANGUAGE_NAMES})\b`
    + String.raw`|\b(?:say|says|said|wrote|writes|written|note|notes|noted|mention|mentions|mentioned|told|asked|ask|asks)\b[^.!?,;]{0,30}?\b(?:(?:can|could)\s+(?:i|you|we|he|she|it|they)|(?:i|you|we|he|she|it|they)\s+(?:can|could))\s+(?:\w+\s+){0,2}?(?:reply|answer|respond|explain|talk|chat|continue|say|write|speak|read|understand)\s+(?:\w+\s+){0,2}?in\s+(?:${LATIN_LANGUAGE_NAMES})\b`, 'i');
/**
 * Round 28: a request noun MODIFIED by a language ("an English reply", "an
 * English translation of the contract", "a Spanish version of this document") is
 * an ask ONLY under a request lead ("I need…", "I asked for…", "Give me…"). A
 * bare descriptive phrase ("the French translation of the contract") is not.
 */
const LATIN_LANG_MODIFIED_REQUEST_NOUN_RE = new RegExp(
  String.raw`\b(?:i|we)\s+(?:\w+\s+){0,2}?(?:need|needs|needed|want|wants|ask(?:ed)?(?:\s+for)?|request(?:ed)?(?:\s+for)?|would\s+like|'d\s+like|like\s+to\s+(?:get|see)|get|have)\s+(?:\w+\s+){0,2}?(?:an?|some|the|one)?\s*(?:${LATIN_LANGUAGE_NAMES})\s+(?:reply|replies|response|responses|answer|answers|explanation|explanations|summary|summaries|translation|translations|message|messages|note|notes|report|reports|email|emails|letter|letters|document|documents|draft|drafts|brief|briefs|essay|essays|version|versions)\b`
    + String.raw`|\b(?:give|send|show|produce|prepare|make)\s+(?:me\s+)?(?:an?\s+|some\s+|the\s+)?(?:${LATIN_LANGUAGE_NAMES})\s+(?:reply|replies|response|responses|answer|answers|explanation|explanations|summary|summaries|translation|translations|message|messages|note|notes|report|reports|email|emails|letter|letters|document|documents|draft|drafts|brief|briefs|essay|essays|version|versions)\b`, 'i');
/**
 * Round 28: a third-person or past-tense ACTION, a non-ability modal with a
 * third-party subject or bare "you can", or a copula, all naming the language
 * of a thing — "He answered in English", "I read the report in English", "My
 * colleague will/should reply in English", "You can reply in English", "The
 * manual is in English" — is a statement, not an ask. An explicit ask that
 * FOLLOWS the statement in the same clause still wins (see latinRequestAfter).
 */
const LATIN_ACTION_STATEMENT_RE = new RegExp(
  String.raw`^\s*(?:\w+\s+){0,5}?(?<!\b(?:you|we)\s+)(?<!\b(?:prefer|prefers|want|wants|need|needs|like|likes|ask|asks|asked|request|requested|require|requires|love|loves|wish|wishes)\s+)(?:replied|replies|answered|answers|responded|responds|explained|explains|talked|talks|chatted|continued|continues|wrote|writes|read|reads|translated|translates)\b[^.!?,;]{0,30}?\bin\s+(?:${LATIN_LANGUAGE_NAMES})\b`
    + String.raw`|^\s*(?:\w+\s+){1,5}?(?<!\b(?:i|we|you)\s+)(?<!\b(?:prefer|prefers|want|wants|need|needs|like|likes|ask|asks|asked|request|requested|require|requires|love|loves|wish|wishes)\s+)(?:will|would|shall|should|must|may|might|can|could)\s+(?!(?:you|i|we)\b)(?:\w+\s+){0,2}?(?:reply|answer|respond|explain|talk|chat|continue|say|write|speak|translate)\b[^.!?,;]{0,30}?\bin\s+(?:${LATIN_LANGUAGE_NAMES})\b`
    + String.raw`|^\s*you\s+(?:can|could)\s+(?!write\b)(?:\w+\s+){0,2}?(?:reply|answer|respond|explain|talk|chat|continue|say|speak|translate)\b[^.!?,;]{0,30}?\bin\s+(?:${LATIN_LANGUAGE_NAMES})\b`
    + String.raw`|^\s*(?:\w+\s+){0,4}?\b(?:is|are|was|were)\s+(?:\w+\s+){0,2}?in\s+(?:${LATIN_LANGUAGE_NAMES})\b`, 'i');
/**
 * Round 28: a NEGATED report ("I never asked for a reply in English") is not a
 * refusal of that language — the negation belongs to the report verb.
 */
const LATIN_NEGATED_REPORT_RE = /\b(?:never|not|n['’]t|dont)\s+(?:asked|requested|wanted|said|told|mentioned|suggested|insisted|demanded|wrote|needed|wanted)\b/i;
/** Round 28: "Translate this into French" is a reply-language ask. */
const LATIN_TRANSLATE_INTO_RE = new RegExp(String.raw`\btranslate(?:\s+\w+){0,4}?\s+into\s+(?:${LATIN_LANGUAGE_NAMES})\b`, 'i');
const RATIONALE_AFTER_LATIN_ASK_RE = new RegExp(
  String.raw`\b(?:answer|reply|respond|write|speak|say|use|switch\s+to)\s+(?:in\s+)?(?:${LATIN_LANGUAGE_NAMES})\b[^,;]{0,40}?\b(?:so|because|since|as|given|now\s+that)\b[^,;]*$`, 'i');
type LangAsk = 'zhAsk' | 'otherAsk';
type LangNeg = 'zhNeg' | 'otherNeg';
type LangReadings = { ask: LangAsk | null; neg: LangNeg | null; ok: boolean; limited: boolean; askName: string | null; negName: string | null };
/**
 * Read one clause in a single pass. Returns the clause's validated readings:
 * the LAST affirmative ask, a retained negation, and whether the clause
 * permits Chinese ("中文也可以").
 */
/** Canonical language key: the LANG_NAMES entry a matched name belongs to ("英文" and "English" are one language). */
const LANG_KEY_RES = LANG_NAMES.map(([alt]) => new RegExp(`^(?:${alt})$`, 'iu'));
function langKey(name: string): string {
  const trimmed = name.trim();
  const index = LANG_KEY_RES.findIndex((re) => re.test(trimmed));
  return index < 0 ? trimmed.toLowerCase() : `l${index}`;
}
function isZhLangName(name: string): boolean { return langKey(name) === 'l0'; }
function langReadings(clause: string, continuation = ''): LangReadings {
  const out: LangReadings = { ask: null, neg: null, ok: false, limited: false, askName: null, negName: null };
  const text = clause.replace(INVISIBLES_RE, '');
  for (const m of text.matchAll(LANG_TOKEN_RE)) {
    const tag: LangTag = LANG_ZH_RE.test(m[0]) ? 'zh' : 'other';
    let left = text.slice(Math.max(0, m.index - LANG_LEFT_WINDOW), m.index);
    let right = text.slice(m.index + m[0].length, m.index + m[0].length + LANG_RIGHT_WINDOW);
    // The clause delimiter that ended this clause is not part of the tail.
    right = right.replace(/[\s，,；;。.!！?？]+$/u, '');
    // A qualifier is part of the name, on either side.
    if (LANG_QUALIFIER_AFTER_RE.test(right)) right = right.replace(LANG_QUALIFIER_AFTER_RE, '');
    left = left.replace(LANG_QUALIFIER_BEFORE_RE, '');
    const useVerb = LANG_USE_VERB_RE.test(left);
    // "无所谓中文英文": Chinese is among the languages that are all fine.
    if (tag === 'zh' && /(?:无所谓|随便|都可以|都行)\s*$/u.test(left.replace(LANG_USE_VERB_RE, '')) && !R_NOT_OK_RE.test(right)) { out.ok = true; continue; }
    const base = left.replace(LANG_USE_VERB_RE, '').replace(TRAILING_SEP_RE, '');
    if (ABILITY_OBJECT_LEFT_RE.test(base) || RATIONALE_AFTER_LATIN_ASK_RE.test(base)) continue;
    const negator = LANG_NEGATOR_RE.test(base) || LANG_LATIN_NEGATOR_RE.test(base);
    const lead = negator
      ? base.replace(negator && LANG_NEGATOR_RE.test(base) ? LANG_NEGATOR_RE : LANG_LATIN_NEGATOR_RE, '').replace(TRAILING_SEP_RE, '')
      : base;
    // --- negation: part of the same name, with the same lead validation.
    if (negator || (tag === 'zh' && LANG_NEG_LIST_RE.test(left))) {
      if (SAYS_BEFORE_RE.test(lead) || QUESTION_BEFORE_RE.test(lead) || THIRD_SUBJECT_RE.test(lead) || /(?:会不会|行不行)\s*$/u.test(lead)) continue;
      // "他否认用中文": someone else's denial is reported speech, not a ruling here.
      if (/否认\s*$/u.test(base) && lead.trim()) continue;
      out.neg = tag === 'zh' ? 'zhNeg' : 'otherNeg';
      out.negName = langKey(m[0]);
      continue;
    }
    // --- right window first: a mention is never an ask.
    if (R_MENTION_RE.test(right)) continue;
    if (R_LIST_CHOICE_QUESTION_RE.test(right)) continue;
    // "用中文可以吗" is a request; a bare "中文也可以吗" only asks whether it may.
    if (tag === 'zh' && useVerb && R_PERMISSION_ASK_RE.test(right)) { out.askName = langKey(m[0]); out.ask = 'zhAsk'; continue; }
    // A predicate about the language is a statement whatever the lead ("希望中文越来越普及").
    if (R_PREDICATE_RE.test(right)) continue;
    if (tag === 'zh' && R_NOT_OK_RE.test(right)) {
      // "他说中文不行": someone else's ruling-out is reported speech.
      if (SAYS_BEFORE_RE.test(base) || THIRD_SUBJECT_RE.test(base)) continue;
      out.neg = 'zhNeg'; out.negName = langKey(m[0]); continue;
    }
    // "用英文或中文都行" (other language first) keeps its either-or reading.
    const permission = tag === 'zh' && !OTHER_FIRST_LIST_RE.test(base)
      ? (R_PERMISSION_LIST_RE.exec(right) ?? R_PERMISSION_RE.exec(right)) : null;
    if (permission) {
      // A permission must close the clause; "中文也可以用于正式写作" describes a use.
      let rest = right.slice(permission[0].length);
      // "中文也可以吗" asks whether Chinese may be used: a Chinese ask, not reported speech.
      if (tag === 'zh' && R_ABILITY_ASK_RE.test(rest)
        && (base.replace(TRAILING_SEP_RE, '').trim() === '' || HAN_WEAK_LEAD_RE.test(base.replace(TRAILING_SEP_RE, '')))
        && !SAYS_BEFORE_RE.test(lead) && !QUESTION_BEFORE_RE.test(lead)) { out.askName = langKey(m[0]); out.ask = 'zhAsk'; continue; }
      if (!rest.trim() && continuation) {
        rest = continuation.slice(0, LANG_RIGHT_WINDOW);
        // "中文也可以，英文也行": the next clause only permits another language too.
        if (CONT_PERMISSION_RE.test(rest) && !SAYS_BEFORE_RE.test(lead) && !QUESTION_BEFORE_RE.test(lead) && !THIRD_SUBJECT_RE.test(lead)) { out.ok = true; continue; }
      }
      if (R_TAIL_RE.test(rest)
        && !SAYS_BEFORE_RE.test(lead) && !QUESTION_BEFORE_RE.test(lead) && !THIRD_SUBJECT_RE.test(lead)) out.ok = true;
      continue;
    }
    if (R_ABILITY_ASK_RE.test(right)) {
      if (R_ABILITY_LEAD_RE.test(base) || HAN_STRONG_LEAD_RE.test(base) || /麻烦|方便/u.test(base)) { out.askName = langKey(m[0]); out.ask = tag === 'zh' ? 'zhAsk' : 'otherAsk'; }
      continue;
    }
    if (R_QUESTION_RE.test(right)) continue;
    const polite = HAN_STRONG_LEAD_RE.test(base) || /\bplease\b[^.!?,;\n]*$/i.test(base) || /^\s*即可/u.test(right);
    // A third-party subject ("他用中文") states a fact; it does not ask.
    if (!polite && THIRD_SUBJECT_RE.test(base)) continue;
    // A time/frequency or copula lead states a fact about a language; it does not ask.
    if (!polite && (STATEMENT_LEFT_RE.test(base) || /(?:会|懂|学过)\s*(?:说|讲|写)?\s*$/u.test(base) && !/(?:能不能|会不会|行不行|可不可以|能否)/u.test(base))) continue;
    const descriptive = R_DESCRIPTIVE_RE.test(right);
    if (descriptive && !polite) continue;
    // "English only" / "Chinese only": the bare name plus only, closing the clause, is the ask.
    if (/^\s*only$/iu.test(right)) { out.askName = langKey(m[0]); out.ask = tag === 'zh' ? 'zhAsk' : 'otherAsk'; continue; }
    // "中文 only for quotes" limits the permission to a scope: not a general Chinese ask.
    // "中文 only for quotes" permits Chinese within a scope.
    if (tag === 'zh' && !polite && R_LIMIT_ONLY_RE.test(right)) { out.ok = true; out.limited = true; continue; }
    // "英文也行" permits another language; it is not an ask for it.
    if (tag === 'other' && (R_PERMISSION_RE.test(right) || R_PERMISSION_LIST_RE.test(right))) continue;
    if (R_REPLY_VERB_RE.test(right) && R_REPLY_OBJECT_RE.test(right.replace(R_REPLY_VERB_RE, ''))) continue;
    // A polite / modal lead carries an ask unless the right window is a mention,
    // a question or a descriptive noun; an adverbial or empty lead needs a tail.
    // "... 中文 — this padded request": a dash closes the request clause (round 19b tail).
    // "用中文 — 谢谢" / "用中文 - 谢谢": a dash closes the request clause (conductor round 22).
    const dashTail = R_TAIL_RE.test(right.replace(/^\s*[—–－-]\s*/, '')) && right !== right.replace(/^\s*[—–－-]\s*/, '');
    const tail = R_REPLY_VERB_RE.test(right) || R_LIST_RE.test(right) || R_TAIL_RE.test(right) || descriptive || R_DASH_TAIL_RE.test(right) || dashTail;
    const latinLead = LATIN_PRE_LEAD_RE.test(base);
    // "说日语" / "请说日语": a speaking verb directly before a non-Chinese name, closing
    // the clause, is the ask itself — not reported speech (round 8).
    const speakAsk = (right === '' || R_TAIL_RE.test(right))
      && /^(?:请|麻烦|好的|能否|可以|能不能|我想|我想要|我需要|要|会|能)?\s*(?:说|讲)\s*$/u.test(base);
    if (!tail && !(polite || latinLead) && !speakAsk) continue;
    // --- left window: what precedes decides.
    // "The doc notes that many users use 中文": a bare 'use' lead after a says-verb is reported speech.
    // "...请用中文": a reported request keeps its say-verb once the polite lead is removed.
    const reportBase = base.replace(HAN_STRONG_LEAD_RE, '').replace(TRAILING_SEP_RE, '');
    const aboutGoverned = LATIN_ABOUT_GOVERN_RE.test(base.trim());
    const modalWriteLead = LATIN_MODAL_WRITE_LEAD_RE.test(base) || LATIN_DIRECT_ASK_LEAD_RE.test(base) || LATIN_CONJ_ASK_LEAD_RE.test(base) || (!aboutGoverned && LATIN_DIRECT_ASK_WIDE_RE.test(base));
    const saysBase = modalWriteLead ? base.replace(/\b(?:reply|answer|respond|write|speak|say|explain|talk|chat|continue)\s*$/i, '') : base;
    const saysReport = modalWriteLead ? reportBase.replace(/\b(?:reply|answer|respond|write|speak|say|explain|talk|chat|continue)\s*$/i, '') : reportBase;
    if (aboutGoverned) continue;
    if (!speakAsk && (SAYS_BEFORE_RE.test(saysBase) || SAYS_BEFORE_RE.test(saysReport) || LANG_REPORTED_RE.test(reportBase)
      // "...mentions 用中文 but please 用中文": only the lead after the last contrast word is reported speech.
      || LATIN_SAYS_ANY_RE.test(((seg: string) => modalWriteLead ? seg.replace(/\b(?:reply|answer|respond|write|speak|say|explain|talk|chat|continue)(?:\s+(?:it|this|that|to\s+me|to\s+us))?(?:\s+in)?\s*$/i, '') : seg)((/[^\n]*$/.exec(base.split(/\b(?:but|however|instead)\b/i).pop() ?? '') ?? [''])[0])) || QUESTION_BEFORE_RE.test(base))) continue;
    if (/(?:会|懂|学过|正在学)\s*(?:说|讲|写)?\s*$/u.test(base) && !/(?:能不能|会不会|行不行|可不可以|能否)/u.test(base) && R_TAIL_RE.test(right)) continue;
    if ((base.trim() === '' || polite || HAN_WEAK_LEAD_RE.test(base) || latinLead || (tag === 'other' && LATIN_DO_YOU_SPEAK_RE.test(clause))
      || /[\u3400-\u9fff][\s”’」』）)]*$/u.test(base) || /(?:ＯＫ|ｏｋ|👍|👌|🙏)\s*$/u.test(base)) && !(tag === 'other' && LATIN_ARTICLE_BEFORE_RE.test(base) && !LATIN_PRODUCE_LEAD_RE.test(base))) { out.askName = langKey(m[0]); out.ask = tag === 'zh' ? 'zhAsk' : 'otherAsk'; }
  }
  // "用中文或英文都行": both are permitted, so the clause makes no ask.
  if (out.ok && !out.limited) out.ask = null;
  return out;
}

/**
 * 028bb2b2 review round 9: classify a human turn's explicit reply-language ask.
 * - 'nonHan': the turn asks for a reply in a language other than Chinese.
 * - 'han': the turn asks for Chinese, negates a non-Han language ("Don't reply in
 *   English" — defect 3), or names two languages as equally fine ("用英文 or
 *   中文 both fine" — defect 5: no English-only preference).
 * - null: no language ask. Quoted spans are ignored first; negation is checked
 *   BEFORE the request forms. Over-matching on the Latin side only withholds an
 *   exemption, never a detection.
 *
 * Round 10 (defect 1): a turn is classified CLAUSE BY CLAUSE and the LAST clause
 * carrying an ask wins, so a negation does not swallow a later affirmative
 * request ("Do not answer in English. Answer in Japanese"). A negation that
 * covers Chinese too ("Don't reply in English or Chinese") leaves no Chinese
 * preference and reads as nonHan.
 *
 * Round 11 (conductor finding 3): a negated clause naming only non-Chinese
 * languages keeps an affirmative ask made EARLIER IN THE SAME TURN ("Answer in
 * Japanese. Don't answer in English." — ruling English out does not ask for
 * Chinese); with nothing affirmative before it, it still clears the preference.
 * A clause that explicitly ACCEPTS Chinese ("Actually Chinese is fine") is a
 * 'chineseOk' clause — it clears a non-Han preference and the reply to that
 * turn is not drift; merely naming Chinese ("What does this Chinese text
 * mean?") is not. ";" is a clause boundary.
 */
/** Round 12 (conductor finding 4): "中文也可以" / "中文就行" permit a Chinese reply. */
/** Round 12 (conductor finding 1): "Chinese is not fine" is not permission. */
const LATIN_NOT_OK_PREFIX_RE = /\b(?:not|never|no|isn['’]?t|aren['’]?t|don['’]?t|doesn['’]?t|won['’]?t|can['’]?t)\b[^.;!?,]{0,15}$/i;
/** The negation may sit INSIDE the span ("Chinese is not fine"). */
const LATIN_NOT_WORD_RE = /\b(?:not|never|isn['’]?t|aren['’]?t|don['’]?t|doesn['’]?t|won['’]?t|can['’]?t)\b/i;
const LATIN_CHINESE_NAME_RE = /\b(?:chinese|mandarin|cantonese)\b/i;
const LATIN_CHINESE_OK_RE = /\b(?:chinese|mandarin|cantonese)\b[^.!?,;\n]{0,30}?\b(?:fine|ok(?:ay)?|good|great|works|acceptable|alright)\b|\b(?:fine|ok(?:ay)?|happy)\s+with\s+(?:chinese|mandarin|cantonese)\b/i;
/**
 * Round 13 (conductor finding 1): a permission LIMITED to a scope ("Chinese is
 * fine, but not for the code blocks", "Chinese is fine for quoted terms only")
 * does not clear the general ask. The limiter may follow in the same clause or
 * in a continuation clause of the same sentence.
 */
const LATIN_OK_LIMIT_RE = /\b(?:only|except(?:\s+for)?|apart\s+from|aside\s+from|but\s+not|not\s+for|just\s+for|when\s+(?:it|they)\s+(?:is|are)|unless)\b|\bfor\s+(?:the\s+)?(?:quoted?|quotes?|code|examples?|names?|terms?|titles?|comments?|translations?|citations?|references?|identifiers?|variable|function|jargon|technical\b[^,.]{0,30})/i;
type ReplyLanguageAsk = 'nonHan' | 'han' | 'chineseOk' | null;
/** What one clause established, for the turn-level resolution. */
type ClauseReading = { value: ReplyLanguageAsk; askLang: string | null; negLang: string | null; limited: boolean };
function replyLanguageAskClause(clause: string, earlierAskLang: string | null, sentenceTail = ''): ClauseReading {
  const none: ClauseReading = { value: null, askLang: null, negLang: null, limited: false };
  // Reported speech or a question about someone else is never the user's ask
  // ("He asked me to reply in English", "Why did you use English?").
  // Reported speech is decided before any ask test, even when the clause says please.
  if ((LATIN_REPORTED_RE.test(clause) || LATIN_FIRST_PERSON_REPORT_RE.test(clause) || (LATIN_THIRD_PARTY_RE.test(clause.trim()) && !LATIN_DO_YOU_SPEAK_RE.test(clause)) || (LATIN_ABILITY_RE.test(clause) && !LATIN_ASK_LEAD_ANCHOR_RE.test(clause) && !latinRequestAfterAbility(clause)) || LATIN_STATEMENT_RE.test(clause) || LATIN_ABILITY_REPLY_STATEMENT_RE.test(clause) || (LATIN_ACTION_STATEMENT_RE.test(clause) && !latinRequestAfterStatement(clause)))) return none;
  // A negated report is neither an ask nor a refusal of the named language.
  if (LATIN_NEGATED_REPORT_RE.test(clause)) return none;
  const namePlease = LATIN_NAME_PLEASE_RE.exec(clause);
  if (namePlease) return { ...none, value: LATIN_CHINESE_NAME_RE.test(namePlease[0]) ? 'han' : 'nonHan', askLang: langKey(namePlease[0]) };
  let readings = langReadings(clause, sentenceTail);
  // A Latin negation naming a non-Chinese language ("Don't reply in English").
  // The language must be what is refused, not the object of an ability statement
  // ("I don't understand French" is content, not a French refusal — round 25).
  const latinLang = LATIN_ANY_LANG_RE.exec(clause);
  const latinNegLead = latinLang ? clause.slice(0, latinLang.index).replace(TRAILING_SEP_RE, '') : '';
  if (latinLang && !ABILITY_OBJECT_LEFT_RE.test(latinNegLead) && LATIN_NEGATION_RE.test(clause.slice(Math.max(0, latinLang.index - 40), latinLang.index))) {
    if (LATIN_CHINESE_NAME_RE.test(clause)) return { ...none, value: 'nonHan', negLang: 'l0' };
    return { ...none, value: earlierAskLang && !isZhLangName(earlierAskLang) ? 'nonHan' : 'han', negLang: langKey(latinLang[0]) };
  }
  let latinName = LATIN_ANY_LANG_RE.exec(clause);
  const latinAskLang: string | null = latinName ? latinName[0] : null;
  // Round 32: a request ABOUT the phrase is no ask on the Latin fast path either
  // ("Could you ask him to write in French?", "Please confirm that the reply was in German.").
  // Round 34: the complement guard runs for Han names too (LATIN_ANY_LANG_RE is Latin-only).
  // Round 35: exempt only the complement span; a reply-language ask joined to the statement
  // ("…answered in English and answer in English") is evaluated on the remainder.
  const aboutComplement = LATIN_ABOUT_COMPLEMENT_RE.exec(clause);
  if (aboutComplement) {
    const remainder = (clause.slice(0, aboutComplement.index) + ' ' + clause.slice(aboutComplement.index + aboutComplement[0].length)).replace(/\s+/g, ' ').trim();
    if (ONLY_FILLER_RE.test(remainder)) return none;
    clause = remainder;
    latinName = LATIN_ANY_LANG_RE.exec(clause);
    // Round 36: a joined Han ask must not inherit the statement's says-verb ("note that …").
    readings = langReadings(clause, sentenceTail);
  }
  if (latinName && LATIN_ABOUT_GOVERN_RE.test(clause.slice(0, latinName.index))) return none;
  const nonHan = isLanguageRepairRequest(clause)
    || LATIN_BARE_ENGLISH_RE.test(clause)
    || LATIN_REPLY_IN_LANG_RE.test(clause)
    || LATIN_REPLY_IN_LANG_RE.test(parensOpened(clause))
    || LATIN_LANG_MODIFIED_REQUEST_NOUN_RE.test(clause)
    || LATIN_TRANSLATE_INTO_RE.test(clause)
    || LATIN_DO_YOU_SPEAK_RE.test(clause)
    || readings.ask === 'otherAsk';
  // Two languages named as equally fine ("用英文 or 中文") leave no English-only preference.
  const han = readings.ask === 'zhAsk'
    || (nonHan && EITHER_OR_RE.test(clause) && (HAN_CHINESE_NAME_RE.test(clause) || LATIN_CHINESE_NAME_RE.test(clause)));
  // Resolution: the last affirmative ask wins; a negation only rules a language out.
  if (readings.ask) return { ...none, value: han ? 'han' : 'nonHan', askLang: readings.askName };
  if (readings.neg === 'zhNeg') return { ...none, value: 'nonHan', negLang: readings.negName };
  // Ruling a non-Han language out asks for Chinese; an affirmative ask in the same
  // clause would have returned above, so the affirmative detectors add nothing.
  // An affirmative ask EARLIER IN THE SAME SENTENCE for another language survives
  // ("Answer in Japanese and 回答时不要用英文") unless it was for the ruled-out language itself.
  if (readings.neg === 'otherNeg') return { ...none, value: earlierAskLang && !isZhLangName(earlierAskLang) ? 'nonHan' : 'han', negLang: readings.negName };
  const latinOk = LATIN_CHINESE_OK_RE.exec(clause);
  if (latinOk && !LATIN_NOT_OK_PREFIX_RE.test(clause.slice(Math.max(0, latinOk.index - 30), latinOk.index))
    && !LATIN_NOT_WORD_RE.test(latinOk[0])
    && !LATIN_OK_LIMIT_RE.test(`${clause.slice(latinOk.index + latinOk[0].length)} ${sentenceTail}`)) return { ...none, value: 'chineseOk', askLang: 'l0' };
  if (readings.ok) return { ...none, value: 'chineseOk', askLang: 'l0', limited: readings.limited };
  // A Latin-only ask ("Reply in Japanese", "Answer in English").
  if (han) return { ...none, value: 'han', askLang: 'l0' };
  if (nonHan) return { ...none, value: 'nonHan', askLang: latinAskLang ? langKey(latinAskLang) : null };
  return none;
}
const unquoted = stripQuotedSpans;
export function replyLanguageAsk(content: string): ReplyLanguageAsk {
  let last: ReplyLanguageAsk = null;
  let lastAskLang: string | null = null;
  let askInSentence = false;
  // A sentence keeps its clause continuations visible, so a limited permission
  // can see "Chinese is fine, but not for the code blocks".
  for (const sentence of unquoted(blankVerbParens(content)).split(/(?<=[.!?\n。！？])\s*/)) {
    let cursor = 0;
    // "他说，请用英文": a clause opened by a report verb reports the next clause too.
    // A report lead never crosses a sentence end: "他说。请用英文回答" is a direct ask.
    let reportedLead = false;
    // Round 19 (reviewer F4): a conjunction opens a new clause, so an affirmative
    // ask survives a negation that follows it.
    for (const clause of sentence.split(/(?<=[,;，；])\s*|(?=同时|并且|而且)|(?=\s*\b(?:and|then|but)\s+(?:请|不|别|禁|勿|\bplease))|(?<=\p{Script=Han})\s+(?=\p{Script=Han})/u)) {
      const start = sentence.indexOf(clause, cursor);
      cursor = start + clause.length;
      const reported = reportedLead;
      // the clause split keeps its separator ("他说，"), so test without it. Only a
      // comma or colon keeps the same reported clause; a period or exclamation ends it.
      // "请用中文他说，请用英文": a report verb that merely CLOSES a clause opened by a
      // direct ask reports nothing that follows (round 23, lane bbdd1de3).
      const strippedClause = clause.replace(/[\s:：，,]+$/u, '');
      reportedLead = SAYS_BEFORE_RE.test(strippedClause) && !HAN_ASK_HINT_RE.test(strippedClause.replace(SAYS_BEFORE_RE, ''));
      if (reported && !/^\s*\p{Script=Latin}/u.test(clause)) continue;
      // A bounded tail keeps long sentences linear (every clause rescanned the rest).
      const reading = // A bounded tail keeps long sentences linear (every clause rescanned the rest).
      replyLanguageAskClause(clause, lastAskLang, sentence.slice(cursor, cursor + 400));
      // A negation cancels an earlier ask for the same language ("Answer in English and 不要用英文");
      // a scoped permission never overrides an ask.
      if (reading.negLang && reading.negLang === lastAskLang && askInSentence) {
        last = reading.negLang === 'l0' ? 'nonHan' : 'han';
        lastAskLang = null;
        continue;
      }
      if (reading.value && !(reading.limited && last)) { last = reading.value; lastAskLang = reading.askLang; askInSentence = true; }
    }
    // The same-language cancellation is scoped to one sentence; an ask in an
    // EARLIER sentence survives any negation (round-11 ruling).
    askInSentence = false;
  }
  return last;
}

/**
 * 028bb2b2: a human message whose letters are ALL Han (whitespace and short
 * punctuation aside), at most 24 chars, Han-majority.
 */
function isHanMajorityShortMessage(text: string): boolean {
  const chars = [...text.replace(/\s+/g, '')];
  if (!chars.length || chars.length > 24) return false;
  let han = 0;
  for (const ch of chars) {
    if (/\p{Script=Han}/u.test(ch) && /[\p{L}\p{N}]/u.test(ch)) { han += 1; continue; }
    if (HAN_SHORT_PUNCT_RE.test(ch)) continue;
    // Any other code point (other-script letter, digit, emoji, symbol, radical,
    // unit) ⇒ not a pure-Han message ⇒ keep strict base detection.
    return false;
  }
  return han > 0 && han * 2 >= chars.length;
}
/**
 * 1573736b (2026-12-07): strip brief parenthetical/quoted CJK glosses before the
 * CJK-drift test. A non-CJK speaker quoting a Chinese word or short phrase in
 * parens — "(机器学习)" or "（深度学习）" — is normal multilingual practice, not
 * language drift. Only spans ≤ 40 chars total that contain at least one CJK char
 * are stripped; a long parenthetical CJK passage IS genuine drift and stays.
 * ACCEPTED RESIDUAL: a fully-CJK reply ≤ 40 chars total wrapped in delimiters
 * also goes silent — drift that short inside delimiters is indistinguishable
 * from a parenthetical gloss. Undelimited CJK and > 40-char delimited CJK
 * stay detected (pinned in the DETECTOR-RECALL REPLAY tests).
 */
function stripCjkGlosses(text: string): string {
  // Paired delimiters only — no bare apostrophes: English contractions like
  // "don't"/"can't" would pair accidentally and swallow undelimited CJK drift.
  // Stripped spans are replaced with a space so adjacent CJK fragments cannot
  // join into a false ≥4-char run.
  return text.replace(
    /\([\s\S]{0,38}?\)|（[\s\S]{0,38}?）|「[\s\S]{0,38}?」|『[\s\S]{0,38}?』|"[\s\S]{0,38}?"|\u201C[\s\S]{0,38}?\u201D|\u2018[\s\S]{0,38}?\u2019/g,
    (span) => (/[\u4e00-\u9fff]/.test(span) ? ' ' : span),
  );
}
/**
 * CALIBRATION 2026-12-06 (ticket 7874ccea, shape-only prod audit of chat e6f24698):
 * the bare prepositional alternative `en fran[çc]ais` fired on CONTENT SPEC, not a
 * repair request — a French-fluent FIRST-message Roblox brief asked to "afficher des
 * `print` de progression clairs en français" (the deliverable's own output language)
 * while every Digby reply in the chat was entirely French (137 French vs 1 English
 * function words): no mismatch existed. Split the vocabulary: the unambiguous
 * imperative/complaint alternatives always count (now covering BOTH registers —
 * tu AND vous forms of répondre/parler, either target language, plus English
 * code-switch verbs "answer/respond/write en français" — review fold for the
 * polite-complaint recall class); bare "en français" counts only when the message
 * is NOT itself French-fluent prose (a code-switch request, e.g. "answer en
 * français", or a bare short request like "En français s'il vous plaît" — politeness
 * formulas never count toward fluency); bare "in english" keeps counting inside
 * English prose on purpose — the founding 2026-11-30 incident ("Can you explain
 * that all in English again please") IS a short English complaint. The FIRST-message
 * English spec shape is handled by the no-prior-reply rule in classifyUxFriction;
 * mid-chat English spec ("keep the comments in english") is an accepted residual —
 * suppressing it would cost the image-language mismatch complaint class, whose shape it shares.
 */
const LANGUAGE_REPAIR_STRONG_RE = /\b(?:english again|speak english|reply in english|(?:answer|respond|write)\s+en\s+fran[çc]ais|(?:r[ée]pond(?:re|s|ez)|parl(?:er|e|es|ez))\s+(?:en\s+)?(?:fran[çc]ais|anglais))\b/i;
const LANGUAGE_REPAIR_BARE_ENGLISH_RE = /\bin english\b/i;
const LANGUAGE_REPAIR_BARE_FRENCH_RE = /\ben fran[çc]ais\b/i;
/**
 * French function words for the 7874ccea spec-prose gate: ≥2 DISTINCT hits means
 * the message itself is French-fluent prose, in which "en français" is ordinary
 * French ("in French") — content spec, not a request that Digby change its reply
 * language. Common English words that are ALSO French (son, ton, sans, la, ma) are
 * deliberately EXCLUDED (review fold: two of them stacking — "sans the intro, for
 * my son" — used to flip English prose to "French-fluent").
 */
const FRENCH_FUNCTION_WORDS = new Set([
  'le', 'les', 'des', 'du', 'une', 'un', 'dans', 'pour', 'avec', 'sur',
  'est', 'sont', 'être', 'était', 'pas', 'que', 'qui', 'et', 'ou', 'ne', 'au',
  'aux', 'ce', 'cet', 'cette', 'ces', 'mon', 'mes', 'ta', 'tes',
  'sa', 'ses', 'leur', 'leurs', 'je', 'tu', 'il', 'elle', 'nous',
  'vous', 'ils', 'elles', 'mais', 'donc', 'aussi', 'très', 'bien', 'tout',
  'tous', 'rien', 'comme', 'chez', 'sous', 'entre', 'vers', 'ici',
]);
const USER_REPAIR_RE = /\b(?:where is it|where did it go|why do you keep|why did you ask|why do you ask to finish|why (?:the hell |on earth )?(?:can'?t|won'?t|don'?t) you|can'?t see (?:it|the)|doesn'?t work|didn'?t work|not working|still broken|still wrong|not good enough|nothing happened|try again|you didn'?t|you missed|you ignored|that'?s not what i|not what i asked|what the hell|wtf)\b/i;
/**
 * The whole-handoff / time-limit boilerplate family, matched on its STABLE OPENING WORDS across every copy
 * generation (the 2026-11-24..29 generation "This needs lookups that are taking longer…", the warmed handoff
 * rewrite "This is taking a bit longer to look up…", and every "This (reply|quick take) hit its chat time limit"
 * closing line). Widened onto the current generation and kept generation-proof:
 * ux-friction-sensor.test.ts pins the LIVE exported copy of the family (chat-agent/foreground-budget.ts, incl.
 * wholeHandoffLine's dynamic output) against this regex, so a future copy rewrite that drifts the copy off the
 * regex fails in CI instead of silently blinding the sensor when copy evolves.
 * RESEARCH_HANDOFF_LINE is deliberately OUT: a research quick take carries real content before its closing
 * line, so it never starts a message. A message STARTING with the boilerplate is the empty case; a real streamed
 * answer carries its closing line at the END, where the ^ anchor never matches.
 */
const SPILLOVER_BOILERPLATE_RE = /^(?:This reply hit its chat time limit|This quick take hit its chat time limit|This needs lookups that are taking longer than a quick reply allows|This is taking a bit longer to look up|Cette réponse a atteint sa limite de temps en direct|Cet aperçu rapide a atteint sa limite de temps en direct|La recherche prend un peu plus de temps que prévu)/i;
const RAW_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const TOOL_JARGON_RE = /\breturned\s+ok\s*:\s*true\b|"ok"\s*:\s*true\b|\bACTIONS TAKEN \(harness\):/i;
/**
 * ChatCodingState.project.repoProvider values that mean a repo-backed
 * ENGINEERING workspace (a remote clone, or Digby-owned local git). 'blank' and
 * null are the repo-less net-new-build shapes a user's plain-chat sub-session
 * lands in (ticket fe572232 scoping — see UxSlowCodingScope).
 */
const REPO_BACKED_PROVIDERS: ReadonlySet<string> = new Set(['github', 'git', 'local']);
const SUPERVISOR_HUMAN_REPLY_WINDOW_MS = 20 * 60 * 1000;

/**
 * Markdown link/image DESTINATION URLs (ticket fe572232 calibration, 2026-12-01):
 * `](/api/digby/generated-files/<uuid>/download)`, `](/api/digby/files/<uuid>/inline)`,
 * `[label](https://…/<uuid>)` and reference definitions `[ref]: /url` are NEVER
 * rendered as raw text — the user sees only the clickable label — so a UUID that
 * appears only inside a destination is not user-visible clutter. The 24h audit
 * (shape-only audit): 15 of 19 reply_clutter_drift hits were exactly this
 * shape (normal generated-file deliveries); the 3 genuine prose UUID leaks stay
 * detected below (the UXC-1 supervisor ops-log class became trailing-chrome
 * silence in the 2026-12-09 UXC-1 calibration — see the header). Link/image LABELS are
 * kept, so a bare UUID in visible link text still fires.
 *
 * M3 (review, sub-session 07dcbaae): both patterns match only CommonMark-VALID
 * constructs. A destination may not contain raw spaces, and a reference
 * definition must consume the WHOLE line — so prose like `arr[0](choose <uuid>
 * wisely)` or `[1]: <uuid> is the ticket id` (INVALID markdown that renders as
 * literal text) is NOT stripped and its UUID stays strictly detected.
 */
const MARKDOWN_LINK_DEST_RE = /\]\([ \t]*(?:<[^>\n]*>|[^)\s]+)[ \t]*(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))?[ \t]*\)/g; // ](url "title") — inline links AND images ![alt](url)
const MARKDOWN_REF_DEF_RE = /^[ \t]*(\[[^\]\n]+\])[ \t]*:[ \t]*(?:<[^>\n]*>|[^ \t\n]+)[ \t]*(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))?[ \t]*$/gm; // [ref]: url — reference definitions (whole line)

/** Remove markdown link/image destinations and reference-definition URLs from
 * already code-stripped text, leaving visible labels (ticket fe572232). */
// Ticket 1359736d: BARE URLs (`https://…/Tender/Detail/<uuid>`) are autolinked by
// the renderer — the user sees a clickable link, never the raw hex. The 12-16
// deep-research continuation hit was exactly this (Pickering / King / Ontario
// Job Grant tender URLs) and no UUID was user-visible. Parity with the
// persist-boundary scrub (chat-voice.ts BARE_URL_SCAN_RE), which already
// protects bare URLs.
// A URL that is itself a link LABEL (`[https://…/<uuid>](dest)`) stays visible text
// (review F4) — a `[` directly before it protects it.
const BARE_URL_TARGET_RE = /(?<!\[)\bhttps?:\/\/[^\s<>"')\]]+/gi;

function stripMarkdownLinkTargets(text: string): string {
  return text
    .replace(MARKDOWN_LINK_DEST_RE, ']()')
    .replace(MARKDOWN_REF_DEF_RE, '$1:')
    .replace(BARE_URL_TARGET_RE, '');
}

/** Scrub PII/tokens from short diagnostic snippets so alerts never leak user secrets or emails. Pure. */
export function scrubUxSnippet(text: string | null | undefined, maxLen = 90): string {
  return String(text ?? '')
    .replace(/\b\S+@\S+\.\S+\b/g, '<email>')
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '<id>')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '<tok>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function isMachineOriginMessage(m: UxScanMessageRow): boolean {
  const meta = (m.metadata && typeof m.metadata === 'object') ? (m.metadata as Record<string, unknown>) : {};
  const origin = meta.origin ?? meta.triggerKind ?? meta.source ?? null;
  if (origin === 'schedule' || origin === 'hook' || origin === 'webhook' || origin === 'machine' || origin === 'agent') return true;
  if (meta.scheduled === true || meta.harness === true) return true;
  return MACHINE_USER_PREFIX_RE.test(String(m.content ?? '').trim());
}

/**
 * Ticket aad26d80 — internal harness chrome / background-harness assistant rows.
 * PARITY WITH THE RENDERING SEAMS, never a hand-copy of them: both user-visible
 * surfaces already classify these rows as hidden (never rendered as the
 * assistant's reply), so counting them as USER-visible reply clutter is a false
 * positive:
 *   - backend/src/modules/digby/view/minimal-view.ts isBackgroundHarnessAssistant
 *     (kinds/origins + the three [BACKGROUND * prefixes) hides them
 *     UNCONDITIONALLY — never render raw JSON plumbing to a minimal viewer,
 *     even when they land right after a human turn;
 *   - frontend/lib/machine-turn-grouping.ts ASSISTANT_CHROME_PREFIXES folds
 *     them as chrome into machine-turn accordions.
 * Live shape (24h production audit, scripts/framework-audit/audit-aad26d80-uxshapes.js,
 * 2026-12-01): late wait_for_chat results carry metadata
 * { kind: 'background_tool_result', origin: 'background_tool' } (stamped by
 * coding/agent.ts postBackgroundReportMessage) and trip BOTH RAW_UUID_RE (the
 * JSON body's chatId) and TOOL_JARGON_RE (its ok:true arm) — 6 of the 30
 * reply_clutter_drift hits in the filing window, none visible to a human.
 * Legacy rows with no metadata fall to the prefix match (the minimal-view
 * precedent: '[BACKGROUND TOOL RESULT — wait_for_chat (id att_legacy)…]').
 */
const ASSISTANT_CHROME_PREFIXES: readonly string[] = [
  '[ACTION VERIFIER',
  '[HARNESS EVIDENCE GUARD',
  '[BACKGROUND TOOL RESULT',
  '[BACKGROUND WORKER REPORT',
  '[BACKGROUND WORKER STARTED',
  // minimal-view hides [Owner inbox] notes as chrome AND the main-UI grouping
  // folds them as 'assistant-machine' (machine-turn-grouping.ts) — both seams
  // hide them. (Review M1 subset: the schedule pause/resume emoji prefixes and
  // the schedule_notice origin are deliberately NOT here — the main transcript
  // renders those rows, so the sensor keeps detecting them.)
  '[Owner inbox]',
];
/** Owner-inbox chrome: minimal-view ASSISTANT_CHROME_PREFIXES + frontend isOwnerInboxRow agree on origin 'owner-inbox'. */
const ASSISTANT_CHROME_ORIGINS: ReadonlySet<string> = new Set(['owner-inbox']);
const BACKGROUND_HARNESS_KINDS: ReadonlySet<string> = new Set(['background_tool_result', 'background_worker_report']);
const BACKGROUND_HARNESS_ORIGINS: ReadonlySet<string> = new Set(['background_tool', 'background_worker']);
/** minimal-view.ts OWNER_FACING_KINDS/ORIGINS parity: assistant rows written FOR the person (delivered content). */
const OWNER_FACING_ASSISTANT_KINDS: ReadonlySet<string> = new Set([
  'owner_briefing', 'owner_digest', 'deliverable_handoff', 'continuation_result', 'project_status', 'session_status',
  'proactive_pass', 'finding_context', 'meeting_transcript', 'meeting_summary', 'meeting_notice', 'meeting_answer',
]);
const OWNER_FACING_ASSISTANT_ORIGINS: ReadonlySet<string> = new Set(['deliverable_handoff', 'project_status', 'session_status']);

/**
 * Ticket aad26d80: is this assistant row internal harness chrome that no
 * user-visible surface ever renders (background tool results / worker reports /
 * verifier + evidence-guard notices)? True means it is never a 'human reply'
 * for the UX friction checks. Exported so the replay tests can pin it directly.
 */
export function isHiddenHarnessAssistantRow(m: UxScanMessageRow): boolean {
  const meta = (m.metadata && typeof m.metadata === 'object') ? (m.metadata as Record<string, unknown>) : {};
  if (BACKGROUND_HARNESS_KINDS.has(String(meta.kind ?? ''))
    || BACKGROUND_HARNESS_ORIGINS.has(String(meta.origin ?? ''))
    || ASSISTANT_CHROME_ORIGINS.has(String(meta.origin ?? ''))) return true;
  const c = String(m.content ?? '').trimStart();
  return ASSISTANT_CHROME_PREFIXES.some((p) => c.startsWith(p));
}

/**
 * Ticket aad26d80: is this assistant row DELIVERED CONTENT the owner asked for
 * (an owner-armed digest, a continuation finishing the person's own ask, a
 * deliverable handoff…)? minimal-view keeps such rows visible even inside
 * machine turns, so the sensor keeps detecting clutter in them.
 */
export function isOwnerFacingAssistantRow(m: UxScanMessageRow): boolean {
  const meta = (m.metadata && typeof m.metadata === 'object') ? (m.metadata as Record<string, unknown>) : {};
  if (OWNER_FACING_ASSISTANT_KINDS.has(String(meta.kind ?? '')) || OWNER_FACING_ASSISTANT_ORIGINS.has(String(meta.origin ?? ''))) return true;
  return meta.ownerAskReply === true;
}

/**
 * Ticket aad26d80 (review finding B1): does this machine-origin USER row open a
 * turn whose reply is DELIVERED CONTENT the person is waiting on? minimal-view
 * keeps such a turn's replies visible via TURN-LEVEL signals on the wake row —
 * wakeIsOwnerFacing (childResult / scheduleOwnerArmed / ownerAskReply) plus the
 * AGT-2 inbound ([INBOUND ref=…]) and SUP-4 meeting ([MEETING ref=…]) frames on
 * webhook-origin rows — because the assistant reply row itself inherits only
 * the turn's origin, never these flags. Keying the row alone (review B1) would
 * skip genuinely user-visible replies: a sub-session's result report, the
 * answer a person got back on Slack/iMessage/email, a meeting answer. The
 * frontend mounts owner-armed and child-result groups EXPANDED.
 */
export function isOwnerFacingMachineWake(m: UxScanMessageRow): boolean {
  const meta = (m.metadata && typeof m.metadata === 'object') ? (m.metadata as Record<string, unknown>) : {};
  if (meta.childResult === true || meta.scheduleOwnerArmed === true || meta.ownerAskReply === true) return true;
  if (meta.origin === 'webhook') {
    const frame = typeof meta.machineMessage === 'string' ? meta.machineMessage : String(m.content ?? '');
    return frame.includes('[INBOUND ref=') || frame.includes('[MEETING ref=');
  }
  return false;
}

function isoShort(d: Date | string): string {
  const dt = d instanceof Date ? d : new Date(d);
  return Number.isFinite(dt.getTime()) ? dt.toISOString().slice(5, 16) : '';
}

/**
 * 7874ccea: true when the text reads as French-fluent prose (≥2 distinct French
 * function words). Short code-switch messages ("answer en français") never qualify,
 * and politeness formulas ("s'il vous plaît") never count toward fluency — they ride
 * inside code-switch requests ("Please answer en français s'il vous plaît").
 */
const FRENCH_POLITENESS_RE = /\bs['’]il\s+(?:vous|te)\s+pla[ïîi]t\b/gi;
function isFrenchFluentProse(text: string): boolean {
  const cleaned = text.replace(FRENCH_POLITENESS_RE, ' ');
  const words = cleaned.toLowerCase().match(/[a-zà-ÿœæ]+/g) ?? [];
  const hits = new Set<string>();
  for (const w of words) if (FRENCH_FUNCTION_WORDS.has(w)) hits.add(w);
  return hits.size >= 2;
}

/**
 * 7874ccea: does this user message REQUEST that Digby change its reply language?
 * Strong imperatives/complaints always (tu AND vous registers, either target
 * language, English code-switch verbs); bare "en français" only outside French
 * prose (inside it, the phrase is content spec); bare "in english" always (the
 * founding image-language mismatch complaint shape is short English prose).
 */
function isLanguageRepairRequest(content: string): boolean {
  if (LANGUAGE_REPAIR_STRONG_RE.test(content)) return true;
  if (LANGUAGE_REPAIR_BARE_FRENCH_RE.test(content) && !isFrenchFluentProse(content)) return true;
  return LANGUAGE_REPAIR_BARE_ENGLISH_RE.test(content);
}

/**
 * Pure UX friction classifier across real human conversations, message_feedback
 * thumbs-down rows, and slow user-facing child coding sessions.
 */
export function classifyUxFriction(input: {
  windowHours: number;
  messages: readonly UxScanMessageRow[];
  thumbsDown: readonly UxScanFeedbackRow[];
  slowCoding?: readonly UxScanSlowCodingRow[];
  chatLatencies?: readonly UxScanChatLatencyRow[];
  toolReceipts?: readonly UxScanToolReceiptRow[];
  /** Per-chat guard-strike slip counts. The DB reader (scanUxFriction) scopes
 * these to NON-CODING plain chats and excludes observe-only rows (0759484b) —
 * direct callers own the same contract. */
  guardStrikes?: Readonly<Record<string, number>>;
  /** Chat IDs that are Fleet/Project Supervisors — only human-prompted replies are scanned for UI clutter (never machine wakes). */
  supervisorChatIds?: ReadonlySet<string> | readonly string[];
  thresholds?: UxScanThresholds;
}): UxFrictionSummary {
  const t = input.thresholds ?? {};
  const rawHtmlMin = t.rawHtmlMinHits ?? UX_RAW_HTML_MIN_HITS;
  const langMin = t.languageMismatchMinHits ?? UX_LANGUAGE_MISMATCH_MIN_HITS;
  const repairMinChats = t.repairMinChats ?? UX_REPAIR_MIN_CHATS;
  const spilloverMinHits = t.spilloverMinHits ?? UX_SPILLOVER_MIN_HITS;
  const spilloverMinChats = t.spilloverMinChats ?? UX_SPILLOVER_MIN_CHATS;
  const slowSec = t.slowCodingSec ?? UX_SLOW_CODING_SEC;
  const verySlowSec = t.slowCodingVerySlowSec ?? UX_SLOW_CODING_VERY_SLOW_SEC;
  const slowMin = t.slowCodingMinSessions ?? UX_SLOW_CODING_MIN_SESSIONS;
  const slowChatOutlierMs = t.slowChatOutlierMs ?? UX_SLOW_CHAT_OUTLIER_MS;
  const slowChatSevereMs = t.slowChatSevereMs ?? UX_SLOW_CHAT_SEVERE_MS;
  const slowChatMin = (t.slowChatMinSessions ?? UX_SLOW_CHAT_MIN_SESSIONS) * Math.max(1, Math.ceil(input.windowHours / 24));
  const slowChatWebMedianMs = t.slowChatWebMedianMs ?? UX_SLOW_CHAT_WEB_MEDIAN_MS;
  const slowChatWebMinSamples = t.slowChatWebMinSamples ?? UX_SLOW_CHAT_WEB_MIN_SAMPLES;
  const quickStarveMinSamples = t.quickStarvationMinSamples ?? UX_QUICK_STARVATION_MIN_SAMPLES;
  const quickStarveMaxRate = t.quickStarvationMaxRanRate ?? UX_QUICK_STARVATION_MAX_RAN_RATE;
  // 410a1eaa window calibration (2026-12-21): the conversation_thrash arms are
  // 24h-calibrated ABSOLUTE counts (every calibration replay in the suite runs
  // windowHours: 24), but scanUxFriction runs over longer windows — the daily
  // fleet-evolution synthesis calls it over 72h (fleet-evolution.service.ts)
  // and productHealth over the caller's `hours`. Applying the 24h bar unchanged
  // to a 72h scan made the arms ~3x over-sensitive: chat 410a1eaa (27 human
  // turns, 116 receipts over 47h, 3 non-staged fails across 2 tools, 5 guard
  // strikes; 24h count 0) tripped the tool-fails arm at 72h by window length
  // alone. Normalize the four volume arms (and the high-severity floors) to
  // full 24h units: ceil(windowHours / 24), floored at 1 so a sub-24h window
  // can never trip easier than the calibrated bar. windowHours 24 => scale 1
  // (byte-identical to the 24h calibration replays); 72 => 3 (toolFails 9,
  // strikes 24, artifacts 18, turns 12).
  const thrashWindowScale = Math.max(1, Math.ceil(input.windowHours / 24));
  const thrashArtifactsMin = (t.thrashArtifactCallsMin ?? UX_THRASH_ARTIFACT_CALLS_MIN) * thrashWindowScale;
  const thrashTurnsMin = (t.thrashHumanTurnsMin ?? UX_THRASH_HUMAN_TURNS_MIN) * thrashWindowScale;
  const thrashFailsMin = (t.thrashToolFailsMin ?? UX_THRASH_TOOL_FAILS_MIN) * thrashWindowScale;
  const thrashStrikesMin = (t.thrashGuardStrikesMin ?? UX_THRASH_GUARD_STRIKES_MIN) * thrashWindowScale;
  const thrashWholeDocMin = t.thrashWholeDocRegensMin ?? UX_THRASH_WHOLE_DOC_REGENS_MIN;
  const thrashSameTurnMin = t.thrashSameTurnRetryMin ?? UX_THRASH_SAME_TURN_RETRY_MIN;
  const clutterMinHits = t.clutterMinHits ?? UX_CLUTTER_MIN_HITS;
  const clutterMinChats = t.clutterMinChats ?? UX_CLUTTER_MIN_CHATS;

  const supSet = input.supervisorChatIds instanceof Set
    ? input.supervisorChatIds
    : new Set(input.supervisorChatIds ?? []);

  const excludedPrivacyChats = new Set<string>();
  for (const m of input.messages) {
    if (m.chatId && isPrivacyExcludedMessage(m)) excludedPrivacyChats.add(m.chatId);
  }
  const byChat = new Map<string, UxScanMessageRow[]>();
  for (const m of input.messages) {
    if (!m.chatId || excludedPrivacyChats.has(m.chatId)) continue;
    const arr = byChat.get(m.chatId) ?? [];
    arr.push(m);
    byChat.set(m.chatId, arr);
  }

  // 9d6df725: the accumulator also splits artifact volume by tool CLASS and
  // keeps per-run-bucket per-tool canvas/doc counts — the corroboration inputs
  // for the calibrated conversation_thrash arm.
  type ThrashReceiptAcc = {
    artifactCalls: number;
    toolFails: number;
    failedTools: Map<string, number>;
    generativeCalls: number;
    wholeDocCalls: number;
    runToolClusters: Map<string, Map<string, number>>;
  };
  const emptyThrashAcc = (): ThrashReceiptAcc => ({
    artifactCalls: 0,
    toolFails: 0,
    failedTools: new Map(),
    generativeCalls: 0,
    wholeDocCalls: 0,
    runToolClusters: new Map(),
  });
  const receiptsByChat = new Map<string, ThrashReceiptAcc>();
  for (const r of input.toolReceipts ?? []) {
    if (!r.chatId) continue;
    const acc = receiptsByChat.get(r.chatId) ?? emptyThrashAcc();
    if (ARTIFACT_TOOLS.has(r.tool)) {
      acc.artifactCalls += 1;
      if (GENERATIVE_ARTIFACT_TOOLS.has(r.tool)) acc.generativeCalls += 1;
      if (CANVAS_DOC_ARTIFACT_TOOLS.has(r.tool)) {
        if (WHOLE_DOC_ARTIFACT_TOOLS.has(r.tool)) acc.wholeDocCalls += 1;
        // 9d6df725: same-turn clustering keyed on the run telemetry id — one
        // bucket per turn (incl. machine continuation buckets, whose work is
        // correctly attributed to the chat). A row with no runId (owner-card
        // execution) can never be turn-grouped, so it never forms a cluster.
        const runId = typeof r.runId === 'string' && r.runId ? r.runId : null;
        if (runId) {
          const cluster = acc.runToolClusters.get(runId) ?? new Map<string, number>();
          cluster.set(r.tool, (cluster.get(r.tool) ?? 0) + 1);
          acc.runToolClusters.set(runId, cluster);
        }
      }
    }
    // c07e27ed: a staged confirmation row (ok:false, ids.staged:true) is the
    // platform handing a decision to a human — by design, never a failure.
    // Genuine failures carry no staged flag and keep counting. A row whose ids
    // envelope is unreadable counts (fail-closed recall).
    const staged = r.ids != null && typeof r.ids === 'object' && Boolean((r.ids as { staged?: unknown }).staged);
    if (r.ok === false && !staged) {
      acc.toolFails += 1;
      acc.failedTools.set(r.tool, (acc.failedTools.get(r.tool) ?? 0) + 1);
    }
    receiptsByChat.set(r.chatId, acc);
  }

  // 9d6df725: per-chat thumbs-down presence — corroboration for canvas/doc
  // artifact churn (a thumbs-down in the same chat means the volume IS friction).
  const thumbsChatIds = new Set<string>();
  for (const f of input.thumbsDown) {
    if (f.type === 'thumbs_down' && f.chatId) thumbsChatIds.add(f.chatId);
  }

  let activeHumanChats = 0;
  const rawHtmlSamples: UxFrictionSample[] = [];
  const rawHtmlChats = new Set<string>();
  const langSamples: UxFrictionSample[] = [];
  const langChats = new Set<string>();
  const repairSamples: UxFrictionSample[] = [];
  const repairChats = new Set<string>();
  const spilloverSamples: UxFrictionSample[] = [];
  const spilloverChats = new Set<string>();
  const thrashSamples: UxFrictionSample[] = [];
  const thrashChats = new Set<string>();
  let thrashHighSeverity = false;
  const clutterSamples: UxFrictionSample[] = [];
  const clutterChats = new Set<string>();
  const supervisorClutterChats = new Set<string>();
  let rawHtmlCount = 0;
  let langCount = 0;
  let repairCount = 0;
  let spilloverCount = 0;
  let thrashCount = 0;
  let clutterCount = 0;

  for (const [chatId, rawMsgs] of byChat.entries()) {
    const msgs = [...rawMsgs].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    const isSup = supSet.has(chatId);
    const humanUsers = msgs.filter((m) => m.role === 'user' && !isMachineOriginMessage(m));
    if (!humanUsers.length) continue;
    const shortId = chatId.slice(0, 8);

    // Supervisor chats: ONLY evaluate human-prompted assistant turns for reply clutter
    // (never count machine wakes as plain-chat turns or trigger plain-chat detectors).
    if (isSup) {
      let lastHumanAt = -1;
      for (const m of msgs) {
        const ts = new Date(m.createdAt).getTime();
        if (m.role === 'user') {
          lastHumanAt = isMachineOriginMessage(m) ? -1 : ts;
          continue;
        }
        // aad26d80: hidden harness chrome (late background tool/worker handoffs)
        // is never a human reply — minimal-view hides it even right after a human
        // turn (its own test pins that exact shape), so it must not count here.
        if (m.role === 'assistant' && isHiddenHarnessAssistantRow(m)) continue;
        if (m.role === 'assistant' && lastHumanAt >= 0 && ts - lastHumanAt <= SUPERVISOR_HUMAN_REPLY_WINDOW_MS) {
          const content = String(m.content ?? '');
          const outsideCode = content.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
          // UXC-1 (2026-12-09): the defect scan runs on chrome-stripped VISIBLE prose —
          // splitHarnessChrome is the seam every user-facing surface renders through, so
          // the trailing ACTIONS TAKEN (harness) block / receipt lines / footers /
          // claims-fence chrome the wake-close appends never reaches the user as prose.
          // PARITY, not suppression: applyHarnessReceipts and the <VerificationFooter>
          // record are untouched; the peel is trailing-only and shape-validated, so
          // forged/mid-body markers and prose leaks stay strictly detected.
          const visibleBody = splitHarnessChrome(content).body;
          const clutterProse = visibleBody.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
          // fe572232: UUID detection runs on VISIBLE PROSE — markdown link
          // destinations are stripped (never rendered raw); labels stay detected.
          const hasUuid = RAW_UUID_RE.test(stripMarkdownLinkTargets(clutterProse));
          const hasJargon = TOOL_JARGON_RE.test(clutterProse);
          const emDashes = (outsideCode.match(/—/g) ?? []).length;
          // Defect-class triggers only (ticket 5c6a2c44 adjudication): raw UUIDs and
          // tool jargon / ops-log walls. Em-dash density alone is style — annotation only.
          // UUIDs hidden in markdown link destinations are not clutter (fe572232).
          if (hasUuid || hasJargon) {
            clutterCount += 1;
            clutterChats.add(chatId);
            supervisorClutterChats.add(chatId);
            if (clutterSamples.length < 4) {
              const why = [hasUuid ? 'UUID' : '', hasJargon ? 'tool-jargon' : '', emDashes >= UX_CLUTTER_EM_DASH_MIN ? `${emDashes} em-dashes` : ''].filter(Boolean).join('+');
              clutterSamples.push({ chatId: shortId, at: isoShort(m.createdAt), snippet: `[supervisor human reply: ${why}] ${scrubUxSnippet(outsideCode, 55)}` });
            }
          }
        }
      }
      continue;
    }

    activeHumanChats += 1;

    const userUsesCjk = humanUsers.some((m) => CJK_RUN_RE.test(String(m.content ?? '')));
    // 028bb2b2: per-turn flag — TRUE only for an assistant row that directly
    // answers a short Han-majority human message (reset by the next human row).
    let turnUserShortHan = false;
    // Round 11: the human turn explicitly accepted Chinese ("Chinese is fine").
    let turnChineseOk = false;
    // 028bb2b2 round 7: conversation-level — set once a human message asks for a
    // non-Han reply language. Round 8 (conductor defect 2): it is a PREFERENCE,
    // not a one-way latch — a later explicit ask for Chinese ("用中文") switches
    // back and clears it. Machine wakes never change it (they are not the
    // human's words; their owner-facing replies stay strictly detected anyway).
    let chatAskedNonHan = false;
    let chatHadRepair = false;
    // 7874ccea: has this chat shown the user a Digby reply before the row being
    // scanned (per chat, chronological order)? A language-repair complaint can
    // only FOLLOW a reply — the prod false positive was the FIRST message of a
    // brand-new chat.
    let chatHadAssistantReply = false;
    // 1359736d: a Latin-script language-repair REQUEST is friction only when the
    // reply it gets does NOT honour it. The 12-15 hit ("En français stp" in an
    // otherwise-English chat) was answered in French 11 s later — the person
    // asking for a one-off translation, not reporting a mismatch. The request is
    // held here and resolved against the NEXT user-visible Digby reply: compliant
    // → never counted; non-compliant or unanswered (next human row / end of chat)
    // → counted as before.
    let pendingLangRepair: { shortId: string; at: string; snippet: string; target: 'en' | 'fr' } | null = null;
    const resolveLangRepair = (compliant: boolean | null): void => {
      if (!pendingLangRepair) return;
      const p = pendingLangRepair;
      pendingLangRepair = null;
      if (compliant === true) return;
      langCount += 1;
      langChats.add(chatId);
      if (langSamples.length < 4) langSamples.push({ chatId: p.shortId, at: p.at, snippet: p.snippet });
    };
    // Mixed requests naming BOTH languages ("Not in English — en français") are
    // ambiguous (review F3): never held, counted as before.
    const langRepairTarget = (text: string): 'en' | 'fr' | null => {
      const en = LANGUAGE_REPAIR_BARE_ENGLISH_RE.test(text) || /\benglish\b|\banglais\b/i.test(text);
      const fr = LANGUAGE_REPAIR_BARE_FRENCH_RE.test(text) || /\bfran[çc]ais\b/i.test(text);
      return en === fr ? null : en ? 'en' : 'fr';
    };
    // Only a reply that is CLEARLY in the requested language clears the request
    // (review F2); anything ambiguous counts, exactly as before this change.
    // French: ≥3 DISTINCT French function words and not clearly English — two
    // stray French-looking tokens in English prose ("Le Café and Les Amis") never
    // reach the bar, and a German/Spanish reply reaches none.
    const FRENCH_REPLY_MARKERS: ReadonlySet<string> = new Set([
      'le', 'la', 'les', 'une', 'et', 'avec', 'voici', 'au', 'du', 'est', 'pour', 'dans', 'pas', 'que', 'qui',
      'vous', 'je', 'ne', 'nous', 'ce', 'cette', 'mais', 'bien', 'aussi', 'merci', 'sur', 'en', 'des',
    ]);
    const langReplyComplies = (target: 'en' | 'fr', reply: string): boolean => {
      const english = looksClearlyEnglish(reply);
      if (target === 'en') return english;
      if (english) return false;
      const hits = new Set<string>();
      for (const w of reply.toLowerCase().match(/[a-zà-ÿœæ]+/g) ?? []) if (FRENCH_REPLY_MARKERS.has(w)) hits.add(w);
      return hits.size >= 3;
    };
    // aad26d80: machine-turn tracking, minimal-view inMachineTurn parity — a
    // reply answering a machine wake (schedule/hook/webhook/agent relay) is
    // hidden in the minimal view and folded into a machine-turn accordion in
    // the main transcript. Visibility is decided on TWO signals, like the
    // seams: a row-level owner-facing kind/origin on the reply
    // (isOwnerFacingAssistantRow) AND the turn-level wake flags
    // (isOwnerFacingMachineWake — childResult / scheduleOwnerArmed /
    // ownerAskReply / inbound + meeting frames), because the reply row itself
    // inherits only the turn's origin, never the wake's flags (review B1: a
    // child-result report or an inbound-channel answer is delivered content the
    // person is waiting on and must stay strictly detected). Parity note
    // (review round 2, N1): minimal-view ALSO keeps continuation wakes via the
    // unbroken human chain (humanChain); the sensor does not replicate that —
    // it relies on chat-agent.service.ts stamping kind CONTINUATION_RESULT_KIND
    // on every continuation reply, which the row-level exemption above covers.
    let inMachineTurn = false;
    let turnDelivered = false;

    for (const m of msgs) {
      const content = String(m.content ?? '');
      if (m.role === 'user') {
        if (isMachineOriginMessage(m)) {
          inMachineTurn = true;
          turnDelivered = isOwnerFacingMachineWake(m);
          // 028bb2b2 review round 2: the exemption belongs to the human turn's
          // reply only — a machine wake opens a NEW turn; its owner-facing
          // replies (inbound / child-result / digest) stay strictly detected.
          turnUserShortHan = false;
          turnChineseOk = false;
          continue;
        }
        inMachineTurn = false;
        turnDelivered = false;
        // Round 9: one classification per turn. A short turn carrying an explicit
        // Chinese ask (mixed script included — "I'll 用中文 from now", defect 2) is
        // CJK use; the implicit-ask credit is capped at short turns so a long
        // document merely mentioning 用中文 is not exempted.
        const langAsk = replyLanguageAsk(content);
        // Round 12 (conductor finding 5): the cap guards a long document that
        // merely MENTIONS the phrase. Round 20 (conductor finding 7 at
        // 88c0fc2ed8): an ask the classifier has VALIDATED is an ask at any
        // length — the 1,000-character cap dropped real long mixed-script asks.
        // Round 11: a 'han' / 'chineseOk' ask is handled by its own flag below.
        // A quote-wrapped pure-Han term (「因果」) strips to nothing — judge the
        // raw text then.
        turnUserShortHan = langAsk === 'han'
          || (langAsk === null
            && isHanMajorityShortMessage(unquoted(content).trim() ? unquoted(content) : content));
        turnChineseOk = langAsk === 'chineseOk';
        if (langAsk === 'nonHan') chatAskedNonHan = true;
        else if (langAsk === 'han' || langAsk === 'chineseOk') chatAskedNonHan = false;
        // 7874ccea: a language repair needs something to repair — the phrase must
        // FOLLOW at least one user-visible Digby reply in this chat, and it must be
        // a request, not spec-language prose (isLanguageRepairRequest).
        // Round 10 (defect 6): a NEGATED ask is not a repair request.
        // An unanswered request from the previous turn is friction (nothing honoured it).
        resolveLangRepair(null);
        if (chatHadAssistantReply && (langAsk === null || langAsk === 'nonHan') && isLanguageRepairRequest(content)) {
          const target = langRepairTarget(content);
          if (!target) {
            langCount += 1;
            langChats.add(chatId);
            if (langSamples.length < 4) langSamples.push({ chatId: shortId, at: isoShort(m.createdAt), snippet: scrubUxSnippet(content) });
          } else {
            pendingLangRepair = { shortId, at: isoShort(m.createdAt), snippet: scrubUxSnippet(content), target };
          }
        }
        // dffd215a: a REPAIR needs something to repair — the same gate the language
        // branch above has had since 7874ccea. Both 2026-12-12 production hits were
        // the FIRST message of a brand-new chat: pasted specs/memos (2.9k and 11k
        // chars, 1 and 12 markdown headings) whose prose happened to contain a
        // "can't see the …" phrase. There was no Digby reply to complain about, so
        // neither could be a complaint about Digby. Same visibility contract as the
        // language branch: chatHadAssistantReply includes machine-turn replies (see
        // below). Deliberately NO document-shape exception — review 53318af4: a
        // heading-line or quoted-text filter suppressed genuine complaints.
        if (chatHadAssistantReply && USER_REPAIR_RE.test(content)) {
          repairCount += 1;
          if (!chatHadRepair) {
            chatHadRepair = true;
            repairChats.add(chatId);
            if (repairSamples.length < 4) repairSamples.push({ chatId: shortId, at: isoShort(m.createdAt), snippet: scrubUxSnippet(content) });
          }
        }
        continue;
      }

      if (m.role === 'assistant') {
        // aad26d80: hidden harness chrome (background tool/worker handoffs,
        // verifier/evidence-guard notices) never renders on ANY user-visible
        // surface — skip every human-reply check for it (clutter, spillover,
        // language, raw HTML).
        if (isHiddenHarnessAssistantRow(m)) continue;
        // 7874ccea: any user-visible Digby reply (machine-turn rows included) is a
        // reply whose language a LATER user message could legitimately ask to change.
        chatHadAssistantReply = true;
        // aad26d80: a reply answering a MACHINE wake (not the person) is not
        // human-visible clutter — UNLESS it is owner-facing delivered content:
        // a row-level owner-facing kind/origin on the reply itself, or a wake
        // that delivered owner content (turnDelivered — child-result hook,
        // owner-armed schedule, inbound/meeting frame). Both stay strictly
        // detected below (review B1).
        if (inMachineTurn && !turnDelivered && !isOwnerFacingAssistantRow(m)) continue;
        // 1359736d: resolve a held language-repair request against the next USER-VISIBLE
        // reply only (review F1) — a hidden machine-turn row never answers the person.
        if (pendingLangRepair) {
          resolveLangRepair(langReplyComplies(pendingLangRepair.target, content));
        }
        const trimmed = content.trim();
        if (trimmed.length < 280 && SPILLOVER_BOILERPLATE_RE.test(trimmed)) {
          spilloverCount += 1;
          spilloverChats.add(chatId);
          if (spilloverSamples.length < 4) spilloverSamples.push({ chatId: shortId, at: isoShort(m.createdAt), snippet: scrubUxSnippet(trimmed, 70) });
        }
        const outsideCode = content.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
        // UXC-1 (2026-12-09): the reply-clutter defect pair below runs on the same
        // chrome-stripped visible prose the seams render (see the supervisor-arm
        // comment); the language/HTML/spillover checks above stay on the raw text —
        // only TOOL_JARGON_RE / RAW_UUID_RE are calibrated.
        const clutterProse = splitHarnessChrome(content).body.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
        // 1573736b: test outsideCode (code blocks stripped) with brief parenthetical
        // CJK glosses removed — a non-CJK speaker quoting a Chinese word in parens
        // is not language drift.
        // Review round 3: the exemption is for the HUMAN turn's plain replies
        // only — never a machine-turn reply, never an owner-facing row (even a
        // row-level owner_digest/origin that arrives without a scanned wake).
        const shortHanExempt = (turnUserShortHan || turnChineseOk) && !chatAskedNonHan && !inMachineTurn && !isOwnerFacingAssistantRow(m);
        // Round 11 (conductor finding 2): an EXPLICIT non-Han ask from a Han-writing
        // user is content too — a Chinese reply after "请用英文回答。" is a mismatch.
        // Base behaviour (no ask: Han-writing users are never drift) is unchanged.
        if (!shortHanExempt && (!userUsesCjk || chatAskedNonHan)) {
          const cjkProse = stripCjkGlosses(outsideCode);
          if (CJK_RUN_RE.test(cjkProse)) {
            const hit = cjkProse.match(CJK_RUN_RE);
            langCount += 1;
            langChats.add(chatId);
            if (langSamples.length < 4) langSamples.push({ chatId: shortId, at: isoShort(m.createdAt), snippet: `CJK drift: ${scrubUxSnippet(hit?.[0] ?? '', 40)}` });
          }
        }
        const htmlMatch = RAW_HTML_LEAK_RE.exec(outsideCode);
        if (htmlMatch) {
          rawHtmlCount += 1;
          rawHtmlChats.add(chatId);
          if (rawHtmlSamples.length < 4) {
            rawHtmlSamples.push({
              chatId: shortId,
              at: isoShort(m.createdAt),
              snippet: `${htmlMatch[0].slice(0, 24)} in "${scrubUxSnippet(outsideCode.slice(Math.max(0, htmlMatch.index - 20), htmlMatch.index + 50), 65)}"`,
            });
          }
        }
        // Check reply clutter & persona drift (including continuation_result rows!)
        // Defect-class triggers only (raw UUIDs, tool jargon / ops-log walls);
        // em-dash density is an annotation, never a count (ticket 5c6a2c44 adjudication).
        // fe572232: UUID detection runs on VISIBLE PROSE — markdown link/image
        // destinations and reference-definition URLs are stripped (never rendered
        // raw); bare UUIDs in prose or link labels stay strictly detected.
        const meta = (m.metadata && typeof m.metadata === 'object') ? (m.metadata as Record<string, unknown>) : {};
        const isCont = meta.kind === 'continuation_result';
        const hasUuid = RAW_UUID_RE.test(stripMarkdownLinkTargets(clutterProse));
        const hasJargon = TOOL_JARGON_RE.test(clutterProse);
        const emDashes = (outsideCode.match(/—/g) ?? []).length;
        if (hasUuid || hasJargon) {
          clutterCount += 1;
          clutterChats.add(chatId);
          if (clutterSamples.length < 4) {
            const why = [isCont ? 'continuation' : '', hasUuid ? 'UUID' : '', hasJargon ? 'tool-jargon' : '', emDashes >= UX_CLUTTER_EM_DASH_MIN ? `${emDashes} em-dashes` : ''].filter(Boolean).join('+');
            clutterSamples.push({ chatId: shortId, at: isoShort(m.createdAt), snippet: `[${why}] ${scrubUxSnippet(outsideCode, 55)}` });
          }
        }
      }
    }
    // 1359736d: a held language-repair request the chat never answered is friction.
    resolveLangRepair(null);

    // Objective behavioral conversation-thrash check (artifact churn, repeated tool failures, guard strikes).
    // 9d6df725 CALIBRATION (chat 860af639): healthy multi-turn SURGICAL canvas
    // co-editing — clean patch_canvas edits, one artifact per turn, zero fails,
    // zero strikes, zero thumbs-down, zero repair friction — is iterative
    // co-editing, not thrash; the bare artifact-volume arm no longer fires on
    // canvas/document tools alone. Split the arm:
    //   - GENERATIVE churn (generate_image) keeps firing on volume + turns
    //     alone: a blind image-regeneration loop is visible in the count itself
    //     and can be entirely "successful" (nothing else corroborates it).
    //   - CANVAS/DOCUMENT churn fires at the same volume + turns bar ONLY when
    //     corroborated: user repair friction in the chat, a thumbs-down,
    //     REPEATED whole-doc regenerations (>= 2 update_canvas/update_document),
    //     or same-turn retry churn (>= 3 calls to one canvas/doc artifact tool
    //     inside a single run bucket).
    //   - Tool fails (>= 3) and guard strikes (>= 8) stay independent arms,
    //     unchanged — the fd31ecae Pizza Comic replay keeps firing on them.
    //     410a1eaa (2026-12-21): both arms — and the artifact/turns arms — are
    //     per-24h counts, scaled by ceil(windowHours/24) so a longer scan
    //     cannot trip at the 24h bar (see thrashWindowScale above).
    const rec = receiptsByChat.get(chatId);
    const artifactCalls = rec?.artifactCalls ?? 0;
    const generativeCalls = rec?.generativeCalls ?? 0;
    const toolFails = rec?.toolFails ?? 0;
    const strikes = Number(input.guardStrikes?.[chatId] ?? 0);
    let sameTurnRetryChurn = false;
    if (rec) {
      for (const cluster of rec.runToolClusters.values()) {
        for (const c of cluster.values()) {
          if (c >= thrashSameTurnMin) { sameTurnRetryChurn = true; break; }
        }
        if (sameTurnRetryChurn) break;
      }
    }
    const corroboration = [
      chatHadRepair ? 'repair-friction' : '',
      thumbsChatIds.has(chatId) ? 'thumbs-down' : '',
      (rec?.wholeDocCalls ?? 0) >= thrashWholeDocMin ? `${rec?.wholeDocCalls} whole-doc regens` : '',
      sameTurnRetryChurn ? 'same-turn retry churn' : '',
    ].filter(Boolean);
    const isThrash = (generativeCalls >= thrashArtifactsMin && humanUsers.length >= thrashTurnsMin)
      || toolFails >= thrashFailsMin
      || strikes >= thrashStrikesMin
      || (artifactCalls >= thrashArtifactsMin && humanUsers.length >= thrashTurnsMin && corroboration.length > 0);
    if (isThrash) {
      thrashCount += 1;
      thrashChats.add(chatId);
      if (toolFails >= thrashFailsMin || strikes >= 10 * thrashWindowScale || artifactCalls >= 10 * thrashWindowScale) thrashHighSeverity = true;
      if (thrashSamples.length < 4) {
        const topFail = rec && rec.failedTools.size > 0
          ? [...rec.failedTools.entries()].sort((a, b) => b[1] - a[1])[0]
          : null;
        const parts = [
          `${humanUsers.length} turns`,
          artifactCalls > 0 ? `${artifactCalls} artifacts` : '',
          toolFails > 0 ? `${toolFails} tool fails${topFail ? ` (${topFail[0]}×${topFail[1]})` : ''}` : '',
          strikes > 0 ? `${strikes} guard strikes` : '',
          corroboration.length > 0 ? `corroborated: ${corroboration.join('+')}` : '',
        ].filter(Boolean).join(', ');
        thrashSamples.push({ chatId: shortId, at: isoShort(msgs[msgs.length - 1].createdAt), snippet: parts });
      }
    }
  }

  const thumbsRows = input.thumbsDown.filter((f) => f.type === 'thumbs_down');
  const thumbsWithComment = thumbsRows.filter((f) => Boolean(String(f.comment ?? '').trim() || String(f.reason ?? '').trim()));
  const thumbsChats = new Set(thumbsRows.map((f) => f.chatId || 'unknown'));
  const thumbsSamples: UxFrictionSample[] = thumbsWithComment.slice(0, 4).map((f) => ({
    chatId: (f.chatId || 'unknown').slice(0, 8),
    at: isoShort(f.createdAt),
    snippet: scrubUxSnippet(f.comment || f.reason || 'thumbs_down'),
  }));

  const slowRows = (input.slowCoding ?? []).filter(
    (r) => r.durationSec >= slowSec && isUserFacingCodingSubSession(r.scope),
  );
  const slowChats = new Set(slowRows.map((r) => r.chatId));
  const hasVerySlow = slowRows.some((r) => r.durationSec >= verySlowSec);
  const slowSamples: UxFrictionSample[] = slowRows.slice(0, 4).map((r) => ({
    chatId: r.chatId.slice(0, 8),
    at: isoShort(r.createdAt),
    snippet: `${Math.round(r.durationSec / 60)}m — ${scrubUxSnippet(r.title || 'coding sub-session', 55)}`,
  }));

  // Plain-chat completion & Quick-lane starvation detector (signed-in + guests; excludes research/supervisors/synthetic).
  const plainLatencyRows = (input.chatLatencies ?? []).filter((r) => {
    if (!r || !r.sessionId || !Number.isFinite(r.completionMs) || r.completionMs <= 0) return false;
    if (r.synthetic) return false;
    if (supSet.has(r.sessionId)) return false;
    if (r.mode === 'deep_research' || r.mode === 'deep_research_all' || r.ranLane === 'research') return false;
    return true;
  });
  const slowChatOutliers = plainLatencyRows.filter((r) => r.completionMs >= slowChatOutlierMs);
  const slowChatSevere = plainLatencyRows.filter((r) => r.completionMs >= slowChatSevereMs);
  const slowChatOutlierSessions = new Set(slowChatOutliers.map((r) => r.sessionId));
  const webLatencies = plainLatencyRows
    .filter((r) => (r.webToolCalls ?? 0) > 0)
    .map((r) => r.completionMs)
    .sort((a, b) => a - b);
  const webP50Ms = webLatencies.length >= slowChatWebMinSamples
    ? webLatencies[Math.floor((webLatencies.length - 1) / 2)]
    : null;
  const webMedianSlow = webP50Ms !== null && webP50Ms >= slowChatWebMedianMs;
  const quickPlanned = plainLatencyRows.filter((r) => r.planLane === 'quick');
  const quickRanCount = quickPlanned.filter((r) => r.ranLane === 'quick').length;
  const quickRanRate = quickPlanned.length >= quickStarveMinSamples ? quickRanCount / quickPlanned.length : null;
  const quickStarved = quickRanRate !== null && quickRanRate < quickStarveMaxRate;
  const slowChatTripped = slowChatSevere.length >= 1 || slowChatOutlierSessions.size >= slowChatMin || webMedianSlow || quickStarved;
  const slowChatCount = slowChatOutliers.length + (webMedianSlow ? 1 : 0) + (quickStarved ? 1 : 0);
  const slowChatSamples: UxFrictionSample[] = [...slowChatOutliers]
    .sort((a, b) => b.completionMs - a.completionMs)
    .slice(0, 4)
    .map((r) => ({
      chatId: r.sessionId.slice(0, 8),
      at: isoShort(r.createdAt),
      snippet: `${Math.round(r.completionMs / 1000)}s${r.guest ? ' guest' : ''}${r.planLane ? ` plan=${r.planLane}` : ''}${r.ranLane ? `/ran=${r.ranLane}` : ''}${(r.webToolCalls ?? 0) > 0 ? ` web=${r.webToolCalls}` : ''}`,
    }));
  const slowChatAffected = new Set<string>(slowChatOutlierSessions);
  if (webMedianSlow) {
    for (const r of plainLatencyRows) if ((r.webToolCalls ?? 0) > 0) slowChatAffected.add(r.sessionId);
  }
  if (quickStarved) {
    for (const r of quickPlanned) if (r.ranLane !== 'quick') slowChatAffected.add(r.sessionId);
  }

  const counts: Record<UxFrictionKind, number> = {
    raw_html_leak: rawHtmlCount,
    language_mismatch: langCount,
    thumbs_down: thumbsRows.length,
    user_repair_friction: repairCount,
    empty_spillover_storm: spilloverCount,
    slow_user_coding: slowRows.length,
    slow_user_chat: slowChatTripped ? slowChatCount : 0,
    conversation_thrash: thrashCount,
    reply_clutter_drift: clutterCount,
  };

  const findings: UxFrictionFinding[] = [];
  if (thrashCount >= 1) {
    findings.push({
      kind: 'conversation_thrash',
      priority: thrashHighSeverity ? 1 : 2,
      count: thrashCount,
      affectedChats: thrashChats.size,
      summary: `Multi-turn conversation thrashing / tool churn in ${thrashChats.size} human chat(s) in ${input.windowHours}h: ${thrashSamples.map((s) => `chat ${s.chatId} (${s.snippet})`).join('; ')}`,
      action: 'Audit the cited chat transcript(s) and tool receipts for blind retry loops, missing vision/tool capabilities, or excessive guard strikes, and ship a systemic fix.',
      samples: thrashSamples,
    });
  }
  if (clutterCount >= clutterMinHits || clutterChats.size >= clutterMinChats || (supervisorClutterChats.size >= 1 && clutterCount >= 2)) {
    const supNote = supervisorClutterChats.size > 0 ? ` (incl. ${supervisorClutterChats.size} supervisor human-turn chat(s))` : '';
    findings.push({
      kind: 'reply_clutter_drift',
      priority: 2,
      count: clutterCount,
      affectedChats: clutterChats.size,
      summary: `Reply clutter / persona drift (raw UUIDs, tool jargon, or ops-log walls) in ${clutterCount} reply/replies across ${clutterChats.size} chat(s)${supNote} in ${input.windowHours}h: ${clutterSamples.map((s) => `chat ${s.chatId} ${s.snippet}`).join('; ')}`,
      action: 'Audit chat-voice.ts, continuation voice wiring, and supervisor human-turn formatting so raw IDs, tool jargon, and ops-log walls stay out of human replies.',
      samples: clutterSamples,
    });
  }
  if (rawHtmlCount >= rawHtmlMin) {
    findings.push({
      kind: 'raw_html_leak',
      priority: 1,
      count: rawHtmlCount,
      affectedChats: rawHtmlChats.size,
      summary: `Raw HTML leaked into ${rawHtmlCount} human assistant reply/replies across ${rawHtmlChats.size} chat(s) in ${input.windowHours}h (${rawHtmlSamples.map((s) => `chat ${s.chatId}`).join(', ')})`,
      action: 'Inspect MarkdownContent / stripLiveTagsAcrossParts / rehype plugins and verify raw markup is rendered safely or stripped.',
      samples: rawHtmlSamples,
    });
  }
  if (langCount >= langMin) {
    findings.push({
      kind: 'language_mismatch',
      priority: 1,
      count: langCount,
      affectedChats: langChats.size,
      summary: `Language-mismatch friction (${langCount} hit(s) across ${langChats.size} chat(s) in ${input.windowHours}h): ${langSamples.map((s) => `chat ${s.chatId} "${s.snippet}"`).join('; ')}`,
      action: 'Audit reply-language.ts locale detection and vision/lead prompt language anchoring so user prompt language always wins.',
      samples: langSamples,
    });
  }
  if (thumbsWithComment.length >= 1 || thumbsRows.length >= 2) {
    findings.push({
      kind: 'thumbs_down',
      priority: thumbsWithComment.length >= 1 ? 1 : 2,
      count: thumbsRows.length,
      affectedChats: thumbsChats.size,
      summary: `${thumbsRows.length} human thumbs-down (${thumbsWithComment.length} with comment) in ${input.windowHours}h: ${thumbsSamples.map((s) => `chat ${s.chatId} "${s.snippet}"`).join('; ') || `${thumbsChats.size} chat(s)`}`,
      action: 'Audit the cited chat transcript(s) end-to-end, file/dispatch a concrete UX fix, and verify live post-deploy.',
      samples: thumbsSamples,
    });
  }
  if (repairChats.size >= repairMinChats) {
    findings.push({
      kind: 'user_repair_friction',
      priority: 2,
      count: repairCount,
      affectedChats: repairChats.size,
      summary: `User back-and-forth repair/confusion signals in ${repairChats.size} human chat(s) (${repairCount} turn(s) in ${input.windowHours}h): ${repairSamples.map((s) => `chat ${s.chatId} "${s.snippet}"`).join('; ')}`,
      action: 'Inspect the cited chats for broken UI affordances, stale canvas/panel state, or topic bleed and ship a systemic fix.',
      samples: repairSamples,
    });
  }
  if (spilloverCount >= spilloverMinHits && spilloverChats.size >= spilloverMinChats) {
    findings.push({
      kind: 'empty_spillover_storm',
      priority: 2,
      count: spilloverCount,
      affectedChats: spilloverChats.size,
      summary: `${spilloverCount} empty foreground time-limit spillovers across ${spilloverChats.size} human chat(s) in ${input.windowHours}h`,
      action: 'Inspect foreground-budget.ts lookup window / quick-answer cutoffs and soften empty spillover handoff copy.',
      samples: spilloverSamples,
    });
  }
  if (slowRows.length >= slowMin || hasVerySlow) {
    findings.push({
      kind: 'slow_user_coding',
      priority: 2,
      count: slowRows.length,
      affectedChats: slowChats.size,
      summary: `${slowRows.length} slow user-facing coding sub-session(s) (>=${Math.round(slowSec / 60)}m) in ${input.windowHours}h: ${slowSamples.map((s) => `chat ${s.chatId} (${s.snippet})`).join('; ')}`,
      action: 'Inspect why user-triggered repo-less coding sub-sessions ran long (e.g., unnecessary multi-pass review ceremonies).',
      samples: slowSamples,
    });
  }
  if (slowChatTripped) {
    const reasons: string[] = [];
    if (slowChatSevere.length >= 1) reasons.push(`${slowChatSevere.length} extreme plain-chat turn(s) >=${Math.round(slowChatSevereMs / 1000)}s`);
    else if (slowChatOutlierSessions.size >= slowChatMin) reasons.push(`${slowChatOutliers.length} slow plain-chat turn(s) >=${Math.round(slowChatOutlierMs / 1000)}s across ${slowChatOutlierSessions.size} session(s)`);
    if (webMedianSlow && webP50Ms !== null) reasons.push(`web plain-chat completion p50 ${Math.round(webP50Ms / 1000)}s (n=${webLatencies.length}, bar ${Math.round(slowChatWebMedianMs / 1000)}s)`);
    if (quickStarved && quickRanRate !== null) reasons.push(`Quick-lane starvation (${quickRanCount}/${quickPlanned.length} = ${Math.round(quickRanRate * 100)}% ran quick, bar >=${Math.round(quickStarveMaxRate * 100)}%)`);
    findings.push({
      kind: 'slow_user_chat',
      priority: slowChatSevere.length >= 1 ? 1 : 2,
      count: slowChatCount,
      affectedChats: slowChatAffected.size,
      summary: `Plain-chat latency regression in ${input.windowHours}h (signed-in + guests): ${reasons.join('; ')}${slowChatSamples.length ? ` — top: ${slowChatSamples.map((s) => `${s.chatId} (${s.snippet})`).join(', ')}` : ''}`,
      action: 'Audit ux_ttft, web_pipe_timing, tool_diet, and turn_plan Quick-lane admission for bloated tool schemas, slow web scrapes, or Quick-lane fallthrough.',
      samples: slowChatSamples,
    });
  }

  return {
    windowHours: input.windowHours,
    activeHumanChats,
    counts,
    findings,
  };
}

const UX_LLM_DIAGNOSIS_CLASSES: ReadonlySet<UxLlmDiagnosisClass> = new Set([
  'tool_blindness',
  'retry_loop',
  'ui_noise',
  'persona_drift',
  'wrong_artifact',
  'unresolved_frustration',
  'none',
]);

const UX_CONVERSATION_JUDGE_RUBRIC = [
  'You are a product UX auditor reviewing a scrubbed multi-turn AI chat transcript that triggered high-friction signals.',
  'Identify the SINGLE primary root product failure class (if any):',
  '- tool_blindness: assistant could not see/read user uploads, generated images, or tool outputs and kept failing or guessing',
  '- retry_loop: assistant repeatedly regenerated or re-attempted the same work without fixing the user\'s complaint',
  '- ui_noise: reply buried the user in raw UUIDs, internal ops logs, harness markers, or unreadable clutter',
  '- persona_drift: casual or continuation reply reverted to stiff, robotic, overly verbose, or wrong-language prose',
  '- wrong_artifact: assistant produced broken/wrong documents, images, or canvases that missed the user\'s ask',
  '- unresolved_frustration: user expressed clear frustration or gave up without getting their problem solved',
  '- none: healthy multi-turn collaboration with no product defect',
  'Privacy rule: NEVER repeat user names, emails, or personal details in SUMMARY — describe ONLY the product/UX failure pattern in 1 short sentence.',
  'End with exactly three lines:',
  'CLASS: <tool_blindness | retry_loop | ui_noise | persona_drift | wrong_artifact | unresolved_frustration | none>',
  'SEVERITY: <1-5>',
  'SUMMARY: <one concise engineering sentence>',
].join('\n');

/** Pure parser for the conversation-level LLM UX diagnosis response. */
export function parseUxLlmDiagnosis(chatId: string, raw: string): UxLlmDiagnosis | null {
  const t = String(raw || '');
  const clsMatch = t.toLowerCase().match(/class:\s*([a-z_]+)/g);
  const sevMatch = t.match(/severity:\s*([1-5])/gi);
  const sumMatch = t.match(/summary:\s*(.+)/i);
  if (!clsMatch?.length) return null;
  const clsRaw = clsMatch[clsMatch.length - 1].replace(/class:\s*/, '').trim() as UxLlmDiagnosisClass;
  if (!UX_LLM_DIAGNOSIS_CLASSES.has(clsRaw)) return null;
  const severity = sevMatch?.length ? Number(sevMatch[sevMatch.length - 1].replace(/\D/g, '')) : 3;
  const summary = scrubUxSnippet(sumMatch?.[1] ?? clsRaw, 160);
  return { chatId: chatId.slice(0, 8), failureClass: clsRaw, severity, summary };
}

/**
 * Optional LLM conversation-level UX judge over up to `maxChats` top flagged
 * high-friction threads (fail-open; never throws; strictly scrubbed output).
 */
export async function diagnoseUxFrictionChatsWithLlm(
  summary: UxFrictionSummary,
  messages: readonly UxScanMessageRow[],
  opts: {
    maxChats?: number;
    callLlm?: (system: string, userPrompt: string) => Promise<string>;
  } = {},
): Promise<UxLlmDiagnosis[]> {
  const targetFindings = summary.findings.filter((f) =>
    f.kind === 'conversation_thrash' || f.kind === 'user_repair_friction' || f.kind === 'reply_clutter_drift',
  );
  if (!targetFindings.length) return [];
  const maxChats = Math.max(1, Math.min(5, opts.maxChats ?? 3));

  // Collect distinct short chat prefixes from top friction findings
  const prefixOrder: string[] = [];
  for (const f of targetFindings) {
    for (const s of f.samples) {
      if (s.chatId && !prefixOrder.includes(s.chatId)) prefixOrder.push(s.chatId);
      if (prefixOrder.length >= maxChats) break;
    }
    if (prefixOrder.length >= maxChats) break;
  }
  if (!prefixOrder.length) return [];

  const llm = opts.callLlm ?? (async (system: string, userPrompt: string) => {
    const { utilityChat } = await import('../../../utils/utility-llm');
    return utilityChat(
      [
        { role: 'system', content: system },
        { role: 'user', content: userPrompt },
      ],
      { maxTokens: 400, temperature: 0.1, timeout: 25_000, thinking: false },
    ).catch(() => '');
  });

  const diagnoses: UxLlmDiagnosis[] = [];
  for (const prefix of prefixOrder) {
    const rawChatMsgs = messages.filter((m) => m.chatId.startsWith(prefix));
    // Fail-closed privacy guard: NEVER send Ghost or child chat content to any cloud LLM judge.
    if (rawChatMsgs.some(isPrivacyExcludedMessage)) continue;
    const chatMsgs = rawChatMsgs
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
      .slice(-12);
    if (!chatMsgs.length) continue;
    const transcript = chatMsgs
      .map((m) => `${m.role.toUpperCase()}: ${scrubUxSnippet(m.content, 240)}`)
      .join('\n')
      .slice(0, 3500);
    try {
      const raw = await llm(UX_CONVERSATION_JUDGE_RUBRIC, `Chat ${prefix} (last ${chatMsgs.length} turns, scrubbed):\n${transcript}`);
      const parsed = parseUxLlmDiagnosis(prefix, raw);
      if (parsed && parsed.failureClass !== 'none') diagnoses.push(parsed);
    } catch { /* fail-open */ }
  }

  if (diagnoses.length > 0) {
    for (const f of targetFindings) {
      const matching = diagnoses.filter((d) => f.samples.some((s) => s.chatId === d.chatId));
      if (matching.length > 0) {
        f.diagnoses = matching;
        const tagStr = matching.map((d) => `${d.chatId}=${d.failureClass}(${d.severity}/5): ${d.summary}`).join('; ');
        f.summary = `${f.summary} | LLM root-cause: ${tagStr}`;
      }
    }
  }
  return diagnoses;
}

/** Fail-open DB reader for recent human UX friction across plain chats and human-turn supervisor replies. */
export async function scanUxFriction(
  since: Date,
  now: Date = new Date(),
  thresholds?: UxScanThresholds,
  opts?: { diagnoseWithLlm?: boolean; maxLlmChats?: number },
): Promise<UxFrictionSummary> {
  const windowHours = Math.max(1, Math.round((now.getTime() - since.getTime()) / (3600 * 1000)));
  const empty: UxFrictionSummary = {
    windowHours,
    activeHumanChats: 0,
    counts: {
      raw_html_leak: 0,
      language_mismatch: 0,
      thumbs_down: 0,
      user_repair_friction: 0,
      empty_spillover_storm: 0,
      slow_user_coding: 0,
      slow_user_chat: 0,
      conversation_thrash: 0,
      reply_clutter_drift: 0,
    },
    findings: [],
  };
  try {
    const { default: prisma } = await import('../../../config/database');
    const p: any = prisma;

    // IMPORTANT (Prisma 7 Proxy): never detach delegate methods (`const fn = p.model.findMany; fn()`),
    // because Prisma 7 model delegates require `this === p.model` and throw when called unbound.
    const [plainChats, supChats]: [
      Array<{ id: string; title: string | null; parentChatId: string | null; codingState?: { id: string; project?: { repoProvider?: string | null } | null } | null }>,
      Array<{ id: string }>,
    ] = await Promise.all([
      typeof p?.crossModelChat?.findMany === 'function'
        ? p.crossModelChat.findMany({
            where: {
              updatedAt: { gte: since },
              isSupervisor: false,
              isProjectSupervisor: false,
              ghostMode: false,
              user: { isChild: false },
            },
            orderBy: { updatedAt: 'desc' },
            take: 150,
            select: { id: true, title: true, parentChatId: true, codingState: { select: { id: true, project: { select: { repoProvider: true } } } } },
          }).catch(() => [])
        : Promise.resolve([]),
      typeof p?.crossModelChat?.findMany === 'function'
        ? p.crossModelChat.findMany({
            where: {
              updatedAt: { gte: since },
              ghostMode: false,
              OR: [{ isSupervisor: true }, { isProjectSupervisor: true }],
              user: { isChild: false },
            },
            orderBy: { updatedAt: 'desc' },
            take: 30,
            select: { id: true },
          }).catch(() => [])
        : Promise.resolve([]),
    ]);

    const nonCodingPlainIds = plainChats.filter((c) => !c.codingState).map((c) => c.id);
    const supIds = supChats.map((c) => c.id);
    const allScanIds = [...plainChats.map((c) => c.id), ...supIds];
    const childChats = plainChats.filter((c) => Boolean(c.parentChatId));
    const childMap = new Map(childChats.map((c) => [c.id, c.title]));

    // fe572232: resolve each child's PARENT chat (parentChatId is a soft ref, no
    // FK — a hard-deleted parent resolves to no row and is treated as neither
    // supervisor nor coding, fail-open like the rest of the sensor) and read each
    // child's coding project, so slow_user_coding can scope to genuine
    // user-facing repo-less plain-chat-spawned sub-sessions.
    const parentIds = [...new Set(childChats.map((c) => c.parentChatId as string))];
    const parentMap = new Map<string, { isSupervisor: boolean; isProjectSupervisor: boolean; codingState?: { id: string } | null }>();

    // B1 (review, sub-session 07dcbaae): the destructure MUST match the element
    // order below — the parent-chat lookup is the FOURTH element (after
    // childRuns), runToolReceipt is FIFTH, guard strikes SIXTH. A crossed order
    // silently zeroes conversation_thrash AND leaves parentMap empty.
    const [messages, thumbsDown, childRuns, parentRows, toolReceipts, strikeRows, chatLatencyRows] = await Promise.all([
      allScanIds.length && typeof p?.crossModelMessage?.findMany === 'function'
        ? p.crossModelMessage.findMany({
            where: { chatId: { in: allScanIds }, createdAt: { gte: since } },
            orderBy: { createdAt: 'desc' },
            take: 3000,
            select: { chatId: true, role: true, content: true, metadata: true, createdAt: true },
          }).catch(() => [])
        : Promise.resolve([]),
      typeof p?.messageFeedback?.findMany === 'function'
        ? p.messageFeedback.findMany({
            where: {
              createdAt: { gte: since },
              type: 'thumbs_down',
              AND: [
                { OR: [{ userId: null }, { user: { isChild: false } }] },
                { OR: [{ messageId: null }, { message: { chat: { ghostMode: false, user: { isChild: false } } } }] },
              ],
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
            select: { chatId: true, type: true, reason: true, comment: true, createdAt: true },
          }).catch(() => [])
        : Promise.resolve([]),
      childChats.length && typeof p?.agentRun?.findMany === 'function'
        ? p.agentRun.findMany({
            where: { sessionId: { in: childChats.map((c) => c.id) }, createdAt: { gte: since }, finishedAt: { not: null } },
            orderBy: { createdAt: 'desc' },
            take: 40,
            select: { sessionId: true, createdAt: true, finishedAt: true, input: true },
          }).catch(() => [])
        : Promise.resolve([]),
      parentIds.length && typeof p?.crossModelChat?.findMany === 'function'
        ? p.crossModelChat.findMany({
            where: { id: { in: parentIds } },
            select: { id: true, isSupervisor: true, isProjectSupervisor: true, codingState: { select: { id: true } } },
          }).catch(() => [])
        : Promise.resolve([]),
      nonCodingPlainIds.length && typeof p?.runToolReceipt?.findMany === 'function'
        ? p.runToolReceipt.findMany({
            where: { chatId: { in: nonCodingPlainIds }, createdAt: { gte: since } },
            take: 3000,
            // 9d6df725: runId feeds the same-turn clustering (corroboration for
            // the calibrated canvas/doc artifact-churn arm).
            select: { chatId: true, tool: true, ok: true, ids: true, runId: true },
          }).catch(() => [])
        : Promise.resolve([]),
      nonCodingPlainIds.length && typeof p?.$queryRawUnsafe === 'function'
        ? p.$queryRawUnsafe(
            // dc5d2978: count DISTINCT SLIPS, not rows — the three guard_strike
            // rows ONE rejected tool call mints (tool_preflight +
            // slip_echo_pruned + tool_derail_reanchor) all carry the same
            // meta.callId, composed with runId so provider-shaped ids cannot
            // collide across runs, so they count ONCE. Rows without a callId
            // (legacy rows, every other seam) keep counting individually via
            // their own row id — recall unchanged for them — and multi-turn
            // slips (distinct call ids) still each count once.
            // 0759484b: scoped like the runToolReceipt query above — ONLY
            // non-coding plain chats (repo/coding-session harness telemetry
            // can never trip plain-chat conversation_thrash; the incident:
            // coding session 89d4ddc4's 12 observe-only rows → P1 "5 turns,
            // 12 guard strikes") — and pure observe-only rows are excluded:
            // meta.state OR meta.outcome = 'observed' marks instrumentation
            // (the coding seams branch_only_landing / session_branch_rewrite /
            // base_drift / pr_idempotency_followup, the action-verifier's
            // observe-mode rows), never a user-facing strike. COALESCE keeps
            // NULL/absent state & outcome counting (fail-open recall) —
            // genuine strikes carry enforced/annotated/pruned/refused markers
            // (or none) and are untouched.
            `SELECT "sessionId" AS chat_id, COUNT(DISTINCT COALESCE(NULLIF("runId", '') || ':' || ("meta"->>'callId'), 'row:' || "id"::text))::int AS cnt FROM loop_metrics WHERE kind = 'guard_strike' AND "createdAt" >= $1 AND "sessionId" = ANY($2::text[]) AND NOT (COALESCE("meta"->>'state', '') = 'observed' OR COALESCE("meta"->>'outcome', '') = 'observed') GROUP BY "sessionId"`,
            since,
            nonCodingPlainIds,
          ).catch(() => [])
        : Promise.resolve([]),
      typeof p?.loopMetric?.findMany === 'function'
        ? p.loopMetric.findMany({
            where: { kind: 'ux_ttft', createdAt: { gte: since } },
            orderBy: { createdAt: 'desc' },
            take: 1000,
            select: { sessionId: true, value: true, meta: true, createdAt: true },
          }).catch(() => [])
        : Promise.resolve([]),
    ]);

    const guardStrikes: Record<string, number> = {};
    for (const row of (strikeRows as any[]) ?? []) {
      if (row?.chat_id) guardStrikes[String(row.chat_id)] = Number(row.cnt ?? 0);
    }
    for (const row of (parentRows as any[]) ?? []) {
      if (row?.id) {
        parentMap.set(String(row.id), {
          isSupervisor: Boolean(row.isSupervisor),
          isProjectSupervisor: Boolean(row.isProjectSupervisor),
          codingState: row.codingState ?? null,
        });
      }
    }

    const slowCoding: UxScanSlowCodingRow[] = [];
    for (const r of childRuns as any[]) {
      if (!r?.sessionId || !r?.createdAt || !r?.finishedAt) continue;
      const dur = Math.round((new Date(r.finishedAt).getTime() - new Date(r.createdAt).getTime()) / 1000);
      if (Number.isFinite(dur) && dur >= (thresholds?.slowCodingSec ?? UX_SLOW_CODING_SEC)) {
        // fe572232 scope stamp: the run's own trigger record (agent_runs.input)
        // plus the parent/repo shape resolved above.
        const child = childChats.find((c) => c.id === String(r.sessionId));
        const parent = child?.parentChatId ? parentMap.get(child.parentChatId) : undefined;
        const input = (r.input && typeof r.input === 'object')
          ? (r.input as Parameters<typeof isHumanTypedRunInput>[0])
          : null;
        slowCoding.push({
          chatId: String(r.sessionId),
          title: childMap.get(String(r.sessionId)) ?? null,
          durationSec: dur,
          createdAt: r.createdAt,
          scope: {
            parentIsSupervisor: Boolean(parent && (parent.isSupervisor || parent.isProjectSupervisor)),
            parentIsCoding: Boolean(parent?.codingState),
            repoBacked: REPO_BACKED_PROVIDERS.has(String(child?.codingState?.project?.repoProvider ?? '')),
            // M1 (review): delegate to isHumanTypedRunInput — an explicit fleet
            // origin ('agent'|'webhook'|'schedule'|'hook') is machine; otherwise
            // the executor's userTurnAt anchor; and the message text must not be
            // machine-authored. Accepted recall holes (documented): steer-recovery
            // and owner-answer-continuation runs carry machine origins by platform
            // design — the parent/repo legs carry the production classification
            // regardless, so a machine-origin stamp never excludes alone a row
            // the audit shapes would count.
            machineOrigin: !isHumanTypedRunInput(input),
          },
        });
      }
    }

    // Fail-closed Ghost & child privacy resolution for MessageFeedback (which has no FK to CrossModelChat
    // when messageId is null or userId is null) and non-guest ux_ttft rows (which do not always stamp ghost/isChild in meta).
    const rawThumbsDown = (thumbsDown as any[]) ?? [];
    const rawChatLatencyRows = (chatLatencyRows as any[]) ?? [];
    const privacyCheckIds = [
      ...new Set([
        ...rawThumbsDown
          .map((r) => (typeof r?.chatId === 'string' ? r.chatId : ''))
          .filter(Boolean),
        ...rawChatLatencyRows
          .map((r) => (typeof r?.sessionId === 'string' ? r.sessionId : ''))
          .filter((id) => Boolean(id) && !id.startsWith('anon-')),
      ]),
    ];
    const verifiedSafeChatIds = new Set<string>();
    if (privacyCheckIds.length && typeof p?.crossModelChat?.findMany === 'function') {
      const safeChatRows = await p.crossModelChat.findMany({
        where: { id: { in: privacyCheckIds }, ghostMode: false, user: { isChild: false } },
        select: { id: true },
      }).catch(() => []);
      for (const c of (safeChatRows as any[]) ?? []) {
        if (c?.id) verifiedSafeChatIds.add(String(c.id));
      }
    }

    const safeThumbsDown: UxScanFeedbackRow[] = rawThumbsDown.filter((row) => {
      const cid = typeof row?.chatId === 'string' ? row.chatId : '';
      return Boolean(cid) && verifiedSafeChatIds.has(cid);
    });

    const chatLatencies: UxScanChatLatencyRow[] = [];
    for (const row of rawChatLatencyRows) {
      const m = (row?.meta && typeof row.meta === 'object') ? (row.meta as Record<string, unknown>) : {};
      if (m.synthetic === true || m.synthetic === 'true') continue;
      if (m.ghost === true || m.ghost === 'true' || m.ghostMode === true || m.ghostMode === 'true' || m.isChild === true || m.isChild === 'true') continue;
      const sid = typeof row?.sessionId === 'string' ? row.sessionId : '';
      if (!sid) continue;
      const isGuest = sid.startsWith('anon-');
      if (!isGuest && !verifiedSafeChatIds.has(sid)) continue;
      const completionMs = Number(m.completionMs ?? row?.value);
      if (!Number.isFinite(completionMs) || completionMs <= 0) continue;
      chatLatencies.push({
        sessionId: sid,
        completionMs,
        ttftMs: m.ttftMs != null && Number.isFinite(Number(m.ttftMs)) ? Number(m.ttftMs) : null,
        planLane: typeof m.planLane === 'string' ? m.planLane : null,
        ranLane: typeof m.ranLane === 'string' ? m.ranLane : null,
        mode: typeof m.mode === 'string' ? m.mode : null,
        webToolCalls: Number.isFinite(Number(m.webToolCalls)) ? Number(m.webToolCalls) : 0,
        guest: Boolean(m.guest),
        synthetic: false,
        createdAt: row.createdAt ?? now,
      });
    }

    const summary = classifyUxFriction({
      windowHours,
      messages: messages as UxScanMessageRow[],
      thumbsDown: safeThumbsDown,
      slowCoding,
      chatLatencies,
      toolReceipts: toolReceipts as UxScanToolReceiptRow[],
      guardStrikes,
      supervisorChatIds: supIds,
      thresholds,
    });

    if (opts?.diagnoseWithLlm && summary.findings.length > 0) {
      await diagnoseUxFrictionChatsWithLlm(summary, messages as UxScanMessageRow[], {
        maxChats: opts.maxLlmChats ?? 3,
      }).catch(() => {});
    }

    return summary;
  } catch {
    return empty;
  }
}

const hhmmz = (d: Date) => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}Z`;

/** Render one concise `[PRODUCT ALERT — user UX friction]` wake for the Fleet Supervisor. Pure. */
export function renderUxFrictionAlert(summary: UxFrictionSummary, now: Date): string {
  const top = summary.findings.slice(0, 4);
  const lines = top.map((f, i) => `${i + 1}. [P${f.priority} · ${f.kind}] ${f.summary}\n   → ${f.action}`);
  return (
    `[PRODUCT ALERT — user UX friction] In the last ${summary.windowHours} h (as of ${hhmmz(now)}, across ${summary.activeHumanChats} active human chat(s)), ` +
    `the conversation-level UX sensor detected ${summary.findings.length} real-user friction signal(s):\n` +
    lines.join('\n') +
    `\nPlaybook: read get_fleet_telemetry view 'productHealth' hours ${summary.windowHours} (inspect 'uxFriction'), audit the cited chat(s) and UI/backend seam, dispatch_platform_task or ship onto a batch train, and verify 'uxFriction.findings' drops to 0 post-deploy.`
  );
}

/** Map tripped UX friction findings into daily `[FRAMEWORK EVOLUTION]` candidates. Pure. */
export function uxFrictionToEvolutionFindings(summary: UxFrictionSummary): EvolutionFinding[] {
  return summary.findings
    .filter((f) => f.priority <= 2)
    .slice(0, 3)
    .map((f) => ({
      priority: f.priority,
      category: 'ux_friction' as const,
      summary: `User UX friction (${f.kind}): ${f.summary}`,
      action: f.action,
    }));
}
