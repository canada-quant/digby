/**
 * Service tests — run with `node --test dist/core.test.js` INSIDE the
 * browser-service image (it has Node 20; the backend jest chain does not own
 * this directory). Uses a FAKE Playwright module: no Chromium, hermetic.
 */

import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
// Node's built-in test runner types come from @types/node@20 — the global
// `test` exists at RUNTIME (node --test) but the tsconfig pins types:["node"]
// which excludes it in older @types/node; declare the shape we use.
import { test } from 'node:test';
import { BrowserContextManager, createServer, executeAction, extractLinks, htmlToText,
  classifyActionError, isBlockedBrowserUrl, settleAfterNavigate, settleAfterInteraction,
  attachDialogAutoCapture,
  LifecycleDeadlineError,
  statusForResponse, STATUS_FOR_ERROR_CODE,
  normalizeBrowserKey, buildInteractiveSnapshotScript,
  BROWSER_UPLOAD_MAX_BYTES,
  type DnsResolver,
  type PlaywrightBrowser, type PlaywrightContext, type PlaywrightModule, type PlaywrightPage } from './core';

/** Hermetic public DNS stub for fake-Playwright tests (real DNS checks are tested explicitly below & in url-safety.test.ts). */
const stubPublicDns: DnsResolver = async () => [{ address: '93.184.216.34', family: 4 }];

// ── fake playwright ──────────────────────────────────────────────────────────

class FakePage {
  urlValue = 'about:blank';
  contentValue = '<html><body><h1>Hello</h1><a href="https://x.test/a">Link A</a></body></html>';
  clicks: string[] = [];
  fills: Array<{ sel: string; text: string }> = [];
  evaluates: string[] = [];
  closed = false;
  async goto(u: string) { this.urlValue = u; return null; }
  async content() { return this.contentValue; }
  async title() { return 't'; }
  url() { return this.urlValue; }
  async close() { this.closed = true; }
  async click(sel: string) { this.clicks.push(sel); }
  async fill(sel: string, text: string) { this.fills.push({ sel, text }); }
  async press(sel: string) { this.clicks.push(`${sel}:Enter`); }
  async evaluate(fn: string): Promise<any> { this.evaluates.push(fn); return null; }
  async screenshot() { return Buffer.from('png'); }
  async setViewportSize() { /* noop */ }
  // Ticket 9a4ee7d5 — the pdf action's fake legs.
  async setContent(html: string) { this.contentValue = html; }
  async pdf(_opts?: Record<string, unknown>) { return Buffer.from('%PDF-1.4 fake'); }
  // Ticket b887f84b — the upload action's fake leg.
  uploads: Array<{ sel: string; file: { name: string; mimeType: string; bytes: number } }> = [];
  async setInputFiles(sel: string, file: any) { this.uploads.push({ sel, file: { name: file.name, mimeType: file.mimeType, bytes: file.buffer.length } }); }
}

class FakeContext {
  pages: FakePage[] = [];
  stateSaved: string | null = null;
  closed = false;
  async newPage() { const p = new FakePage(); this.pages.push(p); return p as any; }
  async storageState(opts?: { path?: string }) {
    if (opts?.path) { fs.mkdirSync(path.dirname(opts.path), { recursive: true }); fs.writeFileSync(opts.path, JSON.stringify({ cookies: [], origins: [] })); this.stateSaved = opts.path; }
    return { cookies: [], origins: [] };
  }
  async close() { this.closed = true; }
}

class FakeBrowser {
  contexts: FakeContext[] = [];
  closed = false;
  async newContext(opts?: any) {
    assert.ok(!('storageState' in opts) || typeof opts.storageState === 'string', 'storageState must be a path');
    if (typeof opts?.storageState === 'string') {
      let raw = '';
      try { raw = fs.readFileSync(opts.storageState, 'utf8'); } catch { /* missing file → fresh */ }
      if (raw) {
        try { JSON.parse(raw); } catch {
          throw new Error(`Playwright: Failed to load storage state from ${opts.storageState}: unexpected token`);
        }
      }
    }
    const c = new FakeContext(); this.contexts.push(c); return c as any;
  }
  async close() { this.closed = true; }
}

const fakeBrowser = new FakeBrowser();
const fakePlaywright = { chromium: { launch: async () => fakeBrowser as any } };

const SECRET = 'test-secret';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsvc-'));

function newMgr(over: Partial<ConstructorParameters<typeof BrowserContextManager>[0]> = {}) {
  return new BrowserContextManager({
    port: 0, secret: SECRET, dataDir, contextsMax: 2, idleMs: 60_000, playwright: fakePlaywright, dnsResolver: stubPublicDns, ...over,
  });
}

// ── unit: tokens ─────────────────────────────────────────────────────────────

test('tokenFor is deterministic and key-scoped', () => {
  const m = newMgr();
  const t1 = m.tokenFor('sess-a');
  assert.strictEqual(t1, m.tokenFor('sess-a'));
  assert.notStrictEqual(t1, m.tokenFor('sess-b'));
  assert.strictEqual(t1.length, 64);
});

test('verifyToken accepts the right token, rejects others (constant-time path)', () => {
  const m = newMgr();
  const t = m.tokenFor('sess-a');
  assert.strictEqual(m.verifyToken('sess-a', t), true);
  assert.strictEqual(m.verifyToken('sess-a', `Bearer ${t}`), false, 'raw header value only');
  assert.strictEqual(m.verifyToken('sess-b', t), false, 'cross-session token rejected');
  assert.strictEqual(m.verifyToken('sess-a', undefined), false);
  assert.strictEqual(m.verifyToken('sess-a', t.toUpperCase()), false);
});

test('R1: empty secret = INERT — no token can be forged, nothing verifies', async () => {
  const m = newMgr({ secret: '' });
  assert.strictEqual(m.tokenFor('sess-a'), '', 'empty secret yields no token');
  // The attack from the re-review: forge the empty-key HMAC digest.
  const forged = crypto.createHmac('sha256', '').update('ctx:sess-a').digest('hex');
  assert.strictEqual(m.verifyToken('sess-a', forged), false, 'forged empty-key token REJECTED');
  assert.strictEqual(m.verifyToken('sess-a', ''), false, 'empty presentation rejected');
  // End-to-end: /health stays 200 but /v1/action 401s even with the forged token.
  const { server, port } = await withServer(m);
  try {
    const res = await post(port, '/v1/action', { sessionId: 'sess-a', action: { name: 'navigate', url: 'https://example.com/' } }, forged);
    assert.strictEqual(res.code, 401, `forged token got through: ${res.code}`);
  } finally {
    server.close();
    await m.closeAll();
  }
});

// ── unit: context lifecycle ──────────────────────────────────────────────────

test('ensureContext gives ONE context per key, persists storage state to disk', async () => {
  const m = newMgr();
  const c1 = await m.ensureContext('k1');
  const c2 = await m.ensureContext('k1');
  assert.strictEqual(c1, c2, 'same live context');
  await m.persist('k1');
  assert.ok(fs.existsSync(m.statePath('k1')), 'state file written');
  const raw = JSON.parse(fs.readFileSync(m.statePath('k1'), 'utf8'));
  assert.ok(raw && typeof raw === 'object' && 'cookies' in raw);
});

test('context key is hashed into the state filename (ids never become paths)', () => {
  const m = newMgr();
  const p = m.statePath('../../etc/passwd');
  assert.ok(!p.includes('..'), `path traversal escaped: ${p}`);
  assert.match(path.basename(p), /^ctx-[0-9a-f]{32}\.json$/);
});

test('contextsMax is enforced by LRU eviction', async () => {
  const m = newMgr({ contextsMax: 2 });
  await m.ensureContext('a');
  await new Promise((r) => setTimeout(r, 5));
  await m.ensureContext('b');
  await new Promise((r) => setTimeout(r, 5));
  await m.ensureContext('c'); // evicts 'a' (oldest lastUsed)
  const s = m.stats();
  assert.strictEqual(s.contexts, 2, 'cap holds at 2');
  const again = await m.ensureContext('a'); // re-created fresh (state file if any)
  assert.ok(again, 'evicted key can be re-created');
  assert.strictEqual(m.stats().contexts, 2, 'cap still holds after re-create');
});

test('closeContext persists before closing', async () => {
  const m = newMgr();
  await m.ensureContext('k');
  await m.closeContext('k');
  assert.ok(fs.existsSync(m.statePath('k')));
  assert.strictEqual(m.stats().contexts, 0);
});

test('a CORRUPT persisted state file is deleted and the context retried fresh (review M1)', async () => {
  const m = newMgr();
  const bad = m.statePath('corrupt-key');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(bad, '{ this is not valid json !!!');
  // FakeContext throws when storageState is the corrupt file, succeeds fresh.
  const live = await m.ensureContext('corrupt-key');
  assert.ok(live, 'context created despite corrupt state');
  assert.strictEqual(fs.existsSync(bad), false, 'corrupt state file deleted');
  assert.strictEqual(m.stats().contexts, 1);
});

test('R2: a TRANSIENT newContext failure does NOT delete a good state file', async () => {
  const m = newMgr();
  const good = m.statePath('transient-key');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(good, JSON.stringify({ cookies: [{ name: 'session', value: 'secret-cookie' }], origins: [] }));
  // One transient failure whose message does NOT name the storage state.
  let failOnce = true;
  const origLaunch = fakePlaywright.chromium.launch;
  class TransientBrowser extends FakeBrowser {
    async newContext(opts?: any) {
      if (failOnce) { failOnce = false; throw new Error('Target page, context or browser has been closed'); }
      return super.newContext(opts);
    }
  }
  const tb = new TransientBrowser();
  (m as any).cfg = { ...(m as any).cfg };
  // Rebuild a manager sharing the same dataDir but the transient browser.
  const m2 = new BrowserContextManager({ port: 0, secret: SECRET, dataDir, contextsMax: 2, idleMs: 60_000, playwright: { chromium: { launch: async () => tb } } });
  await assert.rejects(() => m2.ensureContext('transient-key'), /browser has been closed/);
  assert.strictEqual(fs.existsSync(good), true, 'good state file SURVIVED the transient failure');
  const live = await m2.ensureContext('transient-key');
  assert.ok(live, 'retry after transient failure succeeds with the state intact');
});

test('concurrent ensureContext for the same key shares ONE context (review M2)', async () => {
  const m = newMgr();
  const [a, b, c] = await Promise.all([
    m.ensureContext('race-key'),
    m.ensureContext('race-key'),
    m.ensureContext('race-key'),
  ]);
  assert.strictEqual(a, b, 'second caller got the same live context');
  assert.strictEqual(b, c, 'third caller got the same live context');
  assert.strictEqual(m.stats().contexts, 1, 'exactly one live context exists');
});

test('R3: concurrent DISTINCT keys cannot overshoot contextsMax (async create window)', async () => {
  // The re-review probe: 4 distinct keys racing at cap 2 previously produced
  // 5 live contexts (each passed the pre-create check before any live.set).
  // Now: 2 succeed, the rest REJECT with the capacity error (design: reject
  // rather than overshoot; the idle reaper + LRU free slots continuously).
  const m = newMgr({ contextsMax: 2 });
  const results = await Promise.allSettled([
    m.ensureContext('d1'),
    m.ensureContext('d2'),
    m.ensureContext('d3'),
    m.ensureContext('d4'),
  ]);
  const okCount = results.filter((r) => r.status === 'fulfilled').length;
  const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
  assert.strictEqual(m.stats().contexts, 2, `cap overshot: ${m.stats().contexts} live`);
  assert.strictEqual(okCount, 2, `expected 2 fulfilled, got ${okCount}`);
  assert.strictEqual(rejected.length, 2, `expected 2 rejected, got ${rejected.length}`);
  assert.match(rejected[0].reason.message, /at capacity/, 'rejection carries the capacity error');
  // A later request (slots freed or same key) still works.
  const again = await m.ensureContext('d1');
  assert.ok(again, 'existing key still served after capacity rejections');
});

test('stats() exposes the COUNT only — no session keys (review M3)', () => {
  const m = newMgr();
  const s = m.stats() as Record<string, unknown>;
  assert.ok(!('keys' in s), 'no keys field on the unauthenticated /health payload');
  assert.strictEqual(s.contexts, 0);
});

test('scroll amount is NaN/garbage-safe and clamped (review LOW)', async () => {
  const m = newMgr();
  await executeAction(m, { sessionId: 'scroll1', action: { name: 'navigate', url: 'https://example.com/' } });
  const out = await executeAction(m, { sessionId: 'scroll1', action: { name: 'scroll', direction: 'down', amount: Number('800px') } });
  assert.strictEqual(out.ok, true);
  const page = await m.pageFor('scroll1') as unknown as FakePage;
  // The settle poll also calls evaluate() on navigate, so count only the
  // scroll expression (the last one).
  const scrollExprs = page.evaluates.filter((e) => e.includes('scrollBy'));
  assert.strictEqual(scrollExprs.length, 1);
  assert.ok(!scrollExprs[0].includes('NaN'), `scrollBy saw NaN: ${scrollExprs[0]}`);
});

// ── unit: actions ────────────────────────────────────────────────────────────

test('executeAction navigate + get_content roundtrip, text extraction + links', async () => {
  const m = newMgr();
  const nav = await executeAction(m, { sessionId: 's1', action: { name: 'navigate', url: 'https://example.com/' } });
  assert.strictEqual(nav.ok, true);
  assert.strictEqual(nav.url, 'https://example.com/');
  const read = await executeAction(m, { sessionId: 's1', action: { name: 'get_content' } });
  assert.strictEqual(read.ok, true);
  assert.ok(read.content!.includes('Hello'));
  assert.strictEqual(read.links?.length, 1);
  assert.strictEqual(read.links?.[0].href, 'https://x.test/a');
});

test('executeAction rejects non-http(s) urls and bad payloads', async () => {
  const m = newMgr();
  const bad = await executeAction(m, { sessionId: 's1', action: { name: 'navigate', url: 'file:///etc/passwd' } });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error!, /http\(s\) url/);
  const noSel = await executeAction(m, { sessionId: 's1', action: { name: 'click' } });
  assert.strictEqual(noSel.ok, false);
  const unknown = await executeAction(m, { sessionId: 's1', action: { name: 'hover' } });
  assert.strictEqual(unknown.ok, false);
});

