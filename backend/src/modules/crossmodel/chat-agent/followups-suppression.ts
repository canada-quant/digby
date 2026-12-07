/**
 * Follow-up suggestion chips — deterministic suppression (ticket 110e5fee).
 *
 * WHY THIS EXISTS: the question chips that render after assistant replies are
 * a HARNESS product contract, not model whim. The capability doctrine instructs
 * the model to end with a `[FOLLOWUPS]` block (capability-doctrine.ts
 * followUpsInstruction — chat-agent.service.ts chatDoctrine/councilLead),
 * the L2 reconcile safety-net re-appends the block when the reconciled text
 * drops it, and the deterministic backstop (ticket 4ac547de → 6338515d →
 * 16aa3b77) RE-GENERATES chips when the model emitted none. A user who asks
 * the model to stop — even in the chat's own standing instructions — is
 * fighting all three layers and loses (reported live 2026-11-21 by a user with
 * ADHD who found the chips genuinely distracting). Suppression must therefore
 * be decided HERE, in code, and applied at every layer: the doctrine line
 * swaps to its off variant, the re-append and the backstop stand down, and any
 * block the model still emits is parsed and discarded at finalize.
 *
 * Ticket 4afa97c4 (2026-12-04, second live report of the same class — a user
 * with autism and ADHD: the chip block at the bottom is "all I see" and every
 * opt-out below lived in a SETTINGS surface he never found; his ask — "no
 * suggestion chips under replies at all, I steer the conversation myself" —
 * was typed IN THE CHAT): the suppression set gains a fourth input, the MOST
 * RECENT explicit chip directive in the chat's own USER messages ('off' |
 * 'on', newest wins — followUpsDirectiveInConversation below). "Stop the
 * suggestion chips" now suppresses from that turn on, deterministically, no
 * model cooperation and nothing stored; "bring them back" restores them
 * in-band. Same conservative matcher family as the standing-instructions
 * detector, same recovery contract (the per-chat ON switch outranks it).
 *
 * FOUR inputs, one boolean (resolution order matters — see the resolver):
 *   1. `chatEnabled` — the per-chat toggle (crossmodel_chats.followUpsEnabled):
 *      the EXPLICIT switch outranks everything below it. true = on for this
 *      chat even when a stale or false-positive directive still sits in the
 *      instructions, the conversation or the account default is off (the
 *      switch is the recovery path); false = off for this chat.
 *   2. `inChatDirective` — ticket 4afa97c4: the most recent explicit chip
 *      directive in the chat's own USER messages ('off' | 'on', newest wins).
 *      Beat only by the explicit ON switch above; an in-band 'on' cannot beat
 *      the explicit OFF switch (Settings stays the canonical switch), but
 *      does beat the chat's OLDER standing directive (3) and the account
 *      default (4) — the newest user words govern.
 *   3. `instructions` — the chat's OWN standing instructions (the
 *      crossmodel_chats.systemPrompt the user edits in the chat's Settings
 *      panel). An explicit no-chips directive suppresses (the reported failing
 *      case). A directive in PROJECT or ASSISTANT instructions does not —
 *      only the chat's own words are the user's per-chat opt-out.
 *   4. `accountDefaultEnabled` — the account-level preference
 *      (user_preferences.followUpSuggestionsEnabled, default true). When false
 *      it turns chips off for every chat that has not explicitly turned them
 *      on (chatEnabled !== true) or asked in-band (input 2).
 *
 * Default posture is UNCHANGED: no toggle, no directive in either surface,
 * default preference ⇒ chips on, exactly as before this ticket.
 */

/** A word that turns a follow-up mention into an opt-OUT directive. */
const NEGATOR = String.raw`\b(?:no|never|not|don'?t|dont|do\s+not|stop|avoid|quit|refrain\s+from|disable(?:d)?|turn(?:ed)?\s+off|without|omit|remove|hide|suppress)\b`;

/**
 * The follow-up SUGGESTION surfaces — deliberately compound so that task-flavored
 * "follow up" prose cannot match on its own ("follow up with the lawyer",
 * "don't forget to follow up on the claim" must NEVER suppress anything).
 */
