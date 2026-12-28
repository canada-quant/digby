/**
 * Tappable links inside plain card text (ticket 9a52857e).
 *
 * Inbox cards carry the action's console URL inside plain text (the question /
 * context of a console-action owner question). A bare `<Text>` renders it
 * inert, so a card whose only action is "open this URL" cannot be completed
 * from the phone. `splitLinkSegments` is pure (unit-tested in Node); it yields
 * text and link segments for the LinkifiedText component.
 */

export type LinkSegment = { type: 'text'; text: string } | { type: 'link'; text: string; url: string };

/**
 * URL body: a run of non-whitespace, non-quote chars that stops at every Unicode
 * punctuation / symbol that is not a reserved or unreserved URL character, at
 * whitespace, control and format characters (U+200B, U+00AD), unpaired
 * surrogates, emoji (the emoji block U+1F000–U+1FAFF, variation selectors, U+2139), the
 * whole default-ignorable tag block U+E0000–E0FFF (Cf or not) and
 * CJK punctuation / fullwidth forms. Letters of every script stay in the URL in
 * every plane (kana, Hangul and CJK ideographs included, BMP or astral).
 * The properties miss letters / unassigned code points inside the conductor's
 * named ranges (々, fullwidth ０ａ, dingbats ❶), so those ranges are listed too.
 * One single-character alternation under `gu`: no `v`-flag set difference (Hermes
 * support for `v` is unverified) and general categories only (no binary
 * properties). No `i` flag (the scheme is spelled out case-insensitively), so no
 * case folding. Linear in the input (no nested quantifiers).
 */
const URL_PUNCT = '!#$%&*+,-./:;=?@_~()[]{}|\\^'; // URL syntax characters that are Punctuation/Symbols but belong in a URL
// Single-character class of the URL syntax characters.
const URL_SYNTAX = '[!#$%&*+,\\-./:;=?@_~()\\[\\]{}|\\\\^]';
// Code points that end a link.
const URL_STOP =
  '\\p{P}\\p{S}\\p{Cc}\\p{Cf}\\p{Cs}\\p{Z}' +
  '\\u2016-\\u205E\\u2600-\\u27BF\\u2B00-\\u2BFF\\u3000-\\u303F\\uFE10-\\uFE4F\\uFE00-\\uFE0F' +
  '\\uFF01-\\uFF65\\u{1F000}-\\u{1FAFF}\\u{E0000}-\\u{E0FFF}\\u{E0100}-\\u{E01EF}' +
  // Default-ignorable code points that are not Cf (grapheme joiner, Mongolian
  // variation selectors, Hangul fillers, reserved).
  '\\u034F\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F\\u2065\\u3164\\uFFA0\\uFFF0-\\uFFF8\\u{1BCA0}-\\u{1BCA3}' +
  // INFORMATION (U+2139) is a lowercase letter that is an emoji (U+FE0F tail): text, not a URL char.
  '\\u2139';
// URL char = a URL syntax character, or (not whitespace / quote / angle / backtick) and not a stop char.
const URL_BODY = `(?:${URL_SYNTAX}|(?![\\s"'<>\x60])(?![${URL_STOP}])[^])+`;
const LINK_RE = new RegExp(`(?:[hH][tT][tT][pP][sS]?:\\/\\/|[wW]{3}\\.)${URL_BODY}`, 'gu');

const OPENERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
const TRAILING = '.,;:!?';

/** Balance brackets around a raw match in ONE pass (linear) and strip sentence punctuation. */
function trimUrl(raw: string): { url: string; prefix: string } {
  // Drop unmatched leading openers (an opener right before a `www.` host is sentence text).
  let start = 0;
  const openCount: Record<string, number> = { '(': 0, '[': 0, '{': 0 };
  const closeCount: Record<string, number> = { ')': 0, ']': 0, '}': 0 };
  for (const ch of raw) {
    if (ch in openCount) openCount[ch]++;
    else if (ch in closeCount) closeCount[ch]++;
  }
  while (start < raw.length) {
    const ch = raw[start];
    if (!(ch in openCount)) break;
    if (openCount[ch] > closeCount[CLOSER_TO_OPENER[ch]]) break;
    start++;
    openCount[ch]--;
  }
  let end = raw.length;
  while (end > start) {
    const ch = raw[end - 1];
    if (TRAILING.includes(ch)) {
      end--;
      continue;
    }
    if (ch in OPENERS) {
      // A closer is kept only while an opener inside the (remaining) url is
      // still unmatched; extra closers (`a(b))`) are sentence text.
      if (openCount[OPENERS[ch]] >= closeCount[ch]) break;
      end--;
      closeCount[ch]--;
      continue;
    }
    break;
  }
  return { url: raw.slice(start, end), prefix: raw.slice(0, start) };
}
const CLOSER_TO_OPENER: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

export function splitLinkSegments(text: string): LinkSegment[] {
  const out: LinkSegment[] = [];
  const source = String(text ?? '');
  let last = 0;
  for (const match of source.matchAll(LINK_RE)) {
    const raw = match[0];
    const index = match.index ?? 0;
    // `user@www.example.com` is an email address, not a link: any `@` between the
    // last whitespace and the `www.` makes it the right-hand side of an address
    // (`info@www.example.com`, `mailto:user@www.example.com`).
    if (/^w{3}\./i.test(raw)) {
      let back = index;
      while (back > 0 && !/\s/u.test(source[back - 1])) back--;
      if (source.slice(back, index).includes('@')) continue;
    }
    const { url, prefix } = trimUrl(raw);
    if (!url || url.length <= 4) continue;
    const urlEnd = index + prefix.length + url.length;
    if (urlEnd <= last) continue;
    if (index > last) out.push({ type: 'text', text: source.slice(last, index) });
    if (prefix) out.push({ type: 'text', text: prefix });
    const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    out.push({ type: 'link', text: url, url: href });
    last = urlEnd;
  }
  if (last < source.length) out.push({ type: 'text', text: source.slice(last) });
  return out;
}