test('executeAction click/type/scroll hit the page API and persist', async () => {
  const m = newMgr();
  await executeAction(m, { sessionId: 's2', action: { name: 'navigate', url: 'https://example.com/' } });
  await executeAction(m, { sessionId: 's2', action: { name: 'type', selector: '#q', text: 'digby', submit: true } });
  await executeAction(m, { sessionId: 's2', action: { name: 'click', selector: '#go' } });
  await executeAction(m, { sessionId: 's2', action: { name: 'scroll', direction: 'down', amount: 400 } });
  const page = await m.pageFor('s2') as unknown as FakePage;
  assert.deepStrictEqual(page.fills, [{ sel: '#q', text: 'digby' }]);
  assert.ok(page.clicks.includes('#go'));
  assert.ok(page.clicks.includes('#q:Enter'), 'submit presses Enter');
  // Count only the scroll expression — navigate's settle poll also evaluates.
  assert.strictEqual(page.evaluates.filter((e) => e.includes('scrollBy')).length, 1);
  assert.ok(fs.existsSync(m.statePath('s2')));
});

test('content is clipped at 8000 chars with truncated flag', async () => {
  const m = newMgr();
  class BigPage extends FakePage { async content() { return 'x'.repeat(50_000); } }
  const live = await m.ensureContext('big');
  live.page = new BigPage() as any;
  const out = await executeAction(m, { sessionId: 'big', action: { name: 'get_content' } });
  assert.strictEqual(out.ok, true);
  assert.ok(out.content!.length < 9000);
  assert.strictEqual(out.truncated, true);
});

test('action errors are captured as ok:false with a message', async () => {
  const m = newMgr();
  class ErrPage extends FakePage { async click() { throw new Error('boom at selector'); } }
  const live = await m.ensureContext('err');
  live.page = new ErrPage() as any;
  const out = await executeAction(m, { sessionId: 'err', action: { name: 'click', selector: '#x' } });
  assert.strictEqual(out.ok, false);
  assert.match(out.error!, /boom/);
});

// ── http: auth + happy path ──────────────────────────────────────────────────

async function withServer(m: BrowserContextManager): Promise<{ server: http.Server; port: number }> {
  const server = createServer(m);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const addr = server.address() as { port: number };
  return { server, port: addr.port };
}

function post(port: number, p: string, body: unknown, token?: string): Promise<{ code: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1', port, path: p, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ code: res.statusCode!, json: raw ? JSON.parse(raw) : null }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

test('HTTP: /v1/action 401s without/with-wrong token, works with the right one', async () => {
  const m = newMgr();
  const { server, port } = await withServer(m);
  try {
    const noTok = await post(port, '/v1/action', { sessionId: 'http1', action: { name: 'navigate', url: 'https://example.com/' } });
    assert.strictEqual(noTok.code, 401);
    const wrong = await post(port, '/v1/action', { sessionId: 'http1', action: { name: 'navigate', url: 'https://example.com/' } }, m.tokenFor('OTHER'));
    assert.strictEqual(wrong.code, 401);
    const ok = await post(port, '/v1/action', { sessionId: 'http1', action: { name: 'navigate', url: 'https://example.com/' } }, m.tokenFor('http1'));
    assert.strictEqual(ok.code, 200);
    assert.strictEqual(ok.json.ok, true);
  } finally {
    server.close();
    await m.closeAll();
  }
});

// Ticket b887f84b (conductor review): an over-limit body STREAMED with no
// Content-Length must answer 413 upload_too_large as a JSON body — never a
// 500 {"error":"body too large"} and never a connection reset (the old
// readBody destroyed the request).
test('HTTP: over-limit streamed body with no Content-Length → 413 upload_too_large', async () => {
  const m = newMgr();
  const { server, port } = await withServer(m);
  try {
    const token = m.tokenFor('big1');
    const chunk = Buffer.alloc(1024 * 1024, 0x61); // 'a' — not JSON, so the size check is the only gate
    const result = await new Promise<{ code: number; json: any }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/v1/action', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }, // no Content-Length → chunked
        (res) => {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => resolve({ code: res.statusCode!, json: raw ? JSON.parse(raw) : null }));
        },
      );
      req.on('error', reject);
      // 37 MiB > the 36 MiB action body cap; the server replies at the cap.
      let sent = 0;
      const pump = (): void => {
        while (sent < 37 * 1024 * 1024) {
          sent += chunk.length;
          if (!req.write(chunk)) { req.once('drain', pump); return; }
        }
        req.end();
      };
      pump();
    });
    assert.strictEqual(result.code, 413);
    assert.strictEqual(result.json.errorCode, 'upload_too_large');
    assert.strictEqual(result.json.ok, false);
  } finally {
    server.close();
    await m.closeAll();
  }
});

test('HTTP: /health, 404, invalid json, missing fields', async () => {
  const m = newMgr();
  const { server, port } = await withServer(m);
  try {
    const health = await new Promise<{ code: number; body: any }>((res, rej) => {
      http.get({ host: '127.0.0.1', port, path: '/health' }, (r) => {
        let raw = '';
        r.on('data', (c) => { raw += c; });
        r.on('end', () => res({ code: r.statusCode!, body: JSON.parse(raw) }));
      }).on('error', rej);
    });
    assert.strictEqual(health.code, 200);
    assert.strictEqual(health.body.service, 'digby-browser-service');

    const nf = await post(port, '/nope', {});
    assert.strictEqual(nf.code, 404);

    const bad = await new Promise<{ code: number }>((res, rej) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/v1/action', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer x' } }, (r) => { r.resume(); r.on('end', () => res({ code: r.statusCode! })); });
      req.on('error', rej);
      req.end('{not json');
    });
    assert.strictEqual(bad.code, 400);

    const missing = await post(port, '/v1/action', { sessionId: '', action: { name: 'navigate' } }, m.tokenFor('x'));
    assert.strictEqual(missing.code, 400);
  } finally {
    server.close();
    await m.closeAll();
  }
});

test('HTTP: /v1/close closes the context (persisted) and is token-gated', async () => {
  const m = newMgr();
  const { server, port } = await withServer(m);
  try {
    await post(port, '/v1/action', { sessionId: 'c1', action: { name: 'navigate', url: 'https://example.com/' } }, m.tokenFor('c1'));
    const unauth = await post(port, '/v1/close', { sessionId: 'c1' }, m.tokenFor('nope'));
    assert.strictEqual(unauth.code, 401);
    const closed = await post(port, '/v1/close', { sessionId: 'c1' }, m.tokenFor('c1'));
    assert.strictEqual(closed.code, 200);
    assert.strictEqual(m.stats().contexts, 0);
    assert.ok(fs.existsSync(m.statePath('c1')));
  } finally {
    server.close();
    await m.closeAll();
  }
});

test('htmlToText strips scripts/styles, unescapes entities', () => {
  const text = htmlToText('<p>a &amp; b</p><script>alert(1)</script><style>.x{}</style><noscript>ns</noscript><!-- c --><div>c&lt;d</div>');
  assert.ok(text.includes('a & b'));
  assert.ok(text.includes('c<d'));
  assert.ok(!text.includes('alert'));
  assert.ok(!text.includes('.x{}'));
  assert.ok(!text.includes('ns'));
});

test('extractLinks caps at 50 and pulls href + text', () => {
  const many = Array.from({ length: 80 }, (_, i) => `<a href="https://t.test/${i}">L${i}</a>`).join('');
  const links = extractLinks(many);
  assert.strictEqual(links.length, 50);
  assert.strictEqual(links[0].href, 'https://t.test/0');
});

// ── BS-1 D1 (2026-11-02): a failure is NOT a 200 ─────────────────────────────
//
// The defect this pins: `send(res, out.ok || out.error ? 200 : 200, out)` — both
// ternary branches were 200, so every failure reported HTTP 200 to anything
// upstream that branches on status code.

test('BS-1 D1: statusForResponse gives 200 only on ok, else the mapped code', () => {
  assert.strictEqual(statusForResponse({ ok: true, action: 'navigate' }), 200);
  assert.strictEqual(statusForResponse({ ok: false, action: 'navigate', errorCode: 'navigation_failed' }), 502);
  assert.strictEqual(statusForResponse({ ok: false, action: 'click', errorCode: 'selector_not_found' }), 422);
  assert.strictEqual(statusForResponse({ ok: false, action: 'navigate', errorCode: 'invalid_request' }), 400);
  assert.strictEqual(statusForResponse({ ok: false, action: 'screenshot', errorCode: 'screenshot_too_large' }), 413);
  assert.strictEqual(statusForResponse({ ok: false, action: 'navigate', errorCode: 'timeout' }), 504);
  // An uncoded failure must still never be 200.
  assert.strictEqual(statusForResponse({ ok: false, action: 'x' }), 500);
  for (const code of Object.keys(STATUS_FOR_ERROR_CODE)) {
    assert.notStrictEqual(STATUS_FOR_ERROR_CODE[code as keyof typeof STATUS_FOR_ERROR_CODE], 200, `${code} mapped to 200`);
  }
});

test('BS-1 D1: driver errors classify into the machine-readable vocabulary', () => {
  assert.strictEqual(classifyActionError('page.goto: net::ERR_NAME_NOT_RESOLVED at https://nope.invalid/'), 'navigation_failed');
  assert.strictEqual(classifyActionError('page.click: Timeout 20000ms exceeded.\nwaiting for selector "#go"'), 'selector_not_found');
  assert.strictEqual(classifyActionError('page.waitForLoadState: Timeout 45000ms exceeded.'), 'timeout');
  assert.strictEqual(classifyActionError('strict mode violation: locator resolved to 3 elements'), 'selector_not_found');
  assert.strictEqual(classifyActionError('browser at capacity: 16/16 contexts live'), 'capacity');
  assert.strictEqual(classifyActionError('something entirely unexpected'), 'browser_error');
});

test('BS-1 D1: a FAILED action over HTTP is not 200 (the dead-ternary regression)', async () => {
  const m = newMgr();
  const { server, port } = await withServer(m);
  try {
    const tok = m.tokenFor('d1');
    // Unsupported action → 400, with a machine-readable code in the body.
    const unsupported = await post(port, '/v1/action', { sessionId: 'd1', action: { name: 'hover' } }, tok);
    assert.notStrictEqual(unsupported.code, 200, 'a failed action answered 200 — the dead ternary is back');
    assert.strictEqual(unsupported.code, 400);
    assert.strictEqual(unsupported.json.errorCode, 'unsupported_action');

    // A click that hits nothing (driver throws) → 422, not 200.
    const live = await m.ensureContext('d1b');
    class BoomPage extends FakePage { async click() { throw new Error('page.click: Timeout 20000ms exceeded.\nwaiting for selector "#nope"'); } }
    live.page = new BoomPage() as any;
    const failedClick = await post(port, '/v1/action', { sessionId: 'd1b', action: { name: 'click', selector: '#nope' } }, m.tokenFor('d1b'));
    assert.strictEqual(failedClick.code, 422, `failed click got ${failedClick.code}`);
    assert.strictEqual(failedClick.json.ok, false);
    assert.strictEqual(failedClick.json.errorCode, 'selector_not_found');

    // …and a SUCCESS is still a 200 with ok:true.
    const good = await post(port, '/v1/action', { sessionId: 'd1b', action: { name: 'get_content' } }, m.tokenFor('d1b'));
    assert.strictEqual(good.code, 200);
    assert.strictEqual(good.json.ok, true);
  } finally {
    server.close();
    await m.closeAll();
  }
});

// ── BS-1 D2 (2026-11-02): settle before reading ──────────────────────────────
//
// The defect this pins: navigate resolved on `domcontentloaded`, which fires
// BEFORE a client-side app renders, so get_content captured the empty shell and
// reported success.

test('BS-1 D2: settle waits for a client-rendered page instead of reading the shell', async () => {
  // A JS app: the DOM is empty for the first polls, then renders and stabilizes.
  class JsAppPage extends FakePage {
    polls = 0;
    async evaluate(fn: string) {
      if (!fn.includes('innerText')) return null;
      this.polls += 1;
      if (this.polls <= 2) return '';   // domcontentloaded fired; app not rendered yet
      return '1840:9';                  // the app rendered
    }
  }
  const page = new JsAppPage();
  const settle = await settleAfterNavigate(page as any);
  assert.strictEqual(settle.settled, true, 'settle must observe rendered DOM');
  assert.ok(page.polls >= 4, `settle returned before the app rendered (polls=${page.polls})`);
  assert.notStrictEqual(settle.via, 'disabled');
});

test('BS-1 D2: a page that never renders bails out instead of burning the budget', async () => {
  const page = new FakePage(); // evaluate() → null every time: no DOM at all
  const started = Date.now();
  const settle = await settleAfterNavigate(page as any);
  const waited = Date.now() - started;
  assert.strictEqual(settle.settled, false, 'no DOM evidence must report settled:false');
  assert.ok(waited < 2_000, `an empty page took ${waited}ms — it must bail early`);
});

test('BS-1 D2: settle is bounded and never throws when the page refuses evaluation', async () => {
  class HostilePage extends FakePage { async evaluate(): Promise<any> { throw new Error('Execution context was destroyed'); } }
  const settle = await settleAfterNavigate(new HostilePage() as any);
  assert.strictEqual(settle.settled, false);
  assert.ok(settle.waitedMs >= 0);
});

test('BS-1 D2: BS_RENDER_SETTLE_DISABLED=1 restores domcontentloaded-only navigation (kill switch)', async () => {
  const prev = process.env.BS_RENDER_SETTLE_DISABLED;
  process.env.BS_RENDER_SETTLE_DISABLED = '1';
  try {
    class SpyPage extends FakePage { polls = 0; async evaluate(fn: string) { this.polls += 1; return '1:1'; } }
    const page = new SpyPage();
    const settle = await settleAfterNavigate(page as any);
    assert.strictEqual(settle.via, 'disabled');
    assert.strictEqual(page.polls, 0, 'the kill switch must do zero settle work');
  } finally {
    if (prev === undefined) delete process.env.BS_RENDER_SETTLE_DISABLED;
    else process.env.BS_RENDER_SETTLE_DISABLED = prev;
  }
});

