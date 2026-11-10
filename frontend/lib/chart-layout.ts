/**
 * chart-layout — pure geometry for the inline chart renderer (ticket 8886dd25).
 *
 * Split out from the React component on purpose: everything here is a plain
 * function of (spec, width) → numbers and path strings, so the shapes can be
 * asserted in a node-environment test with no DOM. The component only maps
 * this layout onto SVG elements.
 *
 * No strings from the model ever become markup here — labels are text nodes,
 * and only `d` attributes are built from numbers we computed.
 */

import { ChartSpec, MAX_SERIES } from './chart-spec';

/** Series colours: mid-lightness OKLCH so they stay legible on light AND dark. */
export const CHART_COLORS = [
  'oklch(0.58 0.17 258)',
  'oklch(0.62 0.15 150)',
  'oklch(0.70 0.15 70)',
  'oklch(0.60 0.19 22)',
];

export function seriesColor(index: number): string {
  return CHART_COLORS[index % CHART_COLORS.length];
}

export interface Tick {
  value: number;
  y: number;
  label: string;
}

export interface XTick {
  label: string;
  x: number;
  index: number;
}

export interface BarRect {
  seriesIndex: number;
  seriesName: string;
  pointIndex: number;
  x: number;
  y: number
  width: number;
  height: number;
  value: number;
  label: string;
}

export interface PlotPoint {
  seriesIndex: number;
  seriesName: string;
  x: number;
  y: number;
  value: number;
  label: string;
}

export interface LinePath {
  seriesIndex: number;
  seriesName: string;
  line: string;
  area: string;
  points: PlotPoint[];
}

export interface Slice {
  seriesIndex: number;
  index: number;
  label: string;
  value: number;
  pct: number;
  path: string;
  cx: number;
  cy: number;
  labelX: number;
  labelY: number;
  color: string;
}

export interface ChartLayout {
  width: number;
  height: number;
  plot: { left: number; top: number; width: number; height: number };
  yTicks: Tick[];
  xTicks: XTick[];
  rotateXLabels: boolean;
  bars: BarRect[];
  lines: LinePath[];
  points: PlotPoint[];
  slices: Slice[];
  legend: { name: string; index: number }[];
  /** True when no data at all could be laid out. */
  empty: boolean;
}

/** Standard "nice ticks" — human axis values (1/2/2.5/5 × 10^n). */
export function niceScale(
  dataMin: number,
  dataMax: number,
  tickTarget = 5,
): { min: number; max: number; step: number; ticks: number[] } {
  // Guard the extremes (adversarial review N1): subnormal magnitudes make
  // log10 → -Infinity and mag → 0, and 1e308 spans overflow Math.floor when
  // divided by a tiny step. Both produced a null/NaN axis, and JSON.stringify
  // renders NaN as `null`, so a "no NaN" assertion could not see it.
  const finite = (n: number) => (Number.isFinite(n) ? n : 0);
  let min = Math.min(0, finite(dataMin));
  let max = Math.max(0, finite(dataMax));
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    min = 0;
    max = 1;
  }
  if (min === max) {
    // A single repeated value (or all zeroes) still needs a real axis span.
    if (max === 0) max = 1;
    else if (max > 0) min = 0;
    else {
      min = max * 2;
      max = 0;
    }
  }
  const range = max - min;
  // The span ITSELF can be unrepresentable (min=-1e308, max=1e308 → Infinity).
  // A non-finite range poisons every downstream division into NaN, so fall
  // back to a plain 0..1 axis — the numbers are still shown in the data table.
  if (!Number.isFinite(range) || range <= 0) return { min: 0, max: 1, step: 1, ticks: [0, 1] };
  const rawStep = range / Math.max(1, tickTarget);
  let mag = Math.pow(10, Math.floor(Math.log10(Math.abs(rawStep) || 1)));
  if (!Number.isFinite(mag) || mag <= 0) mag = 1;
  let norm = rawStep / mag;
  if (!Number.isFinite(norm) || norm <= 0) norm = 1;
  let step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  // The span itself can exceed the representable step grid; widen the step
  // until min/step and max/step are both finite and tractable.
  let guard = 0;
  while (
    (!Number.isFinite(step) || step <= 0 || !Number.isFinite(min / step) || !Number.isFinite(max / step) || Math.abs(max / step) > 1e9) &&
    guard++ < 40
  ) {
    step = step > 0 && Number.isFinite(step) ? step * 10 : 1;
  }
  if (!Number.isFinite(step) || step <= 0) return { min: 0, max: 1, step: 1, ticks: [0, 1] };
  const niceMin = Math.floor(min / step) * step;
  const niceMax = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = niceMin; v <= niceMax + step / 2; v += step) {
    if (!Number.isFinite(v)) break;
    // Round only within the range where `v * 1e6` cannot overflow to Infinity
    // (a 1e308 tick would otherwise be stored as Infinity — review N1).
    const rounded = Math.abs(v) < 1e15 ? Math.round(v * 1e6) / 1e6 : v;
    ticks.push(rounded);
    if (ticks.length > 24) break; // runaway guard on pathological ranges
  }
  if (ticks.length < 2) return { min: 0, max: 1, step: 1, ticks: [0, 1] };
  return { min: niceMin, max: niceMax, step, ticks };
}

