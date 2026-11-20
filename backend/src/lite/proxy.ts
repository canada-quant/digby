/**
 * Digby Lite's one public port (roadmap SEC-5): the job Caddy does in the full
 * stack (deploy/selfhost/Caddyfile), in ~200 lines of node:http with no
 * dependency.
 *
 *   /api/*  → the backend   (127.0.0.1:4000)
 *   *       → the frontend  (127.0.0.1:3000, Next standalone)
 *
 * Same contract as the Caddyfile: the Host header passes through; the backend
 * gets X-Forwarded-For = the client address (incoming XFF REPLACED — Caddy
 * trusts no upstream proxy by default, and the backend reads the leftmost
 * entry), X-Forwarded-Proto and X-Forwarded-Host; every response carries
 * `Strict-Transport-Security: max-age=31536000` (browsers ignore it on plain
 * http). Bodies stream both ways unbuffered (SSE chat streams, uploads), and
 * HTTP upgrades are tunnelled. The relay route families (Digby Edge's cloud
 * side) are not part of Lite, so there is no relay route.
 *
 * LITE_TRUSTED_PROXY_HOPS=N (default 0): N proxies you run sit in front of
 * Lite (a TLS terminator, say). The client is then the entry N places from the
 * right of the incoming X-Forwarded-For, and its X-Forwarded-Proto is kept —
 * the same counting rule as the frontend's DIGBY_TRUSTED_PROXY_HOPS.
 *
 * While a service is still booting the proxy answers 503 with a short
 * "starting" page (the healthcheck stays red until both answer).
 */
import http from 'http';
import net from 'net';

export type LiteRoute = 'backend' | 'frontend';

/** Caddy's `reverse_proxy /api/* backend` — the path must start with /api/. */
export function liteRouteFor(url: string | undefined): LiteRoute {
  const p = (url || '/').split('?')[0];
  return p.startsWith('/api/') ? 'backend' : 'frontend';
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function normalizeIp(raw: string | undefined): string | null {
  if (!raw) return null;
  let v = raw.trim().replace(/^\[|\](:\d+)?$/g, '');
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(v)) v = v.replace(/:\d+$/, '');
  if (v.toLowerCase().startsWith('::ffff:') && net.isIPv4(v.slice(7))) v = v.slice(7);
  return net.isIP(v) ? v : null;
}

export interface ForwardedFor { clientIp: string | null; proto: 'http' | 'https' }

