/**
 * Telemetry export FACADE (roadmap SEC-6: "metrics and logs exist only inside
 * the app" → OpenTelemetry export and a Langfuse adapter).
 *
 * Every instrumented seam calls ONE function here:
 *   traceRun          a chat turn / coding run  → OTLP span + Langfuse trace + digby.run.duration
 *   traceModelCall    one model call            → OTLP span (GenAI conventions) + Langfuse generation + token / cost / latency metrics
 *   traceToolCall     one tool call             → OTLP span + digby.tool.duration
 *   recordHttpRequest one HTTP request          → OTLP server span + http.server.request.duration (http-middleware.ts)
 *   tapLoopMetric     one loop_metrics row      → digby.loop_metric.* counters
 *   exportLogRecord   one winston record        → OTLP log (log-transport.ts; records arrive credential-scrubbed)
 *
 * OFF BY DEFAULT: until initTelemetry() finds OTEL_EXPORTER_OTLP_ENDPOINT or a
 * full LANGFUSE_* set, every function above is a pass-through (`fn()` /
 * return) — no scope is created, no timer runs, no socket opens.
 *
 * Invariants (each pinned by telemetry.test.ts):
 *   - fail-open: nothing here throws into, awaits on behalf of, or slows the
 *     work it describes beyond building a record (exports are queued);
 *   - sovereign: under MODEL_PROFILE=sovereign an exporter whose destination
 *     is not on the operator's network (or allow-listed) is refused at init
 *     with ONE warning and stays off (config.destinationRefusal);
 *   - ghost: a ghost chat's work exports NO spans, logs, Langfuse traces or
 *     generations — only the anonymous aggregate metrics (no user / session
 *     attributes ever ride a metric);
 *   - kid: content is never exported for a kid account (and its logs stay home);
 *   - content: prompt / completion text reaches Langfuse only with
 *     LANGFUSE_CAPTURE_CONTENT=true, scrubbed; it never rides an OTLP attribute;
 *   - every attribute is scrubbed (privacy.scrubAttributes) and user ids are
 *     hashed unless OTEL_EXPORT_USER_IDS=true.
 */
import os from 'os';
import { turnCostUsd } from '../../modules/crossmodel/coding/cost';
import { isSovereignProfile } from '../../config/model-profile';
import { currentTraceScope, resolveTracePrivacy, runWithTraceScope, type TraceScope } from '../run-telemetry-context';
import { destinationRefusal, EXPORT_LIMITS, readLangfuseConfig, readOtlpConfig, type EnvLike, type LangfuseConfig, type OtlpConfig } from './config';
import { LangfuseExporter, OtlpExporter, type ExportSignal, type PostFn, type SignalStatus } from './exporters';
import { newSpanId, newTraceId, shouldSample } from './ids';
import { DURATION_BOUNDS_S, SPAN_KIND, STATUS_CODE, TOKEN_BOUNDS, severityOf, type SpanKind } from './otlp';
import { boundedContent, boundedMessages, contentExportAllowed, exportUserId, scrubAttributes, scrubText, type Attributes, type AttrValue } from './privacy';

interface Runtime {
  role: string;
  env: EnvLike;
  otlpCfg: OtlpConfig;
  lfCfg: LangfuseConfig;
  otlp: OtlpExporter | null;
  langfuse: LangfuseExporter | null;
  otlpRefusal: string | null;
  langfuseRefusal: string | null;
  warn: (msg: string) => void;
  exportWarn: (msg: string) => void;
  warnedAt: Map<string, number>;
  /** Trace ids that already have a Langfuse trace row (bounded). */
  langfuseTraces: Set<string>;
  /** Set by shutdownTelemetry: seams pass through again; the exporters stay for the status read. */
  stopped: boolean;
}

let rt: Runtime | null = null;

/** Export warnings: at most one per signal per window (a down collector must not flood the log). */
export const EXPORT_WARN_WINDOW_MS = 5 * 60_000;
const LANGFUSE_TRACE_MEMO = 2_000;

/** True when at least one exporter is running. The hot-path guard every seam checks first. */
export function telemetryActive(): boolean {
  return !!rt && !rt.stopped && (!!rt.otlp || !!rt.langfuse);
}

/** The running OTLP exporter, or null (off, refused or shut down). */
function otlpLive(): OtlpExporter | null {
  return rt && !rt.stopped ? rt.otlp : null;
}

/** The running Langfuse exporter, or null (off, refused or shut down). */
function langfuseLive(): LangfuseExporter | null {
  return rt && !rt.stopped ? rt.langfuse : null;
}

function safe(fn: () => void): void {
  try { fn(); } catch { /* telemetry never surfaces */ }
}

