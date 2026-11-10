'use client';

/**
 * MarkdownChart — the inline chart renderer (ticket 8886dd25).
 *
 * A model answer that contains a fenced ```chart block with a ChartSpec JSON
 * body renders HERE, as a real SVG chart in the message bubble. Before this
 * ticket there was no visual path at all: asking for "a bar graph" produced
 * prose plus a Markdown table, and a ```mermaid fence rendered as plain code.
 *
 * Design notes (why it looks like this):
 *  - Hand-rolled SVG, no chart library. recharts IS a dependency but it is
 *    hook/layout-driven and does not render deterministically under
 *    `renderToStaticMarkup` — the repo's markdown tests are node-environment
 *    SSR, and a chart that is invisible to SSR would be invisible in the test
 *    that proves it works. Plain SVG renders identically on server and client,
 *    has zero JS cost per message, and cannot execute model-authored markup.
 *  - Geometry lives in lib/chart-layout.ts (pure, testable). This file only
 *    paints. NO string from the model is ever used as HTML or as an SVG
 *    attribute value other than escaped text — `path`/`x`/`y` all come from
 *    numbers we computed.
 *  - Fail-safe is the CALLER's contract (see markdown-content.tsx): a spec
 *    that will not parse never reaches this component.
 *  - Accessible fallback: a <details> data table is always rendered next to
 *    the SVG (visually collapsed), so a screen-reader user, a colour-blind
 *    user, and anyone who wants exact numbers all get the data.
 */

import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatChartValue, parseChartSpec, type ChartParseResult, type ChartSpec } from '@/lib/chart-spec';
import { computeChartLayout, seriesColor } from '@/lib/chart-layout';
import { MarkdownCodeBlock } from './markdown-code-block';

/** SSR/first-paint width; replaced by the measured width once mounted. */
const DEFAULT_WIDTH = 640;
const MIN_WIDTH = 240;

export interface MarkdownChartProps {
  /** Raw body of the ```chart fence (JSON). */
  source: string;
}

/** The y-axis label column is narrow on phones; keep tick text short. */
function Ticks({ layout, spec }: { layout: ReturnType<typeof computeChartLayout>; spec: ChartSpec }) {
  return (
    <>
      {layout.yTicks.map((tick) => (
        <g key={`y-${tick.value}`}>
          <line
            x1={layout.plot.left}
            x2={layout.plot.left + layout.plot.width}
            y1={tick.y}
            y2={tick.y}
            stroke="currentColor"
            strokeOpacity={tick.value === 0 ? 0.28 : 0.12}
            strokeDasharray={tick.value === 0 ? undefined : '3 4'}
          />
          <text
            x={layout.plot.left - 8}
            y={tick.y}
            textAnchor="end"
            dominantBaseline="middle"
            fill="currentColor"
            fillOpacity={0.62}
            fontSize={10.5}
          >
            {formatChartValue(tick.value)}
          </text>
        </g>
      ))}
      {layout.xTicks.map((tick) => (
        <text
          key={`x-${tick.index}`}
          x={tick.x}
          y={layout.plot.top + layout.plot.height + 14}
          textAnchor={layout.rotateXLabels ? 'end' : 'middle'}
          transform={layout.rotateXLabels ? `rotate(-38 ${tick.x} ${layout.plot.top + layout.plot.height + 14})` : undefined}
          fill="currentColor"
          fillOpacity={0.62}
          fontSize={10.5}
        >
          {tick.label}
        </text>
      ))}
      {spec.xLabel && (
        <text
          x={layout.plot.left + layout.plot.width / 2}
          y={layout.height - 4}
          textAnchor="middle"
          fill="currentColor"
          fillOpacity={0.5}
          fontSize={10.5}
        >
          {spec.xLabel}
        </text>
      )}
    </>
  );
}

type Hover = { key: string; x: number; y: number; title: string; value: string } | null;

