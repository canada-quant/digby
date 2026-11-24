/**
 * Owner-gate AFFIRMATIVE-resolution classifier — pure leaf, no prisma, no
 * model, no imports (the owner-hold-answer / goal-done-suspect convention:
 * goals.service's static graph stays light).
 *
 * The failure this closes: a gate question offered three options
 * ("Installed" / "Not yet" / "Don't install") and gated a todo that needed the
 * install to have happened. The owner did NOT pick an option — they typed
 * "Error — I'll paste the exact installer message". The answer-consumption
 * choke point (goals.service unblockOwnerGatedItems) read "this question HAS
 * an answer" as "the answer is a go-ahead": the todo flipped blocked →
 * pending with a progress note that QUOTED the error text and still called it
 * "unblocked", and the goal-board wake ordered "START it now" on work whose
 * precondition had just been reported broken.
 *
 * RELATION TO THE TWO EARLIER ARMS (both preserved, neither replaced):
 *   · The choke point exists so an answer REACHES every derived gate (answers
 *     used to be stranded next to gates that never opened). Its point is that
 *     noun-phrase decisions ("ca-central-1", a typed-option label) ARE
 *     go-aheads even with no affirmative token: that release class is
 *     UNCHANGED here for a card that declared no options.
 *   · owner-hold-answer.ts made a HOLD/negative answer a decision — the
 *     opposite one. Holds still route to their own arm.
 * This third failure is the inverse of the first: an answer consumed as a
 * go-ahead regardless of what it SAYS. So the contract is not "require the
 * word yes" — it is: **consuming an answer as a go-ahead requires it to BE a
 * resolution of the question that was asked.**
 *
 * THE CONTRACT:
 *   1. An option PICK resolves iff the option never declared `resolves:false`
 *      AND its label is not itself a non-go-ahead: no refusal / later / block
 *      word ANYWHERE in it ("Don't install", "Not yet", "Defer", "Blocked on
 *      IT", "It did not work") and no failure signal ("Install failed"). A
 *      flagger that enumerates a decision space can say "this branch is not a
 *      go-ahead" with the flag (the console-action card's injected "Error" /
 *      "Defer" options are exactly that); a label that SAYS so never resolves
 *      however it is selected — by tap, label or number.
 *   2. A CLOSED-CHOICE card (the flagger declared options) is fail-closed: a
 *      free-text answer that maps to no option does NOT resolve. The flagger
 *      enumerated the possible answers; anything outside the enumeration is
 *      new information (an error report, a counter-proposal, an aside), not a
 *      pick. The one carve-out is a BARE affirmative ("yes", "approved", "go
 *      ahead", "Yes, go ahead and install it", "sounds good", "LGTM", "👍") —
 *      at most BARE_AFFIRMATIVE_MAX_WORDS words, EVERY word a yes-word, a
 *      courtesy / connective word or a word of one of THIS card's resolving
 *      option labels, at least one of them affirming, and no negation (the
 *      "no problem" / "no worries" idioms aside), condition, qualifier ("but",
 *      "except", "only", "warning" …), question mark, dismissal, refusal word
 *      or emoji, or failure signal. "sure, after you fix the bug", "go away",
 *      "ok so nothing happened" and "done? I have not started" are not bare
 *      and stay blocked.
 *   3. A FAILURE REPORT never resolves — on any card shape, options or not.
 *      "Error", "install failed", "the installer hung", "it timed out", "I got
 *      a 500" are statements about the premise, never about the decision.
 *   4. A card that declared NO options keeps the classic release: the answer
 *      is a decision unless it is a counter-question (asked-back arm) or a
 *      hold (hold arm) — both checked by the caller, which owns those arms.
 *      Rule 3 still applies, and an answer that OPENS with a yes-word must
 *      also be free of negation, condition, qualifier, refusal word or emoji,
 *      question mark and dismissal before that yes counts ("ok so nothing
 *      happened", "sure, except on prod" and "yes ❌" are not decisions).
 *   5. The caller FAILS CLOSED when it cannot read the answered card back:
 *      an unreadable card or malformed options is never classified as an
 *      option-less card (that would release on any free text).
 *   6. Every text this module reads (answer AND option labels) is passed
 *      through normalizeOwnerReply first — NFKC, typographic apostrophes and
 *      quotes folded to ASCII, whitespace collapsed. iOS types ’ by default,
 *      and every negation / failure pattern here is written with ' — so
 *      "Don’t install" used to read as a go-ahead label and "It didn’t
 *      install" as an affirmative.
 *
 * Everything else is non-affirmative: the gated row stays BLOCKED (the card is
 * consumed and unlinked — it is closed, nothing may sit parked on it — but the
 * work keeps its block with the answer quoted verbatim) and the wake says
 * "still blocked, do not start", never "START it now".
 */

