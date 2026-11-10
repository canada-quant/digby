/**
 * Inline chart renderer tests (ticket 8886dd25).
 *
 * The acceptance bar this pins: a chart spec inside a chat answer must produce
 * a VISIBLE SVG chart (not text), and an unusable spec must degrade safely to
 * a data table or the ordinary code block — never a broken bubble, never raw
 * markup. Rendered through react-dom/server like the other markdown tests (no
 * jsdom needed; the chart's only effect is a ResizeObserver measure).
 */

import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { MarkdownContent } from './markdown-content';
import { MarkdownChart } from './markdown-chart';

const render = (md: string) => renderToStaticMarkup(createElement(MarkdownContent, null, md));

/** The chart SVG's own marker — a copy-button icon is also an <svg>, so never
 *  assert on a bare '<svg' when the question is "did a CHART render?". */
const CHART_SVG = '<svg role="img"';

const fence = (body: string, lang = 'chart') => '```' + lang + '\n' + body + '\n```';

const ONE_PIECE = {
  type: 'bar',
  title: 'One Piece — volumes released per year',
  xLabel: 'Year',
  yLabel: 'Volumes',
  data: [
    { label: '1997', value: 1 },
    { label: '1998', value: 3 },
    { label: '1999', value: 4 },
    { label: '2000', value: 5 },
  ],
};

describe('MarkdownContent — ```chart renders a real chart (acceptance 1 & 2)', () => {
  it('renders an SVG chart with bars, axes and values instead of a code block', () => {
    const html = render(fence(JSON.stringify(ONE_PIECE)));
    expect(html).toContain('data-markdown-chart="bar"');
    expect(html).toContain(CHART_SVG);
    expect(html).toContain('role="img"');
    // Bars are real <rect> geometry, one per data point.
    const rects = html.match(/<rect[^>]*rx="2"/g) ?? [];
    expect(rects.length).toBe(4);
    // Axis ticks are labelled (nice scale over 0..5).
    expect(html).toContain('1997');
    expect(html).toContain('2000');
    // Titles/labels are rendered.
    expect(html).toContain('One Piece — volumes released per year');
    expect(html).toContain('Volumes');
    // It is NOT a code block and NOT raw JSON.
    expect(html).not.toContain('class="shiki');
    expect(html).not.toContain('&quot;type&quot;');
  });

  it('renders the accessible data-table fallback alongside the chart', () => {
    const html = render(fence(JSON.stringify(ONE_PIECE)));
    expect(html).toContain('View data table');
    expect(html).toContain('1998');
    // A collapsed <details> keeps it out of the visual way but in the a11y tree.
    expect(html).toContain('<details');
  });

  it('renders line, area, scatter, pie and donut without falling back', () => {
    for (const type of ['line', 'area', 'scatter', 'pie', 'donut']) {
      const html = render(fence(JSON.stringify({ ...ONE_PIECE, type })));
      expect(html, type).toContain(`data-markdown-chart="${type}"`);
      expect(html, type).toContain(CHART_SVG);
    }
  });

  it('an area chart paints an area path, not just a line', () => {
    const html = render(fence(JSON.stringify({ ...ONE_PIECE, type: 'area' })));
    expect(html).toContain('fill-opacity="0.18"');
  });

  it('a multi-series spec renders one path/bar group per series', () => {
    const html = render(
      fence(
        JSON.stringify({
          type: 'bar',
          xLabel: 'Quarter',
          series: [
            { name: '2025', data: [{ label: 'Q1', value: 4 }, { label: 'Q2', value: 6 }] },
            { name: '2026', data: [{ label: 'Q1', value: 9 }, { label: 'Q2', value: 11 }] },
          ],
        }),
      ),
    );
    expect(html).toContain('data-markdown-chart="bar"');
    const rects = html.match(/<rect[^>]*rx="2"/g) ?? [];
    expect(rects.length).toBe(4);
    // Legend names both series.
    expect(html).toContain('2025');
    expect(html).toContain('2026');
  });

  it('is responsive: the SVG scales to its container via viewBox + width 100%', () => {
    const html = render(fence(JSON.stringify(ONE_PIECE)));
    expect(html).toMatch(/viewBox="0 0 \d+ \d+"/);
    expect(html).toContain('preserveAspectRatio="xMidYMid meet"');
    expect(html).toContain('width="100%"');
  });
});

