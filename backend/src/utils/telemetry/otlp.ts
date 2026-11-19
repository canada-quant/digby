/**
 * OTLP/HTTP JSON encoding + an in-memory metric registry (roadmap SEC-6).
 * Pure: records in, the exact JSON bodies `/v1/traces`, `/v1/metrics` and
 * `/v1/logs` accept out. No dependency on any OpenTelemetry package.
 *
 * Encoding rules followed (opentelemetry-proto JSON mapping):
 *   - traceId / spanId are lowercase HEX strings (not base64);
 *   - 64-bit integers (timestamps, counts, intValue) are DECIMAL STRINGS;
 *   - enums are integers: SpanKind INTERNAL 1 / SERVER 2 / CLIENT 3,
 *     Status UNSET 0 / OK 1 / ERROR 2, AggregationTemporality CUMULATIVE 2,
 *     SeverityNumber DEBUG 5 / INFO 9 / WARN 13 / ERROR 17;
 *   - attributes are KeyValue lists of AnyValue ({stringValue}|{boolValue}|
 *     {intValue}|{doubleValue}|{arrayValue}).
 *
 * Metrics are CUMULATIVE (the Prometheus / OTel Collector default): each
 * export sends every series' running total since it was first seen, so a
 * failed export loses nothing — the next one carries the same totals. Series
 * per instrument are capped (MAX_SERIES); overflow is counted, never grown.
 */
import type { AttrValue } from './privacy';

export const SPAN_KIND = { INTERNAL: 1, SERVER: 2, CLIENT: 3 } as const;
export type SpanKind = (typeof SPAN_KIND)[keyof typeof SPAN_KIND];
export const STATUS_CODE = { UNSET: 0, OK: 1, ERROR: 2 } as const;
export const AGGREGATION_CUMULATIVE = 2;
export const SEVERITY = { DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17 } as const;

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  startMs: number;
  endMs: number;
  attributes: Record<string, AttrValue>;
  status: { code: number; message?: string };
}

export interface LogRecordInput {
  timeMs: number;
  severityNumber: number;
  severityText: string;
  body: string;
  attributes: Record<string, AttrValue>;
  traceId?: string;
  spanId?: string;
}

export interface InstrumentationScope { name: string; version?: string }

/** Unix-epoch milliseconds → nanoseconds as a decimal string (microsecond precision). */
export function msToNanos(ms: number): string {
  const us = BigInt(Math.max(0, Math.round(ms * 1000)));
  return (us * BigInt(1000)).toString();
}

export function anyValue(v: AttrValue): Record<string, unknown> {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map((x) => anyValue(x)) } };
  return { stringValue: String(v) };
}

export function keyValues(attrs: Record<string, AttrValue>): Array<{ key: string; value: Record<string, unknown> }> {
  return Object.keys(attrs).sort().map((key) => ({ key, value: anyValue(attrs[key]) }));
}

function resourceBlock(resource: Record<string, AttrValue>) {
  return { attributes: keyValues(resource) };
}

function scopeBlock(scope: InstrumentationScope) {
  return scope.version ? { name: scope.name, version: scope.version } : { name: scope.name };
}

export function encodeSpan(s: SpanRecord): Record<string, unknown> {
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
    name: s.name,
    kind: s.kind,
    startTimeUnixNano: msToNanos(s.startMs),
    endTimeUnixNano: msToNanos(Math.max(s.endMs, s.startMs)),
    attributes: keyValues(s.attributes),
    status: s.status.message ? { code: s.status.code, message: s.status.message } : { code: s.status.code },
  };
}

/** The body for POST /v1/traces. */
export function tracesPayload(resource: Record<string, AttrValue>, scope: InstrumentationScope, spans: SpanRecord[]): Record<string, unknown> {
  return { resourceSpans: [{ resource: resourceBlock(resource), scopeSpans: [{ scope: scopeBlock(scope), spans: spans.map(encodeSpan) }] }] };
}

/** The body for POST /v1/logs. */
export function logsPayload(resource: Record<string, AttrValue>, scope: InstrumentationScope, logs: LogRecordInput[]): Record<string, unknown> {
  return {
    resourceLogs: [{
      resource: resourceBlock(resource),
      scopeLogs: [{
        scope: scopeBlock(scope),
        logRecords: logs.map((l) => ({
          timeUnixNano: msToNanos(l.timeMs),
          observedTimeUnixNano: msToNanos(l.timeMs),
          severityNumber: l.severityNumber,
          severityText: l.severityText,
          body: { stringValue: l.body },
          attributes: keyValues(l.attributes),
          ...(l.traceId ? { traceId: l.traceId } : {}),
          ...(l.spanId ? { spanId: l.spanId } : {}),
        })),
      }],
    }],
  };
}

/** The body for POST /v1/metrics. */
export function metricsPayload(resource: Record<string, AttrValue>, scope: InstrumentationScope, metrics: Array<Record<string, unknown>>): Record<string, unknown> {
  return { resourceMetrics: [{ resource: resourceBlock(resource), scopeMetrics: [{ scope: scopeBlock(scope), metrics }] }] };
}