/** One declared option, as far as this classifier cares. Structurally
 *  compatible with owner-questions' OwnerQuestionOption (its `resolves?`
 *  field is the one this reads). */
export interface GateOption {
  id: string;
  label: string;
  /** FALSE = picking this option is NOT a go-ahead. Absent/true = resolves. */
  resolves?: boolean;
}

export type GateResolutionOutcome =
  /** The owner picked (or a caller recorded) a resolving option. */
  | 'affirmative_option'
  /** Explicit affirmative text ("yes, it installed") on a closed card, or any
   *  non-hold/non-counter-question answer to a card that declared no options. */
  | 'affirmative_free_text'
  /** The owner replied with a question — the caller's asked-back arm handles it. */
  | 'counter_question'
  /** A hold/negative — the caller's owner-hold arm handles it. */
  | 'hold'
  /** Picked an option that declared resolves:false (or whose label is a refusal). */
  | 'non_affirmative_option'
  /** Closed-choice card, free text that maps to no option and is not an
   *  explicit affirmative. */
  | 'non_affirmative_unmapped'
  /** The answer reports a failure/error — never a go-ahead, any card shape. */
  | 'non_affirmative_failure'
  /** The answer reads as a yes (or a dismissal) but is not a plain yes: it is
   *  negated, conditional, qualified, refused (a refusal word or emoji),
   *  dismissive or asked as a question. */
  | 'non_affirmative_ambiguous'
  /** The caller could not read the answered card back (or its options were
   *  malformed), so whether the answer resolves it cannot be checked. */
  | 'non_affirmative_card_unreadable';

/** Outcomes that may release a gate. */
export const AFFIRMATIVE_RESOLUTIONS: ReadonlyArray<GateResolutionOutcome> = [
  'affirmative_option',
  'affirmative_free_text',
];

/** TRUE when this outcome releases a gate. */
export function isAffirmativeResolution(outcome: GateResolutionOutcome): boolean {
  return AFFIRMATIVE_RESOLUTIONS.includes(outcome);
}

/**
 * Normalise an owner's text ONCE, before any pattern in this module (or the
 * hold arm, owner-hold-answer.ts) reads it: NFKC (full-width / compatibility
 * forms fold to their plain letters), soft hyphens and zero-width characters
 * removed, typographic apostrophes / primes / backticks (’ ‘ ʼ ′ `) folded to
 * ' and typographic double quotes (“ ”) to ", whitespace collapsed to single
 * spaces, trimmed. Every negation and failure pattern below is written with
 * the ASCII apostrophe, and iOS types ’ by default: without this, a typeset
 * label "Don’t install" read as a go-ahead branch (by tap AND by number) and
 * "It didn’t install" / "I can’t get it to run" read as affirmatives. Never
 * applied to text that is QUOTED back to a human (gateNonAffirmativeNote keeps
 * the owner's words verbatim).
 */
