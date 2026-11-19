/**
 * Roadmap SEC-6 — the Express request telemetry middleware: spans and the
 * http.server.request.duration metric are named by the ROUTE TEMPLATE, never
 * the raw path (no chat id, query string or e-mail reaches the collector);
 * health probes are skipped; requests run inside a trace scope whose privacy
 * facts resolve lazily from req.user; and while telemetry is off it is a bare
 * next() with no scope.
 */
import http from 'http';
import express from 'express';
import { AddressInfo } from 'net';
import { httpTelemetryMiddleware, routeTemplate } from './http-middleware';
import { __resetTelemetryForTests, initTelemetry, shutdownTelemetry } from './telemetry';
import { currentTraceScope } from '../run-telemetry-context';

interface Received { path: string; body: any }

async function listen(app: express.Express | http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(app as http.RequestListener);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

async function startCollector() {
  const received: Received[] = [];
  const srv = await listen((req: http.IncomingMessage, res: http.ServerResponse) => {
    let data = '';
    req.on('data', (c: Buffer) => { data += c; });
    req.on('end', () => { received.push({ path: String(req.url), body: data ? JSON.parse(data) : null }); res.end('{}'); });
  });
  return { ...srv, received };
}

function buildApp(seen: { scope?: unknown }) {
  const app = express();
  app.use(httpTelemetryMiddleware);
  app.use(express.json());
  // stand-in for the app-level guard: req.user arrives AFTER the telemetry middleware
  app.use((req, _res, next) => { (req as any).user = { id: 'user-123', isChild: false }; next(); });
  const router = express.Router();
  router.get('/chats/:id', (req, res) => { seen.scope = currentTraceScope(); res.json({ ok: true }); });
  router.post('/stream', (_req, res) => { res.status(202).json({ ok: true }); });
  router.get('/boom', (_req, res) => { res.status(503).json({ error: 'x' }); });
  app.use('/api/crossmodel', router);
  app.get('/health', (_req, res) => { res.json({ status: 'healthy' }); });
  app.use((_req, res) => { res.status(404).json({ error: 'not found' }); });
  return app;
}

const attrs = (kvs: Array<{ key: string; value: Record<string, unknown> }>) => Object.fromEntries(kvs.map((kv) => [kv.key, Object.values(kv.value)[0]]));

afterEach(async () => {
  await shutdownTelemetry(500);
  __resetTelemetryForTests();
});

describe('routeTemplate', () => {
  it('joins the mount path and the route pattern; never a raw value', () => {
    expect(routeTemplate('/api/crossmodel', '/chats/:id')).toBe('/api/crossmodel/chats/:id');
    expect(routeTemplate('', '/health')).toBe('/health');
    expect(routeTemplate('/api/crossmodel/scim/v2', '/Users')).toBe('/api/crossmodel/scim/v2/Users');
    expect(routeTemplate('/api/crossmodel', '/')).toBe('/api/crossmodel');
    // a parameterised mount's VALUE in baseUrl is re-checked segment by segment
    expect(routeTemplate('/api/crossmodel/projects/3f2b6c1e-9a7d-4c1b-8e2f-0a1b2c3d4e5f/sub', '/items/:itemId')).toBe('/api/crossmodel/projects/:param/sub/items/:itemId');
    expect(routeTemplate('/api/crossmodel/p/owner@example.com', '/x')).toBe('/api/crossmodel/p/:param/x');
    // no route matched: the mount + wildcard, or null at the app level
    expect(routeTemplate('/api/crossmodel', undefined)).toBe('/api/crossmodel/*');
    expect(routeTemplate('', undefined)).toBeNull();
    expect(routeTemplate('/api', /regex/)).toBe('/api/(pattern)');
  });
});

describe('httpTelemetryMiddleware', () => {
  it('off by default: a bare next() — no scope, nothing exported', async () => {
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: {} });
    const seen: { scope?: unknown } = {};
    const app = await listen(buildApp(seen));
    const r = await fetch(`${app.url}/api/crossmodel/chats/abc`);
    expect(r.status).toBe(200);
    expect(seen.scope).toBeUndefined();
    await app.close();
  });

  it('names spans and metrics by the route template — the raw path, ids, query and e-mail never leave', async () => {
    const collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, JWT_SECRET: 'test-jwt-secret-for-hashing-only-000000' } });
    const seen: { scope?: any } = {};
    const app = await listen(buildApp(seen));
    await fetch(`${app.url}/api/crossmodel/chats/chat-secret-777?email=owner@example.com&token=abc`);
    await fetch(`${app.url}/api/crossmodel/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'my private question' }) });
    await fetch(`${app.url}/api/crossmodel/boom`);
    await fetch(`${app.url}/api/crossmodel/no/such/route-999`);
    await fetch(`${app.url}/health`);
    expect(seen.scope?.traceId).toMatch(/^[0-9a-f]{32}$/); // handlers run inside the request's trace scope
    await new Promise((r) => setTimeout(r, 20)); // let 'finish' handlers run
    await shutdownTelemetry(2000);
    await app.close();
    await collector.close();

    const spans = collector.received.filter((p) => p.path === '/v1/traces').flatMap((p) => p.body.resourceSpans[0].scopeSpans[0].spans);
    const names = spans.map((s: any) => s.name).sort();
    expect(names).toEqual(['GET', 'GET /api/crossmodel/boom', 'GET /api/crossmodel/chats/:id', 'POST /api/crossmodel/stream']);
    const chat = spans.find((s: any) => s.name === 'GET /api/crossmodel/chats/:id');
    expect(chat.kind).toBe(2); // SERVER
    const a = attrs(chat.attributes);
    expect(a['http.route']).toBe('/api/crossmodel/chats/:id');
    expect(a['http.request.method']).toBe('GET');
    expect(a['http.response.status_code']).toBe('200');
    expect(a['enduser.id']).toMatch(/^u_[0-9a-f]{24}$/); // resolved lazily from req.user, hashed
    const boom = spans.find((s: any) => s.name === 'GET /api/crossmodel/boom');
    expect(boom.status.code).toBe(2); // ERROR on 5xx
    const metrics = collector.received.find((p) => p.path === '/v1/metrics')!.body.resourceMetrics[0].scopeMetrics[0].metrics;
    const dur = metrics.find((m: any) => m.name === 'http.server.request.duration');
    const routes = dur.histogram.dataPoints.map((d: any) => attrs(d.attributes)['http.route']).sort();
    expect(routes).toEqual(['/api/crossmodel/boom', '/api/crossmodel/chats/:id', '/api/crossmodel/stream', 'unmatched']);
    const wire = JSON.stringify(collector.received);
    for (const leak of ['chat-secret-777', 'owner@example.com', 'token=abc', 'my private question', 'route-999', 'user-123', '/health']) {
      expect([leak, wire.includes(leak)]).toEqual([leak, false]);
    }
  });

  it('a ghost request (body ghost: true) exports its duration metric but no span', async () => {
    const collector = await startCollector();
    initTelemetry({ role: 'web', defaultServiceName: 'digby-backend', env: { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url } });
    const app = await listen(buildApp({}));
    await fetch(`${app.url}/api/crossmodel/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'x', ghost: true }) });
    await new Promise((r) => setTimeout(r, 20));
    await shutdownTelemetry(2000);
    await app.close();
    await collector.close();
    expect(collector.received.filter((p) => p.path === '/v1/traces')).toHaveLength(0);
    expect(JSON.stringify(collector.received.filter((p) => p.path === '/v1/metrics'))).toContain('/api/crossmodel/stream');
  });
});
