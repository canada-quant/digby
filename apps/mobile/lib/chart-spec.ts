/**
 * chart-spec — pure parser for inline ```chart JSON blocks in Digby mobile chat.
 * Mirrors frontend/lib/chart-spec.ts (ticket 8886dd25):
 *   - Supports bar, line, area, scatter, pie, donut + up to 4 multi-series
 *   - Lenient aliases (chartType/kind/chart, datasets, {x,y}/{name,value}, labels+values)
 *   - Fail-safe contract: never throws; degrades to a salvageable data table when possible
 */

export type ChartType = 'bar' | 'line' | 'area' | 'scatter' | 'pie' | 'donut';

export interface ChartPoint {
  label: string;
  value: number;
}

export interface ChartSeries {
  name: string;
  data: ChartPoint[];
}

export interface ChartSpec {
  type: ChartType;
  title?: string;
  xLabel?: string;
  yLabel?: string;
  unit?: string;
  series: ChartSeries[];
}

export interface ChartTable {
  title?: string;
  columns: string[];
  rows: (string | number)[][];
}

export type ChartParseResult =
  | { ok: true; spec: ChartSpec }
  | { ok: false; reason: string; table?: ChartTable };

export const MAX_POINTS = 120;
export const MAX_SERIES = 4;
export const MAX_SPEC_CHARS = 20_000;

const TYPE_ALIASES: Record<string, ChartType> = {
  bar: 'bar',
  bars: 'bar',
  column: 'bar',
  columns: 'bar',
  'bar-chart': 'bar',
  barchart: 'bar',
  line: 'line',
  lines: 'line',
  'line-chart': 'line',
  linechart: 'line',
  area: 'area',
  'area-chart': 'area',
  areachart: 'area',
  scatter: 'scatter',
  scatterplot: 'scatter',
  'scatter-plot': 'scatter',
  dot: 'scatter',
  dots: 'scatter',
  pie: 'pie',
  'pie-chart': 'pie',
  piechart: 'pie',
  donut: 'donut',
  doughnut: 'donut',
  'donut-chart': 'donut',
};