export function normalizeOwnerReply(text: unknown): string {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\u00AD\u200B\u2060\uFEFF]/g, '')
    .replace(/[\u2018\u2019\u02BC\u2032`]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * An explicit affirmative OPENING token — what a human types when they want
 * the yes branch and ignore the buttons. Deliberately a small closed list:
 * the point of fail-closed is that nothing gets in by accident. A reply that
 * opens with one is "yes-led", which on a card WITHOUT options means its yes
 * must survive the qualifier checks (qualifiesItsYes) — so the list errs wide
 * ("LGTM", "sounds good", "please …", 👍 ✅ ✔️ 🆗): widening it only ever adds
 * checks, it never releases anything by itself. Leading quotes / brackets
 * are skipped ("“yes”? not sure" is yes-led).
 */
export const EXPLICIT_AFFIRMATIVE_LEAD_RE =
  /^[\s"'(\[]*(?:(?:yes|yeah|yep|yup|sure|ok|okay|done|completed?|finished|installed|saved|applied|succeeded|success|worked|works|proceed(?:ing)?|approved?|confirm(?:ed)?|correct|go|go\s+ahead|green|passed|lgtm|fine|good|great|perfect|absolutely|definitely|all\s+good|sounds\s+good|do\s+it|ship\s+it|please|thanks|thank\s+you)\b|\u{1F44D}|\u2705|\u2714|\u{1F197})/iu;

/**
 * An option LABEL that is itself a non-go-ahead branch — "Don't install",
 * "Not yet", "Defer", "Skip", "No thanks". A flagger that files
 * "Installed / Not yet / Don't install" WITHOUT the resolves flag would
 * otherwise have its "Don't install" branch read as a go-ahead, by label AND
 * by number ("3"). A branch whose own wording is a refusal/later cannot be a
 * resolution, however it is selected.
 */
export const NON_RESOLVING_LABEL_RE =
  /^\s*(?:no|nope|nah|not(?:\s+(?:yet|now|really|ready|done|installed))?|don'?t|do\s+not|didn'?t|did\s+not|never|skip|defer|deferred|later|wait|hold|stop|cancel|decline|error(?:ed)?|failed?|broken)\b/i;

/**
 * A refusal / later / block word ANYWHERE in an option label. The anchored
 * NON_RESOLVING_LABEL_RE only saw a label that OPENS with one, so "It did not
 * work", "Install failed" and "Blocked on IT" read as go-aheads by tap, label
 * and number. Benign negations ("no errors", "no issues") are stripped before
 * this runs — see isNonResolvingLabel. Word-bounded on both sides, so
 * "Uninstall" is a refusal while "Install" is not, and "Restart" never reads
 * as "stop". Also the refusal vocabulary a yes-led reply may not carry
 * (qualifiesItsYes): "ok rollback", "yes revert it", "proceed to cancel".
 */
const REFUSAL_WORD_ANYWHERE_RE =
  /\b(?:no|nope|nah|not|never|neither|nor|none|nothing|don'?t|do\s+not|didn'?t|did\s+not|doesn'?t|does\s+not|isn'?t|wasn'?t|won'?t|skip(?:s|ped|ping)?|defer(?:s|red)?|later|wait(?:ing)?|hold|halt(?:ed)?|stop(?:s|ped)?|cancel(?:s|led|ed)?|decline[ds]?|reject(?:s|ed)?|abort(?:s|ed)?|block(?:ed|er|ers)?|pending|unable|broken|error(?:s|ed)?|fail(?:s|ed|ure)?|den(?:y|ies|ied)|disapprov(?:e|es|ed)|postpon(?:e|es|ed)|paus(?:e|es|ed)|abandon(?:s|ed)?|uninstall(?:s|ed|ing)?|roll(?:s|ed|ing)?[\s-]*back|rollbacks?|revert(?:s|ed)?|ignor(?:e|es|ed)|negative|undo(?:ne)?)\b/i;

/**
 * Refusal emoji (❌ 🚫 ⛔ 👎 🛑 ✋ and the ✖ ✗ ✘ cross marks). A label
 * carrying one is a non-resolving branch, and an answer carrying one is never
 * a plain yes ("yes ❌", "ok 🚫") on any card shape.
 */
const REFUSAL_EMOJI_RE = /[\u274C\u26D4\u270B\u2716\u2717\u2718]|\u{1F6AB}|\u{1F44E}|\u{1F6D1}/u;

/** Approval emoji (👍 ✅ ✔️ 🆗, any skin tone / presentation selector) — read
 *  as the word "yes" when a closed-card reply is checked for being bare. */
const AFFIRM_EMOJI_RE = /(?:\u{1F44D}|\u2705|\u2714|\u{1F197})(?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])*/gu;

/**
 * A FAILURE predicate anywhere in the reply. Narrow on purpose: only
 * unambiguous failure words — a decision noun ("ca-central-1") must never
 * look like one, and an ordinary decision sentence must not be swallowed.
 * Negated occurrences ("no errors", "0 failures", "error-free", "without
 * errors") are skipped — see hasFailureSignal.
 */
export const FAILURE_SIGNAL_RE =
  /\b(?:error(?:s|ed)?|fail(?:s|ed|ure|ures)?|exception|crash(?:ed|es|ing)?|denied|refused|rejected|aborted|blew\s+up|blown\s+up|broke|bombed|borked|roll(?:ed)?[\s-]*back|rollbacks?|reverted|panick?ed|panics|kernel\s+panic|segfault(?:s|ed)?|segmentation\s+fault|oom(?:-?kill(?:ed|er)?)?|killed|missing|broken|not\s+install(?:ed)?|didn'?t\s+install|(?:doesn'?t|didn'?t|couldn'?t|can'?t|won'?t|wouldn'?t)\s+work|(?:isn'?t|wasn'?t|not)\s+working|doesn'?t\s+run|didn'?t\s+run|can'?t|cannot|can\s+not|couldn'?t|could\s+not|unable\s+to|hang(?:s|ing)?|hung|stuck|fr[eo]ze|frozen|freez(?:es|ing)|timed?\s*-?\s*out|time-?outs?|error\s+code|exit(?:ed)?\s+(?:with\s+)?(?:code|status)(?!\s*0\b)|exited\s+with\s+[1-9]\d*|(?:http|status|code|returned|returns|returning|threw|throws|got\s+an?)\s*(?:an?\s+)?[45]\d\d)\b/i;

/** Idioms where a failure-looking word is not a failure report ("cannot wait",
 *  "can't wait to see it") — stripped before the signal test. */
const BENIGN_FAILURE_IDIOM_RE = /\b(?:can'?t|cannot|can\s+not|couldn'?t|could\s+not)\s+wait\b/gi;

/** A negation word immediately governing a failure token ("no errors",
 *  "0 errors", "without errors"). Only a literal ZERO counts as a count
 *  negation — "2 errors" is a failure report, not a negated one. */
const NEGATED_FAILURE_RE =
  /\b(?:no|zero|without|never\s+any|not\s+any|0)\s+(?:\w+\s+){0,2}?(?:errors?|failures?|exceptions?|crashes?|denials?|timeouts?|hangs?|rollbacks?|warnings?)\b/i;

/** "error-free" / "failure-free" — the hyphenated form of the same negation. */
const FREE_OF_FAILURE_RE = /\b(?:error|failure|exception|crash|incident|timeout)s?-free\b/i;

/** A negation that is itself good news ("no problem", "no issues", "no
 *  blockers", "no changes needed") — stripped, like a negated failure, before
 *  a reply or a label is scanned for negation / refusal words. */
const BENIGN_NEGATION_RE =
  /\b(?:no|zero|without|0)\s+(?:\w+\s+){0,1}?(?:problems?|issues?|blockers?|concerns?|objections?|worries|rush|hurry|sweat|doubts?|changes?|questions?)\b/gi;

/** "no problem" / "no worries" — a benign lead, never a failure. */
const BENIGN_NO_RE = /^\s*(?:no|nope|nah)[\s,;—-]*(?:problem|worries|concerns?|rush|hurry|objections?|sweat|doubts?|issues?)\b/i;

/**
 * TRUE when the answer reports a failure that must never read as a go-ahead.
 * A negated failure phrase ("no errors", "zero failures", "without errors")
 * and the benign "no problem/rush/issues" class are NOT signals.
 */
export function hasFailureSignal(answer: string): boolean {
  const raw = normalizeOwnerReply(answer);
  if (!raw) return false;
  if (BENIGN_NO_RE.test(raw)) return false;
  // "shipped, 0 errors" / "done — error-free": strip the negated forms, then
  // look again ("no errors, but the install failed" is still a failure).
  const stripped = raw
    .replace(BENIGN_FAILURE_IDIOM_RE, ' ')
    .replace(new RegExp(NEGATED_FAILURE_RE.source, 'gi'), ' ')
    .replace(new RegExp(FREE_OF_FAILURE_RE.source, 'gi'), ' ');
  return FAILURE_SIGNAL_RE.test(stripped);
}

/** TRUE when the answer OPENS with an explicit affirmative token. */
export function isExplicitAffirmative(answer: string): boolean {
  const raw = normalizeOwnerReply(answer);
  if (!raw) return false;
  return EXPLICIT_AFFIRMATIVE_LEAD_RE.test(raw);
}

/** Strip the good-news negations ("no errors", "error-free", "no issues"), so
 *  only a negation that changes the meaning is left for the scans below. */
function stripBenignNegations(text: string): string {
  return String(text ?? '')
    .replace(BENIGN_FAILURE_IDIOM_RE, ' ')
    .replace(new RegExp(NEGATED_FAILURE_RE.source, 'gi'), ' ')
    .replace(new RegExp(FREE_OF_FAILURE_RE.source, 'gi'), ' ')
    .replace(BENIGN_NEGATION_RE, ' ');
}

/** A negation that changes what a yes means ("ok so NOTHING happened",
 *  "done? I have NOT started", "yes, it DIDN'T"). */
const NEGATION_RE = /\b(?:no|nope|nah|not|never|nothing|none|nobody|nowhere|neither|nor|without|cannot|\w+n't)\b/i;
/** A condition / deferral on the yes ("sure, AFTER you fix the bug"). */
const CONDITIONAL_RE = /\b(?:if|unless|until|till|once|after|when|whenever|provided|providing|assuming|as\s+soon\s+as)\b/i;
/** A qualifier, exception or hedge on the yes ("yes BUT only the staging one",
 *  "sure, EXCEPT on prod", "yes, ALTHOUGH it showed a WARNING", "ok MAYBE").
 *  A warning is treated as a qualifier, not a failure: "installed with
 *  warnings" is still a decision when it is a picked label, but it is not a
 *  clean yes when typed after one. */
const QUALIFIER_RE =
  /\b(?:but|except|however|although|though|only|unless|minus|besides|instead|apart\s+from|other\s+than|maybe|perhaps|probably|possibly|guess|barely|partly|partially|mostly|warnings?)\b/i;
/** A dismissal is never a decision ("go away", "never mind", "forget it"). */
const DISMISSAL_RE = /\b(?:go\s+away|never\s*mind|forget\s+(?:it|about\s+it)|leave\s+me\s+alone|whatever)\b/i;

/** At most this many words for a bare affirmative on a closed-choice card. */
export const BARE_AFFIRMATIVE_MAX_WORDS = 8;
/** A word repeated this many times is not a plain yes ("sure sure sure"). */
const BARE_AFFIRMATIVE_REPEAT_MAX = 2;
/**
 * AFFIRMING words: a bare affirmative needs at least one. Deliberately NOT
 * "install" / "installed": those affirm only when they are a word of one of
 * THIS card's resolving option labels (labelVocabulary), so "yes, installed"
 * answers an "Installed / Not yet" card but not a "Use staging / Use prod" one.
 */
const BARE_YES_WORDS = new Set([
  'yes', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay', 'approved', 'approve', 'proceed', 'proceeding', 'go', 'ahead',
  'lgtm', 'confirm', 'confirmed', 'fine', 'good', 'sounds', 'done', 'ship', 'do', 'correct', 'complete', 'completed',
  'finished', 'saved', 'applied', 'succeeded', 'success', 'worked', 'works', 'green', 'passed', 'great', 'perfect',
  'absolutely', 'definitely',
]);
/** Courtesy / pronoun / connective words a bare affirmative may carry, none
 *  of which affirms on its own ("thanks" alone is not a go-ahead). The "no
 *  problem" / "no worries" idioms are removed before the words are read. */
const BARE_FILLER_WORDS = new Set([
  'please', 'thanks', 'thank', 'you', 'sir', 'it', 'this', 'that', "that's", 'the', 'and', 'all', 'i', 'thing',
  "it's", 'its', 'is', 'was', 'now', 'set', 'everything', 'for', 'looks', 'successfully', 'already', 'just', 'me',
  'by', 'a', 'very', 'much',
]);
/** "no problem" / "no worries" — an idiom, not a negation. */
const NO_PROBLEM_IDIOM_RE = /\bno\s+(?:problems?|worries)\b/gi;

/** Words of a reply, lowercased, punctuation dropped (apostrophes kept). */
function replyWords(text: string): string[] {
  return normalizeOwnerReply(text).toLowerCase().replace(/[^\p{L}\p{N}'\s]+/gu, ' ').split(/\s+/).filter(Boolean);
}

/** A crude stem, used only to compare a reply word with an option label's
 *  words ("installed" ↔ "Install"). A miss only ever fails closed. */
function wordStem(word: string): string {
  const w = word.replace(/'s$/, '');
  return w.length > 4 ? w.replace(/(?:ing|ed|(?<!s)s)$/, '') : w;
}

/**
 * The vocabulary a card's options lend a bare yes. `allowed`: every (stemmed)
 * word of a RESOLVING option label. A reply word AFFIRMS only when it picks no
 * non-resolving branch: its exact form is a resolving-label word that no
 * non-resolving label uses ("installed" on "Installed / Not yet / Don't
 * install"), or its stem is a resolving-label stem no non-resolving label
 * shares ("installed" on "Install / Skip"). On "Install now / Install later" a
 * bare "install" therefore affirms nothing.
 */
function labelVocabulary(options: GateOption[] | null | undefined): {
  allowed: Set<string>; affirmingExact: Set<string>; affirmingStems: Set<string>;
} {
  const okExact = new Set<string>();
  const okStems = new Set<string>();
  const noExact = new Set<string>();
  const noStems = new Set<string>();
  for (const o of Array.isArray(options) ? options : []) {
    if (!o) continue;
    const label = String(o.label ?? '');
    const refusing = o.resolves === false || isNonResolvingLabel(label);
    for (const w of replyWords(label)) {
      (refusing ? noExact : okExact).add(w);
      (refusing ? noStems : okStems).add(wordStem(w));
    }
  }
  return {
    allowed: okStems,
    affirmingExact: new Set([...okExact].filter((w) => !noExact.has(w))),
    affirmingStems: new Set([...okStems].filter((w) => !noStems.has(w))),
  };
}

/** TRUE when a yes-led reply still says something other than yes. */
function qualifiesItsYes(answer: string): boolean {
  const raw = normalizeOwnerReply(answer);
  if (raw.includes('?')) return true;
  if (DISMISSAL_RE.test(raw)) return true;
  if (REFUSAL_EMOJI_RE.test(raw)) return true;
  const meaningful = stripBenignNegations(raw);
  return NEGATION_RE.test(meaningful)
    || CONDITIONAL_RE.test(meaningful)
    || QUALIFIER_RE.test(meaningful)
    || REFUSAL_WORD_ANYWHERE_RE.test(meaningful);
}

/**
 * TRUE for a BARE affirmative — the only free text that may resolve a
 * closed-choice card: at most BARE_AFFIRMATIVE_MAX_WORDS words, EVERY one a
 * yes-word, a courtesy / connective word or a word of one of this card's
 * resolving option labels, at least one of them affirming, no word repeated
 * past BARE_AFFIRMATIVE_REPEAT_MAX, and no question mark, negation (the "no
 * problem" / "no worries" idioms aside), condition, qualifier, refusal word
 * or emoji, dismissal or failure signal. 👍 ✅ ✔️ 🆗 read as "yes".
 * Anything else is ambiguous, and ambiguous stays blocked.
 */
export function isBareAffirmative(answer: string, options?: GateOption[] | null): boolean {
  const raw = normalizeOwnerReply(answer);
  if (!raw) return false;
  if (hasFailureSignal(raw) || qualifiesItsYes(raw)) return false;
  const words = replyWords(raw.replace(AFFIRM_EMOJI_RE, ' yes ').replace(NO_PROBLEM_IDIOM_RE, ' '));
  if (!words.length || words.length > BARE_AFFIRMATIVE_MAX_WORDS) return false;
  const seen = new Map<string, number>();
  for (const w of words) {
    const n = (seen.get(w) ?? 0) + 1;
    if (n > BARE_AFFIRMATIVE_REPEAT_MAX) return false;
    seen.set(w, n);
  }
  const vocab = labelVocabulary(options);
  let affirmed = false;
  for (const w of words) {
    if (BARE_YES_WORDS.has(w)) { affirmed = true; continue; }
    if (BARE_FILLER_WORDS.has(w)) continue;
    const stem = wordStem(w);
    if (vocab.affirmingExact.has(w) || vocab.affirmingStems.has(stem)) { affirmed = true; continue; }
    if (vocab.allowed.has(stem)) continue;
    return false;
  }
  return affirmed;
}

/**
 * TRUE when an option LABEL is itself a non-go-ahead branch: a refusal /
 * later / block word anywhere in it, a refusal emoji, or a failure signal.
 * Good-news negations ("Installed — no errors") are not refusals.
 */
export function isNonResolvingLabel(label: string): boolean {
  const raw = normalizeOwnerReply(label);
  if (REFUSAL_EMOJI_RE.test(raw)) return true;
  // Good-news negations ("no blockers, proceed", "no issues") are stripped
  // before the anchored check too, so their leading "no" is not a refusal.
  const meaningful = stripBenignNegations(raw).replace(/^[\s,;:—–-]+/, '');
  if (NON_RESOLVING_LABEL_RE.test(meaningful)) return true;
  if (hasFailureSignal(raw)) return true;
  return REFUSAL_WORD_ANYWHERE_RE.test(meaningful);
}

/**
 * Validate a card's stored options for classification. `null` / absent = the
 * card declared no options (a legitimate free-text card). Anything else must
 * be an array of objects with a string `id` and a non-empty string `label`;
 * a malformed value is NOT an option-less card — the caller must fail closed.
 */
export function parseGateOptions(raw: unknown):
  | { ok: true; options: GateOption[] | null }
  | { ok: false; reason: string } {
  if (raw === null || raw === undefined) return { ok: true, options: null };
  if (!Array.isArray(raw)) return { ok: false, reason: `options is ${typeof raw}, not an array` };
  for (const o of raw) {
    if (!o || typeof o !== 'object' || typeof (o as any).id !== 'string' || typeof (o as any).label !== 'string' || !(o as any).label.trim()) {
      return { ok: false, reason: 'options array holds a malformed entry' };
    }
  }
  return { ok: true, options: raw as GateOption[] };
}

/** The comparison key for a typed answer vs an option label: normalised,
 *  lowercased, wrapping quotes / brackets and trailing . ! , ; : dropped (a
 *  trailing "?" is kept — "Install?" is a question, not a pick). */
function optionMatchKey(text: string): string {
  return normalizeOwnerReply(text).toLowerCase().replace(/^["'(\[]+|["')\].!,;:]+$/g, '').trim();
}

/**
 * Match an answer to a declared option: exact id, case-insensitive label, or a
 * bare 1-based number — the SAME three rules owner-questions'
 * matchAnswerToOption applies (duplicated here only to keep this leaf
 * import-free), run FIRST on the raw text so the two agree whenever that one
 * matches. Then a normalised fallback the stored-answer matcher does not have:
 * typography, case, wrapping quotes and trailing punctuation are ignored
 * ("install." / "“Install”" pick "Install", "Don’t install" picks "Don't
 * install", "2." picks option 2). `owner-gate-resolution.test.ts` pins the
 * superset relation on a shared table so the two cannot silently diverge.
 */
export function matchGateOption(options: GateOption[], answer: string): GateOption | null {
  const a = String(answer ?? '').trim();
  if (!a || !options.length) return null;
  const byId = options.find((o) => o.id === a);
  if (byId) return byId;
  const lower = a.toLowerCase();
  const byLabel = options.find((o) => String(o.label ?? '').toLowerCase() === lower);
  if (byLabel) return byLabel;
  if (/^\d{1,2}$/.test(a)) {
    const n = parseInt(a, 10);
    if (n >= 1 && n <= options.length) return options[n - 1];
  }
  const key = optionMatchKey(a);
  if (!key) return null;
  const byKey = options.find((o) => optionMatchKey(String(o.label ?? '')) === key);
  if (byKey) return byKey;
  if (/^\d{1,2}$/.test(key)) {
    const n = parseInt(key, 10);
    if (n >= 1 && n <= options.length) return options[n - 1];
  }
  return null;
}

/**
 * Classify an answered gate. The caller owns the counter-question and hold
 * arms (it knows provenance and the row's own question-form flag); passing
 * `counterQuestion` short-circuits to that outcome so the caller's precedence
 * order is preserved here.
 */
export function classifyGateResolution(input: {
  /** The stored answer text. */
  answer: string;
  /** The options the card DECLARED (empty/absent = a free-text question). */
  options?: GateOption[] | null;
  /** The option id the answer path recorded on the row, when it matched one. */
  chosenOption?: string | null;
  /** The caller already decided the reply is question-form (asked-back arm). */
  counterQuestion?: boolean;
}): GateResolutionOutcome {
  if (input.counterQuestion === true) return 'counter_question';
  const answer = normalizeOwnerReply(input.answer);
  const options = Array.isArray(input.options) ? input.options.filter(Boolean) : [];
  // 1. A recorded / matched option pick decides the branch — including the
  //    resolves:false branch, which is a deliberate "not this" tap. A label
  //    that is ITSELF a refusal/later ("Don't install", "Defer", "Skip") is a
  //    non-resolving branch even when the flagger never set the flag.
  const chosenId = String(input.chosenOption ?? '').trim();
  const matched = (chosenId ? options.find((o) => o.id === chosenId) ?? null : null)
    ?? matchGateOption(options, String(input.answer ?? ''));
  if (matched) {
    return matched.resolves === false || isNonResolvingLabel(String(matched.label ?? ''))
      ? 'non_affirmative_option'
      : 'affirmative_option';
  }
  // 2. A failure report is never a go-ahead, whatever the card shape.
  if (hasFailureSignal(answer)) return 'non_affirmative_failure';
  // 3. Neither is an answer carrying a refusal emoji ("yes ❌", "ok 🚫").
  if (REFUSAL_EMOJI_RE.test(answer)) return 'non_affirmative_ambiguous';
  // 4. A closed-choice card is fail-closed: outside the enumeration is new
  //    information, unless the owner typed a BARE yes.
  if (options.length) {
    if (isBareAffirmative(answer, options)) return 'affirmative_free_text';
    return isExplicitAffirmative(answer) || DISMISSAL_RE.test(answer) ? 'non_affirmative_ambiguous' : 'non_affirmative_unmapped';
  }
  // 5. A card that declared no options keeps the classic release (noun-phrase
  //    decisions are decisions). Holds / counter-questions were handled by the
  //    caller before reaching here. A reply that opens with a yes-word (or
  //    dismisses) must not qualify that yes away.
  if ((isExplicitAffirmative(answer) || DISMISSAL_RE.test(answer)) && qualifiesItsYes(answer)) return 'non_affirmative_ambiguous';
  //    A refusal is not a decision to proceed either ("Don't", "Do not",
  //    "nah", "cancel", "never"): the same word list that makes an option
  //    label non-resolving. The caller's hold arm catches "no" / "not yet" /
  //    "stop" first; this catches the refusals it does not know.
  if (isNonResolvingLabel(answer)) return 'non_affirmative_ambiguous';
  return 'affirmative_free_text';
}

/**
 * The note a gate-blocked row carries when the answer was NOT an affirmative
 * resolution: the row stays blocked and the reason quotes the answer verbatim.
 *
 * Deliberately free of every OWNER_WAIT_CLAIM_RE shape ("awaiting the owner",
 * "needs owner", "owner's <noun> decision/answer/call…", "pending the owner"):
 * this row is not a claim that the owner owes a decision — the owner answered
 * and the answer did not decide — so the unbacked-claim watchdog must never
 * wake the lane to re-file it (the same note discipline as the hold arm). The
 * regression test asserts this against the real regex.
 */
export function gateNonAffirmativeNote(input: {
  outcome: GateResolutionOutcome;
  answer: string;
  /** Who answered — only used to word the opening phrase. */
  answeredBy?: 'owner' | 'supervisor' | 'default';
  question?: string | null;
  source: string;
  /** Storage cap (progressNoteMax()). */
  max?: number;
}): string {
  const who = input.answeredBy === 'supervisor'
    ? 'supervisor ruling'
    : input.answeredBy === 'default'
      ? 'preset default'
      : 'owner reply';
  const why = input.outcome === 'non_affirmative_option'
    ? 'that branch is a non-resolving option'
    : input.outcome === 'non_affirmative_failure'
      ? 'it reports a failure of the gate\'s premise'
      : input.outcome === 'non_affirmative_ambiguous'
        ? 'it is not a plain yes (negated, conditional, qualified, refused, dismissive or asked as a question)'
        : input.outcome === 'non_affirmative_card_unreadable'
          ? 'the answered card could not be read back, so the answer could not be checked against it'
          : 'it maps to none of the card\'s options';
  // Re-filing the SAME question is the wrong instruction when the owner just
  // reported the premise broken — the missing FACT has to be established
  // first, and only then is a fresh question meaningful.
  const followUp = input.outcome === 'non_affirmative_failure'
    ? 'Fix or establish the missing fact first (the answer says the premise failed), then either re-file a question about the NEW state with flag_owner_question, or clear the block yourself with todo_update if the work never needed the owner.'
    : input.outcome === 'non_affirmative_card_unreadable'
      ? 'Fix or unblock: if the work never needed the owner, clear the block yourself with todo_update; if it still does, re-file the question with flag_owner_question and pair the block with the new oq_ id.'
      : 'Fix or unblock: if the work never needed the owner, clear the block yourself with todo_update; if it still does, re-file a question that offers the options this answer showed were missing, and pair the block with the new oq_ id.';
  const note =
    `Gate NOT resolved by the ${who}${input.question ? ` ("${String(input.question).slice(0, 60)}")` : ''}: ` +
    `"${String(input.answer ?? '').slice(0, 100)}" — ${why}, so it is not a go-ahead. ` +
    `The gated work stays BLOCKED and must not start off this answer (${input.source}). ` +
    followUp;
  const max = input.max ?? 2000;
  return note.length > max ? `${note.slice(0, Math.max(0, max - 1))}…` : note;
}
