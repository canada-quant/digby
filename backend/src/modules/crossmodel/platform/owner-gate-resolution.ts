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
 *   1. An option PICK resolves iff the option never declared `resolves:false`.
 *      A flagger that enumerates a decision space can say "this branch is not
 *      a go-ahead" (the console-action card's injected "Error" / "Defer"
 *      options are exactly that). Absent the flag = resolves, so every stored
 *      legacy card and every existing caller keeps its behaviour — except an
 *      option whose LABEL is itself a refusal/later ("Don't install", "Not
 *      yet", "Defer", "Skip"), which never resolves however it is selected.
 *   2. A CLOSED-CHOICE card (the flagger declared options) is fail-closed: a
 *      free-text answer that maps to no option does NOT resolve. The flagger
 *      enumerated the possible answers; anything outside the enumeration is
 *      new information (an error report, a counter-proposal, an aside), not a
 *      pick. The one carve-out is an explicit affirmative lead ("yes, it
 *      installed"), which humans type when they ignore the buttons.
 *   3. A FAILURE REPORT never resolves — on any card shape, options or not.
 *      "Error", "install failed", "couldn't install", "doesn't work" are
 *      statements about the premise, never about the decision.
 *   4. A card that declared NO options keeps the classic release: the answer
 *      is a decision unless it is a counter-question (asked-back arm) or a
 *      hold (hold arm) — both checked by the caller, which owns those arms.
 *      Rule 3 still applies.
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
  | 'non_affirmative_failure';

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
 * An explicit affirmative OPENING token — what a human types when they want
 * the yes branch and ignore the buttons. Deliberately a small closed list:
 * the point of fail-closed is that nothing gets in by accident.
 */
export const EXPLICIT_AFFIRMATIVE_LEAD_RE =
  /^\s*(?:yes|yeah|yep|yup|sure|ok|okay|done|completed?|finished|installed|saved|applied|succeeded|success|worked|works|proceed(?:ing)?|approved|confirmed|correct|go|go\s+ahead|green|passed)\b/i;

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
 * A FAILURE predicate anywhere in the reply. Narrow on purpose: only
 * unambiguous failure words — a decision noun ("ca-central-1") must never
 * look like one, and an ordinary decision sentence must not be swallowed.
 * Negated occurrences ("no errors", "0 failures", "error-free", "without
 * errors") are skipped — see hasFailureSignal.
 */
export const FAILURE_SIGNAL_RE =
  /\b(?:error(?:s|ed)?|fail(?:s|ed|ure|ures)?|exception|crash(?:ed|es)?|denied|refused|missing|broken|not\s+install(?:ed)?|didn'?t\s+install|doesn'?t\s+work|didn'?t\s+work|not\s+working|doesn'?t\s+run|didn'?t\s+run|can'?t|cannot|can\s+not|couldn'?t|could\s+not|unable\s+to)\b/i;

/** Idioms where a failure-looking word is not a failure report ("cannot wait",
 *  "can't wait to see it") — stripped before the signal test. */
const BENIGN_FAILURE_IDIOM_RE = /\b(?:can'?t|cannot|can\s+not|couldn'?t|could\s+not)\s+wait\b/gi;

/** A negation word immediately governing a failure token ("no errors",
 *  "0 errors", "without errors"). Only a literal ZERO counts as a count
 *  negation — "2 errors" is a failure report, not a negated one. */
const NEGATED_FAILURE_RE =
  /\b(?:no|zero|without|never\s+any|not\s+any|0)\s+(?:\w+\s+){0,2}?(?:errors?|failures?|exceptions?|crashes?|denials?)\b/i;

/** "error-free" / "failure-free" — the hyphenated form of the same negation. */
const FREE_OF_FAILURE_RE = /\b(?:error|failure|exception|crash|incident)s?-free\b/i;

/** "no problem" / "no worries" — a benign lead, never a failure. */
const BENIGN_NO_RE = /^\s*(?:no|nope|nah)[\s,;—-]*(?:problem|worries|concerns?|rush|hurry|objections?|sweat|doubts?|issues?)\b/i;

/**
 * TRUE when the answer reports a failure that must never read as a go-ahead.
 * A negated failure phrase ("no errors", "zero failures", "without errors")
 * and the benign "no problem/rush/issues" class are NOT signals.
 */
export function hasFailureSignal(answer: string): boolean {
  const raw = String(answer ?? '').trim();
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
  const raw = String(answer ?? '').trim();
  if (!raw) return false;
  return EXPLICIT_AFFIRMATIVE_LEAD_RE.test(raw);
}

/**
 * Match an answer to a declared option: exact id, case-insensitive label, or a
 * bare 1-based number. The SAME three rules owner-questions' matchAnswerToOption
 * applies — duplicated here only to keep this leaf import-free;
 * `owner-gate-resolution.test.ts` cross-checks the two on a shared table so they
 * cannot silently diverge.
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
  const answer = String(input.answer ?? '').trim();
  const options = Array.isArray(input.options) ? input.options.filter(Boolean) : [];
  // 1. A recorded / matched option pick decides the branch — including the
  //    resolves:false branch, which is a deliberate "not this" tap. A label
  //    that is ITSELF a refusal/later ("Don't install", "Defer", "Skip") is a
  //    non-resolving branch even when the flagger never set the flag.
  const chosenId = String(input.chosenOption ?? '').trim();
  const matched = (chosenId ? options.find((o) => o.id === chosenId) ?? null : null)
    ?? matchGateOption(options, answer);
  if (matched) {
    return matched.resolves === false || NON_RESOLVING_LABEL_RE.test(String(matched.label ?? ''))
      ? 'non_affirmative_option'
      : 'affirmative_option';
  }
  // 2. A failure report is never a go-ahead, whatever the card shape.
  if (hasFailureSignal(answer)) return 'non_affirmative_failure';
  // 3. A closed-choice card is fail-closed: outside the enumeration is new
  //    information, unless the owner plainly typed a yes.
  if (options.length) {
    return isExplicitAffirmative(answer) ? 'affirmative_free_text' : 'non_affirmative_unmapped';
  }
  // 4. A card that declared no options keeps the classic release (noun-phrase
  //    decisions are decisions). Holds / counter-questions were handled by the
  //    caller before reaching here.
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
      : 'it maps to none of the card\'s options';
  // Re-filing the SAME question is the wrong instruction when the owner just
  // reported the premise broken — the missing FACT has to be established
  // first, and only then is a fresh question meaningful.
  const followUp = input.outcome === 'non_affirmative_failure'
    ? 'Fix or establish the missing fact first (the answer says the premise failed), then either re-file a question about the NEW state with flag_owner_question, or clear the block yourself with todo_update if the work never needed the owner.'
    : 'Fix or unblock: if the work never needed the owner, clear the block yourself with todo_update; if it still does, re-file a question that offers the options this answer showed were missing, and pair the block with the new oq_ id.';
  const note =
    `Gate NOT resolved by the ${who}${input.question ? ` ("${String(input.question).slice(0, 60)}")` : ''}: ` +
    `"${String(input.answer ?? '').slice(0, 100)}" — ${why}, so it is not a go-ahead. ` +
    `The gated work stays BLOCKED and must not start off this answer (${input.source}). ` +
    followUp;
  const max = input.max ?? 2000;
  return note.length > max ? `${note.slice(0, Math.max(0, max - 1))}…` : note;
}
