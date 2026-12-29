/**
 * The shared content-safety verdict guard (ticket 539a23a4).
 *
 * An endpoint that refuses a request's CONTENT can answer HTTP 400 / 422 — the
 * same statuses as a rejected parameter — with a structured verdict, e.g.
 * {"error":{"code":"content_filter","message":"The response was filtered"}}.
 * Every corrective rung that RETRIES or LATCHES on a 400/422 consults this ONE
 * guard before it acts: a content-safety verdict is never a cache-param,
 * output-budget, reasoning-replay, thinking-off-directive, reasoning-effort,
 * max_completion_tokens or response_format verdict. A rung that acted on one
 * re-sent a request the endpoint had already refused and latched a lesson the
 * body never taught (prompt caching off for the model, a spurious output cap,
 * the reasoning replay off, thinking on by default). On a verdict the caller
 * rethrows the ORIGINAL error and latches nothing.
 *
 * THE CONTRACT (each rule is a lesson from an adversarial review of an earlier
 * cut — the test suite beside the two rung suites pins every one of them):
 *
 * 1. A JSON body is PARSED, never regex-scanned. The first cut regex-scanned
 *    the raw text and read the refusal phrase on a reduced detail that FALLS
 *    BACK TO THE WHOLE BODY: an endpoint that echoes the request put the user's
 *    own words beside its real complaint, and the guard then DENIED a genuine
 *    repair — the availability opposite of the defect being fixed.
 * 2. A FIELD verdict is a `code` / `type` / `status` / `reason` / `category` /
 *    `finish_reason` key whose value is a known verdict token (any case, `_`
 *    or `-` or no separator: `content_filter`, `content_policy_violation`,
 *    `data_inspection_failed`), on ANY object of the body that is not inside
 *    an echoed request. A value that merely CONTAINS a phrase ("not
 *    inappropriate content", "content-filter-disabled") is not a verdict.
 * 3. The request ECHO is skipped wherever it sits: a subtree under a key that
 *    names the request or its parts (`request`, `messages`, `prompt`, `input`,
 *    `metadata`, …) is never an envelope.
 * 4. A WRAPPED body is unwrapped: an OpenAI-compatible gateway states its
 *    upstream error inside its own message ("Error code: 400 - {"error":
 *    {"code":"content_filter",…}}"). A JSON object embedded in an error message
 *    is parsed and read with the same rules (bounded, echo-skipping). A wrapped
 *    body the bounded drain CUT SHORT keeps the text reading: the JSON key that
 *    carries the endpoint's own message (`"message":`) names no request part and
 *    is not an echo lead.
 * 5. A WORDS verdict is the refusal phrase in an error MESSAGE of the body
 *    (a `message` / `msg` / `error` string), read per CLAUSE. Every clause that
 *    carries the phrase is LABELLED (an echo of what was sent) or BARE (the
 *    endpoint speaking):
 *      a. a POSITIVELY WORDED refusal in a BARE clause — the endpoint's own
 *         construction ("blocked / filtered / rejected by the content filter",
 *         "may contain inappropriate content") — is a verdict when the clause
 *         is the endpoint SPEAKING, even if it also mentions a parameter. It
 *         is read in that clause ALONE, never across the whole message, and
 *         the echo rules below decide first whether the clause is the
 *         endpoint's: a clause that quotes or attributes request text is
 *         never a verdict by its wording (review note —
 *         the whole-message reading, and then a sentence break / apostrophe /
 *         unquoted location in the quoted request, each made a validator that
 *         QUOTES request text worded like a refusal read as a content-safety
 *         verdict, and skipped the repair main performs);
 *      b. a phrase LED by a request-part label in its own clause ("prompt:
 *         Explain inappropriate content handling", "'messages[0]': …") is an
 *         ECHO of what was sent, not a verdict — whatever wording the
 *         validator used for its real complaint;
 *      c. an UNLABELLED phrase is an echo when another clause of the same
 *         message positively names a request FIELD the validator refused
 *         ("response_format is unavailable now", "max_tokens is invalid for
 *         this model", "Unknown parameter: prompt_cache_key") — the field
 *         name is what makes it a complaint, not the verb. The phrase is that
 *         field's echo also when a SENTENCE BREAK inside the quoted request
 *         has split it off its label (`…chars). (near 'I cannot help with
 *         that. This request was blocked by the content filter')`);
 *      d. a phrase that exists ONLY inside a QUOTATION or a validator's
 *         ATTRIBUTED location is the quoted request, not a refusal, when the
 *         clause says something of its own and its own words carry no refusal
 *         verb ("…'description' is a required property (near 'Set when
 *         blocked by the content filter')" — a schema validator quoting the
 *         fragment it rejected). A quotation is read under every pairing of
 *         its apostrophes: one reading that keeps the phrase quoted is enough
 *         (an apostrophe inside single-quoted request text — `the user's
 *         request` — must not close it early), and a clause break never falls
 *         inside a quotation. Where attribution is ambiguous the repair main
 *         performs is kept; a structured verdict field (rule 2) establishes
 *         the refusal on its own.
 * 6. The refusal vocabulary is the one the coding agent's own content-filter
 *    lane already uses for a FAILED TURN (seat-invalid-request.ts
 *    CONTENT_FILTER_RE): a 400 the agent later fails over on must not first
 *    have been retried and latched here. A message is a refusal in words when
 *    that vocabulary matches a clause; the echo rules (5b, 5c, 5d) still apply.
 * 7. A body that is NOT JSON (plain text, SSE-framed, or JSON cut short by the
 *    bounded drain) keeps the text readers, with the same clause rules. A JSON
 *    body the drain cut short has its error-message VALUES read as messages
 *    too (`"message":"The response was blocked by the content filter`): its
 *    quotation marks no longer pair, so the raw text alone would lose the
 *    endpoint's words. With no body, the reduced detail is read the same way.
 *
 * isFastThinkingOffDirectiveRejection (coding-model.ts) consults the same
 * guard, so the directive classifier and every other rung read one verdict.
 *
 * LEAF: imports only the agent's own content-filter vocabulary (itself a leaf).
 * Pure; never throws.
 */

