/**
 * Math delimiters for the web chat renderer (roadmap CHAT-4: "the web app
 * doesn't render math; the mobile app does").
 *
 * The renderer (components/ui/custom/prompt/markdown-content.tsx) runs
 * remark-math with SINGLE-dollar inline math OFF: chat text uses `$` for money
 * ("$5 and $10" must stay text). What it understands is `$$…$$` — inline when
 * it sits inside a line, a display block when the `$$` fences stand on their
 * own lines.
 *
 * Models usually write LaTeX with `\(…\)` (inline) and `\[…\]` (display).
 * This pure pre-pass rewrites those to the `$$` form, outside fenced and inline
 * code. A span converts only when its body LOOKS like LaTeX (a `\command`, or
 * `^`, `_` or `=`): `\[1\]` is an escaped citation bracket, not math, and must
 * stay exactly as written.
 */

// Fenced blocks (``` / ~~~, closed or still streaming to the end) and inline code.
const CODE_RE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g;
const LATEXISH_RE = /\\[a-zA-Z]+|[\^_=]/;

function convertProse(text: string): string {
  return text
    .replace(/\\\[([\s\S]+?)\\\]/g, (whole, body: string) =>
      LATEXISH_RE.test(body) ? `\n$$\n${body.trim()}\n$$\n` : whole)
    .replace(/\\\(([^\n]+?)\\\)/g, (whole, body: string) =>
      LATEXISH_RE.test(body) ? `$$${body.trim()}$$` : whole);
}

export function normalizeMathDelimiters(src: string): string {
  if (!src || (!src.includes('\\(') && !src.includes('\\['))) return src;
  let out = '';
  let last = 0;
  CODE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CODE_RE.exec(src))) {
    out += convertProse(src.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
    if (m[0].length === 0) CODE_RE.lastIndex++;
  }
  return out + convertProse(src.slice(last));
}

/**
 * True when the (already delimiter-normalized) source can contain a math node
 * at all. Single-dollar math is off, so a message without `$$` never needs
 * KaTeX — the renderer uses this to fetch the KaTeX chunk (JS + CSS) only for
 * messages that actually carry math.
 */
export function mayContainMath(src: string): boolean {
  return !!src && src.includes('$$');
}
