/**
 * callMcpTool direct-tier routing — issue #85.
 *
 * A scrape_as_markdown empty-body is a DETERMINISTIC content result (PDF /
 * blocked / JS-shell page), not a plumbing failure: the gateway tier hits the
 * same BrightData backend and would return empty too, so callMcpTool must skip
 * it (saves ~30s/attempt and stops the ~820 warns/48h log flood). Transient
 * direct failures (null) must still fall through to the gateway path.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  // `log` is required by utils/log-level's logExternal (object form).
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: { post: (...a: any[]) => mockPost(...a), get: (...a: any[]) => mockGet(...a) },
}));

const mockTryDirect = jest.fn();
const mockDirectAvailable = jest.fn(() => true);
jest.mock('./brightdata-direct', () => ({
  ...jest.requireActual('./brightdata-direct'),
  tryDirectBrightData: (...a: any[]) => mockTryDirect(...a),
  directBrightDataAvailable: () => mockDirectAvailable(),
}));

const mockExtractPdfText = jest.fn();
jest.mock('./pdf-extract', () => ({
  extractPdfText: (...a: any[]) => mockExtractPdfText(...a),
}));

const mockMetric = jest.fn();
jest.mock('./platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockMetric(...a),
  LOOP_METRIC_KINDS: { WEB_FETCH_PATH: 'web_fetch_path' },
}));

// Module marker — without any import/export this file would be a global script
// and its top-level consts would collide with brightdata-direct.test.ts (which
// is also script-style and declares a global `mockPost`): TS2451.
export {};

// The PDF retrieval path is guarded by the shared safe-fetch leaf, which
// RESOLVES the host before fetching. Pin the resolver so these tests stay
// hermetic and instant (a real lookup tells us nothing about the guard). The
// default answer is public; the guard tests below choose their own.
const mockDnsLookupAll = jest.fn();
jest.mock('node:dns', () => ({
  __esModule: true,
  promises: { lookup: (...a: any[]) => mockDnsLookupAll(...a) },
  lookup: jest.fn(),
}));
beforeEach(() => {
  mockDnsLookupAll.mockReset();
  mockDnsLookupAll.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

describe('callMcpTool — direct-tier empty-body routing (#85)', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    mockGet.mockReset();
    mockTryDirect.mockReset();
    mockDirectAvailable.mockReturnValue(true);
    delete process.env.MCP_DIGBY_TOKEN;
  });

  function load() {
    // re-require after env/mocks are set (module reads env at import)
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./mcp-search');
  }

  function loadLogger() {
    // must be required AFTER jest.resetModules() so the assertions see the same
    // mock instance the module under test logs to (a top-level import would be
    // the pre-reset registry instance and capture nothing).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../../utils/logger').default;
  }

  it('scrape_as_markdown empty-body → null WITHOUT touching the gateway', async () => {
    // require the MOCKED module (not requireActual) so instanceof matches the
    // class instance the module under test sees.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DirectEmptyBodyError } = require('./brightdata-direct');
    const logger = loadLogger();
    mockTryDirect.mockRejectedValue(new DirectEmptyBodyError('empty body from BrightData direct'));
    const { callMcpTool } = load();
    // NOTE: not a .pdf URL — PDF targets take the dedicated extraction path (below)
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://example.com/x' });
    expect(out).toBeNull();
    expect(mockPost).not.toHaveBeenCalled(); // gateway never tried
    expect(mockGet).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('skipping gateway'));
  });

  it('transient direct failure (null) → still falls through to the gateway path', async () => {
    const logger = loadLogger();
    mockTryDirect.mockResolvedValue(null);
    const { callMcpTool } = load();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://example.com' });
    // MCP_DIGBY_TOKEN unset → gateway path bails early, but the fallthrough
    // notice proves the routing still reaches the gateway tier for non-
    // deterministic failures (pre-#85 behavior preserved). Family 281d04c2:
    // the notice rides logExternal (object form, logClass:'external') so the
    // hourly sweep reads a designed tier failover, not an internal fault.
    expect(out).toBeNull();
    expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn',
      message: expect.stringContaining('trying the gateway'),
      logClass: 'external',
    }));
  });
});

describe('callMcpTool — PDF target extraction (ticket bf4e0629)', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    mockGet.mockReset();
    mockTryDirect.mockReset();
    mockExtractPdfText.mockReset();
    mockDirectAvailable.mockReturnValue(true);
    delete process.env.MCP_DIGBY_TOKEN;
  });

  function load() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./mcp-search');
  }

  const pdfBytes = () => Buffer.from('%PDF-1.7\nfake pdf body');

  it('.pdf URL → bytes fetched + text extracted; the scrape tier is never touched', async () => {
    mockGet.mockResolvedValue({ data: pdfBytes(), headers: { 'content-type': 'application/pdf' } });
    mockExtractPdfText.mockResolvedValue('Comprehensive rules section 1-1: ...');
    const { callMcpTool } = load();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://en.example.com/pdf/rule_comprehensive.pdf' });
    expect(out).toBe('Comprehensive rules section 1-1: ...');
    expect(mockTryDirect).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockExtractPdfText).toHaveBeenCalledWith(expect.any(Buffer), 'rule_comprehensive.pdf');
  });

  it('scrape body starting %PDF- (no .pdf extension) → re-fetch + extract, never raw bytes', async () => {
    mockTryDirect.mockResolvedValue('%PDF-1.7\n%âã FlateDecode stream h...endstream');
    mockGet.mockResolvedValue({ data: pdfBytes(), headers: { 'content-type': 'application/pdf' } });
    mockExtractPdfText.mockResolvedValue('extracted rulebook text');
    const { callMcpTool } = load();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://example.com/download?id=42' });
    expect(out).toBe('extracted rulebook text');
  });

  it('scrape body is PDF but re-fetch fails → null, NOT the binary garbage', async () => {
    mockTryDirect.mockResolvedValue('%PDF-1.4 binary...');
    mockGet.mockRejectedValue(new Error('fetch refused'));
    const { callMcpTool } = load();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://example.com/doc' });
    expect(out).toBeNull();
  });

  // ticket 3d4a0774: the incident's last log lines were a >20 MiB PDF whose
  // direct fetch failed on maxContentLength (20971520), then the scrape tier
  // returned the raw `%PDF-` body and the code called extractPdfTextFromUrl(url)
  // AGAIN — a second 20 MiB download of a URL that already failed, right at the
  // V8 heap cap. ONE attempt per call is the bound.
  it('3d4a0774: .pdf URL whose direct fetch already failed → scrape body %PDF- does NOT re-fetch a second time', async () => {
    mockGet.mockRejectedValue(new Error('maxContentLength size of 20971520 exceeded'));
    mockTryDirect.mockResolvedValue('%PDF-1.7\n%âã FlateDecode stream h...endstream');
    const { callMcpTool } = load();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://www.canada.ca/content/dam/x/2024publi.pdf' });
    expect(out).toBeNull();
    expect(mockGet).toHaveBeenCalledTimes(1); // no second identical download
  });

  it('.pdf URL that is actually HTML → falls through to the normal scrape', async () => {
    mockGet.mockResolvedValue({ data: Buffer.from('<html>not a pdf</html>'), headers: { 'content-type': 'text/html' } });
    mockTryDirect.mockResolvedValue('# real markdown page');
    const { callMcpTool } = load();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://example.com/fake.pdf' });
    expect(out).toBe('# real markdown page');
    expect(mockExtractPdfText).not.toHaveBeenCalled();
  });

  it('extraction cap: oversized PDF text is truncated with an explicit marker', async () => {
    mockGet.mockResolvedValue({ data: pdfBytes(), headers: { 'content-type': 'application/pdf' } });
    mockExtractPdfText.mockResolvedValue('x'.repeat(120_000));
    const { extractPdfTextFromUrl } = load();
    const out = await extractPdfTextFromUrl('https://example.com/big.pdf');
    expect(out).toContain('[PDF text truncated at');
    expect(out!.length).toBeLessThan(120_000);
  });
});

// ── SERP redirect wrappers at the search_engine chokepoint (2026-09-14) ───────
// Owner: "is our web_pipe broken??" — since ~09-13 BrightData's Google SERP
// returns organic[].link as https://www.google.com/goto?url=<opaque>. Every
// consumer (chat/coding tool result, [Web Search Results], web_pipe, news, kid
// path) reads through callMcpTool('search_engine'), so the unwrap lives here.
describe('callMcpTool — search_engine SERP redirect unwrap (2026-09-14)', () => {
  const GOTO = 'https://www.google.com/goto?url=CAESQ0FVX3lxTE1nVzNtV2hZWDNqZk5oV0dJc3RJM1hLbVo1RDNZ';
  const REAL = 'https://vllm.ai/blog/2026-07-27-k3';
  const SERP = JSON.stringify({ organic: [{ link: GOTO, display_link: 'vllm.ai', title: 'K3 on vLLM' }, { link: 'https://plain.example/p', title: 'Plain' }] });

  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    mockGet.mockReset();
    mockTryDirect.mockReset();
    mockDirectAvailable.mockReturnValue(true);
    delete process.env.MCP_DIGBY_TOKEN;
  });

  function load() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./mcp-search');
  }

  it('the SERP the model reads carries the REAL URL, not the goto wrapper', async () => {
    mockTryDirect.mockResolvedValue(SERP);
    mockGet.mockResolvedValue({ status: 302, headers: { location: REAL }, data: '' });
    const { callMcpTool } = load();
    const out = await callMcpTool('search_engine', { query: 'kimi k3', engine: 'google' });
    const parsed = JSON.parse(out);
    expect(parsed.organic[0]).toMatchObject({ link: REAL, display_link: 'vllm.ai', title: 'K3 on vLLM' });
    expect(parsed.organic[1].link).toBe('https://plain.example/p');
    expect(out).not.toContain('google.com/goto');
    expect(mockGet).toHaveBeenCalledWith(GOTO, expect.objectContaining({ maxRedirects: 0 }));
  });

  it('searchWithBrightData ([Web Search Results] block) cites the real URL too', async () => {
    mockTryDirect.mockResolvedValue(SERP);
    mockGet.mockResolvedValue({ status: 302, headers: { location: REAL }, data: '' });
    const { searchWithBrightData } = load();
    const block = await searchWithBrightData('kimi k3 vllm blog');
    expect(block).toContain('[Web Search Results]');
    expect(block).toContain(REAL);
    expect(block).not.toContain('google.com/goto');
  });

  it('a wrapper-free SERP passes through byte-identical with no hop request', async () => {
    const clean = JSON.stringify({ organic: [{ link: REAL, title: 'x' }] });
    mockTryDirect.mockResolvedValue(clean);
    const { callMcpTool } = load();
    expect(await callMcpTool('search_engine', { query: 'q' })).toBe(clean);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('a null search result (both tiers down) stays null', async () => {
    mockTryDirect.mockResolvedValue(null);
    const { callMcpTool } = load();
    expect(await callMcpTool('search_engine', { query: 'q' })).toBeNull();
  });
});

// ── Hedged gateway (autonomy loop #7, 2026-09-19): the direct tier timed out 67×
//    in 4 h (45–60 s each) before falling back; the gateway now starts in
//    parallel once the direct call is slow, and the first useful answer wins. ──
describe('routeMcpTool — hedged gateway', () => {
  const { Readable } = require('stream') as typeof import('stream');
  const sseStream = (text: string) => Readable.from([`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } })}\n\n`]);
  const flush = () => new Promise((r) => setTimeout(r, 5));

  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset(); mockGet.mockReset(); mockTryDirect.mockReset(); mockMetric.mockReset();
    mockDirectAvailable.mockReturnValue(true);
    delete process.env.MCP_DIGBY_TOKEN;
    delete process.env.WEB_HEDGE_DISABLED;
    delete process.env.WEB_HEDGE_MS;
  });
  function load() { return require('./mcp-search'); }

  it('a fast direct answer wins outright — the gateway is never called', async () => {
    process.env.WEB_HEDGE_MS = '50';
    mockTryDirect.mockResolvedValue('DIRECT');
    const { callMcpTool, webHedgeMs } = load();
    expect(webHedgeMs('search_engine')).toBe(50);
    expect(webHedgeMs('scrape_batch')).toBe(0); // batches never hedge
    expect(await callMcpTool('scrape_as_markdown', { url: 'https://example.com/a' })).toBe('DIRECT');
    expect(mockPost).not.toHaveBeenCalled();
    await flush();
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ kind: 'web_fetch_path', meta: expect.objectContaining({ tool: 'scrape_as_markdown', winner: 'direct', hedged: false, directOutcome: 'ok' }) }));
  });

  it('a slow direct call races a hedged gateway call and the gateway answer ships first', async () => {
    process.env.MCP_DIGBY_TOKEN = 'tok';
    process.env.WEB_HEDGE_MS = '10';
    mockTryDirect.mockImplementation(() => new Promise((res) => setTimeout(() => res('DIRECT-LATE'), 400)));
    mockGet.mockResolvedValue({ status: 200, data: 'ok' }); // gateway health probe
    mockPost.mockResolvedValue({ headers: { 'content-type': 'text/event-stream' }, data: sseStream('GATEWAY') });
    const { callMcpTool } = load();
    const t0 = Date.now();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://example.com/slow' });
    expect(out).toBe('GATEWAY');
    expect(Date.now() - t0).toBeLessThan(350); // did not wait for the slow direct call
    expect(mockPost).toHaveBeenCalledTimes(1);
    await flush();
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ winner: 'gateway', hedged: true, directOutcome: 'pending' }) }));
  });

  it('the hedged gateway comes back empty first → the direct answer still ships (hedged, winner direct)', async () => {
    process.env.WEB_HEDGE_MS = '10'; // MCP_DIGBY_TOKEN unset → the gateway tier answers null at once
    const directSerp = JSON.stringify({ organic: [{ link: 'https://direct.example/a' }] });
    mockTryDirect.mockImplementation(() => new Promise((res) => setTimeout(() => res(directSerp), 80)));
    const { callMcpTool } = load();
    expect(await callMcpTool('search_engine', { query: 'q' })).toBe(directSerp);
    await flush();
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ tool: 'search_engine', winner: 'direct', hedged: true, directOutcome: 'ok' }) }));
  });

  it('kill switch WEB_HEDGE_DISABLED=1 → the sequential order: direct empty, then the gateway', async () => {
    process.env.WEB_HEDGE_DISABLED = '1';
    mockTryDirect.mockResolvedValue(null);
    const { callMcpTool, webHedgeMs } = load();
    expect(webHedgeMs('search_engine')).toBe(0);
    const logger = require('../../utils/logger').default;
    expect(await callMcpTool('search_engine', { query: 'q' })).toBeNull();
    expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn',
      message: expect.stringMatching(/DIRECT search_engine returned nothing after \d+ ms \(unknown\) — trying the gateway/),
      logClass: 'external',
    }));
    await flush();
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ winner: 'none', hedged: false, directOutcome: 'empty', directClass: 'unknown', hedgeMs: 0, adaptive: false }) }));
  });
});

// ── c58d3cdd (2026-11-09): the SCRAPE hedge trigger is 6 s, search stays 12 s ──
// Derived from the 3 h window ending 21:00:12Z: every >20 s row was a hedged
// scrape the DIRECT tier won late (20980, 30386 ms) while the gateway, when it
// did run, answered ~7.4 s after starting. Asking it 6 s earlier moves that
// answer ahead of the direct call without discarding any result.
describe('webHedgeMs — scrape trigger (ticket c58d3cdd)', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset(); mockGet.mockReset(); mockTryDirect.mockReset(); mockMetric.mockReset();
    mockDirectAvailable.mockReturnValue(true);
    delete process.env.MCP_DIGBY_TOKEN;
    delete process.env.WEB_HEDGE_DISABLED;
    delete process.env.WEB_HEDGE_MS;
  });
  const load = () => require('./mcp-search') as typeof import('./mcp-search');

  it('scrape hedges at 3.5 s, search keeps 12 s, scrape_batch never hedges', () => {
    const { webHedgeMs, WEB_HEDGE_SCRAPE_DEFAULT_MS, WEB_HEDGE_DEFAULT_MS } = load();
    expect(WEB_HEDGE_SCRAPE_DEFAULT_MS).toBe(3_500);
    expect(WEB_HEDGE_DEFAULT_MS).toBe(12_000);
    expect(webHedgeMs('scrape_as_markdown')).toBe(3_500);
    expect(webHedgeMs('search_engine')).toBe(12_000);
    expect(webHedgeMs('scrape_batch')).toBe(0);
  });

  it('WEB_HEDGE_MS still overrides BOTH triggers (an operator flattens it to one knob)', () => {
    process.env.WEB_HEDGE_MS = '1500';
    const { webHedgeMs } = load();
    expect(webHedgeMs('scrape_as_markdown')).toBe(1500);
    expect(webHedgeMs('search_engine')).toBe(1500);
  });

  it('WEB_HEDGE_DISABLED=1 still zeroes the scrape trigger', () => {
    process.env.WEB_HEDGE_DISABLED = '1';
    const { webHedgeMs } = load();
    expect(webHedgeMs('scrape_as_markdown')).toBe(0);
    expect(webHedgeMs('search_engine')).toBe(0);
  });

  it('the 6 s trigger is NON-LOSSY: a direct scrape that beats it still wins, gateway never called', async () => {
    const { Readable } = require('stream') as typeof import('stream');
    const sse = (t: string) => Readable.from([`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: t }] } })}\n\n`]);
    mockDirectAvailable.mockReturnValue(true);
    mockTryDirect.mockResolvedValue('DIRECT'); // settles immediately — inside the 6 s window
    const { callMcpTool } = load();
    expect(await callMcpTool('scrape_as_markdown', { url: 'https://example.com/fast' })).toBe('DIRECT');
    expect(mockPost).not.toHaveBeenCalled(); // the gateway was never started
    expect(mockGet).not.toHaveBeenCalled();
    void sse; // helper kept for symmetry with the neighbouring describe blocks
  });
});

// ── PE-06 (2026-09-28): adaptive hedge for the DIRECT search tier + miss-class telemetry ──
describe('routeMcpTool — adaptive hedge (backlog audit PE-06)', () => {
  const { Readable } = require('stream') as typeof import('stream');
  const sseStream = (text: string) => Readable.from([`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } })}\n\n`]);
  const flush = (ms = 5) => new Promise((r) => setTimeout(r, ms));

  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset(); mockGet.mockReset(); mockTryDirect.mockReset(); mockMetric.mockReset();
    mockDirectAvailable.mockReturnValue(true);
    delete process.env.MCP_DIGBY_TOKEN;
    delete process.env.WEB_HEDGE_DISABLED;
    delete process.env.WEB_HEDGE_MS;
    delete process.env.WEB_DIRECT_ADAPTIVE_MISS_RATE;
    delete process.env.WEB_DIRECT_ADAPTIVE_MIN_SAMPLES;
    delete process.env.WEB_DIRECT_ADAPTIVE_WINDOW;
    delete process.env.WEB_DIRECT_ADAPTIVE_HEDGE_MS;
  });
  function load() { return require('./mcp-search'); }
  /** A direct miss whose class the tier reports through onMiss (the 4th arg). */
  const directMissAfter = (ms: number, cls = 'serp_captcha') => (_t: string, _a: any, _ms: any, opts: any) =>
    new Promise((res) => setTimeout(() => { opts?.onMiss?.({ class: cls }); res(null); }, ms));

  it('adaptiveHedgePlan: base hedge until the window holds ≥ min samples AND the miss rate exceeds the bar; then the adaptive trigger; never for scrape', () => {
    process.env.WEB_DIRECT_ADAPTIVE_MIN_SAMPLES = '4';
    const { adaptiveHedgePlan, noteDirectOutcome, directMissRate, WEB_HEDGE_DEFAULT_MS } = load();
    expect(adaptiveHedgePlan('search_engine', WEB_HEDGE_DEFAULT_MS)).toEqual({ hedgeMs: WEB_HEDGE_DEFAULT_MS, adaptive: false, missRate: 0, n: 0 });
    noteDirectOutcome('search_engine', true); noteDirectOutcome('search_engine', true); noteDirectOutcome('search_engine', false);
    expect(adaptiveHedgePlan('search_engine', WEB_HEDGE_DEFAULT_MS).adaptive).toBe(false); // n=3 < 4
    noteDirectOutcome('search_engine', false);
    expect(directMissRate('search_engine')).toEqual({ rate: 0.5, n: 4 });
    expect(adaptiveHedgePlan('search_engine', WEB_HEDGE_DEFAULT_MS)).toEqual({ hedgeMs: 0, adaptive: true, missRate: 0.5, n: 4 });
    // scrape_as_markdown hedges but never adapts; a disabled base hedge disables the adaptive one too
    noteDirectOutcome('scrape_as_markdown', true); noteDirectOutcome('scrape_as_markdown', true); noteDirectOutcome('scrape_as_markdown', true); noteDirectOutcome('scrape_as_markdown', true);
    expect(adaptiveHedgePlan('scrape_as_markdown', WEB_HEDGE_DEFAULT_MS).adaptive).toBe(false);
    expect(adaptiveHedgePlan('search_engine', 0)).toEqual({ hedgeMs: 0, adaptive: false, missRate: 0.5, n: 4 });
    // the rate falls under the bar → back to the base trigger
    for (let i = 0; i < 8; i++) noteDirectOutcome('search_engine', false);
    expect(adaptiveHedgePlan('search_engine', WEB_HEDGE_DEFAULT_MS).adaptive).toBe(false);
  });

  it('the window is bounded (WEB_DIRECT_ADAPTIVE_WINDOW) and the adaptive trigger honours WEB_DIRECT_ADAPTIVE_HEDGE_MS (capped at the base)', () => {
    process.env.WEB_DIRECT_ADAPTIVE_WINDOW = '5';
    process.env.WEB_DIRECT_ADAPTIVE_MIN_SAMPLES = '5';
    process.env.WEB_DIRECT_ADAPTIVE_HEDGE_MS = '3000';
    const { adaptiveHedgePlan, noteDirectOutcome, directMissRate } = load();
    for (let i = 0; i < 20; i++) noteDirectOutcome('search_engine', true);
    for (let i = 0; i < 3; i++) noteDirectOutcome('search_engine', false);
    expect(directMissRate('search_engine')).toEqual({ rate: 0.4, n: 5 }); // only the last 5 count
    expect(adaptiveHedgePlan('search_engine', 12_000)).toEqual({ hedgeMs: 3000, adaptive: true, missRate: 0.4, n: 5 });
    expect(adaptiveHedgePlan('search_engine', 1000).hedgeMs).toBe(1000);
  });

  it('a direct miss records its class + the hedge plan on the web_fetch_path row, and the miss feeds the window', async () => {
    process.env.WEB_HEDGE_MS = '200';
    mockTryDirect.mockImplementation(directMissAfter(5, 'serp_consent'));
    const { callMcpTool, directMissRate } = load();
    expect(await callMcpTool('search_engine', { query: 'q' })).toBeNull(); // no gateway token → null
    await flush();
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ kind: 'web_fetch_path', meta: expect.objectContaining({ tool: 'search_engine', winner: 'none', hedged: false, directOutcome: 'empty', directClass: 'serp_consent', hedgeMs: 200, adaptive: false, directMissRate: 0, directWindow: 0 }) }));
    expect(directMissRate('search_engine')).toEqual({ rate: 1, n: 1 });
    const logger = require('../../utils/logger').default;
    expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn',
      message: expect.stringMatching(/DIRECT search_engine returned nothing after \d+ ms \(serp_consent\) — trying the gateway/),
      logClass: 'external',
    }));
  });

  it('once the miss rate crosses the bar the gateway starts AT ONCE and answers while the direct call is still failing (p95 wait drops)', async () => {
    process.env.MCP_DIGBY_TOKEN = 'tok';
    process.env.WEB_DIRECT_ADAPTIVE_MIN_SAMPLES = '3';
    const { callMcpTool, noteDirectOutcome } = load();
    for (let i = 0; i < 3; i++) noteDirectOutcome('search_engine', true);
    mockTryDirect.mockImplementation(directMissAfter(300, 'timeout'));
    mockGet.mockResolvedValue({ status: 200, data: 'ok' }); // gateway health probe
    mockPost.mockResolvedValue({ headers: { 'content-type': 'text/event-stream' }, data: sseStream('{"organic":[{"link":"https://g"}]}') });
    const t0 = Date.now();
    const out = await callMcpTool('search_engine', { query: 'q' });
    expect(out).toContain('"organic"');
    expect(Date.now() - t0).toBeLessThan(250); // did not wait for the 300 ms direct miss (nor a 12 s hedge)
    expect(mockPost).toHaveBeenCalledTimes(1);
    await flush();
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ tool: 'search_engine', winner: 'gateway', hedged: true, directOutcome: 'pending', hedgeMs: 0, adaptive: true, directMissRate: 1, directWindow: 3 }) }));
    // the late row lands when the direct call settles, naming its class
    await flush(350);
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ tool: 'search_engine', phase: 'direct_settled', directLate: 'empty', directClass: 'timeout', adaptive: true }) }));
    const logger = require('../../utils/logger').default;
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('adaptive hedge ON for search_engine'));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('returned nothing')); // the hedged miss is info, not warn
    // Family 281d04c2: the hedged miss must not be tagged EXTERNAL either — it
    // stays an info row (no sweep surface at all), so a refactor that turned the
    // hedged path into a logExternal call would change the telemetry contract.
    expect(logger.log).not.toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('returned nothing'),
    }));
  });

  it('in adaptive mode a fast direct answer still wins the race (the gateway call is simply dropped) and counts as a hit', async () => {
    process.env.MCP_DIGBY_TOKEN = 'tok';
    process.env.WEB_DIRECT_ADAPTIVE_MIN_SAMPLES = '2';
    const { callMcpTool, noteDirectOutcome, directMissRate } = load();
    noteDirectOutcome('search_engine', true); noteDirectOutcome('search_engine', true);
    const directSerp = JSON.stringify({ organic: [{ link: 'https://direct.example/fast' }] });
    mockTryDirect.mockImplementation(() => new Promise((res) => setTimeout(() => res(directSerp), 10)));
    mockGet.mockResolvedValue({ status: 200, data: 'ok' });
    mockPost.mockImplementation(() => new Promise((res) => setTimeout(() => res({ headers: { 'content-type': 'text/event-stream' }, data: sseStream('GATEWAY') }), 400)));
    expect(await callMcpTool('search_engine', { query: 'q' })).toBe(directSerp);
    await flush();
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ winner: 'direct', hedged: true, directOutcome: 'ok', adaptive: true }) }));
    expect(directMissRate('search_engine')).toEqual({ rate: 2 / 3, n: 3 });
  });

  it('treats linkless non-JSON plain-text/HTML direct SERP bodies as direct-tier misses and fails over to gateway immediately', async () => {
    process.env.MCP_DIGBY_TOKEN = 'tok';
    const { callMcpTool, isUnusableDirectSerpText } = load();
    expect(isUnusableDirectSerpText('Temporarily unable to complete your search request.')).toBe(true);
    expect(isUnusableDirectSerpText('[BrightData] service unavailable')).toBe(true);
    expect(isUnusableDirectSerpText('{broken non-json notice without urls')).toBe(true);
    expect(isUnusableDirectSerpText('<!DOCTYPE html><html><body>Access denied</body></html>')).toBe(true);
    expect(isUnusableDirectSerpText('   ')).toBe(true);
    expect(isUnusableDirectSerpText('{"organic":[{"link":"https://example.test/ok"}]}')).toBe(false);
    expect(isUnusableDirectSerpText('Result: https://example.test/ok')).toBe(false);

    mockTryDirect.mockResolvedValue('Temporarily unable to complete your search request.');
    mockGet.mockResolvedValue({ status: 200, data: 'ok' });
    const gwSerp = '{"organic":[{"link":"https://gw-fallback.example/a","title":"OK"}]}';
    mockPost.mockResolvedValue({ headers: { 'content-type': 'text/event-stream' }, data: sseStream(gwSerp) });
    const out = await callMcpTool('search_engine', { query: 'q' });
    expect(out).toBe(gwSerp);
    expect(mockPost).toHaveBeenCalledTimes(1);
    await flush();
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({
      meta: expect.objectContaining({ tool: 'search_engine', winner: 'gateway', directOutcome: 'empty', directClass: 'unusable_serp_text' }),
    }));
  });

  it('a deterministic empty (scrape) never feeds the window', async () => {
    const { DirectEmptyBodyError } = require('./brightdata-direct');
    mockTryDirect.mockRejectedValue(new DirectEmptyBodyError('empty body from BrightData direct'));
    const { callMcpTool, directMissRate } = load();
    expect(await callMcpTool('scrape_as_markdown', { url: 'https://example.com/a' })).toBeNull();
    await flush();
    expect(directMissRate('scrape_as_markdown')).toEqual({ rate: 0, n: 0 });
  });

  // ── RUNG ATTRIBUTION ON THE ROW (ticket c58d3cdd, 2026-11-09) ─────────────
  // `directClass` alone could not distinguish "google timed out at rung 0" from
  // "google answered empty and the bing rung hung". The row now carries the rung
  // sequence, so the outcome read is answerable from telemetry instead of by
  // inference from `hedged` (which is present on ANY direct leg past the hedge).
  it('a ladder miss puts the rung sequence + failover origin on the row', async () => {
    process.env.WEB_HEDGE_MS = '200';
    mockTryDirect.mockImplementation((_t: string, _a: any, _ms: any, opts: any) =>
      new Promise((res) => setTimeout(() => {
        opts?.onMiss?.({
          class: 'timeout',
          failoverFrom: 'google',
          rungs: [
            { engine: 'google', class: 'empty_body', ms: 140 },
            { engine: 'bing', class: 'timeout', ms: 30_100 },
          ],
        });
        res(null);
      }, 5)));
    const { callMcpTool } = load();
    expect(await callMcpTool('search_engine', { query: 'q' })).toBeNull();
    await flush();
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'web_fetch_path',
      meta: expect.objectContaining({
        tool: 'search_engine',
        directClass: 'timeout',          // the LAST rung, unchanged contract
        directFailoverFrom: 'google',    // NEW: the ladder DID fail over
        directRungCount: 2,              // NEW
        directRungs: [
          'google:empty_body:140ms',     // NEW: the fast rung that triggered it
          'bing:timeout:30100ms',        // NEW: the rung that actually hung
        ],
      }),
    }));
  });

  it('a single-rung miss (no failover) still reports it as ONE rung, so it is never read as a hung second rung', async () => {
    process.env.WEB_HEDGE_MS = '200';
    mockTryDirect.mockImplementation((_t: string, _a: any, _ms: any, opts: any) =>
      new Promise((res) => setTimeout(() => {
        opts?.onMiss?.({ class: 'timeout', rungs: [{ engine: 'google', class: 'timeout', ms: 30_050 }] });
        res(null);
      }, 5)));
    const { callMcpTool } = load();
    expect(await callMcpTool('search_engine', { query: 'q' })).toBeNull();
    await flush();
    const row = mockMetric.mock.calls.map((c) => c[0]).find((m) => m?.meta?.directClass === 'timeout');
    expect(row.meta.directRungCount).toBe(1);
    expect(row.meta.directRungs).toEqual(['google:timeout:30050ms']);
    expect(row.meta.directFailoverFrom).toBeUndefined(); // no ladder escalation happened
  });

  it('a non-ladder tool keeps its row shape — no rung fields are invented', async () => {
    process.env.WEB_HEDGE_MS = '200';
    mockTryDirect.mockImplementation((_t: string, _a: any, _ms: any, opts: any) =>
      new Promise((res) => setTimeout(() => { opts?.onMiss?.({ class: 'serp_consent' }); res(null); }, 5)));
    const { callMcpTool } = load();
    expect(await callMcpTool('scrape_as_markdown', { url: 'https://example.com' })).toBeNull();
    await flush();
    const row = mockMetric.mock.calls.map((c) => c[0]).find((m) => m?.meta?.tool === 'scrape_as_markdown');
    expect(row.meta.directClass).toBe('serp_consent');
    expect(row.meta.directRungs).toBeUndefined();
    expect(row.meta.directFailoverFrom).toBeUndefined();
  });
});

