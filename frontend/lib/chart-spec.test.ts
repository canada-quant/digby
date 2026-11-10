/**
 * chart-spec — the ```chart fence parser (ticket 8886dd25).
 *
 * The parser is the SAFETY BOUNDARY: whatever the model emits, it must end up
 * as either a chartable spec of (string label, finite number) pairs, or an
 * ok:false with a salvageable table, or a plain refusal. It never throws, and
 * it never hands back anything that could become markup.
 */

import { describe, it, expect } from 'vitest';
import { MAX_POINTS, formatChartValue, parseChartSpec } from './chart-spec';

const ONE_PIECE = {
  type: 'bar',
  title: 'One Piece — volumes released per year',
  xLabel: 'Year',
  yLabel: 'Volumes',
  data: [
    { label: '1997', value: 1 },
    { label: '1998', value: 3 },
    { label: '1999', value: 4 },
  ],
};

describe('parseChartSpec — the canonical spec', () => {
  it('accepts the documented bar schema', () => {
    const r = parseChartSpec(JSON.stringify(ONE_PIECE));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec.type).toBe('bar');
    expect(r.spec.title).toBe('One Piece — volumes released per year');
    expect(r.spec.xLabel).toBe('Year');
    expect(r.spec.yLabel).toBe('Volumes');
    expect(r.spec.series).toHaveLength(1);
    expect(r.spec.series[0].data).toEqual([
      { label: '1997', value: 1 },
      { label: '1998', value: 3 },
      { label: '1999', value: 4 },
    ]);
  });

  it('supports every documented chart type', () => {
    for (const type of ['bar', 'line', 'area', 'scatter', 'pie', 'donut']) {
      const r = parseChartSpec(JSON.stringify({ ...ONE_PIECE, type }));
      expect(r.ok, `type=${type}`).toBe(true);
      if (r.ok) expect(r.spec.type).toBe(type);
    }
  });

  it('is case/space/dash tolerant about the type token', () => {
    expect(parseChartSpec(JSON.stringify({ ...ONE_PIECE, type: 'Bar Chart' })).ok).toBe(true);
    expect(parseChartSpec(JSON.stringify({ ...ONE_PIECE, type: 'DONUT' })).ok).toBe(true);
    expect(parseChartSpec(JSON.stringify({ ...ONE_PIECE, type: 'line_chart' })).ok).toBe(true);
  });
});

