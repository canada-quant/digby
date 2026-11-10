/**
 * chart-layout — geometry tests (ticket 8886dd25).
 *
 * These pin the two properties the picture must never violate: every mark is
 * INSIDE the viewBox (nothing clipped on a narrow phone), and the axis scale is
 * a real "nice" scale (a chart whose ticks are 0.133333 is not readable). Pure
 * functions, so this is a plain node test — the responsive behaviour itself is
 * asserted at both a phone and a desktop width here, which is the deterministic
 * half of the browser smoke check.
 */

import { describe, it, expect } from 'vitest';
import { CHART_COLORS, computeChartLayout, niceScale, seriesColor } from './chart-layout';
import { parseChartSpec, type ChartSpec } from './chart-spec';

function spec(body: Record<string, unknown>): ChartSpec {
  const r = parseChartSpec(JSON.stringify(body));
  if (!r.ok) throw new Error(`expected a chartable spec: ${r.reason}`);
  return r.spec;
}

const ONE_PIECE = spec({
  type: 'bar',
  title: 'One Piece volumes',
  xLabel: 'Year',
  yLabel: 'Volumes',
  data: [
    { label: '1997', value: 1 },
    { label: '1998', value: 3 },
    { label: '1999', value: 4 },
    { label: '2000', value: 5 },
  ],
});

/** Every painted mark must sit inside the SVG box. */
function expectInBounds(layout: ReturnType<typeof computeChartLayout>) {
  const { width, height } = layout;
  for (const bar of layout.bars) {
    expect(bar.x).toBeGreaterThanOrEqual(0);
    expect(bar.x + bar.width).toBeLessThanOrEqual(width + 0.5);
    expect(bar.y).toBeGreaterThanOrEqual(0);
    expect(bar.y + bar.height).toBeLessThanOrEqual(height + 0.5);
  }
  for (const p of layout.points) {
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(p.x).toBeLessThanOrEqual(width + 0.5);
    expect(p.y).toBeGreaterThanOrEqual(0);
    expect(p.y).toBeLessThanOrEqual(height + 0.5);
  }
  for (const s of layout.slices) {
    expect(Number.isFinite(s.cx)).toBe(true);
    expect(Number.isFinite(s.cy)).toBe(true);
  }
}