function warnThrottled(key: string, msg: string): void {
  if (!rt) return;
  const now = Date.now();
  const last = rt.warnedAt.get(key) ?? 0;
  if (now - last < EXPORT_WARN_WINDOW_MS) return;
  rt.warnedAt.set(key, now);
  safe(() => rt?.exportWarn(msg));
}

export interface InitOptions {
  /** 'web' | 'worker' — rides digby.process.role. */
  role: string;
  /** The process's default service.name (digby-backend / digby-worker). */
  defaultServiceName: string;
  /** Appended to an operator-set OTEL_SERVICE_NAME (the worker passes '-worker'). */
  serviceSuffix?: string;
  /** Where the ONE startup warning goes (a refused destination, an incomplete Langfuse set). */
  warn?: (msg: string) => void;
  /** Where rate-limited export-failure warnings go (the boot module tags them logClass 'external'). */
  exportWarn?: (msg: string) => void;
  info?: (msg: string) => void;
  env?: EnvLike;
  /** Test seam: the POST implementation. */
  post?: PostFn;
}

function resourceFor(cfg: OtlpConfig, role: string, env: EnvLike): Record<string, AttrValue> {
  const extra = scrubAttributes(cfg.resourceAttributes as Attributes);
  const version = String(env.DEPLOY_SHA ?? '').trim();
  return {
    ...extra,
    'service.name': cfg.serviceName,
    ...(version ? { 'service.version': version.slice(0, 40) } : {}),
    'service.instance.id': `${os.hostname()}-${process.pid}`,
    'telemetry.sdk.name': 'digby-otlp-lite',
    'telemetry.sdk.language': 'nodejs',
    'digby.process.role': role,
    'digby.model_profile': isSovereignProfile(env as NodeJS.ProcessEnv) ? 'sovereign' : 'hosted',
  };
}

/**
 * Start the exporters for this process (idempotent: a second call returns the
 * current status). Reads the environment ONCE. A refused destination logs one
 * warning and leaves that exporter off; nothing here throws.
 */
export function initTelemetry(opts: InitOptions): ObservabilityStatus {
  if (rt) return observabilityStatus();
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? (() => {});
  const info = opts.info ?? (() => {});
  const otlpCfg = readOtlpConfig(env, { defaultServiceName: opts.defaultServiceName, serviceSuffix: opts.serviceSuffix });
  const lfCfg = readLangfuseConfig(env);
  const runtime: Runtime = {
    role: opts.role, env, otlpCfg, lfCfg, otlp: null, langfuse: null, otlpRefusal: null, langfuseRefusal: null,
    warn, exportWarn: opts.exportWarn ?? warn, warnedAt: new Map(), langfuseTraces: new Set(), stopped: false,
  };
  rt = runtime;
  const onError = (signal: ExportSignal, label: string) => {
    warnThrottled(`export:${signal}`, `[telemetry] ${signal} export failed (${label}) — telemetry is dropped, requests are unaffected; next warning in ≥5 min. Check Account → Admin → Jobs → Observability.`);
  };
  try {
    if (otlpCfg.configured) {
      const refusal = destinationRefusal(otlpCfg.endpoint, env);
      if (refusal) {
        runtime.otlpRefusal = refusal;
        warn(`[telemetry] OTLP export is OFF: MODEL_PROFILE=sovereign only exports to a collector this operator runs, and ${refusal}. Point OTEL_EXPORTER_OTLP_ENDPOINT at a self-hosted collector or add its host to SOVEREIGN_EGRESS_ALLOW_HOSTS.`);
      } else {
        runtime.otlp = new OtlpExporter(otlpCfg, resourceFor(otlpCfg, opts.role, env), onError, opts.post);
        runtime.otlp.start();
        info(`[telemetry] OTLP export ON → ${otlpCfg.endpointHost} as ${otlpCfg.serviceName} (traces ${otlpCfg.signals.traces ? 'on' : 'off'}, metrics ${otlpCfg.signals.metrics ? 'on' : 'off'}, logs ${otlpCfg.signals.logs ? 'on' : 'off'}, sample ratio ${otlpCfg.sampleRatio})`);
      }
    }
    if (lfCfg.configured) {
      const refusal = destinationRefusal(lfCfg.host, env);
      if (refusal) {
        runtime.langfuseRefusal = refusal;
        warn(`[telemetry] Langfuse export is OFF: MODEL_PROFILE=sovereign only exports to a Langfuse this operator runs, and ${refusal}. Point LANGFUSE_HOST at a self-hosted Langfuse or add its host to SOVEREIGN_EGRESS_ALLOW_HOSTS.`);
      } else {
        runtime.langfuse = new LangfuseExporter(lfCfg, onError, opts.post, otlpCfg.timeoutMs);
        runtime.langfuse.start();
        info(`[telemetry] Langfuse export ON → ${lfCfg.hostLabel} (content capture ${lfCfg.captureContent ? 'ON — never for ghost chats or kid accounts' : 'off'})`);
      }
    } else if (lfCfg.host || lfCfg.publicKey || lfCfg.secretKey) {
      warn('[telemetry] Langfuse export is OFF: LANGFUSE_HOST, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY must all be set.');
    }
  } catch {
    /* a broken config never blocks boot */
  }
  return observabilityStatus();
}

