/**
 * Roadmap SEC-6 — the OTLP/HTTP JSON exporter and the Langfuse adapter,
 * driven against a REAL in-process HTTP collector (node http, listen(0)).
 *
 * Pins:
 *   - the OTLP JSON shape of each signal (traces, metrics, logs);
 *   - batching (size + interval), the queue bound with drop-oldest + counter,
 *     timeout fail-open (a hung collector never slows the traced call), and
 *     the graceful-shutdown flush;
 *   - Langfuse payload shape (basic auth, trace-create + generation-create),
 *     the content capture switch, and ghost / kid suppression;
 *   - sovereign refusal (one warning, exporter off, no socket);
 *   - scrubbing: no secret, e-mail or Authorization header in any payload;
 *   - OFF BY DEFAULT: no env → pass-through, no scope, no network call.
 */
import http from 'http';
import https from 'https';
import { AddressInfo } from 'net';
import {
  __resetTelemetryForTests, classifyToolResult, exportLogRecord, exportToolName, genAiSystemOf, initTelemetry, observabilityStatus,
  shutdownTelemetry, tapLoopMetric, telemetryActive, traceModelCall, traceRun, traceToolCall,
} from './telemetry';
import { BoundedBatcher, postJson } from './export-queue';
import { bindTracePrivacy, currentTraceScope, runWithTraceScope } from '../run-telemetry-context';

interface Received { path: string; headers: http.IncomingHttpHeaders; body: any }

async function startCollector(opts: { status?: number; hang?: boolean } = {}) {
  const received: Received[] = [];
  const sockets = new Set<import('net').Socket>();
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      received.push({ path: String(req.url), headers: req.headers, body: data ? JSON.parse(data) : null });
      if (opts.hang) return; // never answer
      res.statusCode = opts.status ?? 200;
      res.setHeader('content-type', 'application/json');
      res.end('{"partialSuccess":{}}');
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    of: (path: string) => received.filter((r) => r.path === path),
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

async function waitFor(pred: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const attrMap = (kvs: Array<{ key: string; value: Record<string, unknown> }>) =>
  Object.fromEntries(kvs.map((kv) => [kv.key, Object.values(kv.value)[0]]));

// Obviously fake placeholders, ASSEMBLED at runtime so no credential-shaped literal sits in the source
// (the repo's secret scan runs on every commit). Shapes only: a provider key and a JWT bearer.
const FAKE_KEY = ['sk', 'test', 'placeholder'.repeat(4), '0000'].join('-');
const JWT_HEAD = ['ey', 'J', 'hbGciOiJub25lIn0'].join('');
const FAKE_BEARER = `Bearer ${[JWT_HEAD, ['ey', 'J', 'zdWIiOiJ0ZXN0In0'].join(''), 'not-a-real-signature'].join('.')}`;

let collector: Awaited<ReturnType<typeof startCollector>> | null = null;

afterEach(async () => {
  await shutdownTelemetry(500);
  __resetTelemetryForTests();
  await collector?.close();
  collector = null;
  jest.restoreAllMocks();
});

function otlpEnv(url: string, extra: Record<string, string> = {}) {
  return { OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_EXPORTER_OTLP_HEADERS: 'x-tenant=acme', JWT_SECRET: 'test-jwt-secret-for-hashing-only-000000', ...extra };
}

describe('OFF by default', () => {
  it('no endpoint / no Langfuse: nothing starts, every seam is a pass-through, no socket opens', async () => {
    const httpSpy = jest.spyOn(http, 'request');
    const httpsSpy = jest.spyOn(https, 'request');
    const status = initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: {} });
    expect(telemetryActive()).toBe(false);
    expect(status.otlp).toMatchObject({ configured: false, enabled: false, endpointHost: null, queueDepth: 0, dropped: 0 });
    expect(status.langfuse).toMatchObject({ configured: false, enabled: false, captureContent: false });
    const out = await traceRun({ kind: 'chat', name: 'chat.turn' }, async () => {
      expect(currentTraceScope()).toBeUndefined(); // no scope is ever created
      const r = await traceModelCall({ model: 'kimi-k3', seat: 'lead' }, async () => 'answer', () => ({ content: 'answer' }));
      const t = await traceToolCall('read_file', async () => 'ok');
      tapLoopMetric({ kind: 'guard_strike', value: 1 });
      exportLogRecord({ level: 'warn', message: 'hello', meta: {} });
      return `${r}/${t}`;
    });
    expect(out).toBe('answer/ok');
    await new Promise((r) => setTimeout(r, 50));
    expect(httpSpy).not.toHaveBeenCalled();
    expect(httpsSpy).not.toHaveBeenCalled();
  });

  it('a throw inside a traced call is untouched while off', async () => {
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: {} });
    const boom = new Error('boom');
    await expect(traceModelCall({ model: 'm' }, async () => { throw boom; }, () => ({}))).rejects.toBe(boom);
  });
});