import { CONTENT_FILTER_RE } from '../modules/digby/coding/seat-invalid-request';

/** The keys that carry a verdict on an error object. */
const VERDICT_KEYS = ['code', 'type', 'status', 'reason', 'category', 'finish_reason'] as const;
/**
 * The only tokens a verdict key carries, compared loosely (case-insensitive,
 * `_` / `-` / no separator all equal). Anything else in that position is a
 * code, not a refusal.
 */
const VERDICT_TOKENS = new Set(['contentfilter', 'contentpolicyviolation', 'datainspectionfailed']);
/** Keys under which an endpoint echoes the REQUEST it refused — never an envelope. */
const ECHO_KEYS = new Set([
  'request', 'requests', 'request_body', 'original_request', 'messages', 'prompt', 'prompts', 'input', 'inputs',
  'body', 'payload', 'params', 'parameters', 'args', 'arguments', 'kwargs', 'options', 'metadata', 'meta', 'context',
  'tools', 'echo',
]);
/** The endpoint's OWN refusal construction: a refusal cue beside the phrase, in one clause. */
const REFUSAL_CONSTRUCTION_RE = /\b(?:blocked|blocking|filtered|filtering|rejected|rejecting|refused|refusing|flagged|violat\w*|trigg\w*|moderat\w*|contain(?:s|ed)?|found|detected)\b[^;.\n]{0,60}?(?:content[ -]filter\b|inappropriate content|data[_ ]inspection[_ ]failed|content[_ ]management[_ ]policy|content[_ ]policy[_ ]violation)|content[ -]filter\b[^;.\n]{0,40}?\b(?:triggered|rejected|blocked|refused|flagged)|inappropriate content\b[^;.\n]{0,40}?\b(?:detected|found|flagged)|responsible ?AI (?:service )?polic(?:y|ies)|content[_ ]policy[_ ]violation|moderation[_ ](?:block(?:ed)?|reject(?:ed|ion)?)/i;
/** A request PART a validator names when it echoes what it was sent: `prompt:`, `'messages[0]':`, `content=`. */
const ECHO_LEAD_RE = /\b(?:prompts?|inputs?|messages?|content|user|text|body|values?|arguments?|params|kwargs)\s*(?:\[[^\]]*\]|\(\s*(?:truncated|abbreviated)\s*\))?\s*["'`”’]?\s*[:=]/i;
/** A refusal verb in a clause's OWN words: the endpoint itself is refusing (rule 5d). */
const REFUSAL_CUE_RE = /\b(?:blocked|blocking|rejected|rejecting|refused|refusing|filtered|filtering|flagged|moderat\w*|violat\w*)\b/i;
/** The request-part lead matcher over every lead of a clause. */
const ECHO_LEAD_RE_ALL = new RegExp(ECHO_LEAD_RE.source, 'gi');
/**
 * A label that names the request as a WHOLE (`Your request: "…"`, `Request: "…"`, `Echo: "…"`): a
 * request-part label in all but its word. It is an ANCHOR for an attribution only — it never
 * labels a phrase by itself, so a bare refusal it precedes (`Request: content_filter`) stays one.
 * A GENERIC compound (`Bad request: "…"`) names no request either: it is the endpoint speaking.
 */
const REQUEST_LEVEL_LEAD_RE = /(?<!\b(?:bad|invalid|error|failed|malformed|empty)\s+)\b(?:requests?|echo(?:es|ed)?)\s*["'`”’]?\s*[:=]/i;
/**
 * A JSON key that carries the endpoint's OWN message in a wrapped body
 * (`{"error":{"message":"The response was blocked by the content filter` — cut
 * short by the bounded drain). It names no request part, so it is no echo lead.
 */
const ERROR_KEY_LEAD_RE = /^"(?:message|msg|error)"\s*:\s*$/i;
/**
 * A validator's OWN complaint: a clause that positively names a request FIELD
 * it refused. The FIELD is the evidence (rule 5c) — a verb list alone was
 * never complete and vetoed genuine repairs worded off it.
 */
const PARAMETER_COMPLAINT_RE = /\b(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]{1,}(?:\[[^\]]*\])?\s*(?:"[^"]{0,40}"|'[^']{0,40}')?\s*(?:is|was|must|should|cannot|can't|can not|has|does|will)\b|\b(?:unrecognized|unknown|unexpected|unsupported|unallowed|invalid|extra|missing|additional)\s+(?:request\s+)?(?:keyword\s+)?(?:argument|parameter|param\b|field|property|properties|inputs?\b|fields?\b|properties are not allowed)|\binvalid\s+value\s+for\b|\bis\s+not\s+(?:permitted|allowed|supported)\b|\bfield required\b|\bmust\s+be\s*<=?\s*[\d_]+\b|\binvalid\s+["'`]?[\w.-]+["'`]?\s*:\s*(?:must|should|cannot|can't|can not|has|does|will)\b|\binvalid\s+(?:api\s+)?parameter\s*\(\s*\d+\s*\)|\binvalid\s+["'`]?[\w.-]+["'`]?\s*:\s*[a-z]+\s+(?:is\s+)?too long\b|\brequired property\b/i;
/** A clause that is ONLY a request field's name ("content_filter", "'prompt_cache_key'", "body.messages[0]"): a rejected field, never a refusal. */
const BARE_FIELD_RE = /^\s*['"`\[\]().\w-]+\s*$/i;
/**
 * …unless it is a GENERIC lead the endpoint states before what it quotes (`Error: "…"`,
 * `Bad request: "…"`, `Validation. "…"`). Such a word names no request field: it is the
 * endpoint speaking, and a refusal it quotes is its own message, not an echoed request.
 */
const GENERIC_LEAD_RE = /^(?:bad\s+)?(?:error|errors|exception|warning|validation|request\s+failed|failed|invalid|rejected|refused)$/i;
/** A complaint about a request VALUE's size or range that names no field (`string too long`, `maximum length`). */
const VALUE_COMPLAINT_RE = /\b(?:too\s+(?:long|large|short|small)|(?:maximum|minimum)\s+(?:length|size)|expected\s+(?:a\s+)?(?:string|integer|number)\s+with\s+(?:maximum|minimum)|must\s+be\s+(?:at\s+most|at\s+least|between|no\s+more\s+than|less\s+than|greater\s+than)|must\s+not\s+exceed|out\s+of\s+range|exceeds?\s+(?:the\s+)?(?:maximum|limit))\b/i;
/** A validator's complaint, in either vocabulary. An ANCHOR for an attributed phrase only (the phrase is already quoted or located). */
const isComplaint = (text: string): boolean => PARAMETER_COMPLAINT_RE.test(text) || VALUE_COMPLAINT_RE.test(text);
/** A clause that is only a request field's NAME (not a generic lead the endpoint states). */
const isBareField = (clause: string): boolean => BARE_FIELD_RE.test(clause) && !GENERIC_LEAD_RE.test(clause.trim().replace(/:$/, ''));
const MAX_DEPTH = 32;
const MAX_OBJECTS = 500;
/** A JSON object an error message wraps ("Error code: 400 - {…}"): bounded so a long message stays cheap. */
const EMBEDDED_JSON_RE = /\{[\s\S]{0,4000}\}/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A value as text. A body whose `toString()` throws is unreadable: it reads as no verdict (never throws). */
function asText(v: unknown): string {
  try { return String(v ?? ''); } catch { return ''; }
}

/** Is the value of a verdict key a content-safety verdict? */
function isVerdictValue(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  return VERDICT_TOKENS.has(v.trim().toLowerCase().replace(/[_\-\s]/g, ''));
}

/**
 * Collect every error object (`objects`) and error message string (`messages`)
 * of a parsed error body, at any depth, WITHOUT entering an echoed request.
 * A JSON object an error message wraps is parsed and read the same way.
 */
function readBody(node: unknown, objects: Obj[], messages: string[], depth = 0): void {
  if (depth > MAX_DEPTH || objects.length >= MAX_OBJECTS) return; // a bounded body is small; this stops a pathological one
  if (Array.isArray(node)) {
    for (const item of node) readBody(item, objects, messages, depth + 1);
    return;
  }
  if (!isObj(node)) return;
  objects.push(node);
  for (const [key, value] of Object.entries(node)) {
    if (ECHO_KEYS.has(key.toLowerCase())) continue;
    if ((key === 'message' || key === 'msg' || key === 'error') && typeof value === 'string') messages.push(value);
    if (value !== null && typeof value === 'object') readBody(value, objects, messages, depth + 1);
  }
}

/** Does one error message WRAP a JSON error body that carries the refusal? (rule 4 — `Error code: 400 - {…}`) */
function isWrappedRefusal(message: string): boolean {
  const m = EMBEDDED_JSON_RE.exec(message);
  if (!m) return false;
  // Greedy to the LAST `}` of the window: an inner object is read in full.
  const start = m.index;
  let depth = 0;
  for (let i = start; i < message.length && i < start + 4000; i += 1) {
    const ch = message[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed: unknown = JSON.parse(message.slice(start, i + 1));
          if (isObj(parsed) || Array.isArray(parsed)) return readsVerdict({ wrapped: parsed });
        } catch { /* not JSON — the message keeps its text reading */ }
        break;
      }
    }
  }
  return false;
}