describe('unfetchable target (loop #19): the model gets the reason + sandbox alternative, the gateway is never tried', () => {
  it('callMcpTool(scrape_as_markdown) returns the guidance text and records directOutcome unfetchable', async () => {
    const { DirectUnfetchableTargetError } = require('./brightdata-direct');
    mockPost.mockClear(); mockMetric.mockClear();
    mockDirectAvailable.mockReturnValue(true);
    mockTryDirect.mockRejectedValue(new DirectUnfetchableTargetError('http://203.0.113.18:4000/v1/models', 'raw IP address host 203.0.113.18'));
    const { callMcpTool } = require('./mcp-search');
    const out = await callMcpTool('scrape_as_markdown', { url: 'http://203.0.113.18:4000/v1/models' });
    expect(String(out)).toContain('[unfetchable target] The cloud fetcher cannot reach http://203.0.113.18:4000/v1/models: raw IP address host');
    expect(String(out)).toContain('run_command: curl');
    expect(mockPost).not.toHaveBeenCalled(); // no gateway tier call
    await new Promise((r) => setTimeout(r, 20));
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ kind: 'web_fetch_path', meta: expect.objectContaining({ tool: 'scrape_as_markdown', directOutcome: 'unfetchable', reason: 'raw IP address host 203.0.113.18' }) }));
  });
});