/** winston level → OTLP severity. */
export function severityOf(level: string): { number: number; text: string } {
  const l = String(level || '').replace(/\u001b\[\d+m/g, '').toLowerCase();
  if (l === 'error') return { number: SEVERITY.ERROR, text: 'ERROR' };
  if (l === 'warn' || l === 'warning') return { number: SEVERITY.WARN, text: 'WARN' };
  if (l === 'debug' || l === 'verbose' || l === 'silly') return { number: SEVERITY.DEBUG, text: 'DEBUG' };
  return { number: SEVERITY.INFO, text: 'INFO' };
}

// ── Metric registry ──────────────────────────────────────────────────────────

export const MAX_SERIES = 500;
/** Seconds-scale latency buckets (http.server.request.duration's recommended bounds, extended for model calls). */
export const DURATION_BOUNDS_S = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 120, 300, 600];
/** Token-count buckets (gen_ai.client.token.usage's recommended bounds). */
export const TOKEN_BOUNDS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304];

type MetricAttrs = Record<string, string | number | boolean>;

function seriesKey(attrs: MetricAttrs): string {
  return JSON.stringify(Object.keys(attrs).sort().map((k) => [k, attrs[k]]));
}

interface SumSeries { attrs: MetricAttrs; startMs: number; value: number }
interface HistSeries { attrs: MetricAttrs; startMs: number; count: number; sum: number; min: number; max: number; buckets: number[] }

export class MetricRegistry {
  private readonly sums = new Map<string, { unit: string; description: string; series: Map<string, SumSeries> }>();
  private readonly hists = new Map<string, { unit: string; description: string; bounds: number[]; series: Map<string, HistSeries> }>();
  /** Points refused because an instrument already had MAX_SERIES series. */
  overflow = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Add to a monotonic counter. Negative / non-finite values are ignored. */
  add(name: string, value: number, attrs: MetricAttrs, meta: { unit: string; description: string }): void {
    if (!Number.isFinite(value) || value < 0) return;
    let inst = this.sums.get(name);
    if (!inst) { inst = { unit: meta.unit, description: meta.description, series: new Map() }; this.sums.set(name, inst); }
    const key = seriesKey(attrs);
    let s = inst.series.get(key);
    if (!s) {
      if (inst.series.size >= MAX_SERIES) { this.overflow += 1; return; }
      s = { attrs: { ...attrs }, startMs: this.now(), value: 0 };
      inst.series.set(key, s);
    }
    s.value += value;
  }

  /** Record one histogram observation. Non-finite values are ignored. */
  record(name: string, value: number, attrs: MetricAttrs, meta: { unit: string; description: string; bounds: number[] }): void {
    if (!Number.isFinite(value)) return;
    let inst = this.hists.get(name);
    if (!inst) { inst = { unit: meta.unit, description: meta.description, bounds: [...meta.bounds], series: new Map() }; this.hists.set(name, inst); }
    const key = seriesKey(attrs);
    let s = inst.series.get(key);
    if (!s) {
      if (inst.series.size >= MAX_SERIES) { this.overflow += 1; return; }
      s = { attrs: { ...attrs }, startMs: this.now(), count: 0, sum: 0, min: value, max: value, buckets: new Array(inst.bounds.length + 1).fill(0) };
      inst.series.set(key, s);
    }
    s.count += 1;
    s.sum += value;
    if (value < s.min) s.min = value;
    if (value > s.max) s.max = value;
    let i = 0;
    while (i < inst.bounds.length && value > inst.bounds[i]) i += 1;
    s.buckets[i] += 1;
  }

  get seriesCount(): number {
    let n = 0;
    for (const i of this.sums.values()) n += i.series.size;
    for (const i of this.hists.values()) n += i.series.size;
    return n;
  }

  /** Every instrument as OTLP JSON metric objects (cumulative). Empty instruments are omitted. */
  collect(): Array<Record<string, unknown>> {
    const t = msToNanos(this.now());
    const out: Array<Record<string, unknown>> = [];
    for (const [name, inst] of this.sums) {
      if (!inst.series.size) continue;
      out.push({
        name, unit: inst.unit, description: inst.description,
        sum: {
          aggregationTemporality: AGGREGATION_CUMULATIVE,
          isMonotonic: true,
          dataPoints: [...inst.series.values()].map((s) => ({ attributes: keyValues(s.attrs), startTimeUnixNano: msToNanos(s.startMs), timeUnixNano: t, asDouble: s.value })),
        },
      });
    }
    for (const [name, inst] of this.hists) {
      if (!inst.series.size) continue;
      out.push({
        name, unit: inst.unit, description: inst.description,
        histogram: {
          aggregationTemporality: AGGREGATION_CUMULATIVE,
          dataPoints: [...inst.series.values()].map((s) => ({
            attributes: keyValues(s.attrs),
            startTimeUnixNano: msToNanos(s.startMs),
            timeUnixNano: t,
            count: String(s.count),
            sum: s.sum,
            min: s.min,
            max: s.max,
            bucketCounts: s.buckets.map(String),
            explicitBounds: inst.bounds,
          })),
        },
      });
    }
    return out;
  }
}