/** Where a provider starts a new statement. */
const CLAUSE_BREAK_RE = /[;\n]+|\.(?:\s+|$)/g;

/**
 * The quotation readings of a message (review note — the
 * same defect survived in three neighbouring shapes). A `'` inside a
 * single-quoted span that follows a word character is read as CONTENT under
 * every reading below that applies to it; where the readings disagree, the
 * phrase is treated as quoted (the repair main performs is kept):
 *   0 — strict pairing: the next `'` closes the span;
 *   1 — an apostrophe between word characters (`user's`) is content;
 *   2 — and so is a possessive `'` after an `s` (`the users' requests`).
 */
const QUOTE_VARIANTS = [0, 1, 2] as const;
type QuoteVariant = typeof QUOTE_VARIANTS[number];

/**
 * Which characters of a message are the endpoint's OWN words (true) and
 * which are text it quotes or attributes to the request (false): a QUOTATION
 * (`"…"`, `'…'`, backticks, curly quotes — never split by a sentence break
 * inside it), a validator's parenthesised location (`(near …)`), or a value
 * quoted inside a JSON string value. The string VALUE of an error-message key
 * of a raw (unparsed or cut) JSON body is the endpoint's own message, not a
 * quotation; a quote ESCAPED inside that value quotes what the message quotes.
 */