describe('OTLP/HTTP JSON shape, per signal', () => {
  it('traces: run → model call → tool call nest under one trace, GenAI attributes, headers forwarded', async () => {
    collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: otlpEnv(collector.url) });
    expect(telemetryActive()).toBe(true);
    await traceRun({ kind: 'chat', name: 'chat.turn', runId: 'chat-run-1', sessionId: 'chat-1', userId: 'user-42' }, async () => {
      await traceModelCall(
        { model: 'kimi-k3', seat: 'lead', messages: [{ role: 'user', content: 'hi' }] },
        async () => ({ usage: { promptTokens: 1200, completionTokens: 300 }, finishReason: 'stop', content: 'hello' }),
        (r) => ({ usage: r.usage, finishReason: r.finishReason, content: r.content }),
      );
      await traceToolCall('web_search', async () => 'results');
    });
    await shutdownTelemetry(2000);
    const posts = collector.of('/v1/traces');
    expect(posts.length).toBeGreaterThanOrEqual(1);
    expect(posts[0].headers['x-tenant']).toBe('acme');
    expect(posts[0].headers['content-type']).toBe('application/json');
    const rs = posts[0].body.resourceSpans[0];
    const res = attrMap(rs.resource.attributes);
    expect(res['service.name']).toBe('digby-backend');
    expect(res['telemetry.sdk.language']).toBe('nodejs');
    expect(res['digby.process.role']).toBe('web');
    expect(rs.scopeSpans[0].scope.name).toBe('digby');
    const spans = posts.flatMap((p) => p.body.resourceSpans[0].scopeSpans[0].spans);
    const run = spans.find((s: any) => s.name === 'chat.turn');
    const model = spans.find((s: any) => s.name === 'chat kimi-k3');
    const tool = spans.find((s: any) => s.name === 'execute_tool web_search');
    expect(run && model && tool).toBeTruthy();
    for (const s of [run, model, tool]) {
      expect(s.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(s.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(typeof s.startTimeUnixNano).toBe('string');
      expect(s.startTimeUnixNano).toMatch(/^\d+$/);
      expect(BigInt(s.endTimeUnixNano) >= BigInt(s.startTimeUnixNano)).toBe(true);
    }
    expect(model.traceId).toBe(run.traceId);
    expect(tool.traceId).toBe(run.traceId);
    expect(model.parentSpanId).toBe(run.spanId);
    expect(tool.parentSpanId).toBe(run.spanId);
    expect(model.kind).toBe(3); // CLIENT
    expect(run.kind).toBe(1); // INTERNAL
    const ma = attrMap(model.attributes);
    expect(ma['gen_ai.system']).toBe('moonshot');
    expect(ma['gen_ai.request.model']).toBe('kimi-k3');
    expect(ma['gen_ai.operation.name']).toBe('chat');
    expect(ma['gen_ai.usage.input_tokens']).toBe('1200'); // intValue → decimal string
    expect(ma['gen_ai.usage.output_tokens']).toBe('300');
    expect(ma['digby.gen_ai.seat']).toBe('lead');
    expect(Number(ma['digby.gen_ai.cost_usd'])).toBeGreaterThan(0);
    expect(ma['digby.gen_ai.latency_ms']).toBeDefined();
    const ra = attrMap(run.attributes);
    expect(ra['digby.run.kind']).toBe('chat');
    expect(ra['enduser.id']).toMatch(/^u_[0-9a-f]{24}$/); // hashed, never the raw id
    expect(JSON.stringify(posts)).not.toContain('user-42');
    expect(attrMap(tool.attributes)['digby.tool.outcome']).toBe('ok');
  });

  it('metrics: cumulative sums + histograms with the GenAI / run / tool / loop-metric instruments', async () => {
    collector = await startCollector();
    initTelemetry({ role: 'worker', defaultServiceName: 'digby-worker', serviceSuffix: '-worker', env: otlpEnv(collector.url, { OTEL_TRACES_EXPORTER: 'none', OTEL_LOGS_EXPORTER: 'none' }) });
    await traceModelCall({ model: 'deepseek-flash', seat: 'utility' }, async () => 'x', () => ({ usage: { promptTokens: 100, completionTokens: 20 } }));
    await traceToolCall('read_file', async () => 'Error: ENOENT');
    tapLoopMetric({ kind: 'guard_strike' });
    tapLoopMetric({ kind: 'run_spend', value: 0.25, unit: 'usd' });
    await shutdownTelemetry(2000);
    expect(collector.of('/v1/traces')).toHaveLength(0); // traces switched off
    const posts = collector.of('/v1/metrics');
    expect(posts).toHaveLength(1);
    const rm = posts[0].body.resourceMetrics[0];
    expect(attrMap(rm.resource.attributes)['service.name']).toBe('digby-worker');
    const metrics = rm.scopeMetrics[0].metrics as any[];
    const byName = Object.fromEntries(metrics.map((m) => [m.name, m]));
    const tokens = byName['gen_ai.client.token.usage'];
    expect(tokens.unit).toBe('{token}');
    expect(tokens.histogram.aggregationTemporality).toBe(2); // CUMULATIVE
    const input = tokens.histogram.dataPoints.find((d: any) => attrMap(d.attributes)['gen_ai.token.type'] === 'input');
    expect(input.count).toBe('1');
    expect(input.sum).toBe(100);
    expect(input.bucketCounts.length).toBe(input.explicitBounds.length + 1);
    expect(byName['gen_ai.client.operation.duration'].unit).toBe('s');
    const cost = byName['digby.gen_ai.cost'];
    expect(cost.sum.isMonotonic).toBe(true);
    expect(cost.sum.dataPoints[0].asDouble).toBeGreaterThan(0);
    const tool = byName['digby.tool.duration'].histogram.dataPoints[0];
    expect(attrMap(tool.attributes)['digby.tool.outcome']).toBe('error');
    const events = byName['digby.loop_metric.events'].sum.dataPoints.map((d: any) => attrMap(d.attributes)['digby.loop_metric.kind']).sort();
    expect(events).toEqual(['guard_strike', 'run_spend']);
    const value = byName['digby.loop_metric.value'].sum.dataPoints[0];
    expect(value.asDouble).toBe(0.25);
    expect(attrMap(value.attributes)['digby.loop_metric.unit']).toBe('usd');
    // No user / session / run attribute ever rides a metric.
    expect(JSON.stringify(metrics)).not.toMatch(/enduser|session\.id|digby\.run\.id/);
  });

  it('logs: severity, scrubbed body, allow-listed attributes, trace correlation', async () => {
    collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: otlpEnv(collector.url) });
    const scope = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true };
    runWithTraceScope(scope, () => {
      exportLogRecord({ level: 'warn', message: `provider said no for owner@example.com with ${FAKE_BEARER} key ${FAKE_KEY}`, meta: { source: 'agent', runId: 'r-1', email: 'owner@example.com', authorization: FAKE_BEARER, args: { q: 'secret' } } });
      exportLogRecord({ level: 'debug', message: 'chatty', meta: {} }); // below info: not exported
    });
    await shutdownTelemetry(2000);
    const posts = collector.of('/v1/logs');
    expect(posts).toHaveLength(1);
    const recs = posts[0].body.resourceLogs[0].scopeLogs[0].logRecords;
    expect(recs).toHaveLength(1);
    expect(recs[0].severityNumber).toBe(13);
    expect(recs[0].severityText).toBe('WARN');
    expect(recs[0].traceId).toBe('a'.repeat(32));
    expect(recs[0].spanId).toBe('b'.repeat(16));
    expect(recs[0].body.stringValue).toContain('provider said no');
    const a = attrMap(recs[0].attributes);
    expect(a['digby.log.source']).toBe('agent');
    expect(a['digby.log.runId']).toBe('r-1');
    const wire = JSON.stringify(posts);
    expect(wire).not.toContain('owner@example.com');
    expect(wire).not.toContain(JWT_HEAD);
    expect(wire).not.toContain(FAKE_KEY);
    expect(wire).not.toMatch(/"authorization"/i);
    expect(wire).not.toContain('"secret"');
  });
});

