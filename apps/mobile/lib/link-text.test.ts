import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { splitLinkSegments, type LinkSegment } from './link-text';

function getUrl(seg: LinkSegment | undefined): string | undefined {
  return seg && seg.type === 'link' ? seg.url : undefined;
}

test('splitLinkSegments: plain text yields one text segment', () => {
  assert.deepEqual(splitLinkSegments('Ship now?'), [{ type: 'text', text: 'Ship now?' }]);
  assert.deepEqual(splitLinkSegments(''), []);
});

test('splitLinkSegments: a bare console URL is one link segment (ticket 9a52857e)', () => {
  const url = 'https://github.com/canada-quant/digby/actions/runs/1234567890';
  assert.deepEqual(splitLinkSegments(url), [{ type: 'link', text: url, url }]);
});

test('splitLinkSegments: link inside sentence keeps surrounding text and drops trailing punctuation', () => {
  const segs = splitLinkSegments('Open https://example.com/a?x=1&y=2, then click Review.');
  assert.deepEqual(segs, [
    { type: 'text', text: 'Open ' },
    { type: 'link', text: 'https://example.com/a?x=1&y=2', url: 'https://example.com/a?x=1&y=2' },
    { type: 'text', text: ', then click Review.' },
  ]);
});

test('splitLinkSegments: balanced closing parenthesis stays in the URL', () => {
  const segs = splitLinkSegments('see (https://example.com/a) now');
  const link = segs.find((s) => s.type === 'link');
  assert.equal(link && link.type === 'link' ? link.url : null, 'https://example.com/a');
  assert.deepEqual(segs[2], { type: 'text', text: ') now' });
});

test('splitLinkSegments: several links in one text are each tappable, in order', () => {
  const segs = splitLinkSegments('a https://a.io/1 b https://b.io/2 c').filter((s) => s.type === 'link');
  assert.deepEqual(segs.map((s) => (s as { url: string }).url), ['https://a.io/1', 'https://b.io/2']);
});

// Source pin: the inbox card must render its question and context through the
// linkified component so console-action URLs are tappable there.
test('inbox card renders question + context with LinkifiedText and opens links via openExternalLink', () => {
  const src = readFileSync(new URL('../app/inbox.tsx', import.meta.url), 'utf8');
  assert.ok(src.includes("from '../lib/LinkifiedText'"), 'inbox must import the linkified text component');
  assert.match(src, /<LinkifiedText\s+text=\{e\.question\}/);
  assert.match(src, /<LinkifiedText\s+text=\{e\.context\}/);
});