const CHIP_TERM = String.raw`(?:suggestion\s+chips?|follow[-\s]?up\s+(?:suggestions?|chips?|questions?|prompts?|buttons?|pills?)|suggest(?:ed|ing)?\s+(?:any\s+|all\s+|the\s+|those\s+|more\s+)?follow[-\s]?ups?|suggested\s+questions?|you\s+might\s+also\s+ask|follow[-\s]?ups?\s+after\s+(?:each\s+|every\s+|a\s+|the\s+)?repl(?:y|ies))`;

/**
 * Negation and the chip term must sit in the SAME sentence (a `.` or newline
 * ends the window on either side), with at most a short bridge between them.
 * Built WITH capture groups so the guard below can inspect which negator
 * matched and what follows it. The bridge is LAZY ({0,48}?) so a negator
 * binds to its NEAREST chip term — the match set (whether a line matches at
 * all) is identical to a greedy bridge, but the match POSITION stays inside
 * the sentence the user actually wrote, which the ticket-4afa97c4
 * conversation scanner's later-words-wins ordering needs: a greedy bridge
 * would let "don't [show suggestion chips — actually, keep the] follow-up
 * questions" stretch the OFF match across a mid-line reversal.
 */
const NEGATED_CHIP_TERM = new RegExp(`(${NEGATOR})[^\\n.]{0,48}?(${CHIP_TERM})`, 'gi');
const CHIP_TERM_NEGATED = new RegExp(`(${CHIP_TERM})[^\\n.]{0,48}?(${NEGATOR})`, 'gi');

/**
 * "...suggestion chips off." — `off` at the sentence's end (turn/X off with the
 * object in between). Anchored to a sentence terminator so "off-topic" and
 * "off the record" cannot match.
 */
const CHIP_TERM_OFF = new RegExp(`${CHIP_TERM}[^\\n.]{0,24}?\\boff\\b\\s*(?:[.!;?]|$)`, 'i');

/**
 * "No follow-ups." / "No follow-ups!" as its OWN sentence — the bare plural,
 * anchored so a continuation ("No follow-ups on the merger") is NOT a chip
 * directive.
 */