test('BS-1 D2: navigate reports how the page settled', async () => {
  const m = newMgr();
  const nav = await executeAction(m, { sessionId: 'd2', action: { name: 'navigate', url: 'https://example.com/' } });
  assert.strictEqual(nav.ok, true);
  assert.ok(nav.settle, 'navigate must report its settle outcome');
  assert.ok(['networkidle', 'dom-stable', 'budget-exhausted', 'disabled'].includes(nav.settle!.via));
});

// ── BS-1 D2b (2026-11-03): settle after an INTERACTION-driven navigation ─────
//
// The defect this pins: D2 settled `navigate` only. A click that routes the app
// navigates the page exactly like goto() does, but nothing settled it, so the
// next get_content captured the empty shell while reporting ok:true. Measured in
// production 2026-11-03 (box A): same destination, navigate → 3341 chars /
// 7 quotes; click → 45 chars / 0 quotes; the same session re-read 2.5 s later →
// 3341 chars / 7 quotes.

test('BS-1 D2b: a click that navigates settles before the caller reads', async () => {
  class RoutingPage extends FakePage {
    polls = 0;
    async click(sel: string) {
      this.clicks.push(sel);
      this.urlValue = 'https://app.test/page/2'; // client-side route change
    }
    // NOTE: the override MUST stay generic — `PlaywrightPage.evaluate` is
    // `evaluate<T>(fn: string): Promise<T>`, and a non-generic override makes
    // this class structurally incompatible with PlaywrightPage (TS2345), which
    // reds the browser-service build. Cast the values, never the method.
    async evaluate<T>(fn: string): Promise<T> {
      if (!fn.includes('innerText')) return null as unknown as T;
      this.polls += 1;
      if (this.polls <= 2) return '' as unknown as T; // new document: not rendered yet
      return '3341:12' as unknown as T;               // it rendered
    }
  }
  const page = new RoutingPage();
  const inter = await settleAfterInteraction(page, { act: () => page.click('li.next a') });
  assert.strictEqual(inter.navigated, true, 'the URL changed — the interaction navigated');
  assert.ok(inter.settle, 'a navigating click must report a settle outcome');
  assert.strictEqual(inter.settle!.settled, true, 'settle must observe the rendered document');
  assert.ok(page.polls >= 4, `settle returned before the app rendered (polls=${page.polls})`);
});

test('BS-1 D2b: a click that does NOT navigate pays no settle budget', async () => {
  // The cheap-path guard: a toggle/tab/modal must not cost every caller the
  // 8s settle budget.
  const page = new FakePage(); // click() leaves the URL alone
  const inter = await settleAfterInteraction(page, { act: () => page.click('button.menu') });
  assert.strictEqual(inter.navigated, false);
  assert.strictEqual(inter.skipped, 'no-navigation');
  assert.strictEqual(page.evaluates.length, 0, 'no-navigation must do zero DOM polling');
});

test('BS-1 D2b: BS_INTERACTION_SETTLE_DISABLED=1 restores interaction-without-settle', async () => {
  const prev = process.env.BS_INTERACTION_SETTLE_DISABLED;
  process.env.BS_INTERACTION_SETTLE_DISABLED = '1';
  try {
    class RoutingPage extends FakePage {
      async click(sel: string) { this.clicks.push(sel); this.urlValue = 'https://app.test/p2'; }
    }
    const page = new RoutingPage();
    const inter = await settleAfterInteraction(page, { act: () => page.click('li.next a') });
    assert.strictEqual(inter.skipped, 'disabled');
    assert.strictEqual(page.clicks.length, 1, 'the kill switch must still perform the action');
    assert.strictEqual(page.evaluates.length, 0, 'the kill switch must do zero settle work');
  } finally {
    if (prev === undefined) delete process.env.BS_INTERACTION_SETTLE_DISABLED;
    else process.env.BS_INTERACTION_SETTLE_DISABLED = prev;
  }
});

test('BS-1 D2b: a non-navigating click through the HTTP action path carries no settle', async () => {
  const m = newMgr();
  const res = await executeAction(m, { sessionId: 'd2b', action: { name: 'click', selector: 'a' } });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.settle, undefined, 'a no-navigation click must not report/spend a settle');
});

// ── BS-1 D3 (2026-11-02): inert must not read healthy ────────────────────────
//
// The defect this pins: with no BROWSER_SERVICE_SECRET the service starts,
// /health answers 200, and EVERY token check fails — health-green but
// completely inert, so a deploy wave goes green over a dead feature.

test('BS-1 D3: with NO secret /health reports 503 inert, not a healthy 200', async () => {
  const m = newMgr({ secret: '' });
  assert.strictEqual(m.configured(), false);
  const { server, port } = await withServer(m);
  try {
    const health = await new Promise<{ code: number; body: any }>((res, rej) => {
      http.get({ host: '127.0.0.1', port, path: '/health' }, (r) => {
        let raw = '';
        r.on('data', (c) => { raw += c; });
        r.on('end', () => res({ code: r.statusCode!, body: JSON.parse(raw) }));
      }).on('error', rej);
    });
    assert.strictEqual(health.code, 503, 'an INERT service answered /health 200 — the trap is back');
    assert.strictEqual(health.body.status, 'inert');
    assert.strictEqual(health.body.ok, false);
    assert.match(health.body.reason, /BROWSER_SERVICE_SECRET/);
    // Still no session keys on the unauthenticated endpoint.
    assert.ok(!('keys' in health.body));
  } finally {
    server.close();
    await m.closeAll();
  }
});

test('BS-1 D3: with a secret /health stays a healthy 200', async () => {
  const m = newMgr();
  assert.strictEqual(m.configured(), true);
  const { server, port } = await withServer(m);
  try {
    const health = await new Promise<{ code: number; body: any }>((res, rej) => {
      http.get({ host: '127.0.0.1', port, path: '/health' }, (r) => {
        let raw = '';
        r.on('data', (c) => { raw += c; });
        r.on('end', () => res({ code: r.statusCode!, body: JSON.parse(raw) }));
      }).on('error', rej);
    });
    assert.strictEqual(health.code, 200);
    assert.strictEqual(health.body.status, 'ready');
  } finally {
    server.close();
    await m.closeAll();
  }
});

// ── AGT-4: takeover input ────────────────────────────────────────────────────

class InputPage extends FakePage {
  events: string[] = [];
  mouse = {
    click: async (x: number, y: number, o?: { button?: string; clickCount?: number }) => { this.events.push(`click:${x},${y}:${o?.button}:${o?.clickCount}`); },
    move: async (x: number, y: number) => { this.events.push(`move:${x},${y}`); },
    down: async () => { this.events.push('down'); },
    up: async () => { this.events.push('up'); },
    wheel: async (dx: number, dy: number) => { this.events.push(`wheel:${dx},${dy}`); },
  };
  keyboard = {
    press: async (k: string) => { this.events.push(`press:${k}`); },
    insertText: async (t: string) => { this.events.push(`text:${t.length}`); },
  };
}

test('AGT-4: input forwards click / drag / wheel / key / text to the page and persists state', async () => {
  const m = newMgr();
  const live = await m.ensureContext('takeover-1');
  const page = new InputPage();
  live.page = page as any;
  const run = (input: any) => executeAction(m, { sessionId: 'takeover-1', action: { name: 'input', input } });
  assert.strictEqual((await run({ type: 'click', x: 10, y: 20 })).ok, true);
  assert.strictEqual((await run({ type: 'down', x: 30, y: 40 })).ok, true);
  assert.strictEqual((await run({ type: 'move', x: 60, y: 40 })).ok, true);
  assert.strictEqual((await run({ type: 'up', x: 60, y: 40 })).ok, true);
  assert.strictEqual((await run({ type: 'wheel', dx: 0, dy: 300 })).ok, true);
  assert.strictEqual((await run({ type: 'key', key: 'Shift+Tab' })).ok, true);
  assert.strictEqual((await run({ type: 'text', text: 'hunter2-test' })).ok, true);
  assert.deepStrictEqual(page.events, [
    'click:10,20:left:1', 'move:30,40', 'down', 'move:60,40', 'move:60,40', 'up', 'wheel:0,300', 'press:Shift+Tab', 'text:12',
  ]);
  assert.ok(fs.existsSync(m.statePath('takeover-1')), 'a takeover persists the session state (a sign-in survives)');
  await m.closeAll();
});

test('AGT-4: malformed input is a 400 invalid_request, never executed', async () => {
  const m = newMgr();
  const live = await m.ensureContext('takeover-2');
  const page = new InputPage();
  live.page = page as any;
  const run = (input: any) => executeAction(m, { sessionId: 'takeover-2', action: { name: 'input', input } });
  for (const bad of [undefined, { type: 'click', x: -1, y: 5 }, { type: 'click', x: 99999, y: 5 }, { type: 'key', key: 'Control+Alt+Nope' }, { type: 'text', text: '' }, { type: 'warp' }]) {
    const out = await run(bad);
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.errorCode, 'invalid_request');
    assert.strictEqual(statusForResponse(out), 400);
  }
  assert.deepStrictEqual(page.events, []);
  await m.closeAll();
});

// ── Enhanced cloud browser: SSRF guard, popups/tabs, JPEG, reset, /v1/stream ─

test('SSRF guard blocks metadata, loopback, RFC1918 and internal hosts while allowing public http(s)', async () => {
  for (const bad of [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:3100/health',
    'http://localhost:8080/',
    'http://10.60.1.22:8201/',
    'http://192.168.1.1/',
    'http://172.16.0.5/',
    'http://redis:6379/',
    'http://browser-service:3100/',
    'file:///etc/passwd',
  ]) {
    assert.ok(isBlockedBrowserUrl(bad), `expected blocked: ${bad}`);
  }
  assert.strictEqual(isBlockedBrowserUrl('https://oplaytcg.com/login'), null);
  assert.strictEqual(isBlockedBrowserUrl('https://accounts.google.com/'), null);

  const m = newMgr();
  const out = await executeAction(m, { sessionId: 'ssrf-1', action: { name: 'navigate', url: 'http://169.254.169.254/latest/meta-data/' } });
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.errorCode, 'invalid_request');
  assert.strictEqual(statusForResponse(out), 400);
  await m.closeAll();
});

test('multi-tab & OAuth popup tracking: popup becomes active, closing returns to opener', async () => {
  const pageHandlers: Array<(p: any) => void> = [];
  class PopupCapableContext implements PlaywrightContext {
    pages: FakePage[] = [];
    on(ev: string, fn: (...args: any[]) => void) { if (ev === 'page') pageHandlers.push(fn); }
    async newPage(): Promise<PlaywrightPage> {
      const p = new FakePage();
      p.urlValue = 'https://oplaytcg.com/login';
      this.pages.push(p);
      return p;
    }
    async storageState(opts?: { path?: string }) { if (opts?.path) fs.writeFileSync(opts.path, '{}'); return {}; }
    async close() {}
  }
  const fakeMod: PlaywrightModule = {
    chromium: {
      launch: async () => ({
        newContext: async () => new PopupCapableContext(),
        close: async () => {},
      }),
    },
  };
  const m = new BrowserContextManager({
    port: 0, secret: 'test-secret', dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bs-tabs-')),
    contextsMax: 4, idleMs: 60_000, playwright: fakeMod,
  });

  await m.pageFor('tabs-1');
  let tabs = await m.tabsFor('tabs-1');
  assert.strictEqual(tabs.length, 1);
  assert.strictEqual(tabs[0].url, 'https://oplaytcg.com/login');

  // Simulate "Continue with Google" opening a popup window
  const closeHandlers: Array<() => void> = [];
  const popup = Object.assign(new FakePage(), {
    urlValue: 'https://accounts.google.com/o/oauth2/auth',
    on(ev: string, fn: () => void) { if (ev === 'close') closeHandlers.push(fn); },
  });
  pageHandlers.forEach((h) => h(popup));

  tabs = await m.tabsFor('tabs-1');
  assert.strictEqual(tabs.length, 2);
  assert.strictEqual(tabs[1].active, true);
  assert.strictEqual(tabs[1].url, 'https://accounts.google.com/o/oauth2/auth');

  // Switch back to tab 0 explicitly
  const sw = await executeAction(m, { sessionId: 'tabs-1', action: { name: 'switch_tab', tabIndex: 0 } });
  assert.strictEqual(sw.ok, true);
  assert.strictEqual(sw.url, 'https://oplaytcg.com/login');

  // Closing the popup leaves tab 0 active
  closeHandlers.forEach((fn) => fn());
  tabs = await m.tabsFor('tabs-1');
  assert.strictEqual(tabs.length, 1);
  assert.strictEqual(tabs[0].active, true);
  await m.closeAll();
});

test('screenshot supports fast JPEG mode and reset_profile wipes persisted storage state', async () => {
  const m = newMgr();
  await executeAction(m, { sessionId: 'reset-1', action: { name: 'navigate', url: 'https://example.com/' } });
  assert.ok(fs.existsSync(m.statePath('reset-1')));

  const shot = await executeAction(m, { sessionId: 'reset-1', action: { name: 'screenshot', imageFormat: 'jpeg', quality: 70 } });
  assert.strictEqual(shot.ok, true);
  assert.strictEqual(shot.mime, 'image/jpeg');
  assert.ok(shot.screenshotBase64);

  const reset = await executeAction(m, { sessionId: 'reset-1', action: { name: 'reset_profile' } });
  assert.strictEqual(reset.ok, true);
  assert.strictEqual(fs.existsSync(m.statePath('reset-1')), false);
  // export_state / import_state roundtrip for cross-box cookie sync
  const sample = JSON.stringify({ cookies: [{ name: 'sid', value: 'v1' }], origins: [] });
  const imp = await executeAction(m, { sessionId: 'sync-1', action: { name: 'import_state', stateJson: sample } });
  assert.strictEqual(imp.ok, true);
  const exp = await executeAction(m, { sessionId: 'sync-1', action: { name: 'export_state' } });
  assert.strictEqual(exp.ok, true);
  assert.strictEqual(exp.content, sample);
  const badImp = await executeAction(m, { sessionId: 'sync-1', action: { name: 'import_state', stateJson: 'not-json' } });
  assert.strictEqual(badImp.ok, false);
  assert.strictEqual(badImp.errorCode, 'invalid_request');
  await m.closeAll();
});