/** Graceful-shutdown flush of both exporters, bounded. Never rejects. Leaves telemetry off afterwards. */
export async function shutdownTelemetry(maxMs: number = EXPORT_LIMITS.shutdownMs): Promise<void> {
  const cur = rt;
  if (!cur || cur.stopped) return;
  cur.stopped = true; // new work passes through from here; the drain below sends what is queued
  try {
    await Promise.allSettled([cur.otlp?.shutdown(maxMs), cur.langfuse?.shutdown(maxMs)]);
  } catch { /* never rejects */ }
}

/** Test seam: forget the runtime (exporters are not flushed). */
export function __resetTelemetryForTests(): void {
  rt = null;
}

// ── Scopes ────────────────────────────────────────────────────────────────────

/** A new ROOT scope (HTTP request, worker run with no parent): fresh trace id, head-sampled. */
export function newRootScope(extra?: Partial<TraceScope>): TraceScope {
  const traceId = newTraceId();
  return { traceId, spanId: newSpanId(), sampled: shouldSample(traceId, rt?.otlpCfg.sampleRatio ?? 1), ...extra };
}

function childScope(parent: TraceScope | undefined, extra?: Partial<TraceScope>): TraceScope {
  if (!parent) return newRootScope(extra);
  return { traceId: parent.traceId, spanId: newSpanId(), sampled: parent.sampled, parent, ...extra };
}

function userAttr(userId: string | null): string | null {
  if (!rt) return null;
  return exportUserId(userId, rt.otlpCfg.exportUserIds, rt.env);
}

function emitSpan(span: { traceId: string; spanId: string; parentSpanId?: string; name: string; kind: SpanKind; startMs: number; endMs: number; attributes: Attributes; error?: string | null }): void {
  const otlp = otlpLive();
  if (!otlp || !otlp.tracesOn) return;
  otlp.addSpan({
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: scrubText(span.name).slice(0, 128),
    kind: span.kind,
    startMs: span.startMs,
    endMs: span.endMs,
    attributes: scrubAttributes(span.attributes),
    status: span.error ? { code: STATUS_CODE.ERROR, message: scrubText(span.error).slice(0, 64) } : { code: STATUS_CODE.UNSET },
  });
}

function metricAdd(name: string, value: number, attrs: Record<string, string | number | boolean>, meta: { unit: string; description: string }): void {
  const otlp = otlpLive();
  if (!otlp || !otlp.metricsOn) return;
  otlp.metrics.add(name, value, attrs, meta);
}

function metricRecord(name: string, value: number, attrs: Record<string, string | number | boolean>, meta: { unit: string; description: string; bounds: number[] }): void {
  const otlp = otlpLive();
  if (!otlp || !otlp.metricsOn) return;
  otlp.metrics.record(name, value, attrs, meta);
}

function langfuseTraceOnce(traceId: string, body: Record<string, unknown>): void {
  const lf = langfuseLive();
  if (!lf || !rt) return;
  if (rt.langfuseTraces.has(traceId)) return;
  if (rt.langfuseTraces.size >= LANGFUSE_TRACE_MEMO) rt.langfuseTraces.clear();
  rt.langfuseTraces.add(traceId);
  lf.add('trace-create', { id: traceId, ...body });
}

function hasRunAncestor(scope: TraceScope | undefined): boolean {
  for (let s = scope; s; s = s.parent) if (s.run) return true;
  return false;
}

/** A short, content-free error type for an error / thrown value. */
export function errorTypeOf(err: unknown): string {
  const e = err as { response?: { status?: unknown }; status?: unknown; code?: unknown; name?: unknown } | null;
  const status = typeof e?.response?.status === 'number' ? e.response.status : typeof e?.status === 'number' ? e.status : null;
  if (status) return `http_${status}`;
  if (typeof e?.code === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,40}$/.test(e.code)) return e.code;
  if (typeof e?.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,40}$/.test(e.name)) return e.name;
  return 'error';
}

// ── Runs ──────────────────────────────────────────────────────────────────────

