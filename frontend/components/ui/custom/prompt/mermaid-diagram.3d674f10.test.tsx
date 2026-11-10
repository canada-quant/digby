/**
 * Replay pins for feedback ticket 3d674f10 (2026-11-10): "shouldn't we have an
 * in-chat rendered display for graphs / charts / many different visuals with a
 * simple UI?"
 *
 * Before this, a ```mermaid fence in an answer fell through the chat code block
 * to a PLAINTEXT `text` panel (KNOWN_LANGS did not list mermaid) and a mermaid
 * canvas printed the raw source plus a "paste this at mermaid.live" hint. These
 * tests pin the two halves that make the in-app render reachable:
 *   - the fence-language router (`isMermaidFenceLanguage`) and source
 *     normalization/labelling, in pure node;
 *   - the RENDERER wiring — a ```mermaid fence mounts the diagram component
 *     (its SSR placeholder carries `data-mermaid-diagram`), while a ```js fence
 *     and an unknown fence keep the ordinary code frame.
 * The diagram's own parse/render path is the lazily-imported mermaid chunk and
 * never runs in the node suite, which is exactly why the router is pure.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import {
  MERMAID_FENCE_LANGS,
  MERMAID_MAX_SOURCE_CHARS,
  diagramKindLabel,
  isMermaidFenceLanguage,
  isRenderableMermaidSource,
  normalizeMermaidSource,
  shortDiagramError,
} from '@/lib/mermaid-fence';
import { MarkdownCodeBlock } from './markdown-code-block';
import { MarkdownContent } from './markdown-content';

const renderBlock = (code: string, language: string) =>
  renderToStaticMarkup(createElement(MarkdownCodeBlock, { code, language }));

const FLOWCHART = 'flowchart TD\n  A[Ask] --> B[Answer]\n  B --> C[Diagram]';

describe('mermaid-fence — the fence-language router (ticket 3d674f10)', () => {
  it('routes the mermaid fence token and its tooling alias, case/space tolerant', () => {
    for (const lang of MERMAID_FENCE_LANGS) expect(isMermaidFenceLanguage(lang)).toBe(true);
    expect(isMermaidFenceLanguage('Mermaid')).toBe(true);
    expect(isMermaidFenceLanguage('  MMD ')).toBe(true);
  });

  it('leaves every other language — and no language — on the code path', () => {
    for (const lang of ['', 'text', 'js', 'ts', 'json', 'markdown', 'mermaidjs', 'not-mermaid']) {
      expect(isMermaidFenceLanguage(lang)).toBe(false);
    }
    expect(isMermaidFenceLanguage(null)).toBe(false);
    expect(isMermaidFenceLanguage(undefined)).toBe(false);
  });
});

describe('mermaid-fence — source normalization (never rewrites the diagram body)', () => {
  it('strips a wrapping code fence a canvas may have stored, and trims', () => {
    expect(normalizeMermaidSource('```mermaid\n' + FLOWCHART + '\n```')).toBe(FLOWCHART);
    expect(normalizeMermaidSource('  ' + FLOWCHART + '  ')).toBe(FLOWCHART);
  });

  it('leaves an unfenced body byte-identical', () => {
    expect(normalizeMermaidSource(FLOWCHART)).toBe(FLOWCHART);
  });

  it('refuses an empty body and one past the parse ceiling', () => {
    expect(isRenderableMermaidSource('   ')).toBe(false);
    expect(isRenderableMermaidSource(FLOWCHART)).toBe(true);
    expect(isRenderableMermaidSource('x'.repeat(MERMAID_MAX_SOURCE_CHARS + 1))).toBe(false);
  });
});

describe('mermaid-fence — kind label + error line (the frame must say what it drew)', () => {
  it('names the diagram kind from the first mermaid keyword', () => {
    expect(diagramKindLabel(FLOWCHART)).toBe('Flowchart');
    expect(diagramKindLabel('graph LR\n A-->B')).toBe('Flowchart');
    expect(diagramKindLabel('sequenceDiagram\n A->>B: hi')).toBe('Sequence diagram');
    expect(diagramKindLabel('pie title Pets\n "Dogs": 3')).toBe('Pie chart');
    expect(diagramKindLabel('gantt\n title A plan')).toBe('Gantt chart');
    expect(diagramKindLabel('erDiagram\n A ||--o{ B : has')).toBe('Entity relationship');
  });

  it('falls back to a generic label for anything unrecognized — never throws', () => {
    expect(diagramKindLabel('somethingElse\n  x')).toBe('Diagram');
    expect(diagramKindLabel('')).toBe('Diagram');
  });

  it('reduces a parser error to ONE short line (never a stack trace)', () => {
    expect(shortDiagramError(new Error('Parse error on line 2:\n  A -->\n ------^\nExpecting ...'))).toBe('Parse error on line 2:');
    expect(shortDiagramError(new Error('x'.repeat(400))).length).toBeLessThanOrEqual(220);
    expect(shortDiagramError(undefined)).toBe('Could not render this diagram');
  });
});

describe('MarkdownCodeBlock — the in-chat render wiring (ticket 3d674f10 replay)', () => {
  it('a ```mermaid fence mounts the DIAGRAM renderer, not the plaintext code panel', () => {
    const html = renderBlock(FLOWCHART, 'mermaid');
    expect(html).toContain('data-mermaid-diagram');
    expect(html).toContain('data-mermaid-kind="Flowchart"');
    // The old behaviour: a shiki/text code frame with a Copy-code header.
    expect(html).not.toContain('aria-label="Copy code"');
  });

  it('an mmd fence renders the diagram too (the tooling alias)', () => {
    expect(renderBlock(FLOWCHART, 'mmd')).toContain('data-mermaid-diagram');
  });

  it('a ```js fence is untouched — the code frame with its copy affordance survives', () => {
    const html = renderBlock('const a = 1;', 'js');
    expect(html).toContain('aria-label="Copy code"');
    expect(html).not.toContain('data-mermaid-diagram');
  });

  it('an unknown fence still renders as code (the stray-fence fallback is not narrowed)', () => {
    const html = renderBlock('SOME_FLAG=1', 'env');
    expect(html).toContain('aria-label="Copy code"');
    expect(html).not.toContain('data-mermaid-diagram');
  });

  it('an empty mermaid fence fails honestly: a stated reason, never a blank frame', () => {
    const html = renderBlock('   ', 'mermaid');
    expect(html).toContain('data-mermaid-diagram="error"');
    expect(html).toContain('could not be rendered');
  });
});

describe('MermaidDiagram source pins (adversarial review c745d67cf2 findings 1 + 4)', () => {
  const SRC = readFileSync(new URL('./mermaid-diagram.tsx', import.meta.url), 'utf8');

  it('passes a CONTAINER to mermaid.render — the body-render path measures a zero width', () => {
    // mermaid.render(id, code) with no third arg appends its scratch
    // `<svg width="100%">` to document.body and derives `max-width` from a
    // getBBox() against an unsized body node → a zero-width diagram with NO
    // error to catch. The fix is the third argument.
    expect(SRC).toMatch(/mermaid\.render\(\s*domId,\s*source,\s*host\s*\)/);
    expect(SRC).not.toMatch(/mermaid\.render\(\s*domId,\s*source\s*\)/);
    expect(SRC).toContain('ref={hostRef}');
  });

  it('keeps the source affordances OUTSIDE the bare-mode gate (a read-only canvas must reach its source)', () => {
    // The header is rendered unconditionally; only its padding differs by mode.
    const headerIdx = SRC.indexOf('Source affordances in BOTH modes');
    const bareGate = SRC.indexOf('{!bare &&');
    expect(headerIdx).toBeGreaterThan(-1);
    expect(bareGate === -1 || bareGate > headerIdx).toBe(true);
    expect(SRC).toContain('View source');
  });

  it('imports mermaid ONLY dynamically — a static import would put the library in the main bundle', () => {
    expect(SRC).toMatch(/await import\('mermaid'\)/);
    expect(SRC).not.toMatch(/^import\s+[^;]*\bfrom\s+'mermaid'/m);
  });

  it('runs mermaid at securityLevel strict (the level that turns DOMPurify ON)', () => {
    expect(SRC).toMatch(/securityLevel:\s*'strict'/);
    expect(SRC).not.toMatch(/securityLevel:\s*'(loose|sandbox)'/);
  });
});

describe('MarkdownContent — a mermaid fence in a real answer reaches the diagram renderer', () => {
  it('parses the fence and mounts the diagram inside the message body', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownContent, null, 'Here is the flow:\n\n```mermaid\n' + FLOWCHART + '\n```\n'),
    );
    expect(html).toContain('data-mermaid-diagram');
    // the fence markers themselves never reach the reader
    expect(html).not.toContain('```');
  });
});