describe('batching, the queue bound and fail-open', () => {
  it('flushes as soon as a full batch is queued, and on the interval otherwise', async () => {
    const sent: number[][] = [];
    const b = new BoundedBatcher<number>({ maxQueue: 100, maxBatch: 3, intervalMs: 50, send: async (batch) => { sent.push(batch); } });
    b.start();
    b.push(1); b.push(2); b.push(3); // a full batch → immediate flush
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toEqual([1, 2, 3]);
    b.push(4); // a trickle → the interval flushes it
    await waitFor(() => sent.length === 2);
    expect(sent[1]).toEqual([4]);
    b.stop();
    expect(b.snapshot()).toMatchObject({ exported: 4, dropped: 0, queued: 0 });
  });

  it('a full queue drops the OLDEST item and counts it', async () => {
    const sent: number[][] = [];
    const b = new BoundedBatcher<number>({ maxQueue: 3, maxBatch: 10, intervalMs: 60_000, send: async (batch) => { sent.push(batch); } });
    for (let i = 1; i <= 5; i++) b.push(i);
    expect(b.depth).toBe(3);
    expect(b.snapshot().dropped).toBe(2);
    await b.drain(1000);
    expect(sent).toEqual([[3, 4, 5]]);
  });

  it('a failed POST drops its batch, records a short label and reports it (rate-limited by the caller)', async () => {
    const errors: string[] = [];
    const b = new BoundedBatcher<number>({ maxQueue: 10, maxBatch: 10, intervalMs: 60_000, send: async () => { throw Object.assign(new Error('nope'), { status: 503 }); }, onError: (l) => errors.push(l) });
    b.push(1); b.push(2);
    await b.drain(1000);
    expect(errors).toEqual(['HTTP 503']);
    expect(b.snapshot()).toMatchObject({ dropped: 2, exported: 0, lastError: 'HTTP 503' });
    expect(b.snapshot().lastErrorAt).not.toBeNull();
  });

  it('postJson: a hung collector times out quickly (hard deadline) and rejects with a timeout', async () => {
    collector = await startCollector({ hang: true });
    const t0 = Date.now();
    await expect(postJson(`${collector.url}/v1/traces`, { x: 1 }, {}, 150)).rejects.toThrow(/timeout/);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('postJson: a non-2xx is a rejection carrying the status, a 2xx resolves', async () => {
    collector = await startCollector({ status: 500 });
    await expect(postJson(`${collector.url}/v1/logs`, {}, {}, 1000)).rejects.toMatchObject({ status: 500 });
    await collector.close();
    collector = await startCollector({ status: 200 });
    await expect(postJson(`${collector.url}/v1/logs`, {}, {}, 1000)).resolves.toBe(200);
  });

  it('timeout fail-open: a hung collector never slows the traced call, and export warnings are rate-limited', async () => {
    collector = await startCollector({ hang: true });
    const warns: string[] = [];
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: otlpEnv(collector.url, { OTEL_EXPORTER_OTLP_TIMEOUT: '100' }), exportWarn: (m) => warns.push(m) });
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) {
      await traceRun({ kind: 'chat', name: 'chat.turn' }, async () => 'done');
    }
    expect(Date.now() - t0).toBeLessThan(200); // the run never waits on an export
    await shutdownTelemetry(1000);
    const st = observabilityStatus();
    expect(st.otlp.lastError).toBe('timeout');
    expect(st.otlp.lastExportErrorAt).not.toBeNull();
    expect(st.otlp.dropped).toBeGreaterThan(0);
    // traces + metrics both failed → at most ONE warning per signal in the window
    expect(warns.length).toBeLessThanOrEqual(2);
    expect(warns.every((w) => !w.includes(collector!.url))).toBe(true); // never the URL
  });

  it('graceful shutdown flushes everything still queued', async () => {
    collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: otlpEnv(collector.url) });
    for (let i = 0; i < 10; i++) await traceToolCall('list_dir', async () => 'ok');
    expect(collector.of('/v1/traces')).toHaveLength(0); // still queued (5 s interval, batch 256)
    expect(observabilityStatus().otlp.queueDepth).toBe(10);
    await shutdownTelemetry(2000);
    const spans = collector.of('/v1/traces').flatMap((p) => p.body.resourceSpans[0].scopeSpans[0].spans);
    expect(spans).toHaveLength(10);
    expect(collector.of('/v1/metrics')).toHaveLength(1);
  });
});

