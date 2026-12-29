/**
 * Safe inline `<u>...</u>` underline rendering for chat & canvas markdown
 * (UX audit 2026-11-30, chat 16a93b0e: 12 consecutive grammar-correction turns
 * rendered literal `<u>word</u>` because CommonMark has no underline syntax
 * and react-markdown escapes raw HTML by default).
 *
 * Security contract (ZERO rehype-raw / ZERO arbitrary HTML):
 *   - Walks HAST nodes ONLY, skipping code, pre, script, style, and `.katex`.
 *   - Matches ONLY exact, attribute-free `<u>` and `</u>` delimiters
 *     (case-insensitive). Tags with attributes (`<u onclick=...>`) or any other
 *     HTML tag (`<script>`, `<div>`, `<img>`) are never touched and remain
 *     escaped plain text.
 *   - Supports both intra-text spans (`J'<u>avais</u> déjà`) and balanced
 *     sibling inline spans (`<u>**bold** word</u>`). Unmatched `<u>` or `</u>`
 *     stays untouched literal text.
 */

interface HastText {
  type: 'text';
  value: string;
}
interface HastElement {
  type: 'element';
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
}
type HastNode = HastText | HastElement | { type: string; children?: HastNode[]; value?: string };

const SKIP_TAGS = new Set(['code', 'pre', 'script', 'style', 'textarea', 'u']);
const U_TAG_RE = /<\/?u>/gi;
const UNDERLINE_CLASS = ['underline', 'decoration-ink-3/70', 'underline-offset-[3px]'];

function isSkippedElement(node: HastNode): boolean {
  if (node.type !== 'element') return false;
  const el = node as HastElement;
  if (SKIP_TAGS.has(el.tagName)) return true;
  const cls = el.properties?.className;
  if (Array.isArray(cls) && cls.includes('katex')) return true;
  if (typeof cls === 'string' && /\bkatex\b/.test(cls)) return true;
  return false;
}

type Token =
  | { kind: 'open'; raw: string; origNode?: HastNode }
  | { kind: 'close'; raw: string; origNode?: HastNode }
  | { kind: 'node'; node: HastNode };

/** Split direct children into a flat stream of `<u>`, `</u>`, and HAST nodes (recursing into non-skipped elements). */
function tokenizeChildren(children: HastNode[]): { tokens: Token[]; hasTag: boolean } {
  const tokens: Token[] = [];
  let hasTag = false;
  for (const child of children) {
    // react-markdown passes `allowDangerousHtml: true` to remark-rehype, so inline HTML
    // arrives in HAST as `{ type: 'raw', value: '<u>' }` before react-markdown escapes it.
    if (child.type === 'raw' && typeof child.value === 'string') {
      const trimmed = child.value.trim();
      if (/^<u>$/i.test(trimmed)) {
        hasTag = true;
        tokens.push({ kind: 'open', raw: child.value, origNode: child });
        continue;
      }
      if (/^<\/u>$/i.test(trimmed)) {
        hasTag = true;
        tokens.push({ kind: 'close', raw: child.value, origNode: child });
        continue;
      }
      tokens.push({ kind: 'node', node: child });
      continue;
    }
    if (child.type === 'text') {
      const value = (child as HastText).value;
      if (!value || !/<\/?u>/i.test(value)) {
        tokens.push({ kind: 'node', node: child });
        continue;
      }
      hasTag = true;
      U_TAG_RE.lastIndex = 0;
      let last = 0;
      let m: RegExpExecArray | null;
      while ((m = U_TAG_RE.exec(value)) !== null) {
        if (m.index > last) {
          tokens.push({ kind: 'node', node: { type: 'text', value: value.slice(last, m.index) } });
        }
        const raw = m[0];
        tokens.push(raw[1] === '/' ? { kind: 'close', raw } : { kind: 'open', raw });
        last = m.index + raw.length;
      }
      if (last < value.length) {
        tokens.push({ kind: 'node', node: { type: 'text', value: value.slice(last) } });
      }
    } else {
      if (!isSkippedElement(child)) walk(child);
      tokens.push({ kind: 'node', node: child });
    }
  }
  return { tokens, hasTag };
}

function walk(node: HastNode): void {
  const kids = (node as { children?: HastNode[] }).children;
  if (!Array.isArray(kids) || !kids.length) return;
  if (isSkippedElement(node)) return;

  const { tokens, hasTag } = tokenizeChildren(kids);
  if (!hasTag) return;

  // Match balanced open→close pairs (non-nested). Unmatched tags stay literal text.
  const out: HastNode[] = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.kind === 'open') {
      let closeIdx = -1;
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j].kind === 'open') break; // unclosed before next <u> → keep literal
        if (tokens[j].kind === 'close') {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1) {
        const inner: HastNode[] = [];
        for (let k = i + 1; k < closeIdx; k++) {
          const t = tokens[k];
          if (t.kind === 'node') inner.push(t.node);
        }
        out.push({
          type: 'element',
          tagName: 'u',
          properties: { className: UNDERLINE_CLASS },
          children: inner,
        });
        i = closeIdx + 1;
        continue;
      }
      // Empty <u></u> or unmatched <u> → preserve as literal text
      out.push(tok.origNode ?? { type: 'text', value: tok.raw });
      i++;
      continue;
    }
    if (tok.kind === 'close') {
      out.push(tok.origNode ?? { type: 'text', value: tok.raw });
      i++;
      continue;
    }
    out.push(tok.node);
    i++;
  }

  (node as { children: HastNode[] }).children = out;
}

/** Rehype plugin (attacher → transformer) for safe attribute-free `<u>...</u>` underlines. */
export function rehypeSafeUnderline() {
  return (tree: HastNode) => {
    walk(tree);
  };
}