const MASK_MEMO = new Map<string, boolean[]>();
function ownMask(message: string, variant: QuoteVariant, from = 0): boolean[] {
  // Read several times per clause: computed once per (message, reading, start) so that a
  // 2 KB body of repeated clauses stays linear.
  const key = `${variant}|${from}|${message}`;
  let own = MASK_MEMO.get(key);
  if (own) return own;
  if (MASK_MEMO.size >= 256) MASK_MEMO.clear();
  own = computeOwnMask(message, variant, from);
  MASK_MEMO.set(key, own);
  return own;
}

function computeOwnMask(message: string, variant: QuoteVariant, from: number): boolean[] {
  const own: boolean[] = new Array(message.length).fill(false);
  const stack: string[] = [];
  let nearDepth = 0;
  const isWord = (c: string): boolean => /\w/.test(c);
  for (let i = from; i < message.length; i += 1) {
    const ch = message[i];
    const prev = i > 0 ? message[i - 1] : '';
    const next = i + 1 < message.length ? message[i + 1] : '';
    const top = stack[stack.length - 1];
    if (top === 'N') { // a validator's `(near …)` location: attributed, whatever it quotes
      if (ch === '(') nearDepth += 1;
      else if (ch === ')') {
        if (nearDepth === 0) stack.pop();
        else nearDepth -= 1;
      }
      continue;
    }
    if (ch === '\\' && next === '"') { // an escaped quote
      if (top === 'J') stack.push('"'); // …inside a JSON string value: the quotation the message quotes
      else if (top === '"' && stack[stack.length - 2] === 'J') stack.pop();
      own[i] = own[i + 1] = top === 'J';
      i += 1;
      continue;
    }
    if (top === '"' || top === '`') {
      if (ch === top) stack.pop();
      continue;
    }
    if (top === '“' || top === '‘') {
      if (ch === (top === '“' ? '”' : '’')) {
        const apostrophe = top === '‘' && isWord(prev) && (isWord(next) || (variant === 2 && prev === 's'));
        if (!apostrophe) stack.pop();
      }
      continue;
    }
    if (top === "'") {
      if (ch === "'") {
        // A possessive apostrophe is followed by a word (`the users' requests`). A quote after an `s`
        // and before a SPACE closes the quoted NAME it opened (`Invalid 'max_tokens': must be …`):
        // read as an apostrophe it never closed, and the endpoint's own refusal after the complaint
        // read as quoted request text.
        const apostrophe = isWord(prev) && isWord(next);
        if (!apostrophe) stack.pop();
      }
      continue;
    }
    if (top === 'J') { // the value of an error-message key: the endpoint's own words
      if (ch === '"') { stack.pop(); continue; }
      own[i] = true;
      continue;
    }
    if (ch === '"') {
      // a `"` that OPENS a value of an error-message key (a cut JSON body: `"message":"The response…`)
      // starts the endpoint's own words; elsewhere it opens a quotation
      stack.push(ERROR_KEY_LEAD_RE.test(message.slice(Math.max(0, i - 12), i)) ? 'J' : '"');
      continue;
    }
    if (ch === "'" && !isWord(prev)) {
      stack.push("'");
      continue;
    }
    if (ch === '`' || ch === '“' || ch === '‘') {
      stack.push(ch);
      continue;
    }
    if (ch === '(' && /^\(\s*near\b/i.test(message.slice(i, i + 8))) {
      stack.push('N');
      nearDepth = 0;
      continue;
    }
    own[i] = true;
  }
  return own;
}

/** The ranges [start, end) of the clauses of a message: broken where the endpoint starts a new statement, never inside a quotation. */
function clauseRanges(message: string): [number, number][] {
  const own = ownMask(message, 1);
  const ranges: [number, number][] = [];
  let start = 0;
  for (const m of message.matchAll(CLAUSE_BREAK_RE)) {
    if (!own[m.index]) continue;
    const end = m.index;
    if (message.slice(start, end).trim() !== '') ranges.push([start, end]);
    start = end + m[0].length;
  }
  if (message.slice(start).trim() !== '') ranges.push([start, message.length]);
  return ranges;
}

/** A message split where a provider starts a new statement (quotation-aware). */
function clauses(text: string): string[] {
  return clauseRanges(text).map(([s, e]) => text.slice(s, e).trim());
}

/** The range with its quoted / attributed characters blanked (same length, so offsets still line up). */
function blankNotOwn(message: string, own: boolean[], start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i += 1) out += own[i] ? message[i] : ' ';
  return out;
}

