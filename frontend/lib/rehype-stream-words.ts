/**
 * rehype-stream-words (Digby Frontier redesign, 2026-10-06): while an answer
 * STREAMS, every word of its prose is wrapped in `<span class="dg-word">` so a
 * newly appended word fades in (opacity + a 3px blur clearing, 420ms) instead
 * of popping. React keeps the already-rendered spans (same position, same
 * type), so only the words that just arrived animate. Code (`pre`/`code`),
 * math-ish `kbd` and SVG are left untouched. On `complete` the message leaves
 * the streaming context and renders as normal markdown again.
 *
 * Pure + dependency-free (a hand-rolled hast walk) — pinned in vitest.
 */

interface HastText { type: 'text'; value: string }
interface HastElement { type: 'element'; tagName: string; properties?: Record<string, unknown>; children: HastNode[] }
interface HastRoot { type: 'root'; children: HastNode[] }
type HastNode = HastText | HastElement | HastRoot | { type: string; children?: HastNode[]; value?: string };

const SKIP_TAGS = new Set(['pre', 'code', 'kbd', 'svg', 'script', 'style']);

/** Rendered math (rehype-katex output: `.katex` / `.katex-display`) is laid
 *  out glyph by glyph — wrapping its text in word spans would break it. */
function isKatex(el: HastElement): boolean {
  const cls = el.properties?.className;
  const list = Array.isArray(cls) ? cls : typeof cls === 'string' ? cls.split(/\s+/) : [];
  return list.includes('katex') || list.includes('katex-display');
}

/** Split a text value into word spans, each carrying its trailing whitespace. */
export function splitWords(value: string): HastNode[] {
  const out: HastNode[] = [];
  const lead = /^\s+/.exec(value);
  if (lead) out.push({ type: 'text', value: lead[0] });
  for (const piece of value.slice(lead ? lead[0].length : 0).match(/\S+\s*/g) ?? []) {
    out.push({ type: 'element', tagName: 'span', properties: { className: ['dg-word'] }, children: [{ type: 'text', value: piece }] });
  }
  return out;
}

function walk(node: HastNode): void {
  const kids = (node as { children?: HastNode[] }).children;
  if (!kids) return;
  const next: HastNode[] = [];
  for (const child of kids) {
    if (child.type === 'text') {
      next.push(...splitWords((child as HastText).value));
    } else {
      if (!(child.type === 'element' && (SKIP_TAGS.has((child as HastElement).tagName) || isKatex(child as HastElement)))) walk(child);
      next.push(child);
    }
  }
  (node as { children: HastNode[] }).children = next;
}

/** The rehype plugin (attacher → transformer). */
export function rehypeStreamWords() {
  return (tree: HastNode) => { walk(tree); };
}
