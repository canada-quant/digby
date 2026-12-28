import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseChartSpec, formatChartValue, chartTableFromSpec } from './chart-spec';
import { computeChartLayout, niceScale, seriesColor } from './chart-layout';

describe('chart-spec & chart-layout (native SVG charts)', () => {
  it('parses single-series bar chart and computes finite non-NaN SVG bars', () => {
    const res = parseChartSpec(
      JSON.stringify({
        type: 'bar',
        title: 'Revenue by Quarter',
        xLabel: 'Quarter',
        yLabel: 'USD',
        unit: 'M',
        data: [
          { label: 'Q1', value: 12.5 },
          { label: 'Q2', value: 18 },
          { label: 'Q3', value: 24.2 },
        ],
      })
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.spec.type, 'bar');
    assert.equal(res.spec.series[0].data.length, 3);

    const layout = computeChartLayout(res.spec, 340, false);
    assert.equal(layout.empty, false);
    assert.equal(layout.bars.length, 3);
    for (const bar of layout.bars) {
      assert.ok(Number.isFinite(bar.x) && Number.isFinite(bar.y) && bar.width > 0 && bar.height > 0);
    }
    const tbl = chartTableFromSpec(res.spec);
    assert.deepEqual(tbl.columns, ['Quarter', 'USD']);
    assert.equal(tbl.rows.length, 3);
  });

  it('supports lenient aliases (chartType, labels+values, datasets, doughnut) and hex colors', () => {
    const donut = parseChartSpec(
      JSON.stringify({
        chartType: 'doughnut',
        labels: ['Mobile', 'Web', 'Desktop'],
        values: [45, 35, 20],
      })
    );
    assert.equal(donut.ok, true);
    if (!donut.ok) return;
    assert.equal(donut.spec.type, 'donut');
    const layout = computeChartLayout(donut.spec, 320, true);
    assert.equal(layout.slices.length, 3);
    assert.ok(layout.slices[0].color.startsWith('#'));
    assert.ok(seriesColor(0, false).startsWith('#'));
    assert.ok(seriesColor(1, true).startsWith('#'));
  });

  it('computes multi-series line & area paths cleanly', () => {
    const res = parseChartSpec(
      JSON.stringify({
        kind: 'area',
        series: [
          { name: '2025', data: [{ x: 'Jan', y: 10 }, { x: 'Feb', y: 20 }] },
          { name: '2026', data: [{ x: 'Jan', y: 15 }, { x: 'Feb', y: 30 }] },
        ],
      })
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    const layout = computeChartLayout(res.spec, 360, false);
    assert.equal(layout.lines.length, 2);
    assert.equal(layout.legend.length, 2);
    assert.ok(layout.lines[0].line.startsWith('M '));
    assert.ok(layout.lines[0].area.endsWith('Z'));
  });

  it('degrades gracefully with a fallback table on unsupported type or negative pie', () => {
    const badType = parseChartSpec(
      JSON.stringify({ type: 'radar', data: [{ label: 'A', value: 5 }] })
    );
    assert.equal(badType.ok, false);
    if (badType.ok) return;
    assert.ok(badType.table);
    assert.equal(badType.table?.rows.length, 1);

    const negPie = parseChartSpec(
      JSON.stringify({ type: 'pie', data: [{ label: 'A', value: -3 }, { label: 'B', value: 10 }] })
    );
    assert.equal(negPie.ok, false);
    if (negPie.ok) return;
    assert.ok(negPie.table);
  });

  it('handles pathological ranges in niceScale and compacts chart values', () => {
    const s = niceScale(-1e308, 1e308);
    assert.ok(s.ticks.every((t) => Number.isFinite(t)));
    assert.equal(formatChartValue(1_500_000, '$'), '1.5M$');
    assert.equal(formatChartValue(2500), '2.5k');
  });
});
