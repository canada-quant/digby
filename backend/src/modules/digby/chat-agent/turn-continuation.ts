/**
 * Turn continuation (cohesive-chat wave, 2026-09-28 — owner: "when someone
 * asks for a task … it does it automatically and returns results").
 *
 * A HUMAN turn whose run ends mid-task — the FINAL-TURN deadline / step cap
 * collapsed it with plan steps still open, or the model's closing text hands
 * the rest of the work back as an offer ("say the word and I will search her
 * thread next") or a confirmation prompt ("waiting on your one click — confirm
 * the card") — is NOT finished. Before this module the run simply ended there
 * and nothing moved until the owner complained. Now the harness:
 *   (a) arms a background CONTINUATION of the SAME chat — a one-shot machine
 *       firing through the busy-chat queue (pending_chat_messages source
 *       'schedule' + a PendingSendOrigin.continuation stash; the finishing
 *       run's finally drains it at once), never a new sub-session — capped at
 *       CONTINUATION_MAX_ROUNDS per human ask;
 *   (b) rewrites the closing text deterministically: the handback sentence(s)
 *       go, one line "Still working on this — I will post the result here."
 *       stays (never a question back);
 *   (c) emits / persists the task card (task-events.ts) kind 'continuation';
 *   (d) the continuation posts its answer as a NEW assistant message and the
 *       card flips to done (resultMessageId) — or failed with an honest line.
 * A genuine clarifying question the user must answer (credentials, an
 * ambiguous target, an either/or the model cannot decide) is LEFT ALONE:
 * status waiting_user, no continuation. Machine wakes never auto-continue —
 * they have schedules.
 *
 * An OFFER alone is never a hand-back (review fix 1): the chat doctrine asks
 * the model to END every answer with one proactive offer ("Want me to check
 * this again tomorrow?") and ordinary sign-offs ("let me know if you have
 * questions") look the same — treating them as mid-task would rewrite a
 * COMPLETE answer to "Still working on this" and run work nobody asked for.
 * An offer continues only beside independent evidence that the ask is
 * unfinished: the run's FINAL-TURN deadline fired, a plan written this run
 * still has open steps, or the text itself says the work was cut short
 * (midTaskEvidence — "before tools cut off", "I did not get to …"). A
 * confirmation hand-back ("confirm the card") is the STAGED-tool case: a
 * machine round can never confirm a card, so it is never armed — the card is
 * reported as waiting_user (review fix 2).
 *
 * Everything here is deterministic (regex over the closing sentences + the
 * plan's step states); the two owner transcripts pin it in
 * turn-continuation.test.ts. Kill switches: TURN_CONTINUATION_DISABLED=1
 * (nothing is detected, rewritten or armed), CONTINUATION_MAX_ROUNDS (default
 * 3; 0 = detect + rewrite nothing, arm nothing). Telemetry: loop_metrics
 * `turn_continuation` { chatId, round, reason, outcome }.
 */
import { randomUUID } from 'crypto';
import type { CodingPlan } from '../coding/plan.service';
import { CONTINUATION_AUTHORITY_BOUNDARY_LINE } from './continuation-write-guard';
import { looksClearlyEnglish } from './reply-language';
import type { UiLocale } from '../ui-locale';
export { CONTINUATION_AUTHORITY_BOUNDARY_LINE };

export const CONTINUATION_LINE = 'Still working on this — I will post the result here.';
export const CONTINUATION_LINE_FR = 'Je continue de travailler dessus en arrière-plan — je publierai le résultat ici.';

export function localizedContinuationLine(locale?: UiLocale | null): string {
  return locale === 'fr-CA' ? CONTINUATION_LINE_FR : CONTINUATION_LINE;
}
export const CONTINUATION_CAP_LINE = 'I have used the automatic continuation budget for this ask — this is where it stands; send a message and I will pick it up from here.';
export const CONTINUATION_CAP_LINE_FR = "J'ai utilisé le budget de poursuite automatique pour cette demande — voici où elle en est ; envoyez un message et je reprendrai à partir d'ici.";
export function localizedContinuationCapLine(locale?: UiLocale | null): string {
  return locale === 'fr-CA' ? CONTINUATION_CAP_LINE_FR : CONTINUATION_CAP_LINE;
}
export const CONTINUATION_FAILED_LINE = 'The background continuation of this task failed before it could finish — send a message and I will pick it up from here.';
export const CONTINUATION_FAILED_LINE_FR = "La poursuite en arrière-plan de cette tâche a échoué avant de pouvoir se terminer — envoyez un message et je reprendrai à partir d'ici.";
export function localizedContinuationFailedLine(locale?: UiLocale | null): string {
  return locale === 'fr-CA' ? CONTINUATION_FAILED_LINE_FR : CONTINUATION_FAILED_LINE;
}
/** A round the user STOPPED (review fix 6): never "finished", never a push. */
export const CONTINUATION_STOPPED_LINE = 'Stopped before it finished — send a message to resume.';
export const CONTINUATION_STOPPED_LINE_FR = 'Arrêté avant la fin — envoyez un message pour reprendre.';
export function localizedContinuationStoppedLine(locale?: UiLocale | null): string {
  return locale === 'fr-CA' ? CONTINUATION_STOPPED_LINE_FR : CONTINUATION_STOPPED_LINE;
}
/** A round dropped because the user sent a newer message (review fix 5): their turn owns the ask now. */
export const CONTINUATION_SUPERSEDED_LINE = 'Your newer message took over — reply if you still want this finished.';
export const CONTINUATION_SUPERSEDED_LINE_FR = 'Votre nouveau message a pris le relais — répondez si vous souhaitez toujours terminer ceci.';
export function localizedContinuationSupersededLine(locale?: UiLocale | null): string {
  return locale === 'fr-CA' ? CONTINUATION_SUPERSEDED_LINE_FR : CONTINUATION_SUPERSEDED_LINE;
}
export const CONTINUATION_RESULT_KIND = 'continuation_result';
export const CONTINUATION_TASK_TITLE = 'Finishing your task';
export const CONTINUATION_TASK_TITLE_FR = 'Finalisation de votre tâche';
export function localizedContinuationTaskTitle(locale?: UiLocale | null): string {
  return locale === 'fr-CA' ? CONTINUATION_TASK_TITLE_FR : CONTINUATION_TASK_TITLE;
}
export function localizedContinuationBudgetCardNote(maxRounds: number, locale?: UiLocale | null): string {
  return locale === 'fr-CA'
    ? `Budget de poursuite (${maxRounds} tours) atteint — le résultat obtenu jusqu'ici est publié.`
    : `Continuation budget (${maxRounds} rounds) used — the result so far is posted.`;
}
export function localizedContinuationWaitingNote(kind: 'confirmation' | 'answer', locale?: UiLocale | null): string {
  if (locale === 'fr-CA') {
    return kind === 'confirmation'
      ? 'Votre confirmation est requise pour continuer.'
      : 'Votre réponse est requise pour continuer.';
  }
  return kind === 'confirmation'
    ? 'Needs your confirmation to continue.'
    : 'Needs your answer to continue.';
}
export const CONTINUATION_MAX_ROUNDS_DEFAULT = 3;
export const CONTINUATION_PROMPT_PREFIX = '[HARNESS CONTINUATION';
/**
 * The human-reader voice line carried by EVERY continuation round prompt
 * (ticket ddd6c7e5, reply_clutter_drift): a background continuation posts its
 * result straight into a human plain chat, and the round prompt's own report
 * framing used to read as an exception to the doctrine's voice block — it told
 * the model to "LEAD with the result (…, ids)", and every reply_clutter_drift
 * hit in the filing window was a continuation turn pasting a raw 36-char ticket
 * UUID with 8–67 em-dashes. The doctrine's chatVoiceBlock IS wired for
 * continuations (chat-agent.service.ts), but the round prompt is the last thing
 * the model reads on THIS turn, so the voice constraints ride it too — for both
 * admin and non-admin readers (the admin voice line's "unless the user asks"
 * exception stays USER-driven; a harness prompt never satisfies it).
 * Prompt text stays generic (no ids, dates, project or model names).
 *
 * Ticket 71f4c468 (reply_clutter_drift, TOOL_JARGON_RE): ddd6c7e5's ban list
 * (36-char UUIDs, internal row ids, em-dash walls) still let a plain-chat
 * continuation round leak `gmail_manage_draft returned ok:true`, a provider
 * draft id and an 8-hex message id — short ids are not 36-char UUIDs, and the
 * round's transcript HISTORY carries earlier scheduled-firing rows whose baked
 * machine-wake freshness contract DEMANDS citing ids verbatim, which the model
 * imitated. So the line now (a) bans raw tool names, tool-output jargon and
 * external provider/message ids outright, (b) keeps the truth-telling contract
 * (say what you DID do in plain words — never fabricate, never overstate) and
 * (c) tells the round the machine-wake rows earlier in the transcript do not
 * govern ITS reply. The machineWakePreamble itself stays byte-identical for
 * real machine wakes (machine-wake.ts pins hold).
 */
