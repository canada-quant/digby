/**
 * Disclosure scrub — what a NON-ADMIN user must never read about how Digby
 * works inside (owner 2026-11-24):
 *
 *   "we never want the user to know the models being used or endpoints or
 *    anything architecture wise … the goal is to feel digby is an app and
 *    its all one unified framework"
 *
 * The report that prompted it — seen in the MINIMAL (user) view, above an
 * ordinary answer:
 *
 *   ⚠︎ SEAT FAILOVER: the model moonshot-plan (custom endpoint)
 *   (moonshot-plan:k3.1-pro) is rate-limited (its plan quota is spent …) —
 *   this run starts on glm-5.3; moonshot-plan (custom endpoint) is retried
 *   once the cooldown lapses.
 *
 * WHY it leaked: that line is a harness-written `text` part, and the minimal
 * filter treated every text part as answer prose — it only peeled a few known
 * chrome shapes. The same gap passed about a dozen sibling notices (provider
 * content filter, billing outage, endpoint rejected, message order, "seat X
 * unusable … running on Y"), raw error text ("its model needs the
 * MOONSHOT_API_KEY environment variable") and operator progress lines.
 *
 * TWO DIFFERENT TOOLS, on purpose:
 *
 *   1. SHAPE rules for text a user reads as part of an ANSWER
 *      (scrubUserFacingText). An answer is the model's prose and may quite
 *      properly say "ChatGPT" or "rate limit" — a vocabulary filter would
 *      mangle real answers. So only HARNESS-AUTHORED notices are removed,
 *      recognised by the shape the harness itself writes: a paragraph that
 *      opens with ⚠︎ / 🛑 and an UPPERCASE label, a seat status line, an
 *      operator terminal note, a cross-check reflection block. A warning (⚠︎)
 *      is dropped; a failure (🛑, or an operator terminal note) is REPLACED by
 *      one plain sentence, so the user is never left with an empty bubble.
 *
 *   2. A VOCABULARY rule for strings that are harness-authored BY
 *      CONSTRUCTION — status lines, error messages, the detail of an abort
 *      note (leaksArchitecture → scrubStatusLine / scrubErrorMessage). There
 *      is no user prose in those, so any model / vendor / endpoint / seat /
 *      quota word means the line was written for an operator.
 *
 * Applied for 'minimal' viewers only (view/minimal-view.ts) and on channels
 * that have no admin view at all (Telegram). An admin with Debug mode ON
 * reads every line exactly as before. Pure — no I/O, no imports.
 */

/** One plain sentence for a turn that failed on our side. */
export const USER_FAILURE_LINE = 'Sorry — I hit a problem on my side and couldn\'t finish this one. Please try again in a moment.';
/** A status line that says nothing about the machinery. */
export const USER_STATUS_LINE = 'Digby is working on it…';
/** An error message that says nothing about the machinery. */
export const USER_ERROR_LINE = 'Something went wrong on our side. Please try again in a moment.';

// ── 1. Shapes of harness-authored notices inside answer text ──────────────────────────────────────────

/**
 * ⚠︎ / 🛑 + an UPPERCASE label that names the machinery ("SEAT FAILOVER:",
 * "PROVIDER BILLING OUTAGE:", "MODEL ENDPOINT REJECTED THE REQUEST SHAPE (HTTP
 * 400):" and any future member of the family). The label must contain one of
 * the machinery words: a model's own "⚠️ IMPORTANT NOTE:" is an answer and stays.
 */
