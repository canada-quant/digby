/**
 * Replay & unit pins for 2026-12-24 plain-chat speed & web-tool hardening:
 *  1. mcp-search: SERP redirect wrappers unwrap pre-scrape and unresolved wrappers
 *     fast-fail with 0 BrightData calls (preventing 400 invalid_path + 18s walls).
 *  2. mcp-search: PDF TLS certificate mismatches fast-fail without doomed BrightData fallback.
 *  3. tool-executor: scrape_as_markdown cross-tool session recall reads already-ingested
 *     pages directly from Postgres (0 BrightData calls) and refuses unresolved SERP wrappers.
 *  4. tool-executor: fetch_image unwraps SERP wrappers and refuses unresolved wrappers.
 *  5. tool-executor: youtube_pipe honors run-level youtubeSttAllowed: false (captions-only).
 */

export {};

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

const mockAxiosGet = jest.fn();
const mockAxiosPost = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: (...a: any[]) => mockAxiosGet(...a), post: (...a: any[]) => mockAxiosPost(...a) },
}));

const mockTryDirect = jest.fn();
jest.mock('./brightdata-direct', () => ({
  ...jest.requireActual('./brightdata-direct'),
  tryDirectBrightData: (...a: any[]) => mockTryDirect(...a),
  directBrightDataAvailable: () => true,
}));

const mockExtractPdfText = jest.fn();
jest.mock('./pdf-extract', () => ({
  extractPdfText: (...a: any[]) => mockExtractPdfText(...a),
}));

jest.mock('node:dns', () => ({
  __esModule: true,
  promises: { lookup: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]) },
  lookup: jest.fn(),
}));

const mockReadStoredPage = jest.fn();
jest.mock('./coding/coding-retrieval.service', () => ({
  __esModule: true,
  readStoredPageForSession: (...a: any[]) => mockReadStoredPage(...a),
  searchMemory: jest.fn(async () => []),
  storeFindings: jest.fn(async () => 0),
}));

const mockRunYoutubePipe = jest.fn();
jest.mock('./coding/youtube-pipe', () => ({
  __esModule: true,
  runYoutubePipe: (...a: any[]) => mockRunYoutubePipe(...a),
}));

jest.mock('./platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { WEB_FETCH_PATH: 'web_fetch_path' },
}));

jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));

