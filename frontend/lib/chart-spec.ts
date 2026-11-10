/**
 * chart-spec — the ONE schema for an inline chart in a chat answer.
 *
 * Ticket 8886dd25 (owner: "shouldn't we (digby) have an in-chat rendered
 * display, graphs, charts, many different visuals with simple ui?"). Before
 * this, a model asked for a bar graph answered "Here's the graph" and shipped
 * a Markdown table — there was no visual path at all, and a ```mermaid fence
 * rendered as plain code. The chat markdown renderer now dispatches the
 * `chart` fence here.
 *
 * WHAT THE MODEL EMITS (a fenced ```chart block containing JSON):
 *
 *   ```chart
 *   {
 *     "type": "bar",
 *     "title": "One Piece volumes released per year",
 *     "xLabel": "Year",
 *     "yLabel": "Volumes",
 *     "data": [
 *       { "label": "1997", "value": 1 },
 *       { "label": "1998", "value": 3 }
 *     ]
 *   }
 *   ```
 *
 * Supported `type`: bar | line | area | scatter | pie | donut.
 *
 * Multi-series (bar/line/area — all series share the same labels):
 *
 *   { "type": "line",
 *     "series": [ { "name": "2025", "data": [...] }, { "name": "2026", "data": [...] } ] }
 *
 * Lenient aliases on purpose: models drift, and a strict-only parser turns a
 * small deviation into "the graph didn't render" — the exact complaint this
 * ticket exists to fix. We accept `chartType` / `kind` for `type`, `datasets`
 * for `series`, `{x,y}` / `{name,value}` for `{label,value}`, `[label, value]`
 * pairs, and top-level `labels` + `values` arrays.
 *
 * FAIL-SAFE CONTRACT (acceptance 3): parseChartSpec NEVER throws. Anything it
 * cannot render returns ok:false, and — when the data itself was salvageable —
 * a `table` so the answer degrades to a real data table instead of raw JSON.
 * The renderer falls back to the ordinary code block when even that fails, so
 * a bad spec can never break a bubble or leak markup.
 *
 * SECURITY (acceptance 5): this module only ever produces strings and finite
 * numbers. There is no HTML, no SVG source, and no script from the model —
 * the renderer builds every element itself, so a hostile "spec" cannot inject
 * markup. React escapes the label text.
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
  /** 1..MAX_SERIES series, each with 1..MAX_POINTS points. */
  series: ChartSeries[];
}

/** Column/row shape handed to the accessible fallback table. */
export interface ChartTable {
  title?: string;
  columns: string[];
  rows: (string | number)[][];
}

export type ChartParseResult =
  | { ok: true; spec: ChartSpec }
  | { ok: false; reason: string; table?: ChartTable };

/** Per-series point cap — beyond this an inline chart is unreadable anyway. */
export const MAX_POINTS = 120;
/** Series cap (grouped bars / multi-line). */
export const MAX_SERIES = 4;
/** Hard cap on the fenced block we are willing to parse (a truncated stream). */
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

/** Trim + length-cap a model-provided label. Never returns markup-bearing data. */
function text(v: unknown, max = 120): string | undefined {
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return undefined;
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

/** Numeric coercion — accepts numbers and numeric strings, rejects everything else. */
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

/** One data point from any of the accepted shapes. */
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
  // A bare number list ("values": [1,2,3]) — label from position.
  const value = num(raw);
  if (value === null) return null;
  return { label: `#${index + 1}`, value };
}

function parsePoints(raw: unknown): ChartPoint[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: ChartPoint[] = [];
  for (let i = 0; i < raw.length; i++) {
    const p = parsePoint(raw[i], i);
    if (!p) return null; // one bad point fails the whole series — never render a lie
    out.push(p);
  }
  return out;
}

/** Zip top-level `labels` + `values` (a shape models reach for naturally). */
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
      // EVERY element, not just the first (adversarial review B1): a trailing
      // null a drifting model emits must refuse the spec, not throw. This
      // module's contract is "never throws" and it is the safety boundary.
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

  // Single-series shapes: `data`, or `labels`+`values`.
  const single = parsePoints(root.data) ?? fromLabelsValues(root);
  if (!single) return null;
  const name =
    text(root.seriesName ?? root.name, 60) ??
    text(root.yLabel, 60) ??
    'Value';
  return [{ name, data: single }];
}

function tableFrom(series: ChartSeries[], xLabel?: string, title?: string): ChartTable {
  const labels = series[0].data.map((p) => p.label);
  const columns = [xLabel || 'Category', ...series.map((s) => s.name)];
  const rows = labels.map((label) => {
    const row: (string | number)[] = [label];
    for (const s of series) {
      const hit = s.data.find((p) => p.label === label);
      row.push(hit ? hit.value : '');
    }
    return row;
  });
  return { title, columns, rows };
}

/**
 * Parse the body of a ```chart fence. Pure and total: returns a result, never
 * throws, never returns partial markup.
 */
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
    // A half-streamed or hand-written block is not an error the user should
    // see — the caller renders the ordinary code block instead.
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

  // Multi-series charts share ONE x axis, so every series must carry the same
  // labels in the same order (adversarial review N3). Geometry ignores labels,
  // so a misaligned spec rendered a WRONG chart (series B's values drawn under
  // series A's ticks) and the fallback table silently dropped rows. Refuse it.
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
    // A pie of negatives is meaningless — fall back rather than draw a lie.
    if (series[0].data.some((p) => p.value < 0)) {
      return {
        ok: false,
        reason: 'a pie/donut chart cannot show negative values',
        table: tableFrom(series, xLabel, title),
      };
    }
    if (series[0].data.every((p) => p.value === 0)) {
      return { ok: false, reason: 'a pie/donut chart needs a non-zero value', table: tableFrom(series, xLabel, title) };
    }
  }

  return {
    ok: true,
    spec: { type, title, xLabel, yLabel, unit, series },
  };
}

/** Compact, human number formatting for axis ticks and value labels. */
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