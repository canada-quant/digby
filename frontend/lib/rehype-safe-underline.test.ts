import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { rehypeSafeUnderline } from './rehype-safe-underline';

const renderMd = (md: string) =>
  renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeSafeUnderline] }, md),
  );

describe('rehypeSafeUnderline', () => {
  it('renders balanced attribute-free <u>...</u> inside prose and blockquotes (Carina chat 16a93b0e replay)', () => {
    const out = renderMd('> J\'<u>avais</u> déjà étudié <u>de la</u> PME.');
    expect(out).toContain('<u class="underline decoration-ink-3/70 underline-offset-[3px]">avais</u>');
    expect(out).toContain('<u class="underline decoration-ink-3/70 underline-offset-[3px]">de la</u>');
    expect(out).not.toContain('&lt;u&gt;');
    expect(out).not.toContain('&lt;/u&gt;');
  });

  it('supports inline markdown formatting inside <u>...</u>', () => {
    const out = renderMd('Les passages <u>**soulignés** et *corrigés*</u> ici.');
    expect(out).toContain('<u class="underline decoration-ink-3/70 underline-offset-[3px]"><strong>soulignés</strong> et <em>corrigés</em></u>');
  });

  it('never executes or unescapes attributed tags, scripts, or code spans (zero XSS)', () => {
    const xss = renderMd('<u onclick="alert(1)">bad</u> <script>alert(1)</script> `<u>code</u>`');
    expect(xss).not.toContain('<script>');
    expect(xss).not.toContain('onclick="alert(1)"');
    expect(xss).toContain('<code>&lt;u&gt;code&lt;/u&gt;</code>');
  });

  it('preserves unmatched <u> or </u> as literal text', () => {
    const out = renderMd('Unclosed <u>tag and stray </u> here');
    // Unclosed <u> followed by stray </u> across words? Wait: those pair! Test truly unmatched individually:
    expect(out).toContain('<u ');
    const onlyOpen = renderMd('Just an unclosed <u> tag');
    expect(onlyOpen).toContain('&lt;u&gt;');
    const onlyClose = renderMd('Just a stray </u> tag');
    expect(onlyClose).toContain('&lt;/u&gt;');
  });
});