const PIE_TYPES = new Set<ChartType>(['pie', 'donut']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function text(v: unknown, max = 120): string | undefined {
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return undefined;
    if (s.length > max) {
      let cut = s.slice(0, max - 1);
      const last = cut.charCodeAt(cut.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
      return `${cut}…`;
    }
    return s;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim().replace(/,/g, '');
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parsePoint(raw: unknown, index: number): ChartPoint | null {
  if (Array.isArray(raw)) {
    if (raw.length < 2) return null;
    const value = num(raw[1]);
    if (value === null) return null;
    return { label: text(raw[0], 80) ?? `#${index + 1}`, value };
  }
  if (isPlainObject(raw)) {
    const value = num(raw.value ?? raw.y ?? raw.count);
    if (value === null) return null;
    const label = text(raw.label ?? raw.name ?? raw.x ?? raw.category, 80) ?? `#${index + 1}`;
    return { label, value };
  }
  const value = num(raw);
  if (value === null) return null;
  return { label: `#${index + 1}`, value };
}

function parsePoints(raw: unknown): ChartPoint[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: ChartPoint[] = [];
  for (let i = 0; i < raw.length; i++) {
    const p = parsePoint(raw[i], i);
    if (!p) return null;
    out.push(p);
  }
  return out;
}

function fromLabelsValues(root: Record<string, unknown>): ChartPoint[] | null {
  const labels = root.labels;
  const values = root.values;
  if (!Array.isArray(labels) || !Array.isArray(values) || labels.length === 0) return null;
  if (labels.length !== values.length) return null;
  return parsePoints(values.map((v, i) => [labels[i], v]));
}

function parseSeries(root: Record<string, unknown>): ChartSeries[] | null {
  const rawSeries = root.series ?? root.datasets ?? root.dataSets;
  if (Array.isArray(rawSeries) && rawSeries.length > 0 && isPlainObject(rawSeries[0])) {
    const out: ChartSeries[] = [];
    for (let i = 0; i < rawSeries.length; i++) {
      const s = rawSeries[i];
      if (!isPlainObject(s)) return null;
      const points =
        parsePoints(s.data) ??
        fromLabelsValues(s) ??
        (Array.isArray(s.values) ? parsePoints(s.values) : null);
      if (!points) return null;
      out.push({ name: text(s.name ?? s.label ?? s.title, 60) ?? `Series ${i + 1}`, data: points });
    }
    return out;
  }

  const single = parsePoints(root.data) ?? fromLabelsValues(root);
  if (!single) return null;
  const name = text(root.seriesName ?? root.name, 60) ?? text(root.yLabel, 60) ?? 'Value';
  return [{ name, data: single }];
}

export function chartTableFromSpec(spec: ChartSpec): ChartTable {
  return tableFrom(spec.series, spec.xLabel, spec.title);
}

function tableFrom(series: ChartSeries[], xLabel?: string, title?: string): ChartTable {
  const labels = series[0].data.map((p) => p.label);
  const columns = [xLabel || 'Category', ...series.map((s) => s.name)];
  const rows = labels.map((label, idx) => {
    const row: (string | number)[] = [label];
    for (const s of series) {
      const hit = s.data[idx]?.label === label ? s.data[idx] : s.data.find((p) => p.label === label);
      row.push(hit ? hit.value : '');
    }
    return row;
  });
  return { title, columns, rows };
}

export function parseChartSpec(source: string): ChartParseResult {
  if (typeof source !== 'string' || !source.trim()) {
    return { ok: false, reason: 'empty chart spec' };
  }
  const raw = source.trim();
  if (raw.length > MAX_SPEC_CHARS) {
    return { ok: false, reason: `chart spec too large (${raw.length} chars)` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'chart spec is not valid JSON' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: 'chart spec must be a JSON object' };
  }

  const root = parsed;
  const title = text(root.title, 160);
  const xLabel = text(root.xLabel ?? root.x_label ?? root.xAxis, 60);
  const yLabel = text(root.yLabel ?? root.y_label ?? root.yAxis, 60);
  const unit = text(root.unit ?? root.units ?? root.suffix, 16);

  const series = parseSeries(root);
  if (!series) {
    return { ok: false, reason: 'chart spec has no usable data' };
  }
  if (series.length > MAX_SERIES) {
    return {
      ok: false,
      reason: `too many series (${series.length} > ${MAX_SERIES})`,
      table: tableFrom(series.slice(0, MAX_SERIES), xLabel, title),
    };
  }
  for (const s of series) {
    if (s.data.length > MAX_POINTS) {
      return {
        ok: false,
        reason: `too many points (${s.data.length} > ${MAX_POINTS})`,
        table: tableFrom(series, xLabel, title),
      };
    }
  }

  if (series.length > 1) {
    const reference = series[0].data.map((p) => p.label).join('\u0000');
    const misaligned = series.find((s) => s.data.map((p) => p.label).join('\u0000') !== reference);
    if (misaligned) {
      return {
        ok: false,
        reason: 'series must share the same labels in the same order',
        table: tableFrom(series, xLabel, title),
      };
    }
  }

  const rawType = text(root.type ?? root.chartType ?? root.kind ?? root.chart, 40);
  if (!rawType) {
    return { ok: false, reason: 'chart spec has no type', table: tableFrom(series, xLabel, title) };
  }
  const key = rawType.toLowerCase().replace(/[\s_]+/g, '-');
  const type = Object.prototype.hasOwnProperty.call(TYPE_ALIASES, key) ? TYPE_ALIASES[key] : undefined;
  if (!type || typeof type !== 'string') {
    return {
      ok: false,
      reason: `unsupported chart type "${rawType}"`,
      table: tableFrom(series, xLabel, title),
    };
  }

  if (PIE_TYPES.has(type)) {
    if (series.length > 1) {
      return {
        ok: false,
        reason: 'a pie/donut chart takes one series',
        table: tableFrom(series, xLabel, title),
      };
    }
    if (series[0].data.some((p) => p.value < 0)) {
      return {
        ok: false,
        reason: 'a pie/donut chart cannot show negative values',
        table: tableFrom(series, xLabel, title),
      };
    }
    if (series[0].data.every((p) => p.value === 0)) {
      return {
        ok: false,
        reason: 'a pie/donut chart needs a non-zero value',
        table: tableFrom(series, xLabel, title),
      };
    }
  }

  return {
    ok: true,
    spec: { type, title, xLabel, yLabel, unit, series },
  };
}

export function formatChartValue(value: number, unit?: string): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  let core: string;
  if (abs >= 1_000_000_000) core = `${trimZeros(value / 1_000_000_000)}B`;
  else if (abs >= 1_000_000) core = `${trimZeros(value / 1_000_000)}M`;
  else if (abs >= 1_000) core = `${trimZeros(value / 1_000)}k`;
  else if (Number.isInteger(value)) core = String(value);
  else core = trimZeros(value);
  return unit ? `${core}${unit}` : core;
}

function trimZeros(n: number): string {
  const s = n.toFixed(2);
  return s.replace(/\.?0+$/, '');
}
