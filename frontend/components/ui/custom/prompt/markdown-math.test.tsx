/**
 * Math in the web chat renderer: KaTeX (engine + katex.min.css) is a LAZY chunk
 * (lib/katex-plugin.ts via lib/katex-loader.ts), fetched only when a message
 * contains math — so the first describe pins the not-yet-loaded fallback and
 * the shell-chunk rule, the second loads the chunk and pins the rendering.
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownContent } from './markdown-content';
import { StreamingWordsContext } from '@/lib/stream-words-context';
import { loadKatexPlugin, loadedKatexPlugin } from '@/lib/katex-loader';

const html = (md: string) => renderToStaticMarkup(<MarkdownContent>{md}</MarkdownContent>);
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('KaTeX stays out of the shared chat-shell chunk', () => {
  it('markdown-content.tsx has no static KaTeX / rehype-katex / KaTeX-CSS import', () => {
    const src = read('./markdown-content.tsx');
    expect(src).not.toMatch(/from\s*['"]rehype-katex['"]/);
    expect(src).not.toMatch(/from\s*['"]katex['"]/);
    expect(src).not.toMatch(/katex(?:\.min)?\.css/);
    expect(src).not.toMatch(/import\s[^;]*['"]@\/lib\/katex-plugin['"]/);
  });

  it('the loader reaches lib/katex-plugin only through a dynamic import()', () => {
    const loader = read('../../../../lib/katex-loader.ts');
    expect(loader).toMatch(/import\(['"]\.\/katex-plugin['"]\)/);
    // a type-only import is erased; any value import would pull the chunk into the shell
    expect(loader).not.toMatch(/^import\s+(?!type\b)[^;]*['"]\.\/katex-plugin['"]/m);
  });

  it('the KaTeX stylesheet rides the lazy chunk (imported by lib/katex-plugin, not globals.css)', () => {
    expect(read('../../../../lib/katex-plugin.ts')).toMatch(/import ['"]katex\/dist\/katex\.min\.css['"]/);
    expect(read('../../../../app/globals.css')).not.toMatch(/@import[^;]*katex/);
  });
});

describe('MarkdownContent — math before the KaTeX chunk has loaded', () => {
  it('nothing has loaded KaTeX yet (no render path imports it eagerly)', () => {
    html('It costs $5 and $10.');
    expect(loadedKatexPlugin()).toBeNull();
  });

  it('inline math shows its TeX source inline — never a fenced code block', () => {
    const out = html('Euler: $$e^{i\\pi}+1=0$$ holds.');
    expect(out).toContain('data-math-source="inline"');
    expect(out).toContain('e^{i\\pi}+1=0');
    expect(out).not.toContain('Copy code');
    expect(out).not.toContain('class="katex"');
  });

  it('display math shows its TeX source as a block', () => {
    expect(html('Area:\n\n$$\n\\pi r^2\n$$\n')).toContain('data-math-source="display"');
  });
});

describe('MarkdownContent — math with KaTeX loaded', () => {
  beforeAll(async () => {
    expect(await loadKatexPlugin()).not.toBeNull();
  });

  it('renders inline $$…$$ with KaTeX', () => {
    const out = html('Euler: $$e^{i\\pi}+1=0$$ holds.');
    expect(out).toContain('class="katex"');
    expect(out).toContain('<math');
    expect(out).not.toContain('data-math-source');
  });

  it('renders a display block', () => {
    expect(html('Area:\n\n$$\n\\pi r^2\n$$\n')).toContain('katex-display');
  });

  it('renders the \\( … \\) and \\[ … \\] delimiters models usually write', () => {
    expect(html('so \\( x^2 \\) is even')).toContain('class="katex"');
    expect(html('\\[ \\frac{a}{b} \\]')).toContain('katex-display');
  });

  it('leaves money alone: single dollars are never math', () => {
    const out = html('It costs $5 and $10.');
    expect(out).not.toContain('katex');
    expect(out).toContain('$5 and $10');
  });

  it('leaves code alone', () => {
    expect(html('`$$x^2$$`')).not.toContain('class="katex"');
    expect(html('```latex\n$$x^2$$\n```')).not.toContain('class="katex"');
  });

  it('a malformed formula renders as source in the --destructive error colour, never throws', () => {
    let out = '';
    expect(() => { out = html('$$\\frac{1}{$$'); }).not.toThrow();
    expect(out).toContain('katex-error');
    expect(out).toContain('var(--destructive)');
  });

  it('streaming word-fade does not split rendered math into word spans', () => {
    const out = renderToStaticMarkup(
      <StreamingWordsContext.Provider value={true}>
        <MarkdownContent>{'alpha $$x^2 + y^2$$ beta'}</MarkdownContent>
      </StreamingWordsContext.Provider>,
    );
    expect(out).toContain('class="katex"');
    // Only the two prose words fade in; nothing inside the rendered math is wrapped.
    expect((out.match(/class="dg-word"/g) ?? []).length).toBe(2);
  });
});