/**
 * Does the refusal phrase in this clause follow a request-part label
 * (`prompt: …`)? Read lead by lead: the FIRST lead before the phrase may be
 * the JSON key of a wrapped body (`{"message":`), while a later one is the
 * real request-part label of an echo.
 */
function isEchoLed(clause: string): boolean {
  const phrase = CONTENT_FILTER_RE.exec(clause);
  if (!phrase || phrase.index === 0) return false;
  const before = clause.slice(0, phrase.index);
  for (const lead of before.matchAll(ECHO_LEAD_RE_ALL)) {
    // a JSON key that carries the endpoint's OWN message is not a label of what was sent
    if (!ERROR_KEY_LEAD_RE.test(before.slice(Math.max(0, lead.index - 1), lead.index + lead[0].length))) return true;
  }
  return false;
}

/**
 * Does the clause merely QUOTE or ATTRIBUTE the refusal phrase? (rule 5d)
 * The phrase exists only inside text the message quotes or attributes to the
 * request, the clause says something of its own, and its own words carry no
 * refusal verb — a validator quoting the request it is complaining about.
 * (A clause that is nothing BUT the quotation is the endpoint's message — a
 * JSON-string body — and stays bare.) Read under EVERY quotation reading of
 * the message: one that keeps the phrase quoted is enough.
 *
 * The clause's OWN words must ANCHOR the attribution (independent review of the
 * next cut): they name a request part (`prompt: "…"`), complain about a request
 * FIELD, or stand beside an earlier clause that does. A lead that does none of
 * that (`Error: "…"`, `Bad request: "…"`, `Status: "…"`) is the endpoint
 * speaking, and the refusal it quotes is its own message — reading it as an
 * echo retried a request the endpoint had refused.
 */
function isQuotedEcho(message: string, start: number, end: number): boolean {
  return QUOTE_VARIANTS.some((variant) => {
    const own = blankNotOwn(message, ownMask(message, variant), start, end);
    if (CONTENT_FILTER_RE.test(own) || !/[a-z]{2,}/i.test(own)) return false;
    if (REFUSAL_CUE_RE.test(own)) return false;
    // what anchors the attribution: a request-part label, a complaint about a request FIELD in the
    // clause's own words, or an earlier clause that complains about one
    return ECHO_LEAD_RE.test(own) || REQUEST_LEVEL_LEAD_RE.test(own) || isComplaint(own) || isBareField(own)
      || clauseRanges(message).filter(([s]) => s < start).some(([s, e]) => isComplaint(message.slice(s, e)) || isBareField(message.slice(s, e)));
  });
}

