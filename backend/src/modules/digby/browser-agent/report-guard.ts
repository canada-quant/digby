/**
 * Browser-agent report guard (ticket c9493f91) — a pure, zero-runtime-import leaf
 * (type-only import from ./types), in the same class as browser-budget.ts: the loop,
 * tool-executor.ts and keyless unit tests import it without touching DB/Redis/env.
 *
 * WHY THIS EXISTS. `runBrowserAgentSession` writes its final report from the browser
 * sub-agent's own turn CONTENT — the no-tool-call answer, a `done` message, or the
 * wrap-up answer. Until now the only thing standing between that content and the
 * caller's context was `isDegenerate()` — a VERBATIM-REPETITION detector (the same
 * sentence 3+ times, a unique-token ratio under 0.25, a CJK concentration). The
 * c9493f91 incident payload was self-deliberation, not repetition: filler ticks
 * ("(Go.) (Act.) (Now.) (Proceed.) (Emit.)") interleaved with varied working notes
 * ("That was an internal malfunction", "this deliberation block is pathological").
 * The short tick tokens drop out of the sentence list and the varied notes keep the
 * unique-token ratio above 0.25, so every leg of isDegenerate passed and tens of
 * thousands of characters of the agent's reasoning came back as the task result.
 *
 * WHAT THIS MODULE DOES.
 *   - `looksLikeReasoningLeak` answers at one of two tiers:
 *       'turn'  — a cheap, RECOVERABLE gate (per-turn history sanitising, and the
 *                  report the loop is about to hand back). Any reasoning-style hit or a
 *                  dense pattern of planning / hesitation. A false positive costs ONE
 *                  wrap-up model call, nothing else.
 *       'final' — the point of no return (the wrap-up's own output). DISCARDS the text,
 *                  so it withholds only on three high-precision shapes, and only in the
 *                  agent's OWN voice (quoted / attributed / fenced content is removed
 *                  first): a run of "(Go.)"-style ticks, the same first-person plan
 *                  sentence recited over and over, or first-person talk about the tool
 *                  calls it is about to make.
 *   - `buildBrowserStallReport` — the structured partial report returned instead:
 *     the stall (step N of M) plus the page loads the HARNESS recorded, UTC-stamped.
 *   - `formatPageLoads` / `safePageLoadUrl` — the PAGE LOADS line appended to every
 *     browser_task result, so a caller reads a load's time from the result instead of
 *     asking the sub-agent to look it up (that lookup is what triggered the incident).
 *     A load's URL is reduced to scheme + host + path: never the userinfo, the query
 *     or the fragment, where a sign-in flow puts passwords, session tokens and OAuth
 *     codes. A credential in the path is redacted — whole, letters-only, or cut by any
 *     separator (the URL's own, an encoded whitespace, an encoded character) into pieces
 *     that are judged together.
 *   - `safeLoadError` — a driver's error text repeats the target URL. Every URL inside it
 *     is reduced by `safePageLoadUrl`, including one the text broke at a whitespace or at a
 *     character reference to one ("&#10;"): the pieces after the break are judged joined,
 *     since each half alone can be shorter than a credential.
 *   - `clampBrowserReport` — a hard length bound on whatever is returned, so an
 *     undetected leak can no longer be injected "whole" into a caller's context.
 *
 * WHAT IT DOES NOT PROMISE. It is a heuristic over English (plus a few Chinese)
 * planning phrases. Reasoning with none of these shapes — impersonal musing in other
 * wordings, or most non-English text — is not recognised and comes back bounded by
 * `clampBrowserReport` only. Removing the trigger (the harness clock) and the
 * recoverable first gate are what make that rare, not this lexicon.
 */

import type { BrowserPageLoad } from './types';

/** Longest report the browser agent may hand back (ticket c9493f91). */
export const BROWSER_REPORT_MAX_CHARS = 12_000;

/** The MOST RECENT page loads kept per session (one per `navigate` action). A session
 *  has at most 16 steps, so in practice nothing is dropped; a batched-action driver
 *  that navigates more often keeps the latest ones. */
export const BROWSER_PAGE_LOADS_MAX = 16;

/** Page loads listed individually in a result before "+N more". */
const LISTED_LOADS = 12;

/** Shorter texts are returned as-is: no short text is a context-flooding leak, and a
 *  short honest answer ("I could not log in…") is a report. */
const MIN_LEAK_CHARS = 400;

// ── Signal lexicons ────────────────────────────────────────────────────────────
// Each counts occurrences in lower-cased text. They are heuristics by nature: page
// content is arbitrary, so NO single phrase decides anything — the verdict needs a
// wall, a recurrences, or a combined score AND density (see the verdict below).

const TICK_WORDS = 'go|act|now|proceed|emit|continue|stop|wait|again|next|start|begin|try|call|fire|send|write|output|answer|return|report|finish|done';

/** Self-directive parenthetical ticks — the incident's signature filler — in either
 *  form, "(Go.)" or "(go)". Counted for the 'turn' score only. */
const TICK_RE = new RegExp(`\\(\\s*(?:${TICK_WORDS})\\s*[.!]?\\s*\\)`, 'g');

/** The wall signature: a lone word with its period INSIDE the brackets — "(Go.)".
 *  A bare "(next)" / "(done)" is an ordinary button label that a page snapshot
 *  repeats down a list; "(Go.)" is the model ticking itself along. */
const TICK_PERIOD_RE = new RegExp(`\\(\\s*(?:${TICK_WORDS})\\.\\s*\\)`, 'g');

/** …and only as a RUN: three or more period ticks back to back, whitespace between.
 *  A transcript's stage directions are separated by speech ("(Go.) Please sit. (Stop.)");
 *  the incident's filler came in unbroken runs. */
const TICK_RUN_RE = new RegExp(`\\(\\s*(?:${TICK_WORDS})\\.\\s*\\)(?:\\s{0,3}\\(\\s*(?:${TICK_WORDS})\\.\\s*\\)){2,}`, 'g');