export interface RunMeta {
  /** 'chat' | 'coding' — rides digby.run.kind. */
  kind: string;
  /** Span / Langfuse trace name ('chat.turn', 'coding.run'). */
  name: string;
  runId?: string | null;
  sessionId?: string | null;
  userId?: string | null;
  /** Known up front to be a ghost chat (a guest's per-send flag); the turn binds the stored flag later. */
  ghost?: boolean;
  attributes?: Attributes;
}

/**
 * Run `fn` as one RUN: a child of the active scope (or a new trace), its own
 * span id, marked `run` so model calls inside it hang off its Langfuse trace.
 * Emits when `fn` settles. Pass-through while telemetry is off.
 */
export async function traceRun<T>(meta: RunMeta, fn: () => Promise<T>): Promise<T> {
  if (!telemetryActive()) return fn();
  let scope: TraceScope;
  try {
    scope = childScope(currentTraceScope(), { run: true, ...(meta.userId ? { userId: meta.userId } : {}) });
    if (meta.ghost === true) for (let s: TraceScope | undefined = scope; s; s = s.parent) s.ghost = true;
  } catch {
    return fn();
  }
  const startMs = Date.now();
  let error: string | null = null;
  try {
    return await runWithTraceScope(scope, fn);
  } catch (err) {
    error = errorTypeOf(err);
    throw err;
  } finally {
    const endMs = Date.now();
    safe(() => emitRun(scope, meta, startMs, endMs, error));
  }
}

function emitRun(scope: TraceScope, meta: RunMeta, startMs: number, endMs: number, error: string | null): void {
  const privacy = resolveTracePrivacy(scope);
  const kind = /^[a-z_]{1,24}$/.test(meta.kind) ? meta.kind : 'other';
  const outcome = error ? 'error' : 'ok';
  metricRecord('digby.run.duration', (endMs - startMs) / 1000, { 'digby.run.kind': kind, 'digby.run.outcome': outcome }, { unit: 's', description: 'Chat turn / coding run wall time', bounds: DURATION_BOUNDS_S });
  if (privacy.ghost) return; // ghost: aggregate metrics only
  const user = userAttr(privacy.userId);
  if (scope.sampled) {
    emitSpan({
      traceId: scope.traceId, spanId: scope.spanId, parentSpanId: scope.parent?.spanId,
      name: meta.name, kind: SPAN_KIND.INTERNAL, startMs, endMs, error,
      attributes: {
        ...meta.attributes,
        'digby.run.kind': kind, 'digby.run.id': meta.runId ?? undefined, 'session.id': meta.sessionId ?? undefined,
        'enduser.id': user ?? undefined, 'digby.run.outcome': outcome,
      },
    });
  }
  const lfRun = langfuseLive();
  if (lfRun && rt) {
    // A trace row per run, upserted by id (the OTLP trace id, so Tempo and Langfuse cross-link).
    lfRun.add('trace-create', {
      id: scope.traceId,
      name: meta.name,
      timestamp: new Date(startMs).toISOString(),
      ...(user ? { userId: user } : {}),
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      tags: ['digby', kind],
      metadata: scrubAttributes({ runId: meta.runId ?? undefined, kind, outcome, durationMs: endMs - startMs, ...(error ? { errorType: error } : {}) }),
    });
    rt.langfuseTraces.add(scope.traceId);
  }
}

// ── Model calls ───────────────────────────────────────────────────────────────

export interface ModelCallMeta {
  /** The model id the provider serves. */
  model: string;
  /** A custom endpoint's registry spec ('<label>:<modelId>') — prices and names the call. */
  spec?: string;
  /** Provider class of a custom endpoint, when known. */
  providerClass?: string;
  /** The seat / role that made the call ('lead', 'cross_checker', 'coder', 'utility' …). */
  seat?: string;
  /** The request transcript — only ever read for opt-in Langfuse content. */
  messages?: unknown;
}

export interface ModelCallOutcome {
  usage?: { promptTokens: number; completionTokens: number; cachedTokens?: number } | null;
  finishReason?: string | null;
  /** The completion text — only ever read for opt-in Langfuse content and the token estimate. */
  content?: string;
  /** A content-free error type ('http_429', 'cancelled' …). */
  errorType?: string | null;
}

const SYSTEM_BY_PREFIX: Array<[RegExp, string]> = [
  [/^kimi|^moonshot/, 'moonshot'], [/^glm|^zhipu/, 'zhipu'], [/^deepseek/, 'deepseek'], [/^qwen/, 'dashscope'],
  [/^gpt|^o\d|^openai/, 'openai'], [/^claude/, 'anthropic'], [/^gemini/, 'gcp.gemini'], [/^grok/, 'xai'], [/^mistral|^mixtral/, 'mistral_ai'],
];