describe('parseChartSpec — model drift is tolerated (never "the graph didn\'t render")', () => {
  it('accepts chartType / kind / chart as aliases for type', () => {
    for (const key of ['chartType', 'kind', 'chart']) {
      const r = parseChartSpec(JSON.stringify({ [key]: 'line', data: ONE_PIECE.data }));
      expect(r.ok, key).toBe(true);
    }
  });

  it('accepts {x,y} and {name,value} points', () => {
    const a = parseChartSpec(JSON.stringify({ type: 'bar', data: [{ x: 'A', y: 2 }] }));
    const b = parseChartSpec(JSON.stringify({ type: 'bar', data: [{ name: 'A', value: 2 }] }));
    expect(a.ok && a.spec.series[0].data[0]).toEqual({ label: 'A', value: 2 });
    expect(b.ok && b.spec.series[0].data[0]).toEqual({ label: 'A', value: 2 });
  });

  it('accepts [label, value] pairs', () => {
    const r = parseChartSpec(JSON.stringify({ type: 'bar', data: [['A', 2], ['B', 5]] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.spec.series[0].data).toEqual([
      { label: 'A', value: 2 },
      { label: 'B', value: 5 },
    ]);
  });

  it('accepts top-level labels + values arrays', () => {
    const r = parseChartSpec(JSON.stringify({ type: 'bar', labels: ['A', 'B'], values: [2, 5] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.spec.series[0].data.map((p) => p.value)).toEqual([2, 5]);
  });

  it('accepts numeric strings and thousands separators in values', () => {
    const r = parseChartSpec(JSON.stringify({ type: 'bar', data: [{ label: 'A', value: '1,234' }] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.spec.series[0].data[0].value).toBe(1234);
  });

  it('accepts a multi-series spec (series + datasets)', () => {
    const series = [
      { name: '2025', data: [{ label: 'Q1', value: 4 }] },
      { name: '2026', data: [{ label: 'Q1', value: 9 }] },
    ];
    for (const key of ['series', 'datasets']) {
      const r = parseChartSpec(JSON.stringify({ type: 'line', [key]: series }));
      expect(r.ok, key).toBe(true);
      if (r.ok) expect(r.spec.series.map((s) => s.name)).toEqual(['2025', '2026']);
    }
  });
});

describe('parseChartSpec — fail-safe (acceptance 3)', () => {
  it('never throws on garbage input', () => {
    for (const bad of ['', '   ', 'not json', '{', '[]', 'null', '"a string"', '{"data": 5}']) {
      expect(() => parseChartSpec(bad)).not.toThrow();
      expect(parseChartSpec(bad).ok).toBe(false);
    }
  });

  it('refuses when the block is mid-stream (truncated JSON)', () => {
    const truncated = JSON.stringify(ONE_PIECE).slice(0, 60);
    const r = parseChartSpec(truncated);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.table).toBeUndefined(); // nothing salvageable → code block
  });

  it('refuses an unsupported type but still returns the data as a table', () => {
    const r = parseChartSpec(JSON.stringify({ ...ONE_PIECE, type: 'sankey' }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('sankey');
    expect(r.table?.columns).toEqual(['Year', 'Volumes']);
    expect(r.table?.rows).toHaveLength(3);
  });

  it('refuses a missing type, keeping the table', () => {
    const r = parseChartSpec(JSON.stringify({ data: ONE_PIECE.data }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.table?.rows).toHaveLength(3);
  });

  it('refuses a pie with negative values (would draw a lie)', () => {
    const r = parseChartSpec(JSON.stringify({ type: 'pie', data: [{ label: 'A', value: -1 }, { label: 'B', value: 2 }] }));
    expect(r.ok).toBe(false);
  });

  it('refuses a pie with more than one series', () => {
    const r = parseChartSpec(
      JSON.stringify({
        type: 'pie',
        series: [
          { name: 'a', data: [{ label: 'A', value: 1 }] },
          { name: 'b', data: [{ label: 'A', value: 2 }] },
        ],
      }),
    );
    expect(r.ok).toBe(false);
  });

  it('refuses one non-numeric point rather than rendering a partial (wrong) chart', () => {
    const r = parseChartSpec(JSON.stringify({ type: 'bar', data: [{ label: 'A', value: 1 }, { label: 'B', value: 'n/a' }] }));
    expect(r.ok).toBe(false);
  });

  it('caps runaway point counts and falls back to the table', () => {
    const data = Array.from({ length: MAX_POINTS + 1 }, (_, i) => ({ label: `p${i}`, value: i }));
    const r = parseChartSpec(JSON.stringify({ type: 'line', xLabel: 'Point', data }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.table?.rows.length).toBe(MAX_POINTS + 1);
  });

  it('refuses an absurdly large spec without parsing it', () => {
    const r = parseChartSpec('{'.padEnd(30_000, ' '));
    expect(r.ok).toBe(false);
  });

  it('truncates a giant label instead of letting it blow up the layout', () => {
    const r = parseChartSpec(JSON.stringify({ type: 'bar', data: [{ label: 'x'.repeat(500), value: 1 }] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.spec.series[0].data[0].label.length).toBeLessThanOrEqual(80);
  });

  it('strips no markup but also emits no markup — labels stay plain text', () => {
    const r = parseChartSpec(
      JSON.stringify({ type: 'bar', title: '<img src=x onerror=alert(1)>', data: [{ label: '<script>alert(1)</script>', value: 1 }] }),
    );
    expect(r.ok).toBe(true);
    // The parser is not an HTML sanitizer; its guarantee is that the value is
    // a STRING the renderer escapes. Assert it stayed a plain string.
    if (r.ok) {
      expect(typeof r.spec.title).toBe('string');
      expect(typeof r.spec.series[0].data[0].label).toBe('string');
    }
  });
});

describe('parseChartSpec — adversarial review regressions', () => {
  it('B1: a null/degenerate SERIES element refuses instead of throwing', () => {
    // The reviewer reproduced a TypeError here: only rawSeries[0] was guarded.
    for (const bad of [
      [{ name: 'a', data: [{ label: 'x', value: 1 }] }, null],
      [null, { name: 'a', data: [{ label: 'x', value: 1 }] }],
      [{ name: 'a', data: [{ label: 'x', value: 1 }] }, 'nope'],
      [{ name: 'a', data: [{ label: 'x', value: 1 }] }, 42],
      [{ name: 'a', data: [{ label: 'x', value: 1 }] }, []],
    ]) {
      expect(() => parseChartSpec(JSON.stringify({ type: 'bar', series: bad }))).not.toThrow();
      expect(parseChartSpec(JSON.stringify({ type: 'bar', series: bad })).ok).toBe(false);
    }
  });

  it('B2: a prototype-chain key can never resolve to a chart type', () => {
    // `TYPE_ALIASES['constructor']` used to return Object, so ok:true shipped a
    // function-typed type into data-/aria attributes and painted the wrong mark.
    for (const poison of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty', 'isPrototypeOf']) {
      const r = parseChartSpec(JSON.stringify({ type: poison, data: [{ label: 'x', value: 1 }] }));
      expect(r.ok, poison).toBe(false);
    }
  });

  it('B2: a successful spec always carries a STRING chart type', () => {
    const r = parseChartSpec(JSON.stringify({ type: 'bar', data: [{ label: 'x', value: 1 }] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(typeof r.spec.type).toBe('string');
  });

  it('B3: `stacked` is not advertised — the spec shape has no stacked field', () => {
    // Docs used to promise stacking that nothing rendered. Removed rather than
    // shipped as a lie; this pins the removal.
    const r = parseChartSpec(JSON.stringify({ type: 'bar', stacked: true, data: [{ label: 'x', value: 1 }] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect('stacked' in r.spec).toBe(false);
  });

  it('N3: series with DIFFERENT labels are refused, never drawn misaligned', () => {
    const r = parseChartSpec(
      JSON.stringify({
        type: 'bar',
        series: [
          { name: 's1', data: [{ label: 'A', value: 1 }, { label: 'B', value: 2 }] },
          { name: 's2', data: [{ label: 'X', value: 3 }, { label: 'Y', value: 4 }] },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('same labels');
  });

  it('N3: series sharing labels in the same order still render', () => {
    const r = parseChartSpec(
      JSON.stringify({
        type: 'line',
        series: [
          { name: 's1', data: [{ label: 'A', value: 1 }, { label: 'B', value: 2 }] },
          { name: 's2', data: [{ label: 'A', value: 3 }, { label: 'B', value: 4 }] },
        ],
      }),
    );
    expect(r.ok).toBe(true);
  });

  it('is total for prototype-pollution-shaped JSON', () => {
    for (const bad of [
      '{"__proto__":{"type":"bar"}}',
      '{"type":"bar","data":[{"__proto__":{"value":1}}]}',
      '{"type":"bar","series":[{"__proto__":{"data":[]}}]}',
      '{"constructor":{"prototype":{"type":"bar"}}}',
    ]) {
      expect(() => parseChartSpec(bad)).not.toThrow();
    }
  });
});

describe('formatChartValue', () => {
  it('formats integers plainly and compacts big numbers', () => {
    expect(formatChartValue(12)).toBe('12');
    expect(formatChartValue(1200)).toBe('1.2k');
    expect(formatChartValue(2_500_000)).toBe('2.5M');
  });

  it('appends a unit', () => {
    expect(formatChartValue(12, '%')).toBe('12%');
  });

  it('degrades non-finite input instead of printing NaN', () => {
    expect(formatChartValue(Number.NaN)).toBe('—');
    expect(formatChartValue(Number.POSITIVE_INFINITY)).toBe('—');
  });
});