// ── ticket 9a4ee7d5: the pdf action ─────────────────────────────────────────

test('pdf action: url path navigates then prints; html path injects content; clipped text included', async () => {
  const m = newMgr();
  const out = await executeAction(m, { sessionId: 'pdf-1', action: { name: 'pdf', url: 'https://example.com/receipt' } });
  assert.strictEqual(out.ok, true, `url path failed: ${out.error}`);
  assert.strictEqual(out.mime, 'application/pdf');
  assert.strictEqual(out.pdfBytes, Buffer.from('%PDF-1.4 fake').length);
  assert.strictEqual(out.pdfBase64, Buffer.from('%PDF-1.4 fake').toString('base64'));
  const page = await m.pageFor('pdf-1') as unknown as FakePage;
  assert.strictEqual(page.urlValue, 'https://example.com/receipt', 'url path must navigate the session page');
  assert.match(String(out.content), /Hello/, 'clipped page text rides along for the row textContent');

  const out2 = await executeAction(m, { sessionId: 'pdf-2', action: { name: 'pdf', html: '<html><body><p>Order 123</p></body></html>' } });
  assert.strictEqual(out2.ok, true, `html path failed: ${out2.error}`);
  assert.strictEqual(out2.pdfBase64, Buffer.from('%PDF-1.4 fake').toString('base64'));
  const page2 = await m.pageFor('pdf-2') as unknown as FakePage;
  assert.strictEqual(page2.urlValue, 'about:blank', 'html path never navigates');
  assert.match(page2.contentValue, /Order 123/, 'html path injects the document');
});

test('pdf action validation: exactly one source, http(s) only, SSRF guard flows through, oversize classifies pdf_too_large (413)', async () => {
  const m = newMgr();
  const both = await executeAction(m, { sessionId: 'pdf-v', action: { name: 'pdf', url: 'https://example.com/', html: '<p>x</p>' } });
  assert.strictEqual(both.ok, false);
  assert.strictEqual(both.errorCode, 'invalid_request');
  assert.strictEqual(statusForResponse(both), 400);

  const neither = await executeAction(m, { sessionId: 'pdf-v', action: { name: 'pdf' } });
  assert.strictEqual(neither.ok, false);
  assert.strictEqual(neither.errorCode, 'invalid_request');

  const nonHttp = await executeAction(m, { sessionId: 'pdf-v', action: { name: 'pdf', url: 'file:///etc/passwd' } });
  assert.strictEqual(nonHttp.ok, false);
  assert.strictEqual(nonHttp.errorCode, 'invalid_request');
  assert.match(String(nonHttp.error), /http\(s\)/);

  // The SSRF guard lives in navigate; a blocked host must flow through the pdf dispatch.
  const blocked = await executeAction(m, { sessionId: 'pdf-v', action: { name: 'pdf', url: 'http://localhost:3100/health' } });
  assert.strictEqual(blocked.ok, false);
  assert.match(String(blocked.error), /blocked/);

  // An oversize print answers the classified code, never a 200-dressed failure.
  await m.pageFor('pdf-big');
  const pageBig = await m.pageFor('pdf-big') as unknown as FakePage;
  pageBig.pdf = async () => Buffer.alloc(10 * 1024 * 1024 + 1);
  const big = await executeAction(m, { sessionId: 'pdf-big', action: { name: 'pdf', html: '<p>big print</p>' } });
  assert.strictEqual(big.ok, false);
  assert.strictEqual(big.errorCode, 'pdf_too_large');
  assert.strictEqual(statusForResponse(big), 413);
  assert.strictEqual(STATUS_FOR_ERROR_CODE.pdf_too_large, 413);
});

test('HTTP /v1/stream enforces HMAC auth and streams SSE frames (CDP screencast + ack)', async () => {
  const cdpCalls: Array<{ method: string; params?: any }> = [];
  let frameHandler: ((ev: any) => void) | null = null;
  class CdpContext implements PlaywrightContext {
    async newPage(): Promise<PlaywrightPage> {
      const p = new FakePage();
      p.urlValue = 'https://oplaytcg.com/';
      return p;
    }
    async storageState() { return {}; }
    async close() {}
    async newCDPSession() {
      return {
        send: async (method: string, params?: any) => { cdpCalls.push({ method, params }); },
        on: (ev: string, fn: (p: any) => void) => { if (ev === 'Page.screencastFrame') frameHandler = fn; },
        detach: async () => {},
      };
    }
  }
  const fakeMod: PlaywrightModule = {
    chromium: { launch: async () => ({ newContext: async () => new CdpContext(), close: async () => {} }) },
  };
  const m = new BrowserContextManager({
    port: 0, secret: 'stream-secret', dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bs-stream-')),
    contextsMax: 4, idleMs: 60_000, playwright: fakeMod,
  });
  const { server, port } = await withServer(m);
  try {
    // 401 without token
    const unauth = await new Promise<number>((res, rej) => {
      http.get({ host: '127.0.0.1', port, path: '/v1/stream?sessionId=s-live' }, (r) => {
        r.resume();
        r.on('end', () => res(r.statusCode!));
      }).on('error', rej);
    });
    assert.strictEqual(unauth, 401);

    // 200 SSE stream with valid token receives initial frame + CDP screencast frame
    const received = await new Promise<string[]>((res, rej) => {
      const events: string[] = [];
      const req = http.get({
        host: '127.0.0.1',
        port,
        path: '/v1/stream?sessionId=s-live&quality=70',
        headers: { Authorization: `Bearer ${m.tokenFor('s-live')}` },
      }, (r) => {
        assert.strictEqual(r.statusCode, 200);
        r.on('data', (chunk) => {
          events.push(chunk.toString('utf8'));
          if (events.join('').includes('event: frame') && frameHandler) {
            const h = frameHandler;
            frameHandler = null;
            setTimeout(() => h({ data: Buffer.from('cdp-jpeg').toString('base64'), sessionId: 42 }), 80);
          }
          if (events.join('').includes(Buffer.from('cdp-jpeg').toString('base64'))) {
            req.destroy();
            res(events);
          }
        });
      });
      req.on('error', (e: any) => { if (e?.code !== 'ECONNRESET') rej(e); });
    });
    const combined = received.join('');
    assert.ok(combined.includes('image/jpeg'));
    assert.ok(cdpCalls.some((c) => c.method === 'Page.startScreencast'));
    assert.ok(cdpCalls.some((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 42));
  } finally {
    server.close();
    await m.closeAll();
  }
});

// ── BrightData smart proxy auto-escalation ───────────────────────────────────

import {
  BrightDataProxyResolver,
  detectBotBlock,
  parseProxyUrl,
  pickBestBrightDataZone,
} from './brightdata-proxy';

test('parseProxyUrl parses credentials and flags BrightData hosts for ignoreHTTPSErrors', () => {
  const bd = parseProxyUrl('http://brd-customer-abc-zone-unlocker:s3cr%40t@brd.superproxy.io:33335');
  assert.ok(bd);
  assert.strictEqual(bd.server, 'http://brd.superproxy.io:33335');
  assert.strictEqual(bd.username, 'brd-customer-abc-zone-unlocker');
  assert.strictEqual(bd.password, 's3cr@t');
  assert.strictEqual(bd.ignoreHTTPSErrors, true);
  assert.strictEqual(bd.source, 'brightdata');

  const custom = parseProxyUrl('http://proxy.internal.example:8080');
  assert.ok(custom);
  assert.strictEqual(custom.server, 'http://proxy.internal.example:8080');
  assert.strictEqual(custom.ignoreHTTPSErrors, false);
  assert.strictEqual(custom.source, 'env');

  assert.strictEqual(parseProxyUrl('ftp://bad:21'), null);
  assert.strictEqual(parseProxyUrl(''), null);
});

test('pickBestBrightDataZone prefers explicit/unlocker zone and skips non-unblocker / selfhost zones', () => {
  const zones = [
    { name: 'scraping_browser49', type: 'browser_api' },
    { name: 'selfhost_webunlocker', type: 'unblocker' },
    { name: 'web_unlocker2', type: 'unblocker' },
    { name: 'mcp_serp', type: 'serp' },
  ];
  assert.strictEqual(pickBestBrightDataZone(zones, '', 'web_unlocker1'), 'web_unlocker2');
  assert.strictEqual(pickBestBrightDataZone(zones, '', 'web_unlocker2'), 'web_unlocker2');
  assert.strictEqual(pickBestBrightDataZone(zones, 'selfhost_webunlocker', 'web_unlocker2'), 'selfhost_webunlocker');
  assert.strictEqual(pickBestBrightDataZone([{ name: 'selfhost_webunlocker', type: 'unblocker' }], '', ''), 'selfhost_webunlocker');
});

test('BrightDataProxyResolver resolves customer + active zone + password, caches, and never logs secrets', async () => {
  const logs: string[] = [];
  let calls = 0;
  const resolver = new BrightDataProxyResolver({
    apiToken: 'tok-super-secret-123',
    unlockerZone: 'web_unlocker1',
    log: (m) => logs.push(m),
    fetchJson: async (url) => {
      calls++;
      if (url.endsWith('/status')) return { status: 200, data: { customer: 'cust_secret_99' } };
      if (url.includes('/zone/get_active_zones')) {
        return {
          status: 200,
          data: [
            { name: 'scraping_browser49', type: 'browser_api' },
            { name: 'web_unlocker2', type: 'unblocker' },
          ],
        };
      }
      if (url.includes('/zone/passwords?zone=web_unlocker2')) {
        return { status: 200, data: { passwords: ['pw_secret_xyz'] } };
      }
      return { status: 404, data: null };
    },
  });

  assert.strictEqual(resolver.isConfigured(), true);
  const first = await resolver.resolve();
  assert.ok(first);
  assert.strictEqual(first.server, 'http://brd.superproxy.io:33335');
  assert.strictEqual(first.username, 'brd-customer-cust_secret_99-zone-web_unlocker2');
  assert.strictEqual(first.password, 'pw_secret_xyz');
  assert.strictEqual(first.ignoreHTTPSErrors, true);
  assert.strictEqual(first.zone, 'web_unlocker2');
  assert.strictEqual(calls, 3);

  // Cached on second call
  const second = await resolver.resolve();
  assert.deepStrictEqual(second, first);
  assert.strictEqual(calls, 3);

  // Zero secret leaks in logs
  const logText = logs.join('\n');
  assert.ok(!logText.includes('tok-super-secret-123'));
  assert.ok(!logText.includes('pw_secret_xyz'));
  assert.ok(!logText.includes('cust_secret_99'));
  assert.ok(logText.includes('zone=web_unlocker2'));
});

test('detectBotBlock identifies Cloudflare/WAF interstitials without false-positiving on normal pages', () => {
  // Exact live oplaytcg.com Cloudflare security verification block
  const cfVerify = detectBotBlock({
    status: 403,
    url: 'https://oplaytcg.com/login',
    title: 'Just a moment...',
    html: '<html><head><title>Just a moment...</title></head><body><h1>oplaytcg.com</h1><p>Performing security verification</p><p>This website uses a security service to protect against malicious bots.</p><p>Performance and Security by Cloudflare Ray ID: 9f1234abcd</p></body></html>',
  });
  assert.strictEqual(cfVerify.blocked, true);

  // Cloudflare challenge script even on 200
  const cfChallenge = detectBotBlock({
    status: 200,
    url: 'https://example.org/',
    title: 'Loading',
    html: '<html><body><div id="challenge-running">Checking</div><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>',
  });
  assert.strictEqual(cfChallenge.blocked, true);

  // DataDome & PerimeterX
  assert.strictEqual(
    detectBotBlock({ status: 403, url: 'https://shop.example.com/', html: '<iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>' }).blocked,
    true,
  );
  assert.strictEqual(
    detectBotBlock({ status: 403, url: 'https://shop.example.com/', html: '<div id="px-captcha">Press & Hold</div>' }).blocked,
    true,
  );

  // True negatives: real OPlayTCG login page, article about Cloudflare, about:blank
  const realLogin = detectBotBlock({
    status: 200,
    url: 'https://oplaytcg.com/login',
    title: 'OPlayTCG · One Piece Card Game',
    html: '<html><body><h1>Sign in to OPlayTCG</h1><form><input name="email"><button>Continue with Google</button></form></body></html>',
  });
  assert.strictEqual(realLogin.blocked, false);

  const articleAboutCf = detectBotBlock({
    status: 200,
    url: 'https://en.wikipedia.org/wiki/Cloudflare',
    title: 'Cloudflare - Wikipedia',
    html: `<html><body><h1>Cloudflare</h1><p>${'Cloudflare is an American web infrastructure and security company. '.repeat(60)}</p></body></html>`,
  });
  assert.strictEqual(articleAboutCf.blocked, false);

  assert.strictEqual(detectBotBlock({ status: 200, url: 'about:blank', title: '', html: '' }).blocked, false);
});

test('smart proxy escalation: unblocked stays direct; blocked auto-escalates, preserves cookies, notifies stream, caches host, and reaps idle proxy browser', async () => {
  const launchCalls: Array<{ proxy?: any }> = [];
  const contextOptsSeen: Array<{ proxied: boolean; opts: any }> = [];
  let proxyBrowserClosed = false;

  const makeBrowser = (isProxy: boolean): PlaywrightBrowser => ({
    newContext: async (opts: any) => {
      contextOptsSeen.push({ proxied: isProxy, opts });
      return {
        newPage: async (): Promise<PlaywrightPage> => {
          const p = new FakePage();
          let currentTitle = 't';
          p.title = async () => currentTitle;
          p.goto = async (url: string): Promise<any> => {
            p.urlValue = url;
            if (url.includes('reset-waf.example') && !isProxy) {
              throw new Error('page.goto: net::ERR_HTTP2_PROTOCOL_ERROR at ' + url);
            }
            if (url.includes('oplaytcg.com') && !isProxy) {
              currentTitle = 'Just a moment...';
              p.contentValue = '<html><body><p>Performing security verification. This website uses a security service to protect against malicious bots. Cloudflare Ray ID: 123</p></body></html>';
              return { status: () => 403 };
            }
            if (url.includes('oplaytcg.com') && isProxy) {
              currentTitle = 'OPlayTCG · One Piece Card Game';
              p.contentValue = '<html><body><h1>Sign in</h1><button>Continue with Google</button></body></html>';
              return { status: () => 200 };
            }
            currentTitle = 'Example Domain';
            p.contentValue = '<html><body><h1>Example Domain</h1></body></html>';
            return { status: () => 200 };
          };
          return p;
        },
        storageState: async (so?: { path?: string }) => {
          const data = { cookies: [{ name: 'sid', value: isProxy ? 'proxied-cookie' : 'direct-cookie' }] };
          if (so?.path) fs.writeFileSync(so.path, JSON.stringify(data), 'utf8');
          return data;
        },
        close: async () => {},
      };
    },
    close: async () => {
      if (isProxy) proxyBrowserClosed = true;
    },
  });

  const fakeMod: PlaywrightModule = {
    chromium: {
      launch: async (opts) => {
        launchCalls.push({ proxy: opts.proxy });
        return makeBrowser(Boolean(opts.proxy));
      },
    },
  };

  const fakeResolver = {
    isConfigured: () => true,
    clearCache: () => {},
    resolve: async () => ({
      server: 'http://brd.superproxy.io:33335',
      username: 'brd-customer-test-zone-web_unlocker2',
      password: 'pw',
      ignoreHTTPSErrors: true,
      source: 'brightdata' as const,
      zone: 'web_unlocker2',
    }),
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-bd-'));
  const m = new BrowserContextManager({
    port: 0,
    secret: 'bd-secret',
    dataDir: dir,
    contextsMax: 4,
    idleMs: 60_000,
    playwright: fakeMod,
    proxyResolver: fakeResolver,
    dnsResolver: stubPublicDns,
  });

  try {
    // 1. Unblocked site stays direct — proxyBrowser is NOT launched (0 extra RAM/bandwidth)
    const r1 = await executeAction(m, { sessionId: 'u1', action: { name: 'navigate', url: 'https://example.com/' } });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.proxyUsed, false);
    assert.strictEqual(r1.proxyEscalated, undefined);
    assert.strictEqual(launchCalls.length, 1);
    assert.strictEqual(launchCalls[0].proxy, undefined);

    // Subscribe stream listener BEFORE escalation to verify it fires on proxy migration
    let streamNotified = 0;
    const unsub = m.onActivePageChange('u1', () => { streamNotified++; });

    // 2. Blocked site auto-escalates to BrightData proxy, preserves storageState, sets ignoreHTTPSErrors
    const r2 = await executeAction(m, { sessionId: 'u1', action: { name: 'navigate', url: 'https://oplaytcg.com/login' } });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.proxyUsed, true);
    assert.strictEqual(r2.proxyEscalated, true);
    assert.strictEqual(r2.proxyZone, 'web_unlocker2');
    assert.ok(r2.proxyReason);
    assert.strictEqual(launchCalls.length, 2);
    assert.strictEqual(launchCalls[1].proxy?.server, 'http://brd.superproxy.io:33335');
    assert.strictEqual(launchCalls[1].proxy?.username, 'brd-customer-test-zone-web_unlocker2');
    assert.ok(streamNotified >= 1, 'SSE stream listener must be notified on proxy migration');

    const proxiedCtx = contextOptsSeen.find((c) => c.proxied);
    assert.ok(proxiedCtx);
    assert.strictEqual(proxiedCtx.opts.ignoreHTTPSErrors, true);
    assert.ok(proxiedCtx.opts.storageState, 'persisted storageState must carry into proxied context');

    // Verify proxied page actually rendered unblocked content
    const content = await executeAction(m, { sessionId: 'u1', action: { name: 'get_content' } });
    assert.strictEqual(content.ok, true);
    assert.ok(content.content?.includes('Continue with Google'));
    assert.strictEqual(content.proxyUsed, true);

    // SSRF guard still refuses AWS IMDS even while proxied
    const ssrf = await executeAction(m, { sessionId: 'u1', action: { name: 'navigate', url: 'http://169.254.169.254/latest/meta-data/' } });
    assert.strictEqual(ssrf.ok, false);
    assert.strictEqual(ssrf.errorCode, 'invalid_request');
    unsub();

    // 3. New session visiting cached blocked host (oplaytcg.com) escalates immediately upfront
    const r3 = await executeAction(m, { sessionId: 'u2', action: { name: 'navigate', url: 'https://www.oplaytcg.com/login' } });
    assert.strictEqual(r3.ok, true);
    assert.strictEqual(r3.proxyUsed, true);
    assert.strictEqual(r3.proxyEscalated, true);
    assert.strictEqual(r3.proxyReason, 'cached-blocked-host');

    // 4. Direct HTTP/2 WAF reset auto-escalates and retries
    const r4 = await executeAction(m, { sessionId: 'u3', action: { name: 'navigate', url: 'https://reset-waf.example/app' } });
    assert.strictEqual(r4.ok, true);
    assert.strictEqual(r4.proxyUsed, true);
    assert.strictEqual(r4.proxyEscalated, true);
    assert.strictEqual(r4.proxyReason, 'network-reset');

    // 5. Closing all proxied contexts reaps proxyBrowser to reclaim memory
    await executeAction(m, { sessionId: 'u1', action: { name: 'close' } });
    await executeAction(m, { sessionId: 'u2', action: { name: 'close' } });
    assert.strictEqual(proxyBrowserClosed, false, 'proxyBrowser stays alive while u3 is still proxied');
    await executeAction(m, { sessionId: 'u3', action: { name: 'close' } });
    assert.strictEqual(proxyBrowserClosed, true, 'proxyBrowser reaped once 0 proxied contexts remain');
    assert.strictEqual(m.stats().proxyBrowserActive, false);
  } finally {
    await m.closeAll();
  }
});