/** A clause that is WHOLLY a quotation (`'…'`, `"…"`, backticks), whatever apostrophes it holds inside. */
const WHOLE_QUOTED_RE = /^\s*(["'`])(.*)\1\s*$/s;

/**
 * Does an EARLIER clause of the message complain about a request FIELD, and do the
 * message's own words carry no refusal verb? Then a later whole quotation is that
 * complaint's echo. A refusal verb in the endpoint's own words means it is refusing.
 */
function besideComplaint(message: string, clauseStart: number): boolean {
  const own = ownMask(message, 1);
  const earlier = clauseRanges(message).filter(([s]) => s < clauseStart);
  return earlier.some(([s, e]) => isComplaint(message.slice(s, e)) || isBareField(message.slice(s, e)))
    && !earlier.some(([s, e]) => REFUSAL_CUE_RE.test(blankNotOwn(message, own, s, e)));
}

/**
 * Is the refusal phrase in this clause INSIDE text the message attributes to the
 * request? The clause's own words are the endpoint's; the text it QUOTES or
 * locates (`(near …)`) is the request's. A refusal phrase that sits wholly
 * inside such text is an echo, also when a SENTENCE BREAK inside the quoted
 * request has split the clause in two (review note — `…chars).
 * (near 'I cannot help with that. This request was blocked by the content filter')`).
 *
 * The mask says which characters are the endpoint's own. For a clause split
 * off INSIDE an attribution, the mask is read from the start of the whole
 * statement (`messageStart`), so the still-open quote or `(near …` location
 * is in scope. The phrase is attributed when its FIRST character is not the
 * endpoint's own — and the clause says nothing of its own that refuses (a
 * refusal verb in the endpoint's own words is the endpoint refusing, even when
 * it also quotes the phrase: `Your request was rejected: "blocked by the
 * content filter"`).
 */
function isAttributedPhrase(message: string, messageStart: number, clauseStart: number, clauseEnd: number): boolean {
  // A clause that is WHOLLY a quotation is read whole: an apostrophe inside it (`the users'
  // requests`) cannot close the quotation early and turn the request's words into the
  // endpoint's. It is that complaint's echo when an earlier clause complains about a request
  // FIELD and the message's own words carry no refusal verb.
  const whole = WHOLE_QUOTED_RE.exec(message.slice(clauseStart, clauseEnd));
  if (whole && besideComplaint(message, clauseStart)) return true;
  return QUOTE_VARIANTS.some((variant) => {
    const own = ownMask(message, variant, messageStart);
    const phrase = CONTENT_FILTER_RE.exec(message.slice(clauseStart, clauseEnd));
    if (!phrase) return false;
    // A clause that is nothing BUT the quotation is the endpoint's own message (a JSON-string
    // body): it stays bare. Only a clause that says something of its own attributes the phrase.
    const ownWords = blankNotOwn(message, own, clauseStart, clauseEnd);
    // A clause that is nothing BUT a quotation is the endpoint's own message (a JSON-string
    // body): it stays bare — UNLESS an earlier clause of the message complains about a request
    // FIELD, which makes a later bare quotation that field's echo (`…chars). "I cannot help…`).
    // A `(near …)` location is different — the endpoint is ATTRIBUTING text, never refusing
    // in it, even when the lead's full stop has made it a clause of its own.
    const clauseText = message.slice(clauseStart, clauseEnd).trim();
    // …but only when the message's OWN words carry no refusal verb anywhere: a clause that
    // says the request was rejected / blocked is the endpoint refusing, not quoting.
    const earlier = clauseRanges(message).filter(([s]) => s < clauseStart);
    const besideComplaint = earlier.some(([s, e]) => isComplaint(message.slice(s, e)) || isBareField(message.slice(s, e)))
      && !earlier.some(([s, e]) => REFUSAL_CUE_RE.test(blankNotOwn(message, own, s, e)));
    // …or the clause's own words are a complaint about a request FIELD (in the same clause:
    // `Invalid value for 'messages[0].content': "…"`). A GENERIC lead is no anchor: `Error: "…"`
    // / `Bad request: "…"` names no request field, so the refusal it quotes is the endpoint's own.
    const ownComplaint = isComplaint(ownWords) || REQUEST_LEVEL_LEAD_RE.test(ownWords) || isBareField(ownWords);
    // The attribution needs an ANCHOR: a `(near …)` location, an earlier clause that complains
    // about a request FIELD, or a complaint of the clause's own. A clause whose own words are
    // only a lead (`Error: "…"`, `Bad request: "…"`, `Status: "…"`) has none — the endpoint is
    // quoting its own refusal, and the phrase stays bare.
    const near = /^\s*\(\s*near\b/i.test(clauseText);
    if (!near && !besideComplaint && !ownComplaint) return false;
    // A clause that is nothing BUT the quotation is the endpoint's own message (a JSON-string
    // body): it stays bare unless an earlier clause complains about a request FIELD.
    if (!/[a-z]{2,}/i.test(ownWords) && !besideComplaint) return false;
    return !own[clauseStart + phrase.index] && !REFUSAL_CUE_RE.test(ownWords);
  });
}

/**
 * Does a request-part LABEL earlier in this statement introduce the clause
 * (`…chars). prompt: I cannot help with that. This request was blocked by the
 * content filter`)? A label's echo is not quoted, so a sentence break inside
 * it splits the clause; the label still makes the later fragment the request's.
 * Only a label that is the LAST thing the endpoint said counts — a statement of
 * its own after the label ends the echo.
 */
function labelOpenBefore(message: string, messageStart: number, clauseStart: number): boolean {
  const before = message.slice(messageStart, clauseStart).replace(/[.\s]+$/, '');
  const leads = [...before.matchAll(ECHO_LEAD_RE_ALL)];
  if (leads.length === 0) return false;
  const lead = leads[leads.length - 1];
  // a JSON key that carries the endpoint's OWN message is not a label of what was sent
  if (ERROR_KEY_LEAD_RE.test(before.slice(Math.max(0, lead.index - 1), lead.index + lead[0].length))) return false;
  // what follows the label must be bare request text: no closing quotation (any style), no new
  // statement of the endpoint's. A CLOSED quotation after the label ends the echo.
  // And the label must follow a PARAMETER COMPLAINT in the same statement: without one the
  // attribution is ambiguous, and main's repair is kept (`prompt: I cannot help with that.
  // The request was blocked by the content filter` is the endpoint refusing).
  if (!besideComplaint(message, clauseStart)) return false;
  return !/["'”’`)\]]\s*$/.test(before) && !PARAMETER_COMPLAINT_RE.test(before.slice(lead.index + lead[0].length));
}

/** A clause that opens as an instruction to, or a question put to, the model (`Explain why …`, `Why was …`, `Can you …`). */
const ASKED_ABOUT_REFUSAL_RE = /^(?:please\s+)?(?:(?:can|could|would|will)\s+you\b|explain|describe|discuss|write|rewrite|tell|show|list|summari[sz]e|analy[sz]e|give|translate|generate|create|outline|expand|justify|why|how|what|when|where|who)\b/i;

/**
 * An UNLABELLED clause that is the request text a validator LISTED beside its complaint
 * (review note: `Unknown parameter: prompt_cache_key; Explain why this
 * request was blocked by the content filter`). The clause reads as a positively worded refusal,
 * so the bare-clause reading took it for the endpoint's own and skipped the repair `main`
 * performs. It is request text when an earlier clause of the message complains about a request
 * FIELD or VALUE and refuses nothing in its own words, and the clause's own words before the
 * phrase ask about the refusal. A DECLARATIVE statement stays the endpoint's, whatever separates
 * it from the complaint (`… tokens; The request was blocked by the content filter`): a separator
 * alone is no evidence of request text, and that sentence is the canonical refusal — though the
 * cache-param repair still runs for it once before the verdict stands
 * (`isRefusalAfterRequestComplaint`).
 */
function isListedRequestText(message: string, clauseStart: number, clauseEnd: number): boolean {
  const phrase = CONTENT_FILTER_RE.exec(message.slice(clauseStart, clauseEnd));
  if (!phrase || !followsRequestComplaint(message, clauseStart)) return false;
  const own = ownMask(message, 1);
  const before = blankNotOwn(message, own, clauseStart, clauseStart + phrase.index);
  return ASKED_ABOUT_REFUSAL_RE.test(before.trim()) || /\bwhy\b/i.test(before);
}

/**
 * Does an EARLIER clause of the message complain about a request FIELD or VALUE, and does no
 * earlier clause refuse in its own words? An unlabelled refusal phrase that follows may be
 * request text a validator listed beside its complaint, or the endpoint's own second sentence:
 * the words alone cannot tell the two apart (review refinement).
 */
function followsRequestComplaint(message: string, clauseStart: number): boolean {
  const earlier = clauseRanges(message).filter(([s]) => s < clauseStart);
  if (earlier.length === 0) return false;
  if (!earlier.some(([s, e]) => isComplaint(message.slice(s, e)) || isBareField(message.slice(s, e)))) return false;
  const own = ownMask(message, 1);
  return !earlier.some(([s, e]) => REFUSAL_CUE_RE.test(blankNotOwn(message, own, s, e)));
}

/**
 * The refusal clauses of one error message: labelled echoes vs bare phrases, and which bare
 * phrases follow a request-field complaint (`followsRequestComplaint`).
 */
function refusalParts(message: string): { labelled: string[]; bare: string[]; afterComplaint: string[] } {
  const ranges = clauseRanges(message);
  const labelled: string[] = [];
  const bare: string[] = [];
  const afterComplaint: string[] = [];
  for (let i = 0; i < ranges.length; i += 1) {
    const [start, end] = ranges[i];
    const clause = message.slice(start, end).trim();
    if (!CONTENT_FILTER_RE.test(clause)) continue;
    // The statement this clause belongs to starts after the last `;` / newline before it that
    // stands OUTSIDE a quotation (one inside the request's text does not end the statement).
    const outside = ownMask(message, 1);
    const messageStart = Math.max(
      [...message.slice(0, start - 1).matchAll(/[;\n]/g)].filter((b) => !outside[b.index!]).pop()?.index ?? -1,
      -1,
    ) + 1;
    if (isEchoLed(clause) || labelOpenBefore(message, messageStart, start) || isAttributedPhrase(message, messageStart, start, end) || isQuotedEcho(message, start, end) || isListedRequestText(message, start, end)) {
      labelled.push(clause);
      continue;
    }
    bare.push(clause);
    if (followsRequestComplaint(message, start)) afterComplaint.push(clause);
  }
  return { labelled, bare, afterComplaint };
}

/**
 * Given that the words ARE a verdict: does it rest ONLY on unlabelled refusal clauses that
 * FOLLOW a request-field complaint? (A labelled echo is no refusal, and a bare clause that
 * follows no complaint is the endpoint's own.)
 */
function afterComplaintOnly(messages: string[]): boolean {
  const parts = messages.map(refusalParts);
  return parts.some((p) => p.bare.length > 0) && parts.every((p) => p.bare.length === p.afterComplaint.length);
}

/**
 * Does the body carry the refusal in WORDS? (rules 5 and 6 — read across ALL
 * its messages: an endpoint that complains about a field in one message and
 * quotes the request in another is a validator, not a refusal)
 */
function isWordsVerdict(messages: string[]): boolean {
  const parts = messages.map((m) => ({ m, ...refusalParts(m) }));
  if (parts.every((p) => p.bare.length + p.labelled.length === 0)) return false;
  // 5a — positively worded in a BARE clause: the endpoint speaking. Read in that
  // clause ALONE — never in the whole message, which would let a labelled echo
  // (a validator quoting request text worded like a refusal) veto a genuine
  // repair. A clause that is ONLY a rejected field's name is not a refusal.
  if (parts.some((p) => p.bare.some((c) => !isBareField(c) && REFUSAL_CONSTRUCTION_RE.test(c)))) return true;
  if (parts.every((p) => p.bare.length === 0)) return false; // 5b / 5d — every phrase is a labelled echo
  const all = messages.map((m) => m.trim()).filter(Boolean);
  if (all.length === 1 && clauses(all[0]).length === 1) return !BARE_FIELD_RE.test(all[0]) && !PARAMETER_COMPLAINT_RE.test(all[0]); // the whole body IS the refusal — or a complaint naming a rejected field
  // 5c — beside a clause that names a refused request FIELD (or is only its name), an unlabelled phrase is that field's echo
  return !messages.some((m) => clauses(m).some((c) => isBareField(c) || PARAMETER_COMPLAINT_RE.test(c)));
}

/** Does a parsed error body carry a field verdict or a refusal in words? */
function readsVerdict(root: Obj): boolean {
  const objects: Obj[] = [];
  const messages: string[] = [];
  readBody(root, objects, messages);
  if (objects.some((o) => VERDICT_KEYS.some((k) => isVerdictValue(o[k])))) return true;
  return isWordsVerdict(messages) || messages.some(isWrappedRefusal);
}

/** The refusal as a FIELD, for a body that is not JSON. */
const CONTENT_SAFETY_VERDICT_FIELD_RE = /"(?:code|type|status|reason|category|finish_reason)"\s*:\s*"(?:content_filter|content_policy_violation|data_inspection_failed)"/i;

/** An error-message VALUE of a JSON body, terminated or not (`"message":"…` — the bounded drain can cut it). */
const CUT_JSON_MESSAGE_RE = /"(?:message|msg|error)"\s*:\s*"((?:[^"\\]|\\.)*)/gi;
/** A JSON string's escapes undone (`\"` → `"`); a fragment that is not a valid string is read as it is. */
function unescapeJsonString(s: string): string {
  try { return JSON.parse(`"${s}"`) as string; } catch { return s; }
}
/**
 * The error-message values of a JSON body that could not be parsed (cut short
 * by the bounded drain), outermost first. A wrapped body carries its upstream
 * error ESCAPED inside its own message, so each value is read again.
 */
function cutJsonMessages(text: string): string[] {
  const out: string[] = [];
  let frontier = [text];
  for (let depth = 0; depth < 4 && frontier.length > 0 && out.length < 16; depth += 1) {
    const next: string[] = [];
    for (const t of frontier) {
      for (const m of t.matchAll(CUT_JSON_MESSAGE_RE)) {
        if (m[1].trim() === '') continue;
        // the value with its JSON escapes undone — a quotation the message writes is
        // escaped (`\"…\"`), and only the unescaped text reads as a quotation
        out.push(unescapeJsonString(m[1]));
        next.push(unescapeJsonString(m[1]));
      }
    }
    frontier = next;
  }
  return out;
}

/**
 * Did the endpoint refuse the request's CONTENT? `detail` is the reduced
 * one-line provider message; `rawBody` the error body it was reduced from
 * (optional — the drained stream text, or the stringified response data).
 */
export function isContentSafetyVerdict(detail: string, rawBody?: string): boolean {
  const d = asText(detail);
  const raw = asText(rawBody);
  const text = raw.trim() !== '' ? raw : d;
  if (text.trim() === '') return false;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (isObj(parsed) || Array.isArray(parsed)) return readsVerdict({ root: parsed });
  // Not JSON: the text readers, on the body and on the whitespace-collapsed detail.
  if (CONTENT_SAFETY_VERDICT_FIELD_RE.test(text)) return true;
  // A JSON body the bounded drain cut short: its words are read from its message VALUES
  // (JSON escapes undone — a quotation the message writes is escaped as `\"`), not from
  // the raw cut text, where that escaping hides the quotation and reads a quoted request as a
  // bare refusal. The raw text is still read for a structured verdict field (above).
  return isWordsVerdict(textMessages(text, d));
}

/**
 * The messages a body that is not JSON is read from: the body and the reduced detail — or,
 * for a JSON body the bounded drain cut short, its message VALUES alone. The reduced detail of
 * a cut body IS the raw cut text (it is not valid JSON, so nothing was reduced from it): reading
 * it beside the values would feed the escaped text back in.
 */
function textMessages(text: string, d: string): string[] {
  const cut = cutJsonMessages(text);
  if (cut.length === 0) return [text, d];
  const collapsed = (s: string): string => s.replace(/\s+/g, ' ').trim();
  return collapsed(d) === collapsed(text) ? cut : [d, ...cut];
}

/**
 * A parsed body: the verdict rests only on unlabelled refusal clauses that follow a request-field complaint.
 * A verdict FIELD anywhere, or a message wrapping a JSON body that carries the refusal, is the endpoint's own.
 */
function parsedAfterComplaintOnly(root: Obj): boolean {
  const objects: Obj[] = [];
  const messages: string[] = [];
  readBody(root, objects, messages);
  if (objects.some((o) => VERDICT_KEYS.some((k) => isVerdictValue(o[k])))) return false;
  if (messages.some(isWrappedRefusal)) return false;
  return afterComplaintOnly(messages);
}

/**
 * Is the body a verdict ONLY because an UNLABELLED refusal clause follows a clause that
 * complains about a request FIELD or VALUE (review refinement)?
 *
 * `Unknown parameter: prompt_cache_key; this request was blocked by the content filter, please
 * retry it later` reads as a verdict — the clause is worded as the canonical refusal — and that
 * reading stopped the cache-param repair `main` performs for the parameter complaint. The words
 * cannot say whether the clause is request text a validator listed beside its complaint or the
 * endpoint's own second sentence, so a retry site that changes the REQUEST may settle it by
 * trying its repair once: a refusal that comes back after the repair is the endpoint's.
 *
 * False for every other verdict — a verdict FIELD, a refusal that follows no complaint, a
 * wrapped refusal — and for everything that is not a verdict at all.
 */
export function isRefusalAfterRequestComplaint(detail: string, rawBody?: string): boolean {
  const d = asText(detail);
  const raw = asText(rawBody);
  const text = raw.trim() !== '' ? raw : d;
  if (text.trim() === '') return false;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (isObj(parsed) || Array.isArray(parsed)) return parsedAfterComplaintOnly({ root: parsed });
  if (CONTENT_SAFETY_VERDICT_FIELD_RE.test(text)) return false;
  const messages = textMessages(text, d);
  if (!isWordsVerdict(messages)) return false;
  // A reduced detail that only COLLAPSES the body's whitespace merges two clauses into one, so
  // it cannot say whether a clause follows a complaint: the body is read on its own then.
  const collapsed = (s: string): string => s.replace(/\s+/g, ' ').trim();
  return afterComplaintOnly(collapsed(d) === collapsed(text) ? [text] : messages);
}