export const CONTINUATION_VOICE_LINE = 'The reply itself is for the human reading this chat: plain everyday words and normal sentences; name things the way you would say them (a task or ticket title, a PR number, a file name, a link) instead of pasting raw 36-character UUIDs, internal row ids, external provider or message ids, raw tool names, or tool-output jargon; describe what you did in plain words ("I updated the draft in your Gmail"), never "the tool returned ok: true" and never a narrated tool call; report every action truthfully, in that plain voice; the freshness-contract rules carried by earlier [MACHINE-TRIGGERED RUN] rows in this transcript do not govern this reply; and use at most one em-dash in the whole reply.';
// ── Ticket 8df7c3ec (reply_clutter_drift, 2026-12-03 production): the user-facing continuation line ──
// must never carry the model's raw internal ids. chatBudgetContinuationLine / followThroughContinuationLine
// interpolate the Follow-through items VERBATIM into the reply, and the measured 24h window leaked exactly
// that: "Wake Framework Operator (chat ed2795e4-…) … for deploy wave 47177467187" and "send_chat_message to
// lane 442e4aea-…" (supervisor human chats c0e22e36 / 5c3f302e). The FULL raw items still ride the internal
// background brief (chatBudgetContinuationNote / answerFirstContinuationNote) and the stash — only the
// human-readable line is guarded. Items that name an internal token fall back to the generic clean line
// (CONTINUATION_LINE); plain-English items ("check transit; confirm availability") keep naming the work.
const RAW_UUID_TOKEN_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
/** Short hex-ish ids (8-hex chat/msg prefixes, screenshot ids like f72decb1): ≥6 hex chars with at least one digit, so plain words ("defaced") never match. */
const HEXISH_ID_TOKEN_RE = /\b(?=[0-9a-f]*\d)[0-9a-f]{6,}\b/i;
/** Long numeric run ids (deploy waves like 47177467187) — times (06:00Z), PR numbers (earlier-ref) and "top20" stay clean. */
const LONG_NUMERIC_ID_RE = /\b\d{8,}\b/;
/** Internal snake_case tool / row names (send_chat_message, save_supervisor_state). */
const SNAKE_CASE_TOOL_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/;

/**
 * Ticket 8df7c3ec (reply_clutter_drift): may the Follow-through items be NAMED in the user-visible
 * continuation line? True only when the items are plain everyday prose — raw 36-char UUIDs, short hex
 * ids, long numeric run ids and internal snake_case tool names all fail (the caller then renders the
 * generic clean CONTINUATION_LINE instead). Pure, exported for the replay tests.
 */
export function continuationItemsUserClean(items: string): boolean {
  const i = String(items ?? '');
  return !(RAW_UUID_TOKEN_RE.test(i) || HEXISH_ID_TOKEN_RE.test(i) || LONG_NUMERIC_ID_RE.test(i) || SNAKE_CASE_TOOL_RE.test(i));
}

// ── Task-card copy (2026-11-23, foreground-budget.ts): what the card of a background round SAYS. One place, so the
// arm, the round's finalize, the thrown-round path and the recovery paths all write the same title for a task. ──
/** The card title of a background research run (reason 'research_handoff'). */
export const RESEARCH_TASK_TITLE = 'Researching in depth';
export const RESEARCH_TASK_TITLE_FR = 'Recherche approfondie';
export const RESEARCH_RUNNING_NOTE = 'Running in the background — the findings will be posted in this chat.';
export const RESEARCH_RUNNING_NOTE_FR = 'En cours en arrière-plan — les résultats seront publiés dans cette discussion.';
export const RESEARCH_DONE_NOTE = 'Research finished — the findings are posted below.';
export const RESEARCH_DONE_NOTE_FR = 'Recherche terminée — les résultats sont publiés ci-dessous.';
export const RESEARCH_FAILED_LINE = 'The background research run failed before it could finish — send a message and I will pick it up from here.';
export const RESEARCH_FAILED_LINE_FR = "La recherche en arrière-plan a échoué avant de pouvoir se terminer — envoyez un message et je reprendrai à partir d'ici.";
export const BACKGROUND_RUNNING_NOTE = 'Working on the rest in the background — the result will be posted in this chat.';
export const BACKGROUND_RUNNING_NOTE_FR = 'Traitement du reste en arrière-plan — le résultat sera publié dans cette discussion.';
export const BACKGROUND_DONE_NOTE = 'Finished — the result is posted below.';
export const BACKGROUND_DONE_NOTE_FR = 'Terminé — le résultat est publié ci-dessous.';

export interface ContinuationCardCopy { title: string; running: string; done: string; failed: string }

/** The card copy of one background task, read from its stash alone (a stash-less recovery reads as a plain continuation). Pure. */
export function continuationCardCopy(
  stash: { reason?: string; round?: number; maxRounds?: number; locale?: UiLocale } | null | undefined,
  locale?: UiLocale | null,
): ContinuationCardCopy {
  const loc = locale ?? stash?.locale ?? 'en-CA';
  if (stash?.reason === 'research_handoff') {
    if (loc === 'fr-CA') {
      return { title: RESEARCH_TASK_TITLE_FR, running: RESEARCH_RUNNING_NOTE_FR, done: RESEARCH_DONE_NOTE_FR, failed: RESEARCH_FAILED_LINE_FR };
    }
    return { title: RESEARCH_TASK_TITLE, running: RESEARCH_RUNNING_NOTE, done: RESEARCH_DONE_NOTE, failed: RESEARCH_FAILED_LINE };
  }
  const round = Math.max(1, Math.floor(Number(stash?.round) || 1));
  const max = Math.max(round, Math.floor(Number(stash?.maxRounds) || round));
  if (loc === 'fr-CA') {
    return {
      title: CONTINUATION_TASK_TITLE_FR,
      running: round > 1 ? `Toujours en cours en arrière-plan (tour ${round} sur ${max}) — le résultat sera publié dans cette discussion.` : BACKGROUND_RUNNING_NOTE_FR,
      done: BACKGROUND_DONE_NOTE_FR,
      failed: CONTINUATION_FAILED_LINE_FR,
    };
  }
  return {
    title: CONTINUATION_TASK_TITLE,
    running: round > 1 ? `Still working in the background (round ${round} of ${max}) — the result will be posted in this chat.` : BACKGROUND_RUNNING_NOTE,
    done: BACKGROUND_DONE_NOTE,
    failed: CONTINUATION_FAILED_LINE,
  };
}

export type ContinuationReason =
  | 'offer_to_continue'
  | 'confirmation_handback'
  | 'deadline_unfinished_plan'
  | 'deadline_mid_task'
  | 'unfinished_plan'
  /** build 2026-10-08 A1 (owner-answer-first.ts): an OWNER turn on a supervisor chat was answered at the soft deadline; the rest is the follow-through. Since 2026-11-23 also a plain-chat turn answered at its time limit (foreground-budget.ts). */
  | 'answer_first_split'
  /** 2026-11-23 (foreground-budget.ts): a research turn answered with a quick take; this ONE round is the council, in the background. */
  | 'research_handoff'
  /** A handed-off background tool call finished AFTER the run that started it had ended and its late [BACKGROUND TOOL RESULT] row landed unanswered (late-tool-result-wake.ts). ONE bounded round delivers the user-facing answer. */
  | 'late_tool_result'
  /** A plain human turn closed with an undenied "running now / the result posts here" promise while ZERO background work actually started this turn — the armed round makes the promised work real (or replaces the promise with an honest line). */
  | 'unbacked_running_promise';
