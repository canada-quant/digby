/**
 * Telemetry export CONFIG (roadmap SEC-6) — pure: env in, config out.
 *
 * Two exporters, both OFF unless their destination is set:
 *   - OTLP/HTTP JSON (traces, metrics, logs) — the standard OTEL_* variables;
 *   - Langfuse public ingestion (model calls as generations, runs as traces).
 *
 * Only the OpenTelemetry variables this exporter honours are read (no SDK is
 * loaded and no npm package is added — docs/OBSERVABILITY.md):
 *   OTEL_EXPORTER_OTLP_ENDPOINT   base URL; /v1/traces, /v1/metrics, /v1/logs appended
 *   OTEL_EXPORTER_OTLP_HEADERS    k=v,k2=v2 (values URL-decoded, per the spec)
 *   OTEL_EXPORTER_OTLP_TIMEOUT    per-request timeout, ms (default 5000 here)
 *   OTEL_SERVICE_NAME             default digby-backend; the worker reports <name>-worker / digby-worker
 *   OTEL_RESOURCE_ATTRIBUTES      k=v,k2=v2 extra resource attributes
 *   OTEL_TRACES_SAMPLER           always_on | always_off | traceidratio | parentbased_traceidratio
 *   OTEL_TRACES_SAMPLER_ARG       the ratio for the ratio samplers (0..1, default 1)
 *   OTEL_TRACES_EXPORTER / OTEL_METRICS_EXPORTER / OTEL_LOGS_EXPORTER
 *                                 `none` turns that one signal off (anything else = otlp)
 *   OTEL_METRIC_EXPORT_INTERVAL   metric export cadence, ms (default 60000, floor 1000)
 *   OTEL_EXPORT_USER_IDS          true = raw user ids on spans (default: salted hash)
 * Langfuse:
 *   LANGFUSE_HOST, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_CAPTURE_CONTENT (default false)
 *
 * The SOVEREIGN destination rule lives here too (destinationRefusal): under
 * MODEL_PROFILE=sovereign an exporter only sends to a host the operator runs.
 *
 * LEAF apart from config/model-profile (itself a leaf: node http/https only).
 */
import { isHostedModelHost, isSovereignProfile, sovereignAllowedHosts } from '../../config/model-profile';

export type EnvLike = Record<string, string | undefined>;

export interface OtlpConfig {
  /** An endpoint is set (the operator asked for OTLP export). */
  configured: boolean;
  /** The base endpoint as configured (never shown — `endpointHost` is). */
  endpoint: string;
  /** host[:port] of the endpoint — the only part the admin status shows. */
  endpointHost: string;
  tracesUrl: string;
  metricsUrl: string;
  logsUrl: string;
  headers: Record<string, string>;
  serviceName: string;
  resourceAttributes: Record<string, string>;
  /** 0..1 — the trace-id ratio for head sampling. */
  sampleRatio: number;
  signals: { traces: boolean; metrics: boolean; logs: boolean };
  timeoutMs: number;
  metricIntervalMs: number;
  /** Export raw user ids instead of the salted hash. */
  exportUserIds: boolean;
}

export interface LangfuseConfig {
  /** Host AND both keys are set. */
  configured: boolean;
  host: string;
  hostLabel: string;
  ingestionUrl: string;
  publicKey: string;
  secretKey: string;
  /** Prompt / completion content export (LANGFUSE_CAPTURE_CONTENT=true). Never for ghost chats or kid accounts. */
  captureContent: boolean;
}

/** Batch + queue bounds shared by both exporters (constants: an operator tunes the destination, not these). */
export const EXPORT_LIMITS = {
  /** Items held per queue before the oldest is dropped. */
  maxQueue: 2048,
  /** Items per POST. */
  maxBatch: 256,
  /** Flush cadence for spans / logs / Langfuse events. */
  flushIntervalMs: 5_000,
  /** Graceful-shutdown flush bound. */
  shutdownMs: 5_000,
} as const;

export const DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_METRIC_INTERVAL_MS = 60_000;

function truthy(v: string | undefined): boolean {
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function decode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * Parse the OTEL `k=v,k2=v2` list format (OTEL_EXPORTER_OTLP_HEADERS,
 * OTEL_RESOURCE_ATTRIBUTES). Keys and values are trimmed and URL-decoded; a
 * value may itself contain `=` (only the first one splits); entries without a
 * key or without `=` are skipped. Never throws.
 */
export function parseKeyValueList(raw: string | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(raw ?? '').split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = decode(part.slice(0, eq).trim());
    const value = decode(part.slice(eq + 1).trim());
    if (!key) continue;
    out[key] = value;
  }
  return out;
}

/** OTEL_EXPORTER_OTLP_HEADERS → a header map (an alias of parseKeyValueList, named for the call sites). */
export const parseOtlpHeaders = parseKeyValueList;

/** The trace-id ratio implied by OTEL_TRACES_SAMPLER + OTEL_TRACES_SAMPLER_ARG (clamped 0..1; bad input = 1). */
export function samplerRatio(env: EnvLike): number {
  const sampler = String(env.OTEL_TRACES_SAMPLER ?? '').trim().toLowerCase();
  if (sampler === 'always_off' || sampler === 'parentbased_always_off') return 0;
  if (sampler === 'always_on' || sampler === 'parentbased_always_on') return 1;
  const raw = String(env.OTEL_TRACES_SAMPLER_ARG ?? '').trim();
  if (!raw) return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.min(1, Math.max(0, n));
}