// ── SOTA browser hardening: key normalization, interactive snapshot script,
//    multi-tab actions, select_option, press_key, wait ────────────────────────

test('normalizeBrowserKey normalizes common aliases + modifiers and rejects invalid keys', () => {
  assert.strictEqual(normalizeBrowserKey('Return'), 'Enter');
  assert.strictEqual(normalizeBrowserKey('esc'), 'Escape');
  assert.strictEqual(normalizeBrowserKey('space'), 'Space');
  assert.strictEqual(normalizeBrowserKey('down'), 'ArrowDown');
  assert.strictEqual(normalizeBrowserKey('a', ['cmd']), 'Meta+a');
  assert.strictEqual(normalizeBrowserKey('a', ['ctrl', 'shift']), 'Control+Shift+a');
  assert.strictEqual(normalizeBrowserKey('Enter', ['alt']), 'Alt+Enter');
  assert.strictEqual(normalizeBrowserKey(''), null);
  assert.strictEqual(normalizeBrowserKey('   '), null);
  assert.strictEqual(normalizeBrowserKey('a'.repeat(50)), null);
});

test('buildInteractiveSnapshotScript compiles as valid JavaScript (Shadow DOM + form-first)', () => {
  const script = buildInteractiveSnapshotScript('', 180);
  const childScript = buildInteractiveSnapshotScript('f1_', 50);
  assert.doesNotThrow(() => new Function(script));
  assert.doesNotThrow(() => new Function(childScript));
  assert.ok(script.includes('shadowRoot'), 'snapshot script traverses open Shadow DOM');
  assert.ok(script.includes('data-digby-ref'), 'snapshot script stamps stable data-digby-ref handles');
  assert.ok(script.includes('role="alert"'), 'snapshot script surfaces validation alerts');
  assert.ok(script.includes('role="dialog"'), 'snapshot script surfaces active modals/dialogs');
  assert.ok(childScript.includes('"f1_"'), 'child iframe script prefixes refs to prevent collisions');
});