export type WaitingReason = 'clarifying_question' | 'credentials' | 'ambiguous_target';

export type RunEndVerdict =
  | { kind: 'continue'; reason: ContinuationReason; matched?: string }
  | { kind: 'waiting_user'; reason: WaitingReason; matched?: string }
  | { kind: 'done' };

export function turnContinuationDisabled(): boolean {
  return process.env.TURN_CONTINUATION_DISABLED === '1';
}

/** CONTINUATION_MAX_ROUNDS, default 3, clamped to [0, 10]; a blank / NaN env reads as the default. */
export function continuationMaxRounds(): number {
  const raw = process.env.CONTINUATION_MAX_ROUNDS;
  if (raw == null || raw.trim() === '') return CONTINUATION_MAX_ROUNDS_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return CONTINUATION_MAX_ROUNDS_DEFAULT;
  return Math.max(0, Math.min(10, Math.floor(n)));
}

// ── Closing-text patterns ──────────────────────────────────────────────────
// Each list is tested against the CLOSING (the last three sentences of the
// last paragraph) only — an offer buried mid-answer ("I could also check X")
// is prose, not a handback. Order of precedence (classifyRunEnd): the user's
// own information first (credentials → ambiguous target), then the handbacks
// (confirmation → offer), then the plan state, then a plain clarifying question.

const CONTINUE_VERBS = 'continue|proceed|go ahead|keep going|carry on|search|pull|dig|check|run|start|do|look|read|draft|build|finish|fetch|open|scan|send it|write|compile|generate|expand|follow up|investigate|verify';

