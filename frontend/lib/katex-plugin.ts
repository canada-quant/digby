/**
 * The KaTeX rehype plugin + its stylesheet — ONE async chunk (math in the web
 * chat, ported from the public repo's #84 / roadmap CHAT-4).
 *
 * NEVER import this module statically. It is reached only through
 * lib/katex-loader.ts's `import('./katex-plugin')`, which the chat renderer
 * (components/ui/custom/prompt/markdown-content.tsx) calls the first time a
 * message actually contains math (`$$`). So the KaTeX engine (~270 KB minified)
 * and katex.min.css (+ its fonts, fetched by the browser only for glyphs it
 * draws) load only on pages that render math — never in the shared chat-shell
 * chunk. Same rule as shiki and mermaid (markdown-code-block.tsx,
 * mermaid-diagram.tsx). Pinned by markdown-math.test.tsx.
 *
 * Theming: KaTeX draws in `currentColor`, so formulas follow the surrounding
 * text in both themes; the error colour is the `--destructive` token (adapts
 * in `.dark`); the display-overflow rules live with the Frontier tokens in
 * app/globals.css (`.katex-display`).
 */
import 'katex/dist/katex.min.css';
import rehypeKatex from 'rehype-katex';
import type { Options as ReactMarkdownOptions } from 'react-markdown';

export type RehypePlugin = NonNullable<ReactMarkdownOptions['rehypePlugins']>[number];

// throwOnError:false — a malformed formula (common mid-stream, before the
// closing brace arrives) renders as its source in the error colour instead of
// throwing out of the render. strict:'ignore' — no console noise for the
// non-standard-but-harmless LaTeX models write. htmlAndMathml — the visual HTML
// plus hidden MathML for screen readers.
export const KATEX_REHYPE_PLUGIN: RehypePlugin = [
  rehypeKatex,
  { throwOnError: false, strict: 'ignore', output: 'htmlAndMathml', errorColor: 'var(--destructive)' },
];