test('executeAction supports list_tabs, new_tab, select_option, press_key, and wait', async () => {
  const keysPressed: string[] = [];
  const selectedOpts: Array<Record<string, unknown>> = [];
  const clickedLocs: string[] = [];

  class RichPage extends FakePage {
    keyboard = {
      press: async (k: string) => { keysPressed.push(k); },
      type: async () => {},
      down: async () => {},
      up: async () => {},
    };
    async selectOption(sel: string, opt: any) {
      selectedOpts.push({ sel, opt });
      return ['selected'];
    }
    locator(sel: string) {
      const makeLoc = (s: string): any => ({
        first: () => makeLoc(s),
        count: async () => (s.includes('e5') || s.includes('#country') || s.includes('#combo') ? 1 : 0),
        click: async () => { clickedLocs.push(s); },
        fill: async (txt: string) => { this.fills.push({ sel: s, text: txt }); },
        press: async (k: string) => { keysPressed.push(`${s}:${k}`); },
        focus: async () => {},
        evaluate: async (fn: any, arg?: any) => {
          const src = String(fn);
          if (src.includes('tagName')) return s.includes('#combo') ? 'button' : 'select';
          if (src.includes('options')) {
            selectedOpts.push({ sel: s, arg });
            if (arg?.label === 'Missing Country') return { ok: false, error: 'option "Missing Country" not found' };
            return { ok: true, selected: arg?.label || arg?.value || 'Canada' };
          }
          return null;
        },
      });
      return makeLoc(sel);
    }
    getByRole(role: string, opts?: { name?: string }) {
      const tag = `role=${role}:${opts?.name || ''}`;
      return {
        first: () => ({
          count: async () => (role === 'option' && opts?.name === 'Enterprise' ? 1 : 0),
          click: async () => { clickedLocs.push(tag); },
        }),
      };
    }
    async waitForSelector(_sel: string) { /* ok */ }
  }

  class RichContext extends FakeContext {
    async newPage() {
      const p = new RichPage();
      this.pages.push(p);
      return p as any;
    }
  }

  class RichBrowser extends FakeBrowser {
    async newContext() {
      const c = new RichContext();
      this.contexts.push(c);
      return c as any;
    }
  }

  const richMod: PlaywrightModule = { chromium: { launch: async () => new RichBrowser() } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-sota-'));
  const m = new BrowserContextManager({
    port: 0,
    secret: 'sota-secret',
    dataDir: dir,
    contextsMax: 4,
    idleMs: 60_000,
    playwright: richMod,
    dnsResolver: stubPublicDns,
  });

  try {
    // Multi-tab: navigate, new_tab, list_tabs
    const nav = await executeAction(m, { sessionId: 's1', action: { name: 'navigate', url: 'https://portal.example.com/form' } });
    assert.strictEqual(nav.ok, true);

    const nt = await executeAction(m, { sessionId: 's1', action: { name: 'new_tab', url: 'https://docs.example.com' } });
    assert.strictEqual(nt.ok, true);
    assert.strictEqual(nt.tabs?.length, 2);
    assert.strictEqual(nt.url, 'https://docs.example.com');

    const lt = await executeAction(m, { sessionId: 's1', action: { name: 'list_tabs' } });
    assert.strictEqual(lt.ok, true);
    assert.strictEqual(lt.tabs?.length, 2);
    assert.ok(lt.content?.includes('docs.example.com'));

    // select_option: native <select> via ref
    const selOk = await executeAction(m, { sessionId: 's1', action: { name: 'select_option', ref: 'e5', label: 'Canada' } });
    assert.strictEqual(selOk.ok, true);
    assert.ok(selOk.content?.includes('Selected: Canada'));

    // select_option: missing option returns 422 selector_not_found
    const selMiss = await executeAction(m, { sessionId: 's1', action: { name: 'select_option', ref: 'e5', label: 'Missing Country' } });
    assert.strictEqual(selMiss.ok, false);
    assert.strictEqual(selMiss.errorCode, 'selector_not_found');
    assert.strictEqual(statusForResponse(selMiss), 422);

    // select_option: custom ARIA combobox clicks trigger then picks role="option"
    const comboOk = await executeAction(m, { sessionId: 's1', action: { name: 'select_option', selector: '#combo', label: 'Enterprise' } });
    assert.strictEqual(comboOk.ok, true);
    assert.ok(clickedLocs.includes('#combo'));
    assert.ok(clickedLocs.includes('role=option:Enterprise'));

    // select_option: missing target or value fails 400 invalid_request
    const selBad = await executeAction(m, { sessionId: 's1', action: { name: 'select_option', ref: 'e5' } });
    assert.strictEqual(selBad.ok, false);
    assert.strictEqual(selBad.errorCode, 'invalid_request');

    // press_key: normalizes key + modifiers; empty key returns 400
    const pkOk = await executeAction(m, { sessionId: 's1', action: { name: 'press_key', key: 'Return', modifiers: ['shift'] } });
    assert.strictEqual(pkOk.ok, true);
    assert.ok(keysPressed.includes('Shift+Enter'));

    const pkRef = await executeAction(m, { sessionId: 's1', action: { name: 'press_key', ref: 'e5', key: 'Tab' } });
    assert.strictEqual(pkRef.ok, true);
    assert.ok(keysPressed.some((k) => k.endsWith(':Tab')));

    const pkBad = await executeAction(m, { sessionId: 's1', action: { name: 'press_key', key: '' } });
    assert.strictEqual(pkBad.ok, false);
    assert.strictEqual(pkBad.errorCode, 'invalid_request');

    // wait: bounded seconds / selector
    const wOk = await executeAction(m, { sessionId: 's1', action: { name: 'wait', seconds: 0.5, selector: '#ready' } });
    assert.strictEqual(wOk.ok, true);

    // Ticket b887f84b: upload sets the FIRST file input from resolved bytes (no selector needed)
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
    const upOk = await executeAction(m, { sessionId: 's1', action: { name: 'upload', file: { name: 'photo.png', mimeType: 'image/png', dataBase64: pngB64 } } });
    assert.strictEqual(upOk.ok, true, JSON.stringify(upOk));
    assert.ok(upOk.content?.startsWith('Uploaded: photo.png'));
    // upload: missing file → 400 invalid_request
    const upBad = await executeAction(m, { sessionId: 's1', action: { name: 'upload' } });
    assert.strictEqual(upBad.ok, false);
    assert.strictEqual(upBad.errorCode, 'invalid_request');
    assert.strictEqual(statusForResponse(upBad), 400);
    // upload: a ref that IS on the page but is no file input → invalid_request
    const upNotInput = await executeAction(m, { sessionId: 's1', action: { name: 'upload', ref: 'e5', file: { name: 'x.png', mimeType: 'image/png', dataBase64: pngB64 } } });
    assert.strictEqual(upNotInput.ok, false);
    assert.strictEqual(upNotInput.errorCode, 'invalid_request');
    // upload: a selector that matches nothing → selector_not_found, nothing set
    const upMiss = await executeAction(m, { sessionId: 's1', action: { name: 'upload', selector: '#no-such-input', file: { name: 'x.png', mimeType: 'image/png', dataBase64: pngB64 } } });
    assert.strictEqual(upMiss.ok, false);
    assert.strictEqual(upMiss.errorCode, 'selector_not_found');
    // upload: a body over the 25MB cap is refused as 413 upload_too_large, before decoding
    const upHuge = await executeAction(m, { sessionId: 's1', action: { name: 'upload', file: { name: 'x.bin', mimeType: '', dataBase64: 'A'.repeat(Math.ceil(BROWSER_UPLOAD_MAX_BYTES / 3) * 4 + 4) } } });
    assert.strictEqual(upHuge.ok, false);
    assert.strictEqual(upHuge.errorCode, 'upload_too_large');
    assert.strictEqual(statusForResponse(upHuge), 413);

    // viewport: clamps mobile/desktop dimensions and succeeds
    const vpOk = await executeAction(m, { sessionId: 's1', action: { name: 'viewport', width: 390, height: 780 } });
    assert.strictEqual(vpOk.ok, true);
  } finally {
    await m.closeAll();
  }
});

// ── Ticket c8c54edb: stable tab ids — per-run tab ownership in a SHARED context ──
// Every browser_task of one user shares one hosted context (`user:<id>`: one
// saved login across chats is the feature). Un-pinned actions still target the
// context's active page (legacy callers); a run that pins its actions to its
// own tab by stable id can no longer be bounced onto another run's page.

test('c8c54edb: two runs in ONE shared context keep their own pages; pinned actions never move the active tab', async () => {
  const m = newMgr();
  const key = 'user:shared';
  try {
    // The user's own tab (what the sidebar shows).
    const user = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    assert.strictEqual(user.ok, true);

    // Run A claims a tab and navigates it.
    const a = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    assert.strictEqual(a.ok, true);
    assert.ok(a.tabId, 'new_tab reports the created tab id');
    const navA = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://e-tar.lt/', tabId: a.tabId } });
    assert.strictEqual(navA.ok, true);
    assert.strictEqual(navA.url, 'https://e-tar.lt/');
    assert.strictEqual(navA.tabId, a.tabId, 'navigate reports the tab it acted on');

    // Run B — another browser_task of the same user — claims its own tab.
    const b = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    assert.strictEqual(b.ok, true);
    assert.notStrictEqual(b.tabId, a.tabId);
    const navB = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://mevzuat.gov.tr/', tabId: b.tabId } });
    assert.strictEqual(navB.ok, true);

    // Run A's page is untouched by run B's navigation.
    const tabs = await m.tabsFor(key);
    assert.strictEqual(tabs.find((t) => t.id === a.tabId)?.url, 'https://e-tar.lt/');
    assert.strictEqual(tabs.find((t) => t.id === b.tabId)?.url, 'https://mevzuat.gov.tr/');
    // The user's tab stayed the active one: a claim/switch by id with activate
    // false never pulls the user's view away.
    const activeTab = tabs.find((t) => t.active);
    assert.ok(activeTab);
    assert.strictEqual(activeTab.url, 'https://user.example/');
    // Pinned reads return the pinned page's content, not the active page's.
    const live = (m as any).live.get(key);
    live.pages.find((p: any) => (m as any).tabIdFor(key, p) === a.tabId).contentValue = 'content of e-tar.lt';
    const readA = await executeAction(m, { sessionId: key, action: { name: 'get_content', tabId: a.tabId } });
    assert.strictEqual(readA.ok, true);
    assert.ok(readA.content?.includes('content of e-tar.lt'), 'run A reads its own page');
    assert.ok(!readA.content?.includes('Hello'), "run A does not read the user's page");
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb: a pinned action on a CLOSED tab fails with tab_not_found (404) — it never lands on the active page', async () => {
  const m = newMgr();
  const key = 'user:shared';
  try {
    await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    const a = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    const closed = await executeAction(m, { sessionId: key, action: { name: 'close_tab', tabId: a.tabId } });
    assert.strictEqual(closed.ok, true);

    for (const name of ['get_content', 'click', 'screenshot', 'input']) {
      const res = await executeAction(m, { sessionId: key, action: { name, tabId: a.tabId, ...(name === 'click' ? { selector: 'a' } : {}), ...(name === 'input' ? { input: { type: 'key', key: 'a' } } : {}) } });
      assert.strictEqual(res.ok, false, `${name} on a closed tab must fail`);
      assert.strictEqual(res.errorCode, 'tab_not_found');
      assert.strictEqual(statusForResponse(res), STATUS_FOR_ERROR_CODE.tab_not_found);
    }
    // The user's page was never touched by the failed pinned actions.
    const tabs = await m.tabsFor(key);
    assert.strictEqual(tabs.length, 1);
    assert.strictEqual(tabs[0].url, 'https://user.example/');
    assert.strictEqual(tabs[0].active, true);
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb: tab ids are stable, unique per page and never reused after a close', async () => {
  const m = newMgr();
  try {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await executeAction(m, { sessionId: 'ids', action: { name: 'new_tab', activate: false } });
      ids.push(r.tabId!);
    }
    assert.strictEqual(new Set(ids).size, 3, 'three tabs, three distinct ids');
    for (const t of await m.tabsFor('ids')) assert.ok(t.id, 'every listed tab carries an id');
    // Close the middle tab, open another: the new page gets a FRESH id.
    await executeAction(m, { sessionId: 'ids', action: { name: 'close_tab', tabIndex: 1 } });
    const again = await executeAction(m, { sessionId: 'ids', action: { name: 'new_tab', activate: false } });
    assert.ok(!ids.includes(again.tabId!), 'a closed tab id is never reused');
    // switch_tab by id resolves the same page (and reports it).
    const sw = await executeAction(m, { sessionId: 'ids', action: { name: 'switch_tab', tabId: ids[0], activate: false } });
    assert.strictEqual(sw.ok, true);
    assert.strictEqual(sw.tabId, ids[0]);
    assert.strictEqual(sw.error, undefined);
    const missing = await executeAction(m, { sessionId: 'ids', action: { name: 'switch_tab', tabId: 't999' } });
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(missing.errorCode, 'invalid_request');
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb: a pinned tab keeps its id across a proxy migration (the run that hit the bot wall continues)', async () => {
  const fakeResolver = {
    isConfigured: () => true,
    clearCache: () => {},
    resolve: async () => ({
      server: 'http://brd.superproxy.io:33335',
      username: 'brd-customer-test-zone-web_unlocker2',
      password: 'pw',
      ignoreHTTPSErrors: true,
      source: 'brightdata' as const,
      zone: 'web_unlocker2',
    }),
  };
  const fakeMod: PlaywrightModule = {
    chromium: {
      launch: async (opts) => ({
        // Direct egress shows the Cloudflare wall for oplaytcg.com; the proxied
        // browser renders the real page (same shape as the escalation test).
        newContext: async () => ({
          newPage: async (): Promise<PlaywrightPage> => {
            const p = new FakePage();
            p.goto = async (url: string): Promise<any> => {
              p.urlValue = url;
              if (url.includes('oplaytcg.com') && !opts?.proxy) {
                p.title = async () => 'Just a moment...';
                p.contentValue = '<html><body><p>Performing security verification. This website uses a security service to protect against malicious bots. Cloudflare Ray ID: 123</p></body></html>';
                return { status: () => 403 };
              }
              p.contentValue = '<html><body><h1>Sign in</h1></body></html>';
              return { status: () => 200 };
            };
            return p;
          },
          storageState: async () => ({ cookies: [], origins: [] }),
          close: async () => {},
        }),
        close: async () => {},
      }),
    },
  };
  const m = new BrowserContextManager({
    port: 0, secret: 'carry-secret', dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bs-carry-')),
    contextsMax: 4, idleMs: 60_000, playwright: fakeMod, proxyResolver: fakeResolver, dnsResolver: stubPublicDns,
  });
  try {
    // The run's pinned navigate hits a bot wall (oplaytcg.com is detected as blocked).
    const claim = await executeAction(m, { sessionId: 'carry', action: { name: 'new_tab', activate: false } });
    assert.strictEqual(claim.ok, true);
    const nav = await executeAction(m, { sessionId: 'carry', action: { name: 'navigate', url: 'https://oplaytcg.com/login', tabId: claim.tabId } });
    assert.strictEqual(nav.ok, true);
    assert.strictEqual(nav.proxyEscalated, true, 'the navigate was escalated through the proxy');
    assert.strictEqual(nav.tabId, claim.tabId, 'the fresh page inherits the pinned id');
    // The run's NEXT action still finds its tab — no tab-not-found after the swap.
    const next = await executeAction(m, { sessionId: 'carry', action: { name: 'get_content', tabId: claim.tabId } });
    assert.strictEqual(next.ok, true);
    assert.strictEqual(next.proxyUsed, true);
    // A page opened later gets a fresh id (the sequence stays ahead of the carried one).
    const later = await executeAction(m, { sessionId: 'carry', action: { name: 'new_tab', activate: false } });
    assert.ok(later.tabId && later.tabId !== claim.tabId);
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb: /v1/stream?tabId= follows the run\u2019s tab; an unknown id is a 404, not another page\u2019s frames', async () => {
  const m = newMgr({ secret: 'stream-tab-secret' });
  const { server, port } = await withServer(m);
  try {
    // Unknown tab id → 404 before any frame is written.
    const unknown = await new Promise<number>((res, rej) => {
      http.get({
        host: '127.0.0.1', port, path: '/v1/stream?sessionId=s-tab&tabId=t404',
        headers: { Authorization: `Bearer ${m.tokenFor('s-tab')}` },
      }, (r) => { r.resume(); r.on('end', () => res(r.statusCode!)); }).on('error', rej);
    });
    assert.strictEqual(unknown, 404);

    // The user's tab (active) and the run's tab (pinned) show different pages.
    await executeAction(m, { sessionId: 's-tab', action: { name: 'navigate', url: 'https://user.example/' } });
    const claim = await executeAction(m, { sessionId: 's-tab', action: { name: 'new_tab', activate: false } });
    await executeAction(m, { sessionId: 's-tab', action: { name: 'navigate', url: 'https://e-tar.lt/', tabId: claim.tabId } });

    const frameUrls = await new Promise<string[]>((res, rej) => {
      const buf: string[] = [];
      const urls: string[] = [];
      const req = http.get({
        host: '127.0.0.1', port, path: `/v1/stream?sessionId=s-tab&tabId=${encodeURIComponent(claim.tabId!)}`,
        headers: { Authorization: `Bearer ${m.tokenFor('s-tab')}` },
      }, (r) => {
        assert.strictEqual(r.statusCode, 200);
        r.on('data', (chunk) => {
          buf.push(chunk.toString('utf8'));
          // Each frame is `event: frame\ndata: {json}` — read the frame's OWN
          // url (the tabs list inside the payload also carries other urls).
          const lines = buf.join('').split('\n').filter((l) => l.startsWith('data: '));
          for (const l of lines) {
            try { urls.push((JSON.parse(l.slice(6)) as { url?: string }).url || ''); } catch { /* partial chunk */ }
          }
          if (urls.length >= 1) {
            req.destroy();
            res(urls);
          }
        });
      });
      req.on('error', (e: any) => { if (e?.code !== 'ECONNRESET') rej(e); });
    });
    assert.ok(frameUrls.length >= 1, 'at least one frame arrived');
    for (const u of frameUrls) assert.strictEqual(u, 'https://e-tar.lt/', 'every frame is the run\u2019s tab, never the user\u2019s');
  } finally {
    server.close();
    await m.closeAll();
  }
});

test('c8c54edb review F-2: a proxy migration keeps EVERY run\u2019s tab alive — other runs survive the context swap', async () => {
  const fakeMod: PlaywrightModule = {
    chromium: {
      launch: async (opts) => ({
        newContext: async () => ({
          newPage: async (): Promise<PlaywrightPage> => {
            const p = new FakePage();
            p.goto = async (url: string): Promise<any> => {
              p.urlValue = url;
              if (url.includes('oplaytcg.com') && !opts?.proxy) {
                p.title = async () => 'Just a moment...';
                p.contentValue = '<html><body><p>Performing security verification. This website uses a security service to protect against malicious bots. Cloudflare Ray ID: 123</p></body></html>';
                return { status: () => 403 };
              }
              p.contentValue = '<html><body><h1>Sign in</h1></body></html>';
              return { status: () => 200 };
            };
            return p;
          },
          storageState: async () => ({ cookies: [], origins: [] }),
          close: async () => {},
        }),
        close: async () => {},
      }),
    },
  };
  const m = new BrowserContextManager({
    port: 0, secret: 'carry-all-secret', dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bs-carry-all-')),
    contextsMax: 4, idleMs: 60_000, playwright: fakeMod, dnsResolver: stubPublicDns,
    proxyResolver: {
      isConfigured: () => true, clearCache: () => {},
      resolve: async () => ({ server: 'http://brd.superproxy.io:33335', username: 'u', password: 'p', ignoreHTTPSErrors: true, source: 'brightdata' as const, zone: 'web_unlocker2' }),
    },
  });
  try {
    const key = 'carry-all';
    await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    const a = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    const b = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://e-tar.lt/', tabId: b.tabId } });
    const before = await m.tabsFor(key);
    assert.strictEqual(before.length, 3);

    // Run A hits the bot wall: the WHOLE shared context is swapped for a proxied one.
    const nav = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://oplaytcg.com/login', tabId: a.tabId } });
    assert.strictEqual(nav.ok, true);
    assert.strictEqual(nav.proxyEscalated, true);

    const after = await m.tabsFor(key);
    assert.deepStrictEqual(after.map((t) => t.id).sort(), before.map((t) => t.id).sort(), 'every open tab keeps its id');
    assert.strictEqual(after.find((t) => t.id === a.tabId)?.url, 'https://oplaytcg.com/login');
    // The user's tab was active before the swap and still is afterwards. Only
    // a tab's IDENTITY is carried: the page itself is blank until reloaded (it
    // is not re-navigated behind the user's back). Before this change the tab
    // was destroyed outright.
    assert.strictEqual(after.find((t) => t.active)?.id, before.find((t) => t.active)?.id);
    // Run B was not the trigger, and still finds a live tab: its next actions work.
    const bNext = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://e-tar.lt/', tabId: b.tabId } });
    assert.strictEqual(bNext.ok, true);
    assert.strictEqual(bNext.errorCode, undefined);
    const bRead = await executeAction(m, { sessionId: key, action: { name: 'get_content', tabId: b.tabId } });
    assert.strictEqual(bRead.ok, true);
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb review F-4: pdf{tabId} captures the run\u2019s own tab — it never navigates the user\u2019s active tab', async () => {
  const m = newMgr();
  const key = 'pdf-pin';
  try {
    await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    const a = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    // WHICH page printed is the point: spy on every page's pdf().
    const printed: FakePage[] = [];
    for (const p of (m as any).live.get(key).pages as FakePage[]) {
      const orig = p.pdf.bind(p);
      p.pdf = (async (...args: any[]) => { printed.push(p); return orig(...args); }) as any;
    }

    const byUrl = await executeAction(m, { sessionId: key, action: { name: 'pdf', url: 'https://e-tar.lt/', tabId: a.tabId } });
    assert.strictEqual(byUrl.ok, true, byUrl.error);
    assert.strictEqual(printed.length, 1);
    assert.strictEqual(printed[0].urlValue, 'https://e-tar.lt/', 'the bytes came from the run\u2019s tab');
    let tabs = await m.tabsFor(key);
    assert.strictEqual(tabs.find((t) => t.id === a.tabId)?.url, 'https://e-tar.lt/', 'the capture navigated the run\u2019s tab');
    assert.strictEqual(tabs.find((t) => t.active)?.url, 'https://user.example/', 'the user\u2019s active tab is untouched');

    const byHtml = await executeAction(m, { sessionId: key, action: { name: 'pdf', html: '<html><body><h1>Invoice</h1></body></html>', tabId: a.tabId } });
    assert.strictEqual(byHtml.ok, true, byHtml.error);
    assert.strictEqual(printed.length, 2);
    assert.strictEqual(printed[1], printed[0], 'an html capture is rendered in the run\u2019s tab too');
    tabs = await m.tabsFor(key);
    assert.strictEqual(tabs.find((t) => t.active)?.url, 'https://user.example/', 'an html capture is rendered in the run\u2019s tab');
  } finally {
    await m.closeAll();
  }
});

function wallManager(prefix: string): BrowserContextManager {
  const fakeMod: PlaywrightModule = {
    chromium: {
      launch: async (opts) => ({
        newContext: async () => ({
          newPage: async (): Promise<PlaywrightPage> => {
            const p = new FakePage();
            p.goto = async (url: string): Promise<any> => {
              p.urlValue = url;
              if (url.includes('oplaytcg.com') && !opts?.proxy) {
                p.title = async () => 'Just a moment...';
                p.contentValue = '<html><body><p>Performing security verification. This website uses a security service to protect against malicious bots. Cloudflare Ray ID: 123</p></body></html>';
                return { status: () => 403 };
              }
              p.contentValue = '<html><body><h1>Sign in</h1></body></html>';
              return { status: () => 200 };
            };
            return p;
          },
          storageState: async () => ({ cookies: [], origins: [] }),
          close: async () => {},
        }),
        close: async () => {},
      }),
    },
  };
  return new BrowserContextManager({
    port: 0, secret: `${prefix}secret`, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), prefix)),
    contextsMax: 4, idleMs: 60_000, playwright: fakeMod, dnsResolver: stubPublicDns,
    proxyResolver: {
      isConfigured: () => true, clearCache: () => {},
      resolve: async () => ({ server: 'http://brd.superproxy.io:33335', username: 'u', password: 'p', ignoreHTTPSErrors: true, source: 'brightdata' as const, zone: 'web_unlocker2' }),
    },
  });
}

test('c8c54edb review P-2: a tab opened WHILE a proxy swap is closing the old context gets a fresh id in the new context', async () => {
  const m = wallManager('bs-swap-race-');
  const key = 'swap-race';
  try {
    await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    const a = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    const before = (await m.tabsFor(key)).map((t) => t.id);
    // Hold the old pages open so another run's new_tab arrives mid-swap.
    const live = (m as any).live.get(key) as { pages: FakePage[] };
    let release!: () => void;
    const closeGate = new Promise<void>((r) => { release = r; });
    for (const p of live.pages) {
      const orig = p.close.bind(p);
      p.close = (async () => { await closeGate; await orig(); }) as any;
    }
    const migrating = executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://oplaytcg.com/login', tabId: a.tabId } });
    await new Promise((r) => setTimeout(r, 150));
    const late = executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    await new Promise((r) => setTimeout(r, 150));
    release();
    const [navRes, lateRes] = await Promise.all([migrating, late]);
    assert.strictEqual(navRes.ok, true, navRes.error);
    assert.strictEqual(navRes.proxyEscalated, true);
    assert.strictEqual(lateRes.ok, true, (lateRes as any).error);
    const after = (await m.tabsFor(key)).map((t) => t.id);
    assert.strictEqual(after.length, before.length + 1);
    assert.strictEqual(new Set(after).size, after.length, 'tab ids stay unique across a swap raced by a new tab');
    assert.ok(!before.includes((lateRes as any).tabId), 'the late tab did not take a carried id');
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb review P-1: import_state{onlyWhenEmpty} never replaces a context that has a tab open', async () => {
  const m = newMgr();
  const key = 'import-guard';
  try {
    await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    const id = (await m.tabsFor(key))[0].id;
    const state = JSON.stringify({ cookies: [], origins: [] });
    const skipped = await executeAction(m, { sessionId: key, action: { name: 'import_state', stateJson: state, onlyWhenEmpty: true } });
    assert.strictEqual(skipped.ok, true, skipped.error);
    assert.strictEqual((skipped as any).skipped, true);
    assert.strictEqual((await m.tabsFor(key)).map((t) => t.id)[0], id, 'the open tab survived the import request');
    // With no tab open, the same import is applied.
    await executeAction(m, { sessionId: key, action: { name: 'close_tab', tabId: id } });
    assert.deepStrictEqual(await m.tabsFor(key), []);
    const applied = await executeAction(m, { sessionId: key, action: { name: 'import_state', stateJson: state, onlyWhenEmpty: true } });
    assert.strictEqual(applied.ok, true, applied.error);
    assert.strictEqual((applied as any).skipped, undefined);
  } finally {
    await m.closeAll();
  }
});

// ── Ticket c8c54edb (conductor review): the per-key lifecycle lock is BOUNDED ──
// A lock released only when the guarded call settles is held forever by a call
// that never settles (a Chromium newPage / newContext that hangs): every later
// operation for the user's context then waits for a service restart. The wait
// for the lock and the guarded call are each bounded by a deadline now, and a
// call that settles after its deadline changes nothing.

const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
const neverSettles = (): Promise<never> => new Promise<never>(() => {});

test('c8c54edb conductor: a guarded call that never settles gives up the key at its deadline — that one operation fails by name and later operations on the same key proceed', async () => {
  const m = newMgr();
  (m as any).lifecycleDeadlineMs = 40;
  const key = 'bounded-lock';
  try {
    const user = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    assert.strictEqual(user.ok, true, user.error);
    const live = (m as any).live.get(key) as { context: FakeContext };
    const realNewPage = live.context.newPage.bind(live.context);
    live.context.newPage = neverSettles;

    // A tab creation whose Chromium call never answers.
    const hung = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    assert.strictEqual(hung.ok, false);
    assert.strictEqual(hung.errorCode, 'lifecycle_deadline_exceeded');
    assert.match(String(hung.error), /^Opening a tab did not finish within 40 ms and was given up/);
    assert.strictEqual(statusForResponse(hung), 504);

    // An operation queued behind a hung one is released by the same deadline.
    const hungAgain = executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    await sleep(10);
    const queued = await executeAction(m, { sessionId: key, action: { name: 'get_content' } });
    assert.strictEqual(queued.ok, true, String(queued.error));
    const second = await hungAgain;
    assert.strictEqual(second.errorCode, 'lifecycle_deadline_exceeded');

    // Chromium answers again: the next operation on the SAME key proceeds.
    live.context.newPage = realNewPage;
    const later = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    assert.strictEqual(later.ok, true, String(later.error));
    assert.ok(later.tabId, 'the later tab creation succeeded and reported its id');
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb conductor: the WAIT for the lock is bounded too — operations queued behind a hung one never wait for a service restart', async () => {
  const m = newMgr();
  (m as any).lifecycleDeadlineMs = 40;
  const key = 'bounded-wait';
  try {
    const user = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    assert.strictEqual(user.ok, true, user.error);
    const live = (m as any).live.get(key) as { context: FakeContext };
    const realNewPage = live.context.newPage.bind(live.context);
    live.context.newPage = neverSettles;

    const first = executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } }); // holds the lock, never settles
    await sleep(5);
    const second = executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } }); // takes the lock at the first deadline, hangs too
    await sleep(5);
    const third = executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } }); // still waiting when its own deadline passes

    // Every wait ends: without the bound none of these three ever settled.
    const [r1, r2, r3] = await Promise.all([first, second, third]);
    for (const r of [r1, r2, r3]) assert.strictEqual(r.errorCode, 'lifecycle_deadline_exceeded', String(r.error));
    assert.match(String(r1.error), /^Opening a tab did not finish within/);
    assert.match(String(r2.error), /^Opening a tab did not finish within/, 'the second operation got its turn, then overran its own deadline');
    assert.match(String(r3.error), /^Gave up waiting 40 ms for an earlier browser operation/);

    live.context.newPage = realNewPage;
    const later = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    assert.strictEqual(later.ok, true, String(later.error));
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb conductor: a slow operation that finishes inside the deadline is not given up', async () => {
  const m = newMgr();
  (m as any).lifecycleDeadlineMs = 150;
  const key = 'slow-inside-deadline';
  try {
    const user = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    assert.strictEqual(user.ok, true, user.error);
    const live = (m as any).live.get(key) as { context: FakeContext };
    const realNewPage = live.context.newPage.bind(live.context);
    live.context.newPage = async () => { await sleep(40); return realNewPage(); };
    const slow = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    assert.strictEqual(slow.ok, true, String(slow.error));
    assert.strictEqual(slow.errorCode, undefined);
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb conductor: a page that appears AFTER its tab creation was given up is closed, never registered', async () => {
  const m = newMgr();
  (m as any).lifecycleDeadlineMs = 40;
  const key = 'late-page';
  try {
    const user = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    assert.strictEqual(user.ok, true, user.error);
    const live = (m as any).live.get(key) as { context: FakeContext; pages: FakePage[] };
    const realNewPage = live.context.newPage.bind(live.context);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let latePage: FakePage | null = null;
    live.context.newPage = async () => { await gate; latePage = new FakePage(); return latePage as any; };
    const before = live.pages.length;

    const hung = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    assert.strictEqual(hung.errorCode, 'lifecycle_deadline_exceeded');

    // The key is free: a later tab creation proceeds while the first call is still pending.
    live.context.newPage = realNewPage;
    const later = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    assert.strictEqual(later.ok, true, String(later.error));
    assert.strictEqual(live.pages.length, before + 1);

    // The hung Chromium call answers late.
    release();
    await sleep(30);
    // Assigned inside the patched newPage, so the narrowing is reset by hand.
    const late = latePage as FakePage | null;
    assert.ok(late, 'the late call did answer');
    assert.strictEqual(late.closed, true, 'the late page was closed');
    assert.ok(!live.pages.includes(late), 'the late page was never registered');
    assert.strictEqual((await m.tabsFor(key)).length, before + 1, 'no stray tab is left in the context');
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb conductor: a proxy swap given up at its deadline closes NO tab when its browser launch finally answers', async () => {
  const m = wallManager('bs-late-swap-');
  (m as any).lifecycleDeadlineMs = 40;
  const key = 'late-swap';
  try {
    const user = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://user.example/' } });
    assert.strictEqual(user.ok, true, user.error);
    const a = await executeAction(m, { sessionId: key, action: { name: 'new_tab', activate: false } });
    assert.strictEqual(a.ok, true, String(a.error));
    const liveBefore = (m as any).live.get(key) as { pages: FakePage[] };
    const idsBefore = (await m.tabsFor(key)).map((t) => t.id);

    // The proxy browser's launch does not answer in time.
    const cfg = (m as any).cfg as { playwright: { chromium: { launch: (o: unknown) => Promise<unknown> } } };
    const realLaunch = cfg.playwright.chromium.launch;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    cfg.playwright.chromium.launch = async (opts: unknown) => { await gate; return realLaunch(opts); };

    // The pinned navigate hits the bot wall and asks for the proxy.
    const nav = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://oplaytcg.com/login', tabId: a.tabId } });
    assert.strictEqual(nav.ok, false);
    assert.strictEqual(nav.errorCode, 'lifecycle_deadline_exceeded');
    assert.match(String(nav.error), /^Switching the browser proxy did not finish within 40 ms and was given up/);

    // The launch answers AFTER the swap was given up: nothing may be closed now.
    release();
    await sleep(40);
    assert.strictEqual((m as any).live.get(key), liveBefore, 'the context was not replaced');
    assert.deepStrictEqual((await m.tabsFor(key)).map((t) => t.id), idsBefore, 'every tab kept its id');
    for (const p of liveBefore.pages) assert.strictEqual(p.closed, false, 'no tab was closed by the late swap');

    // The pinned tab still works.
    const again = await executeAction(m, { sessionId: key, action: { name: 'navigate', url: 'https://e-tar.lt/', tabId: a.tabId } });
    assert.strictEqual(again.ok, true, String(again.error));
    assert.strictEqual(again.tabId, a.tabId);
  } finally {
    await m.closeAll();
  }
});

