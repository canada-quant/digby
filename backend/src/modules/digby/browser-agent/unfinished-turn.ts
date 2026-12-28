/**
 * Ticket cbcaeca0 — an UNFINISHED browser sub-agent turn must never be handed
 * back as the task result.
 *
 * Incident (2026-12-10, unattended read-only research): 7 of 8 browser_task calls
 * on public ministry / legal-portal pages returned a few dozen characters of the
 * sub-agent's mid-thought narration instead of a report —
 *
 *   "The extract is getting truncated before the footer. Let me target just the
 *    footer bar precisely."
 *   "PDF content isn't readable in the snapshot... Let me return to the AI page..."
 *   "The root domain also times out..."
 *
 * Mechanism: a model turn that carries NO tool calls is treated as the final
 * answer (glm-loop's no-tool-call break). Normally that turn is a report. But a
 * model that "forgets" to emit the tool call writes only the sentence that would
 * have preceded it — and that sentence, alone, ends the task.
 *
 * This detector is deliberately CONSERVATIVE about REPORTS: a stated limit and an
 * offer to the reader are always returned, and a plan-like preface that is followed
 * by a result is a report. The cost of a false positive is a correct answer thrown
 * away (an independent review of the first draft showed "The requested URL does not
 * exist." and "I'll provide the result: the footer is © 2026." being withheld).
 *
 * It is NOT conservative about a trailing plan (batch-train conductor ruling,
 * 2026-12-10): when the LAST clause announces an action the agent intends to take,
 * the turn is unfinished whether or not a continuation mark follows — even when a
 * finding precedes it. "The page title is Ministry of Education. I will now check
 * the footer." announced a check that never ran; withheld, the wrap-up answered
 * with the footer text. A withheld turn is re-asked over the observation history,
 * so a real finding in it is not lost.
 *
 * Kept as a zero-runtime-import pure leaf so glm-loop.ts and keyless unit tests
 * import it without touching partial mocks or env / DB modules.
 */

/** A first-person plan the speaker is about to carry out: "Let me …", "I'll …",
 *  "I will …", "I'm going to …", "I need to …", "I should …", "Back to X — I'll …".
 *  Anchored at a sentence start (optional bullet / numbering / short lead-in). */
const PLAN_START_RE =
  /(?:^|[.!?…]\s+|\n+|—\s*|-\s+)(?:[-*•–]\s+)?(?:\d+[.)]\s+)?(?:(?:ok(?:ay)?|so|now|then|and|but|well|alright|hmm|wait|instead|first|next)[,!]?\s+)?(?:let me|let's|lemme|i'll|i will|i would|i should|i need to|i have to|i must|i'm going to|i am going to|i just (?:need|have) to|going to|back to the [^.;:—]{1,40}(?:\s+[—-]\s*|\s+)i'll)\b/i;

/** The text ends on a continuation mark: a trailing ellipsis (ASCII or Unicode),
 *  an em dash or a spaced ASCII hyphen. The "cut off mid-thought" shape of the
 *  incident fragments. */
const TRAILING_CONTINUATION_RE = /(?:\.\.\.|…|\u2026|—|-)\s*$/;

/** Past-tense / completed voice: the action is REPORTED, not planned. */
/** Completed-action words that are UNAMBIGUOUSLY past / result voice. Deliberately
 *  excludes `read`, `see`, `use`, `open`, `check`, `load` — present-tense plan verbs
 *  that also read as past tense, which acquitted "Let me read the footer."
 *  (independent review finding 2). */