const NOTICE_HEAD_RE = /^\s*(?:⚠︎|⚠️|⚠|🛑)\s*(?=[A-Z0-9 /()-]*\b(?:SEAT|PROVIDER|MODEL|ENDPOINT|FAILOVER|GATEWAY|QUOTA|BILLING|HARNESS)\b)[A-Z][A-Z0-9 /()-]+[:—]/u;
/** Mixed-case members of the same family that the shape above would miss. */
const NOTICE_PHRASE_RE = /^\s*(?:⚠︎|⚠️|⚠|🛑)\s*(?:The coding model kept|The model kept|Seat failover|Model failover)\b/u;
/** "⚠︎ Lead seat <model> unusable: <reason> — running on <model> since …" (project status card / owner briefing). */
const SEAT_LINE_RE = /^[^\n]*\bseat\s+\S+\s+unusable:[^\n]*$/gimu;
/** The operator shape of the terminal provider-error note (coding lanes). */
const OPERATOR_NOTE_PREFIX = 'The model kept rejecting the request (';
/** The user shape of the terminal note: "Sorry — I couldn't get an answer out this time: <detail>". */
const USER_NOTE_RE = /^(Sorry — I couldn't get an answer out this time)\s*:\s*([\s\S]*)$/u;
const REFLECTION_BLOCK_RE = /^\s*\[CROSS-CHECK REFLECTION\b/u;
const SEAT_FAILOVER_TAIL_RE = /\s*Seat failover was [^\n]*?(?:\.\s|\.$|$)/gu;

function isStopNotice(paragraph: string): boolean {
  return /^\s*🛑/u.test(paragraph);
}

function isHarnessNotice(paragraph: string): boolean {
  return NOTICE_HEAD_RE.test(paragraph) || NOTICE_PHRASE_RE.test(paragraph) || REFLECTION_BLOCK_RE.test(paragraph);
}

// ── 2. Vocabulary of the machinery (harness-authored strings only) ────────────────────────────────────

/** Model families, vendors, gateways and serving stacks. */
const VENDOR_RE = /\b(?:kimi|moonshot|glm|zhipu|z\.ai|zai|deepseek|qwen|dashscope|alibaba|openai|chatgpt|gpt-?\d[\w.-]*|gemini|grok|xai|anthropic|claude|llama|mistral|cohere|litellm|vllm|ollama|openrouter|lm ?studio|typesafe|jev|laya|fireworks|together ?ai|brightdata)\b/iu;
/** Seats, endpoints, routing and provider plumbing. */
const PLUMBING_RE = /\b(?:custom endpoints?|endpoints?|gateway|seat|seats|failover|fail(?:ed|ing)? over|fallback|rate[- ]?limit(?:ed|ing|s)?|quota|cool-?down|provider|providers|api[ _-]?key|[A-Z][A-Z0-9]*_API_KEY|environment variable|model roles|model id|context window|reasoning[_ ]effort|max[_ ]tokens|tokens?|backoff|upstream|latch(?:ed)?|billing|decision gate|double checker seat|admin → endpoints|account → admin)\b/iu;
/** A model spec ("moonshot-plan:k3.1-pro", "llm-exampleorg:Qwen3-Reranker-4B") or an HTTP status in a status line. */
const SPEC_RE = /\b[a-z0-9][a-z0-9._-]{1,40}:[A-Za-z0-9][A-Za-z0-9._-]{1,60}\b|\bHTTP\s*[45]\d\d\b|\b(?:4\d\d|5\d\d)\s+(?:error|status)\b/u;
/** "the model X", "model `x`", "on the X model" — a named model in harness wording. */
const NAMED_MODEL_RE = /\bmodels?\b\s+["'`(]?[A-Za-z0-9][\w.:/-]{2,}|\b(?:lead|coding|helper|checker|fallback)\s+model\b/iu;

/** Quoted text inside a status line is the user's own query ("Digby is searching for "openai pricing"…") — never judged. */
const unquoted = (text: string): string => text.replace(/["“][^"”\n]{0,200}["”]/gu, '""');

/** A model family / vendor, a model spec, a named model or a credential name: never plain language. */
function hardLeak(text: string): boolean {
  return VENDOR_RE.test(text) || SPEC_RE.test(text) || NAMED_MODEL_RE.test(text) || /\b[A-Z][A-Z0-9]*_API_KEY\b/u.test(text);
}

/**
 * True when a HARNESS-AUTHORED string (a status line, an error message, the
 * detail of an abort note) talks about models, vendors, endpoints, seats,
 * quotas or other internals. Never call this on answer prose.
 */
export function leaksArchitecture(text: unknown): boolean {
  if (typeof text !== 'string' || !text) return false;
  return hardLeak(text) || PLUMBING_RE.test(text);
}

/** Internal role names of the live narration — to a user there is one assistant, Digby. */
const ROLE_NAME_RE = /\b(?:The )?(?:Double Checker|Triple Checker|Frontier council|Helper)\b/gu;

/**
 * A status / progress line as a non-admin reads it: an internal role name
 * reads as Digby ("Double Checker is going through what it found…" → "Digby
 * is going through what it found…"), a plain line is otherwise unchanged, and
 * a line that names the machinery becomes the generic one.
 */
export function scrubStatusLine(message: unknown): string {
  const m = typeof message === 'string' ? message : '';
  // Only a STATUS line quotes the user's own words; an error that quotes a model id is still a leak.
  if (leaksArchitecture(unquoted(m))) return USER_STATUS_LINE;
  return m.replace(ROLE_NAME_RE, 'Digby');
}

/**
 * An error message as a non-admin reads it. An error that carries a `code` was
 * written FOR the user ("Daily deep research limit reached (5/5)") and keeps
 * its words unless it names a model, vendor or credential; an uncoded one is a
 * raw failure string and is replaced as soon as it mentions any internals.
 */
export function scrubErrorMessage(message: unknown, opts: { coded?: boolean } = {}): string {
  const m = typeof message === 'string' ? message : '';
  if (!m) return USER_ERROR_LINE;
  const leaks = opts.coded ? hardLeak(m) : leaksArchitecture(m);
  return leaks ? USER_ERROR_LINE : m;
}

/** Cheap pre-check: can this text contain ANY harness notice shape? Most answers cannot, and are returned as-is. */
const MAYBE_NOTICE_RE = /⚠|🛑|unusable:|The model kept rejecting the request \(|Sorry — I couldn't get an answer out this time|\[CROSS-CHECK REFLECTION|Seat failover was /u;

/**
 * Answer text as a non-admin reads it: harness-authored notices removed (a
 * warning) or replaced by one plain sentence (a failure). Model-written prose
 * is never touched — the rules match the harness's own shapes, not words.
 *
 * BYTE-PRESERVING for everything it keeps: a text with no notice shape is
 * returned unchanged, and a kept paragraph keeps its own whitespace and the
 * exact blank lines around it (an answer's code block must never be
 * re-indented or have its blank lines collapsed by a privacy filter).
 * Idempotent.
 */
export function scrubUserFacingText(text: string): string {
  if (!text || !MAYBE_NOTICE_RE.test(text)) return text;
  const whole = text.trim();

  // The whole text IS a terminal note.
  if (whole.startsWith(OPERATOR_NOTE_PREFIX)) return USER_FAILURE_LINE;
  const userNote = whole.match(USER_NOTE_RE);
  if (userNote && !whole.includes('\n\n')) {
    // The plain user shape stays; a detail written for an operator does not.
    if (leaksArchitecture(userNote[2])) return USER_FAILURE_LINE;
    return SEAT_FAILOVER_TAIL_RE.test(whole) ? whole.replace(SEAT_FAILOVER_TAIL_RE, ' ').trim() : text;
  }

  // Paragraphs with their separators kept: even indexes are paragraphs, odd ones the blank-line runs between.
  const pieces = text.split(/(\n{2,})/u);
  let failed = false;
  let changed = false;
  const out: string[] = [];
  const dropParagraph = () => {
    changed = true;
    // Take the separator that preceded the dropped paragraph with it.
    if (out.length && /^\n{2,}$/u.test(out[out.length - 1])) out.pop();
  };
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (i % 2 === 1) { if (out.length) out.push(piece); continue; } // a separator (never a leading one)
    if (!piece.trim()) { out.push(piece); continue; }
    if (piece.trimStart().startsWith(OPERATOR_NOTE_PREFIX)) { failed = true; dropParagraph(); continue; }
    if (isHarnessNotice(piece)) {
      if (isStopNotice(piece)) failed = true;
      dropParagraph();
      continue;
    }
    const note = piece.trim().match(USER_NOTE_RE);
    if (note && leaksArchitecture(note[2])) { failed = true; dropParagraph(); continue; }
    // Seat status lines inside a kept paragraph (status cards, briefings) — touched only when present.
    SEAT_LINE_RE.lastIndex = 0;
    SEAT_FAILOVER_TAIL_RE.lastIndex = 0;
    if (SEAT_LINE_RE.test(piece) || SEAT_FAILOVER_TAIL_RE.test(piece)) {
      SEAT_LINE_RE.lastIndex = 0;
      SEAT_FAILOVER_TAIL_RE.lastIndex = 0;
      const cleaned = piece.replace(SEAT_LINE_RE, '').replace(SEAT_FAILOVER_TAIL_RE, ' ').replace(/\n{2,}/gu, '\n').replace(/^\n+|\n+$/gu, '');
      changed = true;
      if (cleaned.trim()) out.push(cleaned); else dropParagraph();
      continue;
    }
    out.push(piece);
  }
  if (!changed && !failed) return text;
  // A trailing separator left behind by a dropped last paragraph.
  while (out.length && /^\n{2,}$/u.test(out[out.length - 1])) out.pop();
  let result = out.join('');
  if (failed && !result.includes(USER_FAILURE_LINE)) result = result.trim() ? `${result}\n\n${USER_FAILURE_LINE}` : USER_FAILURE_LINE;
  return result;
}

// ── 3. Payload keys that name the machinery ───────────────────────────────────────────────────────────

/**
 * Keys that never reach a non-admin on any event or metadata blob. Only names
 * that can mean nothing else: a generic key such as `provider` (an OAuth
 * provider on a connect card) or `decision` (an approval) is NOT here — the
 * events that carry a model under such a name are reduced explicitly.
 */
const MACHINERY_KEYS = new Set([
  'model', 'models', 'modelUsed', 'modelSource', 'leadModel', 'fallbackModel', 'failedModel', 'modelLabel',
  'modelLabels', 'backendSpec', 'providerError', 'seatRole', 'seatFallback', 'routingSource', 'tokensIn', 'tokensOut',
  'spendUsd', 'spentUsd', 'costUsd', 'effortArm', 'reasoningEffort',
]);

/**
 * A copy of a JSON payload with every machinery key removed, at any depth.
 * Used for event types the minimal filter has no explicit rule for, so a new
 * event can never carry a model name to a user just because nobody listed it.
 * `keep` names keys a caller has already reduced itself. Bounded depth.
 */
export function stripMachineryKeys<T>(value: T, keep: ReadonlySet<string> = new Set(), depth = 0): T {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => stripMachineryKeys(v, keep, depth + 1)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (MACHINERY_KEYS.has(k) && !keep.has(k)) continue;
    out[k] = stripMachineryKeys(v, keep, depth + 1);
  }
  return out as T;
}