/** Who the backend should see as the client (see header: trusted hops). Pure. */
export function forwardedFor(headers: http.IncomingHttpHeaders, remoteAddress: string | undefined, trustedHops: number): ForwardedFor {
  const peer = normalizeIp(remoteAddress);
  if (!trustedHops || trustedHops < 1) return { clientIp: peer, proto: 'http' };
  const xff = String(headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const candidate = xff.length >= trustedHops ? normalizeIp(xff[xff.length - trustedHops]) : null;
  const rawProto = String(headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  return { clientIp: candidate ?? peer, proto: rawProto === 'https' ? 'https' : 'http' };
}

/** The request headers sent upstream: hop-by-hop dropped, X-Forwarded-* rewritten. Pure. */
export function upstreamHeaders(headers: http.IncomingHttpHeaders, fwd: ForwardedFor, keepUpgrade = false): http.OutgoingHttpHeaders {
  const connectionListed = new Set(String(headers.connection ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (v === undefined) continue;
    if (key.startsWith('x-forwarded-') || key === 'forwarded' || key === 'x-real-ip') continue;
    if (HOP_BY_HOP.has(key) || connectionListed.has(key)) {
      if (!(keepUpgrade && (key === 'upgrade' || key === 'connection'))) continue;
    }
    out[key] = v;
  }
  if (fwd.clientIp) out['x-forwarded-for'] = fwd.clientIp;
  out['x-forwarded-proto'] = fwd.proto;
  if (headers.host) out['x-forwarded-host'] = headers.host;
  return out;
}

export interface LiteProxyOptions {
  backend: { host: string; port: number };
  frontend: { host: string; port: number };
  trustedProxyHops?: number;
}

const HSTS = 'max-age=31536000';

function startingPage(route: LiteRoute): { status: number; type: string; body: string } {
  if (route === 'backend') return { status: 503, type: 'application/json', body: JSON.stringify({ error: 'Digby is starting — try again in a few seconds.' }) };
  return {
    status: 503,
    type: 'text/html; charset=utf-8',
    body: '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Digby is starting</title>'
      + '<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">'
      + '<h1>Digby is starting…</h1><p>The first start initialises the database and can take a minute. This page refreshes on its own.</p></body>',
  };
}

export function createLiteProxy(opts: LiteProxyOptions): http.Server {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  const target = (route: LiteRoute) => (route === 'backend' ? opts.backend : opts.frontend);

  const server = http.createServer((req, res) => {
    const route = liteRouteFor(req.url);
    const t = target(route);
    const fwd = forwardedFor(req.headers, req.socket.remoteAddress, opts.trustedProxyHops ?? 0);
    const upstream = http.request({
      host: t.host, port: t.port, method: req.method, path: req.url, agent,
      headers: upstreamHeaders(req.headers, fwd),
    });
    upstream.on('response', (up) => {
      const headers: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (v !== undefined && !HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
      }
      headers['strict-transport-security'] = HSTS;
      res.writeHead(up.statusCode ?? 502, up.statusMessage, headers);
      res.flushHeaders(); // SSE: the client sees the headers before the first event
      up.pipe(res);
      up.on('error', () => res.destroy());
    });
    upstream.on('error', (err: NodeJS.ErrnoException) => {
      if (res.headersSent) { res.destroy(); return; }
      const page = err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET'
        ? startingPage(route)
        : { status: 502, type: 'text/plain; charset=utf-8', body: 'Bad gateway' };
      res.writeHead(page.status, { 'content-type': page.type, 'cache-control': 'no-store', 'retry-after': '5', 'strict-transport-security': HSTS });
      res.end(page.body);
    });
    // A client that goes away (closed tab, aborted SSE) releases the upstream at once.
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  });

  server.on('upgrade', (req, socket, head) => {
    const t = target(liteRouteFor(req.url));
    const fwd = forwardedFor(req.headers, req.socket.remoteAddress, opts.trustedProxyHops ?? 0);
    const up = net.connect(t.port, t.host, () => {
      const headers = upstreamHeaders(req.headers, fwd, true);
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (const [k, v] of Object.entries(headers)) for (const val of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${val}`);
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    // Either side ending (or failing) tears down both: node's HTTP servers allow
    // half-open sockets, so without this a tunnel whose client left lingers
    // (and holds server.close() open) until the upstream ends it.
    const close = () => { up.destroy(); socket.destroy(); };
    for (const s of [up, socket]) { s.on('error', close); s.on('end', close); s.on('close', close); }
  });

  server.on('close', () => agent.destroy()); // release the pooled upstream sockets with the server

  // Long SSE streams and slow uploads must not be cut by node's default request timeout.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  return server;
}

/* Entry point: node dist/lite/proxy.js (started by the Lite supervisor as the app user). */
if (require.main === module) {
  const num = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? Number(v) : d);
  const port = num(process.env.LITE_HTTP_PORT, 8080);
  const server = createLiteProxy({
    backend: { host: '127.0.0.1', port: num(process.env.LITE_BACKEND_PORT, 4000) },
    frontend: { host: '127.0.0.1', port: num(process.env.LITE_FRONTEND_PORT, 3000) },
    trustedProxyHops: num(process.env.LITE_TRUSTED_PROXY_HOPS, 0),
  });
  server.listen(port, '0.0.0.0', () => console.log(`digby-lite proxy listening on :${port}`));
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5_000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