export const MarkdownChart = memo(function MarkdownChart({ source }: MarkdownChartProps) {
  const result = useMemo(() => parseSpecSafe(source), [source]);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [hover, setHover] = useState<Hover>(null);
  const tableId = useId();

  // Responsive: track the bubble's real width (mobile → narrow, desktop →
  // wide). ResizeObserver is progressive enhancement — SSR keeps DEFAULT_WIDTH
  // and the SVG uses preserveAspectRatio + w-full, so nothing clips.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const next = Math.max(MIN_WIDTH, Math.round(el.clientWidth || DEFAULT_WIDTH));
      setWidth((prev) => (Math.abs(prev - next) > 8 ? next : prev));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  if (!result.ok) {
    return <ChartFallback reason={result.reason} table={result.table} source={source} />;
  }

  const spec = result.spec;
  const layout = computeChartLayout(spec, width);
  const isPie = spec.type === 'pie' || spec.type === 'donut';
  const ariaLabel = spec.title
    ? `${spec.type} chart: ${spec.title}`
    : `${spec.type} chart of ${spec.series[0]?.data.length ?? 0} values`;

  return (
    <figure
      data-markdown-chart={spec.type}
      className="my-4 rounded-[14px] border border-line bg-raised p-3 sm:p-4"
    >
      {spec.title && (
        <figcaption className="mb-1 text-[13.5px] font-semibold text-ink">{spec.title}</figcaption>
      )}
      <div ref={wrapRef} className="relative w-full text-ink-3">
        <svg
          role="img"
          aria-label={ariaLabel}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          width="100%"
          height={layout.height}
          preserveAspectRatio="xMidYMid meet"
          className="block w-full overflow-visible"
          style={{ maxHeight: layout.height }}
        >
          {!isPie && <Ticks layout={layout} spec={spec} />}

          {/* Bars */}
          {layout.bars.map((bar) => (
            <rect
              key={`b-${bar.seriesIndex}-${bar.pointIndex}`}
              x={bar.x}
              y={bar.y}
              width={bar.width}
              height={bar.height}
              rx={2}
              fill={seriesColor(bar.seriesIndex)}
              fillOpacity={hover?.key === `bar:${bar.seriesIndex}:${bar.pointIndex}` ? 1 : 0.88}
              onMouseEnter={() =>
                setHover({
                  key: `bar:${bar.seriesIndex}:${bar.pointIndex}`,
                  x: bar.x + bar.width / 2,
                  y: bar.y,
                  title: spec.series.length > 1 ? `${bar.seriesName} · ${bar.label}` : bar.label,
                  value: formatChartValue(bar.value, spec.unit),
                })
              }
              onMouseLeave={() => setHover(null)}
            />
          ))}

          {/* Line / area paths */}
          {layout.lines.map((line) => (
            <g key={`l-${line.seriesIndex}`}>
              {spec.type === 'area' && (
                <path d={line.area} fill={seriesColor(line.seriesIndex)} fillOpacity={0.18} stroke="none" />
              )}
              <path
                d={line.line}
                fill="none"
                stroke={seriesColor(line.seriesIndex)}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </g>
          ))}

          {/* Dots (scatter always; line/area only when sparse enough to read) */}
          {layout.points
            .filter(() => spec.type === 'scatter' || (spec.series[0]?.data.length ?? 0) <= 24)
            .map((point) => (
              <circle
                key={`p-${point.seriesIndex}-${point.label}-${point.x}`}
                cx={point.x}
                cy={point.y}
                r={spec.type === 'scatter' ? 4.5 : 3}
                fill={seriesColor(point.seriesIndex)}
                onMouseEnter={() =>
                  setHover({
                    key: `pt:${point.seriesIndex}:${point.label}`,
                    x: point.x,
                    y: point.y,
                    title: spec.series.length > 1 ? `${point.seriesName} · ${point.label}` : point.label,
                    value: formatChartValue(point.value, spec.unit),
                  })
                }
                onMouseLeave={() => setHover(null)}
              />
            ))}

          {/* Pie / donut slices + inline percentage labels */}
          {layout.slices.map((slice) => (
            <g key={`s-${slice.index}`}>
              <path
                d={slice.path}
                fill={slice.color}
                fillOpacity={0.9}
                stroke="var(--raised)"
                strokeWidth={1}
                onMouseEnter={() =>
                  setHover({
                    key: `sl:${slice.index}`,
                    x: slice.cx,
                    y: slice.cy,
                    title: slice.label,
                    value: `${formatChartValue(slice.value, spec.unit)} · ${Math.round(slice.pct * 100)}%`,
                  })
                }
                onMouseLeave={() => setHover(null)}
              />
              {slice.pct >= 0.06 && (
                <text
                  x={slice.cx}
                  y={slice.cy}
                  textAnchor="middle"
                  dominantBaseline="middle"
                  fontSize={11}
                  fill="#fff"
                  style={{ pointerEvents: 'none' }}
                >
                  {Math.round(slice.pct * 100)}%
                </text>
              )}
            </g>
          ))}

          {/* Y axis title */}
          {!isPie && spec.yLabel && (
            <text
              x={12}
              y={layout.plot.top - 4}
              fill="currentColor"
              fillOpacity={0.5}
              fontSize={10.5}
            >
              {spec.yLabel}
            </text>
          )}
        </svg>

        {hover && (
          <div
            role="status"
            className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-[calc(100%+8px)] whitespace-nowrap rounded-md border border-line bg-raised px-2 py-1 text-[11.5px] text-ink shadow-[var(--shadow)]"
            style={{ left: hover.x, top: Math.max(hover.y, 14) }}
          >
            <span className="text-ink-3">{hover.title}</span>{' '}
            <span className="font-semibold tabular-nums">{hover.value}</span>
          </div>
        )}
      </div>

      {/* Legend — multi-series bars/lines, and pie/donut categories */}
      {layout.legend.length > 1 && (
        <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-ink-3">
          {layout.legend.map((entry, i) => (
            <li key={`lg-${entry.name}-${i}`} className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block h-2 w-2 shrink-0 rounded-[3px]"
                style={{ backgroundColor: seriesColor(entry.index) }}
              />
              {entry.name}
            </li>
          ))}
        </ul>
      )}

      {/* Accessible data table — always present, visually collapsed. */}
      <details className="mt-2">
        <summary className="cursor-pointer select-none text-[11.5px] text-ink-3 hover:text-ink">
          View data table
        </summary>
        <div className="mt-2 overflow-x-auto" id={tableId}>
          <table className="w-full caption-bottom font-sans text-[12.5px] leading-normal tabular-nums">
            <thead>
              <tr>
                <th className="px-2 py-1 text-left font-semibold text-ink">{spec.xLabel || 'Category'}</th>
                {spec.series.map((s) => (
                  <th key={`h-${s.name}`} className="px-2 py-1 text-right font-semibold text-ink">
                    {s.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(spec.series[0]?.data ?? []).map((point, rowIndex) => (
                <tr key={`r-${point.label}-${rowIndex}`} className="border-t border-line">
                  <td className="px-2 py-1 text-left text-ink-2">{point.label}</td>
                  {spec.series.map((s) => (
                    <td key={`c-${s.name}-${rowIndex}`} className="px-2 py-1 text-right text-ink-2">
                      {s.data[rowIndex] ? formatChartValue(s.data[rowIndex].value, spec.unit) : '—'}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
});

/** Local guard so a render-time throw can never take down a bubble. */
function parseSpecSafe(source: string): ChartParseResult {
  try {
    return parseChartSpec(source);
  } catch {
    return { ok: false, reason: 'chart could not be read' };
  }
}

/**
 * Safe degradation (acceptance 3): when the spec cannot be charted but the
 * DATA survived, show the data as a real table (never raw JSON in prose).
 * When nothing survived, show the plain code block — the pre-ticket behaviour
 * — so an unparseable fence still reads as code, exactly as before.
 */
function ChartFallback({
  reason,
  table,
  source,
}: {
  reason: string;
  table?: ChartReportTable;
  source: string;
}) {
  if (!table) {
    return <MarkdownCodeBlockShim code={source} />;
  }
  return (
    <figure data-markdown-chart-fallback="1" className="my-4 rounded-[14px] border border-line bg-raised p-3 sm:p-4">
      <figcaption className="mb-2 text-[12px] text-ink-3">
        {table.title ? <span className="font-semibold text-ink">{table.title} · </span> : null}
        Chart not rendered ({reason}) — the data:
      </figcaption>
      <div className="overflow-x-auto" style={{ WebkitOverflowScrolling: 'touch' }}>
        <table className="w-full caption-bottom font-sans text-[12.5px] leading-normal tabular-nums min-w-[320px]">
          <thead>
            <tr>
              {table.columns.map((c, i) => (
                <th
                  key={`fb-h-${c}-${i}`}
                  className={`px-2 py-1 font-semibold text-ink ${i === 0 ? 'text-left' : 'text-right'}`}
                >
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, ri) => (
              <tr key={`fb-r-${ri}`} className="border-t border-line">
                {row.map((cell, ci) => (
                  <td
                    key={`fb-c-${ri}-${ci}`}
                    className={`px-2 py-1 text-ink-2 ${ci === 0 ? 'text-left' : 'text-right'}`}
                  >
                    {typeof cell === 'number' ? formatChartValue(cell) : cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

type ChartReportTable = NonNullable<Extract<ChartParseResult, { ok: false }>['table']>;

/**
 * The ordinary code block. Before this ticket a ```chart fence rendered here
 * (as highlighted JSON); when nothing about the spec is recoverable we go back
 * to exactly that, so an unusable fence still reads as code.
 */
function MarkdownCodeBlockShim({ code }: { code: string }) {
  return <MarkdownCodeBlock language="json" code={code} />;
}