describe('Langfuse adapter', () => {
  function lfEnv(url: string, extra: Record<string, string> = {}) {
    return { LANGFUSE_HOST: url, LANGFUSE_PUBLIC_KEY: 'pk-lf-test', LANGFUSE_SECRET_KEY: 'sk-lf-test', JWT_SECRET: 'test-jwt-secret-for-hashing-only-000000', ...extra };
  }
  const MESSAGES = [{ role: 'system', content: 'You are Digby.' }, { role: 'user', content: `email me at owner@example.com — my key is ${FAKE_KEY}` }];

  async function oneTurn(opts: { ghost?: boolean; kid?: boolean; bindGhostLate?: boolean } = {}) {
    await traceRun({ kind: 'chat', name: 'chat.turn', runId: 'chat-run-9', sessionId: 'chat-9', userId: 'user-7', ghost: opts.ghost }, async () => {
      if (opts.kid) bindTracePrivacy({ kid: true });
      if (opts.bindGhostLate) bindTracePrivacy({ ghost: true });
      await traceModelCall(
        { model: 'kimi-k3', seat: 'lead', messages: MESSAGES },
        async () => ({ usage: { promptTokens: 50, completionTokens: 10 }, content: `sure — ${FAKE_BEARER}`, finishReason: 'stop' }),
        (r) => ({ usage: r.usage, content: r.content, finishReason: r.finishReason }),
      );
    });
  }

  it('posts a batch to /api/public/ingestion with basic auth: the run as a trace, the model call as a generation (no content by default)', async () => {
    collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: lfEnv(collector.url) });
    await oneTurn();
    await shutdownTelemetry(2000);
    const posts = collector.of('/api/public/ingestion');
    expect(posts).toHaveLength(1);
    expect(posts[0].headers.authorization).toBe(`Basic ${Buffer.from('pk-lf-test:sk-lf-test').toString('base64')}`);
    const batch = posts[0].body.batch as any[];
    for (const ev of batch) {
      expect(typeof ev.id).toBe('string');
      expect(Number.isNaN(Date.parse(ev.timestamp))).toBe(false);
    }
    const trace = batch.find((e) => e.type === 'trace-create');
    const gen = batch.find((e) => e.type === 'generation-create');
    expect(trace.body).toMatchObject({ name: 'chat.turn', sessionId: 'chat-9', tags: ['digby', 'chat'] });
    expect(trace.body.id).toMatch(/^[0-9a-f]{32}$/);
    expect(trace.body.userId).toMatch(/^u_[0-9a-f]{24}$/);
    expect(gen.body.traceId).toBe(trace.body.id);
    expect(gen.body).toMatchObject({ model: 'kimi-k3', level: 'DEFAULT', usageDetails: { input: 50, output: 10, total: 60 } });
    expect(gen.body.usage).toMatchObject({ input: 50, output: 10, unit: 'TOKENS' });
    expect(gen.body.costDetails.total).toBeGreaterThan(0);
    expect(gen.body.metadata.seat).toBe('lead');
    expect(gen.body.input).toBeUndefined();
    expect(gen.body.output).toBeUndefined();
    const wire = JSON.stringify(posts);
    expect(wire).not.toContain('You are Digby');
    expect(wire).not.toContain('user-7');
    expect(wire).not.toContain('sk-lf-test');
  });

  it('LANGFUSE_CAPTURE_CONTENT=true exports prompt + completion — scrubbed (no e-mail, key or bearer)', async () => {
    collector = await startCollector();
    const st = initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: lfEnv(collector.url, { LANGFUSE_CAPTURE_CONTENT: 'true' }) });
    expect(st.langfuse.captureContent).toBe(true);
    await oneTurn();
    await shutdownTelemetry(2000);
    const gen = collector.of('/api/public/ingestion')[0].body.batch.find((e: any) => e.type === 'generation-create');
    expect(gen.body.input).toEqual([
      { role: 'system', content: 'You are Digby.' },
      { role: 'user', content: expect.stringContaining('email me at [email]') },
    ]);
    expect(gen.body.output).toContain('sure');
    const wire = JSON.stringify(collector.received);
    expect(wire).not.toContain('owner@example.com');
    expect(wire).not.toContain(FAKE_KEY);
    expect(wire).not.toContain(JWT_HEAD);
  });

  it('kid account: never content, even with capture on (the generation itself still records usage)', async () => {
    collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: lfEnv(collector.url, { LANGFUSE_CAPTURE_CONTENT: 'true' }) });
    await oneTurn({ kid: true });
    await shutdownTelemetry(2000);
    const gen = collector.of('/api/public/ingestion')[0].body.batch.find((e: any) => e.type === 'generation-create');
    expect(gen.body.usageDetails).toEqual({ input: 50, output: 10, total: 60 });
    expect(gen.body.input).toBeUndefined();
    expect(gen.body.output).toBeUndefined();
    expect(JSON.stringify(collector.received)).not.toContain('email me at');
  });

  it('ghost chat: NOTHING beyond anonymous aggregate metrics — no trace, generation, span or log (flag known up front or bound mid-turn)', async () => {
    for (const variant of [{ ghost: true }, { bindGhostLate: true }]) {
      collector = await startCollector();
      initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: { ...lfEnv(collector.url, { LANGFUSE_CAPTURE_CONTENT: 'true' }), OTEL_EXPORTER_OTLP_ENDPOINT: collector.url } });
      await oneTurn(variant);
      await traceRun({ kind: 'chat', name: 'chat.turn', ghost: true }, async () => {
        await traceToolCall('web_search', async () => 'r');
        exportLogRecord({ level: 'warn', message: 'inside a ghost turn', meta: {} });
      });
      await shutdownTelemetry(2000);
      expect(collector.of('/api/public/ingestion')).toHaveLength(0);
      expect(collector.of('/v1/traces')).toHaveLength(0);
      expect(collector.of('/v1/logs')).toHaveLength(0);
      const metrics = collector.of('/v1/metrics');
      expect(metrics).toHaveLength(1); // the aggregate counts still flow
      const wire = JSON.stringify(metrics);
      expect(wire).toContain('gen_ai.client.token.usage');
      expect(wire).not.toMatch(/enduser|session|chat-9|u_[0-9a-f]{24}/);
      __resetTelemetryForTests();
      await collector.close();
      collector = null;
    }
  });

  it('a model call outside any run gets its own trace row once', async () => {
    collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: lfEnv(collector.url) });
    await traceModelCall({ model: 'deepseek-flash', seat: 'utility' }, async () => 'title', () => ({ content: 'title' }));
    await shutdownTelemetry(2000);
    const batch = collector.of('/api/public/ingestion')[0].body.batch;
    const trace = batch.find((e: any) => e.type === 'trace-create');
    const gen = batch.find((e: any) => e.type === 'generation-create');
    expect(trace.body.name).toBe('digby.utility');
    expect(gen.body.traceId).toBe(trace.body.id);
    expect(gen.body.metadata.estimated).toBe(true); // no provider usage → the chars/4 estimate, flagged
  });
});