describe('MarkdownContent — a bad chart fails SAFE (acceptance 3)', () => {
  it('unparseable JSON falls back to the ordinary code block — no broken bubble', () => {
    const html = render(fence('{ this is not json'));
    expect(html).not.toContain(CHART_SVG);
    expect(html).not.toContain('data-markdown-chart=');
    // The fence still reads as a code block — exactly the pre-ticket behaviour.
    expect(html).toContain('this is not json');
  });

  it('an unsupported chart type degrades to a real data TABLE, not raw JSON', () => {
    const html = render(fence(JSON.stringify({ ...ONE_PIECE, type: 'sankey' })));
    expect(html).not.toContain(CHART_SVG);
    expect(html).toContain('data-markdown-chart-fallback="1"');
    expect(html).toContain('<table');
    expect(html).toContain('1997');
    // The failure is explained in prose, never shown as a spec dump.
    expect(html).toContain('Chart not rendered');
    expect(html).not.toContain('&quot;type&quot;');
  });

  it('a half-streamed spec never throws and never renders a partial chart', () => {
    const truncated = JSON.stringify(ONE_PIECE).slice(0, 80);
    expect(() => render(fence(truncated))).not.toThrow();
    expect(render(fence(truncated))).not.toContain(CHART_SVG);
  });

  it('does not execute or emit model-authored markup from a hostile spec', () => {
    const html = render(
      fence(
        JSON.stringify({
          type: 'bar',
          title: '<img src=x onerror=alert(1)>',
          data: [{ label: '<script>alert(1)</script>', value: 1 }],
        }),
      ),
    );
    // Rendered as a chart, and the payload is escaped text — never live markup.
    expect(html).toContain('data-markdown-chart="bar"');
    // No element the model authored survives: nothing becomes a tag.
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script'); // only the escaped form below
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('MarkdownContent — existing rendering is untouched (acceptance 4)', () => {
  it('ordinary fenced code still renders as a code block', () => {
    const html = render(fence('const a = 1;', 'ts'));
    expect(html).not.toContain(CHART_SVG);
    expect(html).not.toContain('data-markdown-chart');
    expect(html).toContain('const a = 1;');
  });

  it('a ```mermaid fence is a DIAGRAM, not a chart and not plain code (ticket 3d674f10)', () => {
    // Was "still plain code" when the chart fence shipped (#2880). The mermaid
    // fence renderer landed after it: the fence now mounts the in-app diagram
    // renderer, which is still NOT a chart — the chart path must stay untouched.
    const html = render(fence('graph TD; A-->B;', 'mermaid'));
    expect(html).not.toContain(CHART_SVG);
    expect(html).not.toContain('data-markdown-chart');
    expect(html).toContain('data-mermaid-diagram');
  });

  it('GFM tables, headings and lists are unaffected', () => {
    const html = render('## Heading\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two');
    expect(html).toContain('<h2');
    expect(html).toContain('<table');
    expect(html).toContain('<ul');
  });

  it('a chart and a table coexist in one answer', () => {
    const html = render(`Here are the numbers:\n\n${fence(JSON.stringify(ONE_PIECE))}\n\n| Year | Volumes |\n|---|---|\n| 1997 | 1 |`);
    expect(html).toContain('data-markdown-chart="bar"');
    expect(html).toContain('<table');
    expect(html).toContain('Here are the numbers:');
  });
});

describe('MarkdownChart — direct render', () => {
  it('renders a donut with slices and percentage labels', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownChart, {
        source: JSON.stringify({
          type: 'donut',
          title: 'Share',
          data: [
            { label: 'A', value: 60 },
            { label: 'B', value: 40 },
          ],
        }),
      }),
    );
    expect(html).toContain('data-markdown-chart="donut"');
    const paths = html.match(/<path[^>]*fill-opacity="0.9"/g) ?? [];
    expect(paths.length).toBe(2);
    expect(html).toContain('60%');
    expect(html).toContain('40%');
  });

  it('a single all-zero series still draws a real axis (no divide-by-zero)', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownChart, {
        source: JSON.stringify({ type: 'line', data: [{ label: 'A', value: 0 }, { label: 'B', value: 0 }] }),
      }),
    );
    expect(html).toContain(CHART_SVG);
    expect(html).not.toContain('NaN');
  });

  it('empty data does not throw', () => {
    expect(() =>
      renderToStaticMarkup(createElement(MarkdownChart, { source: JSON.stringify({ type: 'bar', data: [] }) })),
    ).not.toThrow();
  });
});