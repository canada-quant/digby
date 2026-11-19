/**
 * Roadmap SEC-6 — telemetry export CONFIG: the standard OTEL_* parsing
 * (headers, resource attributes, sampler, per-signal switches), Langfuse's
 * all-three-or-nothing rule, the head sampler, and the SOVEREIGN destination
 * rule (an exporter only sends to a host the operator runs or allow-listed).
 */
import {
  destinationRefusal, isOperatorNetworkHost, parseKeyValueList, parseOtlpHeaders, readLangfuseConfig, readOtlpConfig, samplerRatio,
} from './config';
import { isValidSpanId, isValidTraceId, newSpanId, newTraceId, shouldSample } from './ids';

describe('OTEL_EXPORTER_OTLP_HEADERS parsing (k=v,k2=v2)', () => {
  it('parses pairs, trims, URL-decodes and keeps "=" inside a value', () => {
    expect(parseOtlpHeaders('api-key=abc123,x-tenant=acme%20corp')).toEqual({ 'api-key': 'abc123', 'x-tenant': 'acme corp' });
    expect(parseOtlpHeaders(' x-scope = team one , x=1')).toEqual({ 'x-scope': 'team one', x: '1' });
    expect(parseOtlpHeaders('sig=a=b=c')).toEqual({ sig: 'a=b=c' });
  });

  it('skips entries without a key or without "=", and tolerates empty / malformed input', () => {
    expect(parseOtlpHeaders('novalue,=orphan,,ok=1')).toEqual({ ok: '1' });
    expect(parseOtlpHeaders('')).toEqual({});
    expect(parseOtlpHeaders(undefined)).toEqual({});
    expect(parseOtlpHeaders('bad=%E0%A4%A')).toEqual({ bad: '%E0%A4%A' }); // undecodable stays raw, never throws
  });

  it('OTEL_RESOURCE_ATTRIBUTES uses the same list format', () => {
    expect(parseKeyValueList('deployment.environment=prod,service.namespace=digby')).toEqual({ 'deployment.environment': 'prod', 'service.namespace': 'digby' });
  });
});

describe('readOtlpConfig', () => {
  it('is OFF (not configured) unless an endpoint is set', () => {
    const cfg = readOtlpConfig({}, { defaultServiceName: 'digby-backend' });
    expect(cfg.configured).toBe(false);
    expect(cfg.tracesUrl).toBe('');
    expect(cfg.serviceName).toBe('digby-backend');
  });

  it('appends the signal paths to the base endpoint and exposes the host only', () => {
    const cfg = readOtlpConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318/' }, { defaultServiceName: 'digby-backend' });
    expect(cfg.configured).toBe(true);
    expect(cfg.tracesUrl).toBe('http://otel-collector:4318/v1/traces');
    expect(cfg.metricsUrl).toBe('http://otel-collector:4318/v1/metrics');
    expect(cfg.logsUrl).toBe('http://otel-collector:4318/v1/logs');
    expect(cfg.endpointHost).toBe('otel-collector:4318');
    const withCreds = readOtlpConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://user:pw@collector.internal/otlp?token=x' }, { defaultServiceName: 'd' });
    expect(withCreds.endpointHost).toBe('collector.internal');
  });

  it('service name: OTEL_SERVICE_NAME wins; the worker suffixes it so web and worker never collide', () => {
    expect(readOtlpConfig({ OTEL_SERVICE_NAME: 'acme-digby' }, { defaultServiceName: 'digby-backend' }).serviceName).toBe('acme-digby');
    expect(readOtlpConfig({ OTEL_SERVICE_NAME: 'acme-digby' }, { defaultServiceName: 'digby-worker', serviceSuffix: '-worker' }).serviceName).toBe('acme-digby-worker');
    expect(readOtlpConfig({}, { defaultServiceName: 'digby-worker', serviceSuffix: '-worker' }).serviceName).toBe('digby-worker');
  });

  it('per-signal switches: OTEL_{TRACES,METRICS,LOGS}_EXPORTER=none turns one signal off', () => {
    const cfg = readOtlpConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318', OTEL_LOGS_EXPORTER: 'none', OTEL_TRACES_EXPORTER: 'otlp' }, { defaultServiceName: 'd' });
    expect(cfg.signals).toEqual({ traces: true, metrics: true, logs: false });
  });

  it('timeout and metric interval: defaults, overrides and floors', () => {
    const d = readOtlpConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' }, { defaultServiceName: 'd' });
    expect(d.timeoutMs).toBe(5000);
    expect(d.metricIntervalMs).toBe(60000);
    const o = readOtlpConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318', OTEL_EXPORTER_OTLP_TIMEOUT: '1500', OTEL_METRIC_EXPORT_INTERVAL: '10' }, { defaultServiceName: 'd' });
    expect(o.timeoutMs).toBe(1500);
    expect(o.metricIntervalMs).toBe(1000);
    expect(readOtlpConfig({ OTEL_EXPORTER_OTLP_TIMEOUT: 'soon' }, { defaultServiceName: 'd' }).timeoutMs).toBe(5000);
  });

  it('user ids are hashed unless OTEL_EXPORT_USER_IDS=true', () => {
    expect(readOtlpConfig({}, { defaultServiceName: 'd' }).exportUserIds).toBe(false);
    expect(readOtlpConfig({ OTEL_EXPORT_USER_IDS: 'true' }, { defaultServiceName: 'd' }).exportUserIds).toBe(true);
  });
});