const BARE_NO_FOLLOWUPS = /(?:^|[.\n;!?])\s*(?:no|never|not|don'?t|dont|stop|avoid|quit)\s+follow[-\s]?ups?\s*(?:[.!;!?]|$)/i;

/**
 * The ON-direction detector (reviews rounds 1–3). STRUCTURAL, not
 * denylist-based: a candidate is a directive only when its SENTENCE is
 * request-shaped — one of the four frames below — and NOTHING but
 * allowlisted function words sits between the request frame and the chip
 * term, and after the term. Anything else falls back null (the SAFE
 * direction: chips stay suppressed; recovery is a clearer ask or the
 * per-chat ON toggle).
 *
 * Why an allowlist: three review rounds proved the denylist approach cannot
 * enumerate English — every gap ("understand", "know why", "explain the
 * reason you keep", a quote introducer after the term, a third-party
 * subject) resurrected misdirection ON matches, and a misread ON re-enables
 * the chips this ticket exists to suppress, defeating the
 * standing-instruction and account-level opt-outs. The allowlist inverts
 * the burden of proof: a request must be recognizable as one, not merely
 * fail to look like a non-request.
 */

/** Word-EXTERNAL quote markers (reviews rounds 3-7): any character with
 *  the Unicode Quotation_Mark property EXCEPT the apostrophe pair (' and
 *  ’, handled contraction-aware below — an apostrophe with a word character
 *  on BOTH sides, "I'd" / "don’t", is a contraction, not a quote), plus the
 *  makeshift quote glyphs users type when their keyboard lacks real quotes
 *  (primes ′″‴⁗, reversed primes ‵‶‷, the acute ´, modifier apostrophes
 *  ʼʻʾʿ, Armenian/Hebrew apostrophes ՚׳״, grave ˋ｀, fullwidth ～＇, and the
 *  CJK vertical-corner presentation forms ﹁﹂﹃﹄ — round 7 found these each
 *  defeating the enumerated class), and a 3+ tilde run (a code fence; a
 *  single ~ stays prose). A text carrying ANY of these MIGHT contain quoted
 *  speech, so the whole text is disqualified from ON detection
 *  (chipDirectiveInText).
 *
 *  Rounds 4-7 proved PAIRING quote delimiters cannot enumerate the ways
 *  users quote (single-line, spanning lines, spanning sentences, German „…“,
 *  reversed »…«, fenced code, possessive plurals, orphan closers, nested
 *  doubles); refusing to read an ON request out of any possibly-quoted text
 *  is the safest construct available — but it is still an ENUMERATION:
 *  a quote glyph this class misses is a missed delimiter (the UNSAFE
 *  direction — report it as a bug). Documented residuals, all
 *  safe-direction: a word-external possessive apostrophe ("the users'
 *  feedback") disqualifies like a quote; quote-less verbatim media — an
 *  indented code block or a single-line "> " blockquote — carry no marker
 *  and can still read as a frame-shaped ask; unquoted reported speech after
 *  a colon is structurally indistinguishable from a line-separated ask.
 *  In every residual the recovery is the explicit per-chat ON toggle. */
const EXTERNAL_QUOTE_MARK =
  /(?![\u0027\u2019])\p{Quotation_Mark}|[´′″‴⁗‵‶‷ʼʻʾʿʽ՚׳״ˋ｀～＇﹁﹂﹃﹄]|['’`](?!\w)|(?<!\w)['’`]|~{3,}/u;

/** The imperative request verbs. Wrap verbs (turn/put/switch/flip) place
 *  their state word after the object: "turn the follow-up questions on". */
const IMPERATIVE_VERB = /^(?:show|include|add|keep|leave|restore|enable|turn|put|switch|flip|bring(?:\s+back)?)\b/i;
const WRAP_VERBS = new Set(['turn', 'put', 'switch', 'flip']);

/** Polite request frames — the only frames allowed to END in '?'. */
const POLITE_YOU_FRAME = /^(?:could|can|would|will)\s+you\b\s*/i;
const POLITE_I_FRAME = /^(?:could|can|may)\s+i\s+(?:have|get|see)\b\s*/i;

/** First-person desire frames ("I want / I'd like / I miss the chips") —
 *  contraction-aware for BOTH the straight ' and the curly ’ (round 7 found
 *  the curly twin "I’d like…" dead; the straight "I'd…" worked). */
const DESIRE_FRAME = /^i(?:['’]d\s+(?:like|love)|\s+(?:want|wanted|would\s+like|would\s+love|like|liked|miss(?:ed)?|love[ds]?))\b\s*/i;

/** Lead-ins the request may sit behind ("please", "okay,", "actually,"). */
const LEAD_IN = /^(?:please|okay|yes|sure|go\s+ahead\s+and|actually|hey|hi)\b[,\s]+/i;

/** Function words ONLY, between the request frame and the chip term — the
 *  structural proof a request exists (round 3: "to understand", "to know
 *  why", "the reason you keep" all carry non-function words and die). */
const GAP_ALLOW = new Set(['to', 'the', 'a', 'an', 'my', 'me', 'you', 'those', 'these', 'all', 'any', 'some', 'more', 'back', 'again', 'please', 'now', 'also', 'too', 'and', 'with', 'on', 'after', 'every', 'each', 'reply', 'replies', 'message', 'messages', 'response', 'responses', 'chat', 'showing']);

/** see/have/get are gap-legal ONLY directly after "to" (desire frames:
 *  "I'd like to see the follow-up questions again"). */
const GAP_TO_VERB = new Set(['see', 'have', 'get']);

/** Function/state words ONLY, after the chip term. */
const TAIL_ALLOW = new Set(['on', 'back', 'again', 'enabled', 'coming', 'please', 'now', 'too', 'also', 'thanks', 'after', 'every', 'each', 'reply', 'replies', 'message', 'messages', 'response', 'responses', 'chat', 'bring', 'them']);
const WRAP_TAIL_STATE = new Set(['on', 'back', 'again']);

/** Adjacent state words after a wrap verb ("turn ON the follow-up
 *  questions") — leading whitespace allowed. */
const ADJACENT_STATE = /^\s*((?:on|back|again)\s+){1,2}/i;

/** "Yes follow-ups." as its OWN sentence — the ON twin of BARE_NO_FOLLOWUPS
 *  (the acknowledgment word is only trusted in this anchored form). */
const BARE_YES_FOLLOWUPS = /(?:^|[.\n;!?])\s*(?:yes|yeah|yep|sure|ok(?:ay)?|please)\b[,\s]*follow[-\s]?ups?\s*(?:[.!;!?]|$)/i;

/** Negators that describe the chips' own presence — these INVERT under a
 *  preceding negation: "don't STOP the chips" / "never OMIT the chips" are
 *  requests to KEEP them (review finding, earlier change round 1). */
const META_VERB_ONLY = /^(?:stop|quit|avoid|refrain(?:\s+from)?|omit|remove|hide|suppress|disable|disabled|turn(?:ed)?\s+off)$/i;

/** An inverter word that flips the negation it precedes ("don't", "never"). */
const INVERTER_BEFORE = /\b(?:don'?t|dont|do\s+not|never|not|no)\b[\s,:;-]*$/i;

/** Idioms where an inverter-class negator is NOT about the chips: "don't
 *  forget: I always want …", "not that I dislike …" (double-negative /
 *  affirmative-request shapes — earlier change review probes). */
const INVERTED_GAP = /^[\s,:;!-]*(?:that|forget|stop|quit|omit|hide|remove|suppress|mind|dislike|hate)\b/i;

/** A trailing inverter followed by a meta-verb — "chips: don't remove them" —
 *  or by a possessive contrast — "that follow-up question was hers, not mine"
 *  (the `not` contrasts WHO, not whether the chips should exist). */
const INVERTED_TAIL = /^\s*(?:stop|quit|omit|hide|remove|suppress|disable|turn(?:ing)?\s+off|mine|hers|his|theirs|yours|ours)\b/i;

/**
 * Does a chat's OWN standing instructions carry an explicit no-chips directive?
 * Deterministic — never a model judgment, never a memory fact. Conservative by
 * design: it only reads text the user wrote in this chat's instructions, any
 * residual false positive is recovered by flipping the per-chat toggle ON
 * (the explicit switch outranks the directive — see the resolver), and a false
 * negative only means the chips stay (today's behavior).
 */
export function followUpsForbiddenByInstructions(instructions: string | null | undefined): boolean {
  if (!instructions || !instructions.trim()) return false;
  for (const line of instructions.split(/\n+/)) {
    // Ticket 4afa97c4: the line-level OFF shapes live in the shared
    // offMatchesInLine helper (the in-conversation detector reads the SAME
    // shapes, so the two detectors can never drift). Any live match in any
    // line still forbids — byte-identical to the pre-refactor body the
    // 110e5fee suite pins.
    if (offMatchesInLine(line).length > 0) return true;
  }
  return false;
}

/** Reject a match whose negation is inverted or idiomatic — the sentence is
 *  then ABOUT keeping the chips, not removing them. See the three shapes in
 *  the constants above (earlier change review round 1, finding 2). */
function isInverted(line: string, negStart: number, negator: string, tail: string, dir: 'lead' | 'trail'): boolean {
  // (a) A meta-verb negator directly preceded by an inverter — "don't stop
  //     suggesting follow-up questions", "never omit the follow-up questions".
  if (META_VERB_ONLY.test(negator)) {
    const before = line.slice(Math.max(0, negStart - 18), negStart);
    if (INVERTER_BEFORE.test(before)) return true;
  }
  const isInverterWord = /^(?:don'?t|dont|do\s+not|never|not|no)$/i.test(negator);
  if (!isInverterWord) return false;
  // (b) Lead shape: the gap opens onto an inverted idiom — "don't forget: I
  //     always want follow-up questions", "It's not that I dislike …".
  if (dir === 'lead') return INVERTED_GAP.test(tail);
  // (c) Trail shape: the inverter is followed by a meta-verb — "Follow-up
  //     suggestions: don't remove them".
  return INVERTED_TAIL.test(tail);
}

/** One directive candidate inside a line: its direction and where the match
 *  ends (character offset in the line). The LAST candidate in a text wins;
 *  two candidates ending at the same spot resolve OFF (the negation is the
 *  more specific intent signal). */
interface LineChipMatch { dir: 'off' | 'on'; end: number }

/** The OFF-direction matches in one line — exactly the shapes
 *  followUpsForbiddenByInstructions reads, with the same inversion guards.
 *  Shared by the standing-instruction path and the conversation path. */
function offMatchesInLine(line: string): LineChipMatch[] {
  const out: LineChipMatch[] = [];
  // Negator … term ("No suggestion chips", "never ADD follow-up chips").
  for (const m of line.matchAll(NEGATED_CHIP_TERM)) {
    const negator = (m[1] || '').trim();
    const rest = m[0].slice((m[1] || '').length); // the gap + term
    if (isInverted(line, m.index ?? 0, negator, rest, 'lead')) continue;
    out.push({ dir: 'off', end: (m.index ?? 0) + m[0].length });
  }
  // Term … negator ("Follow-up suggestions are disabled").
  for (const m of line.matchAll(CHIP_TERM_NEGATED)) {
    const negator = (m[2] || '').trim();
    const negStart = (m.index ?? 0) + m[0].length - (m[2] || '').length;
    const after = line.slice(negStart + (m[2] || '').length);
    if (isInverted(line, negStart, negator, after, 'trail')) continue;
    out.push({ dir: 'off', end: (m.index ?? 0) + m[0].length });
  }
  // "…suggestion chips off." / "No follow-ups." — the anchored idioms.
  for (const re of [CHIP_TERM_OFF, BARE_NO_FOLLOWUPS] as const) {
    const m = re.exec(line);
    if (m) out.push({ dir: 'off', end: (m.index ?? 0) + m[0].length });
  }
  return out;
}

/** The ON-direction matches in one line — STRUCTURAL (reviews rounds 1–3,
 *  see the frame/allowlist constants above): each SENTENCE is classified
 *  independently by onMatchInSentence; the bare anchored acknowledgment
 *  form ("Sure, follow-up questions!") is handled separately below. */
function onMatchesInLine(line: string): LineChipMatch[] {
  const out: LineChipMatch[] = [];
  // Sentence spans: a terminator ends a sentence; the tail after the last
  // terminator is the final sentence.
  const spans: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    if ('.!?;'.includes(line[i])) { spans.push([start, i + 1]); start = i + 1; }
  }
  if (start < line.length) spans.push([start, line.length]);
  for (const [s0, s1] of spans) {
    if (onMatchInSentence(line, s0, s1)) out.push({ dir: 'on', end: s1 });
  }
  const bare = BARE_YES_FOLLOWUPS.exec(line);
  if (bare) out.push({ dir: 'on', end: (bare.index ?? 0) + bare[0].length });
  return out;
}

/** Tokenize a gap/tail into bare lowercase words (punctuation stripped,
 *  punctuation-only tokens dropped). */
function wordsOf(text: string): string[] {
  return text.split(/\s+/).map(w => w.toLowerCase().replace(/[^a-z']/g, '')).filter(Boolean);
}

/** Function words ONLY between the request frame and the chip term;
 *  see/have/get are legal only directly after "to" (desire frames:
 *  "I'd like to see the follow-up questions again"). */
function gapWordsAllowed(gap: string): boolean {
  let prevTo = false;
  for (const w of wordsOf(gap)) {
    if (GAP_TO_VERB.has(w)) {
      if (!prevTo) return false;
      prevTo = false;
      continue;
    }
    if (!GAP_ALLOW.has(w)) return false;
    prevTo = w === 'to';
  }
  return true;
}

/** Function/state words ONLY after the chip term; also reports whether a
 *  wrap-verb state word (on/back/again) was seen. */
function tailWordsAllowed(tail: string): { ok: boolean; sawState: boolean } {
  let sawState = false;
  for (const w of wordsOf(tail)) {
    if (WRAP_TAIL_STATE.has(w)) sawState = true;
    if (!TAIL_ALLOW.has(w)) return { ok: false, sawState };
  }
  return { ok: true, sawState };
}

const CHIP_TERM_PLAIN = new RegExp(CHIP_TERM, 'i');
const headOf = (verb: string) => verb.trim().split(/\s+/)[0]?.toLowerCase() ?? '';

/**
 * Classify ONE sentence [s0, s1) of a line as a chip request or not.
 * Accepted frames: IMPERATIVE (subjectless command, optionally behind a
 * lead-in), POLITE ("could you …" / "can I have …" — the only frame allowed
 * to end in '?'), DESIRE ("I want / I'd like / I miss …"), TELEGRAPHIC (the
 * sentence opens with the chip term itself and a state word follows). Any
 * other sentence shape — a question, a discussion, a statement about the
 * chips, quoted speech — is not a request, regardless of its vocabulary.
 */
function onMatchInSentence(line: string, s0: number, s1: number): boolean {
  const sentence = line.slice(s0, s1);
  const isQuestion = sentence.trim().endsWith('?');
  // Round 4 (M1): a sentence after a same-line terminator carries a leading
  // space; the frames below are ^-anchored, so trim it — otherwise
  // "Thanks. Show the follow-up questions." can never reach a frame.
  let rest = sentence.replace(/^\s+/, '');
  for (let k = 0; k < 3; k++) { // lead-ins: "please", "okay,", "actually,"
    const lead = LEAD_IN.exec(rest);
    if (!lead) break;
    rest = rest.slice(lead[0].length);
  }
  let frame: 'imperative' | 'polite' | 'desire' | 'telegraphic' | null = null;
  let wrapVerb = false; // the verb needs its state word (on/back/again) near it
  let sawState = false; // a state word was consumed adjacent to the verb
  const politeYou = POLITE_YOU_FRAME.exec(rest);
  const politeI = politeYou ? null : POLITE_I_FRAME.exec(rest);
  if (politeYou || politeI) {
    frame = 'polite';
    rest = rest.slice((politeYou || politeI)![0].length);
    const imp = IMPERATIVE_VERB.exec(rest);
    if (imp) {
      wrapVerb = WRAP_VERBS.has(headOf(imp[0]));
      rest = rest.slice(imp[0].length);
      const adj = ADJACENT_STATE.exec(rest);
      if (adj) { rest = rest.slice(adj[0].length); sawState = true; }
    } else if (!politeI) {
      return false; // "can you explain …" — the main verb is not a request verb
    }
  } else {
    const desire = DESIRE_FRAME.exec(rest);
    if (desire) {
      frame = 'desire';
      rest = rest.slice(desire[0].length);
    } else {
      const imp = IMPERATIVE_VERB.exec(rest);
      if (imp) {
        frame = 'imperative';
        wrapVerb = WRAP_VERBS.has(headOf(imp[0]));
        rest = rest.slice(imp[0].length);
        const adj = ADJACENT_STATE.exec(rest);
        if (adj) { rest = rest.slice(adj[0].length); sawState = true; }
      }
      // else: telegraphic — the sentence must OPEN with the chip term itself.
    }
  }
  const term = CHIP_TERM_PLAIN.exec(rest);
  if (!term) return false;
  if (frame === null && term.index !== 0) return false; // telegraphic only
  if (!gapWordsAllowed(rest.slice(0, term.index))) return false;
  const tailCheck = tailWordsAllowed(rest.slice(term.index + term[0].length));
  if (!tailCheck.ok) return false;
  if (isQuestion && frame !== 'polite') return false; // '?' only on polite frames
  if ((wrapVerb || frame === null) && !sawState && !tailCheck.sawState) return false;
  return true;
}

/** The directive ONE text carries. Later text always wins (a user may
 *  reverse themselves across lines — "No suggestion chips." then "Actually,
 *  show the follow-up questions again."); within ONE line the later match
 *  wins (end offset), a tie at the same end resolves OFF, and — review F1 —
 *  a line that carries ANY OFF match never yields an ON: the OFF family is
 *  the conservative, inversion-guarded one, and a misread ON is the unsafe
 *  direction (it re-enables the chips this ticket exists to suppress, and
 *  can defeat the standing-instruction and account-level opt-outs). A
 *  mid-LINE reversal ("don't show the chips — actually, keep them") is
 *  therefore read OFF: the safe direction, recoverable in-band or via the
 *  per-chat ON toggle. Rounds 3-6: a text carrying ANY word-external quote
 *  marker (EXTERNAL_QUOTE_MARK) yields no ON candidates at all — quoted
 *  speech is never the user's own request, and no pairing rule can prove a
 *  quote's extent (six review rounds each found a new way to defeat one);
 *  OFF candidates are NOT filtered (the OFF family stays byte-identical to
 *  110e5fee, and a quoted off-ask suppressing is the safe direction). */
function chipDirectiveInText(text: string): 'off' | 'on' | null {
  if (!text || !text.trim()) return null;
  const quoted = EXTERNAL_QUOTE_MARK.test(text);
  let dir: 'off' | 'on' | null = null;
  let bestLine = -1;
  let bestEnd = -1;
  let li = 0;
  for (const lm of text.matchAll(/[^\n]+/g)) {
    const line = lm[0];
    const offs = offMatchesInLine(line);
    // Review F1: OFF owns the line — ON candidates are only produced for a
    // line with NO off-direction match anywhere in it, and only when the
    // whole text carries no quote marker (rounds 3-6).
    const candidates = offs.length || quoted ? offs : onMatchesInLine(line);
    for (const m of candidates) {
      const later = li > bestLine
        || (li === bestLine && (m.dir === 'off' ? m.end >= bestEnd : m.end > bestEnd));
      if (later) { dir = m.dir; bestLine = li; bestEnd = m.end; }
    }
    li++;
  }
  return dir;
}

/** How many of the chat's most recent USER messages the in-conversation
 *  directive scan reads (newest first). Shared by BOTH callers — the run
 *  path (chat-context.ts) and the chat read path (crossmodel.service.ts
 *  getChatById) — so the two always scan the same window and can never
 *  disagree. 40 user turns is far beyond any realistic "I asked him to stop
 *  and he stopped" horizon; an ask older than that is carried by the
 *  persisted opt-outs (standing instructions, per-chat toggle, account
 *  default), never by an in-band ask. */
export const FOLLOWUPS_IN_CHAT_SCAN_TURNS = 40;

/**
 * The MOST RECENT explicit chip directive in the chat's own conversation
 * (ticket 4afa97c4): "stop the suggestion chips" / "no more follow-up
 * questions" in a USER message now suppresses the chips deterministically
 * from that turn on — no model cooperation, nothing stored — and "bring them
 * back" restores them in-band.
 *
 * The input MUST be the chat's USER messages ordered NEWEST FIRST (the run
 * path prepends the message being answered, so an ask in the CURRENT turn
 * applies to THIS reply); only the FIRST message carrying a directive is
 * read. ASSISTANT replies are never passed in — the model's own words about
 * chips are not the user's directive (both callers filter role:'user' at the
 * query). Deterministic — never a model judgment, never a memory fact.
 * Same recovery contract as the standing-instructions detector: a residual
 * false positive is undone by a newer in-chat ask, the per-chat ON toggle,
 * or editing the standing instructions — and a false negative only means
 * the chips stay (the pre-4afa97c4 behavior).
 */
export function followUpsDirectiveInConversation(
  newestFirstUserTexts: ReadonlyArray<string | null | undefined>,
): 'off' | 'on' | null {
  for (const text of newestFirstUserTexts) {
    const d = chipDirectiveInText(typeof text === 'string' ? text : '');
    if (d) return d;
  }
  return null;
}

/** Row origins that mark a USER row as machine-authored rather than the
 *  user's own words (convention e7c533d3 — the fleet's MACHINE_ORIGINS set;
 * older hook rows carry 'schedule'): a wake prompt, report-up ack or queued
 * machine send persisted as role:'user' can quote directive-shaped text
 * (a supervisor steer relaying this very ticket, say) and must never flip
 * the chat's chip state. The READ path loads row metadata and passes origin
 * through; the run path's history loader does not carry origin, so its
 * residual exposure is documented at its call site. */
const CHIP_SCAN_MACHINE_ORIGINS = new Set(['schedule', 'hook', 'machine', 'agent', 'webhook']);

/**
 * The transcript adapter both call sites share (ticket 4afa97c4): derives
 * the directive from turns the caller ALREADY loaded — the run path's full
 * raw history, the chat read path's message rows — so the feature adds ZERO
 * database queries. Input is CHRONOLOGICAL (oldest first); only USER turns
 * are read (an assistant reply's own words about chips are not the user's
 * directive), machine-origin rows are skipped when their origin is known
 * (e7c533d3), the newest FOLLOWUPS_IN_CHAT_SCAN_TURNS of them survive, and
 * the current turn's text is prepended as the newest when the caller holds
 * it AND it is the user's own words (the run path passes args.message on
 * human turns only — a machine wake's prompt is not the user's words even
 * when it quotes them).
 *
 * Window honesty (review F2): the run path reads the raw history
 * (context.service HISTORY_FETCH_LIMIT = 80 rows ≈ the 40-user-turn bound)
 * and the read path the rendered transcript (full, or the newest page) —
 * the two share the ONE resolver and the same user-turn bound, and each
 * reads the widest window it already has; a divergence is only possible
 * beyond ~40 exchanges after the ask, where the persisted opt-outs
 * (standing instructions, per-chat toggle, account default) — not the
 * conversation — are the carriers of record.
 */
export function followUpsDirectiveFromTranscript(
  chronologicalTurns: ReadonlyArray<{ role: string; content: string; origin?: unknown }>,
  opts?: { newestUserText?: string | null },
): 'off' | 'on' | null {
  const texts: string[] = [];
  for (let k = chronologicalTurns.length - 1; k >= 0 && texts.length < FOLLOWUPS_IN_CHAT_SCAN_TURNS; k--) {
    const t = chronologicalTurns[k];
    if (t.role !== 'user') continue;
    if (typeof t.origin === 'string' && CHIP_SCAN_MACHINE_ORIGINS.has(t.origin)) continue;
    texts.push(t.content);
  }
  const newest = typeof opts?.newestUserText === 'string' ? opts.newestUserText : null;
  return followUpsDirectiveInConversation(newest ? [newest, ...texts] : texts);
}

/**
 * The effective suppression decision for one chat. Pure; used by BOTH the run
 * path (chat-context.ts — the doctrine/backstop/parse seams) and the read path
 * (crossmodel.service getChatById — the frontend render gate), so the two can
 * never disagree.
 */
export function resolveFollowUpsSuppression(input: {
  /** The chat's own standing instructions (crossmodel_chats.systemPrompt). */
  instructions?: string | null;
  /** Per-chat toggle: false = off, true = on (EXPLICIT — outranks the directive and the account default), null/undefined = unset. */
  chatEnabled?: boolean | null;
  /** Account-level default (user_preferences.followUpSuggestionsEnabled). null/undefined = on (schema default). */
  accountDefaultEnabled?: boolean | null;
  /** Ticket 4afa97c4: the most recent explicit chip directive in the chat's
   *  own USER messages ('off' | 'on'), from followUpsDirectiveInConversation.
   *  null/undefined = no directive in the scan window. */
  inChatDirective?: 'off' | 'on' | null;
}): boolean {
  // 1. The EXPLICIT per-chat switch ON wins both ways: it beats a (possibly
  //    false-positive or stale) directive — standing OR in-chat — and the
  //    account default. The Settings row is the recovery path the docs
  //    promise.
  if (input.chatEnabled === true) return false;
  // 2. Ticket 4afa97c4 — the user's most recent in-conversation ask: "stop
  //    the suggestion chips" suppresses from that turn on, deterministically.
  if (input.inChatDirective === 'off') return true;
  // 3. The per-chat toggle off — the canonical explicit OFF: an in-band
  //    "bring them back" cannot flip it (Settings is the recovery path).
  if (input.chatEnabled === false) return true;
  // 4. Ticket 4afa97c4 — an in-chat ask to bring them back: the newest user
  //    words beat the chat's OLDER standing directive (rule 5) and the
  //    account default (rule 6), never the explicit switches above.
  if (input.inChatDirective === 'on') return false;
  // 5. The chat's own no-chips directive — the reported failing case (a
  //    directive in standing instructions that the harness used to override).
  if (followUpsForbiddenByInstructions(input.instructions)) return true;
  // 6. The account default, unless this chat explicitly opted back in
  //    (rule 1) or asked in-band (rule 4).
  if (input.accountDefaultEnabled === false) return true;
  return false;
}