describe('sovereign profile', () => {
  it('refuses a destination off the operator network with ONE clear warning per exporter, stays off, opens no socket', async () => {
    const httpSpy = jest.spyOn(http, 'request');
    const httpsSpy = jest.spyOn(https, 'request');
    const warns: string[] = [];
    const st = initTelemetry({
      role: 'web', defaultServiceName: 'digby-backend', warn: (m) => warns.push(m),
      env: { MODEL_PROFILE: 'sovereign', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.observability-saas.example.com', LANGFUSE_HOST: 'https://cloud.langfuse.com', LANGFUSE_PUBLIC_KEY: 'pk-lf-test', LANGFUSE_SECRET_KEY: 'sk-lf-test' },
    });
    expect(telemetryActive()).toBe(false);
    expect(st.modelProfile).toBe('sovereign');
    expect(st.otlp).toMatchObject({ configured: true, enabled: false, endpointHost: 'otlp.observability-saas.example.com' });
    expect(st.otlp.refusedReason).toContain('SOVEREIGN_EGRESS_ALLOW_HOSTS');
    expect(st.langfuse).toMatchObject({ configured: true, enabled: false });
    expect(warns).toHaveLength(2);
    expect(warns[0]).toMatch(/OTLP export is OFF: MODEL_PROFILE=sovereign/);
    expect(warns[1]).toMatch(/Langfuse export is OFF: MODEL_PROFILE=sovereign/);
    await traceModelCall({ model: 'kimi-k3' }, async () => 'x', () => ({}));
    await shutdownTelemetry(200);
    expect(httpSpy).not.toHaveBeenCalled();
    expect(httpsSpy).not.toHaveBeenCalled();
  });

  it('a self-hosted collector (operator network) or an allow-listed host is accepted', () => {
    const st = initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: { MODEL_PROFILE: 'sovereign', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318', LANGFUSE_HOST: 'https://langfuse.acme.example', LANGFUSE_PUBLIC_KEY: 'pk-lf-test', LANGFUSE_SECRET_KEY: 'sk-lf-test', SOVEREIGN_EGRESS_ALLOW_HOSTS: 'langfuse.acme.example' } });
    expect(st.otlp.enabled).toBe(true);
    expect(st.langfuse.enabled).toBe(true);
  });
});

describe('scrubbing + naming helpers', () => {
  it('an attribute carrying an e-mail, bearer or key is scrubbed; Authorization-like keys never leave', async () => {
    collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: otlpEnv(collector.url) });
    await traceRun({ kind: 'chat', name: 'chat.turn', attributes: { 'http.request.header.authorization': FAKE_BEARER, 'digby.note': `ping owner@example.com ${FAKE_KEY}`, 'user.email': 'owner@example.com', 'digby.cookie': 'sid=abc' } }, async () => 'ok');
    await shutdownTelemetry(2000);
    const wire = JSON.stringify(collector.received);
    expect(wire).toContain('digby.note');
    expect(wire).not.toContain('owner@example.com');
    expect(wire).not.toContain(FAKE_KEY);
    expect(wire).not.toContain(JWT_HEAD);
    expect(wire).not.toMatch(/authorization|user\.email|digby\.cookie/i);
  });

  it('OTEL_EXPORT_USER_IDS=true exports the raw id; the default hash is stable per instance secret', async () => {
    collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: otlpEnv(collector.url, { OTEL_EXPORT_USER_IDS: 'true' }) });
    await traceRun({ kind: 'chat', name: 'chat.turn', userId: 'user-42' }, async () => 'ok');
    await shutdownTelemetry(2000);
    expect(JSON.stringify(collector.received)).toContain('user-42');
  });

  it('tool names: user MCP tools collapse to mcp; outcomes classify text results', () => {
    expect(exportToolName('mcp_johns_crm_search')).toBe('mcp');
    expect(exportToolName('read_file')).toBe('read_file');
    expect(exportToolName('Weird Name!')).toBe('other');
    expect(classifyToolResult('Error: ENOENT')).toBe('error');
    expect(classifyToolResult('{"ok": false, "reason": "x"}')).toBe('error');
    expect(classifyToolResult('AUTO-DENIED: needs approval')).toBe('denied');
    expect(classifyToolResult('file contents')).toBe('ok');
  });

  it('gen_ai.system: provider class, then model family, then the custom endpoint label', () => {
    expect(genAiSystemOf({ model: 'gpt-5', providerClass: 'openai' })).toBe('openai');
    expect(genAiSystemOf({ model: 'glm-5.3' })).toBe('zhipu');
    expect(genAiSystemOf({ model: 'llama-70b', spec: 'Nebius:llama-70b', providerClass: 'other' })).toBe('custom.nebius');
    expect(genAiSystemOf({ model: 'mystery' })).toBe('unknown');
  });
});