function intMs(raw: string | undefined, fallback: number, floor: number): number {
  const n = Number(String(raw ?? '').trim());
  if (!raw || !Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(floor, Math.floor(n));
}

/** host[:port] of a URL, '' when it does not parse. Never includes credentials, path or query. */
export function urlHostLabel(url: string): string {
  try { return new URL(url).host; } catch { return ''; }
}

function joinPath(base: string, suffix: string): string {
  return `${base.replace(/\/+$/, '')}${suffix}`;
}

/**
 * The OTLP config. `defaultServiceName` is the process's own default
 * (digby-backend / digby-worker); `serviceSuffix` (the worker passes
 * '-worker') is appended to an OPERATOR-set OTEL_SERVICE_NAME so the web and
 * worker processes never share a service name even with one env file.
 */
export function readOtlpConfig(env: EnvLike, opts: { defaultServiceName: string; serviceSuffix?: string }): OtlpConfig {
  const endpoint = String(env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').trim();
  const configured = endpoint.length > 0;
  const named = String(env.OTEL_SERVICE_NAME ?? '').trim();
  const serviceName = named ? `${named}${opts.serviceSuffix ?? ''}` : opts.defaultServiceName;
  const off = (v: string | undefined) => String(v ?? '').trim().toLowerCase() === 'none';
  return {
    configured,
    endpoint,
    endpointHost: configured ? urlHostLabel(endpoint) : '',
    tracesUrl: configured ? joinPath(endpoint, '/v1/traces') : '',
    metricsUrl: configured ? joinPath(endpoint, '/v1/metrics') : '',
    logsUrl: configured ? joinPath(endpoint, '/v1/logs') : '',
    headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    serviceName,
    resourceAttributes: parseKeyValueList(env.OTEL_RESOURCE_ATTRIBUTES),
    sampleRatio: samplerRatio(env),
    signals: { traces: !off(env.OTEL_TRACES_EXPORTER), metrics: !off(env.OTEL_METRICS_EXPORTER), logs: !off(env.OTEL_LOGS_EXPORTER) },
    timeoutMs: intMs(env.OTEL_EXPORTER_OTLP_TIMEOUT, DEFAULT_TIMEOUT_MS, 100),
    metricIntervalMs: intMs(env.OTEL_METRIC_EXPORT_INTERVAL, DEFAULT_METRIC_INTERVAL_MS, 1_000),
    exportUserIds: truthy(env.OTEL_EXPORT_USER_IDS),
  };
}

export function readLangfuseConfig(env: EnvLike): LangfuseConfig {
  const host = String(env.LANGFUSE_HOST ?? '').trim();
  const publicKey = String(env.LANGFUSE_PUBLIC_KEY ?? '').trim();
  const secretKey = String(env.LANGFUSE_SECRET_KEY ?? '').trim();
  const configured = !!host && !!publicKey && !!secretKey;
  return {
    configured,
    host,
    hostLabel: host ? urlHostLabel(host) : '',
    ingestionUrl: host ? joinPath(host, '/api/public/ingestion') : '',
    publicKey,
    secretKey,
    captureContent: truthy(env.LANGFUSE_CAPTURE_CONTENT),
  };
}

// ── Sovereign destination rule ───────────────────────────────────────────────

const PRIVATE_V4 = [
  /^10\./, /^127\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^0\./,
];
/** Name suffixes that only resolve inside an operator's own network (RFC 6762 / 8375 / k8s / docker conventions). */
const INTERNAL_SUFFIXES = ['.local', '.internal', '.lan', '.home.arpa', '.localdomain', '.svc', '.cluster.local', '.intranet', '.corp'];

function bareHostname(host: string): string {
  let h = String(host || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']') > 0 ? h.indexOf(']') : undefined);
  const colon = h.lastIndexOf(':');
  if (colon > -1 && h.indexOf(':') === colon) h = h.slice(0, colon);
  return h.replace(/\.$/, '');
}

/**
 * True when `host` can only be a machine the operator runs: loopback, a
 * private / link-local / CGNAT address, a single-label name (a compose or k8s
 * service such as `otel-collector` or `langfuse-web`), or an internal-only DNS
 * suffix. A public FQDN never is — even the operator's own SaaS-hosted
 * collector must be named in SOVEREIGN_EGRESS_ALLOW_HOSTS to be used.
 */
export function isOperatorNetworkHost(host: string): boolean {
  const h = bareHostname(host);
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return PRIVATE_V4.some((re) => re.test(h));
  if (h.includes(':')) return h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h); // IPv6 loopback / ULA / link-local
  if (!h.includes('.')) return true;
  return INTERNAL_SUFFIXES.some((s) => h.endsWith(s));
}

/**
 * Why an exporter must NOT send to `url` under the current profile, or null
 * when it may. Hosted profile: never refused here (the operator chose a hosted
 * install). Sovereign profile: only the operator's own network
 * (isOperatorNetworkHost) or a host named in SOVEREIGN_EGRESS_ALLOW_HOSTS; a
 * hosted MODEL API is refused even then unless allow-listed (the egress
 * guard's own rule — the guard would refuse the request anyway).
 */
export function destinationRefusal(url: string, env: EnvLike = process.env): string | null {
  let host = '';
  try { host = new URL(url).hostname; } catch { return 'the endpoint is not a valid URL'; }
  if (!host) return 'the endpoint has no host';
  if (!isSovereignProfile(env as NodeJS.ProcessEnv)) return null;
  const bare = bareHostname(host);
  const allowed = sovereignAllowedHosts(env as NodeJS.ProcessEnv);
  if (allowed.has(bare)) return null;
  if (isHostedModelHost(bare)) return `${bare} is a hosted model API`;
  if (isOperatorNetworkHost(bare)) return null;
  return `${bare} is not on this operator's network and is not in SOVEREIGN_EGRESS_ALLOW_HOSTS`;
}