describe('mcp-search SERP redirect & TLS cert fast-fail guards', () => {
  const { callMcpTool } = require('./mcp-search') as typeof import('./mcp-search');

  beforeEach(() => {
    mockAxiosGet.mockReset();
    mockAxiosPost.mockReset();
    mockTryDirect.mockReset();
    mockExtractPdfText.mockReset();
    delete process.env.MCP_DIGBY_TOKEN;
  });

  it('scrape_as_markdown unwraps google.com/goto before dispatching to BrightData', async () => {
    const wrapped = 'https://www.google.com/goto?url=CAESQ0FVX3lxTE1nVzNtV2hZWDNqZk5o';
    const target = 'https://ign.com/wikis/lego-marvel/level-5';
    mockAxiosGet.mockResolvedValueOnce({ status: 302, headers: { location: target } });
    mockTryDirect.mockResolvedValueOnce('# LEGO Marvel Level 5\nUse Iron Man on the gold hologram.');

    const out = await callMcpTool('scrape_as_markdown', { url: wrapped });
    expect(out).toContain('LEGO Marvel Level 5');
    expect(mockTryDirect).toHaveBeenCalledTimes(1);
    expect(mockTryDirect.mock.calls[0][0]).toBe('scrape_as_markdown');
    expect(mockTryDirect.mock.calls[0][1]).toEqual({ url: target });
  });

  it('scrape_as_markdown fast-fails unresolved google.com/goto with 0 BrightData calls', async () => {
    const wrapped = 'https://www.google.com/goto?url=CAESQ0FVX3lxTE5iZ2VhSEtTTmF0Sk5v';
    mockAxiosGet.mockRejectedValueOnce(new Error('timeout of 5000ms exceeded'));

    const out = await callMcpTool('scrape_as_markdown', { url: wrapped });
    expect(out).toBeNull();
    expect(mockTryDirect).not.toHaveBeenCalled();
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('scrape_as_markdown skips BrightData fallback when direct PDF fetch fails on a TLS certificate mismatch', async () => {
    const err = Object.assign(new Error('Hostname/IP does not match certificate\'s altnames'), {
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    });
    mockAxiosGet.mockRejectedValueOnce(err);

    const out = await callMcpTool('scrape_as_markdown', { url: 'https://broken-cert.example/guide.pdf' });
    expect(out).toBeNull();
    expect(mockTryDirect).not.toHaveBeenCalled();
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });
});

describe('ToolCache session page recall, SERP unwrap, and lane-aware youtube_pipe STT gating', () => {
  const { ToolCache } = require('./tool-executor') as typeof import('./tool-executor');
  const { createMemoryPageRecallStore, registerPageRecallStore, rememberPageKeys, pageRecallKey } =
    require('./coding/web-pipe-page-recall') as typeof import('./coding/web-pipe-page-recall');

  let store: ReturnType<typeof createMemoryPageRecallStore>;

  beforeEach(() => {
    mockAxiosGet.mockReset();
    mockAxiosPost.mockReset();
    mockTryDirect.mockReset();
    mockReadStoredPage.mockReset();
    mockRunYoutubePipe.mockReset();
    store = createMemoryPageRecallStore();
    registerPageRecallStore(store);
  });

  afterEach(() => {
    registerPageRecallStore(null);
  });

  it('scrape_as_markdown serves an already-ingested session URL from Postgres with 0 BrightData calls', async () => {
    const url = 'https://ign.com/wikis/lego-marvel/sand-central-station';
    await rememberPageKeys([pageRecallKey('anon-guest-replay', url)], 2700);
    mockReadStoredPage.mockResolvedValueOnce('Full walkthrough: use Iron Man to melt the gold plate.');

    const cache = new ToolCache('guest', null);
    cache.setRunContext({ sessionId: 'anon-guest-replay' });
    const out = await cache.getOrExecute('scrape_as_markdown', { url });

    expect(out).toContain('Full walkthrough: use Iron Man to melt the gold plate.');
    expect(mockReadStoredPage).toHaveBeenCalledWith('anon-guest-replay', url);
    expect(mockTryDirect).not.toHaveBeenCalled();
  });

  it('scrape_as_markdown and fetch_image refuse unresolved SERP redirect wrappers immediately', async () => {
    const wrapped = 'https://www.google.com/goto?url=CAESQ0FVX3lxTE5iZ2VhSEtTTmF0Sk5v';
    mockAxiosGet.mockRejectedValue(new Error('timeout'));

    const cache = new ToolCache('user-1', 'chat-1');
    const scrapeOut = await cache.getOrExecute('scrape_as_markdown', { url: wrapped });
    expect(scrapeOut).toMatch(/unresolved search redirect wrapper/i);
    expect(mockTryDirect).not.toHaveBeenCalled();

    const imgOut = await cache.getOrExecute('fetch_image', { url: wrapped });
    expect(imgOut).toMatch(/unresolved search redirect wrapper/i);
  });

  it('youtube_pipe forces stt:false when runCtx.youtubeSttAllowed === false', async () => {
    mockRunYoutubePipe.mockResolvedValueOnce({
      ok: true,
      summary: 'Captions digest',
      storedChunks: 2,
      videos: [{ videoId: 'abc', url: 'https://www.youtube.com/watch?v=abc', title: 'Demo', method: 'captions', chars: 500, stored: true }],
    });

    const cache = new ToolCache('user-1', 'chat-1');
    cache.setRunContext({ sessionId: 'chat-1', youtubeSttAllowed: false });
    await cache.getOrExecute('youtube_pipe', { query: 'lego marvel level 5', stt: true });

    expect(mockRunYoutubePipe).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ query: 'lego marvel level 5', stt: false }),
    );
  });
});