describe('niceScale', () => {
  it('produces human ticks for an ordinary range', () => {
    const s = niceScale(0, 5);
    expect(s.min).toBe(0);
    expect(s.max).toBe(5);
    expect(s.ticks).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('anchors the axis at 0 for all-positive data (bars must not lie)', () => {
    const s = niceScale(3, 9);
    expect(s.min).toBe(0);
    expect(s.max).toBeGreaterThanOrEqual(9);
  });

  it('handles an all-zero series without dividing by zero', () => {
    const s = niceScale(0, 0);
    expect(s.max).toBeGreaterThan(0);
    expect(s.ticks.length).toBeGreaterThan(1);
    for (const t of s.ticks) expect(Number.isFinite(t)).toBe(true);
  });

  it('handles negative data', () => {
    const s = niceScale(-12, -3);
    expect(s.max).toBe(0);
    expect(s.min).toBeLessThanOrEqual(-12);
  });
});

describe('computeChartLayout — responsive bounds (acceptance 2)', () => {
  it('a narrow phone width (320px) keeps every mark inside the viewBox', () => {
    const layout = computeChartLayout(ONE_PIECE, 320);
    expect(layout.width).toBe(320);
    expect(layout.plot.width).toBeGreaterThan(20);
    expectInBounds(layout);
  });

  it('a desktop width (1200px) keeps every mark inside the viewBox', () => {
    const layout = computeChartLayout(ONE_PIECE, 1200);
    expect(layout.width).toBe(1200);
    expectInBounds(layout);
  });

  it('a very narrow width is clamped, never produces a zero-width plot', () => {
    const layout = computeChartLayout(ONE_PIECE, 40);
    expect(layout.plot.width).toBeGreaterThan(0);
    expectInBounds(layout);
  });

  it('leaves short sparse labels horizontal even on a phone (4 labels fit 300px)', () => {
    expect(computeChartLayout(ONE_PIECE, 1200).rotateXLabels).toBe(false);
    expect(computeChartLayout(ONE_PIECE, 300).rotateXLabels).toBe(false);
  });

  it('rotates x labels when many labels would collide on a phone', () => {
    const many = spec({
      type: 'line',
      data: Array.from({ length: 26 }, (_, i) => ({ label: `Volume ${i + 1}`, value: i })),
    });
    // 26 labels over even a wide bubble leaves a ~43px band — rotation is right
    // there too (an 8-char label cannot fit). The phone case is what must not clip.
    const narrow = computeChartLayout(many, 360);
    expect(narrow.rotateXLabels).toBe(true);
    // Rotated labels need their reserved band — every mark still in bounds.
    expectInBounds(narrow);
  });

  it('one bar per data point, in x order', () => {
    const layout = computeChartLayout(ONE_PIECE, 640);
    expect(layout.bars).toHaveLength(4);
    const xs = layout.bars.map((b) => b.x);
    expect([...xs].sort((a, b) => a - b)).toEqual(xs);
  });

  it('one tick per label, centred in its band', () => {
    const layout = computeChartLayout(ONE_PIECE, 640);
    expect(layout.xTicks.map((t) => t.label)).toEqual(['1997', '1998', '1999', '2000']);
    const xs = layout.xTicks.map((t) => t.x);
    expect([...xs].sort((a, b) => a - b)).toEqual(xs);
  });
});

describe('computeChartLayout — per type', () => {
  it('line draws a path through every point', () => {
    const layout = computeChartLayout(spec({ type: 'line', data: [{ label: 'a', value: 1 }, { label: 'b', value: 4 }, { label: 'c', value: 2 }] }), 640);
    expect(layout.lines).toHaveLength(1);
    expect(layout.lines[0].line.startsWith('M ')).toBe(true);
    expect(layout.lines[0].line.match(/L /g)).toHaveLength(2);
    expect(layout.lines[0].area).toContain('Z');
  });

  it('scatter draws points and NO connecting path', () => {
    const layout = computeChartLayout(spec({ type: 'scatter', data: [{ label: 'a', value: 1 }, { label: 'b', value: 4 }] }), 640);
    expect(layout.points).toHaveLength(2);
    expect(layout.lines).toHaveLength(0);
  });

  it('area fills beneath the line', () => {
    const layout = computeChartLayout(spec({ type: 'area', data: [{ label: 'a', value: 1 }, { label: 'b', value: 3 }] }), 640);
    expect(layout.lines[0].area).toContain('L');
    expect(layout.lines[0].area.endsWith('Z')).toBe(true);
  });

  it('multi-series bars interleave within each band', () => {
    const layout = computeChartLayout(
      spec({
        type: 'bar',
        series: [
          { name: 'a', data: [{ label: 'x', value: 1 }, { label: 'y', value: 2 }] },
          { name: 'b', data: [{ label: 'x', value: 3 }, { label: 'y', value: 4 }] },
        ],
      }),
      640,
    );
    expect(layout.bars).toHaveLength(4);
    expect(layout.legend.map((l) => l.name)).toEqual(['a', 'b']);
    // Within one band the two series sit side by side, never overlapping.
    const band0 = layout.bars.filter((b) => b.pointIndex === 0);
    expect(band0[0].x).toBeLessThan(band0[1].x);
  });

  it('pie slices sum to a full turn and donut leaves a hole', () => {
    const pie = computeChartLayout(spec({ type: 'pie', data: [{ label: 'a', value: 1 }, { label: 'b', value: 3 }] }), 640);
    expect(pie.slices).toHaveLength(2);
    expect(pie.slices.reduce((acc, s) => acc + s.pct, 0)).toBeCloseTo(1, 6);
    expect(pie.slices[1].pct).toBeCloseTo(0.75, 6);
    // A pie wedge is one arc from the centre; a donut is an annulus sector
    // with an OUTER and an INNER arc (two 'A' commands) plus the closing lines.
    const arcCount = (d: string) => (d.match(/A /g) ?? []).length;
    expect(arcCount(pie.slices[0].path)).toBe(1);
    const donut = computeChartLayout(spec({ type: 'donut', data: [{ label: 'a', value: 1 }, { label: 'b', value: 3 }] }), 640);
    expect(arcCount(donut.slices[0].path)).toBe(2);
    expect(donut.slices[0].path).toContain('Z');
  });

  it('every number in a normal layout is finite (the real NaN guard, not a string check)', () => {
    // N2: JSON.stringify renders NaN as `null`, so asserting "not contain NaN"
    // proved nothing. Walk the values instead.
    const layout = computeChartLayout(ONE_PIECE, 640);
    const walk = (v: unknown): void => {
      if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
    };
    walk(layout);
  });

  it('N1: extreme magnitudes never produce a null/NaN axis', () => {
    for (const [lo, hi] of [[5e-324, 1e-323], [-1e308, 1e308], [1e308, 1e308], [-1e308, -5e307]] as const) {
      const s = niceScale(lo, hi);
      expect(Number.isFinite(s.min), `${lo}..${hi} min`).toBe(true);
      expect(Number.isFinite(s.max), `${lo}..${hi} max`).toBe(true);
      expect(Number.isFinite(s.step), `${lo}..${hi} step`).toBe(true);
      expect(s.step).toBeGreaterThan(0);
      expect(s.ticks.length).toBeGreaterThanOrEqual(2);
      for (const t of s.ticks) expect(Number.isFinite(t)).toBe(true);
    }
  });

  it('N1: extreme values still lay out inside the viewBox', () => {
    for (const data of [
      [{ label: 'a', value: 5e-324 }, { label: 'b', value: 1e-323 }],
      [{ label: 'a', value: -1e308 }, { label: 'b', value: 1e308 }],
    ]) {
      const layout = computeChartLayout(spec({ type: 'bar', data }), 640);
      expectInBounds(layout);
    }
  });
});

describe('seriesColor', () => {
  it('cycles the palette and stays in range', () => {
    expect(seriesColor(0)).toBe(CHART_COLORS[0]);
    expect(seriesColor(CHART_COLORS.length)).toBe(CHART_COLORS[0]);
    expect(seriesColor(7)).toBe(CHART_COLORS[7 % CHART_COLORS.length]);
  });

  it('defines at least 4 distinct colours', () => {
    expect(new Set(CHART_COLORS).size).toBe(CHART_COLORS.length);
    expect(CHART_COLORS.length).toBeGreaterThanOrEqual(4);
  });
});