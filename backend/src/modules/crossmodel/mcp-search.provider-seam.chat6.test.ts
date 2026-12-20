/**
 * CHAT-6 — the provider seam at the search chokepoint, through the REAL
 * callMcpTool / searchWithBrightData.
 *
 * Pins:
 *  - the seam routes to the CONFIGURED provider: an active SearXNG / Brave /
 *    Kagi answers through its adapter and the Bright Data tiers are never
 *    touched;
 *  - with Bright Data active (the default) the existing direct tier runs and
 *    no provider adapter is called — the Bright Data path is unchanged;
 *  - the news briefing's vertical reaches the provider (SearXNG categories=news);
 *  - a failing provider resolves null + the classified error, and does NOT
 *    fall back to Bright Data;
 *  - the not-configured leaf records the alt provider as an armed backend.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: { post: (...a: any[]) => mockPost(...a), get: (...a: any[]) => mockGet(...a) },
}));

const mockTryDirect = jest.fn();
jest.mock('./brightdata-direct', () => ({
  ...jest.requireActual('./brightdata-direct'),
  tryDirectBrightData: (...a: any[]) => mockTryDirect(...a),
  directBrightDataAvailable: () => true,
}));

jest.mock('../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { WEB_FETCH_PATH: 'web_fetch_path' },
}));

const mockResolveActive = jest.fn();
jest.mock('../digby/platform/search-provider-config', () => ({
  __esModule: true,
  resolveSearchCredentials: async () => null,
  resolveActiveSearchProvider: (...a: any[]) => mockResolveActive(...a),
}));

export {};

const SEARX = { id: 'searxng', config: { id: 'searxng', baseUrl: 'http://searxng:8080' }, problem: null };
const searxOk = (results: any[] = [{ title: 'S1', url: 'https://s1.example/', content: 'snippet one' }]) =>
  ({ status: 200, headers: { 'content-type': 'application/json' }, data: JSON.stringify({ results }) });

function load() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('./mcp-search');
}

describe('callMcpTool search_engine — CHAT-6 provider seam', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    mockGet.mockReset();
    mockTryDirect.mockReset();
    mockResolveActive.mockReset();
    delete process.env.MCP_DIGBY_TOKEN;
  });

  it('active SearXNG: the adapter answers, rendered as organic[] JSON; the Bright Data tiers are never touched', async () => {
    mockResolveActive.mockResolvedValue(SEARX);
    mockGet.mockResolvedValue(searxOk());
    const { callMcpTool } = load();
    const r = await callMcpTool('search_engine', { query: 'digby web search', engine: 'google' });
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet.mock.calls[0][0]).toBe('http://searxng:8080/search?q=digby+web+search&format=json');
    expect(mockTryDirect).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    const parsed = JSON.parse(r);
    expect(parsed.organic).toEqual([{ rank: 1, title: 'S1', link: 'https://s1.example/', description: 'snippet one' }]);
    // the pure leaf the agent-facing surfaces read says a backend IS armed
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    expect(require('../digby/platform/search-config-state').lastSearchConfigState()?.anyBackendArmed).toBe(true);
  });

  it('active Brave / Kagi route to their own endpoints with their own auth headers', async () => {
    mockResolveActive.mockResolvedValue({ id: 'brave', config: { id: 'brave', apiKey: 'BSA-k' }, problem: null });
    mockGet.mockResolvedValue({ status: 200, headers: {}, data: JSON.stringify({ type: 'search', web: { results: [] } }) });
    let mod = load();
    await mod.callMcpTool('search_engine', { query: 'q' });
    expect(mockGet.mock.calls[0][0]).toMatch(/^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?/);
    expect(mockGet.mock.calls[0][1].headers['X-Subscription-Token']).toBe('BSA-k');

    jest.resetModules();
    mockGet.mockReset();
    mockResolveActive.mockResolvedValue({ id: 'kagi', config: { id: 'kagi', apiKey: 'kg' }, problem: null });
    mockGet.mockResolvedValue({ status: 200, headers: {}, data: JSON.stringify({ data: [] }) });
    mod = load();
    await mod.callMcpTool('search_engine', { query: 'q' });
    expect(mockGet.mock.calls[0][0]).toMatch(/^https:\/\/kagi\.com\/api\/v0\/search\?/);
    expect(mockGet.mock.calls[0][1].headers.Authorization).toBe('Bot kg');
    expect(mockTryDirect).not.toHaveBeenCalled();
  });

  it('Bright Data active (the default): the existing direct tier answers, no provider adapter runs', async () => {
    mockResolveActive.mockResolvedValue({ id: 'brightdata', config: null, problem: null });
    const BRD = '{"organic":[{"link":"https://bd.example/","title":"BD"}]}';
    mockTryDirect.mockResolvedValue(BRD);
    const { callMcpTool } = load();
    const r = await callMcpTool('search_engine', { query: 'q', engine: 'google' });
    expect(mockTryDirect).toHaveBeenCalledTimes(1);
    expect(mockTryDirect.mock.calls[0][0]).toBe('search_engine');
    expect(mockTryDirect.mock.calls[0][1]).toEqual({ query: 'q', engine: 'google' });
    expect(mockGet).not.toHaveBeenCalled();
    expect(r).toBe(BRD);
  });

  it('a resolver that is missing/throwing means "nothing selected" → Bright Data (pre-CHAT-6 behaviour)', async () => {
    mockResolveActive.mockRejectedValue(new Error('db down'));
    mockTryDirect.mockResolvedValue('{"organic":[]}');
    const { callMcpTool } = load();
    await callMcpTool('search_engine', { query: 'q' });
    expect(mockTryDirect).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('news briefing: searchWithBrightData(…, { vertical: "news" }) reaches SearXNG as categories=news', async () => {
    mockResolveActive.mockResolvedValue(SEARX);
    mockGet.mockResolvedValue(searxOk([{ title: 'Headline', url: 'https://news.example/1', content: 'c', publishedDate: '2026-11-19T08:00:00Z' }]));
    const { searchWithBrightData } = load();
    const block = await searchWithBrightData('top news today', 'google', undefined, 20_000, { vertical: 'news' });
    expect(mockGet.mock.calls[0][0]).toContain('categories=news');
    expect(mockGet.mock.calls[0][1].timeout).toBe(20_000);
    expect(block.startsWith('[Web Search Results]\nQuery: top news today\n\n')).toBe(true);
    expect(block).toContain('"date":"2026-11-19T08:00:00.000Z"');
  });

  it('with Bright Data active the news vertical changes nothing (the tool args stay { query, engine })', async () => {
    mockResolveActive.mockResolvedValue({ id: 'brightdata', config: null, problem: null });
    mockTryDirect.mockResolvedValue('{"organic":[{"link":"https://n.example/","title":"N"}]}');
    const { searchWithBrightData } = load();
    await searchWithBrightData('top news today', 'google', undefined, 20_000, { vertical: 'news' });
    expect(mockTryDirect.mock.calls[0][1]).toEqual({ query: 'top news today', engine: 'google' });
  });

  it('a failing provider → null + the classified error; NO fallback to Bright Data', async () => {
    mockResolveActive.mockResolvedValue(SEARX);
    mockGet.mockResolvedValue({ status: 403, headers: { 'content-type': 'text/html' }, data: '<html>Forbidden</html>' });
    const onErr = jest.fn();
    const { callMcpTool } = load();
    const r = await callMcpTool('search_engine', { query: 'q' }, undefined, { onSerpProviderError: onErr });
    expect(r).toBeNull();
    expect(onErr).toHaveBeenCalledWith(expect.objectContaining({ provider: 'searxng', code: 'json_format_disabled', status: 403 }));
    expect(mockTryDirect).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('a timeout on the provider → null + timeout class (the caller wall is honoured), no fallback', async () => {
    mockResolveActive.mockResolvedValue({ id: 'kagi', config: { id: 'kagi', apiKey: 'kg' }, problem: null });
    mockGet.mockRejectedValue(Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED' }));
    const onErr = jest.fn();
    const { callMcpTool } = load();
    expect(await callMcpTool('search_engine', { query: 'q' }, 5_000, { onSerpProviderError: onErr })).toBeNull();
    expect(mockGet.mock.calls[0][1].timeout).toBe(5_000);
    expect(onErr.mock.calls[0][0]).toMatchObject({ provider: 'kagi', code: 'timeout', retryable: true });
    expect(mockTryDirect).not.toHaveBeenCalled();
  });

  it('scrape calls are NOT rerouted — page reading stays on the Bright Data tiers', async () => {
    mockResolveActive.mockResolvedValue(SEARX);
    mockTryDirect.mockResolvedValue('# page');
    const { callMcpTool } = load();
    await callMcpTool('scrape_as_markdown', { url: 'https://example.com/a' });
    expect(mockTryDirect).toHaveBeenCalledWith('scrape_as_markdown', { url: 'https://example.com/a' }, undefined, expect.anything());
    expect(mockGet).not.toHaveBeenCalled();
  });
});