describe('formatSerpForModel & ToolCache search_engine compact formatting (118KB SERP truncation fix)', () => {
  const { formatSerpForModel } = require('./coding/serp-memory-sanitize') as typeof import('./coding/serp-memory-sanitize');
  const { ToolCache } = require('./tool-executor') as typeof import('./tool-executor');

  beforeEach(() => {
    mockTryDirect.mockReset();
  });

  it('compresses a 118KB BrightData Google SERP (5KB nav + 91KB weather) to < 5.5KB with live Weather widget & all organic snippets first', () => {
    const hugeSerp = JSON.stringify({
      general: { query: 'Victoria BC current weather', search_engine: 'google' },
      input: { original_url: 'https://www.google.com/search?q=Victoria+BC+current+weather' },
      navigation: Array.from({ length: 15 }, (_, i) => ({
        title: `Tab ${i}`,
        href: `https://www.google.com/search?q=x&fbs=${'A'.repeat(350)}`,
      })),
      organic: [
        { title: 'Victoria Weather - Weather.com', link: 'https://weather.com/ca/bc/victoria', description: 'Today Victoria BC forecast' },
        { title: 'Meteofor Victoria', link: 'https://meteofor.com/weather-victoria-7047/', description: 'Victoria mainly cloudy, +10C Real feel +7C' },
        { title: 'Opaque Google Wrapper', link: 'https://www.google.com/goto?url=CAESopaque123', description: 'Light rain with cloudy skies 10C' },
      ],
      pagination: { pages: Array.from({ length: 10 }, (_, i) => ({ page: i + 1, href: `https://www.google.com/search?start=${i * 10}&fbs=${'B'.repeat(300)}` })) },
      weather: {
        title: 'Weather',
        subtitles: ['Wednesday 10:00 PM', 'Light rain'],
        temperature: '45°F',
        temperature_alt: '7°C',
        additional_info: [
          { type: 'Precipitation', text: '80%' },
          { type: 'Humidity', text: '86%' },
          { type: 'Wind', text: '21 mph', text_alt: '34 km/h' },
        ],
        hourly_forecast: { items: Array.from({ length: 120 }, (_, i) => ({ hour: i, svg: `https://www.gstatic.com/weather/${'x'.repeat(700)}.svg` })) },
      },
    });
    expect(hugeSerp.length).toBeGreaterThan(90_000);

    const out = formatSerpForModel(hugeSerp, 'Victoria BC current weather');
    expect(out.length).toBeLessThan(5_500);
    // Live weather widget appears FIRST (never chopped off at char 6000!)
    expect(out).toContain('[Instant Answer]');
    expect(out).toContain('7°C');
    expect(out).toContain('Light rain');
    expect(out).toContain('Humidity: 86%');
    expect(out).toContain('34 km/h');
    // Real organic URLs + snippets preserved, google.com/goto wrapper omitted
    expect(out).toContain('https://weather.com/ca/bc/victoria');
    expect(out).toContain('https://meteofor.com/weather-victoria-7047/');
    expect(out).toContain('Light rain with cloudy skies 10C');
    expect(out).not.toContain('google.com/goto?url=');
    expect(out).not.toContain('fbs=AAA');
  });

  it('passes non-JSON or plain-text search outputs through untouched', () => {
    expect(formatSerpForModel('Plain text response from mock')).toBe('Plain text response from mock');
    expect(formatSerpForModel('{"not_a_serp": true}')).toBe('{"not_a_serp": true}');
  });

  it('ToolCache search_engine applies formatSerpForModel end-to-end', async () => {
    const raw = JSON.stringify({
      navigation: [{ title: 'AI Mode', href: `https://www.google.com/search?fbs=${'X'.repeat(5000)}` }],
      organic: [
        { title: 'IGN Walkthrough', link: 'https://ign.com/wikis/lego-marvel/Rebooted,_Resuited', description: 'Melt the gold plate with Iron Man to unlock the lever.' },
      ],
    });
    mockTryDirect.mockResolvedValueOnce(raw);
    const cache = new ToolCache('guest', null);
    const out = await cache.getOrExecute('search_engine', { query: 'lego marvel level 5' });
    expect(out).toContain('IGN Walkthrough');
    expect(out).toContain('https://ign.com/wikis/lego-marvel/Rebooted,_Resuited');
    expect(out).toContain('Melt the gold plate with Iron Man');
    expect(out).not.toContain('fbs=XXX');
  });

  it('formatSerpForModel matches canonical redirect-wrapper hosts without over-matching lookalike domains', () => {
    const raw = JSON.stringify({
      organic: [
        { title: 'Lookalike Domain', link: 'https://google.evil.com/goto?url=abc', description: 'Non-Google host must stay intact' },
        { title: 'Queryless Google Goto', link: 'https://www.google.com/goto', description: 'No url query param' },
        { title: 'UK Google Redirect', link: 'https://www.google.co.uk/url?q=https://example.com', description: 'Real Google redirect' },
        { title: 'Bing Redirect', link: 'https://www.bing.com/ck/a?u=a1aHR0cHM6Ly9leGFtcGxlLmNvbQ', description: 'Real Bing redirect' },
      ],
    });
    const out = formatSerpForModel(raw, 'redirect host check');
    expect(out).toContain('https://google.evil.com/goto?url=abc');
    expect(out).toContain('https://www.google.com/goto');
    expect(out).not.toContain('google.co.uk/url');
    expect(out).not.toContain('bing.com/ck/a');
  });
});