/** The agent talking about its own process failing (not the page's). */
const MALFUNCTION_RE = /\b(?:internal malfunction|deliberation block|this deliberation|pathological|reasoning loop|stuck in (?:a|this) (?:loop|pattern)|repeating myself|i keep (?:repeating|planning|going|looping|emitting)|i (?:am|'m) stuck)\b/g;

/** Talk about emitting a tool call — the model narrating the call it "will" make. */
const EMISSION_RE = /\b(?:emit|invoke)\s+(?:(?:the|a|an|one|my|this|that|actual|next|proper|real|final|correct)\s+)*(?:tool\s*-?\s*call|function\s+call|action|json)\b|\b(?:tool\s*-?\s*call|function\s+call)\s+(?:now|instead|first|next|immediately)\b|\bthe\s+(?:(?:next|proper|correct|actual|real|final)\s+)?tool\s+call\b/g;

/** First-person modal planning — future/conditional tense, never past-tense reporting. */
const PLAN_RE = /\b(?:let me|let's|lemme|i'll|i will|i would|i should|i must|i need to|i have to|i'm going to|i am going to|all i (?:need|have) to do|i just (?:need|have) to)\b/g;

/** Hesitation and self-questioning. */
const HESITATE_RE = /\b(?:hmm+|wait|okay|alright|actually|should i|do i (?:now|just|really|even)|what if i|let's see|now what|here's the thing|the thing is)\b/g;

/** The same two lexicons for Chinese (no word boundaries in CJK — separate regexes). */
const PLAN_CJK_RE = /让我|我需要|我应该|我将|接下来我|现在我要|我得/g;
const HESITATE_CJK_RE = /嗯+|等等|好吧/g;

/** A sentence that QUOTES or attributes someone else's words — a report of a log,
 *  a forum thread, a transcript. What people said is page content, not the agent's
 *  own plan, however first-person the quote reads. */
const ATTRIBUTED_RE = /\b(?:says?|said|wrote|writes|logged|stated|stated|noted|posted|replied|commented|according to|comment \d+|user \d+|u\d+)\b|@[\w-]+/;

/** An optional short lead-in label ("Step 3:", "Pass 12 —") before the sentence proper. */
const SENTENCE_LABEL_RE = /^[^:.\n]{1,24}:\s*/;

/** A sentence that OPENS in the first person about what the speaker will do — after an
 *  optional list marker, number or short lead-in ("Next, I will…", "Before I continue,
 *  I need to…", "At this point, I should…"). */
const FIRST_PERSON_START_RE = /^(?:[-*•–—]\s+)?(?:\d+[.)]\s+)?(?:(?:at this point|for now|in the meantime|after that|before (?:that|i continue|continuing)|with that|given that|okay|ok|so|now|then|and|but|yet|still|also|next|first|second|third|finally|lastly|afterwards?|before|once|when|since|because|if|unless|however|instead|besides|plus|well|alright|hmm|wait|yes)[,!]?\s+){0,3}(?:let me|let's|lemme|i'll|i will|i would|i should|i must|i need to|i have to|i'm going to|i am going to|all i (?:need|have) to do|i just (?:need|have) to)\b/;

const count = (re: RegExp, text: string): number => (text.match(re) || []).length;

export type ReasoningLeakTier = 'turn' | 'final';

export interface ReasoningLeakVerdict {
  /** True ⇒ the text must not be handed back as the task result. */
  leak: boolean;
  /** Weighted evidence points from the lexicons (raw — never capped: see `density`). */
  score: number;
  /** Score per 1,000 characters. */
  density: number;
  /** The raw counts behind the verdict — for the log metadata and the tests. */
  signals: {
    ticks: number; tickPeriods: number; tickRuns: number;
    malfunction: number; emission: number; planning: number; hesitation: number;
    repeatedPlan: number;
  };
}

const NO_SIGNALS = (): ReasoningLeakVerdict['signals'] =>
  ({ ticks: 0, tickPeriods: 0, tickRuns: 0, malfunction: 0, emission: 0, planning: 0, hesitation: 0, repeatedPlan: 0 });

const NO_LEAK = (signals: ReasoningLeakVerdict['signals'] = NO_SIGNALS()): ReasoningLeakVerdict =>
  ({ leak: false, score: 0, density: 0, signals });

/**
 * The text minus everything that is QUOTED from the page: fenced blocks, inline code,
 * double-quoted spans (straight or curly) and block-quote lines. The 'final' tier is
 * judged on this only — a report whose body is a quotation of what a log or a forum
 * said is a report, and must not read as the agent's own monologue.
 */
export function unquotedVoice(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/"[^"\n]*"/g, ' ')
    .replace(/\u201c[^\u201d\n]*\u201d/g, ' ')
    .replace(/^ {0,3}>.*$/gm, ' ');
}

/** True when `sentence` is the speaker's own first-person plan (an optional short
 *  label may precede it) and not an attributed quotation. */
function isOwnPlanSentence(sentence: string): boolean {
  if (ATTRIBUTED_RE.test(sentence)) return false;
  if (FIRST_PERSON_START_RE.test(sentence)) return true;
  const label = sentence.match(SENTENCE_LABEL_RE);
  return !!label && FIRST_PERSON_START_RE.test(sentence.slice(label[0].length));
}

/**
 * Does this text read as the browser sub-agent's own WORKING NOTES rather than a report?
 *
 * 'turn' (recoverable): reasoning-specific hits or a dense pattern of planning /
 * hesitation — `score >= 10` and `density >= 3`. The score is deliberately RAW: a
 * capped score divided by a long text makes a LONGER loop look LESS dense (a first
 * cut read a 26k-character planning loop at 3.5 per 1k and let it through).
 *
 * 'final' (destructive): page content carries as much "I'll / hmm / wait / actually"
 * per 1,000 characters as a real planning passage does, so the lexicons never decide
 * here. Withheld only on what page content does not do in its own voice:
 *   1. a run of "(Go.)"-style ticks (≥ 12 tick tokens in runs of 3+, ≥ 4% of tokens);
 *   2. the same first-person plan sentence 8+ times, half or more of the sentences
 *      (digits normalised, quotations and attributions excluded);
 *   3. first-person talk about the tool calls it is about to make
 *      (emission ≥ 3 together with planning ≥ 4).
 */
export function looksLikeReasoningLeak(text: string | null | undefined, tier: ReasoningLeakTier): ReasoningLeakVerdict {
  // Typographic apostrophes count as ASCII ones: "I’ll" / "let’s" / "Iʼm" must
  // trip exactly what "I'll" / "let's" trip — a first cut dropped this and the
  // final tier let every curly-apostrophe planning text through.
  const t = (text || '').trim().replace(/[\u2018\u2019\u02BC]/g, "'");
  if (t.length < MIN_LEAK_CHARS) return NO_LEAK();
  const lower = t.toLowerCase();

  if (tier === 'final') {
    const own = unquotedVoice(lower).trim();
    if (own.length < MIN_LEAK_CHARS) return NO_LEAK();
    const allSentences = own.split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    // Ticks are not speech: counted on the agent's unquoted voice whether or not the
    // note beside them is attributed.
    const signals = NO_SIGNALS();
    signals.ticks = count(TICK_RE, own);
    signals.tickPeriods = count(TICK_PERIOD_RE, own);
    signals.tickRuns = (own.match(TICK_RUN_RE) || []).reduce((sum, run) => sum + count(TICK_PERIOD_RE, run), 0);
    signals.malfunction = count(MALFUNCTION_RE, own);
    // The word lexicons are counted on UNATTRIBUTED sentences: what a log entry, a
    // commenter or a quoted speaker says is page content, whatever its wording — as
    // long as the text has a voice of its own around the quotes. A text in which
    // EVERY sentence is attributed has no frame around anything ("The log says: I
    // need to emit the tool call…" is a tic, not a quotation), so it is read whole.
    const unattributed = allSentences.filter((s) => !ATTRIBUTED_RE.test(s));
    const signalText = unattributed.length ? unattributed.join(' ') : own;
    signals.emission = count(EMISSION_RE, signalText);
    signals.planning = count(PLAN_RE, signalText) + count(PLAN_CJK_RE, signalText);
    signals.hesitation = count(HESITATE_RE, signalText) + count(HESITATE_CJK_RE, signalText);

    const tokens = own.split(/\s+/).filter(Boolean).length;
    const tickWall = signals.tickRuns >= 12 && tokens > 0 && signals.tickRuns / tokens >= 0.04;

    const sentences = allSentences
      .map((s) => s.replace(/\d+/g, '0'))
      .filter((s) => s.length >= 20);
    if (sentences.length >= 8) {
      const planCounts = new Map<string, number>();
      for (const s of sentences) {
        if (!isOwnPlanSentence(s)) continue;
        planCounts.set(s, (planCounts.get(s) || 0) + 1);
      }
      signals.repeatedPlan = [...planCounts.values()].filter((n) => n >= 3).reduce((a, n) => a + n, 0);
    }
    const recurringPlan = signals.repeatedPlan >= 8 && signals.repeatedPlan / sentences.length >= 0.5;

    const planningToolCalls = signals.emission >= 3 && signals.planning >= 4;

    const score = signals.tickRuns + 2 * signals.malfunction + 2 * signals.emission + signals.planning + signals.hesitation;
    return {
      leak: tickWall || recurringPlan || planningToolCalls,
      score,
      density: (score * 1000) / own.length,
      signals,
    };
  }

  const signals = NO_SIGNALS();
  signals.ticks = count(TICK_RE, lower);
  signals.tickPeriods = count(TICK_PERIOD_RE, lower);
  signals.malfunction = count(MALFUNCTION_RE, lower);
  signals.emission = count(EMISSION_RE, lower);
  signals.planning = count(PLAN_RE, lower) + count(PLAN_CJK_RE, lower);
  signals.hesitation = count(HESITATE_RE, lower) + count(HESITATE_CJK_RE, lower);

  const score = signals.ticks + 2 * signals.malfunction + 2 * signals.emission + signals.planning + signals.hesitation;
  const density = (score * 1000) / t.length;
  return { leak: score >= 10 && density >= 3, score, density, signals };
}

// ── Length bound ───────────────────────────────────────────────────────────────

/** Bound a report to BROWSER_REPORT_MAX_CHARS. Text already under the cap is returned
 *  untouched (same string); an over-long one is cut at the cap and says so. */
export function clampBrowserReport(text: string): string {
  const t = text || '';
  if (t.length <= BROWSER_REPORT_MAX_CHARS) return t;
  const notice = `\n\n[Report truncated by the harness at ${BROWSER_REPORT_MAX_CHARS.toLocaleString('en-US')} characters — the browser agent's output was longer than a report may be. Ask for a narrower extraction if the missing part matters.]`;
  let cut = t.slice(0, BROWSER_REPORT_MAX_CHARS);
  // Do not leave a lone high surrogate (half a surrogate pair) at the cut.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut + notice;
}

// ── Page loads ─────────────────────────────────────────────────────────────────

/** Characters that could open, close or decorate a harness-looking line. */
const FORGE_CHARS_RE = /[\x5b\]{}<>|\\`*\s]/g;

/** Characters a token-shaped segment is built from: alphanumerics plus the padding,
 *  separators and matrix-parameter signs that base64, JWTs and API keys use. */
const NON_TOKEN_CHARS_RE = /[^A-Za-z0-9_.~+/=\-!$&',;:@#%]/;

const PIECE_SEPARATORS = /([-_/.~,|])/;

/** What cuts a path segment into pieces: every run of characters that no token piece is
 *  made of. The grammar's separators are among them, and so is a whitespace and anything
 *  else a URL writes percent-encoded that decodes outside the token alphabet ("%5C",
 *  "%3F", "%00"). A character of neither kind used to keep a whole segment opaque, and a
 *  credential it cut printed as it stood; cut like the grammar, the pieces on both sides
 *  of it are judged as one run. */
const PIECE_CUTS = /([^A-Za-z0-9+=]+)/;

/** A separator as a URL spells it in a result. The separator between two pieces is written
 *  decoded; one that is a whitespace or a control character ("%20", "%0A", "%00") is written
 *  percent-encoded again, and the characters that could open or decorate a harness-looking
 *  line are dropped. */
const spellAsUrl = (text: string): string =>
  // a character outside ASCII is encoded whole, an emoji of four bytes with it
  Array.from(text.replace(FORGE_CHARS_RE, '')).map((character) => (/[^\x21-\x7e]/.test(character) ? encodeURIComponent(character) : character)).join('');

/** One piece of a token that the URL grammar split: letters, digits and base64's "+" and "=". */
const TOKEN_PIECE_RE = /^[A-Za-z0-9+=]+$/;

/** The hundred-odd commonest letter pairs of English prose. About half of the letter pairs
 *  in a page of English are among them; a string of random letters catches a sixth by chance. */
const COMMON_PAIRS = new Set(
  ('th he in er an re on at en nd ti es or te of ed is it al ar st to nt ng se ha as ou io le ve co me de hi ri ro ic ne ea ra ce li ch ll be ma si om ur '
    + 'ca el ta la ns di fo ho pe ec pr no ct us ac ot il tr ly nc et ut ss so rs un lo wa ge ie wh ee wi em ad ol rt po we na ul ni ts mo ow pa im mi ai sh ir su id os iv ia'
  ).split(/\s+/).filter(Boolean),
);

/** Whether a string of letters and digits reads as words. Two capitals in a row ("VFDR")
 *  occur in random mixed case and in an acronym, never in a word written in Title case;
 *  so the question is then only whether its letters, lower-cased, are made of common
 *  pairs. An English word almost always is; a random string almost never is. */
function isWordLike(text: string): boolean {
  if (/[A-Z]{2}/.test(text)) return false;
  return commonPairRatio(text) >= 0.3;
}

/** The fifty commonest letter pairs: the stricter test for a string of small letters only. */
const FIFTY_PAIRS = new Set(
  'th he in er an re on at en nd ti es or te of ed is it al ar st to nt ng se ha as ou io le ve co me de hi ri ro ic ne ea ra ce li ch ll be ma si om ur'.split(' '),
);

/** Whether a string of sixteen characters or more reads as words rather than a token. A
 *  string of small letters only is held to the stricter test: with more pairs known, random
 *  letters pass as words too often. */
function readsAsWords(text: string): boolean {
  if (/^[a-z]+$/.test(text.replace(/[-_]/g, ''))) return commonPairRatio(text, FIFTY_PAIRS) >= 0.2;
  return isWordLike(text);
}

/** The share of a string's letter pairs that are among the commonest in English. */
function commonPairRatio(text: string, pairs: Set<string> = COMMON_PAIRS): number {
  const letters = text.toLowerCase().replace(/[^a-z]/g, '');
  if (letters.length < 2) return 1;
  let common = 0;
  for (let i = 0; i + 1 < letters.length; i++) if (pairs.has(letters.slice(i, i + 2))) common++;
  return common / (letters.length - 1);
}

/** Pieces joined back together read as one token. Digits do not decide it on their own —
 *  "howtoconfigure2fa" has digits and is a slug all the same — so the letters are read;
 *  base64 padding ("=") is never part of a word and settles it at once. */
function readsAsToken(joined: string): boolean {
  return joined.length >= 16 && /[A-Za-z]/.test(joined) && (joined.includes('=') || !readsAsWords(joined));
}

/** A whole path segment that is a credential — a reset / invite / magic-link token, an
 *  API key or a session id carried in the path (also as a matrix parameter:
 *  "page;jsessionid=…"). Judged on the PERCENT-DECODED segment:
 *   - 16 or more characters with a letter in them, built only from characters tokens use;
 *   - not a hyphenated list of ordinary words ("iphone-15-pro", "how-to-configure-2fa");
 *   - with letters AND digits it is a token. A long slug with a digit in it may be
 *     redacted too, which costs nothing: the host and the other segments stay.
 *   - with letters only it is a token unless it reads as words: a 16-byte base64url
 *     token has no digit in 3 of every 100 cases ("…/reset/tjmLKyVFDRNhvEXrVWLjrg"). */
function isTokenShaped(segment: string): boolean {
  if (segment.length < 16 || !/[A-Za-z]/.test(segment) || NON_TOKEN_CHARS_RE.test(segment)) return false;
  // a version or a file name ("chrome-131.0.6778.85") is words and numbers joined by dots
  const parts = segment.split(PIECE_SEPARATORS).filter((_, k) => k % 2 === 0);
  if (segment.includes('.') && parts.every((part) => part === '' || isWordPiece(part) || /^[0-9]+$/.test(part))) return false;
  if (isFileName(segment)) return false;
  const words = segment.split('-');
  if (words.length >= 3 && words.every(isSlugWord)) return false;
  // a hexadecimal key with no digit in it is letters only ("…/reset/deadbeef-…")
  return /[0-9]/.test(segment) || isDigitlessHexKey(segment.replace(/[^A-Za-z]/g, '')) || !readsAsWords(segment);
}

/** The extensions of ordinary files a path names for download or as an asset. */
const FILE_EXTENSIONS = new Set(
  ('js mjs cjs css map json html htm txt md pdf csv xml svg png jpg jpeg gif webp avif ico woff woff2 ttf otf eot '
    + 'zip tar gz tgz bz2 xz 7z rar exe msi dmg pkg deb rpm apk appimage iso bin sh bat ps1 wasm wasm.map '
    + 'mp3 mp4 webm ogg wav flac mov avi mkv doc docx xls xlsx ppt pptx epub').split(/\s+/).filter(Boolean),
);

/** A file name with a version or a hash in it ("app-15.14.3463-macos-universal.tar.gz",
 *  "authentication-860ab722.js"): an ordinary extension at the end, and words, numbers and
 *  hashes before it. Readable as a whole — a caller told to check a release file must see
 *  which one it loaded. A credential with a file name hung on it is no file name: its pieces
 *  are not words, numbers or hashes. */
function isFileName(segment: string): boolean {
  const cut = segment.lastIndexOf('.');
  if (cut < 0) return false;
  const stem = segment.slice(0, cut);
  const extension = segment.slice(cut + 1).toLowerCase();
  if (!extension || extension.length > 7 || !/^[a-z0-9]+$/.test(extension)) return false;
  // "tar.gz" is one extension: the piece before a two-letter end may be the format
  const double = stem.endsWith('.tar') || stem.endsWith('.min') || stem.endsWith('.d');
  const body = double ? stem.slice(0, stem.lastIndexOf('.')) : stem;
  if (!body || !FILE_EXTENSIONS.has(extension) && !double) return false;
  // a name is joined by "-", "_", "." or a space ("Annual Report 2026.pdf")
  const parts = body.split(/[-_.\s]+/);
  // a file name is never only a number: an all-digit stem is an id a file name was hung on
  // ("…/reset/4987588988904660.js"), and a hexadecimal one is a hash, not a name. A digit-only
  // piece never counts as the word: "main.4987588988904660.js" is an id behind a word
  if (!parts.some((piece) => /[A-Za-z]/.test(piece) && !/^[0-9a-f]+$/.test(piece))) return false;
  // a key cut by the separators of a name is no hash: what the stem's hexadecimal pieces spell
  // in a row is at most thirty-one characters ("…/reset/main-1_495a9b….js")
  if (/[0-9a-f]{32,}/.test(parts.map((piece) => (/^[0-9a-f]+$/.test(piece) ? piece : '.')).join(''))
    // an id of sixteen digits cut by the separators of a name ("…/reset/main-47300292.03398302.js")
    || /[0-9]{16,}/.test(parts.map((piece) => (/^[0-9]+$/.test(piece) ? piece : '.')).join(''))) return false;
  // a number in a file name is a version or a build number ("15", "3463", "6778"): one of
  // nine or more digits is an id a file name was hung on ("…/linux-arm64-4987588988904660.js")
  if (parts.some((piece) => /^[0-9]{9,}$/.test(piece))) return false;
  // "main.29ba.js": a script chunk is named by a word and a short hash, and four hexadecimal
  // characters read as a word too ("29ba"). With only the two, the extension is what names it.
  // The first of the two must be a word and the second a lowercase hexadecimal hash of a
  // script chunk (CHUNK_HASH_RE). A mixed-case token, base64 or a JWT with a word hung in
  // front of it is no file name ("…/reset/main.AbCdEf12GhIjKlMnOpQrStUv.js").
  // A lowercase hexadecimal KEY is indistinguishable from a chunk hash by its letters, and
  // is the one credential this keeps visible: common bundlers name chunks with up to
  // thirty-one hexadecimal characters, so a key of that length behind a word stays visible.
  // One of thirty-two or more does not ("…/reset/main-<64 hex>.js"), and a numeric one is
  // an id ("…/reset/main.4987588988904660.js").
  if (parts.length === 2) {
    if (!/^[A-Za-z]+$/.test(parts[0]) || !CHUNK_HASH_RE.test(parts[1]) || isDigitlessHexKey(parts[1])) return false;
    // an all-digit piece is a number, not a hash: an id with a word hung in front of it
    // ("…/reset/main.4987588988904660.js"). A script chunk named with a numeric hash
    // ("styles.946419.js") is redacted with it — the cost of closing the id
    return !/^[0-9]+$/.test(parts[1]);
  }
  return parts.every((piece) => piece !== '' && (isFileStemPiece(piece)));
}

/** A lowercase hexadecimal hash of a script chunk: two to thirty-one characters. The 32,
 *  40 and 64 hexadecimal characters of an MD5, SHA-1 and SHA-256 key are longer, and are no
 *  name a file was given. */
const CHUNK_HASH_RE = /^[0-9a-f]{2,31}$/;

/** A hexadecimal key that happens to hold no digit: sixteen letters or more, all of them
 *  from "a" to "f" ("deadbeef" at the length of a key). No word is written with them, and
 *  the letter-pair test reads them as words all the same. */
function isDigitlessHexKey(piece: string): boolean {
  return piece.length >= 16 && /^[a-f]+$/.test(piece);
}

/** A piece of a file name: a word (capitalised included), a number, a version tag or a
 *  lowercase hexadecimal hash. Padding and "+" never appear in one. */
function isFileStemPiece(piece: string): boolean {
  if (!TOKEN_PIECE_RE.test(piece) || /[=+]/.test(piece)) return false;
  if (/^[0-9]+$/.test(piece)) return true;
  // a lowercase hexadecimal chunk hash: a longer one is a key ("…/reset/app.main-<64 hex>.js"),
  // not a name a file was given
  if (CHUNK_HASH_RE.test(piece)) return true;
  if (isVersionPiece(piece)) return true;
  // an architecture tag of a release file ("…-linux-arm64.tar.gz", "python-3.12.1-amd64.exe")
  if (ARCH_TAG_RE.test(piece)) return true;
  // a name in one case, capitalised included ("Digby-8.11.1725.json"): letters only, never a
  // token piece. A key of hexadecimal letters with no digit in it is no name, and capitals
  // scattered through a piece ("EHoSGDvgRTkUYDTvb") are a token's
  return !isDigitlessHexKey(piece) && (isLetterName(piece) || isWordPiece(piece));
}

/** A name written in letters only: all in one case, capitalised, or with one capital inside it
 *  ("macOS"). A credential cut by the separators of a file name ("main-EHoSGDvgRTk_UYhJf.js")
 *  must not pass for one. */
function isLetterName(piece: string): boolean {
  if (/^[a-fA-F]{6,}$/.test(piece)) return false;
  // a lowercase piece of ten letters or more is a name only when it reads as one
  // ("gettingstartedguide"): random lowercase letters ("gdcthtulvlqcq") are a credential's
  if (/^[a-z]{10,}$/.test(piece)) return isWordLike(piece);
  return /^[a-z]+$/.test(piece) || /^[A-Z]+$/.test(piece) || /^[A-Z][a-z]+$/.test(piece)
    || /^[a-z]+[A-Z]{1,2}[a-z]*$/.test(piece);
}

function isSlugWord(word: string): boolean {
  return word.length <= 3 || /^[A-Za-z]+$/.test(word) || /^\d{1,4}$/.test(word);
}

/** Short names the letter-pair test does not recognise but that are ordinary path words.
 *  Best effort only: a name missing here and from the pairs costs its own readability when
 *  it touches a token, and never costs redaction. */
const COMMON_PATH_WORDS = new Set(
  ('api app apps blog doc docs web www how page pages img src css js git tag tags shop id ids uid key products '
    + 'reset invite verify session token auth login account user users profile settings support help home index '
    + 'archive archives download downloads view print intro setup table guide guides tutorial tutorials overview '
    + 'reference examples sample samples search list detail details article post category image file files upload '
    + 'uploads edit new create update delete export import report reports dashboard admin news feed inbox messages'
  ).split(/\s+/).filter(Boolean),
);

/** A version tag: a letter or two and a number ("v2", "x86"), as a path writes them. */
function isVersionPiece(piece: string): boolean {
  return /^v[0-9]{1,2}$/.test(piece) || ['x86', 'x64', 'i386', 'i686', 's390x'].includes(piece);
}

/** The architecture tags release files carry ("node-v20.11.0-linux-arm64.tar.gz",
 *  "python-3.12.1-amd64.exe"). Named one by one: a broad letters-then-digits rule would read a
 *  dotted credential cut into short letter-and-digit pieces as a file name. */
const ARCH_TAG_RE = /^(?:amd64|arm64|armv[0-9]l?|win32|win64|x32|mips64le|ppc64le|riscv64|loong64)$/i;

/** Whether a piece of a path is an ordinary word or name: "reset", "edit", "iphone",
 *  "v2", or a word in camelCase. Everything else is a token piece. */
function isWordPiece(piece: string): boolean {
  if (!TOKEN_PIECE_RE.test(piece) || /[=+]/.test(piece) || !/[A-Za-z]/.test(piece)) return false;
  // a hexadecimal key with no digit in it pairs up as words; it is no word, and neither is
  // a run of hexadecimal letters ("deadbeef"), which is half of one
  if (isDigitlessHexKey(piece) || /^[a-fA-F]{6,}$/.test(piece)) return false;
  const letters = piece.replace(/[^A-Za-z]/g, '');
  // "7q2", "2fa", "G3A0", "Vj90": a digit inside is a piece of a token or the tail of a slug
  if (/[0-9]/.test(piece)) return isVersionPiece(piece);
  // "e", "GL", "MQ", "s": the URL grammar cuts a base64 token into pieces this short,
  // so they are token pieces; on their own they are too short to be redacted
  if (letters.length < 3) return false;
  if (/[a-z]/.test(piece) && /[A-Z]/.test(piece)) {
    // a word in camelCase is made of words ("userSettings", "HowToConfigureTwoFactorAuth");
    // "cgwicgqwtaPrgWhc", "ZmaDT" and "FbOsQhF" are tokens whose capitals fall that way
    const parts = piece.split(/(?<=[a-z0-9])(?=[A-Z])/).map((part) => part.replace(/[^A-Za-z]/g, ''));
    // a real word part has four letters or more ("IdvvJ", "Yca", "fpLx" have none), and a
    // word holds at most one capital to three letters: base64 scatters them ("FnCcgSICll")
    return parts.length >= 2
      && (piece.match(/[A-Z]/g) || []).length * 3 <= letters.length
      && parts.some((part) => part.length >= 4 && commonPairRatio(part) >= 0.4)
      && !parts.some((part) => part.length >= 4 && commonPairRatio(part) < 0.1);
  }
  return isWordLike(piece) || COMMON_PATH_WORDS.has(piece.toLowerCase());
}

/** The part a piece plays in a path:
 *   word   — an ordinary word or name: a token runs through one only when it is a piece of it.
 *   token  — random on its own ("xaWSHsgQn", "nkdqmamtbfzv", "TDEND", "9==").
 *   long   — a number that is not a year ("7", "939", "4987588988904660"): an id. Five
 *            digits or more are a piece of a token whenever one is beside it; fewer are
 *            one only when the token's letters are written in base64.
 *   short  — a year ("2026"): a date. It joins a token the same way, and nothing else.
 *   other  — characters a token does not use ("report.pdf"): never part of a token.
 *   gap    — nothing between two separators in a row ("--"), which never ends a token. */
type PieceRole = 'word' | 'token' | 'long' | 'short' | 'other' | 'gap';

function roleOf(piece: string): PieceRole {
  if (piece === '') return 'gap';
  if (!TOKEN_PIECE_RE.test(piece)) return 'other';
  // base64 padding or a "+" is never a number
  // a year ("2026") is a date; any other number may be a piece of a token ("7", "939", "3859")
  if (!/[A-Za-z=+]/.test(piece)) return /^(19|20)[0-9]{2}$/.test(piece) ? 'short' : 'long';
  // a long word in lowercase whose letters pair up as words only just ("ilxyshbumniazqien")
  // is a token's piece: read as a word, it kept the other pieces of a cut credential apart
  if (/^[a-z]{10,}$/.test(piece) && commonPairRatio(piece, FIFTY_PAIRS) < 0.3) return 'token';
  return isWordPiece(piece) ? 'word' : 'token';
}

/** A piece that is base64 on sight, whatever its letters pair up as: in both cases without
 *  being a camelCase word, two capitals in a row ("KMQ"), digits between letters ("R9D4eV1F"),
 *  a hexadecimal group, padding ("9=="), or three letters without a vowel. A slug word has
 *  none of these ("iphone-15-pro", "how-to-configure-2fa"); a word in camelCase
 *  ("HowToConfigureTwoFactorAuth") has none either. */
function isStrongPiece(piece: string): boolean {
  if (isDigitlessHexKey(piece)) return true;
  if (/[a-z]/.test(piece) && /[A-Z]/.test(piece) && piece.replace(/[^A-Za-z]/g, '').length >= 3) return true;
  if (/^[0-9a-fA-F]{6,}$/.test(piece) && /[0-9]/.test(piece) && /[A-Fa-f]/.test(piece)) return true;
  const digitsInside = piece.match(/[A-Za-z][0-9]+[A-Za-z]/g) || [];
  return digitsInside.length >= 1 || /[=+]/.test(piece) || /[A-Z]{2}/.test(piece)
    || (piece.replace(/[^A-Za-z]/g, '').length >= 3 && !/[aeiouAEIOU]/.test(piece));
}

/** Whether a run of pieces reads as one token, separators counted: a base64 token cut by
 *  its own "/" is as long as it was ("…/6lqAB2pJGwpC/wDe" is sixteen characters). Digits
 *  alone are a token at sixteen or more, a session id or a reset code, cut or not; "2026",
 *  "12" and "09" in a row are eight. */
function readsAsTokenRun(joined: string, digitsBesideWords: boolean): boolean {
  if (!/[A-Za-z]/.test(joined)) return joined.replace(/[^0-9]/g, '').length >= 16;
  if (digitsBesideWords) {
    // digits beside letters are an id only when the letters are no word
    // ("77714634/qpvtmhlw/88964453"): "products/123456" is a product page
    return joined.length >= 16 && (joined.includes('=') || commonPairRatio(joined) < 0.15);
  }
  return readsAsToken(joined);
}

interface PathSegment {
  /** The segment as the path spells it. */
  raw: string;
  /** Its pieces, percent-decoded and cut at every run of characters no token piece is made
   *  of: "/", "-", "_", ".", "~", "," and "|" (the last two as written with "%2C" and
   *  "%7C"), a whitespace, and anything else written percent-encoded ("%5C", "%3F", "%00").
   *  A number grouped by any of them is one number ("1234.5678.9012.3456").
   *  separators[k] joins pieces[k] and pieces[k + 1]. */
  pieces: string[];
  separators: string[];
  /** A token on its own: redacted whatever its neighbours are. */
  whole: boolean;
  /** A file name ("app-15.14.3463.tar.gz"): read as it stands, piece by piece too. */
  readable?: boolean;
  /** A phrase: a whitespace cut the segment into its words. */
  phrase?: boolean;
}

/** Whether the pieces a segment was cut into read as one token (nanoid and the like). */
function isSplitToken(pieces: string[]): boolean {
  // the gap between two separators in a row ("CDeYEkwPA--peAN-rLtsoNj") is no piece: "-" and
  // "_" are letters of base64url, so a token is cut on its own into an empty piece
  const solid = pieces.filter(Boolean);
  return solid.length >= 2
    && solid.every((piece) => TOKEN_PIECE_RE.test(piece))
    && solid.filter((piece) => (/[0-9]/.test(piece) && /[A-Za-z]/.test(piece)) || /[a-z][A-Z]/.test(piece)).length * 2 >= solid.length
    && readsAsToken(solid.join(''));
}

function splitSegment(segment: string): PathSegment {
  let text = segment;
  try {
    text = decodeURIComponent(segment);
  } catch {
    // not percent-encoded: judge it as it stands
  }
  // a "/" written as %2F cuts a token the same way ("…/reset/1234%2F5678%2F9012%2F3456")
  // a UUID in braces ("{3ca4db47-…}") is the UUID
  text = text.replace(/^\{(.*)\}$/, '$1');
  const chunks = text.split(PIECE_CUTS);
  const pieces = chunks.filter((_, k) => k % 2 === 0);
  const separators = chunks.filter((_, k) => k % 2 === 1);
  // one token the grammar split on "-" or "_" (nanoid): at least half of its pieces mix a
  // digit with letters or carry a capital inside the word, as a slug's words do not
  const split = isSplitToken(pieces);
  // a whitespace inside the segment ("Bearer%20<token>", a tab or a line break written
  // percent-encoded) is no character of any token, so the segment as a whole is no token.
  // Each word between the whitespace is judged on its own, and a token among them redacts
  // the whole segment. A token the whitespace cuts in two has no such word
  // ("…/reset/Bearer%20TDENDle6n%20DDrRCX458Ulw=="): its words are the pieces of one run,
  // with the whitespace as the separator between them, and a word of the phrase that reads
  // as one ("Welcome to Digby") is a word of the path there.
  // a word with a year or a number in parentheses is a route ("/wiki/Digby(2026)",
  // "/wiki/Documentation(1)"), whatever the word's letters pair up as
  if (/^[A-Z][a-z]{2,}\((?:19|20)[0-9]{2}|[0-9]{1,2}\)$/.test(text)) {
    return { raw: segment, pieces, separators, whole: false, readable: true };
  }
  const phrase = /\s/.test(text);
  const words = phrase ? text.split(/\s+/).filter(Boolean) : [];
  if (phrase) {
    if (words.some(isTokenWord)) {
      return { raw: segment, pieces: [text.replace(/\s+/g, '')], separators: [], whole: true };
    }
  }
  // a file name is judged before the token tests: a hashed chunk with a digit in its extension
  // ("main.bf2110622e34f07d0df.woff2") reads as a split token piece by piece, and is a
  // file name all the same. A credential with an extension hung on it is no file name — its
  // pieces are not words, numbers or hashes — and still reaches the token tests
  if (isFileName(text)) return { raw: segment, pieces, separators, whole: false, readable: true };
  // no word of the phrase is a token on its own, but one is a piece of eight characters or
  // more that reads as no word ("Bearer ars oNfdIDU12gn8B"): the whitespace may cut a
  // token, and the words read together decide. A word written with one capital in front
  // is a word of a name ("Security Archive 2025.pdf", judged as a file name above it)
  const joined = phrase ? text.replace(/\s+/g, '') : '';
  if (words.some((word) => word.length >= 8 && roleOf(word) === 'token' && !/^[A-Z][a-z]+$/.test(word)) && isTokenWord(joined)) {
    return { raw: segment, pieces: [joined], separators: [], whole: true };
  }
  if (isTokenShaped(text) || split) return { raw: segment, pieces: [pieces.join('')], separators: [], whole: true };
  return { raw: segment, pieces, separators, whole: false, readable: false, phrase };
}

/** Whether a word between two whitespaces is a credential on its own. It is judged by the same
 *  piece machinery as a path segment, never by a quick whole-word test: a token cut on "-" or
 *  "_" ("VzmYxzrDDbNh-TYNFCfCC-") is no token to either quick test, because its pieces are
 *  letters-only slug words; read together, the run is one. */
function isTokenWord(word: string): boolean {
  return redactSecretishPath(`/${word}`) !== `/${word}`;
}

/** A word of a phrase: three letters or more that read as words. A piece with a digit in it is
 *  a key's piece ("a7ab2e12"), and so is a run of hexadecimal letters ("deadbeef"): neither
 *  is a word of the path, and both are judged with the pieces beside them. */
function isPhraseWord(piece: string): boolean {
  const letters = piece.replace(/[^A-Za-z]/g, '');
  if (letters.length < 3 || /[0-9]/.test(piece) || /^[a-fA-F]+$/.test(letters) || !/^[A-Z]?[a-z]+$/.test(letters)) return false;
  return readsAsWords(piece);
}

/** Redact every credential in a path, each as one "[redacted]". The path is read as pieces
 *  (segments, and what the separators, a whitespace and any other character no token
 *  uses cut them into). Between two ordinary words lies a
 *  run of the rest: token pieces, numbers and gaps. A run reads as one token — judged on all
 *  its pieces together, with the separators between them, because the URL grammar cuts a
 *  standard base64 token at its own "/" ("…/reset/TDEND/le6nDDrRCX458Ulw==") — and is
 *  redacted whole. A run that is no token on its own may be one piece of a token that holds
 *  a word or a number: it reaches over those to the next token piece, and redacts them all
 *  when the whole reads as one token. A year ("2026") joins only a token written in base64,
 *  so "/blog/2026/<token>/edit" keeps its year, and digits beside a real word never make a
 *  token of it ("products/123456"). */
function redactSecretishPath(path: string): string {
  // a value assigned in a matrix parameter ("page;jsessionid=…") runs to the end of the path,
  // "/" and padding included; it is a session id in any case, but "sort=alphabeticalorder"
  // is a word
  const assignedAt = path.search(/;[^;/]*=/);
  if (assignedAt >= 0) {
    const eq = path.indexOf('=', assignedAt);
    const name = path.slice(assignedAt + 1, eq);
    const value = path.slice(eq + 1);
    const core = value.replace(/[^A-Za-z0-9]/g, '');
    if ((core.length >= 16 && (/[0-9]/.test(core) || !isWordLike(core))) || isDigitlessHexKey(core)) {
      return `${redactSecretishPath(path.slice(0, path.lastIndexOf('/', assignedAt) + 1))}[redacted]`;
    }
    // the value is a word or a short one ("sort=alphabeticalorder", "id=12345"): the
    // parameter is spelled as it stands — behind a name that is a word, and with no padding
    // in the value. "…/reset/TDENDle6;nDDrRCX458Ulw==" is a credential the ";" cut, not a
    // parameter: judged as a piece, its name carries a digit and is no word
    if ((isWordPiece(name) || /^[A-Za-z]{1,2}$/.test(name)) && !/[=+]/.test(value)) {
      return `${redactSecretishPath(path.slice(0, assignedAt))}${path.slice(assignedAt)}`;
    }
  }
  // a UUID written with "/" for "-" ("48ee2968/371e/c46f/ed97/c26a25807c61"): its groups
  // are hexadecimal and read as words one by one, so it is taken as a whole
  const slashed = path.match(/[0-9a-f]{8}\/[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{8,}/i);
  if (slashed) {
    const at = slashed.index ?? 0;
    return `${redactSecretishPath(path.slice(0, at))}[redacted]${redactSecretishPath(path.slice(at + slashed[0].length))}`;
  }
  const segments = path.split('/').map(splitSegment);
  const texts: string[] = [];
  const roles: PieceRole[] = [];
  const owner: number[] = []; // the segment a piece belongs to
  const forced: boolean[] = []; // a token on its own: redacted whatever it reads as with others
  const first: number[] = []; // index of a segment's first piece in `texts`
  segments.forEach((segment, s) => {
    first.push(texts.length);
    segment.pieces.forEach((piece) => {
      // the path's root slash is no piece of anything
      const index = texts.length;
      texts.push(piece);
      // in a phrase a word that reads as one is a word of the path, a capital in front or not
      // ("Welcome to Digby"): the letter-pair test alone would make "Welcome" a token piece
      roles.push(index === 0 ? 'other' : segment.whole ? 'token' : segment.readable ? 'word'
        : segment.phrase && isPhraseWord(piece) ? 'word' : roleOf(piece));
      owner.push(s);
      forced.push(segment.whole);
    });
  });
  // a version follows a name ("api/v2"); the same shape right after a token piece is the
  // token's tail ("…/reset/+fNRVkAQ8tv0/qv2")
  for (let k = 1; k < roles.length; k++) {
    if (roles[k] === 'word' && isVersionPiece(texts[k]) && (roles[k - 1] === 'token' || roles[k - 1] === 'long')) roles[k] = 'token';
  }
  const separator = (k: number): string => // between piece k and piece k + 1
    owner[k] === owner[k + 1] ? segments[owner[k]].separators[k - first[owner[k]]] : '/';
  /** The pieces from `from` up to `to`, separators included. An empty or inverted
   *  range is the empty string: no reading of it may reach a piece that does not exist. */
  const joined = (from: number, to: number): string => {
    if (!(from >= 0) || !(to <= texts.length) || from >= to) return '';
    let out = texts[from];
    for (let k = from + 1; k < to; k++) out += separator(k - 1) + texts[k];
    return out;
  };
  /** A run reads as one token. With a base64 piece in it, sixteen characters are enough:
   *  random letters pair up as English about one time in five. Without one, the letters
   *  must not read as words; and digits beside them must not be what makes the length. */
  const isToken = (from: number, to: number): boolean => {
    if (!(from >= 0) || !(to <= texts.length) || from >= to) return false;
    if (forced.slice(from, to).some(Boolean)) return true;
    const text = joined(from, to);
    const pieces = texts.slice(from, to);
    // a hexadecimal id cut by its "/" ("48ee2968/371e/c46f/ed97/c26a25807c61") is made of
    // groups that read as words ("bacd", "eedc"): the digits settle it
    // a key of hexadecimal letters with no digit in it ("deadbeef/deadbeef") is settled by
    // its length, and a file extension hung on it ("deadbeef-deadbeef.js") is no group
    const groups = pieces.filter((piece, k) => !(k === pieces.length - 1 && FILE_EXTENSIONS.has(piece.toLowerCase())));
    if (groups.length >= 2 && groups.every((piece) => /^[0-9a-fA-F]+$/.test(piece))
      && (/[0-9]/.test(text) || groups.every((piece) => piece.length >= 6))
      && text.replace(/[^0-9a-fA-F]/g, '').length >= 16) return true;
    // across a word neither base64 nor padding is evidence: "reset/KMQ7L7zvT/9==" is no
    // token, and only the letters of the whole decide
    if (pieces.some((_, k) => roles[from + k] === 'word')) return text.length >= 16 && commonPairRatio(text) < 0.4;
    if (pieces.some(isStrongPiece)) {
      // base64 padding ends a token: a short one is cut into pieces too short for the length
      // floor ("…/reset/ZK9/YszRww9D=="), and no ordinary path ends in padding
      if (pieces.some((piece) => /=/.test(piece)) && /=$/.test(text)) return /[A-Za-z]/.test(text.replace(/=+$/, ''));
      // an id of sixteen digits cut by "+" or "=" ("49875889+88904660") is a token with no letter in it
      return (text.length >= 16 && /[A-Za-z]/.test(text)) || text.replace(/[^0-9]/g, '').length >= 16;
    }
    return readsAsTokenRun(text, pieces.some((piece) => /^[0-9]+$/.test(piece)));
  };
  const bounds = (k: number): boolean => roles[k] === 'word' || roles[k] === 'other';
  const solid = (k: number): boolean => roles[k] === 'token' || roles[k] === 'long';

  const clearlyReadable = (k: number): boolean => {
    const piece = texts[k];
    // a random lowercase piece of base64 pairs up as a word one time in seven ("fhinz"),
    // so beside a credential only a name of the path is believed to be one
    return isVersionPiece(piece) || COMMON_PATH_WORDS.has(piece.toLowerCase()) || /^(19|20)[0-9]{2}$/.test(piece);
  };

  const runOf: number[] = new Array(texts.length).fill(-1);
  let runs = 0;
  let i = 0;
  while (i < texts.length) {
    if (bounds(i)) {
      i++;
      continue;
    }
    let end = i;
    while (end < texts.length && !bounds(end)) end++;
    const solids: number[] = []; // the token pieces; numbers join them only under a rule
    for (let k = i; k < end; k++) if (roles[k] === 'token') solids.push(k);
    let span: [number, number] | null = null;
    // the numbers rule comes first when the token pieces of the run are a file's extension
    // only ("…/reset/4987\588988904660.js"): "js" is too short to be a word, and is no piece
    // of the credential
    if (!solids.length || solids.every((k) => FILE_EXTENSIONS.has(texts[k].toLowerCase()))) {
      // numbers only: a token at sixteen digits or more, cut how it may be. A year is no
      // piece of it ("/blog/2026/1756539725748612/edit") unless the groups make the length
      const longs: number[] = [];
      for (let k = i; k < end; k++) if (roles[k] === 'long') longs.push(k);
      if (longs.length && joined(longs[0], longs[longs.length - 1] + 1).replace(/[^0-9]/g, '').length >= 16) {
        span = [longs[0], longs[longs.length - 1] + 1];
      } else if (readsAsTokenRun(joined(i, end), false)) {
        span = [i, end];
      }
    } else {
      // a "/" inside the token ("…/reset//siseMRi6XyvNp3f") is the token's own
      let from = solids[0];
      let to = solids[solids.length - 1] + 1;
      while (from > i && roles[from - 1] === 'gap') from--;
      while (to < end && roles[to] === 'gap') to++;
      if (isToken(from, to)) {
        span = [from, to];
      } else {
        // the token's other pieces: numbers join it only when its letters are base64, so
        // that "…/reset/16/C3tv6MH0PFLhH" is whole and "…/2026/12/09/weekly-digest" is a date
        // an id of five digits or more is a token's piece on its own ("…/88964453"); a
        // shorter number is one only then
        const marked = texts.slice(from, to).some((piece) => /[A-Z=+0-9]/.test(piece));
        const own = (k: number): boolean => roles[k] === 'gap' || roles[k] === 'token'
          || (roles[k] === 'long' && texts[k].length >= 5) || (marked && (roles[k] === 'short' || roles[k] === 'long'));
        const edge = (start: number, step: number): number => {
          let k = start;
          while (k >= 0 && k < texts.length && own(k)) k += step;
          return step < 0 ? k + 1 : k;
        };
        // a word inside the token ("…/9yEI/zhi/DWBBGcqM"): the token's other pieces lie
        // beyond it, and need the merge — a piece that is a token on its own is another
        // token's ("…/userSettings/Xk3f9Qa7…"), not this one's. A word outside it
        // ("…/reset/zpme/9zcsIhwdIa/") is its first piece only when the token is written in
        // base64 and the word is no name of the path ("reset" is one)
        const base64 = texts.slice(from, to).some((piece) => /[A-Z=+]/.test(piece) || /[0-9].*[A-Za-z]/.test(piece));
        const beyond = (start: number, step: number): number => {
          let k = start;
          let words = 0;
          // a word of the path is never crossed ("en-US/docs/Web/API/Fetch_API")
          while (k >= 0 && k < texts.length && roles[k] === 'word' && words < 2 && !clearlyReadable(k)) {
            words++;
            k += step;
          }
          // the piece is another token's only when it is no token on its own. It is not an
          // "own" piece (a number of four digits or fewer), so the search for its own pieces
          // starts beside it and can come back past it: the reading is k's own extent at least.
          if (k >= 0 && k < texts.length && solid(k)
            && !isToken(Math.min(edge(k, -1), k), Math.max(edge(k, 1), k + 1))) return edge(k, step);
          return base64 && words > 0 ? (step < 0 ? start : k) : step < 0 ? from : to;
        };
        const left = edge(from - 1, -1);
        const right = edge(to, 1);
        const farLeft = beyond(left - 1, -1);
        const farRight = beyond(right, 1);
        // the widest reading that holds: a token is all of its pieces
        const readings = [[farLeft, farRight], [farLeft, right], [left, farRight], [left, right], [left, to], [from, right]];
        readings.sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]));
        for (const [a, b] of readings) {
          if (isToken(a, b)) {
            span = [a, b];
            break;
          }
        }
      }
    }
    if (span) {
      // a redacted token takes the pieces next to it unless they are a word of the path: a
      // known name, a version tag or a year. Base64 is cut into pieces too short to tell
      // from a word ("…/reset/fhinz/<token>", "…/<token>/5/edit")
      while (span[0] > 0 && roles[span[0] - 1] !== 'other' && !clearlyReadable(span[0] - 1)) span[0]--;
      while (span[1] < texts.length && roles[span[1]] !== 'other' && !clearlyReadable(span[1])) span[1]++;
      for (let p = span[0]; p < span[1]; p++) runOf[p] = runs;
      runs++;
    }
    i = end;
  }

  const shown = new Set<number>();
  return segments
    .map((segment, s) => {
      const ids = segment.pieces.map((_, k) => runOf[first[s] + k]);
      if (ids.every((id) => id < 0)) return segment.raw;
      if (ids.every((id) => id === ids[0])) {
        if (!shown.has(ids[0])) {
          shown.add(ids[0]);
          return '[redacted]';
        }
        return null;
      }
      // a run ends inside a cut segment: the pieces outside it stay as spelled
      const spelled = segment.raw.split(PIECE_SEPARATORS);
      const asSpelled = spelled.length === segment.pieces.length * 2 - 1;
      let out = '';
      segment.pieces.forEach((piece, k) => {
        if (ids[k] < 0) out += asSpelled ? spelled[k * 2] : piece.replace(FORGE_CHARS_RE, '');
        else if (!shown.has(ids[k])) {
          shown.add(ids[k]);
          out += '[redacted]';
        }
        if (k + 1 < segment.pieces.length && !(ids[k] >= 0 && ids[k + 1] === ids[k])) {
          out += asSpelled ? spelled[k * 2 + 1] : spellAsUrl(segment.separators[k]);
        }
      });
      return out;
    })
    .filter((segment): segment is string => segment !== null)
    .join('/');
}

/** One non-delimiter character of a URL in an error text. Whitespace, a double quote
 *  and angle brackets end a URL; a single quote does so only when nothing but a delimiter
 *  follows it — an apostrophe is valid in userinfo, a query value and a fragment
 *  (ticket eebeef31: "...?code=OAUTH'SECRET" left its secret half behind). */
const URL_CHAR = `(?:[^\\s"'<>]|'(?![\\s"'<>]|$))`;

/** A URL inside a text: a scheme and "//", or a scheme and a path-like remainder, up to
 *  the next delimiter; a bare number or dotted number after "//" is no address
 *  (main, c9493f91 follow-up). */
const URL_IN_TEXT_RE = new RegExp(`(?:\\b[a-z][a-z0-9+.-]*:)?//(?![0-9.]+(?:[\s"'<>]|$))${URL_CHAR}+|\\b[a-z][a-z0-9+.-]*:(?=[^\\s"'<>]*[/?#=&.])${URL_CHAR}+`, 'gi');

/** A host a scheme-less URL can be recognised by: a dotted name with an alphabetic or
 *  punycode ("xn--") TLD, with or without the root dot, an IPv4 literal, or "localhost". */
const SCHEMELESS_HOST = String.raw`(?:[\w-]+(?:\.[\w-]+)*\.(?:[a-z]{2,}|xn--[a-z0-9-]{2,})\.?|(?:\d{1,3}\.){3}\d{1,3}|localhost|\[[0-9a-fA-F:.]+\])`;

/** An opaque credential: the remainder of a custom-scheme URL with no path, query or
 *  fragment ("myapp:OAUTH-SECRET"). Two uppercase runs joined by a dash or underscore, or a
 *  long value carrying both a letter and a digit. A label ("Status:READY"), a port, a
 *  version or a state name ("state:pending") is none of these. A long run of lowercase
 *  letters alone ("correcthorsebatterystaple") or of digits alone ("1234567890123456")
 *  is one: a whole word or a number that long is a value, not a label. */
const OPAQUE_CREDENTIAL_AHEAD = String.raw`(?=[^\s"'<>=/?#]*(?:(?:[A-Z0-9]{2,}[-_][A-Z0-9])|(?=[^\s"'<>=/?#]*[A-Za-z])(?=[^\s"'<>=/?#]*[0-9])[^\s"'<>=/?#]{11,}|[a-z]{20,}|[0-9]{12,}))`;

/** A label that names an error or its severity ("TypeError", "DOMException", "Warning",
 *  "Fatal", "Uncaught"): what follows its colon is a diagnostic word
 *  ("TypeError:INVALID-STATE"), never an opaque credential. */
const ERROR_LABEL_AHEAD = String.raw`(?![\w.-]*(?:error|exception|warning|fatal|uncaught|notice)\s*:\s*)`;

/** A URL inside a text, for surfaces that show a driver error as it was (reduceErrorText):
 *  a scheme and "//"; a scheme-less host with a port or a path (never a bare "index.js",
 *  "parser.ts" or "foo.bar"); or a scheme whose remainder carries a path, query or
 *  fragment — not merely "=" as in "Invalid selector:button[type=submit]", nor a fragment
 *  that follows an "=" as in the locator "css=#email"; or a scheme whose opaque remainder
 *  is shaped like a credential ("myapp:OAUTH-SECRET"). */
const URL_IN_TEXT_STRICT_RE = new RegExp(
  String.raw`(?:\b[a-z][a-z0-9+.-]*:)?//${'{U}'}+|(?<![\w.\-\]])${'{H}'}(?::\d{1,5})?[/?#]${'{U}'}*(?=$|[\s"'<>])|(?<![\w.-])(?!(?:selector|locator|xpath|error|code|status|reason|method|message)\s*:\s*)${'{E}'}(?![a-z]:[\\/])[a-z][a-z0-9+.-]*:(?=(?:[^\s"'<>=]*[/?#]|[^\s"'<>=]*=[^\s/?#=]+[/?#]))${'{U}'}+|(?<![\w.-])(?!(?:selector|locator|xpath|error|code|status|reason|method|message|expected)\s*:\s*)${'{E}'}(?![a-z]:[\\/])[a-z][a-z0-9+.-]*:(?!:)(?=${'{O}'})${'{U}'}+`.replace(/\{U\}/g, URL_CHAR).replace(/\{H\}/g, SCHEMELESS_HOST).replace(/\{O\}/g, OPAQUE_CREDENTIAL_AHEAD).replace(/\{E\}/g, ERROR_LABEL_AHEAD),
  'gi',
);

/** A character reference to a whitespace character — "&#10;", "&#x0A;", "&#9;", "&#32;",
 *  with or without the semicolon — as text that was HTML-escaped writes a line break. Not
 *  one followed by a digit of its own kind: "&#100;" names another character, and so does
 *  "&#x0A0;". */
const WHITESPACE_REF_SOURCE = '&#(?:(?:x0*(?:9|a|b|c|d|20)(?![0-9a-f]))|(?:0*(?:9|1[0-3]|32)(?![0-9])));?';
const WHITESPACE_REF_AT_RE = new RegExp(WHITESPACE_REF_SOURCE, 'iy');
const WHITESPACE_REF_IN_RE = new RegExp(WHITESPACE_REF_SOURCE, 'i');

const WS_RUN_RE = /\s+/y;
const URL_PIECE_RE = /[^\s"'<>]+/y;

/** The next piece of a URL an error text broke at `from`: what follows a whitespace run, a
 *  character reference to one, or both in a row, up to the next whitespace. `gap` is the
 *  break itself: a plain space run reads as the message's own separator, a line break or a
 *  tab as a wrap inside the URL. */
function nextUrlPiece(text: string, from: number): { piece: string; end: number; gap: string } | null {
  let at = from;
  for (;;) {
    WS_RUN_RE.lastIndex = at;
    const whitespace = WS_RUN_RE.exec(text)?.[0] || '';
    WHITESPACE_REF_AT_RE.lastIndex = at + whitespace.length;
    const reference = WHITESPACE_REF_AT_RE.exec(text)?.[0] || '';
    if (!whitespace && !reference) break;
    at += whitespace.length + reference.length;
  }
  URL_PIECE_RE.lastIndex = at;
  const piece = URL_PIECE_RE.exec(text)?.[0];
  return piece ? { piece, end: at + piece.length, gap: text.slice(from, at) } : null;
}

/** Whether the break between two pieces is a plain space run: the separator a message
 *  writes between its words, not a wrap inside a URL. */
const isSpaceGap = (gap: string): boolean => /^ +$/.test(gap);

/** A version the message writes ("v2.4.1", "2.4.1"). */
const DOTTED_VERSION_RE = /^v?[0-9]+(?:\.[0-9]+){1,3}$/;

/** A number with a unit of the message: a duration, a size, a rate or a measure ("5000ms",
 *  "30s", "2kb", "2h", "25secs", "5days", "60mbps"). It is prose beside a URL and is never a
 *  piece of a credential. The units are named one by one: a bare number is not one ("87" and
 *  "8318" are the possible numeric tail of a cut credential), and neither is any run of letters
 *  after digits — a hexadecimal key ends in pieces such as "12ab" and "89ef" as often as a
 *  message ends in a unit. No unit here is written with hexadecimal letters only, so no such
 *  piece reads as one; that keeps out the day, the bit, the exabit and the decibel ("3d", "10b",
 *  "5eb", "72db"), which a hexadecimal key spells as often ("7d", "3b") — two of those after a
 *  URL withheld already are still taken with it. Every other unit a message writes is named,
 *  long and short ("5days", "2mins", "2hours"): one missing here is swallowed two after a
 *  function word, as "5days" was. A decimal is read by its digits and letters ("1.5s"). */
const NUMBER_WITH_UNIT_RE = new RegExp(`^[0-9]+(?:${[
  // time
  'msecs|msec|secs|sec|mins|min|hrs|hr|wks|wk|yrs|yr|mos|mo|ms|usec|us|nsec|ns|days|day|years|year|weeks|week|hours|hour|minutes|second|seconds|months|month|h|s|w|y',
  // data
  'kb|mb|gb|tb|pb|kib|mib|gib|tib|bps|kbps|mbps|gbps|bytes|byte',
  // rates
  'khz|mhz|ghz|qps|rps|rpm|fps|ppm|hz',
  // lengths, weights and the measures of a page
  'k|m|g|x|px|pt|em|rem|vh|vw|dpi|cm|mm|km|kg|mg|ml|mph|kph',
].join('|')})$`);

/** Whether a URL's path has a credential withheld in it. */
function isWithheldPath(url: string): boolean {
  const split = redactedPath(url);
  return split !== null && split.includes('[redacted]');
}

/** A word the message itself writes: an ordinary word or name ("because", "times", "Cy"),
 *  an acronym or an error name ("HTTP", "ECONNRESET"), a name with a capital inside
 *  ("OAuth"). A broken credential is glued across one only beside a piece of a credential:
 *  apart, a credential's pieces read as words too ("…/reset/FseBNoLM ttrsEaSk"). */
function isMessageWordPiece(piece: string): boolean {
  return isOrdinaryWord(piece) || isMessageWord(piece);
}

/** The short words of a message that a credential is never glued across, whatever follows
 *  them ("…/cb for the Xk3f9Qa7 token"): none is spelled only with hexadecimal letters, so
 *  no piece of a hexadecimal key is among them. */
const FUNCTION_WORDS = new Set('the for was you all but not can her one our out get him his how man new now old see two way who did its let put say she too use off per via yet from with when then than that this they them each into over'.split(' '));

/** A piece of a credential, as the evidence beside a word of the message: a token's piece of
 *  four characters or more — never a number with a unit ("5000ms"), a tag of three ("2fa")
 *  or a word — judged on each run of token characters a piece splits into ("rv1i7m+48"). */
function holdsCredentialPiece(text: string): boolean {
  return text.split(PIECE_CUTS).some((part) => {
    // a number with a unit or a tag ("5000ms", "83", "2fa") and a word are no evidence; a
    // run of six digits or more is a credential's piece, an id of a hexadecimal token
    if (isMessageWordPiece(part)) return false;
    if (/^[0-9]{6,}$/.test(part)) return true;
    if (!part || /^[0-9]+[a-z]{0,4}$/.test(part)) return false;
    // under four characters only with a digit or a capital: "S0", "6F" and "NoJ" are a
    // token's pieces, "to" and "cb" a route's
    if (part.length < 4 && !/[0-9A-Z]/.test(part)) return false;
    return roleOf(part) === 'token' || isStrongPiece(part);
  });
}

/** The most characters the pieces of one credential may add up to and still be joined to
 *  its URL. The bound is on the length of the join, never on a number of pieces: a token
 *  wrapped at every character, or every two, arrives as one piece for each of them
 *  ("…/reset/Ab⏎Cd⏎Ef⏎12⏎Gh⏎Ij⏎Kl⏎Mn⏎Op⏎Qr⏎St⏎Uv"). */
const ASSEMBLE_CHARS = 256;

/** The most characters the rest of a run withheld whole may add up to. */
const WHOLE_RUN_CHARS = 2048;

/** Whether the pieces `glued`, joined to the end of `url`, are withheld by the redactor with
 *  no spelling of them left at the URL's end: the join is a credential's. */
function joinIsWithheld(url: string, glued: string): boolean {
  const split = redactedPath(`${url}${glued}`);
  return split !== null && split.includes('[redacted]') && !split.endsWith(spellAsUrl(glued));
}

/** A piece too short to be judged on its own: of three characters or fewer, or four or
 *  five hexadecimal letters, which pair up as words ("eaaa", "dead", "beef") and are half
 *  of a hexadecimal key. A credential cut at every character, or every two, arrives as
 *  nothing else. */
const coreOf = (piece: string): string => piece.replace(/[^A-Za-z0-9]/g, '');
const judgedByJoin = (core: string): boolean => core.length <= 3 || /^[a-f]{4,5}$/.test(core);

/** Whether the pieces `glued` read as a token on their own, clear of the URL they follow:
 *  joined to the last piece of a route, a short word of the message reads as one ("…-2fa Ok",
 *  "…-15 at 10"), and that is prose, not a credential. */
function readsAsTokenClear(glued: string): boolean {
  const split = redactedPath(`https://example.test/${glued}`);
  return split !== null && split.includes('[redacted]');
}

/** The last run of token characters of a URL's path: the first piece of a credential a text
 *  broke right after it ("…/reset/Ab⏎Cd⏎Ef"), or the last piece of a route ("…-2fa"). */
const lastPathPiece = (url: string): string => {
  const path = url.split(/[?#]/)[0];
  return path.slice(path.lastIndexOf('/') + 1).split(PIECE_SEPARATORS).filter(Boolean).pop() || '';
};

/** Where the pieces after `from` first join to `joined` into a credential the redactor
 *  withholds: the evidence for a run of tiny pieces, where every one of them reads as a
 *  word of the message ("Ab", "Cd", "Ef") or as a number ("12") and only their join reads
 *  as a token. `end` is where that join ends, -1 when no join up to the bound is one, and
 *  `bound` is true when the pieces kept coming past the bound without one. A word a
 *  credential is never glued across, a word longer than the pieces a join may judge, which
 *  never needs the join to be judged, and a URL of its own end the join. */
function recognisedJoin(text: string, joined: string, from: number): { end: number; bound: boolean } {
  let glued = '';
  for (let next = nextUrlPiece(text, from); next; next = nextUrlPiece(text, next.end)) {
    if (URL_PIECE_START_RE.test(next.piece)) break;
    if (FUNCTION_WORDS.has(coreOf(next.piece).toLowerCase())) break;
    if (isMessageWordPiece(next.piece) && !judgedByJoin(coreOf(next.piece))) break;
    if (glued.length + next.piece.length > ASSEMBLE_CHARS) return { end: -1, bound: true };
    glued += next.piece;
    // clear of the route's own last piece: joined to it, a short word of the message reads
    // as a token ("…-2fa Ok", "…-15 at 10"). The pieces must read as one on their own, or
    // have grown into one with the first piece of the credential behind them, which with
    // them makes a token of sixteen characters or more
    if (joinIsWithheld(joined, glued) && (readsAsTokenClear(glued) || lastPathPiece(joined).length + glued.length >= 16)) {
      return { end: next.end, bound: false };
    }
  }
  return { end: -1, bound: false };
}

/** Whether the word of the message at `from` lies INSIDE a credential: pieces of the
 *  credential are glued in front of it and one follows it, or two follow it, and the join of
 *  the URL, the pieces glued and the word with the pieces up to one of the credential's is
 *  withheld by the redactor. Or the word completes a credential itself: pieces of one are
 *  glued in front of a FUNCTION word and the join through the word is withheld
 *  ("…/reset/exR⏎lz3⏎A2b⏎y7u⏎DXV⏎Say⏎CJZ": "Say" is a piece of the nanoid) — but never
 *  once a word of the message has been glued in front of it ("…/reset/syD because IPv6 was
 *  unavailable": "was" is the message's). A word with ONE
 *  piece of a credential beside it and none in front of it is the message's own:
 *  "…/login because IPv6 was unavailable" — "becauseIPv6" joined to the route makes sixteen
 *  characters that read as a token, and the word stays.
 *
 *  A FUNCTION word needs a piece of the credential IN FRONT of it to be crossed, whatever
 *  follows it: the pieces already taken, or the last piece of the URL's own path when that is
 *  spelled like a credential's (`routePieceIsCredential`). Two token-looking words after an
 *  ordinary address are prose: "…/login with IPv6 and IPv4 was unavailable" printed
 *  "…/redacted was unavailable" when the two following pieces were evidence on their own, and
 *  so did "…/signup with IPv6 and IPv4 was unavailable" while a lowercase piece that is no
 *  word ("signup", "graphql", "html") passed for a credential's. The piece is now read by how
 *  it is spelled (`routePieceIsCredential`), not by a capital or a digit in it alone: with only
 *  those counted, a credential of lowercase letters only before a function word printed whole
 *  again, as it does on main. */

/** Route words the test of letter pairs does not read and no list of path words names
 *  ("signup", "graphql", "keys"): the last piece of an ordinary address, never a credential's.
 *  Best effort, as `COMMON_PATH_WORDS` is: a name missing here and from the pairs has its
 *  address withheld behind a function word, which costs the readability of that one message and
 *  never its redaction. */
const ROUTE_WORDS = new Set(
  ('signup graphql graphiql webhooks keys hooks jobs queues flags crypto build nodejs mysql java ruby jetty pubsub grpc wsdl').split(' ').filter(Boolean),
);

/** Whether the last piece of a route stands for a piece of a credential in front of a FUNCTION
 *  word. It does when the piece is spelled as no name a route was given: with a capital beside
 *  lowercase letters ("syD", "eyJ"), with letters beside a digit ("Xk3f9Qa7", "W1U"), or in
 *  lowercase letters only that read as no word ("odvimgcvgn"). It does not when it is a number,
 *  an id of the route ("…/products/123456 with IPv6 and IPv4 was unavailable"), or a name a
 *  route was given: a word by the letter pairs or by the list of path words (both already leave
 *  it out of `holdsCredentialPiece`), the extension of a file ("html", "xlsx"), or one of
 *  `ROUTE_WORDS` ("…/signup", "…/graphql", "…/index.html"): the function word after those is the
 *  message's, whatever token-looking words follow it. A lowercase piece that reads as a word by
 *  the letter pairs, or is shorter than four characters, still passes for the route's own name:
 *  two seeded families of a lowercase first piece and a function word behind it print the whole
 *  token in 183 of 300 and 57 of 300 rows, as at 9894a5e864 (main: 292 and 283). A route word or
 *  a file extension is the route's name even where it is the first piece of a credential:
 *  `…/reset/signup him tWwU6dZGZ KLskgizg because the page was closed` prints the pieces behind
 *  the function word, as on main and at 1febdd4b16 (9894a5e864 withheld them). Nothing tells
 *  that row from `…/signup with IPv6 and IPv4 was unavailable`, an ordinary address. Recorded as
 *  a residual by a test. */
const routePieceIsCredential = (piece: string): boolean =>
  holdsCredentialPiece(piece) && !/^[0-9]+$/.test(piece)
  && (/[A-Z0-9]/.test(piece) || !(FILE_EXTENSIONS.has(piece) || ROUTE_WORDS.has(piece)));

/** An error code a message writes: "HRESULT", "0x80070005" — never a token's piece. */
const ERROR_CODE_RE = /^(?:0x[0-9a-fA-F]+|HRESULT)$/;

function wordInsideCredential(text: string, url: string, glued: string, from: number, before: number, strictBefore: boolean, word: string): boolean {
  if (before && !strictBefore && joinIsWithheld(url, glued)) return true;
  if (FUNCTION_WORDS.has(coreOf(word).toLowerCase()) && !before && !routePieceIsCredential(lastPathPiece(url))) return false;
  let rest = '';
  let after = 0;
  for (let next = nextUrlPiece(text, from); next; next = nextUrlPiece(text, next.end)) {
    if (URL_PIECE_START_RE.test(next.piece)) break;
    if (glued.length + rest.length + next.piece.length > ASSEMBLE_CHARS) break;
    rest += next.piece;
    // an error code of the message ("HRESULT 0x80070005") is no credential's piece: with it
    // counted, "…/how-to-configure-2fa failed with HRESULT 0x80070005" crossed "failed"
    // and redacted an ordinary route, as main never does
    if (holdsCredentialPiece(next.piece) && !ERROR_CODE_RE.test(coreOf(next.piece))) after++;
    if (after && before + after >= 2 && joinIsWithheld(url, `${glued}${rest}`)) return true;
  }
  return false;
}

/** Whether a piece of a credential stands anywhere in the tail after `from`, up to a URL of
 *  its own or the end of the text — the whole span a prose-tail word lets print. A counted
 *  window only moves the leak to the piece past its reach: twelve let the thirteenth print
 *  (review of ebd40fe807: "…because a a … ABC1" printed ABC1 at the thirteenth piece). */
function credentialPieceIsMessageOwn(core: string): boolean {
  // a name written with a number and a number with a unit are the message's own, as
  // everywhere else: counting them took "with IPv6 was unavailable" and "with 5minute
  // 5minute because" with the run
  return NAME_WITH_NUMBER_RE.test(core) || NUMBER_WITH_UNIT_RE.test(core)
    || /^[0-9]+(?:minutes?|hours?|days?|weeks?|months?|years?|seconds?)$/.test(core);
}

/** The answers of `credentialPieceInTail` for one text, by the position asked from. A word
 *  the loop passes over asks again for the whole tail behind it, and a scan from every
 *  word read the tail once per word: 4,000 words of a message took 6.7 seconds on the
 *  synchronous path of the browser loop (review of 521aa4ce). The answer for a piece is
 *  true when the piece is a credential's own and otherwise the answer for the piece after
 *  it, so the tail is read once over all the questions. */
let tailMemo: { text: string; answers: Map<number, boolean> } | null = null;

/** Whether a listed name of the credentials stands in the tail after `from`, with nothing but
 *  filler before it: a function word or a lowercase word of the message, in any number, in any
 *  order, with nothing counted. The stretch ends at the first piece that is neither filler nor
 *  a listed name — a capitalised word, a number with a unit, a token's piece, another URL — and
 *  a name behind that is the message's own. A listed name right behind a withheld one is the
 *  credential's too ("…/StUv with 7zip 2fa": the joined "…/StUvwith7zip2fa" is withheld whole),
 *  and so is one right behind the URL with no filler at all ("…/StUv 7zip because").
 *  Replaces the counted function-word window of 0aaaa0155 / 8952da0f, which printed
 *  "…//9 Umw 2rJ with 1Password" on the direct exit and lowercase "7zip" on both (ticket c9493f91). */
function listedNameInTail(text: string, from: number): boolean {
  if (!nameMemo || nameMemo.text !== text) nameMemo = { text, answers: new Map() };
  const answers = nameMemo.answers;
  const asked: number[] = [];
  let answer = false;
  for (let next = nextUrlPiece(text, from); next; next = nextUrlPiece(text, next.end)) {
    const known = answers.get(next.end - next.piece.length);
    if (known !== undefined) { answer = known; break; }
    if (URL_PIECE_START_RE.test(next.piece)) break;
    const core = coreOf(next.piece);
    if (NAME_WITH_NUMBER_RE.test(core)) { answer = true; break; }
    if (!isTailFiller(next.piece, core)) break;
    asked.push(next.end - next.piece.length);
  }
  for (const at of asked) answers.set(at, answer);
  return answer;
}
let nameMemo: { text: string; answers: Map<number, boolean> } | null = null;

/** A filler piece of a listed name's tail: a function word, or a word of the message written in
 *  lowercase letters only. A lowercase token-shaped piece the word reading takes for a word
 *  ("zxqvwwk" where `isMessageWordPiece` says so) counts as filler too — a known limit, recorded
 *  by a test. A capitalised word, a number with a unit and a token's piece end the stretch. */
function isTailFiller(piece: string, core: string): boolean {
  return FUNCTION_WORDS.has(core.toLowerCase()) || (core === core.toLowerCase() && isMessageWordPiece(piece));
}

function credentialPieceInTail(text: string, from: number): boolean {
  if (!tailMemo || tailMemo.text !== text) tailMemo = { text, answers: new Map() };
  const answers = tailMemo.answers;
  const asked: number[] = []; // the positions read on this call, newest answer last
  let answer = false;
  for (let next = nextUrlPiece(text, from); next; next = nextUrlPiece(text, next.end)) {
    const known = answers.get(next.end - next.piece.length);
    if (known !== undefined) { answer = known; break; }
    if (URL_PIECE_START_RE.test(next.piece)) break;
    const core = coreOf(next.piece);
    // a listed name with only filler before it in the tail is the credential's, by the same
    // rule on the withheld-URL exit and the direct "//9" exit
    if (listedNameInTail(text, next.end - next.piece.length)) { answer = true; break; }
    // a number with a unit stays the message's own
    if (!credentialPieceIsMessageOwn(core) && holdsCredentialPiece(next.piece)
      && !ERROR_CODE_RE.test(core)) { answer = true; break; }
    asked.push(next.end - next.piece.length);
  }
  for (const at of asked) answers.set(at, answer);
  return answer;
}

/** The pieces a text broke a credential into, once enough of them join to the URL for the
 *  redactor to recognise it. The URL pattern stops at a whitespace, and a credential cut
 *  three or more times has no piece long enough to judge on its own
 *  ("…/reset/AbCdEf12⏎GhIj⏎KlMn⏎OpQrStUv"). The pieces after the URL are joined in turn, up
 *  to ASSEMBLE_CHARS of them, and the run is the credential's when the joined URL withholds
 *  it and no spelling of the pieces is left at its end. A word of the message is crossed
 *  only beside a piece of a credential — one already joined in front of it, or the very
 *  next piece — or, for a piece of three characters or fewer, inside the first join of
 *  the pieces that the redactor withholds, which is how a credential cut into pieces that
 *  each read as a word is recognised; or inside a credential, with its pieces glued in front
 *  of the word and one after it, or two after it, and a join through the word that the
 *  redactor withholds ("…/reset/syD⏎YNp⏎gon⏎gt0⏎W75⏎Get⏎qTG": "Get" is a piece of the nanoid
 *  that spells a word of the message — and a FUNCTION word only with a piece of the credential
 *  in front of it, never on two pieces after it alone); a URL of its
 *  own ends the run, so the words after an ordinary address stay ("…/iphone-15 ECONNRESET",
 *  "…/cb 3 times", "…/cb 5000ms because the host …"). Null when no join is a credential:
 *  nothing is taken. A run that keeps coming past the bound while no join of it is one is
 *  returned whole when it holds a token's piece: it is withheld, not printed. */
function assembleBrokenPieces(text: string, url: string, from: number, withheld: boolean): { glued: string; end: number; whole?: boolean; proseTail?: boolean } | null {
  const pieces: { piece: string; end: number }[] = [];
  // beside a URL withheld already the URL itself is no evidence: every word after it would
  // be crossed, and the words of the message must stay ("…/redacted because the page …").
  // The pieces of the credential already joined are the evidence in front of a word
  const segments = url.split('/').filter(Boolean);
  let credentialBefore = !withheld && holdsCredentialPiece(segments[segments.length - 1] || '');
  // beside a URL withheld already every join is withheld, so there the join is no evidence
  const join = withheld ? { end: -1, bound: false } : recognisedJoin(text, url, from);  let glued = '';
  let bound = false;
  let holdsPiece = credentialBefore;
  let credentialPieces = 0; // the pieces glued so far that are a credential's
  let strictGlued = false; // … and whether a word of the message by the strict reading is among them
  let proseTailSeen = false; // the join ended at a long word of the message with only the message behind it
  for (let next = nextUrlPiece(text, from); next; next = nextUrlPiece(text, next.end)) {
    if (URL_PIECE_START_RE.test(next.piece)) break;
    if (glued.length + next.piece.length > ASSEMBLE_CHARS) { bound = true; break; }
    // "//9" behind a piece is the separator-and-digit piece of a token the text broke
    // ("…/reset/Gq4 //9 Umw 2rJ"): no message writes it, so the run is withheld whole even
    // where its join is too short for the redactor to read a credential in it
    if (pieces.length && /^\/\/[0-9.]+$/.test(next.piece)) { bound = true; holdsPiece = true; credentialBefore = true; }
    if (isMessageWordPiece(next.piece)) {
      // a word is crossed with a piece of a credential in front of it, or within the next
      // three pieces — then only a word of three characters or fewer, or one written like a
      // credential's piece: a capital inside it ("wDIoig") or four capitals ("AIJO"). A
      // credential cut small reads as words ("…/reset/Se⏎Tu⏎vul⏎BTGg8Oudm"); "because" never
      // is crossed that way, whatever follows it
      let credentialAfter = false;
      for (let beyond = nextUrlPiece(text, next.end), k = 0; beyond && k < 3 && !credentialAfter; beyond = nextUrlPiece(text, beyond.end), k++) {
        if (URL_PIECE_START_RE.test(beyond.piece)) break;
        if (holdsCredentialPiece(beyond.piece)) credentialAfter = true;
      }
      const core = coreOf(next.piece);
      // a word with pieces of the credential around it is inside the credential, whatever word
      // it spells. A short word of the message with nothing but the message around it is never
      // crossed for what follows it ("…/cb for the Xk3f9Qa7 token")
      const inside = !withheld && wordInsideCredential(text, url, `${glued}${next.piece}`, next.end, credentialPieces, strictGlued, next.piece);
      const small = core.length <= 3 || (/[a-z]/.test(core) && /[A-Z]/.test(core)) || /^[A-Z]{2,4}$/.test(core);
      // beside a URL withheld already the join is withheld whatever is added, so a longer
      // word is crossed only when the piece right after it is a credential's own, of eight
      // characters or more (a signature a text broke after a lowercase piece: "…⏎onkhe⏎7ThDG_8jLP")
      const after = nextUrlPiece(text, next.end);
      const nameTail = withheld && !!after && !URL_PIECE_START_RE.test(after.piece) && NAME_WITH_NUMBER_RE.test(coreOf(after.piece));
      if (FUNCTION_WORDS.has(core.toLowerCase()) && !inside && !nameTail) break;
      const longPiece = !!after && !URL_PIECE_START_RE.test(after.piece)
        && after.piece.replace(/[^A-Za-z0-9]/g, '').length >= 8 && holdsCredentialPiece(after.piece);
      // the run is withheld whole already (a "//9" piece was taken in front of the word): a
      // long strict word of the message with nothing but the message behind it — no piece of a
      // credential anywhere in the tail it lets print, up to a URL of its own or the end of the
      // text — ends the run there, and stays (three let "…because page closed yesterday ABC1"
      // print the piece; twelve let the thirteenth piece print it). Measured 2026-12-12
      // (review of ec45558b58): "…/reset/Gq4 Qz8 //9 Umw 2rJ because page closed" printed
      // "…/reset/redacted page closed". Without the whole-withheld run the word is crossed as
      // before: ending a join there, one the redactor has not read, leaked pieces
      const proseTail = bound && holdsPiece && isMessageWord(next.piece) && core.length > 3 && !FUNCTION_WORDS.has(core.toLowerCase())
        && !(/[a-z]/.test(core) && /[A-Z]/.test(core)) && !credentialPieceInTail(text, next.end);
      if (proseTail) { proseTailSeen = true; break; }
      // a piece too short to be judged alone is the credential's inside the first join of the
      // pieces that the redactor withholds ("…/reset/Ab⏎Cd⏎Ef⏎12⏎Gh⏎Ij⏎Kl⏎Mn"). Beside a
      // URL withheld already every join is withheld, so there the join is no evidence
      const byJoin = !withheld && judgedByJoin(core) && next.end <= join.end;
      if (!credentialBefore && !byJoin && !inside && !(credentialAfter && (small || (withheld && longPiece) || nameTail))) break;
    }
    pieces.push(next);
    glued += next.piece;
    if (isMessageWord(next.piece)) strictGlued = true;
    if (holdsCredentialPiece(next.piece)) { credentialBefore = true; holdsPiece = true; credentialPieces++; }
  }
  let joined = '';
  for (const { piece, end } of pieces) {
    joined += piece;
    // judged as the uncut URL spells it: a "/" of the credential is a path separator there too
    if (joinIsWithheld(url, joined)) return { glued: joined, end };
  }
  // the pieces kept coming past the bound and no join of them is a credential's: a run
  // that holds a token's piece is withheld whole, not printed for what the redactor could
  // not read in it
  if (bound && holdsPiece && pieces.length) return { glued: joined, end: pieces[pieces.length - 1].end, whole: true, proseTail: proseTailSeen || undefined };
  return null;
}

/** Whether a piece of text is an ordinary word or name of the message and not a credential's:
 *  `isWordPiece` reads its letters and digits. A number is neither ("4987588988904660"),
 *  a piece with a digit in it is a token's ("0123456789abcdef"), and so is a run of
 *  hexadecimal letters ("deadbeef"), which pairs up as words all the same.
 *  An acronym ("HTTP"), an error name and a capitalised word ("Call") stand ALONE in a
 *  message: one with the separator of a token hung on it ("KCB_", "hLHC-") is a piece of
 *  the credential that happens to be spelled like one. A word with a hyphen on the end
 *  ("well-", "hau-") is still read by its letters. */
function isOrdinaryWord(text: string): boolean {
  const core = text.replace(/[^A-Za-z0-9]/g, '');
  // a capitalised word ("Call") and a short acronym ("HTTP") are words too: the camelCase
  // reading of isWordPiece asks for two word parts
  const alone = core === text;
  return isWordPiece(core) || (alone && (/^[A-Z][a-z]+$/.test(core) || /^[A-Z]{2,4}$/.test(core)))
    || MESSAGE_ACRONYMS.has(core) || ERRNO_RE.test(core) || MESSAGE_CAMEL.has(core);
}

/** The path of a URL with its credentials redacted, as `safePageLoadUrl` spells it and
 *  without its length bound; null for a URL that is not http(s) or does not parse. */
function redactedPath(url: string): string | null {
  try {
    const parsed = new URL(url.startsWith('//') ? `https:${url}` : url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return redactSecretishPath(parsed.pathname.replace(FORGE_CHARS_RE, ''));
  } catch {
    return null;
  }
}

/** A piece of a route: a word or a name in one case, a number, a version tag or another short
 *  piece ("iphone", "15", "v2", "2fa", "Web", "API"), and never a token's. A piece of
 *  `short` characters or fewer is the route's own. */
const isRoutePiece = (piece: string, short: number): boolean =>
  piece.split(PIECE_SEPARATORS).filter((_, k) => k % 2 === 0)
    .every((part) => part === '' || part.length <= short || isWordPiece(part) || isVersionPiece(part)
      || /^[A-Z][a-z]+$/.test(part) || /^[A-Z]{2,4}$/.test(part));

/** Whether every segment of a URL's path is a route's own ("/blog/iphone-15",
 *  "/how-to-configure-2fa", "/2026/12/10"), so that the path holds no piece of a token. */
function pathIsRoute(url: string, short: number): boolean {
  try {
    const { pathname } = new URL(url.startsWith('//') ? `https:${url}` : url);
    let decoded = pathname;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      // a path with a broken escape is read as it is spelled
    }
    return decoded.split('/').every((segment) => segment === '' || isRoutePiece(segment, short));
  } catch {
    return true;
  }
}

/** A piece that is a URL of its own: a scheme, or protocol-relative with a host after it. A
 *  bare "//" is the separators of a token the text broke ("…/reset/Sy⏎//⏎54⏎lM…=="), not a URL,
 *  and neither is "//9": a host of digits only is a numeric piece of that token, though the
 *  URL grammar reads it as a shorthand address ("…/reset/Gq4 //9 Umw 2rJ"). */
const URL_PIECE_START_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/(?![0-9.]+$)[^\s])/i;

/** The acronyms a message writes in capitals, which stay beside a URL that is withheld. */
const MESSAGE_ACRONYMS = new Set(['HTTP', 'HTTPS', 'URL', 'URI', 'API', 'DNS', 'SSL', 'TLS', 'HTML', 'XML', 'JSON', 'CSS', 'PDF', 'IP', 'ID', 'OK', 'ERR', 'UTC', 'SQL', 'JS', 'TS', 'FTP', 'IO', 'EOF', 'SSH', 'TCP', 'UDP']);

/** The error names a driver writes in capitals ("ECONNRESET", "ETIMEDOUT", "ERR_…"): an
 *  "E" and four capitals or more, or the "ERR_" prefix. A random capitalised tail of a
 *  credential that happens to start with "E" reads as one too — the cost of keeping the
 *  message's own error name. */
const ERRNO_RE = /^(?:E[A-Z]{4,}|ERR_[A-Z_]+)$/;

/** Names a message writes with a capital inside ("OAuth", "JavaScript"): the letter-pair
 *  and camelCase tests read them as tokens, so they are named one by one. */
const MESSAGE_CAMEL = new Set(['OAuth', 'JavaScript', 'TypeScript', 'GitHub', 'WebView', 'MacOS', 'iOS']);

/** The words of a message in lowercase that the test of letter pairs does not read ("if",
 *  "by", "body"), and the one-letter words ("a", "i"): `isWordLike` reads the rest ("because",
 *  "waiting", "and"). */
const MESSAGE_WORDS = new Set(['a', 'i', 'if', 'by', 'few', 'body', 'script', 'tls', 'ms', 'ok', 'above', 'due', 'empty', 'do', 'up', 'go', 'my']);

/** Whether a piece is a word of the message, and so stays beside a URL `url` that is
 *  withheld already: a word in lowercase ("because", "waiting", "and"),
 *  "404"), a capitalised word that reads as one by its letter pairs ("Call", "Timeout"), or
 *  an acronym of the message ("HTTP"). The end of a credential that a text broke is none of
 *  these: "Uv", "Abc" and "QZ" are neither words nor acronyms, "deadbeef" is a key's, and a
 *  number beside a withheld URL is the end of an id ("…/reset/[redacted] 85"): a message
 *  that counts ("3 times") is rarer than a number a text broke off an id. */
function isMessageWord(piece: string): boolean {
  const core = piece.replace(/[^A-Za-z0-9]/g, '');
  if (!/^[A-Za-z]+$/.test(core)) return false;
  if (MESSAGE_ACRONYMS.has(core) || ERRNO_RE.test(core) || MESSAGE_CAMEL.has(core)) return true;
  if (/^[a-z]+$/.test(core)) {
    if (/^[a-f]{4,}$/.test(core)) return false;
    // one letter is a word only as "a" or "i"
    return core.length > 1 ? isWordLike(core) || MESSAGE_WORDS.has(core) : MESSAGE_WORDS.has(core);
  }
  // a capitalised word reads as one by half of its pairs or more: a short random one ("Alzc") by a third
  if (/^[A-Z][a-z]{3,}$/.test(core) && commonPairRatio(core.toLowerCase()) >= 0.5) return true;
  // a capitalised word of two letters ("Ok", "Go", "Up") is one when its lowercase is a word of
  // the message; "Ua" and "Vi" are not, and are a credential's pieces that read like words
  if (/^[A-Z][a-z]$/.test(core)) return MESSAGE_WORDS.has(core.toLowerCase());
  // a three-letter capitalised word ("Cat", "The") stays only when BOTH its pairs are common:
  // "Abc", "Def" and "Qrz" are a credential's end (the a74de54f pins), and one common pair
  // out of two is what a random tail catches by chance
  return /^[A-Z][a-z]{2}$/.test(core) && commonPairRatio(core.toLowerCase()) >= 1;
}

/** Whether an error text that broke a URL continues it with `piece`. The URL pattern stops
 *  at a whitespace, so each piece of a credential the text broke is judged alone, and one
 *  shorter than sixteen characters printed in full beside the reduced URL. Joined to the
 *  URL, the piece is the URL's own exactly when the redactor withholds it.
 *
 *  Beside a URL that is withheld already, only a word of the message stays
 *  (`isMessageWord`): everything else is the end of the credential ("…/reset/AbCd…St Uv").
 *
 *  Before anything is withheld, a piece that reads as an ordinary word, or is a URL of its
 *  own, is the message's beside a route ("…/iphone-15 because …", "…/a1b2 https://…"), and
 *  completes a credential when the URL's path holds a token's piece: apart, both halves of
 *  "…/reset/FseBNoLM ttrsEaSk" read as words. A URL of its own needs a longer piece for
 *  that ("…/reset/X1RDwyzgEH //4URM").
 *
 *  A URL with a query or a fragment takes a piece only when the piece is a credential on its
 *  own: neither is printed, so a piece of them cannot be judged joined, and the next word of
 *  the message must stay ("…/login?next=/home (HTTP 500)"). */
function continuesUrl(url: string, piece: string): boolean {
  // a custom scheme has no path the redactor reads ("myapp:callback/x"): judged as https
  url = url.replace(/^([a-z][a-z0-9+.-]*):(?!\/\/)/, 'https://$1.invalid/');
  const urlOfItsOwn = URL_PIECE_START_RE.test(piece);
  const split = redactedPath(url);
  const withheld = split !== null && split.includes('[redacted]');
  const own = withheld ? isMessageWord(piece) : isOrdinaryWord(piece) || urlOfItsOwn;
  if (/[?#]/.test(url)) {
    if (!own && redactedPath(`https://example.test/${piece}`) === '/[redacted]') return true;
    // a value the text broke mid-token ("?session=AbCdEf12GhIj\nKlMnOpQrStUv"): the second
    // half alone is under the floor, but joined to the value it is the credential. A word
    // of the message after a complete value is kept ("?code=abc 5000ms", "?next=/home
    // (HTTP 500)"): its value is no token's piece, so nothing joins to it.
    if (own) return false;
    const cut = Math.max(url.lastIndexOf('?'), url.lastIndexOf('#'), url.lastIndexOf('&'), url.lastIndexOf('='));
    const value = url.slice(cut + 1);
    if (!value) return false;
    if (isTokenWord(value + piece)) return true;
    // under the floor: a token-shaped value continues a token-shaped piece, the same
    // assembly as a path ("?session=AbCdEf12\nGhIj\nKlMn\nOpQrStUv")
    if (isStrongPiece(value) && isStrongPiece(piece)) return true;
    // a value the text broke into short pieces ("?code=yO89 xRFN 8pO9"): each piece alone is
    // under the floor, joined to the cut value they read as a credential's (ticket eebeef31)
    return value.length < 8 && !own && !/^[0-9]+[a-z]{0,4}$/.test(coreOf(piece))
      && !DOTTED_VERSION_RE.test(coreOf(piece)) && holdsCredentialPiece(`${value}${piece}`);
  }
  const joined = redactedPath(`${url}${piece}`);
  // withheld in the joined URL: no spelling of the piece is left at the URL's end
  if (joined === null || joined.endsWith(spellAsUrl(piece))) return false;
  if (!own) return true;
  return !withheld && !pathIsRoute(url, urlOfItsOwn ? 5 : 3);
}

/** Whether the run of a credential goes on after a word of the message at `from`: a piece
 *  of the token follows it before a URL of its own or a word a credential is never glued
 *  across — one that is no number of the message, or two — or one piece of eight
 *  characters or more. The words between them are the ones a credential cut at every
 *  character or every two reads as ("…⏎a⏎a⏎4⏎2⏎f"). A single number after a word is the
 *  message's own ("HTTP 500", "is 404 Not Found") and stays. A piece that only READS like a
 *  word of the message — a capitalised two-letter piece or a short run of capitals that is no
 *  known acronym ("Ua", "VI", cut from "…UaVIFV87") — is the credential's piece and counts
 *  like a number: two in a row after a word are no prose. A number with a unit is no number
 *  of that kind ("5000ms"): it is the message's own and is passed over, counted on neither side
 *  ("…/redacted at 5000ms 5000ms because" keeps its durations). But a piece that only looks
 *  like a word BETWEEN two of them is the credential's own: the two durations stand for the run
 *  of two, and the whole run goes with the URL, durations included, as on main ("…/redacted at
 *  5000ms Ri 5000ms because" prints "…/redacted at because"). Behind one duration only the piece
 *  is prose, as it is on main ("…/redacted at 5000ms Ri because"). */
function tokenRunContinues(text: string, from: number): boolean {
  let run = 0;
  let previous = ''; // the piece examined before the next one
  for (let next = nextUrlPiece(text, from), k = 0; next && k < 12 && run < 2; next = nextUrlPiece(text, next.end), k++) {
    if (URL_PIECE_START_RE.test(next.piece) || FUNCTION_WORDS.has(coreOf(next.piece).toLowerCase())) return false;
    const unitBefore = NUMBER_WITH_UNIT_RE.test(coreOf(previous));
    previous = next.piece;
    if (isMessageWordPiece(next.piece)) {
      if (isMessageWord(next.piece)) continue;
      // between two numbers with a unit the piece stands for the two of a run
      const after = nextUrlPiece(text, next.end);
      run += unitBefore && !!after && NUMBER_WITH_UNIT_RE.test(coreOf(after.piece)) ? 2 : 1;
      continue;
    }
    if (coreOf(next.piece).length >= 8 && holdsCredentialPiece(next.piece)) return true;
    // a number with a unit is the message's own and decides nothing here — unless a bare
    // number was counted in front of it ("…/redacted at 8318 30s because"), which is the
    // tail of a credential as often as the count of a message: the unit-number completes the
    // run of two, as it does behind a function word (`loosePiecesFollow`)
    if (NUMBER_WITH_UNIT_RE.test(coreOf(next.piece))) {
      if (run >= 1) run++;
      continue;
    }
    // a number or a version is the message's own; any other piece is a token's
    if (!/^[0-9]+[a-z]{0,4}$/.test(coreOf(next.piece)) && !DOTTED_VERSION_RE.test(coreOf(next.piece))) return true;
    run++;
  }
  return run >= 2;
}

/** A piece that only LOOKS like a word of the message: read as one by the wide test
 *  (`isMessageWordPiece`) and by neither of its strict ones — a capitalised piece of two or
 *  three letters that is no word ("Ua", "Ri", "IFV"). It is the end of a credential that a
 *  text broke, spelled like a word. */
const looksLikeWord = (piece: string): boolean => isMessageWordPiece(piece) && !isMessageWord(piece);

/** Whether the piece right after `from` only looks like a word of the message ("Ri", "Ua"):
 *  behind a word that was passed over after a URL withheld already, it is the credential's own. */
const looksLikeWordFollows = (text: string, from: number): boolean => {
  const next = nextUrlPiece(text, from);
  return !!next && !URL_PIECE_START_RE.test(next.piece) && looksLikeWord(next.piece);
};

/** Whether two pieces that only READ like parts of a message — a number, a version, or a
 *  capitalised piece that is no word by the strict test ("IFV", "Ua") — follow a FUNCTION
 *  word of the message at `from`, the pieces of a credential between them passed over. A
 *  credential cut into pieces of three spells "for" as one of its pieces
 *  ("…⏎W1U⏎for⏎UaV⏎IFV⏎87"). One word-like piece after the word is the message's own, and so is a
 *  piece that is no word followed by the words of the message ("…/redacted with IPv6 was
 *  unavailable"): the function word stays and ends the run, whatever that piece is. A number
 *  with a unit is no piece of a credential ("…/redacted with 5000ms 5000ms because"): the two
 *  durations are prose and the function word stays.
 *
 *  A piece spelled like a number with a unit can be a CREDENTIAL's piece ("07y", "30s", cut
 *  from a token; a hexadecimal or a base64 value spells digits beside the letters named as
 *  units). When one loose piece is counted already, such a piece stands for the second of the
 *  run: the first unit after the function word never counts, so the durations of the message
 *  ("…/redacted with 5000ms 5000ms because") stay as before, and neither does a unit behind
 *  a loose piece that stands behind a unit itself ("…/redacted at 5000ms Ri 5000ms because",
 *  where "Ri" is the credential's and the durations are the message's). Measured 2026-12-11 (independent
 *  review of 4ac7ce07): "…⏎MjM⏎his⏎0NT⏎Y3O⏎Dkw⏎In0⏎.1g⏎…" printed eleven pieces of the
 *  token behind "his" because no piece counted after "Dkw" within the twelve examined.
 *
 *  Three pieces in a row after the function word that are no word of the message at all, no
 *  number and no version ("…⏎30s⏎our⏎.eB⏎gxc⏎lbz⏎maD⏎…") are a credential's too: the words of
 *  a message are read as words, and its acronyms come one or two between its own words. */

/** Whether a piece of a credential stands behind a word of the message. `loosePiecesFollow` asks
 *  for a run of two or three; a piece of mixed letters and digits ("Vq7", "Xk9", "2rJ", "1abc")
 *  is a credential's on its own, for no word of a message is spelled so except a number with
 *  a unit ("5000ms", "5minute") and a name written with a number ("IPv6", "TLS1", "2FA"; listed in
 *  `NAME_WITH_NUMBER_RE`, for the shape alone does not tell a name from a token's piece). Measured
 *  2026-12-12 (reviews of de0a278f and f0d485e39c): "…//9 Umw 2rJ the Vq7 Xk9 because" printed
 *  "the Vq7 Xk9", and "…2rJ the 2rJ because" printed "the 2rJ", tails shorter than the run asks. */
/** A name of the message written with a number, whatever its case ("IPv6", "TLS1", "2FA", "3D",
 *  "1Password", "7zip"): no piece of a credential. The shape alone does not tell one — "ABC1",
 *  "ABc1", "QZa8" and "ABcdef1234567890" are spelled the same way and are a token's — so the
 *  names are listed. Measured 2026-12-12 (review of ec45558b58): a rule by shape let
 *  "…//9 Umw 2rJ with ABcdef1234567890 because" print the piece. A name missing here is read
 *  as the credential's: withheld, never printed. */
const NAME_WITH_NUMBER_RE = /^(?:ipv[456]|tls[123]|ssl[23]|http[23]|sha1|sha256|sha512|md5|aes128|aes256|utf8|utf16|base64|2fa|3d|1password|7zip|mp[34]|gpt4|oauth2|h264)$/i;

function credentialPieceFollows(text: string, from: number): boolean {
  const next = nextUrlPiece(text, from);
  if (next && !URL_PIECE_START_RE.test(next.piece)) {
    const core = coreOf(next.piece);
    const nameWithNumber = NAME_WITH_NUMBER_RE.test(core);
    if (/[A-Za-z]/.test(core) && /[0-9]/.test(core) && !NUMBER_WITH_UNIT_RE.test(core)
      && !/^[0-9]+(?:minutes?|hours?|days?|weeks?|months?|years?|seconds?)$/.test(core) && !nameWithNumber) return true;
  }
  return loosePiecesFollow(text, from);
}

function loosePiecesFollow(text: string, from: number): boolean {
  let run = 0;
  let stray = 0; // pieces in a row that are no word of the message, no number and no version
  let unitBefore = false; // the piece examined before the next one was a number with a unit
  let looseBehindUnit = false; // a loose piece was counted right behind such a number
  for (let next = nextUrlPiece(text, from), k = 0; next && k < 12 && run < 2; next = nextUrlPiece(text, next.end), k++) {
    if (URL_PIECE_START_RE.test(next.piece) || FUNCTION_WORDS.has(coreOf(next.piece).toLowerCase())) return false;
    // a unit-number piece is the credential's when a loose piece was counted before it
    if (NUMBER_WITH_UNIT_RE.test(coreOf(next.piece))) {
      unitBefore = true;
      if (run >= 1 && !looseBehindUnit) run++;
      continue;
    }
    if (isMessageWordPiece(next.piece)) stray = 0;
    else if (!/^[0-9]+[a-z]{0,4}$/.test(coreOf(next.piece)) && !DOTTED_VERSION_RE.test(coreOf(next.piece)) && ++stray >= 3) return true;
    const unit = unitBefore;
    unitBefore = false;
    if (unit && (/^[0-9]+[a-z]{0,4}$/.test(coreOf(next.piece)) || DOTTED_VERSION_RE.test(coreOf(next.piece))
      || (isMessageWordPiece(next.piece) && !isMessageWord(next.piece)))) looseBehindUnit = true;
    // a bare number or a loose piece counts; a strict word is passed over; any other piece is a
    // token's and is consumed after the word, so it decides nothing here
    if (/^[0-9]+[a-z]{0,4}$/.test(coreOf(next.piece)) || DOTTED_VERSION_RE.test(coreOf(next.piece))
      || (isMessageWordPiece(next.piece) && !isMessageWord(next.piece))) run++;
  }
  return run >= 2;
}

/** `url` with every piece the text breaks it with appended, and where the URL ends.
 *  A piece that does not continue the URL alone may be the first of a credential the text
 *  broke three or more times: `assembleBrokenPieces` joins what follows until the
 *  credential is recognised, and nothing is taken when no join is one. A word of the
 *  message beside a URL withheld already stays, and is returned in `kept`: the pieces of
 *  the credential after it are still taken ("…⏎a⏎3⏎3⏎7"), so the word is passed over
 *  instead of ending the run and printing the rest of it. A function word is passed over only
 *  when a piece of a credential follows it on its own (`credentialPieceFollows`) or two pieces
 *  that only read like parts of a message do (`loosePiecesFollow`).
 *  It is printed again only when it
 *  reads as a word of the message by the strict test (`isMessageWord`) and ends as a word
 *  does: a piece that merely looks like a capitalised word or an acronym ("Ua", "VI"), or
 *  one that carries the separator of a token on its end ("hau-"), is the credential's own
 *  and goes with it, unprinted. A word that reads as one stays even when it is the
 *  credential's ("…/reset/redacted or because …": "or" is cut from "…UforUaVIFV87").
 *
 * WHAT STILL PRINTS (measured 2026-12-11: the seeded sweep of the test file shows eight
 * characters in 0 of its 5,040 shapes, though one or two word-like pieces can stay beside a
 * redaction — six characters of a token at most in that sweep). In a wider sweep — nine
 * families, cuts of one to eight and six to thirty-five pieces, 16,074 shapes — a whole token
 * still prints in 36 shapes, all of lowercase LETTERS ONLY: cut into pieces of three, four,
 * six, seven or eight, or at random into six to twenty-six pieces, every piece reads as a
 * word, and no reading of the pieces tells them from prose. Four tails of eight to
 *  twenty characters remain there too: a padded base64 value in pieces of eight, a JWT in
 *  pieces of six and in thirty-three, and a mixed-case value in ten pieces. A bare number
 *  after a word that stays is taken with it (`continuesUrl`); a number with a unit is the
 *  message's own and stays.
 *
 * PROSE, measured against main at 6cd4de84fd with a corpus of 40 addresses × 45 tails (1,800
 * rows; the last fourteen addresses are ordinary routes whose last piece is no word and the
 * last six tails carry the units of the independent review of 9894a5e864): 16 rows differ — 4
 * that are intended (the word "Ok" is kept after a URL withheld already) and 12
 * that are over-redacted behind an address whose own last piece is spelled like a credential's
 * under sixteen
 * characters ("…/reset/syD with TLS1 and SSL2 was unavailable" prints "…/reset/redacted was
 * unavailable"; main prints the row unchanged). The same corpus differed in 76 rows at
 * 9894a5e864, and its 26 × 39 part in 93 rows before the rule on function words. */
/** The run behind the separator-and-digit piece of a token a text broke, taken with the URL
 *  whole: the pieces after a credential withheld whole go the same way. A word inside the run is
 *  not its end by itself: the pieces behind it are still the credential's when a run of them, or
 *  a piece that only looks like a word, follows it ("…//9 Umw 2rJ his Qz8 AbCd Ef12 because"),
 *  and the word goes with them. Only a word with the message behind it ends the run. The bounded
 *  readings see twelve pieces, so the whole tail is scanned too (review of c6871591f3: "…//9 Umw
 *  2rJ because a a … ABC1" printed ABC1 at the thirteenth piece), and a listed name behind a
 *  function word is the credential's by the tail rule (review of 0aaaa0155). */
function brokenTokenRun(text: string, joined: string, end: number, kept: string[]): { url: string; end: number; whole?: boolean; kept: string[] } {
  for (let rest = nextUrlPiece(text, end); rest && joined.length < WHOLE_RUN_CHARS; rest = nextUrlPiece(text, end)) {
    if (FUNCTION_WORDS.has(coreOf(rest.piece).toLowerCase())) {
      if (!credentialPieceFollows(text, rest.end) && !credentialPieceInTail(text, rest.end)) break;
    } else if (isMessageWord(rest.piece) && !/[-_]$/.test(rest.piece)) {
      if (!tokenRunContinues(text, rest.end) && !looksLikeWordFollows(text, rest.end)
        && !credentialPieceInTail(text, rest.end)) break;
    } else if (URL_PIECE_START_RE.test(rest.piece)) break;
    joined += rest.piece;
    end = rest.end;
  }
  return { url: joined, end, whole: true, kept };
}

function glueUrlPieces(text: string, url: string, from: number): { url: string; end: number; whole?: boolean; kept: string[] } {
  let joined = url;
  let end = from;
  const kept: string[] = [];
  for (let next = nextUrlPiece(text, from); next; next = nextUrlPiece(text, end)) {
    // a version the message writes after a withheld URL ("v2.4.1", "2.4.1"): it carries
    // dots, which no credential tail does (the a74de54f sweep cuts base64/hex/JWT/nanoid
    // tails, all dot-free), so it is prose and stays. A bare number or a year is NOT kept:
    // it is indistinguishable from a cut credential's numeric tail ("…/reset/<cut> 8318"),
    // which the security sweep pins as consumed — security wins over the prose readability.
    // For the same reason the numbers after a word that stays are consumed too: "…/reset/
    // redacted at 10 20 30" prints "…/reset/redacted at". "at" may itself be a piece of the
    // credential ("…⏎or⏎Ua⏎VI⏎FV⏎87") and the numbers its tail, and no reading of the pieces
    // tells one from the other; the count of a message is the rarer text.
    if (isSpaceGap(next.gap) && DOTTED_VERSION_RE.test(next.piece) && isWithheldPath(joined)) break;
    if (continuesUrl(joined, next.piece)) {
      joined += next.piece;
      end = next.end;
      continue;
    }
    // the pieces of a credential the text broke into three or more: joined until the
    // redactor recognises it. Beside a URL withheld already only a piece of a credential
    // beside the word lets it be crossed, so the words of the message stay.
    if (/[?#]/.test(joined)) {
      // ticket eebeef31: a value the text broke into short pieces after its first one
      // ("?code=Z7k zTJ2 uVr"): taken until the message's own word or number
      let took = 0;
      for (let tail: { piece: string; end: number; gap: string } | null = next; tail && took < 6; tail = nextUrlPiece(text, end), took++) {
        const word = coreOf(tail.piece);
        // ticket eebeef31: a quote or an angle bracket is where the URL ended, never a piece of it
        if (/^["'<>]/.test(tail.piece)) break;
        if (URL_PIECE_START_RE.test(tail.piece) || FUNCTION_WORDS.has(word.toLowerCase())) break;
        if (/^[0-9]+[a-z]{0,4}$/.test(word) || DOTTED_VERSION_RE.test(word)) break;
        if (coreOf(tail.piece) !== tail.piece || !/^[\w'~+=&%.-]+$/.test(word)) break;
        // the message's own word ("HTTP", "Timeout", "ECONNRESET") stays; a piece carrying both a
        // digit and a letter ("zTJ2", "8pO9") is the credential's
        if (!/(?=.*[0-9])(?=.*[A-Za-z])/.test(word) && (isMessageWord(tail.piece) || isOrdinaryWord(tail.piece))) break;
        joined += tail.piece;
        end = tail.end;
      }
      // nothing of the tail was the credential's: the words are the message's own and are
      // read on below as on main ("…/reset/redacted at 5000ms because")
      if (took > 0) break;
    }
    // the separator-and-digit piece of a token the text broke ("…/reset/Gq4 //9 Umw 2rJ"): no
    // message writes "//9" right behind an address, whatever its last piece ("Gq4", "Gq",
    // "v2", "abc"), and left alone the URL
    // grammar reads it as a shorthand address and prints the pieces around it. The run goes
    // with the URL, whole, as the pieces after a credential withheld whole do
    if (/^\/\/[0-9.]+$/.test(next.piece)) {
      joined += next.piece;
      end = next.end;
      return brokenTokenRun(text, joined, end, kept);
    }
    // the same piece with no path in front of it ("https://host//9 Umw 2rJ …"): the URL pattern
    // reads it as the address's own path, and the row reaches the direct exit only when a
    // credential's piece or listed name stands behind it. Left to the join below, the run stopped at a
    // lowercase listed name — a word by that reading — before the tail rule was asked
    // (conductor probe of ba841348: "…//9 Umw 2rJ his 7zip because page closed" printed whole)
    if (/\/\/[0-9.]+$/.test(joined) && credentialPieceInTail(text, end)) {
      return brokenTokenRun(text, joined, end, kept);
    }
    const assembled = assembleBrokenPieces(text, joined, end, isWithheldPath(joined));
    if (!assembled) {
      // a word of the message after a URL withheld already is passed over: the pieces of
      // the credential after it are still the URL's own, whatever the word between them.
      // The bounded readings (`tokenRunContinues`, `credentialPieceFollows`) see twelve
      // pieces; a credential piece farther back than their reach is still the run's, so
      // the whole tail is scanned before the word is let end it (review of ebd40fe807:
      // "…because a a … ABC1" printed ABC1 at the thirteenth piece once the join had
      // withheld mid-run and the bounded readings no longer saw it)
      const behindFunctionWord = FUNCTION_WORDS.has(coreOf(next.piece).toLowerCase());
      const pieceInTail = credentialPieceInTail(text, next.end);
      // a listed name of the credential's tail a word or more behind the function word
      // (review of 7d317d44b3: "…/redacted with a 1Password"): the word goes with the tail
      const listedNameTail = isTailFiller(next.piece, coreOf(next.piece))
        && listedNameInTail(text, next.end);
      if (isWithheldPath(joined) && isMessageWordPiece(next.piece)
        && (listedNameTail || pieceInTail
          || (behindFunctionWord ? credentialPieceFollows(text, next.end)
            : tokenRunContinues(text, next.end) || looksLikeWordFollows(text, next.end)))) {
        // printed again only as a word of the message is read strictly, and spelled as a
        // word ends: a piece that only looks like one ("Ua", "VI"), or carries a token's
        // separator on its end ("hau-"), is the credential's and is not printed — nor is
        // the function word of a listed name's tail
        if (!listedNameTail && isMessageWord(next.piece) && !/[-_]$/.test(next.piece)) kept.push(next.piece);
        // a piece that only looks like a word right behind the word ("Ri", "Ua") is not taken
        // here: the next turn takes it with the URL (`continuesUrl`), a piece that is no strict
        // word after a URL withheld already being the URL's own — a line that took it at once
        // changed no output (2,464 rows compared, none differed) and was removed
        end = next.end;
        continue;
      }
      break;
    }
    joined += assembled.glued;
    end = assembled.end;
    if (!assembled.whole) continue;
    // withheld whole: the rest of the run goes with it, up to a URL of its own or a word of
    // the message, which a credential is never glued across
    for (let rest = nextUrlPiece(text, end); rest && joined.length < WHOLE_RUN_CHARS; rest = nextUrlPiece(text, end)) {
      if (URL_PIECE_START_RE.test(rest.piece) || FUNCTION_WORDS.has(coreOf(rest.piece).toLowerCase())) break;
      // a word of the message the join ended at is the message's own and is printed
      if (assembled.proseTail && isMessageWord(rest.piece)) break;
      joined += rest.piece;
      end = rest.end;
    }
    return { url: joined, end, whole: true, kept };
  }
  return { url: joined, end, kept };
}

/** The URL an error text names, from what `URL_IN_TEXT_RE` matched at `start`. A line
 *  wrap, a tab or a character reference to a whitespace can fall inside the URL; the pieces
 *  after it are the URL's own while `continuesUrl` takes them. */
function joinBrokenUrl(text: string, start: number, head: string): { url: string; end: number; whole?: boolean; kept: string[] } {
  const reference = head.match(WHITESPACE_REF_IN_RE);
  if (!reference || reference.index === undefined) return glueUrlPieces(text, head, start + head.length);
  // the pattern does not stop at a character reference ("…/AbCdEf12GhIj&#10;KlMn…"): the
  // URL's first piece ends at it. When the next piece is not the URL's own, the match stands.
  const url = head.slice(0, reference.index);
  const joined = glueUrlPieces(text, url, start + reference.index);
  return joined.url === url ? { url: head, end: start + head.length, kept: [] } : joined;
}

/** A URL whose path is withheld whole: the join of a run of pieces kept coming past its
 *  bound while the redactor read no credential in it, and the run held a token's piece.
 *  Scheme and host only, as `safePageLoadUrl` spells them; '' for what it would not print. */
function withheldWhole(url: string): string {
  try {
    const parsed = new URL(url.startsWith('//') ? `https:${url}` : url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.protocol}//${parsed.host.replace(FORGE_CHARS_RE, '')}/[redacted]`;
  } catch {
    return '';
  }
}

/** Words a driver's message writes right after a quoted URL with a query ("…", waiting until
 *  …"). Only these end an ordinary quoted address in the broken-tail rule (review round 13,
 *  main product line); anything else after the quote is read as a credential's second half. */
const MESSAGE_WORDS_AFTER_URL = new Set('waiting until then and or at in on to of for from with after before but while when please retry try failed failure error timeout timed out'.split(' '));

/** A quote or an angle bracket right after a URL, with a non-space run right after it —
 *  or a second delimiter in that run ("?code=OAUTH\"<SECRET>"), or a space and one word
 *  ("?code=OAUTH\" SECRET"): the credential was written with a quote of its own and broke. */
const BROKEN_TAIL_AT_RE = /["'<>](?:[^\s"'<>]*["'<>])?[^\s"'<>]+["'<>]*/y;
/** A space and one word after a double quote that ended a URL. */
const BROKEN_TAIL_SPACE_AT_RE = /\s+[^\s"'<>]+/y;

/** A URL ALREADY in its withheld form: scheme, host and a path whose last segment is the
 *  redactor's own marker ("…/reset/redacted"), with no query or fragment. Its neighbours are
 *  never joined to it again; an unreduced path ("…/reset/AbCdEf12GhIj") is never this. */
function withheldAlready(match: string): boolean {
  const bare = match.replace(/["'.,;:!?)]+$/, '');
  return /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#\s]+(?:\/[^/?#\s]+)*\/(?:\[redacted\]|redacted)$/i.test(bare) && safePageLoadUrl(bare) === bare;
}

/** Every URL in an error text, reduced: the common step of `reduceErrorText` and
 *  `safeLoadError` under the given pattern. */
function reduceUrlsIn(text: string, pattern: RegExp, repass = false): string {
  let out = '';
  let copied = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    // a URL ALREADY in its reduced form ("…/reset/redacted at 5000ms because", as an earlier
    // pass or the driver's own message prints it) is left as it is: joining its neighbours
    // again read the message's words as the URL's own (main's c9493f91 follow-up R2)
    // in a second pass an address the first pass already left in its reduced form (query or
    // fragment collapsed, path withheld or ordinary) is final
    const already = withheldAlready(match[0]) || (repass && isReducedPageUrl(match[0].replace(/["'.,;:!?)]+$/, '')));
    const { url, end, whole, kept } = already
      ? { url: match[0], end: match.index + match[0].length, whole: false, kept: [] as string[] }
      : joinBrokenUrl(text, match.index, match[0]);
    // protocol-relative ("//user:pw@host/path?code=…") is reduced as https
    const reduced = whole ? withheldWhole(url) : safePageLoadUrl(url.startsWith('//') ? `https:${url}` : url);
    out += `${text.slice(copied, match.index)}${reduced || '(url)'}${kept.length ? ` ${kept.join(' ')}` : ''}`;
    copied = end;
    pattern.lastIndex = end;
    // The broken-tail rules below are for a credential a text broke off a URL's query or
    // fragment ("?code=OAUTH\"SECRET"). An ordinary driver message quotes a plain address
    // ("navigating to \"https://example.test/docs\", waiting until …") and its closing quote
    // and the next word are the message's own (review round 10, main product line).
    if (!/[?#]/.test(url)) continue;
    // a URL the text broke at a quote or an angle bracket ("?code=OAUTH\"SECRET", "?code=<SECRET"):
    // the delimiter ended the URL and the credential's second half follows it with no space
    // Review round 13 (main product line): a closing quote followed by MESSAGE punctuation and one of
    // the driver's own words ("…/docs?id=123\", waiting until …") ends an ordinary quoted
    // address — the words after it are the message's, not a credential's broken second half.
    // FAIL CLOSED: the whole next word must be one of MESSAGE_WORDS_AFTER_URL, letter for
    // letter. A word outside the list is swallowed with the URL whatever it looks like: a
    // second half can begin with lower-case letters ("\", abCdEf12GhIj", "\", opensesame"),
    // so "looks like a word" is not a test. A second half glued to the quote
    // ("?code=OAUTH\"SECRET\"") is taken below as before.
    if (text[end] === '"') {
      const rest = text.slice(end + 1, end + 64);
      const punct = rest.charAt(0);
      const wordStart = punct === ')' || punct === ']' || punct === '.' || punct === ',' || punct === ';' || punct === ':' || punct === '!' || punct === '?'
        ? rest.slice(1).search(/[^ \t\n]/) + 1
        : -1;
      let word = '';
      for (let k = wordStart; k >= 0 && k < rest.length; k++) {
        const c = rest.charAt(k);
        if (!/[A-Za-z]/.test(c)) {
          // the word runs on past its letters ("waiting-SECRETTOKEN123"): the listed part is
          // only a credential's prefix, so it is not a message word (HIGH finding at 3beac5f8)
          if (c && !/[ \t\n]/.test(c)) word = '';
          break;
        }
        word += c;
      }
      if (word && MESSAGE_WORDS_AFTER_URL.has(word.toLowerCase())) continue;
    }
    BROKEN_TAIL_AT_RE.lastIndex = end;
    const at = BROKEN_TAIL_AT_RE.exec(text);
    if (at) {
      copied = end + at[0].length;
      out += '(url)';
      pattern.lastIndex = copied;
    }
    // the same with a space inside the break ("?code=OAUTH\" SECRET"): only a double quote
    // reads as the credential's own; an apostrophe is the message's
    if (at || text[end] === '"') {
      if (!at) {
        // the quote ends the URL itself; its closing words are the credential's
        copied = end + 1;
        out += '"';
        pattern.lastIndex = copied;
      }
      BROKEN_TAIL_SPACE_AT_RE.lastIndex = copied;
      const space = BROKEN_TAIL_SPACE_AT_RE.exec(text);
      if (space) {
        copied += space[0].length;
        out += ' (url)';
        pattern.lastIndex = copied;
      }
    }
  }
  // a URL the text broke right after an apostrophe ("?code=OAUTH' 9f8B-SECRET-7Q"): the quote
  // ended the URL and the credential's second half is the next word
  return tidyUrlRemainders(`${out}${text.slice(copied)}`.replace(/((?:\(url\)|[?#]…)\s*)'\s+[^\s]+/g, '$1(url)'));
}

/** The invariant of a reduced error text (ticket eebeef31): no http(s) URL is left in it
 *  unreduced: one the piece-gluing left behind is reduced where it stands. */
function tidyUrlRemainders(text: string): string {
  const bare = text.replace(/(?:https?:)?\/\/[^\s"'<>]+/g, (m) => {
    // a ")" that closes a "(" of the address itself ("…/wiki/Digby(2026)") is the URL's own
    let trimmed = m.replace(/['".,;:!?)]+$/, '');
    if (/\)$/.test(m) && (trimmed.match(/\(/g) || []).length > (trimmed.match(/\)/g) || []).length) trimmed += ')';
    return safePageLoadUrl(trimmed) || '(url)';
  });
  return bare;
}

/** An error's text with every URL in it reduced — otherwise as it is (ticket eebeef31).
 *  For the surfaces that show a driver error as it was: the model's tool result, the
 *  observation preview, the sidebar fault line, the takeover note. */
export function reduceErrorText(raw: unknown): string {
  return withholdResidualTokens(reduceUrlsIn(String(raw ?? ''), URL_IN_TEXT_STRICT_RE));
}

/** Fail closed on what the pattern could not take whole: a userinfo-shaped "x@host.tld"
 *  (an email reads the same and is withheld too), a bare "?k=v" a URL lost its prefix to,
 *  an opaque custom-scheme value. */
function withholdResidualTokens(text: string): string {
  return text.replace(/\S+/g, (token) => (isReducedPageUrl(token) ? token : isResidualUrlToken(token) ? '(url)' : token));
}

/** A token that is an http(s) URL ALREADY in its reduced form — `safePageLoadUrl` returns
 *  it unchanged (trailing message punctuation and a collapsed "?…" / "#…" tail aside):
 *  the page's own handle route ("https://example.test/users/@alice.brown") is not a URL
 *  remainder, whatever an "@host" inside it looks like (review round 13, main product line). A URL
 *  that still carries userinfo, a query or a path the reducer would change does not
 *  qualify and is read as a residual below. */
function isReducedPageUrl(token: string): boolean {
  if (!/^https?:\/\/[^\s/]/i.test(token)) return false;
  const bare = token.replace(/[?#]…$/, '').replace(/["'.,;:!?)]+$/, '');
  return safePageLoadUrl(bare) === bare;
}

/** A custom-scheme URL written whole in a text ("myapp:OAUTH-SECRET",
 *  "myapp:abcdefghijklmnop", "myapp:12345678901"): the pattern takes it when its value is
 *  shaped like a credential, and this is the fail-closed second read. A whole word of 12+
 *  lowercase letters or a number of 8+ digits is a value, never a label; after a scheme
 *  naming an error ("TypeError") only the long forms count, so "TypeError:INVALID-STATE"
 *  and "Warning:AUTH-FAILED" stay diagnostic words. */
function isOpaqueCredentialToken(token: string): boolean {
  // not a Chromium error code ("net::ERR_FAILED"), whose value opens with its own colon
  const m = /^(?:[?&]?[\w.-]+=)?([a-z][a-z0-9+.-]*):(?!\/\/)(?!:)(\S+)$/i.exec(token);
  if (!m) return false;
  const [, scheme, value] = m;
  const bare = value.replace(/[.,;:!?)\]]+$/, '');
  if (/(?:error|exception|warning|fatal|uncaught|notice)$/i.test(scheme)) return /(?<![a-z0-9])[a-z]{20,}(?![a-z0-9])/.test(bare) || /(?<!\d)\d{12,}(?!\d)/.test(bare);
  return /(?<!\d)\d{8,}(?!\d)/.test(bare) || isCredentialShaped(bare) || /(?<![a-z0-9])[a-z]{12,}(?![a-z0-9])/.test(bare) || /(?<![A-Z])[A-Z]{12,}(?![A-Z])/.test(bare);
}

/** An observed page URL for every surface that shows one: scheme + host + path without
 *  userinfo, query or fragment; a non-http(s) page (an app's callback) reduced as a URL in
 *  text, so its value never prints. Reduced once where the observation enters the agent
 *  (ticket eebeef31). */
export function reduceObsUrl(raw: string | null | undefined): string {
  return safePageLoadUrl(raw, true) || reduceErrorText(String(raw ?? '')) || '(url)';
}

/** An observation or a live frame with every URL in it reduced: the page URL, the tabs'
 *  and the links'. */
export function reduceObsUrls<T extends { url?: string; tabs?: Array<{ url?: string }>; links?: Array<{ href?: string }> } | null | undefined>(obs: T): T {
  if (!obs || typeof obs !== 'object') return obs;
  const source = obs as { url?: string; tabs?: Array<{ url?: string }>; links?: Array<{ href?: string }> };
  return {
    ...source,
    ...(source.url !== undefined ? { url: reduceObsUrl(obs.url) } : {}),
    ...(source.tabs ? { tabs: source.tabs.map((t) => (t?.url === undefined ? t : { ...t, url: reduceObsUrl(t.url) })) } : {}),
    ...(source.links ? { links: source.links.map((l) => (l?.href === undefined ? l : { ...l, href: reduceObsUrl(l.href) })) } : {}),
  } as T;
}

/** A link the model may follow although its href is reduced for every surface (review round
 *  10, main product line): the whole URL is held in THIS process behind an opaque reference
 *  ("link:<random>"), which `navigate { url: "link:…" }` resolves through `resolveLinkRef`
 *  just before the driver runs the action. Review round 11 (main product line): the reference is a
 *  128-bit random value (never a sequential number another run could name) and is resolvable
 *  ONLY by the run scope that created it — a reference from another user's run resolves to ''. */
const LINK_REF_RE = /^link:([0-9a-f]{32})$/;
const linkRefs = new Map<string, { href: string; at: number; scope: string }>();
const LINK_REFS_MAX = 500;
const LINK_REF_TTL_MS = 30 * 60 * 1000;

function newLinkRefToken(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let token = '';
  for (const b of bytes) token += b.toString(16).padStart(2, '0');
  return token;
}

function pruneLinkRefs(now: number): void {
  if (linkRefs.size < LINK_REFS_MAX) return;
  for (const [key, value] of linkRefs) {
    if (now - value.at > LINK_REF_TTL_MS || linkRefs.size >= LINK_REFS_MAX) linkRefs.delete(key);
  }
}

/** An observation with a `nav` reference on every link that has an href (the model-facing
 *  copy only — a frame that is only displayed gets none). `scope` names the run the
 *  reference belongs to; with none, no reference is made (fail closed). A link that already
 *  carries a reference resolvable by this scope keeps it: the hosted service's answer is
 *  referenced where it enters the agent (session-browser-client.ts) and is not referenced
 *  again from its reduced href (review round 11, main product line). */
export function withLinkRefs<T extends { links?: Array<{ href?: string; nav?: string }> } | null | undefined>(obs: T, scope?: string | null): T {
  if (!obs || typeof obs !== 'object' || !obs.links?.length || !scope) return obs;
  const now = Date.now();
  pruneLinkRefs(now);
  return {
    ...obs,
    links: obs.links.map((l) => {
      if (!l?.href) return l;
      if (l.nav && resolveLinkRef(l.nav, scope)) return l;
      let token = '';
      do token = newLinkRefToken(); while (linkRefs.has(token));
      linkRefs.set(token, { href: l.href, at: now, scope });
      return { ...l, nav: `link:${token}` };
    }),
  } as T;
}

/** The whole URL behind a "link:…" reference of THIS run scope, or '' when there is none,
 *  it belongs to another scope, or it has expired. */
export function resolveLinkRef(url: unknown, scope?: string | null): string {
  const m = typeof url === 'string' ? LINK_REF_RE.exec(url.trim()) : null;
  if (!m || !scope) return '';
  const entry = linkRefs.get(m[1]);
  if (!entry || entry.scope !== scope) return '';
  if (Date.now() - entry.at > LINK_REF_TTL_MS) {
    linkRefs.delete(m[1]);
    return '';
  }
  return entry.href;
}

/** For tests: forget every link reference. */
export function __clearLinkRefs(): void {
  linkRefs.clear();
}

/** Whether a value is shaped like a credential rather than a word: uppercase runs joined
 *  by a dash or underscore ("OAUTH-SECRET"), or a long value with a letter and a digit. */
const isCredentialShaped = (value: string): boolean =>
  /[A-Z0-9]{2,}[-_][A-Z0-9]/.test(value) || (value.length >= 11 && /[A-Za-z]/.test(value) && /[0-9]/.test(value));

/** An email address written as such, with a plain local part and nothing after the host
 *  ("alice@example.com", "alice.smith+test@example.co.uk"): a diagnostic names it as a
 *  contact, and it stays. One whose local part is a credential, or that carries a path,
 *  a query or a port, is a URL's remainder and is withheld. */
const PLAIN_EMAIL_RE = /^([A-Za-z0-9._+-]+)@(?:[\w-]+\.)*(?:[a-z]{2,}|xn--[a-z0-9-]{2,})\.?$/i;

function isResidualUrlToken(token: string): boolean {
  const email = PLAIN_EMAIL_RE.exec(token);
  if (email) return isCredentialShaped(email[1]);
  return RESIDUAL_URL_TOKEN_RE.test(token) || isOpaqueCredentialToken(token) || isQuotedCredentialToken(token);
}

/** A token that opens with a quote or an angle bracket and holds a mixed-case or
 *  letter-and-digit run ("\"AbCdEf12Gh", "<SECRET>"): the second half of a credential the
 *  text broke at a quote. */
function isQuotedCredentialToken(token: string): boolean {
  // the token may open with what the URL left before the quote ("…\"AbCdEf12Gh")
  const m = /["'<>]([^\s"'<>]*)["'<>]*$/.exec(token);
  if (!m) return false;
  const core = m[1];
  return core.length >= 6 && !/^[a-z]+$/.test(core) && (/(?=.*[a-z])(?=.*[A-Z])/.test(core) || /(?=.*[A-Za-z])(?=.*[0-9])/.test(core));
}

/** A whitespace-delimited token that is the remainder of a URL: a userinfo-shaped
 *  "x:pw@host.tld/path", an email-like token with more than a plain local part and host, or a
 *  bare query "?k=v" / "&k=v". A bare dotted name is NOT one —
 *  "index.js" and "parser.ts" are file names an error may legitimately name. */
const RESIDUAL_URL_TOKEN_RE = /(?:@(?:(?:[\w-]+\.)+[a-z]{2,}|localhost|(?:\d{1,3}\.){3}\d{1,3}|\(url\))(?::\d{1,5})?(?:[:/?#][^\s]*)?\.?$)|(?:^[?&][\w.-]+=[^\s]*$)/i;

/** Why a load failed, as it may appear in a result. A driver's error text often
 *  repeats the target URL (Playwright: "Navigation failed for https://…"), so every
 *  URL inside it is reduced by `safePageLoadUrl`, a URL the text broke included; line
 *  breaks and bracket characters go too, so an error can never forge a second
 *  harness-looking line. */
export function safeLoadError(raw: unknown): string {
  return withholdResidualTokens(reduceUrlsIn(reduceUrlsIn(String(raw ?? ''), URL_IN_TEXT_RE), URL_IN_TEXT_STRICT_RE, true))
    .replace(/\s+/g, ' ')
    .replace(/[\x5b\]{}<>\\|`]/g, '')
    .trim()
    .slice(0, 80);
}

/** A load's URL as it may appear in a result: scheme + host + path ONLY.
 *  Userinfo, query and fragment are dropped — a sign-in flow puts passwords, session
 *  tokens and OAuth codes there, and the `scrub()` in the loop only redacts values the
 *  agent itself typed. Non-http(s) targets carry nothing useful here and yield ''. */
function markOwnMarkers(path: string): string {
  return path.replace(/\[(redacted|path withheld)\]/g, '\u0000$1\u0000');
}

function unmarkOwnMarkers(path: string): string {
  return path.replace(/\u0000(redacted|path withheld)\u0000/g, '[$1]');
}

export function safePageLoadUrl(raw: string | null | undefined, keepMarkers = false): string {
  let u: URL;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  // A backslash and an encoded "@" read as a slash and an "@" to the browser: what the
  // parser put on the path ("example.test\\alice:pw@evil.test", "%40alice:pw@evil.test")
  // is a userinfo written with those, and the path is withheld.
  // only a segment carrying a colon before it is a userinfo ("alice:pw@evil.test"); a handle in a
  // route ("/users/@alice.brown") is the page's own
  // a bracket-free path, so reducing the reduced URL again changes nothing
  if (/(?:^|\/)[^/?#]*:[^/?#]*@/i.test(u.pathname)) return `${u.protocol}//${u.host.replace(FORGE_CHARS_RE, '')}/redacted`;
  // A username with no password is a userinfo too (review round 10, main product line):
  // "example.test/%40correcthorsebatterystaple@evil.test/login" and its backslash form read
  // as the browser's "%40…@evil.test" and printed whole, because the rule above needs a colon.
  // FAIL CLOSED: a "…@host" segment DIRECTLY after the host (what a backslash or an encoded
  // "@" before it puts there) is withheld whatever it begins with; deeper in a route it is
  // withheld unless it BEGINS with "@" ("/reset/alice@evil.test/x" is withheld,
  // "/users/@alice.brown" is the page's own handle and stays — conductor's ruling, which the
  // dc3dc579 review's pin protects). Reduced once more, the withheld path holds no "@".
  // Review round 11 (main product line): the host pattern is built from a String.raw source — written in
  // a plain string, JavaScript consumed `\w`, `\d` and `\.` and nothing matched. A host ends at
  // a dot ("alice@evil.test.") or is a bracketed IPv6 ("alice@[::1]"); an encoded "@"
  // ("%40alice%40evil.test") reads as one, so the path is read with "%40" as "@".
  // Review round 13 (main product line): the separator before the port may be ENCODED ("%3A", any
  // case) — "s3cr3t@[::1]%3A8080/private" is the same address to the browser, and a pattern
  // that only knew the literal colon printed the userinfo.
  const HOST_AFTER_AT = String.raw`(?:@|%40)(?:[\w-]+(?:\.[\w-]+)+\.?|localhost|\[[0-9a-f:.]+\])(?:(?::|%3[aA])[0-9]*)?(?![^/?#])`;
  const segmentAtHost = new RegExp(`(?:^|/)([^/?#]*)${HOST_AFTER_AT}`, 'gi');
  let userinfoOnly = new RegExp(`^/[^/?#]*${HOST_AFTER_AT}`, 'i').test(u.pathname);
  for (let m = segmentAtHost.exec(u.pathname); m && !userinfoOnly; m = segmentAtHost.exec(u.pathname)) {
    // the segment the match sits in, from its start to the next "/", "?" or "#"
    const segment = u.pathname.slice(m.index + (m[0].startsWith('/') ? 1 : 0)).split(/[/?#]/)[0];
    if (!segment.startsWith('@')) userinfoOnly = true;
  }
  if (userinfoOnly) return `${u.protocol}//${u.host.replace(FORGE_CHARS_RE, '')}/redacted`;
  let redactedPath: string;
  // The harness's own markers keep their brackets when an ALREADY reduced page URL is reduced
  // again ("…/[redacted]/login" must not become "…/redacted/login": review round 10, PR
  // main-line); an error text keeps the old form, where a word glued after a reduced URL is
  // spelled without them.
  const pathIn = keepMarkers ? markOwnMarkers(u.pathname) : u.pathname;
  try {
    redactedPath = redactSecretishPath(pathIn.replace(FORGE_CHARS_RE, ''));
  } catch {
    redactedPath = '[path withheld]';
  }
  redactedPath = unmarkOwnMarkers(redactedPath);
  const path = redactedPath.length > 180 ? `${redactedPath.slice(0, 180)}…` : redactedPath;
  // The host and path are already free of bracket-like characters (FORGE_CHARS_RE):
  // this line is harness-authored, so nothing in a URL may forge a second line.
  return `${u.protocol}//${u.host.replace(FORGE_CHARS_RE, '')}${path}${u.search ? '?…' : ''}${u.hash ? '#…' : ''}`.slice(0, 240);
}

/** The `[PAGE LOADS — …]` line for a result, or '' when no page was loaded. */
export function formatPageLoads(loads: BrowserPageLoad[] | null | undefined): string {
  const list = (loads || []).filter(Boolean);
  if (!list.length) return '';
  const stamp = (load: BrowserPageLoad, n: number): string =>
    `${n}) ${load.url || '(url unavailable)'} at ${load.at}${load.ok ? ' (loaded)' : ` (failed: ${load.error || 'no page content'})`}`;
  const parts = list.slice(0, LISTED_LOADS).map((load, i) => stamp(load, i + 1));
  const omitted = list.length - parts.length;
  return `[PAGE LOADS — harness clock, UTC: ${parts.join(' · ')}${omitted > 0 ? ` · +${omitted} more` : ''}]`;
}

// ── Stall report ───────────────────────────────────────────────────────────────

/** The structured partial report for a session that produced no usable report: built
 *  ONLY from harness facts (how far it got, which pages it loaded and when), so nothing
 *  of the withheld text can reach the caller through it. */
export function buildBrowserStallReport(input: { steps: number; maxSteps: number; budgetExhausted: boolean; pageLoads: BrowserPageLoad[] }): string {
  const loads = (input.pageLoads || []).filter(Boolean);
  const loadLines = loads.length
    ? `Page loads recorded by the harness (UTC):\n${loads.map((l, i) => `${i + 1}. ${l.at} — ${l.url || '(url unavailable)'} — ${l.ok ? 'loaded' : `failed: ${l.error || 'no page content'}`}`).join('\n')}\n`
    : 'No page load was recorded by the harness.\n';
  return `NO USABLE REPORT — the browser agent stalled: it reached step ${input.steps} of ${input.maxSteps}${input.budgetExhausted ? ' (budget exhausted)' : ''}, `
    + 'but its final output was its own working notes (reasoning about what to do next), not a report, so none of that output is passed on. '
    + 'This is a failure of the browser agent, not evidence that the page is broken or missing.\n'
    + loadLines
    + 'You may call browser_task ONCE more with a narrower task that says exactly what to read on the page '
    + '(for an interactive errand, continue in the tab that is already open). If that call also ends without a report, '
    + 'stop: for a read or lookup, do not retry again — answer from the information you already have '
    + '(say plainly that the page could not be read) or fall back to search_engine snippets; for an errand, report exactly what is left to do.';
}

// ── Harness clock ──────────────────────────────────────────────────────────────

/** The sub-agent's task message plus the HARNESS clock. The incident's trigger was a
 *  task asking for "the local time of each load": the agent went to a time site to
 *  answer it and stalled. It is now told the time, and that every page load is
 *  timestamped for it. `nowIso` is the harness clock, UTC. */
export function withHarnessClock(message: string, nowIso: string): string {
  return `${message}\n\n[Harness clock: the time is now ${nowIso} (UTC) at the start of this task. `
    + 'Use it for any "what time is it" or "when" question, and convert time zones by their offset; '
    + 'do not visit a time/clock website or call a time API to learn the current time. '
    + 'The harness timestamps every page load (UTC) and reports those times with your result.]';
}