// ── c58d3cdd (2026-11-10): the HARD WALL bounds the CALL, not either leg ──
// Measured why a trigger cannot work: a hedged scrape owns two independent
// budgets — direct 60 s × 1.5 = 90 s, gateway 30 s × 2 attempts ≈ 62 s — so
// the 12 s→6 s trigger change bought ≤6 s of a ~90 s wait. Post-deploy, 4 of
// 15 hedged scrape calls exceeded 20 s in 7 minutes (81421, 91137, 58315,
// 34672 ms); the two worst carry directMs:60008/directClass:"timeout".
describe('webHedgeWallMs — hard wall for a hedged call (ticket c58d3cdd)', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset(); mockGet.mockReset(); mockTryDirect.mockReset(); mockMetric.mockReset();
    mockDirectAvailable.mockReturnValue(true);
    delete process.env.MCP_DIGBY_TOKEN;
    delete process.env.WEB_HEDGE_DISABLED;
    delete process.env.WEB_HEDGE_MS;
    delete process.env.WEB_HEDGE_WALL_MS;
  });
  const load = () => require('./mcp-search') as typeof import('./mcp-search');

  it('defaults to 12 s for interactive scrapes and 18 s for search; batches are never walled', () => {
    const { webHedgeWallMs, WEB_HEDGE_WALL_DEFAULT_MS, WEB_HEDGE_SCRAPE_WALL_DEFAULT_MS } = load();
    expect(WEB_HEDGE_WALL_DEFAULT_MS).toBe(18_000);
    expect(WEB_HEDGE_SCRAPE_WALL_DEFAULT_MS).toBe(12_000);
    expect(webHedgeWallMs('scrape_as_markdown')).toBe(12_000);
    expect(webHedgeWallMs('search_engine')).toBe(18_000);
    expect(webHedgeWallMs('scrape_batch')).toBe(0);
  });

  it('WEB_HEDGE_WALL_MS=0 is the kill switch; an explicit value tunes it', () => {
    process.env.WEB_HEDGE_WALL_MS = '0';
    expect(load().webHedgeWallMs('scrape_as_markdown')).toBe(0);
    jest.resetModules();
    process.env.WEB_HEDGE_WALL_MS = '5000';
    expect(load().webHedgeWallMs('scrape_as_markdown')).toBe(5000);
  });

  it('WEB_HEDGE_DISABLED=1 also disables the wall (one kill switch for the whole hedge)', () => {
    process.env.WEB_HEDGE_DISABLED = '1';
    expect(load().webHedgeWallMs('scrape_as_markdown')).toBe(0);
  });

  it('neither tier answers in time → the wall returns the degraded null contract and records directOutcome wall_timeout', async () => {
    process.env.WEB_HEDGE_MS = '10';
    process.env.WEB_HEDGE_WALL_MS = '80';
    mockDirectAvailable.mockReturnValue(true);
    // Both tiers stall well past the wall.
    mockTryDirect.mockImplementation(() => new Promise((res) => setTimeout(() => res('DIRECT-TOO-LATE'), 5000)));
    mockGet.mockResolvedValue({ status: 200, data: 'ok' });
    mockPost.mockImplementation(() => new Promise((res) => setTimeout(() => res({ headers: { 'content-type': 'text/event-stream' }, data: require('stream').Readable.from(['']) }), 5000)));
    const { callMcpTool } = load();
    const t0 = Date.now();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://example.com/stall' });
    const elapsed = Date.now() - t0;
    expect(out).toBeNull(); // the degraded contract, not a hang
    expect(elapsed).toBeLessThan(1200); // bounded by the wall, not by either leg
    await new Promise((r) => setTimeout(r, 20));
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'web_fetch_path',
      meta: expect.objectContaining({ tool: 'scrape_as_markdown', hedged: true, winner: 'none', directOutcome: 'wall_timeout', wallMs: 80 }),
    }));
  });

  it('the gateway-empty-first path is ALSO walled — an unbounded await on direct is what produces the 60-90 s tail', async () => {
    process.env.WEB_HEDGE_MS = '10';
    process.env.WEB_HEDGE_WALL_MS = '80';
    // MCP_DIGBY_TOKEN unset → the gateway tier answers null at once, so the code
    // reaches the "gateway came back empty, direct is the last hope" branch.
    mockTryDirect.mockImplementation(() => new Promise((res) => setTimeout(() => res('DIRECT-TOO-LATE'), 5000)));
    const { callMcpTool } = load();
    const t0 = Date.now();
    const out = await callMcpTool('search_engine', { query: 'q' });
    const elapsed = Date.now() - t0;
    expect(out).toBeNull();
    expect(elapsed).toBeLessThan(1200);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({
      meta: expect.objectContaining({ tool: 'search_engine', hedged: true, directOutcome: 'wall_timeout', wallMs: 80 }),
    }));
  });

  // ── The SEQUENTIAL fast-miss path (2026-11-10, ticket c58d3cdd) ──────────
  // Production proved the DOMINANT >20 s class was never the hedged race: the
  // direct tier answered nothing BEFORE the trigger fired, so no wall was
  // armed and the branch awaited gateway() unbounded. Rows at 62_475 ms and
  // 56_703 ms both carry hedged:false, winner:"gateway", directMs:~7_200 on
  // search_engine — whose gateway budget is 90 s × 4 attempts (:1144 / :994).
  it('the SEQUENTIAL fast-miss is walled too — direct empties before the trigger, gateway stalls (the 62 s row)', async () => {
    process.env.MCP_DIGBY_TOKEN = 'tok';
    process.env.WEB_HEDGE_MS = '5000'; // trigger far out: direct settles FIRST → sequential
    process.env.WEB_HEDGE_WALL_MS = '80';
    mockTryDirect.mockResolvedValue(null); // fast miss, well before the 5 s trigger
    mockGet.mockResolvedValue({ status: 200, data: 'ok' }); // gateway health probe
    mockPost.mockImplementation(() => new Promise((res) => setTimeout(
      () => res({ headers: { 'content-type': 'text/event-stream' }, data: require('stream').Readable.from(['']) }), 5000)));
    const { callMcpTool } = load();
    const t0 = Date.now();
    const out = await callMcpTool('search_engine', { query: 'q' });
    const elapsed = Date.now() - t0;
    expect(out).toBeNull(); // degraded contract, NOT a 60-90 s wait
    expect(elapsed).toBeLessThan(1200); // bounded by the wall, not the 90 s × 4 budget
    await new Promise((r) => setTimeout(r, 20));
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'web_fetch_path',
      meta: expect.objectContaining({
        tool: 'search_engine', hedged: false, winner: 'none',
        directOutcome: 'wall_timeout', wallMs: 80,
      }),
    }));
  });

  it('the sequential path still SERVES a gateway answer that beats the wall', async () => {
    process.env.MCP_DIGBY_TOKEN = 'tok';
    process.env.WEB_HEDGE_MS = '5000';
    process.env.WEB_HEDGE_WALL_MS = '2000'; // generous: the gateway answers inside it
    mockTryDirect.mockResolvedValue(null);
    mockGet.mockResolvedValue({ status: 200, data: 'ok' });
    mockPost.mockResolvedValue({
      headers: { 'content-type': 'text/event-stream' },
      data: require('stream').Readable.from([
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"organic":[{"link":"https://example.test/gateway-ok"}]}' }] } })}\n\n`,
      ]),
    });
    const { callMcpTool } = load();
    expect(await callMcpTool('search_engine', { query: 'q' })).toBeTruthy();
  });

  it('a fast answer still wins inside the wall — the wall never truncates a served call', async () => {
    process.env.WEB_HEDGE_MS = '10';
    process.env.WEB_HEDGE_WALL_MS = '5000';
    mockDirectAvailable.mockReturnValue(true);
    mockTryDirect.mockImplementation(() => new Promise((res) => setTimeout(() => res('DIRECT'), 30)));
    const { callMcpTool } = load();
    expect(await callMcpTool('scrape_as_markdown', { url: 'https://example.com/ok' })).toBe('DIRECT');
  });

  it('first gateway call skips blocking cold-start /health GET when gateway is healthy', async () => {
    const prevUrl = process.env.MCP_DIGBY_URL;
    process.env.MCP_DIGBY_TOKEN = 'tok';
    process.env.MCP_DIGBY_URL = 'http://brightdata-mcp:8000/mcp';
    try {
      mockDirectAvailable.mockReturnValue(false);
      const sse = require('stream').Readable.from([
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '# Page' }] } })}\n\n`,
      ]);
      mockPost.mockResolvedValue({ headers: { 'content-type': 'text/event-stream' }, data: sse });
      const { callMcpTool } = load();
      const out = await callMcpTool('scrape_as_markdown', { url: 'https://example.com/cold' });
      expect(out).toBe('# Page');
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockPost).toHaveBeenCalledTimes(1);
    } finally {
      if (prevUrl === undefined) delete process.env.MCP_DIGBY_URL;
      else process.env.MCP_DIGBY_URL = prevUrl;
    }
  });

  it('scrape_batch enforces a bounded wall timeout (webScrapeBatchWallMs) so stalled batches never hang unbounded', async () => {
    process.env.WEB_HEDGE_WALL_MS = '80';
    mockDirectAvailable.mockReturnValue(true);
    mockTryDirect.mockImplementation(() => new Promise((res) => setTimeout(() => res('LATE-BATCH'), 5_000)));
    const { callMcpTool, webScrapeBatchWallMs } = load();
    expect(webScrapeBatchWallMs()).toBe(80);
    const t0 = Date.now();
    const out = await callMcpTool('scrape_batch', { urls: ['https://example.com/a', 'https://example.com/b'] });
    expect(out).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_200);
  });

  it('REDDIT (review r2-B1): the gateway leg never races the slow reddit reader — no second BrightData call, the reader\'s answer ships even past the hedge trigger', async () => {
    // FAIL-FIRST PIN. At repair head e08c21c the 45 s WALL override did not
    // touch the hedge TRIGGER (webHedgeMs → 6 s for scrapes): at t=6s the
    // gateway leg joined the race and — being the OLD path (data_format:
    // markdown, measured 123-char shell for reddit, ~7.4 s) — won reddit
    // scrapes while the raw reader was still fetching, and burned a second
    // BrightData call on every slow reddit scrape. The reader owns reddit:
    // suppress the gateway leg entirely for reddit URLs.
    process.env.MCP_DIGBY_TOKEN = 'tok'; // the gateway tier is armed...
    process.env.WEB_HEDGE_MS = '10';     // ...and the trigger fires early
    mockGet.mockResolvedValue({ status: 200, data: 'ok' }); // gateway health probe
    const sse = require('stream').Readable.from([`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'GATEWAY-SHELL' }] } })}\n\n`]);
    mockPost.mockResolvedValue({ headers: { 'content-type': 'text/event-stream' }, data: sse });
    mockTryDirect.mockImplementation(() => new Promise((res) => setTimeout(() => res('DIRECT-READER'), 80))); // slower than the trigger
    const { callMcpTool } = load();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://www.reddit.com/r/MachineLearning/' });
    expect(out).toBe('DIRECT-READER');            // the reader's answer ships
    expect(mockPost).not.toHaveBeenCalled();      // NO gateway call was made
  });
});

// ── The untrusted PDF fetch is GUARDED ────────────────────────────────────────
// `extractPdfTextFromUrl` used to be a bare `axios.get(url)` (any scheme, any
// host, redirects followed blindly); the URL is untrusted input (a scraped
// result link, or a `[PDF](…)` citation in a model transcript). These are the
// CALLER-side pins — the leaf's own contract is covered by safe-fetch.test.ts.
// The point of every refusal case below is that axios is NEVER REACHED.
describe('extractPdfTextFromUrl — guarded fetch (SSRF)', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    mockGet.mockReset();
    mockTryDirect.mockReset();
    mockExtractPdfText.mockReset();
    mockDirectAvailable.mockReturnValue(true);
    delete process.env.MCP_DIGBY_TOKEN;
  });

  function load() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./mcp-search');
  }

  function loadLogger() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../../utils/logger').default;
  }

  it('refuses the cloud metadata service WITHOUT touching the network', async () => {
    const { extractPdfTextFromUrl } = load();
    expect(await extractPdfTextFromUrl('http://169.254.169.254/latest/meta-data/iam/security-credentials/')).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('refuses loopback, RFC1918, CGNAT, IPv6/IPv4-mapped literals, file: and credentialed URLs without touching the network', async () => {
    const { extractPdfTextFromUrl } = load();
    for (const url of [
      'http://127.0.0.1:4001/admin/doc.pdf',
      'http://192.168.1.9/doc.pdf',
      'http://100.64.0.1:4001/v1/doc.pdf',
      'http://0.0.0.0/doc.pdf',
      'http://[::1]/doc.pdf',
      'http://[::ffff:7f00:1]/doc.pdf',
      'http://[fd00::1]/doc.pdf',
      'http://localhost/doc.pdf',
      'file:///etc/passwd',
      'https://user:pw@example.com/doc.pdf',
      'https://example.com:8443/doc.pdf',
    ]) {
      expect(await extractPdfTextFromUrl(url)).toBeNull();
    }
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('refuses a PUBLIC name that RESOLVES to a private address (IPv4 or IPv6)', async () => {
    const { extractPdfTextFromUrl } = load();
    for (const address of ['127.0.0.1', '10.0.0.7', '169.254.169.254', '::ffff:7f00:1', 'fe80::1', 'fd00::5']) {
      mockDnsLookupAll.mockResolvedValueOnce([{ address, family: address.includes(':') ? 6 : 4 }]);
      expect(await extractPdfTextFromUrl('https://docs.example.com/report.pdf')).toBeNull();
    }
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('a DNS outage is a refusal too (fail-closed), logged as operational — not as a non-public target', async () => {
    const logger = loadLogger();
    mockDnsLookupAll.mockRejectedValueOnce(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
    const { extractPdfTextFromUrl } = load();
    expect(await extractPdfTextFromUrl('https://docs.example.com/report.pdf')).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
    const pdfWarns = (logger.warn as jest.Mock).mock.calls.filter((c: any[]) => /PDF fetch\/extract failed/.test(String(c[0])));
    expect(pdfWarns).toHaveLength(1);
    expect(pdfWarns[0][0]).toContain('unresolved host (resolver unavailable)');
    expect(pdfWarns[0][0]).not.toContain('refused non-public target');
  });

  it('the refusal is REPORTED through the one-warn-per-target shape, naming the reason', async () => {
    const logger = loadLogger();
    const { extractPdfTextFromUrl } = load();
    expect(await extractPdfTextFromUrl('http://169.254.169.254/latest/meta-data/')).toBeNull();
    const pdfWarns = (logger.warn as jest.Mock).mock.calls.filter((c: any[]) => /PDF fetch\/extract failed/.test(String(c[0])));
    expect(pdfWarns).toHaveLength(1);
    expect(pdfWarns[0][0]).toContain('http://169.254.169.254/latest/meta-data/');
    expect(pdfWarns[0][0]).toContain('refused non-public target');
    expect(pdfWarns[0][0]).toMatch(/IP-literal/);
    expect(pdfWarns[0][1]).toEqual({ source: 'web-search' });
  });

  it('a PUBLIC pdf URL still fetches and extracts, through the guarded agents and a per-hop redirect guard', async () => {
    mockGet.mockResolvedValue({ data: Buffer.from('%PDF-1.7\nbody'), headers: { 'content-type': 'application/pdf' }, status: 200 });
    mockExtractPdfText.mockResolvedValue('guarded but working');
    const { extractPdfTextFromUrl } = load();
    expect(await extractPdfTextFromUrl('https://example.com/doc.pdf')).toBe('guarded but working');
    expect(mockGet).toHaveBeenCalledTimes(1);
    const opts = mockGet.mock.calls[0][1];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sf = require('./safe-fetch');
    expect(opts.httpAgent).toBe(sf.guardedHttpAgent);
    expect(opts.httpsAgent).toBe(sf.guardedHttpsAgent);
    expect(opts.maxRedirects).toBe(3);
    expect(opts.maxContentLength).toBe(20 * 1024 * 1024);
    expect(opts.timeout).toBe(20_000);
    expect(() => opts.beforeRedirect({ href: 'http://169.254.169.254/latest/meta-data/' })).toThrow(/non-public target/);
    expect(() => opts.beforeRedirect({ href: 'https://cdn.example.com/doc.pdf' })).not.toThrow();
  });

  it('callMcpTool scrape_as_markdown on a metadata-address .pdf never fetches it directly', async () => {
    // The scrape fallback goes to the remote scrape provider (mocked here),
    // never to a socket this instance opens.
    mockTryDirect.mockResolvedValue('# provider scrape');
    const { callMcpTool } = load();
    const out = await callMcpTool('scrape_as_markdown', { url: 'http://169.254.169.254/latest/creds.pdf' });
    expect(out).toBe('# provider scrape');
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockExtractPdfText).not.toHaveBeenCalled();
  });

  it('callMcpTool: a scrape body that is raw PDF bytes for a private target is NOT re-fetched directly', async () => {
    mockDnsLookupAll.mockResolvedValue([{ address: '192.168.4.4', family: 4 }]);
    mockTryDirect.mockResolvedValue('%PDF-1.4 binary...');
    const { callMcpTool } = load();
    const out = await callMcpTool('scrape_as_markdown', { url: 'https://intranet.example.com/download?id=7' });
    expect(out).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('callMcpTool forwards caller AbortSignal to tryDirectBrightData and resolves null immediately when aborted mid-flight', async () => {
    let directSignalAborted = false;
    mockTryDirect.mockImplementationOnce((_tool: string, _args: any, _timeout: any, opts: any) => {
      return new Promise<string | null>((resolve) => {
        opts?.signal?.addEventListener('abort', () => {
          directSignalAborted = true;
          resolve(null);
        });
      });
    });
    const ac = new AbortController();
    const { callMcpTool } = load();
    const pending = callMcpTool('scrape_as_markdown', { url: 'https://docs.example.org/slow' }, 30_000, { signal: ac.signal });
    // Let preflight resolve and enter tryDirectBrightData
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    const out = await pending;
    expect(out).toBeNull();
    expect(directSignalAborted).toBe(true);
    expect(mockPost).not.toHaveBeenCalled();
  });
});