test('c8c54edb conductor: a context creation that never settles fails its callers by name and frees the next caller to open a fresh context', async () => {
  const m = newMgr();
  (m as any).lifecycleDeadlineMs = 40;
  const key = 'hung-creation';
  // Every caller for a key joins the one in-flight creation, so that promise
  // is bounded as well — or a hung newContext would hold all of them.
  const realNewContext = fakeBrowser.newContext.bind(fakeBrowser);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let calls = 0;
  let lateContext: FakeContext | null = null;
  fakeBrowser.newContext = async (opts?: any) => {
    calls += 1;
    if (calls === 1) {
      await gate;
      lateContext = new FakeContext();
      return lateContext as any;
    }
    return realNewContext(opts);
  };
  try {
    await assert.rejects(
      m.ensureContext(key),
      (e: unknown) => e instanceof LifecycleDeadlineError
        && /^Opening the browser context did not finish within 40 ms/.test((e as Error).message),
    );
    assert.strictEqual((m as any).live.has(key), false, 'nothing was installed');

    // The next caller is free to open a fresh context.
    const fresh = await m.ensureContext(key);
    assert.ok(fresh);
    assert.strictEqual((m as any).live.get(key), fresh);

    // The hung Chromium call answers late: its context is closed, not installed.
    release();
    await sleep(30);
    const lateCtx = lateContext as FakeContext | null;
    assert.ok(lateCtx, 'the late call did answer');
    assert.strictEqual(lateCtx.closed, true, 'the late context was closed');
    assert.strictEqual((m as any).live.get(key), fresh, 'the late context was not installed over the fresh one');
  } finally {
    fakeBrowser.newContext = realNewContext;
    await m.closeAll();
  }
});