function allValues(spec: ChartSpec): number[] {
  const out: number[] = [];
  for (const s of spec.series) for (const p of s.data) out.push(p.value);
  return out;
}

/** Rotate x labels when they would otherwise collide. */
function needsRotation(labels: string[], band: number): boolean {
  if (band >= 64) return false;
  return labels.some((l) => l.length > 5) || labels.length > 8;
}

function arcPath(cx: number, cy: number, rOuter: number, rInner: number, start: number, end: number): string {
  const large = end - start > Math.PI ? 1 : 0;
  const x0 = cx + rOuter * Math.cos(start);
  const y0 = cy + rOuter * Math.sin(start);
  const x1 = cx + rOuter * Math.cos(end);
  const y1 = cy + rOuter * Math.sin(end);
  if (rInner <= 0) {
    return `M ${cx} ${cy} L ${r0(x0)} ${r0(y0)} A ${rOuter} ${rOuter} 0 ${large} 1 ${r0(x1)} ${r0(y1)} Z`;
  }
  const i0 = cx + rInner * Math.cos(end);
  const i1 = cy + rInner * Math.sin(end);
  const j0 = cx + rInner * Math.cos(start);
  const j1 = cy + rInner * Math.sin(start);
  return [
    `M ${r0(x0)} ${r0(y0)}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${r0(x1)} ${r0(y1)}`,
    `L ${r0(i0)} ${r0(i1)}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${r0(j0)} ${r0(j1)}`,
    'Z',
  ].join(' ');
}

const r0 = (n: number) => Math.round(n * 100) / 100;

/**
 * Compute the full SVG layout for a parsed spec at a given pixel width.
 * Deterministic and side-effect free (SSR-safe).
 */
