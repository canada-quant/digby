/**
 * The two exporters (roadmap SEC-6): OTLP/HTTP JSON and Langfuse ingestion.
 * Both ride the same BoundedBatcher contract (export-queue.ts): bounded,
 * drop-oldest, interval/size flush, short timeout, never blocks a caller,
 * flushed on graceful shutdown. Neither knows anything about privacy — every
 * record is scrubbed by the facade (telemetry.ts) before it is queued here.
 */
import { randomUUID } from 'crypto';
import { BoundedBatcher, errorLabel, postJson, type QueueStats } from './export-queue';
import { EXPORT_LIMITS, type LangfuseConfig, type OtlpConfig } from './config';
import { MetricRegistry, logsPayload, metricsPayload, tracesPayload, type InstrumentationScope, type LogRecordInput, type SpanRecord } from './otlp';
import type { AttrValue } from './privacy';

export type PostFn = typeof postJson;
export type ExportSignal = 'traces' | 'metrics' | 'logs' | 'langfuse';

export const INSTRUMENTATION_SCOPE: InstrumentationScope = { name: 'digby', version: '1' };

export interface SignalStatus {
  queued: number;
  dropped: number;
  exported: number;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
}

function iso(ms: number | null): string | null {
  return typeof ms === 'number' ? new Date(ms).toISOString() : null;
}

function toSignalStatus(s: QueueStats): SignalStatus {
  return { queued: s.queued, dropped: s.dropped, exported: s.exported, lastOkAt: iso(s.lastOkAt), lastErrorAt: iso(s.lastErrorAt), lastError: s.lastError };
}

export class OtlpExporter {
  readonly metrics: MetricRegistry;
  private readonly spans: BoundedBatcher<SpanRecord> | null;
  private readonly logs: BoundedBatcher<LogRecordInput> | null;
  private metricTimer: NodeJS.Timeout | null = null;
  private metricInflight: Promise<void> | null = null;
  private metricStats: QueueStats = { queued: 0, dropped: 0, exported: 0, lastOkAt: null, lastErrorAt: null, lastError: null };

  constructor(
    readonly cfg: OtlpConfig,
    private readonly resource: Record<string, AttrValue>,
    private readonly onError: (signal: ExportSignal, label: string) => void,
    private readonly post: PostFn = postJson,
    now: () => number = Date.now,
  ) {
    this.metrics = new MetricRegistry(now);
    const headers = { ...cfg.headers };
    this.spans = cfg.signals.traces ? new BoundedBatcher<SpanRecord>({
      maxQueue: EXPORT_LIMITS.maxQueue, maxBatch: EXPORT_LIMITS.maxBatch, intervalMs: EXPORT_LIMITS.flushIntervalMs,
      send: async (batch) => { await this.post(cfg.tracesUrl, tracesPayload(this.resource, INSTRUMENTATION_SCOPE, batch), headers, cfg.timeoutMs); },
      onError: (label) => this.onError('traces', label),
    }) : null;
    this.logs = cfg.signals.logs ? new BoundedBatcher<LogRecordInput>({
      maxQueue: EXPORT_LIMITS.maxQueue, maxBatch: EXPORT_LIMITS.maxBatch, intervalMs: EXPORT_LIMITS.flushIntervalMs,
      send: async (batch) => { await this.post(cfg.logsUrl, logsPayload(this.resource, INSTRUMENTATION_SCOPE, batch), headers, cfg.timeoutMs); },
      onError: (label) => this.onError('logs', label),
    }) : null;
  }

  get tracesOn(): boolean { return !!this.spans; }
  get logsOn(): boolean { return !!this.logs; }
  get metricsOn(): boolean { return this.cfg.signals.metrics; }

  start(): void {
    this.spans?.start();
    this.logs?.start();
    if (this.cfg.signals.metrics && !this.metricTimer) {
      this.metricTimer = setInterval(() => { void this.exportMetrics(); }, this.cfg.metricIntervalMs);
      this.metricTimer.unref?.();
    }
  }

