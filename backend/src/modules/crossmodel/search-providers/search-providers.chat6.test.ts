/**
 * CHAT-6 — the web-search provider seam's adapters (SearXNG, Brave, Kagi) and
 * the Bright Data adapter, with mocked HTTP.
 *
 * Per provider: success (fields mapped, request shape incl. auth header and
 * news endpoint), empty, malformed body, 401/403, timeout. Plus: the SearXNG
 * JSON-format-disabled message names the setting (403 AND an HTML answer),
 * redirects are never followed, results/snippets are capped and sanitized,
 * runAltProviderSerp renders the SERP JSON consumers parse and reports
 * failures through the existing provider-error shape with NO fallback.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

const mockGet = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: (...a: any[]) => mockGet(...a), post: jest.fn() },
}));

import logger from '../../../utils/logger';
import {
  createSearxngProvider,
  createBraveProvider,
  createKagiProvider,
  createBrightDataProvider,
  parseBrightDataSerp,
  runAltProviderSerp,
  renderSerpJson,
  toSerpProviderError,
  WebSearchProviderError,
  MAX_RESULTS_CAP,
  MAX_SNIPPET_CHARS,
  MAX_TITLE_CHARS,
  DEFAULT_MAX_RESULTS,
  type ResolvedSearchProvider,
} from './index';
import { cleanDate, cleanText, normalizeResults } from './http';
import { searxngSearchUrl } from './searxng';
import { BRAVE_NEWS_SEARCH_URL, BRAVE_WEB_SEARCH_URL } from './brave';
import { KAGI_SEARCH_URL } from './kagi';
import { lastSearchProviderFailure, clearSearchProviderFailure } from '../../digby/platform/search-config-state';
import { serpCarriesOrganic, serpErrorCodeLabel, altProviderFailureText, serpBackendFailedSummary, isAltProviderError } from '../serp-provider-guard';

const json = (status: number, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  ({ status, headers, data: typeof body === 'string' ? body : JSON.stringify(body) });

const timeoutErr = () => Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });

async function expectProviderError(p: Promise<unknown>, kind: string): Promise<WebSearchProviderError> {
  try {
    await p;
  } catch (e: any) {
    expect(e).toBeInstanceOf(WebSearchProviderError);
    expect(e.kind).toBe(kind);
    return e;
  }
  throw new Error(`expected a ${kind} WebSearchProviderError`);
}

beforeEach(() => {
  mockGet.mockReset();
  jest.clearAllMocks();
  clearSearchProviderFailure();
});

// ── SearXNG ──────────────────────────────────────────────────────────────────

describe('SearXNG adapter', () => {
  const sx = createSearxngProvider({ baseUrl: 'http://searxng:8080' });

  it('success: GET {base}/search?q=…&format=json, results mapped (title/url/content/publishedDate)', async () => {
    mockGet.mockResolvedValue(json(200, {
      query: 'q',
      results: [
        { title: 'One', url: 'https://one.example/a', content: 'first snippet', publishedDate: '2026-11-18T10:00:00' },
        { title: 'Two', url: 'https://two.example/b', content: 'second' },
      ],
    }));
    const r = await sx.search('rust async');
    const [url, cfg] = mockGet.mock.calls[0];
    expect(url).toBe('http://searxng:8080/search?q=rust+async&format=json');
    expect(cfg.maxRedirects).toBe(0);
    expect(cfg.responseType).toBe('text');
    expect(r.results).toEqual([
      { title: 'One', url: 'https://one.example/a', snippet: 'first snippet', publishedAt: '2026-11-18T10:00:00.000Z' },
      { title: 'Two', url: 'https://two.example/b', snippet: 'second' },
    ]);
  });

  it('news: adds categories=news', async () => {
    mockGet.mockResolvedValue(json(200, { results: [] }));
    await sx.searchNews('election');
    expect(mockGet.mock.calls[0][0]).toBe('http://searxng:8080/search?q=election&format=json&categories=news');
    expect(searxngSearchUrl('http://h/searx/', 'x', 'web')).toBe('http://h/searx/search?q=x&format=json');
  });

  it('empty results → [] (not an error)', async () => {
    mockGet.mockResolvedValue(json(200, { results: [], unresponsive_engines: [] }));
    expect((await sx.search('nothing')).results).toEqual([]);
  });

  it('empty results WITH unresponsive engines → unavailable (its engines failed), not "no results"', async () => {
    mockGet.mockResolvedValue(json(200, { results: [], unresponsive_engines: [['google', 'CAPTCHA'], ['duckduckgo', 'timeout']] }));
    const e = await expectProviderError(sx.search('x'), 'unavailable');
    expect(e.message).toContain('google (CAPTCHA)');
    expect(e.message).toContain('2 unresponsive engine(s)');
    expect(e.retryable).toBe(true);
  });

  it('malformed: non-JSON text, or JSON without results[]', async () => {
    mockGet.mockResolvedValue(json(200, 'not json at all', { 'content-type': 'application/json' }));
    await expectProviderError(sx.search('x'), 'malformed');
    mockGet.mockResolvedValue(json(200, { answers: [] }));
    await expectProviderError(sx.search('x'), 'malformed');
  });

  it('JSON format disabled (HTTP 403) → a clear error NAMING search.formats', async () => {
    mockGet.mockResolvedValue({ status: 403, headers: { 'content-type': 'text/html' }, data: '<html>403 Forbidden</html>' });
    const e = await expectProviderError(sx.search('x'), 'json_format_disabled');
    expect(e.message).toContain('search.formats');
    expect(e.message).toContain('settings.yml');
    expect(e.message).toContain('http://searxng:8080');
    expect(e.status).toBe(403);
    expect(e.retryable).toBe(false);
  });

  it('an HTML page instead of JSON (200) → the same JSON-format error', async () => {
    mockGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, data: '<!DOCTYPE html><html><body>SearXNG</body></html>' });
    const e = await expectProviderError(sx.search('x'), 'json_format_disabled');
    expect(e.message).toContain('HTML');
    expect(e.message).toContain('search.formats');
  });

  it('401 → auth (no credentials are sent to SearXNG)', async () => {
    mockGet.mockResolvedValue(json(401, 'Unauthorized', { 'content-type': 'text/plain' }));
    const e = await expectProviderError(sx.search('x'), 'auth');
    expect(e.retryable).toBe(false);
  });

  it('429 → rate_limited with the limiter hint, retryable', async () => {
    mockGet.mockResolvedValue({ status: 429, headers: { 'retry-after': '5' }, data: 'Too Many Requests' });
    const e = await expectProviderError(sx.search('x'), 'rate_limited');
    expect(e.message).toContain('limiter');
    expect(e.retryAfterMs).toBe(5000);
    expect(e.retryable).toBe(true);
  });

  it('timeout → timeout, retryable', async () => {
    mockGet.mockRejectedValue(timeoutErr());
    const e = await expectProviderError(sx.search('x'), 'timeout');
    expect(e.retryable).toBe(true);
  });

  it('network failure → network', async () => {
    mockGet.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND searxng'), { code: 'ENOTFOUND' }));
    const e = await expectProviderError(sx.search('x'), 'network');
    expect(e.message).toContain('ENOTFOUND');
  });

  it('a redirect is NEVER followed — reported with its Location', async () => {
    mockGet.mockResolvedValue({ status: 302, headers: { location: 'https://evil.example/search' }, data: '' });
    const e = await expectProviderError(sx.search('x'), 'redirect');
    expect(e.message).toContain('https://evil.example/search');
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet.mock.calls[0][1].maxRedirects).toBe(0);
  });

  it('an empty query makes no request', async () => {
    expect((await sx.search('   ')).results).toEqual([]);
    expect(mockGet).not.toHaveBeenCalled();
  });
});

// ── Brave ────────────────────────────────────────────────────────────────────

describe('Brave Search adapter', () => {
  const br = createBraveProvider({ apiKey: 'BSA-test-key' });

  it('success: web endpoint, X-Subscription-Token header, <strong> stripped, page_age → publishedAt', async () => {
    mockGet.mockResolvedValue(json(200, {
      type: 'search',
      query: { original: 'q' },
      web: { results: [{ title: 'Rust <strong>async</strong>', url: 'https://rust.example/async', description: 'The <strong>async</strong> book', page_age: '2026-10-01T00:00:00' }] },
    }));
    const r = await br.search('rust async');
    const [url, cfg] = mockGet.mock.calls[0];
    expect(url.startsWith(`${BRAVE_WEB_SEARCH_URL}?`)).toBe(true);
    expect(url).toContain('q=rust+async');
    expect(url).toContain(`count=${DEFAULT_MAX_RESULTS}`);
    expect(cfg.headers['X-Subscription-Token']).toBe('BSA-test-key');
    expect(cfg.maxRedirects).toBe(0);
    expect(r.results).toEqual([{ title: 'Rust async', url: 'https://rust.example/async', snippet: 'The async book', publishedAt: '2026-10-01T00:00:00.000Z' }]);
  });

  it('news: the news endpoint and its top-level results[]', async () => {
    mockGet.mockResolvedValue(json(200, { type: 'news', results: [{ title: 'Headline', url: 'https://news.example/1', description: 'd', age: '2 hours ago' }] }));
    const r = await br.searchNews('markets');
    expect(mockGet.mock.calls[0][0].startsWith(`${BRAVE_NEWS_SEARCH_URL}?`)).toBe(true);
    expect(r.results[0]).toEqual({ title: 'Headline', url: 'https://news.example/1', snippet: 'd', publishedAt: '2 hours ago' });
  });

  it('empty: a zero-hit answer omits the web block → []', async () => {
    mockGet.mockResolvedValue(json(200, { type: 'search', query: { original: 'zzz' } }));
    expect((await br.search('zzz')).results).toEqual([]);
  });

  it('malformed: unparseable body, or web without results[]', async () => {
    mockGet.mockResolvedValue(json(200, '<<<garbage', { 'content-type': 'application/json' }));
    await expectProviderError(br.search('x'), 'malformed');
    mockGet.mockResolvedValue(json(200, { type: 'search', web: { results: 'nope' } }));
    await expectProviderError(br.search('x'), 'malformed');
    mockGet.mockResolvedValue(json(200, { hello: 'world' }));
    await expectProviderError(br.search('x'), 'malformed');
  });

  it.each([401, 403])('HTTP %i → auth, and the key never appears in the message', async (status) => {
    mockGet.mockResolvedValue(json(status, { error: 'unauthorized' }));
    const e = await expectProviderError(br.search('x'), 'auth');
    expect(e.message).not.toContain('BSA-test-key');
    expect(e.message).toContain('Admin → Settings → Web search');
  });

  it('422 SUBSCRIPTION_TOKEN_INVALID → auth', async () => {
    mockGet.mockResolvedValue(json(422, { type: 'ErrorResponse', error: { code: 'SUBSCRIPTION_TOKEN_INVALID' } }));
    await expectProviderError(br.search('x'), 'auth');
  });

  it('429 → rate_limited; 500 → http (retryable)', async () => {
    mockGet.mockResolvedValue(json(429, {}));
    await expectProviderError(br.search('x'), 'rate_limited');
    mockGet.mockResolvedValue(json(500, 'boom', { 'content-type': 'text/plain' }));
    const e = await expectProviderError(br.search('x'), 'http');
    expect(e.retryable).toBe(true);
  });

  it('timeout → timeout', async () => {
    mockGet.mockRejectedValue(timeoutErr());
    await expectProviderError(br.search('x'), 'timeout');
  });
});

// ── Kagi ─────────────────────────────────────────────────────────────────────

describe('Kagi adapter', () => {
  const kg = createKagiProvider({ apiKey: 'kagi-token-xyz' });

  it('success: Authorization: Bot <token>, only t=0 rows kept, published → publishedAt', async () => {
    mockGet.mockResolvedValue(json(200, {
      meta: { id: 'm' },
      data: [
        { t: 0, url: 'https://a.example/', title: 'A', snippet: 'aa', published: '2026-11-01T00:00:00Z' },
        { t: 1, list: ['related one', 'related two'] },
        { t: 0, url: 'https://b.example/', title: 'B' },
      ],
    }));
    const r = await kg.search('kagi test');
    const [url, cfg] = mockGet.mock.calls[0];
    expect(url.startsWith(`${KAGI_SEARCH_URL}?`)).toBe(true);
    expect(url).toContain('q=kagi+test');
    expect(cfg.headers.Authorization).toBe('Bot kagi-token-xyz');
    expect(r.results).toEqual([
      { title: 'A', url: 'https://a.example/', snippet: 'aa', publishedAt: '2026-11-01T00:00:00.000Z' },
      { title: 'B', url: 'https://b.example/', snippet: '' },
    ]);
  });

  it('news: there is no news endpoint — the same search URL is used', async () => {
    mockGet.mockResolvedValue(json(200, { data: [] }));
    await kg.searchNews('weather');
    expect(mockGet.mock.calls[0][0].startsWith(`${KAGI_SEARCH_URL}?`)).toBe(true);
  });

  it('empty data[] → []', async () => {
    mockGet.mockResolvedValue(json(200, { meta: {}, data: [] }));
    expect((await kg.search('x')).results).toEqual([]);
  });

  it('malformed: no data[] array; an error body with data:null carries Kagi\'s own text', async () => {
    mockGet.mockResolvedValue(json(200, { meta: {} }));
    await expectProviderError(kg.search('x'), 'malformed');
    mockGet.mockResolvedValue(json(200, { meta: {}, data: null, error: [{ code: 1, msg: 'Something odd' }] }));
    const e = await expectProviderError(kg.search('x'), 'http');
    expect(e.message).toContain('Something odd');
  });

  it.each([401, 403])('HTTP %i → auth (token never echoed)', async (status) => {
    mockGet.mockResolvedValue(json(status, { data: null, error: [{ code: 0, msg: 'Unauthorized' }] }));
    const e = await expectProviderError(kg.search('x'), 'auth');
    expect(e.message).not.toContain('kagi-token-xyz');
  });

  it('402 → auth class (billing), not retryable', async () => {
    mockGet.mockResolvedValue(json(402, { data: null, error: [{ code: 0, msg: 'Insufficient credit' }] }));
    const e = await expectProviderError(kg.search('x'), 'auth');
    expect(e.message).toContain('Insufficient credit');
    expect(e.retryable).toBe(false);
  });

  it('timeout → timeout', async () => {
    mockGet.mockRejectedValue(timeoutErr());
    await expectProviderError(kg.search('x'), 'timeout');
  });
});

// ── Untrusted-response hygiene ───────────────────────────────────────────────

describe('result capping + sanitizing (responses are untrusted)', () => {
  it('caps result count at the default, and a requested count at MAX_RESULTS_CAP', async () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ title: `T${i}`, url: `https://e.example/${i}`, content: 'c' }));
    mockGet.mockResolvedValue(json(200, { results: many }));
    const sx = createSearxngProvider({ baseUrl: 'http://s' });
    expect((await sx.search('x')).results).toHaveLength(DEFAULT_MAX_RESULTS);
    mockGet.mockResolvedValue(json(200, { results: many }));
    expect((await sx.search('x', { maxResults: 500 })).results).toHaveLength(MAX_RESULTS_CAP);
  });

  it('caps title/snippet length, strips markup + control characters, drops non-http(s) URLs and duplicates', () => {
    const out = normalizeResults([
      { title: 'x'.repeat(5000), url: 'https://ok.example/1', snippet: `<script>alert(1)</script>${'y'.repeat(5000)}\u0000\u0007` },
      { title: 'dup', url: 'https://ok.example/1', snippet: 'dup' },
      { title: 'js', url: 'javascript:alert(1)', snippet: '' },
      { title: 'file', url: 'file:///etc/passwd', snippet: '' },
      { title: 'rel', url: '/relative', snippet: '' },
      { title: '', url: 'https://untitled.example/p', snippet: 3 as any },
      null as any,
    ], 10);
    expect(out).toHaveLength(2);
    expect(out[0].title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
    expect(out[0].snippet.length).toBeLessThanOrEqual(MAX_SNIPPET_CHARS);
    expect(out[0].snippet).not.toContain('<script>');
    expect(out[0].snippet).not.toMatch(/[\u0000-\u001f]/);
    // untitled → hostname; a numeric snippet is coerced, not crashed on
    expect(out[1]).toEqual({ title: 'untitled.example', url: 'https://untitled.example/p', snippet: '3' });
  });

  it('cleanDate: ISO for parseable dates, short text for relative ones, nothing for junk', () => {
    expect(cleanDate('2026-11-18')).toBe('2026-11-18T00:00:00.000Z');
    expect(cleanDate('3 days ago')).toBe('3 days ago');
    expect(cleanDate(null)).toBeUndefined();
    expect(cleanDate({})).toBeUndefined();
    expect(cleanDate('9999-01-01')).toBe('9999-01-01');
  });

  it('cleanText decodes the common entities and collapses whitespace', () => {
    expect(cleanText('a &amp; b\n\n  &lt;c&gt;', 50)).toBe('a & b <c>');
  });

  it('an oversized body is refused, not parsed', async () => {
    mockGet.mockRejectedValue(new Error('maxContentLength size of 2097152 exceeded'));
    await expectProviderError(createBraveProvider({ apiKey: 'k' }).search('x'), 'malformed');
  });
});

// ── Bright Data adapter (the existing path, wrapped) ─────────────────────────

describe('Bright Data adapter — wraps the existing route, raw text passed through', () => {
  const BRD = '{"general":{"search_engine":"google"},"organic":[{"link":"https://bd.example/1","title":"BD one","description":"d1"}],"news":[{"link":"https://bd.example/n","title":"BD news","date":"1 hour ago"}]}';

  it('returns the route text VERBATIM as raw plus the normalized view (organic + news)', async () => {
    const route = jest.fn(async () => BRD);
    const r = await createBrightDataProvider(route).search('q', { timeoutMs: 1234 });
    expect(route).toHaveBeenCalledWith('q', 1234);
    expect(r.raw).toBe(BRD);
    expect(r.results.map(x => x.url)).toEqual(['https://bd.example/1', 'https://bd.example/n']);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('a null route (the honest-null contract) → unavailable error', async () => {
    await expectProviderError(createBrightDataProvider(async () => null).search('q'), 'unavailable');
  });

  it('parseBrightDataSerp tolerates a [Web Search Results] prefix and garbage', () => {
    expect(parseBrightDataSerp(`[Web Search Results]\nQuery: q\n\n${BRD}`)).toHaveLength(2);
    expect(parseBrightDataSerp('no json here')).toEqual([]);
    expect(parseBrightDataSerp('{broken')).toEqual([]);
  });
});

// ── The dispatch the chokepoint runs ─────────────────────────────────────────

describe('runAltProviderSerp — the seam dispatch for SearXNG / Brave / Kagi', () => {
  const searx: ResolvedSearchProvider = { id: 'searxng', config: { id: 'searxng', baseUrl: 'http://searxng:8080' }, problem: null };

  it('renders the SERP JSON shape every consumer parses (organic[].link/title/description/date)', async () => {
    mockGet.mockResolvedValue(json(200, { results: [{ title: 'One', url: 'https://one.example/', content: 'c', publishedDate: '2026-11-18' }] }));
    const text = await runAltProviderSerp(searx, { query: 'q', vertical: 'news' });
    expect(text).not.toBeNull();
    const parsed = JSON.parse(text!);
    expect(parsed.general).toEqual({ search_engine: 'searxng', query: 'q', vertical: 'news', results_cnt: 1 });
    expect(parsed.organic).toEqual([{ rank: 1, title: 'One', link: 'https://one.example/', description: 'c', date: '2026-11-18T00:00:00.000Z' }]);
    // the provider-error guard's organic[] fast-pass treats it as real results
    expect(serpCarriesOrganic(text!)).toBe(true);
    expect(mockGet.mock.calls[0][0]).toContain('categories=news');
  });

  it('routes to the configured provider (brave / kagi endpoints)', async () => {
    mockGet.mockResolvedValue(json(200, { type: 'search', web: { results: [] } }));
    await runAltProviderSerp({ id: 'brave', config: { id: 'brave', apiKey: 'k' }, problem: null }, { query: 'q' });
    expect(mockGet.mock.calls[0][0].startsWith(BRAVE_WEB_SEARCH_URL)).toBe(true);
    mockGet.mockResolvedValue(json(200, { data: [] }));
    await runAltProviderSerp({ id: 'kagi', config: { id: 'kagi', apiKey: 'k' }, problem: null }, { query: 'q' });
    expect(mockGet.mock.calls[1][0].startsWith(KAGI_SEARCH_URL)).toBe(true);
  });

  it('empty results render as an EMPTY organic[] (an honest "no results", not a failure)', async () => {
    mockGet.mockResolvedValue(json(200, { results: [] }));
    const text = await runAltProviderSerp(searx, { query: 'q' });
    expect(JSON.parse(text!).organic).toEqual([]);
  });

  it('failure → null + the classified detail via onSerpProviderError (provider-tagged), recorded for the admin panel, warned', async () => {
    mockGet.mockResolvedValue({ status: 403, headers: { 'content-type': 'text/html' }, data: '<html></html>' });
    const onErr = jest.fn();
    const text = await runAltProviderSerp(searx, { query: 'q' }, { onSerpProviderError: onErr });
    expect(text).toBeNull();
    expect(onErr).toHaveBeenCalledTimes(1);
    const d = onErr.mock.calls[0][0];
    expect(d).toMatchObject({ provider: 'searxng', code: 'json_format_disabled', status: 403, retryable: false });
    expect(d.message).toContain('search.formats');
    expect(lastSearchProviderFailure()).toMatchObject({ provider: 'searxng', code: 'json_format_disabled' });
    // our configuration is wrong → an untagged warn (files), never logExternal
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('SearXNG search failed (json_format_disabled'), expect.objectContaining({ provider: 'searxng' }));
  });

  it('a timeout is a transient vendor class → logExternal (logger.log with logClass external)', async () => {
    mockGet.mockRejectedValue(timeoutErr());
    const onErr = jest.fn();
    expect(await runAltProviderSerp(searx, { query: 'q', timeoutMs: 2000 }, { onSerpProviderError: onErr })).toBeNull();
    expect(onErr.mock.calls[0][0]).toMatchObject({ code: 'timeout', retryable: true });
    expect((logger as any).log).toHaveBeenCalledWith(expect.objectContaining({ logClass: 'external' }));
    // the caller's wall reaches the HTTP call (clamped to >= 1 s)
    expect(mockGet.mock.calls[0][1].timeout).toBe(2000);
  });

  it('a success clears the recorded failure', async () => {
    mockGet.mockRejectedValueOnce(timeoutErr());
    await runAltProviderSerp(searx, { query: 'q' });
    expect(lastSearchProviderFailure()).not.toBeNull();
    mockGet.mockResolvedValue(json(200, { results: [] }));
    await runAltProviderSerp(searx, { query: 'q' });
    expect(lastSearchProviderFailure()).toBeNull();
  });

  it('selected but NOT configured (key unreadable) → null + not_configured with the problem text, no HTTP, no fallback', async () => {
    const onErr = jest.fn();
    const text = await runAltProviderSerp({ id: 'brave', config: null, problem: 'Brave stored key no longer decrypts' }, { query: 'q' }, { onSerpProviderError: onErr });
    expect(text).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
    expect(onErr.mock.calls[0][0]).toMatchObject({ provider: 'brave', code: 'not_configured', retryable: false, message: 'Brave stored key no longer decrypts' });
  });

  it('renderSerpJson caps the echoed query', () => {
    const parsed = JSON.parse(renderSerpJson('kagi', 'q'.repeat(2000), 'web', []));
    expect(parsed.general.query.length).toBe(400);
  });
});

// ── The honest error text the surfaces render ────────────────────────────────

describe('provider-error wording (serp-provider-guard helpers)', () => {
  it('a Bright Data detail keeps the byte-identical x-brd-error-code label', () => {
    expect(serpErrorCodeLabel({ code: 'sr_rate_limit' })).toBe('x-brd-error-code=sr_rate_limit');
    expect(isAltProviderError({ code: 'x' } as any)).toBe(false);
  });

  it('a CHAT-6 detail names its provider, class, status and the fix — never "no results", never x-brd', () => {
    const d = toSerpProviderError(new WebSearchProviderError('brave', 'auth', 'Brave Search rejected the API key (HTTP 401). Re-enter it.', 401));
    expect(serpErrorCodeLabel(d)).toBe('Brave Search error=auth');
    const text = altProviderFailureText(d);
    expect(text).toContain('Brave Search');
    expect(text).toContain('HTTP 401');
    expect(text).toContain('rejected the API key');
    expect(text).toContain('NOT an indication that no results exist');
    expect(text).toContain('Admin → Settings → Web search');
    expect(text).not.toContain('x-brd');
    const web = serpBackendFailedSummary(d);
    expect(web).toContain('web_pipe search failed');
    expect(web).toContain('No sources were ingested');
    expect(web).not.toContain('BrightData');
  });

  it('a transient CHAT-6 failure says a retry can help', () => {
    const d = toSerpProviderError(new WebSearchProviderError('searxng', 'timeout', 'SearXNG did not answer within 15 s (timeout).'));
    expect(altProviderFailureText(d)).toContain('retry shortly');
  });
});