const COMPLETED_RE = /\b(?:targeted|extracted|returned|captured|took|grabbed|retrieved|got|found|verified|confirmed|completed|finished|was able to|were able to|managed to|i (?:have|'ve) (?:read|seen|opened|checked|loaded|used))\b/i;

/** A first-person STATEMENT OF LIMIT (a finding, not a plan): "I can't read …",
 *  "I couldn't find …", "I was unable to …". Each limit is matched in its contracted AND its
 *  spaced form (conductor review of head 217fe740, blocking 1). The pattern matched the
 *  contractions only, so "I could not read the footer. I will try again next time." was judged
 *  by the trailing-plan rule and withheld, and the agent's own usable statement was thrown
 *  away. A bare "I will not …" is deliberately NOT a limit arm: it also declines an action
 *  ("I will not open the link; I will read the page source instead."), and the plan after
 *  that must stay withheld. */
const LIMIT_RE = /\b(?:i (?:ca|wo|could)n(?:'t|not)|i(?:'m| am) unable to|i was unable to|i wasn't able to|i didn't manage to|i do not have|i don't have|i could not|i(?:'m| am) not able to|i was not able to|i did not manage to|i will not be able to)\b/i;

/** A first-person PRESENT-state note ("I'm on the law tab", "I have the page
 *  open") — narration of where the agent is. */
const PRESENT_STATE_RE = /\bi(?:'m| am)\s+(?:now\s+|still\s+|back\s+on\s+|on\s+|at\s+|in\s+|looking at|viewing|using|reading)\b/i;

/** Third-person observation of the agent's OWN process: "The extract is getting
 *  truncated", "The root domain also times out". Used ONLY together with a trailing
 *  continuation mark (rule 2) — on its own, "The API path doesn't exist" is a finding. */
const PROCESS_OBSERVATION_RE =
  /\b(?:is getting truncated|is truncated|keeps (?:timing out|failing|truncating)|(?:also|still|again) times? out|(?:also|still) timed out|times out again|is not readable|isn't readable|does not exist|doesn't exist|did not load|didn't load)\b/i;

/** The text asks the READER something or offers a follow-up: "Let me know if …".
 *  A report's closing line, not a plan. */
const READER_OFFER_RE = /\b(?:let me know|tell me (?:if|when|whether)|feel free to| happy to (?:also|continue)|i can (?:also|provide|share|continue) )\b/i;

/** The text states a RESULT: a finding, a quote, a value, a conclusion. Present
 *  after a colon or an "is/reads/shows" copula, or an explicit absence. */
const FINDING_RE =
  /\b(?:is|are|was|were|reads?|shows?|says?|contains?|displays?|lists?)\s+(?:(?:the|a|an|no|not)\s+)?(?:["'“‘]|\p{Lu}|\d)|[::]\s*["'“‘\p{L}\d]|\b(?:no|none|nothing|missing|absent|unavailable|not present|could not be (?:read|found|reached|loaded)|can(?:not|'t) be (?:read|found|reached|loaded))\b|©|\b(?:19|20)\d{2}\b|\b\d+\s*(?:seconds?|secs?|ms|minutes?|min)\b/u;

/** Ordinary RESULT phrasings FINDING_RE missed (conductor review round 3, blocker 1;
 *  batch 2b finding 1): a stated miss, an HTTP error status, an unreadable / empty /
 *  invisible element. Counted ONLY in a sentence whose last clause is not a plan, so
 *  "I will check whether the page is blocked." (a plan that mentions a state) stays a
 *  plan while "The page is blocked." is a finding. */
const RESULT_PHRASE_RE =
  /\b(?:not found|not readable|not visible|no longer (?:exists|available)|came back (?:empty|blank|with nothing)|(?:[45]\d{2}\s+(?:error|status|code|response|page|not found)|(?:error|status|http|response)(?:\s+code)?\s*[:=]?\s*[45]\d{2}\b|(?:returned|responded with|gave|threw|raised)\s+(?:an?\s+)?[45]\d{2}\b)|(?:could not|couldn't|can(?:not|'t)) be (?:extracted|opened|rendered)|(?:is|are|was|were) (?:empty|blank|closed|blocked))\b/i;

/** A quoted piece of page content introduced as a result ("The footer reads: \"© …\"").
 *  Tested on the RAW text: unquoted() strips quotes before the plan logic runs, and
 *  that stripped a quoted result before the finding gate (batch 2b finding 1). */
const QUOTED_RESULT_RE =
  /\b(?:reads?|says?|shows?|displays?|contains?|lists?|states?|title|text|result|footer|content|output|copyright|name|price)\s*[:\uFF1A]\s*["'\u201C\u2018]/i;

/** Verbs that INTRODUCE a report rather than announce a next browser action:
 *  "I'll summarize …", "I will now report …". Matched only DIRECTLY AFTER the plan
 *  verb, so "inspect the page before answering" (a plan that merely mentions
 *  answering) is not mistaken for a report. */
const REPORT_INTRO_RE =
  /(?:\b(?:let me|let's|lemme|i'll|i will|i would|i should|i need to|i have to|i must|i'm going to|i am going to|going to)\s+)(?:now\s+|just\s+)?(?:summariz|report|note|provid|giv|stat|describ|clarif|mention|explain|answer|present|list|conclud|recap|confirm)\w*\b/i;

/** Browser / process actions a plan verb normally announces when it IS a plan.
 *  `see` is here as a bare verb ("Let me see the footer."): a plan to LOOK, not a
 *  stated result — a result needs a finding, which the gate above already honoured. */
const NEXT_ACTION_RE =
  /\b(?:navigate|go (?:to|back)|return (?:to|back)|head (?:to|back)|open|load|reload|scroll|click|wait|target|extract|snapshot|screenshot|read|see|check|try|attempt|retr(?:y|ies)|switch|search|look|visit|fetch|grab|get_content|use|take|capture|run|inspect|view|expand)\b/i;

/** Stems of the next actions above in the GERUND ("opening", "clicking", "reading").
 *  The dropped e of "use" and the doubled t of "get" belong to the ending ("us" +
 *  "ing", "gett" + "ing"). `see` is left out on purpose: "I should be seeing …"
 *  describes a state the agent believes it is in, not an action it announces. `using`
 *  and `trying` are deductive in the same position ("I must be using …", "I should be
 *  trying …"), which the lead rule on the "be" form below already excludes. */
const NEXT_ACTION_GERUND_SRC =
  'navigat|open|load|reload|scroll|click|wait|target|extract|snapshot|screenshot|read|check|attempt|retry|try|switch|search|look|visit|fetch|grab|gett|captur|us|inspect|view|expand|tak|runn';

/** A plan whose action is in the GERUND (conductor review of head a8065736, gap 1).
 *  NEXT_ACTION_RE above matches the bare verb only, so "I will start by opening the
 *  site." had no next action and was returned as the finished report. The gerund counts
 *  ONLY directly behind the plan verb, through an aspectual / manner connector:
 *  "I will start by opening the site.", "I will begin by reading the footer.",
 *  "I'll keep scrolling.", "I'll be reading the footer next."
 *
 *  A gerund anywhere else in the clause is a DESCRIPTION, not an announced action —
 *  "I have to say the page is using a canvas." and "I must be loading the wrong URL."
 *  are reports — so the future-progressive form is accepted after a plain future only
 *  (I'll / I will / I'm going to), never after "I must" / "I have to" / "I should". */
const GERUND_PLAN_RE = new RegExp(
  String.raw`\b(?:let me|let's|lemme|i'll|i will|i would|i should|i need to|i have to|i must|i'm going to|i am going to|i just (?:need|have) to)\s+(?:(?:now|then|also|just|first)\s+)?`
    + String.raw`(?:start|begin|proceed|finish|continue|keep)(?:\s+on)?\s+(?:(?:by|with)\s+)?(?:${NEXT_ACTION_GERUND_SRC})ing\b`
    + String.raw`|\b(?:i'll|i will|i'm going to|i am going to)\s+(?:(?:now|then|also|just|first)\s+)?be\s+(?:${NEXT_ACTION_GERUND_SRC})ing\b`,
  'i',
);

/** Stands in for a quoted / fenced span while the text is split into sentences. A
 *  private-use character: no word character, so no plan or finding pattern reads it. */
const QUOTED_SPAN = '\uE000';

/** Quoted or fenced material is page content, not the agent's voice. */
function unquoted(text: string): string {
  return maskQuoted(text).split(QUOTED_SPAN).join(' ');
}

/** The same spans kept as ONE opaque unit each, instead of being deleted. A quoted
 *  result must still occupy its own sentence / clause when the last clause is judged
 *  (conductor review of head a8065736, gap 2): with the quote removed, "Let me read the
 *  footer. \"All rights reserved\"." read as a plan with nothing after it and was
 *  withheld. Inside a plan the unit is only an argument ("Let me open the \uE000 page."). */
function maskQuoted(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ` ${QUOTED_SPAN} `)
    .replace(/`[^`\n]*`/g, ` ${QUOTED_SPAN} `)
    .replace(/"[^"\n]*"/g, ` ${QUOTED_SPAN} `)
    .replace(/\u201c[^\u201d\n]*\u201d/g, ` ${QUOTED_SPAN} `)
    .replace(/^ {0,3}>.*$/gm, ` ${QUOTED_SPAN} `);
}

/** Sentence-sized pieces of the agent's own voice, each quoted / fenced span kept as
 *  one unit. An em dash and a spaced ASCII hyphen are sentence boundaries too (batch 2b
 *  finding 3): "The page title is X — I'll check the footer —" is a finding FOLLOWED BY a
 *  plan. */
function splitSentences(masked: string): string[] {
  return masked.split(/(?:[.!?…\u2014]+|\s-\s|\n+)\s*/).map((s) => s.trim()).filter(Boolean);
}

/** Clause-sized pieces of one sentence. A result that follows a plan-like preface in
 *  the SAME sentence sits after one of these: "I will open the page, then it came back
 *  empty." / "Let me check the page: it returned a 404 error."
 *
 *  A coordinating conjunction that is FOLLOWED by a first-person plan verb is a clause
 *  boundary too (independent review at aaf09b8e): "The page title is Ministry of
 *  Education and I will now check the footer." announces a check in its last clause just
 *  as the two-sentence form does. A conjunction followed by anything else keeps the
 *  sentence whole, so "I clicked the button and nothing happened." stays a finding.
 *
 *  A bare comma before a first-person plan verb is a boundary in the same position
 *  (conductor review of a8065736): "The page title is Ministry of Education, I will now
 *  check the footer." is the comma-splice form of the same trailing plan. */
const PLAN_VERB_SRC =
  String.raw`(?:(?:now|then|also|just|first)\s+)?(?:i(?:'ll| will| would| should| need to| have to| must|'m going to| am going to)\b|let me\b|let's\b|lemme\b)`;
const COORDINATED_PLAN_SPLIT_RE = new RegExp(
  String.raw`[,\s]\s*(?:and|so|but|yet|or|nor)\s+(?=${PLAN_VERB_SRC})|,\s*(?=${PLAN_VERB_SRC})`,
  'i',
);

function splitClauses(sentence: string): string[] {
  return sentence
    // "…, nor will I check the footer." announces the same next action in inverted form.
    .replace(/\bnor\s+will\s+i\s+/i, 'I will ')
    .split(/(?:;|:|\bthen\b|,\s*and\s+(?=it\b|the\b|this\b|that\b|there\b))\s*/)
    .flatMap((c) => c.split(COORDINATED_PLAN_SPLIT_RE))
    .map((c) => c.trim())
    .filter(Boolean);
}

/** A clause that announces a NEXT browser / process action the agent intends to take,
 *  as a bare verb ("I will open the page") or as a gerund behind a connector ("I will
 *  start by opening the page"). A report-intro verb ("I'll summarize the result") is
 *  not a next action. */
function isPlanClause(clause: string): boolean {
  if (!PLAN_START_RE.test(clause) || REPORT_INTRO_RE.test(clause)) return false;
  return NEXT_ACTION_RE.test(clause) || GERUND_PLAN_RE.test(clause);
}

/** A sentence is a plan when its LAST clause is one: whatever precedes the final
 *  clause is the preface, the final clause is what the agent is about to do. */
function isPlanSentence(sentence: string): boolean {
  const clauses = splitClauses(sentence);
  return clauses.length > 0 && isPlanClause(clauses[clauses.length - 1]);
}

/** What may stand between the clause's plan verb and a limit that is the agent's own
 *  statement: a verb of ADMITTING ("I must say I could not read the footer."). REPORT_INTRO_RE
 *  covers the other reporting verbs; these were missing there, and a limit after one of them
 *  read as the object of a plan because the limit itself names an action ("read"). */
const STATING_TAIL_RE = /^\s*(?:(?:now|then|also|just|first)\s+)?(?:say|admit|confess|concede|acknowledge)\b[\s,;:]*(?:that\s+)?$/i;

/** The agent STATES a limit in a clause of its own. In a plan clause the limit is the
 *  agent's statement only when nothing but a verb of admitting stands between the plan verb
 *  and the limit: "I will not be able to read the footer." (which the plan pattern also reads
 *  as "I will … read") or "I must say I could not read the footer.". After anything else
 *  ("Let me check why I could not load the page.") the limit is what the announced action is
 *  about, not a statement of a limit, and it does not acquit the plan. */
/** Single-quoted page text, under the rule a single quote must meet to be a quote mark:
 *  it OPENS after a space, an opening bracket or the start of the text AND CLOSES before a
 *  space, punctuation or the end. An apostrophe between word characters is page text, never
 *  a delimiter, so the apostrophe in "couldn't" / "it's" is not a quote; a span never
 *  crosses a line break. Curly singles are already normalised to ASCII at the detector entry. */
const SINGLE_QUOTED_RE = /(^|[\s([{<])'((?:[^'\n\r\u2028\u2029]|(?<=\w)'(?=\w))*)'(?=[\s.,;:!?)\]}>"'\u2014\u2013\u2026-]|$)/gm;

/** Every single-quoted span of `text` (its content, as `[start, end)`): page text the agent
 *  quoted, not the agent's own statement. */
function singleQuotedSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  SINGLE_QUOTED_RE.lastIndex = 0;
  for (let m = SINGLE_QUOTED_RE.exec(text); m; m = SINGLE_QUOTED_RE.exec(text)) {
    const contentStart = m.index + m[1].length + 1;
    spans.push([contentStart, contentStart + m[2].length]);
  }
  return spans;
}

/** The inverted plan form, rewritten exactly as splitClauses rewrites it. The pattern must stay
 *  the same as the rewrite inside splitClauses. */
const NOR_WILL_I_RE = /\bnor\s+will\s+i\s+/i;
const NOR_WILL_I_REPLACEMENT = 'I will ';

/** Every limit phrase of a clause, in order (LIMIT_RE itself carries no `g`). */
const LIMIT_ALL_RE = new RegExp(LIMIT_RE.source, `${LIMIT_RE.flags.replace('g', '')}g`);

/** `quotedLimitIsPageText` is set only when the text ENDS in an announced action: then a
 *  limit the agent QUOTES is page text and does not acquit that plan. Without a trailing plan
 *  the limit rule reads exactly as before. */
function statesLimit(text: string, quotedLimitIsPageText: boolean): boolean {
  const masked = maskQuoted(text).trim();
  // The quoted spans are read from the WHOLE masked text: a sentence or clause boundary inside
  // the quotes ("'I could not load more. Retry later'", "'…more; retry later'") would otherwise
  // cut a span in two and leave its limit unquoted.
  const quotedSpans = singleQuotedSpans(masked);
  // Page text is not the agent's voice for a LATER limit either, once a quoted limit was
  // skipped that — read as the agent's own statement — would have acquitted: the turn was
  // returned through that quoted limit, so the agent's own limit after it must still acquit
  // ("…'I could not load more. I will scroll', but I could not proceed."). A quoted limit that
  // would not have acquitted changes nothing: later limits are judged exactly as before.
  let pageText = false;
  let sentenceFrom = 0;
  return splitSentences(masked).some((sentence) => {
    const sentenceAt = masked.indexOf(sentence, sentenceFrom);
    if (sentenceAt >= 0) sentenceFrom = sentenceAt + sentence.length;
    // splitClauses judges the sentence with its inverted plan form rewritten ("…, nor will I
    // say I could not load more" becomes "I will say I could not load more"), so the clauses
    // are located in THAT text and a position in it is mapped back to the sentence. A
    // rewritten clause is no longer a part of the sentence itself (independent review of the
    // fix round: the quoted limit of a rewritten clause still acquitted the trailing plan).
    const inverted = NOR_WILL_I_RE.exec(sentence);
    const rewritten = inverted ? sentence.replace(NOR_WILL_I_RE, NOR_WILL_I_REPLACEMENT) : sentence;
    const toSentence = (at: number): number => {
      if (!inverted || at <= inverted.index) return at;
      if (at >= inverted.index + NOR_WILL_I_REPLACEMENT.length) {
        return at - NOR_WILL_I_REPLACEMENT.length + inverted[0].length;
      }
      // Inside the replaced words: the same offset is inside the original match.
      return at;
    };
    let from = 0;
    return splitClauses(sentence).some((clause) => {
      const offset = rewritten.indexOf(clause, from);
      if (offset >= 0) from = offset + clause.length;
      LIMIT_ALL_RE.lastIndex = 0;
      for (let limit = LIMIT_ALL_RE.exec(clause); limit; limit = LIMIT_ALL_RE.exec(clause)) {
        // A limit the agent QUOTES is page text, not its own statement (conductor review of
        // head 44cd1697): "The footer says 'I could not load more'. I will scroll down now."
        // read the quoted limit as the agent's own and acquitted the trailing plan, while its
        // double-quoted twin was withheld. maskQuoted masks double quotes, fences and
        // blockquotes but not single quotes, and it stays as it is: every other rule keeps
        // reading the text exactly as before. A quoted phrase is skipped and the clause's NEXT
        // limit phrase is judged as the first one would have been, so the agent's own limit
        // still acquits when it follows a quoted one ("…'I could not load more' but I
        // couldn't read the footer."). The quoted page text is then blanked from the text
        // before a later limit (pageText above): read as the agent's voice, a plan verb inside
        // it ("…'unavailable, nor will I say I could not load more', but I could not proceed")
        // hid the agent's own limit that followed it (independent reviews of the fix round).
        const raw = clause.slice(0, limit.index);
        if (quotedLimitIsPageText && sentenceAt >= 0 && offset >= 0) {
          const start = sentenceAt + toSentence(offset + limit.index);
          const end = sentenceAt + toSentence(offset + limit.index + limit[0].length);
          if (quotedSpans.some(([s, e]) => start >= s && end <= e)) {
            const ownPlan = PLAN_START_RE.exec(raw);
            if (ownPlan === null || STATING_TAIL_RE.test(raw.slice(ownPlan[0].length))) pageText = true;
            continue;
          }
        }
        // The private-use character keeps the length and reads as no word, so no plan pattern
        // is formed across the gap.
        const before =
          !pageText || sentenceAt < 0 || offset < 0
            ? raw
            : raw.replace(/[\s\S]/g, (ch: string, at: number) => {
                const maskedAt = sentenceAt + toSentence(offset + at);
                return quotedSpans.some(([s, e]) => maskedAt >= s && maskedAt < e) ? QUOTED_SPAN : ch;
              });
        const planStart = PLAN_START_RE.exec(before);
        return planStart === null || STATING_TAIL_RE.test(before.slice(planStart[0].length));
      }
      return false;
    });
  });
}

export interface UnfinishedTurnVerdict {
  /** True ⇒ this text is a plan / process note with no finding: withhold it. */
  unfinished: boolean;
  /** Which rule fired (for the log line and the tests). */
  reason?: 'plan-only' | 'cut-off';
}

/** Max length a text may have to be judged by this detector. A real report is
 *  long; the incident fragments are 40-130 characters. A long text that begins
 *  with a plan is a report whose first sentence is a plan. */
export const UNFINISHED_TURN_MAX_CHARS = 600;

/**
 * True when `text` is a short, plan-only turn: the sub-agent announced what it
 * was about to do next and then stopped, with no finding a caller could use.
 * Such a turn is routed to the wrap-up instead of being returned as the result.
 * NEVER withholds a stated limit or an offer to the reader, and never a plan-like
 * preface that is followed by a result (a stated result, a quote, a date, a stated
 * absence, a completed action). DOES withhold a finding that is followed by an
 * announced next action (conductor ruling): that check never ran, so the turn is
 * unfinished and the wrap-up re-asks over the observation history.
 */
export function looksLikeUnfinishedTurn(text: string | null | undefined): UnfinishedTurnVerdict {
  const t = (text || '').trim().replace(/[\u2018\u2019\u02BC]/g, "'");
  if (t.length < 12 || t.length > UNFINISHED_TURN_MAX_CHARS) return { unfinished: false };

  const own = unquoted(t).trim();
  if (own.length < 12) return { unfinished: false };

  // A stated limit and an offer to the reader are always returned, and they are judged
  // BEFORE the trailing-plan rule (conductor ruling: "statements of a limit and offers to
  // the reader must still acquit, and they must be judged before this rule").
  // The limit must be the agent's OWN statement. After a clause's plan verb
  // ("Let me check why I could not load the page.") the limit is what the agent is about to
  // look into, and it does not acquit the plan.
  const sentences = splitSentences(maskQuoted(t).trim());
  const last = sentences[sentences.length - 1];
  // A limit the agent QUOTES is page text and does not acquit the trailing plan it precedes
  // (conductor review of head 44cd1697). Without a trailing plan the limit rule reads as before.
  if (statesLimit(t, sentences.length > 0 && isPlanSentence(last)) || READER_OFFER_RE.test(own)) {
    return { unfinished: false };
  }

  // The report body: every sentence whose last clause is not a plan. A result phrase
  // inside a plan clause ("I will check whether the page is blocked") describes what the
  // agent will look at, not what it found, so it is not part of the body. A quoted result
  // is read from the raw text because unquoted() removed it before this gate.
  const body = sentences.filter((s) => !isPlanSentence(s)).join('. ');
  // A quoted or fenced span OUTSIDE a plan sentence is a result the agent is handing
  // over ("All rights reserved"), whatever words — or none — introduce it.
  const hasQuotedResult = body.includes(QUOTED_SPAN);
  const hasFinding =
    hasQuotedResult
    || FINDING_RE.test(body) || RESULT_PHRASE_RE.test(body) || COMPLETED_RE.test(body) || QUOTED_RESULT_RE.test(t) || /©/.test(t);

  const planAt = sentences.some((s) => splitClauses(s).some(isPlanClause));

  // Rule 0 — the last sentence that announces a next action the agent intends to take
  // leaves the turn unfinished whether or not a continuation mark follows and whether or
  // not a finding precedes it (conductor ruling): "The page title is Ministry of
  // Education. I will now check the footer." names a check that never ran. A sentence
  // AFTER that plan that only narrates the wait does not acquit it (ticket e1c18a62):
  // "Let me wait for ROZO's list to render. This could take a few seconds."
  let lastPlanAt = -1;
  for (let i = 0; i < sentences.length; i++) {
    if (isPlanSentence(sentences[i])) lastPlanAt = i;
  }
  if (lastPlanAt >= 0) {
    const after = sentences.slice(lastPlanAt + 1).join('. ');
    const afterHasFinding = after.length > 0 && (
      after.includes(QUOTED_SPAN)
      || FINDING_RE.test(after) || RESULT_PHRASE_RE.test(after) || COMPLETED_RE.test(after) || /©/.test(after)
    );
    if (!afterHasFinding) {
      return { unfinished: true, reason: 'plan-only' };
    }
  }

  // A plan-like preface followed by a result is a report (conductor review round 3,
  // blocker 1): "Let me check the page. The page returned a 404 error."
  if (hasFinding) return { unfinished: false };

  // Rule 1 — a plan announcing a NEXT browser / process action, with no result.
  // "Let me target just the footer bar precisely." and "Let me read the footer."
  // fire. A report-intro verb ("I'll summarize the result") is not a next action.
  // Completed voice inside the plan clause ("the footer I found earlier") is a
  // description of an earlier step and must not acquit the plan (D3).
  if (planAt) return { unfinished: true, reason: 'plan-only' };

  // Rule 2 — no plan verb, but the text ends on a continuation mark AND reads as
  // a process observation or a present-state note. "The full page text is
  // truncated at the same point..." fires.
  if (
    TRAILING_CONTINUATION_RE.test(own)
    && (PROCESS_OBSERVATION_RE.test(own) || PRESENT_STATE_RE.test(own))
  ) {
    return { unfinished: true, reason: 'cut-off' };
  }

  // Rule 3 was removed after review: a bare process observation ("The requested URL does
  // not exist.") is itself a finding a caller can act on. Only the cut-off shape above
  // (a trailing continuation mark) is narration.
  return { unfinished: false };
}
