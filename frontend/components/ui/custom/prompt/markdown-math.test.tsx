/** Math in the web chat renderer (roadmap CHAT-4: the mobile app rendered it, the web did not). */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownContent } from './markdown-content';
import { StreamingWordsContext } from '@/lib/stream-words-context';

const html = (md: string) => renderToStaticMarkup(<MarkdownContent>{md}</MarkdownContent>);

describe('MarkdownContent — math', () => {
  it('renders inline $$…$$ with KaTeX', () => {
    const out = html('Euler: $$e^{i\\pi}+1=0$$ holds.');
    expect(out).toContain('class="katex"');
    expect(out).toContain('<math');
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
  });

  it('a malformed formula renders as source, never throws', () => {
    expect(() => html('$$\\frac{1}{$$')).not.toThrow();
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
