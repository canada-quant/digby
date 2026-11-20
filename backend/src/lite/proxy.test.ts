/**
 * Digby Lite's public port: the Caddyfile's routing and header contract in
 * node:http (roadmap SEC-5). Real sockets on ephemeral ports.
 */
import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';
import { createLiteProxy, forwardedFor, liteRouteFor, upstreamHeaders } from './proxy';

type Echo = { who: string; method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string };

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}
function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
}

function echoServer(who: string): http.Server {
  const s = http.createServer((req, res) => {
    if (req.url === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
      res.flushHeaders();
      res.write('data: one\n\n');
      setTimeout(() => { res.write('data: two\n\n'); res.end(); }, 300);
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(201, { 'content-type': 'application/json', 'x-upstream': who, 'set-cookie': ['a=1', 'b=2'] });
      res.end(JSON.stringify({ who, method: req.method, url: req.url, headers: req.headers, body } satisfies Echo));
    });
  });
  s.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(`${who}:${d.toString()}`));
    socket.on('end', () => socket.end());
  });
  return s;
}

let backend: http.Server; let frontend: http.Server; let proxy: http.Server;
let bPort: number; let fPort: number; let pPort: number;

async function startProxy(trustedProxyHops = 0) {
  if (proxy) await close(proxy);
  proxy = createLiteProxy({ backend: { host: '127.0.0.1', port: bPort }, frontend: { host: '127.0.0.1', port: fPort }, trustedProxyHops });
  pPort = await listen(proxy);
}

function request(pathname: string, opts: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: pPort, path: pathname, method: opts.method ?? 'GET', headers: opts.headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

beforeAll(async () => {
  backend = echoServer('backend');
  frontend = echoServer('frontend');
  bPort = await listen(backend);
  fPort = await listen(frontend);
  await startProxy();
});
afterAll(async () => {
  await close(proxy);
  await close(backend).catch(() => {});
  await close(frontend).catch(() => {});
});

describe('routing (the Caddyfile: /api/* → backend, everything else → frontend)', () => {
  it('liteRouteFor', () => {
    expect(liteRouteFor('/api/health')).toBe('backend');
    expect(liteRouteFor('/api/crossmodel/chats?x=1')).toBe('backend');
    expect(liteRouteFor('/api')).toBe('frontend'); // Caddy's /api/* does not match /api
    expect(liteRouteFor('/apiary')).toBe('frontend');
    expect(liteRouteFor('/')).toBe('frontend');
    expect(liteRouteFor(undefined)).toBe('frontend');
  });

  it('proxies to the right upstream with method, path, query, status, body and every Set-Cookie', async () => {
    const api = await request('/api/auth/login?x=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"a@b.c"}' });
    expect(api.status).toBe(201);
    const echo = JSON.parse(api.text) as Echo;
    expect(echo).toMatchObject({ who: 'backend', method: 'POST', url: '/api/auth/login?x=1', body: '{"email":"a@b.c"}' });
    expect(api.headers['set-cookie']).toEqual(['a=1', 'b=2']);
    const page = await request('/login');
    expect((JSON.parse(page.text) as Echo).who).toBe('frontend');
  });

  it('streams a large upload intact', async () => {
    const big = 'x'.repeat(3 * 1024 * 1024);
    const r = await request('/api/upload', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: big });
    expect((JSON.parse(r.text) as Echo).body.length).toBe(big.length);
  });

  it('does not buffer an SSE stream: the first event arrives before the upstream finishes', async () => {
    const t0 = Date.now();
    const firstAt = await new Promise<number>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: pPort, path: '/api/stream', agent: false }, (res) => {
        expect(res.headers['content-type']).toBe('text/event-stream');
        res.once('data', () => resolve(Date.now() - t0));
        res.resume();
      }).on('error', reject);
    });
    expect(firstAt).toBeLessThan(250);
  });

  it('tunnels HTTP upgrades', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const s = net.connect(pPort, '127.0.0.1', () => {
        s.write('GET /api/ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n');
      });
      let buf = '';
      s.on('data', (d) => {
        buf += d.toString();
        if (buf.includes('\r\n\r\n') && !buf.includes('ping')) s.write('ping');
        if (buf.includes('backend:ping')) { s.destroy(); resolve(buf); }
      });
      s.on('error', reject);
    });
    expect(reply).toContain('101 Switching Protocols');
  });
});

describe('forwarding headers', () => {
  it('replaces a spoofed X-Forwarded-For with the real peer; Host passes through; HSTS on every response', async () => {
    const r = await request('/api/me', { headers: { host: 'digby.example.com', 'x-forwarded-for': '6.6.6.6', 'x-forwarded-proto': 'https', 'x-real-ip': '6.6.6.6' } });
    const h = (JSON.parse(r.text) as Echo).headers;
    expect(h['x-forwarded-for']).toBe('127.0.0.1');
    expect(h['x-forwarded-proto']).toBe('http');
    expect(h['x-forwarded-host']).toBe('digby.example.com');
    expect(h.host).toBe('digby.example.com');
    expect(h['x-real-ip']).toBeUndefined();
    expect(r.headers['strict-transport-security']).toBe('max-age=31536000');
  });

  it('LITE_TRUSTED_PROXY_HOPS=1: the entry your proxy appended is the client, and its proto is kept', async () => {
    await startProxy(1);
    const r = await request('/api/me', { headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.7', 'x-forwarded-proto': 'https' } });
    const h = (JSON.parse(r.text) as Echo).headers;
    expect(h['x-forwarded-for']).toBe('203.0.113.7');
    expect(h['x-forwarded-proto']).toBe('https');
    await startProxy(0);
  });

  it('forwardedFor / upstreamHeaders (pure)', () => {
    expect(forwardedFor({ 'x-forwarded-for': '1.1.1.1' }, '::ffff:10.0.0.2', 0)).toEqual({ clientIp: '10.0.0.2', proto: 'http' });
    expect(forwardedFor({ 'x-forwarded-for': 'not-an-ip' }, '10.0.0.2', 1)).toEqual({ clientIp: '10.0.0.2', proto: 'http' });
    expect(forwardedFor({ 'x-forwarded-for': '9.9.9.9:4321' }, '10.0.0.2', 1).clientIp).toBe('9.9.9.9');
    const h = upstreamHeaders({ host: 'h', connection: 'keep-alive, x-secret', 'x-secret': '1', 'keep-alive': 'timeout=5', te: 'trailers', cookie: 'c=1', forwarded: 'for=6.6.6.6' }, { clientIp: '10.0.0.2', proto: 'http' });
    expect(h).toEqual({ host: 'h', cookie: 'c=1', 'x-forwarded-for': '10.0.0.2', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'h' });
  });
});

describe('while a service boots', () => {
  it('answers 503 "starting" — an auto-refreshing page for pages, JSON for /api', async () => {
    const down = createLiteProxy({ backend: { host: '127.0.0.1', port: 1 }, frontend: { host: '127.0.0.1', port: 1 } });
    const port = await listen(down);
    const saved = pPort;
    pPort = port;
    try {
      const page = await request('/');
      expect(page.status).toBe(503);
      expect(page.headers['content-type']).toContain('text/html');
      expect(page.text).toContain('Digby is starting');
      expect(page.text).toContain('http-equiv="refresh"');
      const api = await request('/api/health');
      expect(api.status).toBe(503);
      expect(JSON.parse(api.text).error).toContain('starting');
      expect(api.headers['retry-after']).toBe('5');
    } finally {
      pPort = saved;
      await close(down);
    }
  });
});