export function computeChartLayout(spec: ChartSpec, width: number): ChartLayout {
  const w = Math.max(240, Math.round(width));
  const labels = spec.series[0]?.data.map((p) => p.label) ?? [];
  const isEmpty = labels.length === 0;
  const isPie = spec.type === 'pie' || spec.type === 'donut';

  if (isPie) return pieLayout(spec, w);
  if (isEmpty) {
    return {
      width: w,
      height: 200,
      plot: { left: 0, top: 0, width: w, height: 200 },
      yTicks: [],
      xTicks: [],
      rotateXLabels: false,
      bars: [],
      lines: [],
      points: [],
      slices: [],
      legend: [],
      empty: true,
    };
  }

  const values = allValues(spec);
  const scale = niceScale(Math.min(...values), Math.max(...values));
  const rotateXLabels = needsRotation(labels, (w - 64) / labels.length);

  const left = 56;
  const right = 16;
  const top = 16;
  const bottom = (rotateXLabels ? 58 : 34) + (spec.xLabel ? 18 : 0);
  const height = Math.max(220, Math.min(360, Math.round(w * 0.5))) + (rotateXLabels ? 24 : 0);
  const plot = {
    left,
    top,
    width: Math.max(40, w - left - right),
    height: Math.max(60, height - top - bottom),
  };

  const yFor = (value: number): number => {
    const span = scale.max - scale.min || 1;
    const t = (value - scale.min) / span;
    // Values outside the computed axis span (only reachable when the real
    // range is unrepresentable, e.g. ±1e308) project to ±Infinity. Clamp to the
    // plot so geometry stays finite and inside the viewBox — the exact numbers
    // always remain available in the data table.
    if (!Number.isFinite(t)) return plot.top + plot.height;
    const clamped = Math.max(0, Math.min(1, t));
    return plot.top + plot.height - clamped * plot.height;
  };

  const yTicks: Tick[] = scale.ticks.map((value) => ({
    value,
    y: yFor(value),
    label: '',
  }));

  const band = plot.width / labels.length;
  const xTicks: XTick[] = labels.map((label, index) => ({
    label,
    x: plot.left + band * (index + 0.5),
    index,
  }));

  const seriesCount = Math.min(spec.series.length, MAX_SERIES);
  const layout: ChartLayout = {
    width: w,
    height,
    plot,
    yTicks,
    xTicks,
    rotateXLabels,
    bars: [],
    lines: [],
    points: [],
    slices: [],
    legend: seriesCount > 1 ? spec.series.slice(0, seriesCount).map((s, i) => ({ name: s.name, index: i })) : [],
    empty: false,
  };

  if (spec.type === 'bar') {
    const groupPad = Math.min(band * 0.24, 14);
    const usable = Math.max(2, band - groupPad);
    const barW = Math.max(1.5, usable / seriesCount);
    const zeroY = yFor(Math.max(scale.min, Math.min(0, scale.max)));
    for (let si = 0; si < seriesCount; si++) {
      const series = spec.series[si];
      series.data.forEach((point, pi) => {
        if (pi >= labels.length) return;
        const groupX = plot.left + band * pi + groupPad / 2 + barW * si;
        const valueY = yFor(point.value);
        const y = Math.min(valueY, zeroY);
        const h = Math.max(1, Math.abs(zeroY - valueY));
        layout.bars.push({
          seriesIndex: si,
          seriesName: series.name,
          pointIndex: pi,
          x: r0(groupX),
          y: r0(y),
          width: r0(Math.max(1, barW - (seriesCount > 1 ? 1 : 0))),
          height: r0(h),
          value: point.value,
          label: point.label,
        });
      });
    }
  } else {
    // line | area | scatter — same point geometry, different painting.
    for (let si = 0; si < seriesCount; si++) {
      const series = spec.series[si];
      const points: PlotPoint[] = series.data
        .slice(0, labels.length)
        .map((point, pi) => ({
          seriesIndex: si,
          seriesName: series.name,
          x: r0(plot.left + band * (pi + 0.5)),
          y: r0(yFor(point.value)),
          value: point.value,
          label: point.label,
        }));
      layout.points.push(...points);
      if (spec.type === 'scatter' || points.length === 0) continue;
      const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
      const baseY = r0(yFor(Math.max(scale.min, Math.min(0, scale.max))));
      const area = `${line} L ${points[points.length - 1].x} ${baseY} L ${points[0].x} ${baseY} Z`;
      layout.lines.push({ seriesIndex: si, seriesName: series.name, line, area, points });
    }
  }

  return layout;
}

function pieLayout(spec: ChartSpec, w: number): ChartLayout {
  const points = spec.series[0]?.data ?? [];
  const total = points.reduce((acc, p) => acc + Math.max(0, p.value), 0);
  const height = Math.max(200, Math.min(320, Math.round(w * 0.55)));
  const size = Math.min(w, height);
  const cx = w / 2;
  const cy = height / 2;
  const rOuter = Math.max(30, size / 2 - 18);
  const rInner = spec.type === 'donut' ? rOuter * 0.56 : 0;

  const slices: Slice[] = [];
  if (total > 0) {
    let angle = -Math.PI / 2; // start at 12 o'clock
    points.forEach((point, index) => {
      const value = Math.max(0, point.value);
      const sweep = (value / total) * Math.PI * 2;
      const end = angle + sweep;
      // A full-circle single slice cannot be drawn as one arc — nudge the end.
      const safeEnd = sweep >= Math.PI * 2 - 1e-6 ? end - 1e-4 : end;
      const mid = angle + sweep / 2;
      const labelR = rInner > 0 ? (rOuter + rInner) / 2 : rOuter * 0.62;
      slices.push({
        seriesIndex: 0,
        index,
        label: point.label,
        value,
        pct: total > 0 ? value / total : 0,
        path: arcPath(cx, cy, rOuter, rInner, angle, safeEnd),
        cx: r0(cx + Math.cos(mid) * labelR),
        cy: r0(cy + Math.sin(mid) * labelR),
        labelX: r0(cx),
        labelY: r0(cy),
        color: seriesColor(index),
      });
      angle = end;
    });
  }

  return {
    width: w,
    height,
    plot: { left: 0, top: 0, width: w, height },
    yTicks: [],
    xTicks: [],
    rotateXLabels: false,
    bars: [],
    lines: [],
    points: [],
    slices,
    legend: points.slice(0, 8).map((p, i) => ({ name: p.label, index: i })),
    empty: slices.length === 0,
  };
}