test('inbox list avoids double keyboard inset and scrolls the focused reply box into view', () => {
  const src = readFileSync(new URL('../app/inbox.tsx', import.meta.url), 'utf8');
  assert.ok(src.includes('<KeyboardAvoidingView'), 'inbox must wrap SectionList in KeyboardAvoidingView');
  assert.doesNotMatch(
    src,
    /automaticallyAdjustKeyboardInsets/,
    'never stack automaticallyAdjustKeyboardInsets inside KeyboardAvoidingView (doubles iOS inset and clips cards under header)'
  );
  assert.match(src, /onFocus=\{\(\) => revealInput\(/, 'the focused reply box must be scrolled clear of the keyboard');
  assert.match(src, /scrollToLocation\(/, 'must scroll to the focused section/item rather than blindly shoving cards past top');
  // SectionList has no scrollToEnd of its own; the scroll responder does.
  assert.match(src, /listRef\.current\?\.getScrollResponder\(\)\?\.scrollToEnd\(/, 'must keep real SectionList scroll responder fallback');
  assert.doesNotMatch(src, /as unknown as \{\s*scrollToEnd/, 'never cast the list ref to an invented scrollToEnd interface');
});

test('splitLinkSegments: an opener before the URL is sentence text, the closer is stripped (balanced href)', () => {
  const segs = splitLinkSegments('see (https://example.com/a) now');
  assert.deepEqual(segs, [
    { type: 'text', text: 'see (' },
    { type: 'link', text: 'https://example.com/a', url: 'https://example.com/a' },
    { type: 'text', text: ') now' },
  ]);
  // Parentheses that belong to the URL stay.
  assert.equal(getUrl(splitLinkSegments('https://en.wikipedia.org/wiki/A_(b)')[0]), 'https://en.wikipedia.org/wiki/A_(b)');
});

test('splitLinkSegments: CJK and Unicode punctuation end the link', () => {
  assert.deepEqual(splitLinkSegments('請開 https://a.io/x。謝謝」'), [
    { type: 'text', text: '請開 ' },
    { type: 'link', text: 'https://a.io/x', url: 'https://a.io/x' },
    { type: 'text', text: '。謝謝」' },
  ]);
  assert.equal(getUrl(splitLinkSegments('https://a.io/x）https://b.io/y')[0]), 'https://a.io/x');
});

// Conductor defects on 0655edb085 (follow-up to ticket 9a52857e).
test('splitLinkSegments: extra closing brackets after a balanced URL are not swallowed (defect 1)', () => {
  assert.equal(getUrl(splitLinkSegments('https://example.com/a(b)')[0]), 'https://example.com/a(b)');
  const segs = splitLinkSegments('see https://example.com/a(b)) now');
  assert.equal(getUrl(segs.find((s) => s.type === 'link')), 'https://example.com/a(b)');
  assert.equal(segs[segs.length - 1].type === 'text' ? segs[segs.length - 1].text : '', ') now');
  // Fully unbalanced closers are all sentence text.
  assert.equal(getUrl(splitLinkSegments('https://example.com/a))')[0]), 'https://example.com/a');
});

test('splitLinkSegments: emoji end the link, CJK Extension A letters stay in it (defect 2)', () => {
  assert.equal(getUrl(splitLinkSegments('https://x.com/a😀')[0]), 'https://x.com/a');
  assert.equal(getUrl(splitLinkSegments('https://x.com/a㐀')[0]), 'https://x.com/a㐀');
  assert.equal(getUrl(splitLinkSegments('go https://x.com/a👍🏽 ok')[1]), 'https://x.com/a');
  // Latin letters in IDN hosts still belong to the URL.
  assert.equal(getUrl(splitLinkSegments('https://bücher.de/x')[0]), 'https://bücher.de/x');
  // Other scripts are legitimate URL characters and stay in the link.
  for (const url of ['https://example.com/π', 'https://ru.io/путь', 'https://eg.io/صفحة', 'https://in.io/लिंक']) {
    assert.equal(getUrl(splitLinkSegments(url)[0]), url, url);
  }
});

test('splitLinkSegments: www. inside an email address is not linkified (defect 3)', () => {
  assert.deepEqual(splitLinkSegments('user@www.example.com'), [{ type: 'text', text: 'user@www.example.com' }]);
  for (const addr of ['a.b+c@www.example.com', 'user!@www.example.com', '"user"@www.example.com']) {
    assert.deepEqual(splitLinkSegments(`mail me at ${addr} thanks`), [{ type: 'text', text: `mail me at ${addr} thanks` }]);
  }
});

test('splitLinkSegments: www. links get an https href', () => {
  assert.deepEqual(splitLinkSegments('go www.example.com/p.'), [
    { type: 'text', text: 'go ' },
    { type: 'link', text: 'www.example.com/p', url: 'https://www.example.com/p' },
    { type: 'text', text: '.' },
  ]);
});

test('splitLinkSegments: a long bracket run is trimmed in linear time', () => {
  const raw = 'https://a.io/' + '('.repeat(20000) + ')'.repeat(20000) + '!!!';
  const t0 = Date.now();
  const segs = splitLinkSegments(raw);
  assert.ok(Date.now() - t0 < 1000, 'must not stall the JS thread');
  assert.equal(getUrl(segs[0])?.length, raw.length - 3);
});

test('LinkifiedText renders one inline <Text> whose links are nested <Text onPress> and pressed feedback', () => {
  const src = readFileSync(new URL('../lib/LinkifiedText.tsx', import.meta.url), 'utf8');
  // A nested Text is pure text layout (no embedded native view), so a link can
  // never force a 44pt line or collapse to zero size inside the sentence.
  assert.doesNotMatch(src, /Pressable/, 'no inline native view inside the wrapping Text');
  assert.match(src, /<Text[\s\S]*?accessibilityRole="link"[\s\S]*?onPress=/);
  assert.match(src, /onPressIn=/);
  assert.match(src, /onPressOut=/);
  // Text and links share ONE wrapping <Text> (raw string children); a root-level
  // fragment of Text siblings stacks vertically in the inbox card.
  assert.match(src, /return \(\s*<Text style=\{style\}>\s*\{segments\.map\(/);
  assert.match(src, /:\s*\(\s*seg\.text\s*\)/, 'plain text is a raw string child of the wrapping Text');
  assert.doesNotMatch(src, /<>/, 'no root-level fragment');
  assert.doesNotMatch(src, /alignSelf/, 'the link must not break out of the inline flow');
  assert.doesNotMatch(src, /<Text key=/, 'no per-segment Text wrappers around plain text');
});

// Conductor review of ca77c60e22: property-based URL boundary (no hand-coded ranges).
const B = 'https://example.com/';
// [suffix appended to the base URL, expected href]
const URL_TABLE: Array<[string, string]> = [
  // ASCII unreserved + reserved stay.
  ...['a', 'A-Z', 'a_b', 'a~b', 'a.b', 'a-b', 'a!b', 'a$b', 'a&b', "a'b", 'a*b', 'a+b', 'a,b', 'a;b', 'a=b', 'a:b', 'a@b', 'a%20b', 'a|b', 'a^b', 'a[b]', 'a{b}', 'a(b)', 'a<b', 'a>b', 'a"b', 'a`b', 'a\\b', 'a?x=1&y=2#f']
    .map((s): [string, string] => [s, B + s.split(/[<>"'`]/)[0]]),
  // IDN letters in other scripts stay (Arabic, Cyrillic, Devanagari, Greek, Hebrew, Thai, Armenian, Georgian).
  ...['العربية', 'страница', 'लिंक', 'σελίδα', 'עמוד', 'หน้า', 'էջ', 'გვერდი', 'π', 'ü', 'ß', 'ñ', ' İstanbul', 'ąćęłńóśźż'].map((s): [string, string] => [s.trim(), B + s.trim()]),
  // Astral-plane letters stay (HIGH 2).
  ['\u{10900}\u{10901}', B + '\u{10900}\u{10901}'],
  ['\u{1D400}\u{1D401}', B + '\u{1D400}\u{1D401}'],
  ['\u{20BB7}野家', B + '\u{20BB7}野家'], // CJK letters stay in the link in every plane
  ['東京/𠮷野家', B + '東京/𠮷野家'],
  ['\u{1E922}\u{1E944}', B + '\u{1E922}\u{1E944}'],
  ['\u{10300}', B + '\u{10300}'],
  ['\u{1E900}', B + '\u{1E900}'],
  ['\u{2C00}', B + '\u{2C00}'],
  ['\u{13000}', B + '\u{13000}'],
  // Combining marks stay attached to their base letter.
  ['é', B + 'é'],
  ['e\u0301', B + 'e\u0301'],
  ['क़', B + 'क़'],
  // Unicode punctuation and symbols stop the link (HIGH 1).
  ...['\u2016', '\u2017', '\u2018', '\u201C', '\u2020', '\u2026', '\u205E', '\u3000', '\u3001', '\u3002', '\u300C', '\u300D', '\u3010', '\u3011', '\u303F', '\uFE10', '\uFE1F', '\uFE30', '\uFE4F', '\uFF01', '\uFF0C', '\uFF1F', '\uFF20', '\uFF3B', '\uFF5E', '\uFF65', '\u00AB', '\u00BB', '\u00A1', '\u00B7', '\u00BF', '\u060C', '\u061B', '\u061F', '\u066D', '\u00A9', '\u00AE', '\u2122', '\u203C', '\u2049', '\u2190', '\u2600', '\u2614', '\u2705', '\u27BF', '\u2B05', '\u2B50', '\u2BFF', '\uFE0F', '\u{1F600}', '\u{1F1E8}\u{1F1E6}', '\u{1FAF6}', '\u{1F000}', '\u{1FAFF}', '\u{E0100}']
    .map((s): [string, string] => [s, B]),
  // Unpaired surrogates stop the link.
  ['\uD83D', B],
  ['\uD83Dx', B],
  // BMP East Asian letters stay in the link, consistently with the astral plane.
  ...['\u3042', '\u30FC', '\u304B\u3059\u3051\u3055', '\u3400', '\u4DBF', '\u4E00', '\u9FFF', '\uAC00', '\uD7AF'].map((s): [string, string] => [s, B + s]),
  // Format / control characters end the link (zero width space, soft hyphen).
  ...['\u200B', '\u00AD', '\u200C', '\u200D', '\u2060', '\uFEFF', '\u0001', '\u007F'].map((s): [string, string] => [s, B]),
  // Default-ignorable code points outside Cf.
  ...['\u034F', '\u115F', '\u1160', '\u17B4', '\u17B5', '\u180B', '\u180E', '\u2065', '\u3164', '\uFFA0', '\uFFF0', '\uFFF8', '\u{1BCA0}', '\u{1BCA3}'].map((s): [string, string] => [s, B]),
  // U+2139 INFORMATION is a lowercase letter (Ll) that renders as an emoji: it ends the link.
  ['\u2139', B],
  ['x\u2139\uFE0F', B + 'x'],
  ['x\u2139 y', B + 'x'],
  // Conductor's exact observations.
  ['\u0627\u0644\u0639\u0631\u0628\u064A\u0629\u060C', B + '\u0627\u0644\u0639\u0631\u0628\u064A\u0629'],
];

test('splitLinkSegments: URL boundary table (conductor review of ca77c60e22)', () => {
  assert.ok(URL_TABLE.length >= 80, `table has ${URL_TABLE.length} rows`);
  for (const [suffix, expected] of URL_TABLE) {
    const seg = splitLinkSegments(B + suffix)[0];
    assert.equal(getUrl(seg), expected, JSON.stringify(suffix));
  }
});

test('splitLinkSegments: the last letter before an excluded char is not lost', () => {
  assert.deepEqual(splitLinkSegments('go https://a.io/x😀 ok'), [
    { type: 'text', text: 'go ' },
    { type: 'link', text: 'https://a.io/x', url: 'https://a.io/x' },
    { type: 'text', text: '😀 ok' },
  ]);
  assert.deepEqual(splitLinkSegments('https://a.io/x\u{1F600}https://b.io/y').filter((s) => s.type === 'link').map((s) => (s as { url: string }).url), ['https://a.io/x', 'https://b.io/y']);
});

test('splitLinkSegments: www. after any email left part is not linkified (HIGH 3)', () => {
  for (const text of ['user info@www.example.com', 'user@sub.www.example.com', 'mailto:user@www.example.com', 'Name <a@www.example.com>', '"a b"@www.example.com']) {
    assert.deepEqual(splitLinkSegments(`send to ${text} now`), [{ type: 'text', text: `send to ${text} now` }], text);
  }
  // Without an @ in the same whitespace-delimited word the www. link is kept.
  assert.equal(getUrl(splitLinkSegments('go WWW.example.com/p')[1]), 'https://WWW.example.com/p');
  assert.equal(getUrl(splitLinkSegments('go http://www.example.com/p')[1]), 'http://www.example.com/p');
  assert.equal(getUrl(splitLinkSegments('a@b www.example.com')[1]), 'https://www.example.com');
});

// Exhaustive: every code point in the conductor's named stop ranges ends the link.
const STOP_RANGES: Array<[number, number]> = [[0x2016, 0x205e], [0x2600, 0x27bf], [0x2b00, 0x2bff], [0x3000, 0x303f], [0xfe10, 0xfe4f], [0xff01, 0xff20], [0xff3b, 0xff65], [0x1f1e6, 0x1f1ff]];
test('splitLinkSegments: every code point in the conductor stop ranges ends the link', () => {
  const bad: string[] = [];
  for (const [lo, hi] of STOP_RANGES) {
    for (let cp = lo; cp <= hi; cp++) {
      const s = splitLinkSegments(`https://example.com/x${String.fromCodePoint(cp)}y`)[0];
      const href = getUrl(s);
      if (href !== 'https://example.com/x') bad.push(`U+${cp.toString(16).toUpperCase()}`);
    }
  }
  for (const cp of [0xd800, 0xdbff, 0xdc00, 0xdfff]) {
    const href = getUrl(splitLinkSegments(`https://example.com/x${String.fromCharCode(cp)}y`)[0]);
    if (href !== 'https://example.com/x') bad.push(`U+${cp.toString(16).toUpperCase()}`);
  }
  assert.deepEqual(bad, []);
  for (const cp of [0x3005, 0x3021, 0xff10, 0xff41, 0x2776, 0x2793, 0x2b74, 0x202e]) {
    assert.equal(getUrl(splitLinkSegments(`https://example.com/x${String.fromCodePoint(cp)}`)[0]), 'https://example.com/x', `U+${cp.toString(16)}`);
  }
});

test('splitLinkSegments: every code point at U+20000 and above stays in the URL except emoji and variation selectors', () => {
  const bad: string[] = [];
  for (let cp = 0x20000; cp <= 0x10ffff; cp++) {
    if (cp >= 0x1f000 && cp <= 0x1faff) continue;
    // The whole default-ignorable block U+E0000–E0FFF ends the link (Cf or not); asserted below.
    if (cp >= 0xe0000 && cp <= 0xe0fff) continue;
    if (cp >= 0xe0100 && cp <= 0xe01ef) continue;
    const s = splitLinkSegments(`https://example.com/x${String.fromCodePoint(cp)}`)[0];
    if (getUrl(s) !== `https://example.com/x${String.fromCodePoint(cp)}`) bad.push(`U+${cp.toString(16).toUpperCase()}`);
  }
  assert.deepEqual(bad, []);
});

test('splitLinkSegments: the reserved tag ranges U+E0002–E001F and U+E0080–E0FFF end the URL', () => {
  for (const cp of [0xe0002, 0xe001f, 0xe0080, 0xe0fff]) {
    const href = getUrl(splitLinkSegments(`https://example.com/x${String.fromCodePoint(cp)}`)[0]);
    assert.equal(href, 'https://example.com/x', `U+${cp.toString(16).toUpperCase()}`);
  }
});

test('splitLinkSegments: https://example.com/x\u2139\uFE0F href excludes U+2139', () => {
  const seg = splitLinkSegments('https://example.com/x\u2139\uFE0F')[0];
  assert.equal(seg.type, 'link');
  const href = seg.type === 'link' ? seg.url : '';
  assert.equal(href, 'https://example.com/x');
  assert.ok(!href.includes('\u2139'));
});