/** gen_ai.system for a call: a custom endpoint's provider class, else the model family, else the spec's label. */
export function genAiSystemOf(meta: Pick<ModelCallMeta, 'model' | 'spec' | 'providerClass'>): string {
  const cls = String(meta.providerClass ?? '').toLowerCase();
  if (cls && cls !== 'other') return cls === 'google' ? 'gcp.gemini' : cls === 'zai' ? 'zhipu' : cls;
  const id = String(meta.model ?? '').toLowerCase();
  for (const [re, sys] of SYSTEM_BY_PREFIX) if (re.test(id)) return sys;
  const spec = String(meta.spec ?? '');
  const colon = spec.indexOf(':');
  if (colon > 0) return `custom.${spec.slice(0, colon).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'endpoint'}`;
  return 'unknown';
}

function charsOf(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let n = 0;
  for (const m of messages) {
    const c = (m as { content?: unknown })?.content;
    if (typeof c === 'string') n += c.length;
    else if (Array.isArray(c)) for (const p of c) n += typeof p?.text === 'string' ? p.text.length : 0;
  }
  return n;
}

/**
 * Run one model call and export it. `read` maps the call's result to its
 * usage / finish reason / content (it runs only while telemetry is active).
 * Pass-through while telemetry is off; a throw from `fn` is recorded and
 * re-thrown untouched.
 */
export async function traceModelCall<T>(meta: ModelCallMeta, fn: () => Promise<T>, read: (result: T) => ModelCallOutcome): Promise<T> {
  if (!telemetryActive()) return fn();
  const startMs = Date.now();
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    const endMs = Date.now();
    safe(() => emitModelCall(meta, { errorType: errorTypeOf(err) }, startMs, endMs));
    throw err;
  }
  const endMs = Date.now();
  safe(() => emitModelCall(meta, read(result), startMs, endMs));
  return result;
}

function emitModelCall(meta: ModelCallMeta, out: ModelCallOutcome, startMs: number, endMs: number): void {
  if (!rt) return;
  const scope = currentTraceScope();
  const privacy = resolveTracePrivacy(scope);
  const model = String(meta.spec || meta.model || 'unknown').slice(0, 96);
  const system = genAiSystemOf(meta);
  const seat = String(meta.seat || 'unknown').replace(/[^A-Za-z0-9_ ()-]/g, '').slice(0, 48) || 'unknown';
  const errorType = out.errorType ?? null;
  // Tokens: provider-reported when sent, else the agent loop's chars/4 estimate (flagged).
  let input = 0; let output = 0; let cached = 0; let estimated = false;
  if (out.usage) {
    input = Math.max(0, Number(out.usage.promptTokens) || 0);
    output = Math.max(0, Number(out.usage.completionTokens) || 0);
    cached = Math.max(0, Number(out.usage.cachedTokens) || 0);
  } else if (!errorType) {
    estimated = true;
    input = Math.ceil(charsOf(meta.messages) / 4);
    output = Math.ceil((out.content?.length ?? 0) / 4);
  }
  let costUsd = 0;
  try { costUsd = turnCostUsd(meta.spec || meta.model, { promptTokens: input, completionTokens: output, ...(cached ? { cachedTokens: cached } : {}), estimated }); } catch { costUsd = 0; }
  const latencyS = (endMs - startMs) / 1000;
  const base = { 'gen_ai.operation.name': 'chat', 'gen_ai.system': system, 'gen_ai.request.model': model, 'digby.gen_ai.seat': seat };
  // Aggregate metrics — exported for EVERY call, ghost included (no user / session attributes).
  metricRecord('gen_ai.client.operation.duration', latencyS, { ...base, ...(errorType ? { 'error.type': errorType } : {}) }, { unit: 's', description: 'GenAI operation duration', bounds: DURATION_BOUNDS_S });
  if (input > 0) metricRecord('gen_ai.client.token.usage', input, { ...base, 'gen_ai.token.type': 'input' }, { unit: '{token}', description: 'Measures number of input and output tokens used', bounds: TOKEN_BOUNDS });
  if (output > 0) metricRecord('gen_ai.client.token.usage', output, { ...base, 'gen_ai.token.type': 'output' }, { unit: '{token}', description: 'Measures number of input and output tokens used', bounds: TOKEN_BOUNDS });
  if (costUsd > 0) metricAdd('digby.gen_ai.cost', costUsd, base, { unit: '{USD}', description: 'Model spend at list prices (coding/cost.ts — an indicator, not an invoice)' });
  if (privacy.ghost) return; // ghost: aggregate metrics only

  const traceId = scope?.traceId ?? newTraceId();
  const spanId = newSpanId();
  const finish = out.finishReason ? String(out.finishReason).slice(0, 32) : undefined;
  if (scope ? scope.sampled : shouldSample(traceId, rt.otlpCfg.sampleRatio)) {
    emitSpan({
      traceId, spanId, parentSpanId: scope?.spanId, name: `chat ${model}`, kind: SPAN_KIND.CLIENT, startMs, endMs, error: errorType,
      attributes: {
        ...base,
        'gen_ai.usage.input_tokens': input,
        'gen_ai.usage.output_tokens': output,
        ...(cached ? { 'digby.gen_ai.cached_tokens': cached } : {}),
        ...(finish ? { 'gen_ai.response.finish_reasons': [finish] } : {}),
        'digby.gen_ai.cost_usd': Math.round(costUsd * 1e6) / 1e6,
        'digby.gen_ai.latency_ms': endMs - startMs,
        'digby.gen_ai.usage_estimated': estimated,
        ...(errorType ? { 'error.type': errorType } : {}),
      },
    });
  }
  const lf = langfuseLive();
  if (!lf) return;
  const user = userAttr(privacy.userId);
  if (!hasRunAncestor(scope)) {
    langfuseTraceOnce(traceId, { name: `digby.${seat}`, timestamp: new Date(startMs).toISOString(), ...(user ? { userId: user } : {}), tags: ['digby'] });
  }
  const withContent = contentExportAllowed(rt.lfCfg.captureContent, privacy);
  lf.add('generation-create', {
    id: spanId,
    traceId,
    name: `chat ${model}`,
    startTime: new Date(startMs).toISOString(),
    endTime: new Date(endMs).toISOString(),
    model,
    usage: { input, output, total: input + output, unit: 'TOKENS', ...(costUsd > 0 ? { totalCost: costUsd } : {}) },
    usageDetails: { input, output, total: input + output },
    ...(costUsd > 0 ? { costDetails: { total: costUsd } } : {}),
    metadata: scrubAttributes({ seat, system, finishReason: finish, estimated, latencyMs: endMs - startMs, ...(cached ? { cachedTokens: cached } : {}) }),
    level: errorType ? 'ERROR' : 'DEFAULT',
    ...(errorType ? { statusMessage: errorType } : {}),
    ...(withContent ? { input: boundedMessages(meta.messages), output: boundedContent(out.content ?? '') } : {}),
  });
}