describe('the sampler', () => {
  it('OTEL_TRACES_SAMPLER_ARG is a clamped ratio; always_on / always_off override it; garbage keeps everything', () => {
    expect(samplerRatio({})).toBe(1);
    expect(samplerRatio({ OTEL_TRACES_SAMPLER_ARG: '0.25' })).toBe(0.25);
    expect(samplerRatio({ OTEL_TRACES_SAMPLER_ARG: '7' })).toBe(1);
    expect(samplerRatio({ OTEL_TRACES_SAMPLER_ARG: '-1' })).toBe(0);
    expect(samplerRatio({ OTEL_TRACES_SAMPLER_ARG: 'half' })).toBe(1);
    expect(samplerRatio({ OTEL_TRACES_SAMPLER: 'always_off', OTEL_TRACES_SAMPLER_ARG: '1' })).toBe(0);
    expect(samplerRatio({ OTEL_TRACES_SAMPLER: 'parentbased_always_on', OTEL_TRACES_SAMPLER_ARG: '0' })).toBe(1);
    expect(samplerRatio({ OTEL_TRACES_SAMPLER: 'parentbased_traceidratio', OTEL_TRACES_SAMPLER_ARG: '0.1' })).toBe(0.1);
  });

  it('TraceIdRatioBased: deterministic on the trace id low 64 bits', () => {
    const low0 = 'f'.repeat(16) + '0'.repeat(15) + '1';
    const lowMax = '0'.repeat(15) + '1' + 'f'.repeat(16);
    expect(shouldSample(low0, 0.0001)).toBe(true);
    expect(shouldSample(lowMax, 0.9999)).toBe(false);
    expect(shouldSample(lowMax, 1)).toBe(true);
    expect(shouldSample(low0, 0)).toBe(false);
    expect(shouldSample(low0, 0.5)).toBe(shouldSample(low0, 0.5)); // same id, same answer
  });

  it('keeps roughly `ratio` of random traces', () => {
    let kept = 0;
    for (let i = 0; i < 4000; i++) if (shouldSample(newTraceId(), 0.25)) kept += 1;
    expect(kept / 4000).toBeGreaterThan(0.2);
    expect(kept / 4000).toBeLessThan(0.3);
  });

  it('ids are W3C-shaped', () => {
    expect(isValidTraceId(newTraceId())).toBe(true);
    expect(isValidSpanId(newSpanId())).toBe(true);
    expect(isValidTraceId('0'.repeat(32))).toBe(false);
  });
});

describe('Langfuse config', () => {
  it('needs host AND both keys; content capture defaults off', () => {
    expect(readLangfuseConfig({ LANGFUSE_HOST: 'http://langfuse:3000' }).configured).toBe(false);
    const cfg = readLangfuseConfig({ LANGFUSE_HOST: 'http://langfuse:3000/', LANGFUSE_PUBLIC_KEY: 'pk-lf-test', LANGFUSE_SECRET_KEY: 'sk-lf-test' });
    expect(cfg.configured).toBe(true);
    expect(cfg.ingestionUrl).toBe('http://langfuse:3000/api/public/ingestion');
    expect(cfg.hostLabel).toBe('langfuse:3000');
    expect(cfg.captureContent).toBe(false);
    expect(readLangfuseConfig({ LANGFUSE_CAPTURE_CONTENT: 'true' }).captureContent).toBe(true);
  });
});

describe('sovereign destination rule', () => {
  const sov = { MODEL_PROFILE: 'sovereign' };

  it('hosted profile: never refused here', () => {
    expect(destinationRefusal('https://otlp.observability-saas.example.com', {})).toBeNull();
    expect(destinationRefusal('https://cloud.langfuse.com', {})).toBeNull();
  });

  it('sovereign: the operator network passes (compose / k8s service names, private ranges, internal suffixes)', () => {
    for (const url of ['http://otel-collector:4318', 'http://langfuse-web:3000', 'http://127.0.0.1:4318', 'http://10.2.3.4:4318', 'http://192.168.1.20', 'http://172.20.0.5:4318', 'http://collector.monitoring.svc.cluster.local:4318', 'http://tempo.internal', 'http://[::1]:4318', 'http://localhost:4318']) {
      expect([url, destinationRefusal(url, sov)]).toEqual([url, null]);
    }
  });

  it('sovereign: a public SaaS host is refused with a reason that names the fix', () => {
    const why = destinationRefusal('https://otlp.observability-saas.example.com/v1', sov);
    expect(why).toContain('otlp.observability-saas.example.com');
    expect(why).toContain('SOVEREIGN_EGRESS_ALLOW_HOSTS');
    expect(destinationRefusal('https://cloud.langfuse.com', sov)).not.toBeNull();
    expect(destinationRefusal('http://8.8.8.8:4318', sov)).not.toBeNull();
  });

  it('sovereign: SOVEREIGN_EGRESS_ALLOW_HOSTS lets a named host through; a hosted MODEL API stays refused unless named', () => {
    expect(destinationRefusal('https://cloud.langfuse.com', { ...sov, SOVEREIGN_EGRESS_ALLOW_HOSTS: 'cloud.langfuse.com' })).toBeNull();
    expect(destinationRefusal('https://api.openai.com/v1', sov)).toContain('hosted model API');
    expect(destinationRefusal('https://api.openai.com/v1', { ...sov, SOVEREIGN_EGRESS_ALLOW_HOSTS: 'api.openai.com' })).toBeNull();
  });

  it('garbage URLs are refused, never thrown', () => {
    expect(destinationRefusal('not a url', sov)).not.toBeNull();
    expect(destinationRefusal('not a url', {})).not.toBeNull();
  });

  it('isOperatorNetworkHost: public names and public IPs are not', () => {
    expect(isOperatorNetworkHost('example.com')).toBe(false);
    expect(isOperatorNetworkHost('1.1.1.1')).toBe(false);
    expect(isOperatorNetworkHost('172.32.0.1')).toBe(false);
    expect(isOperatorNetworkHost('otel')).toBe(true);
  });
});