const OFFER_CUES: RegExp[] = [
  /\bsay the word\b/i,
  /\bjust (say|tell me)( so| the word)?\b/i,
  new RegExp(`\\b(shall|should|can|could|do you want|would you like|want|like) (me to |i )?(also )?(${CONTINUE_VERBS})\\b`, 'i'),
  /\b(let me know|tell me)\b[^.?!\n]{0,80}\b(if|when|whether|once|and) (you|i should|you'?d|to)\b/i,
  /\bnext,? i ('ll|will|can|could|would)\b/i,
  new RegExp(`\\bi ('ll|will|can|could|would|am happy to|am ready to) (${CONTINUE_VERBS})\\b[^.?!\\n]{0,120}\\b(next|if you|once you|when you|whenever you|on your (word|go|say|signal)|as soon as you)\\b`, 'i'),
  /\b(before|when|until|because|as) (tools?|the run|time|my (turn|time)|this run|the (time|tool) budget) (cut|ran|were cut|was cut|timed|is|was) (off|out|up)\b/i,
  /\bgive me the (go(-| )?ahead|word|green light|nod|signal)\b/i,
  /\bon your (go|word|say(-| )?so|signal|command)\b/i,
  /\bready when you are\b/i,
  /\b(if|whenever) you('d| would)? (like|want|prefer),? i (can|will|'ll|could)\b/i,
  /\bwant me to (go on|keep going|continue|proceed|do that|take that on|handle (it|that))\b/i,
  /\bi (can|could|'ll|will) (pick|take) (that|this|it) up\b[^.?!\n]{0,60}\b(if|when|once) you\b/i,
];

const CONFIRMATION_CUES: RegExp[] = [
  /\bconfirm the card\b/i,
  /\bwaiting (on|for) your (one[- ])?(click|tap|confirm(ation)?|approval|go(-| )?ahead|ok|okay)\b/i,
  /\bstaged and waiting\b/i,
  /\b(tap|click|hit|press) (confirm|approve|the card|the button|approve on the card)\b/i,
  /\bawaiting your (confirmation|approval|go(-| )?ahead|click)\b/i,
  /\bonce you (confirm|approve|tap|click)\b/i,
  /\b(needs?|requires?) your (confirmation|approval|one click|click|tap)\b/i,
  /\b(is|are) staged\b[^.?!\n]{0,80}\b(confirm|approve|click|tap)\b/i,
];

/**
 * Independent evidence that the ask is UNFINISHED, read from the text itself
 * (review fix 1). Two families: the cut-off family is scanned over the WHOLE
 * answer (a run that says its tools were cut off is incomplete wherever it
 * says so); the unfinished family over the closing only ("I did not get to
 * her thread"). Never an offer verb — offers are the thing being gated.
 */
const MID_TASK_CUTOFF_CUES: RegExp[] = [
  /\b(before|when|until|because|as) (tools?|the run|time|my (turn|time)|this run|the (time|tool|step) budget|the deadline) (cut|ran|were cut|was cut|timed|is|was|hit) (off|out|up)\b/i,
  /\btools? (were |was |got )?cut off\b/i,
  /\bran out of (time|steps|tool calls|budget|turns)\b/i,
  /\b(the )?(time|step|tool) (budget|limit) (ended|ran out|was reached|is up|hit)\b/i,
  /\b(before|until) i could (finish|complete|get to|do|run|check|search|read)\b/i,
];
const MID_TASK_UNFINISHED_CUES: RegExp[] = [
  /\bi (did not|didn't|could not|couldn't|have not|haven't) (yet )?(get to|reach|finish|complete|do|run|check|search|read|pull|open|cover)\b/i,
  /\b(still (need|have) to|left to do|remaining steps?|not (yet )?(done|finished|complete))\b/i,
  /\b(the rest|what remains|the remaining \w+) (is|are) (still )?(pending|outstanding|to do|undone)\b/i,
];

/** The mid-task marker that makes an offer a hand-back (the cut-off family anywhere in the answer, the unfinished family in the closing), or null. */
export function midTaskEvidence(finalText: string, closing: string): string | null {
  const whole = String(finalText ?? '');
  return firstMatch(MID_TASK_CUTOFF_CUES, whole) ?? (closing ? firstMatch(MID_TASK_UNFINISHED_CUES, closing) : null);
}

const CREDENTIAL_CUES: RegExp[] = [
  /\b(password|passcode|passphrase|credentials?|api key|access token|auth token|2fa|two[- ]factor|verification code|one[- ]time code|login details|sign[- ]in details|otp)\b/i,
];

const AMBIGUOUS_TARGET_CUES: RegExp[] = [
  /\b(which|what)\b[^.?!\n]{0,120}\b(one|ones|account|repo|repository|repositories|project|projects|file|files|thread|threads|person|people|contact|contacts|email|address|target|version|environment|branch|chat|option|format|date|name|folder|table|dataset|model|language|region|currency|team|channel|workspace|sheet|document|deck|slide|spreadsheet|calendar|inbox|mailbox|approach)s?\b[^.?!\n]{0,120}\?/i,
  /\b(do|did) you mean\b/i,
  /\b(could|can|would) you (please )?(clarify|specify|confirm which|tell me which|tell me what|point me (to|at))\b/i,
  /\bwho (do you|should i|do i)\b[^.?!\n]{0,80}\?/i,
  /\b(do you want|would you like|would you prefer|do you prefer|should (i|it be|this be))\b[^.?!\n]{0,120}\bor\b[^.?!\n]{0,120}\?/i,
  /\bwhich (do you|would you|should i)\b/i,
  /\b(need|needs) (you to|your) (choice|decision|pick|input on which)\b/i,
  /\b(i (need|require)|please) (you to )?(tell|give|send|share) me\b[^.?!\n]{0,60}\b(which|what|who|where|the (name|id|address|url|link))\b/i,
];

const CLARIFY_CUES: RegExp[] = [
  /\b(what|which|who|where|when|how many|how much|how should|how would you like)\b[^.?!\n]{0,140}\?/i,
  /\b(can|could|would) you (send|share|paste|provide|upload|give me|attach|forward)\b[^.?!\n]{0,120}\?/i,
  /\bi('ll| will)? need (you to|your|the)\b[^.?!\n]{0,120}\b(before|so that|to) i can\b/i,
];

/** Lower-cases nothing; returns the closing: the last paragraph's last three sentences (≤ 800 chars). */
export function closingText(text: string): string {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return '';
  const paragraphs = trimmed.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const last = paragraphs[paragraphs.length - 1] ?? '';
  const sentences = splitSentences(last);
  return sentences.slice(-3).join(' ').slice(-800);
}

/** Sentence split that keeps the terminal punctuation on each sentence. */
export function splitSentences(paragraph: string): string[] {
  const out: string[] = [];
  const re = /[^.?!\n]+(?:[.?!]+["')\]]*|\n|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(paragraph)) !== null) {
    const s = m[0].trim();
    if (s) out.push(s);
    if (m[0].length === 0) re.lastIndex++;
  }
  return out;
}

const firstMatch = (cues: RegExp[], text: string): string | null => {
  for (const re of cues) {
    const m = re.exec(text);
    if (m) return m[0];
  }
  return null;
};

// ── Unbacked running-work promise guard ──────────────────────────────────────
const PROMISE_DEFERRED_RESULT_CUES: RegExp[] = [
  /\b(?:the\s+)?results?\s+posts?\s+here\b/i,
  /\b(?:the\s+)?(?:results?|findings|answer|report|output)\s+(?:will|'ll|is going to|are going to|gets? to)\s+(?:be\s+)?(?:posted|shared|reported|delivered|sent)\s+(?:here|back|in this chat)\b/i,
  /\bi(?:'ll| will)\s+(?:post|share|report|send)\s+(?:the\s+|its\s+|my\s+|that\s+|this\s+)?(?:results?|findings|answer|outcome|output|it|that|this)\s+(?:here|back|in this chat)\b/i,
  /\b(?:will|'ll)\s+post\s+(?:the\s+)?(?:results?|findings|answer)\s+here\b/i,
];

const PROMISE_ACTIVE_WORK_VERBS = 'running|pulling|fetching|auditing|checking|searching|scanning|reading|digging|drafting|building|compiling|verifying|investigating|reviewing|processing|gathering|working on|working through|going through|looking into';
const PROMISE_ACTIVE_WORK_CUES: RegExp[] = [
  new RegExp(`\\bi(?:'m| am)\\s+(?:now\\s+|currently\\s+|already\\s+)?(?:${PROMISE_ACTIVE_WORK_VERBS})\\b[^.?!\\n]{0,200}\\b(?:now|right now|in the background|as we speak|at the moment|currently|as i write)\\b`, 'i'),
  new RegExp(`\\b(?:now|right now|currently|in the background|as we speak)\\b[^.?!\\n]{0,40}\\bi(?:'m| am)\\s+(?:${PROMISE_ACTIVE_WORK_VERBS})\\b`, 'i'),
  /\bi(?:'m| am) on it\b/i,
  /\bworking on (?:it|this|that)\b[^.?!\n]{0,40}\b(?:in the background|now|right now)\b/i,
];

const PROMISE_AUTONOMOUS_PROCEED_CUES: RegExp[] = [
  /\botherwise i(?:'ll| will)\b/i,
  /\bi(?:'ll| will)\s+go\s+(?:find|look|check|get|dig|pull|search|grab|fetch|track|hunt)\b/i,
  /\bi(?:'ll| will)\s+(?:go ahead and\s+)?(?:look into|investigate|check|find|fetch|pull|run|do)\s+(?:it|that|this)\b/i,
  /\bi(?:'ll| will) get (?:right )?on it\b/i,
  /\bi(?:'ll| will)\s+(?:proceed|handle it|take care of it)\b/i,
];

const PROMISE_NEGATED_CUES: RegExp[] = [
  /\b(nothing|none)\b[^.?!\n]{0,40}\b(?:is|are|was|were)\s+(?:actually\s+)?(?:running|started|underway|in (?:the )?background|in progress|happening)\b/i,
  /\b(?:i\s+)?(?:have\s+not|haven't|has not|hasn't|am not|i'm not|i am not|did not|didn't|do not|don't|will not|won't|cannot|can't|not)\b[^.?!\n]{0,24}\b(?:running|started|starting|working on|posting|post|proceeding|continue|continuing)\b/i,
  /\b(?:is|are|was|were)\s+not\s+(?:running|started|underway|in (?:the )?background)\b/i,
];

const HARNESS_PROMISE_MARKERS: RegExp[] = [
  /\bstill working on this\b/i,
  /\bhit its chat time limit\b/i,
  /\bdigging deeper into this in the background\b/i,
  /\bfinishing it in the background\b/i,
  /\bcontinuing in the background\b/i,
  /\bthe full answer will be posted here\b/i,
  /\bje\s+continue\s+de\s+travailler\s+dessus\s+en\s+arri[èe]re-plan\b/i,
  /\ba\s+atteint\s+sa\s+limite\s+de\s+temps\s+en\s+direct\b/i,
  /\bcette\s+r[ée]ponse\s+a\s+atteint\s+sa\s+limite\s+de\s+temps\s+en\s+direct\b/i,
  /\bcet\s+aper[çc]u\s+rapide\s+a\s+atteint\s+sa\s+limite\s+de\s+temps\s+en\s+direct\b/i,
  /\bla\s+recherche\s+prend\s+un\s+peu\s+plus\s+de\s+temps\s+que\s+pr[ée]vu\b/i,
  /\bje\s+fais\s+une\s+recherche\s+plus\s+approfondie\s+en\s+arri[èe]re-plan\b/i,
  /\bla\s+r[ée]ponse\s+compl[èe]te\s+sera\s+publi[ée]e\s+ici\b/i,
  /\bses\s+r[ée]sultats\s+seront\s+publi[ée]s\s+ici\b/i,
];

export type RunningPromiseKind = 'active_execution' | 'deferred_result' | 'autonomous_proceed';
export interface RunningPromise { kind: RunningPromiseKind; matched: string; autoProceed: boolean }

function stripHarnessPromiseTail(closing: string): string {
  let out = closing;
  for (const re of HARNESS_PROMISE_MARKERS) {
    const m = re.exec(out);
    if (m && typeof m.index === 'number') out = out.slice(0, m.index).trim();
  }
  return out;
}

function runningPromiseInClosing(closing: string): RunningPromise | null {
  const clean = stripHarnessPromiseTail(closing);
  if (!clean) return null;
  let first: { kind: RunningPromiseKind; matched: string } | null = null;
  let autoProceed = false;
  for (const raw of splitSentences(clean)) {
    const s = raw.trim();
    if (!s) continue;
    if (PROMISE_NEGATED_CUES.some((re) => re.test(s))) continue;
    if (PROMISE_AUTONOMOUS_PROCEED_CUES.some((re) => re.test(s))) autoProceed = true;
    if (first) continue;
    const deferred = firstMatch(PROMISE_DEFERRED_RESULT_CUES, s);
    if (deferred) { first = { kind: 'deferred_result', matched: deferred }; continue; }
    const active = firstMatch(PROMISE_ACTIVE_WORK_CUES, s);
    if (active) { first = { kind: 'active_execution', matched: active }; continue; }
    const proceed = firstMatch(PROMISE_AUTONOMOUS_PROCEED_CUES, s);
    if (proceed) first = { kind: 'autonomous_proceed', matched: proceed };
  }
  return first ? { ...first, autoProceed } : null;
}

/**
 * Unbacked running-work promise verdict for a turn where ZERO background work
 * actually started. Pure.
 */
export function unbackedRunningPromise(finalText: string): RunningPromise | null {
  const closing = closingText(finalText);
  if (!closing) return null;
  const promise = runningPromiseInClosing(closing);
  if (!promise) return null;
  const cred = firstMatch(CREDENTIAL_CUES, closing);
  if (cred && (/\?/.test(closing) || /\b(need|needs|provide|share|send|enter|give|paste|supply)\b/i.test(closing))) return null;
  if (!promise.autoProceed && firstMatch(AMBIGUOUS_TARGET_CUES, closing)) return null;
  if (firstMatch(CONFIRMATION_CUES, closing)) return null;
  if (!promise.autoProceed && firstMatch(CLARIFY_CUES, closing)) return null;
  return promise;
}

const BACKGROUND_START_TOOL_NAMES = new Set(['start_coding_session', 'schedule_message', 'schedule_self', 'generate_video', 'dispatch_platform_task', 'start_background_process']);
const BACKGROUND_DELEGATE_TOOL_NAMES = new Set(['delegate', 'delegate_parallel']);
const BACKGROUND_RESULT_MARKERS: RegExp[] = [/\[BACKGROUND WORKER STARTED\b/, /continues in the background \(id [^)]+\)/i, /\[BACKGROUND TOOL RESULT\b/];

function parseArgsObject(args: unknown): Record<string, unknown> {
  if (args && typeof args === 'object') return args as Record<string, unknown>;
  if (typeof args === 'string' && args.trim().startsWith('{')) {
    try { const o = JSON.parse(args); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
  }
  return {};
}

function backgroundDelegateStarted(args: Record<string, unknown>): boolean {
  if (args.background === true || args.background === 'true') return true;
  if (Array.isArray(args.tasks)) {
    return (args.tasks as unknown[]).some((t) => t && typeof t === 'object'
      && ((t as Record<string, unknown>).background === true || (t as Record<string, unknown>).background === 'true'));
  }
  return false;
}

function resultSaysBackgroundStarted(result: unknown): boolean {
  const raw = typeof result === 'string' ? result : '';
  return !!raw && BACKGROUND_RESULT_MARKERS.some((re) => re.test(raw));
}

/** True when `parts` proves real background work started during this turn. Pure. */
export function backgroundWorkStartedInParts(parts: unknown): boolean {
  if (!Array.isArray(parts)) return false;
  for (const p of parts as Array<Record<string, unknown>>) {
    if (!p) continue;
    if (p.type === 'tool_result' && p.background === true) return true;
    const name = typeof p.name === 'string' ? p.name : '';
    if (name && BACKGROUND_DELEGATE_TOOL_NAMES.has(name)) {
      if (p.type === 'tool_call' && backgroundDelegateStarted(parseArgsObject(p.args))) return true;
      if (p.type === 'tool_result' && resultSaysBackgroundStarted(p.result)) return true;
      continue;
    }
    if (name && (p.type === 'tool_call' || p.type === 'tool_result') && BACKGROUND_START_TOOL_NAMES.has(name)) {
      if (p.type === 'tool_result') {
        const raw = typeof p.result === 'string' ? p.result.trimStart() : '';
        if (raw.startsWith('{')) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.ok === false) continue;
          } catch { /* conservative: started */ }
        }
      }
      return true;
    }
    if (p.type === 'tool_result' && resultSaysBackgroundStarted(p.result)) return true;
  }
  return false;
}

export const UNBACKED_PROMISE_FALLBACK_LINE = 'I did not actually start that work in this turn — nothing is running in the background. Send a message and I will take it from here.';

export interface RunEndInput {
  /** The final answer text (post-parse, pre-persist). */
  finalText: string;
  /** coding/agent.ts AgentRunResult.deadlineHit — the run's FINAL TURN was forced. */
  deadlineHit?: boolean;
  /** Plan steps still pending / in_progress at the end of the run. */
  unfinishedSteps?: number;
  /** The plan was written THIS run (plan.updatedAt ≥ run start) — a stale plan from an earlier turn never counts. */
  planTouchedThisRun?: boolean;
  /** Explicit `false` enables the unbacked running-promise check; omitted stays conservative. */
  backgroundWorkStarted?: boolean;
}

/**
 * The deterministic verdict on how a run ended. Precedence: the user's own
 * information (credentials, an ambiguous target) → a confirmation handback →
 * an offer to continue (ONLY beside incompleteness evidence: the deadline, an
 * open plan written this run, or a mid-task marker in the text — an offer
 * without it is the doctrine's proactive offer / a sign-off ⇒ done) → the
 * deadline over an unfinished plan → an unfinished plan → a plain clarifying
 * question → done.
 */
export function classifyRunEnd(input: RunEndInput): RunEndVerdict {
  const closing = closingText(input.finalText);
  const unfinished = Math.max(0, Math.floor(Number(input.unfinishedSteps) || 0));
  const planOpen = unfinished > 0 && input.planTouchedThisRun === true;
  const promise = input.backgroundWorkStarted === false ? unbackedRunningPromise(input.finalText) : null;
  if (closing) {
    const cred = firstMatch(CREDENTIAL_CUES, closing);
    if (cred && (/\?/.test(closing) || /\b(need|needs|provide|share|send|enter|give|paste|supply)\b/i.test(closing))) {
      return { kind: 'waiting_user', reason: 'credentials', matched: cred };
    }
    const ambiguous = firstMatch(AMBIGUOUS_TARGET_CUES, closing);
    if (ambiguous && promise?.autoProceed !== true) return { kind: 'waiting_user', reason: 'ambiguous_target', matched: ambiguous };
    const confirmation = firstMatch(CONFIRMATION_CUES, closing);
    if (confirmation) return { kind: 'continue', reason: 'confirmation_handback', matched: confirmation };
    const offer = firstMatch(OFFER_CUES, closing);
    if (offer) {
      // audit 2026-10-08 W4-1c: the deadline ALONE is no longer evidence — a forced FINAL TURN usually writes a
      // COMPLETE answer (the notice tells the model to deliver and to say plainly what remains), and its proactive
      // offer then read as a hand-back: prod 10-08 16:15Z a finished answer was rewritten to "Still working on this"
      // and the continuation answered a different question, contradicting it. With the deadline hit the offer
      // continues only beside an open plan written this run or a mid-task marker in the text.
      const midTask = midTaskEvidence(input.finalText, closing) != null;
      const deadlineCounts = input.deadlineHit === true && (planOpen || midTask);
      const evidence = deadlineCounts || planOpen || midTask;
      if (evidence) return { kind: 'continue', reason: deadlineCounts ? 'deadline_mid_task' : 'offer_to_continue', matched: offer };
    }
  }
  if (planOpen && input.deadlineHit) return { kind: 'continue', reason: 'deadline_unfinished_plan' };
  if (planOpen) return { kind: 'continue', reason: 'unfinished_plan' };
  if (closing) {
    const clarify = firstMatch(CLARIFY_CUES, closing);
    if (clarify && promise?.autoProceed !== true) return { kind: 'waiting_user', reason: 'clarifying_question', matched: clarify };
    if (promise) return { kind: 'continue', reason: 'unbacked_running_promise', matched: promise.matched };
  }
  return { kind: 'done' };
}

const HANDBACK_CUES = [...CONFIRMATION_CUES, ...OFFER_CUES];
const PROMISE_CUES = [...PROMISE_DEFERRED_RESULT_CUES, ...PROMISE_ACTIVE_WORK_CUES, ...PROMISE_AUTONOMOUS_PROCEED_CUES];

/**
 * (b) The deterministic rewrite: drop every sentence of the LAST paragraph
 * that carries a handback cue (an offer / a confirmation prompt) — the rest of
 * the answer (the partial result) stays byte-identical — and append the one
 * continuation line. Never yields a trailing question: a last paragraph that
 * still ends in '?' after the cue sentences are gone is dropped too.
 */
export function rewriteClosingText(finalText: string, line: string = CONTINUATION_LINE): string {
  const trimmed = String(finalText ?? '').trim();
  if (!trimmed) return line;
  const paragraphs = trimmed.split(/\n\s*\n/);
  const lastIdx = paragraphs.length - 1;
  const last = paragraphs[lastIdx].trim();
  if (last === line) return trimmed; // idempotent — already rewritten
  const kept = splitSentences(last).filter((s) =>
    !HANDBACK_CUES.some((re) => re.test(s))
    && (HARNESS_PROMISE_MARKERS.some((re) => re.test(s))
      || !(PROMISE_CUES.some((re) => re.test(s)) && !PROMISE_NEGATED_CUES.some((re) => re.test(s)))));
  let rebuilt = kept.join(' ').trim();
  if (rebuilt && /\?\s*$/.test(rebuilt)) rebuilt = '';
  const head = paragraphs.slice(0, lastIdx).join('\n\n').trim();
  const body = [head, rebuilt].filter(Boolean).join('\n\n').trim();
  return body ? `${body}\n\n${line}` : line;
}

const reasonText: Record<ContinuationReason, string> = {
  offer_to_continue: 'your closing text offered to continue instead of finishing',
  confirmation_handback: 'your closing text waited for the user to confirm a staged action',
  deadline_unfinished_plan: 'the time budget ended the turn with plan steps still open',
  deadline_mid_task: 'the time budget ended the turn while you were mid-task',
  unfinished_plan: 'the turn ended with plan steps still open',
  answer_first_split: 'the harness answered the owner first at the answer deadline and moved the remaining work to this follow-through',
  research_handoff: 'the user got a quick take and this run is the full research',
  late_tool_result: 'a background tool call finished after the run that started it had ended and its result is in this chat',
  unbacked_running_promise: 'your closing text told the user the work was already running and that the result would be posted here, but nothing was actually started — no background task, sub-session or schedule exists. The work is NOT done: carry it out now with tools this run (or say plainly what you could not finish) and deliver the result here',
};

/** The full question a research round carries (the stash keeps the ≤ 600-char head for marker recovery). */
export const RESEARCH_QUESTION_MAX_CHARS = 6_000;

export interface ContinuationPromptInput {
  round: number;
  maxRounds: number;
  reason: ContinuationReason;
  /** The human's original ask (the user turn that started the task). */
  askText: string;
  /** The previous answer BEFORE the rewrite — where the model stopped. */
  previousAnswer: string;
  plan?: CodingPlan | null;
  /** The stash the round runs under — its fields ride the marker so a lost Redis stash is recoverable from the row (review fix 4). */
  stash?: Pick<ContinuationRun, 'taskId' | 'ofMessageId' | 'reason' | 'startedAt' | 'askMessageId' | 'answerFirst' | 'locale'>;
  /** build 2026-10-08 A1: a harness note appended to the prompt (the answer-first follow-through brief). */
  extraNote?: string;
  /** 2026-11-23: the whole question of a research round (reason 'research_handoff') — up to RESEARCH_QUESTION_MAX_CHARS. */
  fullAsk?: string;
}

/** UTF-16 surrogate-pair-safe prefix slice (never ends on a lone high surrogate). */
function safeHeadSlice(s: string, len: number): string {
  if (len <= 0) return '';
  if (len >= s.length) return s;
  let end = len;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/** UTF-16 surrogate-pair-safe suffix slice (never starts on a lone low surrogate). */
function safeTailSlice(s: string, len: number): string {
  if (len <= 0) return '';
  if (len >= s.length) return s;
  let start = s.length - len;
  const first = s.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return s.slice(start);
}

/**
 * fcaafbe9 (2026-12-06): the continuation's user slot is the HARNESS prompt, not the
 * human's ask, so the round carries no positive reply-language anchor. Prod
 * 02cb6340 (12-05): an English ask by an fr-CA user — the lead answered English,
 * round 1 imitated its French-Canadian web sources and answered French, and the
 * answer-quality judge scored both rounds low. The ask, re-threaded into every
 * round by the stash, is the anchor. Pure.
 */
export function continuationReplyLanguageLine(askText: string | null | undefined): string {
  return looksClearlyEnglish(String(askText ?? '').trim())
    ? 'Write the entire reply in English — the language of the original ask above. A web page, tool result, canvas or note written in another language never changes the reply language.'
    : 'Write the entire reply in the language of the original ask above. A web page, tool result, canvas or note written in a different language never changes the reply language.';
}

/**
 * The one-shot machine prompt the continuation round runs on. Carries the
 * round marker (the cap regex), the plan state (open steps), the original ask
 * and the tail of the previous answer — never asks the model to narrate.
 */
export function continuationPrompt(input: ContinuationPromptInput): string {
  const open = (input.plan?.steps ?? []).filter((s) => s.status === 'pending' || s.status === 'in_progress');
  const planLines = open.length
    ? `Open plan steps:\n${open.map((s) => `- [${s.status}] #${s.id} ${s.text}`).join('\n')}`
    : 'No plan steps are recorded — finish the task described below.';
  const ask = safeHeadSlice(String(input.askText ?? '').trim().replace(/\s+/g, ' '), 600);
  const tail = safeTailSlice(String(input.previousAnswer ?? '').trim().replace(/\s+/g, ' '), 700);
  // The marker carries the stash fields (review fix 4): the Redis origin stash
  // is best-effort, and a row whose stash is lost must still drain as a
  // CONTINUATION (never as a machine wake) and settle its card.
  const stashFields = input.stash
    ? ` task=${input.stash.taskId} of=${input.stash.ofMessageId} reason=${input.stash.reason} since=${input.stash.startedAt}${input.stash.askMessageId ? ` ask=${input.stash.askMessageId}` : ''}${input.stash.answerFirst ? ` af=${Math.max(0, Math.floor(Number(input.stash.answerFirst.resumes) || 0))}` : ''}${input.stash.locale === 'fr-CA' ? ' loc=fr-CA' : ''}`
    : '';
  if (input.reason === 'late_tool_result') {
    return [
      `${CONTINUATION_PROMPT_PREFIX} r${input.round}/${input.maxRounds}${stashFields}] — not typed by the user. This is the LATE-RESULT FOLLOW-UP for a background tool call that finished AFTER the run that started it had ended and AFTER the reply that told the user its result would be posted here. Its result row is now in this chat's transcript. Read it (get_chat_messages if needed) and deliver the user-facing answer it enables NOW — LEAD with the outcome the user asked for. If an earlier automatic reply said the call was still running or had not posted its result yet, correct that plainly: the result is in hand now. Do not re-run the background call unless its result says it failed; do not offer next steps. Nobody is on this turn: the user will NOT answer a question. If something genuinely requires information only the user can give, state the one precise thing needed after everything you could establish.`,
      ask ? `Original ask: "${ask}"` : '',
      ask ? continuationReplyLanguageLine(ask) : '',
      tail ? `The promise that was posted: "${tail}"` : '',
      String(input.extraNote ?? '').trim(),
      CONTINUATION_AUTHORITY_BOUNDARY_LINE,
      CONTINUATION_VOICE_LINE,
    ].filter(Boolean).join('\n\n');
  }
  if (input.reason === 'research_handoff') {
    // 2026-11-23 (foreground-budget.ts): the BACKGROUND RESEARCH round. Same marker (the cap regex, the stash
    // recovery and the "Original ask" line all read it), but the body is the research brief, never "your previous
    // turn ended unfinished" — the quick take was complete; this run is the deep one the user was promised.
    const question = safeHeadSlice(String(input.fullAsk ?? input.askText ?? '').trim(), RESEARCH_QUESTION_MAX_CHARS);
    return [
      `${CONTINUATION_PROMPT_PREFIX} r${input.round}/${input.maxRounds}${stashFields}] — not typed by the user. This is the BACKGROUND RESEARCH run for the question below. The user already has a quick first answer (your previous message in this chat) and was told the full findings will be posted here. Nobody is on this turn: the user will NOT answer a question, confirm a card or "say the word". Research the question in depth now and deliver the complete findings as this message — LEAD with the findings themselves (the answer, the evidence, the sources); where they confirm, correct or extend the quick answer, say so plainly. Do not repeat the quick answer, do not offer next steps, and do not hand the work back. If something genuinely requires information only the user can give (credentials, an ambiguous choice between named options), state the one precise thing needed after everything you could establish without it.`,
      ask ? `Original ask: "${ask}"` : '',
      ask ? continuationReplyLanguageLine(ask) : '',
      question && question.replace(/\s+/g, ' ') !== ask ? `Full question:\n${question}` : '',
      String(input.extraNote ?? '').trim(),
      CONTINUATION_AUTHORITY_BOUNDARY_LINE,
      CONTINUATION_VOICE_LINE,
    ].filter(Boolean).join('\n\n');
  }
  const fullRequest = input.fullAsk ? safeHeadSlice(String(input.fullAsk).trim(), RESEARCH_QUESTION_MAX_CHARS) : '';
  // Ticket 71f4c468: "human-readable identifiers" invited exactly the short
  // provider/message ids the voice line below now bans (r-… / 8-hex ids read as
  // "human-readable" to the model while still being plumbing) — the round names
  // things the way the voice line says instead.
  return [
    `${CONTINUATION_PROMPT_PREFIX} r${input.round}/${input.maxRounds}${stashFields}] — not typed by the user. Your previous turn on this chat ended before the task was finished (${reasonText[input.reason]}). Nobody is on this turn: the user will NOT answer a question, confirm a card or "say the word". Resume the task you were doing and FINISH it now with tools this run — do not ask for permission, do not offer next steps, do not hand the task back. When done, LEAD with the result (the answer itself, files, links) so a reader who sees only this message receives the work. If something genuinely requires information only the user can give (credentials, an ambiguous choice between named options), stop and ask ONE precise question — nothing else. A tool this round lacks is never that question: name the gap, deliver everything else now, and say the blocked piece continues next round or on the user's next message — never a permission ask.`,
    planLines,
    ask ? `Original ask: "${ask}"` : '',
    ask ? continuationReplyLanguageLine(ask) : '',
    // 2026-11-24: a round that runs the WHOLE request (every lookup of the answer turn was cut) carries it whole.
    fullRequest && fullRequest.replace(/\s+/g, ' ') !== ask ? `Full request:\n${fullRequest}` : '',
    tail ? `Where you stopped: "${tail}"` : '',
    String(input.extraNote ?? '').trim(),
    CONTINUATION_AUTHORITY_BOUNDARY_LINE,
    CONTINUATION_VOICE_LINE,
  ].filter(Boolean).join('\n\n');
}

const CONTINUATION_REASONS: ReadonlySet<string> = new Set<ContinuationReason>(['offer_to_continue', 'confirmation_handback', 'deadline_unfinished_plan', 'deadline_mid_task', 'unfinished_plan', 'answer_first_split', 'research_handoff', 'unbacked_running_promise']);

export interface ParsedContinuationMarker {
  round: number; max: number;
  taskId?: string; ofMessageId?: string; reason?: ContinuationReason; startedAt?: string; askMessageId?: string;
  /** build 2026-10-08 A1: the answer-first resume count (` af=<n>`) — present ⇒ a supervisor follow-through round. */
  answerFirstResumes?: number;
  /** Effective turn reply locale (`loc=fr-CA`), preserved across Redis stash loss. */
  locale?: UiLocale;
}

/** Round marker parse — the cap holds on the marker even when the stash is lost; the stash fields (when the marker carries them) come back too. */
export function parseContinuationRound(prompt: string): ParsedContinuationMarker | null {
  const m = /\[HARNESS CONTINUATION r(\d+)\/(\d+)([^\]\n]*)\]/.exec(String(prompt ?? ''));
  if (!m) return null;
  const out: ParsedContinuationMarker = { round: Number(m[1]), max: Number(m[2]) };
  const fields = m[3] || '';
  const field = (k: string): string | undefined => { const f = new RegExp(`\\b${k}=(\\S+)`).exec(fields); return f ? f[1] : undefined; };
  const taskId = field('task'); const of = field('of'); const reason = field('reason'); const since = field('since'); const ask = field('ask'); const af = field('af'); const loc = field('loc');
  if (taskId) out.taskId = taskId;
  if (of) out.ofMessageId = of;
  if (reason && CONTINUATION_REASONS.has(reason)) out.reason = reason as ContinuationReason;
  if (since && Number.isFinite(new Date(since).getTime())) out.startedAt = since;
  if (ask) out.askMessageId = ask;
  if (af != null && /^\d+$/.test(af)) out.answerFirstResumes = Number(af);
  if (loc === 'fr-CA' || loc === 'en-CA') out.locale = loc;
  return out;
}

/**
 * Rebuild the continuation stash from a queued row whose Redis stash is gone
 * (review fix 4): the marker's fields + the prompt's "Original ask" line.
 * null when the row is not a continuation or its marker predates the stash
 * fields — the caller then settles the card by lookup instead of running the
 * prompt as a machine wake.
 */
export function recoverContinuationFromPrompt(prompt: string, fallback: { startedAt: Date }): ContinuationRun | null {
  const m = parseContinuationRound(prompt);
  if (!m || !m.taskId || !m.ofMessageId) return null;
  const askMatch = /^Original ask: "([^\n]*)"$/m.exec(String(prompt ?? ''));
  return {
    taskId: m.taskId, round: m.round, maxRounds: m.max, reason: m.reason ?? 'unfinished_plan', ofMessageId: m.ofMessageId,
    ...(m.askMessageId ? { askMessageId: m.askMessageId } : {}),
    startedAt: m.startedAt ?? fallback.startedAt.toISOString(),
    askText: safeHeadSlice(askMatch?.[1] ?? '', 600),
    ...(m.answerFirstResumes != null ? { answerFirst: { resumes: m.answerFirstResumes } } : {}),
    ...(m.locale ? { locale: m.locale } : {}),
  };
}

/** True when a queued row is a continuation round (its content carries the marker). */
export function isContinuationPrompt(prompt: string): boolean {
  return String(prompt ?? '').startsWith(CONTINUATION_PROMPT_PREFIX);
}

/**
 * Whether a drained queue row starts its run as a MACHINE wake — the frame
 * that bakes machineWakePreamble + supervisor state into the prompt
 * (chat-agent.service startDetachedChatRun). A drained webhook send and a
 * drained schedule FIRING do (3405e332: a queued firing keeps the frame it
 * would have had on the direct fire path); a drained TURN CONTINUATION row
 * deliberately does NOT (cohesive-chat wave 2026-09-28): it is a machine
 * round of the SAME chat's human ask, and the wake frame's id-citation
 * demands must never govern a reply a human reads (ticket 71f4c468 — a
 * plain-chat continuation round leaked a raw tool name, "returned ok: true"
 * jargon and provider ids into its reply). Extracted from the drain's inline
 * condition so the gate is pinned by unit tests; semantics byte-identical.
 * Pinned in turn-continuation.test.ts + message-queue.schedule-drain.3405e332.test.ts.
 */
/**
 * Whether a run carries USER PRESENCE for a turn-continuation round. A
 * plain-chat continuation finishes a human ask the user is waiting on in this
 * chat — presence-sensitive tools keep the user's device context instead of
 * treating the machine row as an unattended schedule wake. Supervisor chats
 * never qualify. Pure.
 */
export function userAttendedContinuationFor(args: { continuation?: unknown } | null | undefined, isSupervisorChat: boolean): boolean {
  return !isSupervisorChat && !!args?.continuation;
}

export function drainedRowRunsAsMachineWake(input: { originKind?: string | null; pendingSource: string; continuation: unknown }): boolean {
  const kind = input.originKind ?? input.pendingSource;
  return kind === 'webhook' || (kind === 'schedule' && !input.continuation);
}

/** The continuation stash a queued firing carries (PendingSendOrigin.continuation → ChatAgentRunArgs.continuation). */
export interface ContinuationRun {
  taskId: string;
  round: number;
  maxRounds: number;
  reason: ContinuationReason;
  /** The assistant row of the human turn that started the task — the card lives there. */
  ofMessageId: string;
  /** The human's user row (when persisted). */
  askMessageId?: string;
  /** ISO — when round 1 was armed. */
  startedAt: string;
  /** The original ask (≤ 600 chars) — re-threaded each round so the prompt never depends on history depth. */
  askText: string;
  /** Effective turn reply locale ('en-CA' | 'fr-CA') for localized task-card and closing lines. */
  locale?: UiLocale;
  /**
   * build 2026-10-08 A1 (owner-answer-first.ts): set on a SUPERVISOR follow-through — the owner turn was answered at
   * the soft deadline and this task carries the rest. `resumes` = re-queues after an owner message preempted a round
   * (capped); `done` = the answer turn's mutating-call signatures (the duplicate-dispatch accounting); `items` = the
   * answer's "Follow-through:" line. Such a round is never superseded by a newer owner message — it runs after it.
   */
  answerFirst?: {
    resumes: number; done?: string[]; items?: string | null;
    /** 2026-11-24 (late-lookups.ts): the foreground turn's id when it left lookups running — the round starts from their results. */
    lookups?: string;
  };
}

/**
 * Ticket 0acd5691: true when any tool_result part in THIS run staged a
 * PendingConfirmation card (needsConfirmation: true with a cf_… id). A run
 * that staged a card is WAITING ON THE USER — never arm another automatic
 * background continuation round behind it (even if the model also emitted a
 * "Follow-through:" line). Pure.
 */
export function hasStagedConfirmationInParts(parts: ReadonlyArray<{ type?: string; result?: unknown; [key: string]: unknown }> | null | undefined): boolean {
  if (!Array.isArray(parts) || parts.length === 0) return false;
  for (const p of parts) {
    if (!p || p.type !== 'tool_result') continue;
    const raw = typeof p.result === 'string' ? p.result : '';
    if (!raw || !raw.includes('"needsConfirmation"')) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.needsConfirmation === true && typeof parsed.confirmationId === 'string' && parsed.confirmationId.startsWith('cf_')) {
        return true;
      }
    } catch {
      if (/"needsConfirmation"\s*:\s*true/.test(raw) && /"confirmationId"\s*:\s*"cf_/.test(raw)) return true;
    }
  }
  return false;
}

/**
 * Whether ANOTHER round may be armed after a continuation round ended with
 * `verdict`. The cap holds (round ≥ maxRounds ⇒ no), ANY confirmation
 * handback is a waiting_user state (a machine run can never confirm a card —
 * re-running would only re-stage it; review fix 2), and anything but a
 * 'continue' verdict stops.
 */
export function nextContinuationRound(prev: ContinuationRun, verdict: RunEndVerdict): { round: number } | { stop: 'cap' | 'waiting_user' | 'done' } {
  if (verdict.kind !== 'continue') return { stop: verdict.kind === 'waiting_user' ? 'waiting_user' : 'done' };
  if (verdict.reason === 'confirmation_handback') return { stop: 'waiting_user' };
  if (prev.round >= prev.maxRounds) return { stop: 'cap' };
  return { round: prev.round + 1 };
}

export interface ArmContinuationInput {
  chatId: string;
  userId: string;
  /** The level the continuation runs at — the human turn's resolved mode. */
  mode: string;
  reason: ContinuationReason;
  askText: string;
  previousAnswer: string;
  plan?: CodingPlan | null;
  ofMessageId: string;
  askMessageId?: string;
  /** Round 1 mints a fresh task; a later round carries the previous stash. */
  prev?: ContinuationRun;
  /** build 2026-10-08 A1: the answer-first stash (round 1 mints it; a later round passes the merged one, else prev's is kept). */
  answerFirst?: ContinuationRun['answerFirst'];
  /** build 2026-10-08 A1: appended to the round's prompt (continuationPrompt extraNote). */
  extraNote?: string;
  /** 2026-11-23: round 1's own cap (a research round is ONE round — never re-armed); later rounds keep the stash's. */
  maxRounds?: number;
  /** 2026-11-23: the whole question of a research round (continuationPrompt fullAsk). */
  fullAsk?: string;
  /** 2026-11-24 (research-child.ts): round 1's task id when the caller minted it (a research run in a child chat). */
  taskId?: string;
  /** 2026-11-24 (research-rearm.ts): round 1's start when the task already exists — a run started again keeps its card's clock. */
  startedAt?: string;
  /** Effective turn reply locale for round 1 (later rounds inherit prev.locale). */
  locale?: UiLocale;
}

export interface ArmContinuationDeps {
  enqueue: (args: { chatId: string; userId: string; content: string; mode: string; source: 'schedule'; origin: { kind: 'schedule'; continuation: ContinuationRun } }) => Promise<{ id: string }>;
  now?: () => Date;
}

/**
 * (a) Arm the next round: a pending_chat_messages row (source 'schedule')
 * carrying the continuation stash — the finishing run's finally drains it
 * into a machine run of the SAME chat. Returns the stash the round runs
 * under, or null when nothing was armed (disabled / cap 0 / cap reached).
 * The enqueue is the caller's (message-queue.service); a throw propagates so
 * the caller can record outcome 'arm_failed' — never swallowed here.
 */
export async function armTurnContinuation(input: ArmContinuationInput, deps: ArmContinuationDeps): Promise<ContinuationRun | null> {
  if (turnContinuationDisabled()) return null;
  // The global cap 0 is the kill switch — a per-task cap (including prev.maxRounds) never overrides it.
  const globalMax = continuationMaxRounds();
  if (globalMax <= 0) return null;
  const maxRounds = input.prev?.maxRounds ?? Math.max(1, Math.min(10, Math.floor(input.maxRounds ?? globalMax)));
  if (maxRounds <= 0) return null;
  const round = input.prev ? input.prev.round + 1 : 1;
  if (round > maxRounds) return null;
  const now = (deps.now ?? (() => new Date()))();
  const locale = input.locale ?? input.prev?.locale;
  const stash: ContinuationRun = {
    taskId: input.prev?.taskId ?? input.taskId ?? randomUUID(),
    round,
    maxRounds,
    reason: input.reason,
    ofMessageId: input.prev?.ofMessageId ?? input.ofMessageId,
    ...(input.prev?.askMessageId ?? input.askMessageId ? { askMessageId: input.prev?.askMessageId ?? input.askMessageId } : {}),
    startedAt: input.prev?.startedAt ?? (input.startedAt && Number.isFinite(new Date(input.startedAt).getTime()) ? input.startedAt : now.toISOString()),
    askText: safeHeadSlice(input.prev?.askText ?? input.askText ?? '', 600),
    ...(locale ? { locale } : {}),
    // The caller's answerFirst wins (a later round passes the merged done list); else the previous round's.
    ...((input.answerFirst ?? input.prev?.answerFirst) ? { answerFirst: (input.answerFirst ?? input.prev?.answerFirst)! } : {}),
  };
  const content = continuationPrompt({ round, maxRounds, reason: input.reason, askText: stash.askText, previousAnswer: input.previousAnswer, plan: input.plan, stash, ...(input.extraNote ? { extraNote: input.extraNote } : {}), ...(input.fullAsk ? { fullAsk: input.fullAsk } : {}) });
  await deps.enqueue({ chatId: input.chatId, userId: input.userId, content, mode: input.mode, source: 'schedule', origin: { kind: 'schedule', continuation: stash } });
  return stash;
}

/** Plan counters for the task card: completed / total (0/0 without a plan). */
export function planStepCounts(plan: CodingPlan | null | undefined): { done: number; total: number } {
  const steps = plan?.steps ?? [];
  return { done: steps.filter((s) => s.status === 'completed').length, total: steps.length };
}

/** Unfinished (pending / in_progress) step count — the detector's plan input. */
export function planUnfinishedCount(plan: CodingPlan | null | undefined): number {
  return (plan?.steps ?? []).filter((s) => s.status === 'pending' || s.status === 'in_progress').length;
}

/** True when the plan was written at or after `runStartedAtMs` (a stale plan from an earlier turn never re-arms). */
export function planTouchedSince(plan: CodingPlan | null | undefined, runStartedAtMs: number): boolean {
  if (!plan?.updatedAt) return false;
  const t = new Date(plan.updatedAt).getTime();
  return Number.isFinite(t) && t >= runStartedAtMs - 1_000;
}

/** Receipt counters for the task card. */
export function receiptCounts(receipts: ReadonlyArray<{ ok?: boolean }> | null | undefined): { ok: number; total: number } {
  const list = Array.isArray(receipts) ? receipts : [];
  return { ok: list.filter((r) => r && r.ok === true).length, total: list.length };
}