// ── Tool calls ────────────────────────────────────────────────────────────────

/** The exported tool name: user MCP tools (user-named servers) collapse to 'mcp'; anything odd → 'other'. */
export function exportToolName(name: unknown): string {
  const n = String(name ?? '');
  if (/^mcp_/i.test(n)) return 'mcp';
  return /^[a-z][a-z0-9_]{0,63}$/.test(n) ? n : 'other';
}

/** ok / error / denied from a tool's string result (the agent loop's tools return text, not exceptions). */
export function classifyToolResult(result: unknown): 'ok' | 'error' | 'denied' {
  if (typeof result !== 'string') return 'ok';
  const head = result.slice(0, 160);
  if (/^\s*\{\s*"ok"\s*:\s*false/.test(head)) return 'error';
  if (/^(Blocked in PLAN mode|AUTO-DENIED|The user DENIED|Tool "[^"]*" is not permitted|Not permitted)/.test(head)) return 'denied';
  if (/^(Error\b|ERROR\b|error:|Tool error|Failed\b|failed:|\[failed)/.test(head)) return 'error';
  return 'ok';
}

/**
 * Run one tool call and export it (name, outcome, duration — never its
 * arguments or result). Pass-through while telemetry is off.
 */
export async function traceToolCall<T>(toolName: string, fn: () => Promise<T>, classify: (result: T) => string = classifyToolResult): Promise<T> {
  if (!telemetryActive()) return fn();
  const startMs = Date.now();
  let outcome = 'ok';
  let error: string | null = null;
  try {
    const result = await fn();
    try { outcome = classify(result); } catch { outcome = 'ok'; }
    return result;
  } catch (err) {
    outcome = 'error';
    error = errorTypeOf(err);
    throw err;
  } finally {
    const endMs = Date.now();
    safe(() => emitToolCall(toolName, outcome, error, startMs, endMs));
  }
}

function emitToolCall(toolName: string, outcome: string, error: string | null, startMs: number, endMs: number): void {
  const name = exportToolName(toolName);
  const out = /^[a-z_]{1,16}$/.test(outcome) ? outcome : 'other';
  metricRecord('digby.tool.duration', (endMs - startMs) / 1000, { 'gen_ai.tool.name': name, 'digby.tool.outcome': out }, { unit: 's', description: 'Agent tool call duration', bounds: DURATION_BOUNDS_S });
  const scope = currentTraceScope();
  const privacy = resolveTracePrivacy(scope);
  if (privacy.ghost) return;
  const traceId = scope?.traceId ?? newTraceId();
  if (!(scope ? scope.sampled : shouldSample(traceId, rt?.otlpCfg.sampleRatio ?? 1))) return;
  emitSpan({
    traceId, spanId: newSpanId(), parentSpanId: scope?.spanId, name: `execute_tool ${name}`, kind: SPAN_KIND.INTERNAL, startMs, endMs,
    error: error ?? (out === 'error' ? 'tool_error' : null),
    attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': name, 'digby.tool.outcome': out, 'digby.tool.duration_ms': endMs - startMs },
  });
}

// ── HTTP requests (http-middleware.ts) ───────────────────────────────────────

export interface HttpRequestRecord {
  method: string;
  /** The ROUTE TEMPLATE ('/api/crossmodel/chats/:id') — never the raw path. Null when no route matched. */
  route: string | null;
  status: number;
  startMs: number;
  endMs: number;
  /** The client went away before the response finished. */
  aborted: boolean;
}

export function recordHttpRequest(scope: TraceScope, r: HttpRequestRecord): void {
  safe(() => {
    if (!telemetryActive()) return;
    const route = r.route ?? 'unmatched';
    const attrs = { 'http.request.method': r.method, 'http.route': route, 'http.response.status_code': r.status };
    metricRecord('http.server.request.duration', (r.endMs - r.startMs) / 1000, attrs, { unit: 's', description: 'Duration of HTTP server requests', bounds: DURATION_BOUNDS_S });
    const privacy = resolveTracePrivacy(scope);
    if (privacy.ghost || !scope.sampled) return;
    emitSpan({
      traceId: scope.traceId, spanId: scope.spanId, parentSpanId: scope.parent?.spanId,
      name: r.route ? `${r.method} ${r.route}` : r.method, kind: SPAN_KIND.SERVER, startMs: r.startMs, endMs: r.endMs,
      error: r.status >= 500 ? `http_${r.status}` : null,
      attributes: { ...attrs, ...(r.aborted ? { 'digby.http.aborted': true } : {}), 'enduser.id': userAttr(privacy.userId) ?? undefined },
    });
  });
}

// ── Loop metrics (platform/loop-metrics.service recordLoopMetric) ────────────

/** One loop_metrics row → the digby.loop_metric.* counters (kind + unit only: never its meta, session or run). */
export function tapLoopMetric(input: { kind?: unknown; value?: unknown; unit?: unknown }): void {
  const otlp = otlpLive();
  if (!otlp || !otlp.metricsOn) return;
  safe(() => {
    const k = String(input?.kind ?? '').trim();
    const kind = /^[A-Za-z0-9_.:-]{1,64}$/.test(k) ? k : 'other';
    const u = String(input?.unit ?? '').trim();
    const unit = /^[A-Za-z0-9_%{}./-]{1,16}$/.test(u) ? u : 'none';
    metricAdd('digby.loop_metric.events', 1, { 'digby.loop_metric.kind': kind }, { unit: '{event}', description: 'loop_metrics rows recorded, by kind' });
    const v = typeof input?.value === 'number' ? input.value : NaN;
    if (Number.isFinite(v) && v >= 0) {
      metricAdd('digby.loop_metric.value', v, { 'digby.loop_metric.kind': kind, 'digby.loop_metric.unit': unit }, { unit: '1', description: 'Sum of loop_metrics row values, by kind and unit' });
    }
  });
}

// ── Logs (log-transport.ts) ──────────────────────────────────────────────────

/** Metadata keys a log record may export as attributes (ids, names and outcomes only). */
const LOG_ATTR_KEYS = ['source', 'logClass', 'runId', 'sessionId', 'chatId', 'code', 'status', 'kind', 'stage', 'provider', 'model', 'tool', 'service'];
const MAX_LOG_BODY = 8_192;

export interface LogInput {
  level: string;
  message: unknown;
  meta: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
  /** The logger's log-time verdict: logged inside a ghost chat / kid account's work → never exported. */
  withhold?: boolean;
  timeMs?: number;
}

/** One already credential-scrubbed winston record → an OTLP log (info and above). Ghost / kid scopes stay home. */
export function exportLogRecord(rec: LogInput): void {
  const otlp = otlpLive();
  if (!otlp || !otlp.logsOn) return;
  safe(() => {
    const sev = severityOf(rec.level);
    if (sev.number < 9) return; // info and above
    if (rec.withhold === true) return;
    const scope = currentTraceScope();
    const privacy = resolveTracePrivacy(scope);
    if (privacy.ghost || privacy.kid) return;
    const attrs: Attributes = {};
    for (const k of LOG_ATTR_KEYS) {
      const v = rec.meta[k];
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') attrs[k === 'service' ? 'digby.log.service' : `digby.log.${k}`] = v;
    }
    const stack = typeof rec.meta.stack === 'string' ? rec.meta.stack : null;
    if (stack) attrs['exception.stacktrace'] = scrubText(stack).slice(0, 2_000);
    const traceId = rec.traceId ?? (scope?.sampled ? scope.traceId : undefined);
    const spanId = rec.spanId ?? (scope?.sampled ? scope.spanId : undefined);
    otlp.addLog({
      timeMs: rec.timeMs ?? Date.now(),
      severityNumber: sev.number,
      severityText: sev.text,
      body: scrubText(typeof rec.message === 'string' ? rec.message : String(rec.message ?? '')).slice(0, MAX_LOG_BODY),
      attributes: scrubAttributes(attrs),
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {}),
    });
  });
}

// ── Admin status ──────────────────────────────────────────────────────────────

export interface ObservabilityStatus {
  /** This process's service.name — the status is per process (the web process answers the admin route). */
  serviceName: string;
  modelProfile: 'sovereign' | 'hosted';
  otlp: {
    configured: boolean;
    enabled: boolean;
    endpointHost: string | null;
    refusedReason: string | null;
    signals: { traces: boolean; metrics: boolean; logs: boolean };
    sampleRatio: number;
    exportUserIds: boolean;
    lastExportOkAt: string | null;
    lastExportErrorAt: string | null;
    lastError: string | null;
    queueDepth: number;
    dropped: number;
    perSignal: { traces: SignalStatus | null; metrics: SignalStatus | null; logs: SignalStatus | null };
  };
  langfuse: {
    configured: boolean;
    enabled: boolean;
    host: string | null;
    refusedReason: string | null;
    captureContent: boolean;
    lastExportOkAt: string | null;
    lastExportErrorAt: string | null;
    lastError: string | null;
    queueDepth: number;
    dropped: number;
  };
}

function latest(...isoTimes: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const t of isoTimes) if (t && (!best || t > best)) best = t;
  return best;
}

/** The read-only status the admin card shows. Works before init (configured-from-env, nothing enabled). Never throws. */
export function observabilityStatus(env: EnvLike = rt?.env ?? process.env): ObservabilityStatus {
  const otlpCfg = rt?.otlpCfg ?? readOtlpConfig(env, { defaultServiceName: 'digby-backend' });
  const lfCfg = rt?.lfCfg ?? readLangfuseConfig(env);
  const o = rt?.otlp?.status() ?? null;
  const signals = [o?.traces, o?.metrics, o?.logs];
  let lastError: string | null = null; let lastErrAt: string | null = null;
  for (const s of signals) if (s?.lastErrorAt && (!lastErrAt || s.lastErrorAt > lastErrAt)) { lastErrAt = s.lastErrorAt; lastError = s.lastError; }
  const lf = rt?.langfuse?.status() ?? null;
  return {
    serviceName: otlpCfg.serviceName,
    modelProfile: isSovereignProfile(env as NodeJS.ProcessEnv) ? 'sovereign' : 'hosted',
    otlp: {
      configured: otlpCfg.configured,
      enabled: !!otlpLive(),
      endpointHost: otlpCfg.endpointHost || null,
      refusedReason: rt?.otlpRefusal ?? null,
      signals: { ...otlpCfg.signals },
      sampleRatio: otlpCfg.sampleRatio,
      exportUserIds: otlpCfg.exportUserIds,
      lastExportOkAt: latest(o?.traces?.lastOkAt, o?.metrics?.lastOkAt, o?.logs?.lastOkAt),
      lastExportErrorAt: lastErrAt,
      lastError,
      queueDepth: (o?.traces?.queued ?? 0) + (o?.logs?.queued ?? 0),
      dropped: (o?.traces?.dropped ?? 0) + (o?.logs?.dropped ?? 0),
      perSignal: { traces: o?.traces ?? null, metrics: o?.metrics ?? null, logs: o?.logs ?? null },
    },
    langfuse: {
      configured: lfCfg.configured,
      enabled: !!langfuseLive(),
      host: lfCfg.hostLabel || null,
      refusedReason: rt?.langfuseRefusal ?? null,
      captureContent: lfCfg.captureContent,
      lastExportOkAt: lf?.lastOkAt ?? null,
      lastExportErrorAt: lf?.lastErrorAt ?? null,
      lastError: lf?.lastError ?? null,
      queueDepth: lf?.queued ?? 0,
      dropped: lf?.dropped ?? 0,
    },
  };
}