  addSpan(span: SpanRecord): void { this.spans?.push(span); }
  addLog(log: LogRecordInput): void { this.logs?.push(log); }

  /** Export the cumulative metric snapshot now (one POST in flight at a time). Never rejects. */
  exportMetrics(): Promise<void> {
    if (!this.cfg.signals.metrics) return Promise.resolve();
    if (this.metricInflight) return this.metricInflight;
    const metrics = this.metrics.collect();
    if (!metrics.length) return Promise.resolve();
    const run = (async () => {
      try {
        await this.post(this.cfg.metricsUrl, metricsPayload(this.resource, INSTRUMENTATION_SCOPE, metrics), { ...this.cfg.headers }, this.cfg.timeoutMs);
        this.metricStats.exported += metrics.length;
        this.metricStats.lastOkAt = Date.now();
      } catch (err: unknown) {
        const label = errorLabel(err);
        this.metricStats.lastErrorAt = Date.now();
        this.metricStats.lastError = label;
        try { this.onError('metrics', label); } catch { /* never surfaces */ }
      }
    })();
    this.metricInflight = run.finally(() => { this.metricInflight = null; });
    return this.metricInflight;
  }

  /** Graceful shutdown: drain spans + logs and send one last metric snapshot, all bounded by maxMs. Never rejects. */
  async shutdown(maxMs: number): Promise<void> {
    if (this.metricTimer) clearInterval(this.metricTimer);
    this.metricTimer = null;
    this.spans?.stop();
    this.logs?.stop();
    let t: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([this.spans?.drain(maxMs), this.logs?.drain(maxMs), this.exportMetrics()]),
      new Promise((r) => { t = setTimeout(r, Math.max(0, maxMs)); t.unref?.(); }),
    ]);
    if (t) clearTimeout(t);
  }

  status(): { traces: SignalStatus | null; metrics: SignalStatus | null; logs: SignalStatus | null; metricSeries: number; metricSeriesOverflow: number } {
    return {
      traces: this.spans ? toSignalStatus(this.spans.snapshot()) : null,
      logs: this.logs ? toSignalStatus(this.logs.snapshot()) : null,
      metrics: this.cfg.signals.metrics ? toSignalStatus({ ...this.metricStats, queued: 0 }) : null,
      metricSeries: this.metrics.seriesCount,
      metricSeriesOverflow: this.metrics.overflow,
    };
  }
}

// ── Langfuse ─────────────────────────────────────────────────────────────────

/** One ingestion event (Langfuse public API: POST /api/public/ingestion { batch: [...] }). */
export interface LangfuseEvent {
  id: string;
  type: 'trace-create' | 'generation-create';
  timestamp: string;
  body: Record<string, unknown>;
}

export class LangfuseExporter {
  private readonly events: BoundedBatcher<LangfuseEvent>;

  constructor(
    readonly cfg: LangfuseConfig,
    private readonly onError: (signal: ExportSignal, label: string) => void,
    private readonly post: PostFn = postJson,
    timeoutMs = 5_000,
  ) {
    const auth = `Basic ${Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString('base64')}`;
    this.events = new BoundedBatcher<LangfuseEvent>({
      maxQueue: EXPORT_LIMITS.maxQueue, maxBatch: EXPORT_LIMITS.maxBatch, intervalMs: EXPORT_LIMITS.flushIntervalMs,
      send: async (batch) => { await this.post(cfg.ingestionUrl, { batch }, { authorization: auth }, timeoutMs); },
      onError: (label) => this.onError('langfuse', label),
    });
  }

  start(): void { this.events.start(); }

  /** Queue one event (id + timestamp minted here). */
  add(type: LangfuseEvent['type'], body: Record<string, unknown>): void {
    this.events.push({ id: randomUUID(), type, timestamp: new Date().toISOString(), body });
  }

  async shutdown(maxMs: number): Promise<void> {
    this.events.stop();
    await this.events.drain(maxMs);
  }

  status(): SignalStatus {
    return toSignalStatus(this.events.snapshot());
  }
}