test('async pre-navigation SSRF guard blocks DNS rebinding to private/IMDS IPs and parser differentials', async () => {
  const rebindResolver: DnsResolver = async (host) => {
    if (host === 'rebind-imds.example') return [{ address: '169.254.169.254', family: 4 }];
    if (host === 'rebind-v6.example') return [{ address: '::ffff:127.0.0.1', family: 6 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const m = newMgr({ dnsResolver: rebindResolver });
  try {
    const r1 = await executeAction(m, { sessionId: 'ssrf-dns-1', action: { name: 'navigate', url: 'https://rebind-imds.example/' } });
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.errorCode, 'invalid_request');
    assert.match(String(r1.error), /169\.254\.169\.254/);

    const r2 = await executeAction(m, { sessionId: 'ssrf-dns-1', action: { name: 'navigate', url: 'https://rebind-v6.example/' } });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.errorCode, 'invalid_request');

    const r3 = await executeAction(m, { sessionId: 'ssrf-dns-1', action: { name: 'navigate', url: 'http://127.0.0.1\\@example.com/' } });
    assert.strictEqual(r3.ok, false);
    assert.strictEqual(r3.errorCode, 'invalid_request');

    const rOk = await executeAction(m, { sessionId: 'ssrf-dns-1', action: { name: 'navigate', url: 'https://public.example/' } });
    assert.strictEqual(rOk.ok, true);
  } finally {
    await m.closeAll();
  }
});

test('attachDialogAutoCapture captures and resolves alert/confirm/prompt/beforeunload without hanging', async () => {
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  const fakePage: any = {
    on(ev: string, fn: (...args: any[]) => void) {
      const arr = listeners.get(ev) ?? [];
      arr.push(fn);
      listeners.set(ev, arr);
    },
    off(ev: string, fn: (...args: any[]) => void) {
      const arr = listeners.get(ev) ?? [];
      listeners.set(ev, arr.filter((f) => f !== fn));
    },
  };

  const handle = attachDialogAutoCapture(fakePage);
  // Idempotent on second call
  assert.strictEqual(attachDialogAutoCapture(fakePage), handle);

  const actions: string[] = [];
  const fire = (type: string, message: string, defaultValue = '') => {
    const dlg = {
      type: () => type,
      message: () => message,
      defaultValue: () => defaultValue,
      accept: async (txt?: string) => { actions.push(`accept:${type}:${txt ?? ''}`); },
      dismiss: async () => { actions.push(`dismiss:${type}`); },
    };
    for (const fn of listeners.get('dialog') ?? []) fn(dlg);
  };

  fire('alert', 'Session saved');
  fire('confirm', 'Delete everything?');
  fire('prompt', 'Enter code', '0000');
  fire('beforeunload', 'Leave page?');

  const captured = handle.drain();
  assert.strictEqual(captured.length, 4);
  assert.deepStrictEqual(
    captured.map((d) => [d.type, d.message, d.action]),
    [
      ['alert', 'Session saved', 'dismissed'],
      ['confirm', 'Delete everything?', 'dismissed'],
      ['prompt', 'Enter code', 'dismissed'],
      ['beforeunload', 'Leave page?', 'accepted'],
    ],
  );
  assert.deepStrictEqual(actions, [
    'dismiss:alert',
    'dismiss:confirm',
    'dismiss:prompt',
    'accept:beforeunload:',
  ]);
  assert.strictEqual(handle.drain().length, 0);
  handle.detach();
});

// ── ticket 3676aa63: the `download` action (direct byte fetch, no page JS) ──

class DownloadContext implements PlaywrightContext {
  pages: FakePage[] = [];
  requestCalls: Array<{ url: string; opts?: any }> = [];
  nextStatus = 200;
  nextHeaders: Record<string, string> = {
    'content-type': 'application/pdf',
    'content-disposition': 'attachment; filename="statement.pdf"',
  };
  nextBody: Buffer = Buffer.from('%PDF-1.4 chase statement');
  /** Per-call response queue (redirect chains); falls back to next* when empty. */
  queue: Array<{ status: number; headers: Record<string, string>; body?: Buffer }> = [];
  request = {
    get: async (url: string, opts?: any) => {
      this.requestCalls.push({ url, opts });
      const q = this.queue.shift();
      const status = q ? q.status : this.nextStatus;
      const headers = q ? q.headers : this.nextHeaders;
      const body = q?.body ?? this.nextBody;
      return {
        status: () => status,
        headers: () => headers,
        body: async () => body,
        dispose: async () => {},
      };
    },
  };
  async newPage() { const p = new FakePage(); this.pages.push(p); return p as any; }
  async storageState() { return {}; }
  async close() {}
}

function downloadManager(ctx: DownloadContext) {
  const mod: PlaywrightModule = {
    chromium: { launch: async () => ({ newContext: async () => ctx as any, close: async () => {} }) },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-dl-'));
  return new BrowserContextManager({
    port: 0, secret: 'dl-secret', dataDir: dir, contextsMax: 2, idleMs: 60_000, playwright: mod, dnsResolver: stubPublicDns,
  });
}

test('3676aa63: download action fetches the URL bytes with the context cookie jar (context.request) — page JS never runs', async () => {
  const ctx = new DownloadContext();
  const m = downloadManager(ctx);
  const out = await executeAction(m, {
    sessionId: 'dl-1',
    action: { name: 'download', url: 'https://secure.chase.com/statements/docKey%3Dabc123' },
  });
  assert.strictEqual(out.ok, true, `download failed: ${out.error}`);
  assert.strictEqual(out.downloadBase64, Buffer.from('%PDF-1.4 chase statement').toString('base64'));
  assert.strictEqual(out.downloadBytes, Buffer.from('%PDF-1.4 chase statement').length);
  assert.strictEqual(out.mime, 'application/pdf');
  assert.strictEqual(out.filename, 'statement.pdf', 'Content-Disposition filename wins');
  assert.strictEqual(ctx.requestCalls.length, 1);
  assert.strictEqual(ctx.requestCalls[0].url, 'https://secure.chase.com/statements/docKey%3Dabc123');
  // The download never went through page JavaScript (the Chase Download button
  // throws) — no page may evaluate a script.
  assert.ok(ctx.pages.every((p) => p.evaluates.length === 0), 'no page JS may run for a download');
});

test('3676aa63: download action — filename fallbacks, HTTP failure class, cap, SSRF guard', async () => {
  const ctx = new DownloadContext();
  const m = downloadManager(ctx);

  // No Content-Disposition → the URL's last path segment names the file.
  ctx.nextHeaders = { 'content-type': 'application/pdf; charset=binary' };
  ctx.nextBody = Buffer.from('%PDF-1.4 two');
  const byUrl = await executeAction(m, { sessionId: 'dl-2', action: { name: 'download', url: 'https://example.com/files/statement-2026-11.pdf' } });
  assert.strictEqual(byUrl.ok, true, `download failed: ${byUrl.error}`);
  assert.strictEqual(byUrl.filename, 'statement-2026-11.pdf');
  assert.strictEqual(byUrl.mime, 'application/pdf');

  // RFC 5987 filename* (percent-encoded) wins over filename=.
  ctx.nextHeaders = { 'content-type': 'application/pdf', 'content-disposition': "attachment; filename=\"fallback.pdf\"; filename*=UTF-8''Chase%20Statement%20Nov.pdf" };
  const star = await executeAction(m, { sessionId: 'dl-2', action: { name: 'download', url: 'https://example.com/d/1' } });
  assert.strictEqual(star.filename, 'Chase Statement Nov.pdf');

  // A remote HTTP error is a classified failure (download_failed → 502), not a 200.
  ctx.nextStatus = 403;
  ctx.nextHeaders = { 'content-type': 'text/html' };
  const denied = await executeAction(m, { sessionId: 'dl-2', action: { name: 'download', url: 'https://example.com/forbidden' } });
  assert.strictEqual(denied.ok, false);
  assert.strictEqual(denied.errorCode, 'download_failed');
  assert.strictEqual(statusForResponse(denied), 502);
  ctx.nextStatus = 200;

  // Over the 25MB cap → download_too_large (413), never a 200-dressed failure.
  ctx.nextBody = Buffer.alloc(25 * 1024 * 1024 + 1);
  const big = await executeAction(m, { sessionId: 'dl-2', action: { name: 'download', url: 'https://example.com/huge.bin' } });
  assert.strictEqual(big.ok, false);
  assert.strictEqual(big.errorCode, 'download_too_large');
  assert.strictEqual(statusForResponse(big), 413);

  // Input validation: http(s) only; the SSRF guard blocks internal hosts.
  const nonHttp = await executeAction(m, { sessionId: 'dl-2', action: { name: 'download', url: 'file:///etc/passwd' } });
  assert.strictEqual(nonHttp.ok, false);
  assert.strictEqual(nonHttp.errorCode, 'invalid_request');
  const blocked = await executeAction(m, { sessionId: 'dl-2', action: { name: 'download', url: 'http://localhost:3100/health' } });
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.errorCode, 'invalid_request');
  assert.match(String(blocked.error), /blocked/);
});

test('3676aa63 (review B1): a download redirect is SSRF-checked on EVERY hop — internal target refused, public redirect followed', async () => {
  const ctx = new DownloadContext();
  const m = downloadManager(ctx);

  // A page-supplied URL that 302s to the cloud metadata endpoint must be
  // refused, and the internal hop must never be requested (Playwright's
  // APIRequestContext does not consult the context's route guard).
  ctx.nextStatus = 302;
  ctx.nextHeaders = { location: 'http://169.254.169.254/latest/meta-data/' };
  const ssrf = await executeAction(m, { sessionId: 'dl-redir', action: { name: 'download', url: 'https://example.com/statement' } });
  assert.strictEqual(ssrf.ok, false);
  assert.strictEqual(ssrf.errorCode, 'download_failed');
  assert.match(String(ssrf.error), /redirect blocked/);
  assert.strictEqual(ctx.requestCalls.length, 1, 'the internal redirect target must never be fetched');
  assert.strictEqual(ctx.requestCalls[0].opts?.maxRedirects, 0, 'redirects are never auto-followed');

  // A redirect to a public host is followed manually (re-checked) and returns bytes.
  ctx.queue.push(
    { status: 302, headers: { location: 'https://cdn.example.com/statement-nov.pdf' } },
    { status: 200, headers: { 'content-type': 'application/pdf' }, body: Buffer.from('%PDF-1.4 via redirect') },
  );
  const followed = await executeAction(m, { sessionId: 'dl-redir', action: { name: 'download', url: 'https://example.com/doc' } });
  assert.strictEqual(followed.ok, true, `redirected download failed: ${followed.error}`);
  assert.strictEqual(followed.downloadBase64, Buffer.from('%PDF-1.4 via redirect').toString('base64'));
  assert.strictEqual(followed.filename, 'statement-nov.pdf', 'the final hop names the file');
  assert.strictEqual(ctx.requestCalls[ctx.requestCalls.length - 1].url, 'https://cdn.example.com/statement-nov.pdf');

  // A declared-oversize body is refused on Content-Length before buffering.
  ctx.queue.push({ status: 200, headers: { 'content-type': 'application/pdf', 'content-length': String(25 * 1024 * 1024 + 1) }, body: Buffer.from('%PDF') });
  const declaredBig = await executeAction(m, { sessionId: 'dl-redir', action: { name: 'download', url: 'https://example.com/huge2.pdf' } });
  assert.strictEqual(declaredBig.ok, false);
  assert.strictEqual(declaredBig.errorCode, 'download_too_large');
});
