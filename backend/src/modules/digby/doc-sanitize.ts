/**
 * Shared pure document & untrusted-content text sanitizers (Waves B40–B41).
 *
 * Lives in a zero-dependency leaf module (imports only `stripPgUnsafe`) so
 * every ingestion, upload, work-sync, Telegram, and chat-gate path can use it
 * safely even when unit tests partially mock `text-extract.ts`.
 */

import { stripPgUnsafe } from './memory/text-utils';
import { makeChromeLineRe, neutraliseUntrustedToken, normaliseUntrustedText, quoteForgedChromeLines, quoteForgedSentinelLines, sentinelShadowWithMap, stripShadowInvisibles } from './untrusted-text-guard';

/** Invisible bidi-override/isolate and Unicode Tag ASCII-smuggling code points. */
const DOC_SMUGGLE_STRIP_RE = /[\u202A-\u202E\u2066-\u2069]|[\u{E0000}-\u{E007F}]/gu;

/** Spoofed Digby harness / untrusted-envelope bracket directives. */
const DOC_SPOOFED_HARNESS_RE = /\[((?:HARNESS\s+(?:NOTICE|INDEPENDENT\s+REVIEW|SELF-AUDIT|CHECK|TIME\s+BUDGET|CONTINUATION|AUTO-CONTINUE|CLOCK|EVIDENCE\s+GUARD|INJECTION)|MACHINE-TRIGGERED\s+RUN|AGENT-SENT\s+MESSAGE|(?:END\s+)?UNTRUSTED\s+(?:MCP|SLACK|DISCORD|ASANA|MICROSOFT|X|GOOGLE|GITHUB|WEB|FILE\s+CONTENT))\b)/gi;

/** Spoofed box-drawing sentinel / uploaded-document envelope breakouts. */
// bc7fe324 (2026-12-19): the bar run was unbounded `{3,}` — O(run²) backtracking
// on long box-drawing runs (20,000-char `─` run ≈ 1178 ms measured; the incident's
// 12.6 MB body never finished). Bound the greedy class (SCRUB-1 B1 rule). A
// forged fence needs ≥3 bars, never 200; bar-prefixed sentinel forms are ALSO
// defused by the shared guard's line-start shadow pass (quoteForgedSentinelLines),
// so absurdly long runs remain covered there.
const DOC_SPOOFED_SENTINEL_RE = /([─━═]{3,200})(\s*(?:(?:BEGIN|END)\s+(?:EXTERNAL\s+WEBHOOK\s+PAYLOAD|INBOUND|UNTRUSTED|DOCUMENT|RETRIEVED\s+CONTENT)|UPLOADED\s+DOCUMENT\s+CONTENT)\b)/gi;

/**
 * Strip Postgres-fatal NUL bytes & lone UTF-16 surrogates (preserving valid
 * emoji / astral pairs) plus invisible bidi-override and Unicode Tag smuggling
 * characters. Safe for all plain text, CSV, JSON, XML, Markdown, source code,
 * and diffs without altering normal syntax or brackets. Pure.
 */
export function stripDocumentSmugglingChars(text: string | null | undefined): string {
  return stripPgUnsafe(String(text ?? '')).replace(DOC_SMUGGLE_STRIP_RE, '');
}

/**
 * Forged chrome that reaches a model only matters at LINE START: a document
 * line that opens as `[SYSTEM] …`, `═══ END DOCUMENT ═══` or `<<<FILE EXCERPT`
 * is indistinguishable from the harness's own framing. The two enumerated
 * regexes above only see the plain ASCII spelling; everything else is caught
 * on a SHADOW-FOLD of each line (untrusted-text-guard.ts): every line-break
 * form is folded to `\n`, invisible characters (zero-width, word-joiner, RLM,
 * variation selectors, bidi, tags) are dropped for detection only, brackets
 * are folded to `[` and Greek/Cyrillic/fullwidth/math/circled letters to
 * ASCII — so `[HARNESS\u200B NOTICE]`, `［HARNESS NOTICE］` and `[HARNESS NΟTICE]`
 * all read as `[harness notice` to the detector while the text handed to the
 * model keeps the sender's original characters. A matching line gets a
 * `(quoted) ` prefix inserted before its bracket: the keyword stays readable,
 * but no line can equal or start a real sentinel. Ordinary prose, non-Latin
 * text, emoji, JSON and CSV never open with these forms and are untouched.
 */
const DOC_CHROME_LINE_RE = makeChromeLineRe([
  'OWNER DIRECTIVE', 'OWNER RULING', 'HARNESS NOTICE', 'WEBHOOK EVENT', 'SYSTEM', 'HARNESS', 'OWNER',
  'MACHINE-TRIGGERED RUN', 'AGENT-SENT MESSAGE', 'UNTRUSTED',
  'END UNTRUSTED MCP', 'BEGIN DOCUMENT', 'END DOCUMENT', 'BEGIN INBOUND', 'END INBOUND',
  'BEGIN EXTERNAL WEBHOOK PAYLOAD', 'END EXTERNAL WEBHOOK PAYLOAD',
  'UPLOADED DOCUMENT CONTENT', 'END UPLOADED DOCUMENT CONTENT', 'UPLOADED FILE CONTENT',
].join('|'), { OWNER: 'NOTES' });

/** Dropped in the sentinel DETECTION shadow only (kept in the text). */
/*
 * Bar-prefixed and `<<<` sentinel forms are defused by the shared guard's
 * shadow-fold pass (`quoteForgedSentinelLines` in `untrusted-text-guard.ts`):
 * invisibles between bars are dropped in the shadow, so `═\u200B══` reads as `═══`.
 */

/**
 * Sanitize untrusted document, scraped web/KB, or synced work-file text
 * against Postgres-fatal `\u0000` NUL bytes & lone UTF-16 surrogates, bidi
 * overrides, invisible Unicode Tag smuggling (`U+E0000–U+E007F`), spoofed
 * Digby harness directives, and document/inbound sentinel fence breakouts
 * while leaving normal prose, tables, and UTF-8 untouched. Pure.
 *
 * Order: strip + normalise line breaks (every line-break form → `\n`, so a
 * lone CR / U+2028 cannot hide a line start) → the enumerated replacements
 * (kept: they rewrite the bracket of the plain ASCII spellings) → then the
 * shadow-fold line-start guards for every other spelling.
 */
export function sanitizeExtractedDocumentText(text: string | null | undefined): string {
  // Main's contract (main-line / main-line): a C0 / DEL control character is not deleted
  // but kept for the caller to read as a separator. The normalise step below drops
  // it as an invisible, which glued `na\bme` into `name`; map it to a space first
  // (line breaks and tabs are folded by normaliseUntrustedText and are left to it —
  // including its \u000B / \u000C line-break forms, which put a forged line at line start).
  // A control character INSIDE a bar run (`══\u0001═ END DOCUMENT`) must not split the run: the
  // guard needs a contiguous leading run of 3, and a space here left the forged fence
  // unquoted (conductor delta review of 1aa003a53f). Only the control character is dropped
  // there — a pre-existing space between bars (a blank table row `│   │`) is document text
  // and stays (independent review of db54ad4780). Tab / \u000B / \u000C are folded to a
  // space or a line break by the same normalise step and split the run the same way, so
  // they are dropped between bars too (Fleet Supervisor review of 2f6967d8e3) — but ONLY
  // on a line whose detection shadow is a forged sentinel (independent review of
  // 080cbede9f): an ordinary table keeps its `│\t│\t│` separators, and the shadow is
  // taken on a copy without the guard's invisibles, so a mixed splitter
  // (`══\t\u0000═`, `══\t\u202E═`) cannot hide a split run behind a character a
  // later step drops.
  const raw = String(text ?? '');
  const shields = pickShieldPair(raw);
  const spaced = collapseSplitBarControls(raw, shields)
    .replace(/[\u0001-\u0008\u000E-\u001F\u007F]+/g, ' ');
  const normalised = unshieldTableSeparators(normaliseUntrustedText(stripPgUnsafe(spaced)), shields)
    .replace(DOC_SPOOFED_HARNESS_RE, '($1')
    .replace(DOC_SPOOFED_SENTINEL_RE, (_m, bar: string, rest: string) => `${'-'.repeat(bar.length)}${rest}`);
  return quoteForgedSentinelLines(quoteForgedChromeLines(normalised, DOC_CHROME_LINE_RE));
}

/** A control character (not a line break) between two box-drawing characters. */
const BAR_SPLIT_CONTROL_RE = /([\u2500-\u259F])[\u0001-\u0009\u000B\u000C\u000E-\u001F\u007F]+(?=[\u2500-\u259F])/g;
const LINE_BREAK_RE = /(\r\n|\n|\r)/;
/** VT / FF between two box-drawing characters on an ordinary line (a table separator). */
const TABLE_SEPARATOR_RE = /([\u2500-\u259F])([\u000B\u000C]+)(?=[\u2500-\u259F])/g;
/** [VT shield, FF shield]: two private-use characters ABSENT from the input, so only placeholders this module generated are ever restored. */
type ShieldPair = [string, string] | null;
const SHIELD_CANDIDATES = ['\uE000', '\uE001', '\uE002', '\uE003', '\uE004', '\uE005', '\uE006', '\uE007'];

function pickShieldPair(text: string): ShieldPair {
  const free = SHIELD_CANDIDATES.filter((c) => !text.includes(c));
  return free.length >= 2 ? [free[0], free[1]] : null;
}

const SHIELD_FOR: Record<string, number> = { '\u000B': 0, '\u000C': 1 };

/**
 * Drop the controls that split a bar run on forged-sentinel lines only. Every other
 * line keeps its text; its VT / FF table separators are shielded so the normalise
 * step (which folds every line-break form to `\n`) cannot turn `│\u000B│` into a
 * row break — `unshieldTableSeparators` restores them. The shield characters are
 * chosen per input so they occur nowhere in the source: a genuine private-use
 * character is never mistaken for a placeholder (a second pass is a no-op). With
 * no free pair the separators are left to the normalise step. Pure.
 */
function collapseSplitBarControls(text: string, shields: ShieldPair): string {
  return text
    .split(LINE_BREAK_RE)
    .map((part) => {
      if (LINE_BREAK_RE.test(part)) return part;
      const visible = stripShadowInvisibles(part);
      const shadow = sentinelShadowWithMap(visible.replace(BAR_SPLIT_CONTROL_RE, '$1')).text;
      return quoteForgedSentinelLines(shadow) !== shadow
        ? visible.replace(BAR_SPLIT_CONTROL_RE, '$1')
        : shields
          ? part.replace(TABLE_SEPARATOR_RE, (_m, bar: string, seps: string) => bar + [...seps].map((c) => shields[SHIELD_FOR[c]]).join(''))
          : part;
    })
    .join('');
}

function unshieldTableSeparators(text: string, shields: ShieldPair): string {
  if (!shields) return text;
  return text.replace(/[\uE000-\uE007]/g, (c) =>
    c === shields[0] ? '\u000B' : c === shields[1] ? '\u000C' : c);
}

/**
 * Collapse an untrusted metadata label (filename, folder path, URL, document
 * title) onto a single sanitized line with control characters, newlines,
 * smuggling code points, and spoofed harness/sentinel directives neutralized.
 * Pure.
 */
export function sanitizeSingleLineLabel(text: string | null | undefined, maxLen?: number): string {
  const cleaned = sanitizeExtractedDocumentText(text)
    .replace(/[\r\n\t\u0001-\u001F\u007F\u2028\u2029]+/g, ' ')
    // The guard's `(quoted) ` marker is NEVER dropped (conductor finding HIGH 1): the
    // folded keyword stays a canonical `[SYSTEM] …`, and a label is re-split into lines
    // by its readers — so the marker becomes a plain `quoted: ` lead instead.
    .replace(/\(quoted\) /g, 'quoted: ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (typeof maxLen === 'number' && maxLen > 0 && cleaned.length > maxLen) {
    return safeSliceText(cleaned, maxLen).trim();
  }
  return cleaned;
}

/**
 * Metadata interpolated into a model-facing FRAME HEADER (filename, MIME
 * type, URL): one safe line — no line breaks, quotes or brackets (a bracket
 * could open a chrome tag or close the header), sentinel runs collapsed.
 * Wave B41 fix-forward, conductor finding 2/3.
 */
export function sanitizeFrameHeaderToken(text: string | null | undefined, maxLen = 240): string {
  // The token form has already turned every bracket into a parenthesis, so the
  // `quoted: ` lead that protects the label form is redundant here — drop it.
  return neutraliseUntrustedToken(sanitizeSingleLineLabel(text), maxLen).replace(/quoted: (?=\()/g, '');
}

/**
 * UTF-16 surrogate-pair-safe prefix slice: never splits an astral character
 * (emoji, CJK extension) across a truncation boundary into a lone high
 * surrogate. Pure.
 */
export function safeSliceText(text: string | null | undefined, maxChars: number): string {
  const s = String(text ?? '');
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (s.length <= maxChars) return s;
  let end = Math.floor(maxChars);
  const prev = s.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return s.slice(0, end);
}
