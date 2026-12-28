/**
 * Hardened web pipeline — the direct BrightData failover tier (2026-07-14).
 * Contract: same result shapes as the MCP tools; null (never throw) on failure;
 * only the three hot tools are covered.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  // `log` is required by logExternal (utils/log-level.ts) — the direct tier now
  // tags VENDOR degradation (http_5xx / net_*) logClass:'external' so the
  // log-signal sweep stops filing a weekly ticket for it (family 30dfad06).
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

const mockPost = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: any[]) => mockPost(...a) } }));

// scrape-strategy's bindInstanceStore dynamically imports the context store;
// mock it so the r2-B3 pin can observe the bind (storeGet reached) without a
// real prisma client. (Typing the IMPLEMENTATION's params avoids both the
// TS2556 zero-param-spread and this @types/jest version's generic-arg order.)
const mockStoreGet = jest.fn(async (_ns: string[], _key: string): Promise<Record<string, unknown>> => ({}));
const mockStorePut = jest.fn(async (_ns: string[], _key: string, _value: unknown): Promise<void> => { });
jest.mock('./memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...(a as [string[], string])),
  storePut: (...a: any[]) => mockStorePut(...(a as [string[], string, unknown])),
}));

describe('tryDirectBrightData', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    process.env.BRIGHTDATA_API_TOKEN = 'test-token';
  });

  function load() {
    // re-require after env is set (module reads env at import)
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./brightdata-direct');
  }

  it('search_engine hits google with brd_json and returns the parsed SERP text', async () => {
    mockPost.mockResolvedValue({ data: '{"organic": [{"link":"https://x.com","title":"t"}]}' });
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('search_engine', { query: 'hello world', engine: 'google' });
    expect(out).toContain('"organic"');
    const [url, body] = mockPost.mock.calls[0];
    expect(url).toBe('https://api.brightdata.com/request');
    expect(body.url).toContain('google.com/search?q=hello%20world');
    expect(body.url).toContain('brd_json=1');
  });

  it('search_engine rides the SERP zone (env BRIGHTDATA_SERP_ZONE); scrape keeps the unlocker zone (2026-11-15)', async () => {
    process.env.BRIGHTDATA_SERP_ZONE = 'selfhost_serp';
    process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE = 'web_unlocker2';
    try {
      mockPost.mockResolvedValue({ data: '{"organic": [{"link":"https://x.com","title":"t"}]}' });
      const { tryDirectBrightData } = load();
      await tryDirectBrightData('search_engine', { query: 'q' });
      expect(mockPost.mock.calls[0][1].zone).toBe('selfhost_serp');  // search -> the SERP zone
      await tryDirectBrightData('scrape_as_markdown', { url: 'https://example.com' });
      const scrapeBody = mockPost.mock.calls[1][1];
      expect(scrapeBody.zone).toBe('web_unlocker2');                // scrape -> the unlocker zone
      expect(scrapeBody.data_format).toBe('markdown');
    } finally {
      delete process.env.BRIGHTDATA_SERP_ZONE;
      delete process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE;
    }
  });

  it('search falls back to the unlocker zone when no SERP zone is set (the legacy behavior)', async () => {
    process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE = 'web_unlocker2';
    try {
      mockPost.mockResolvedValue({ data: '{"organic": [{"link":"https://x.com","title":"t"}]}' });
      const { tryDirectBrightData } = load();
      await tryDirectBrightData('search_engine', { query: 'q' });
      expect(mockPost.mock.calls[0][1].zone).toBe('web_unlocker2');
    } finally {
      delete process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE;
    }
  });

  it('rejects a SERP response with no organic results (block/captcha page)', async () => {
    mockPost.mockResolvedValue({ data: '<html>unusual traffic</html>' });
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' })).toBeNull();
  });

  it('scrape_as_markdown requests data_format markdown', async () => {
    mockPost.mockResolvedValue({ data: '# Page\ncontent' });
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('scrape_as_markdown', { url: 'https://example.com' });
    expect(out).toBe('# Page\ncontent');
    expect(mockPost.mock.calls[0][1].data_format).toBe('markdown');
  });

  it('scrape_batch fans out (≤5) and tolerates per-url failures', async () => {
    mockPost
      .mockResolvedValueOnce({ data: 'md-one' })
      .mockRejectedValueOnce(new Error('boom'));
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('scrape_batch', { urls: ['https://a.com', 'https://b.com'] });
    expect(out).toContain('md-one');
    expect(out).toContain('[scrape failed: boom]');
  });

  it('returns null for uncovered tools and when the token is absent', async () => {
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('browser_task', { task: 'x' })).toBeNull();
    delete process.env.BRIGHTDATA_API_TOKEN;
    jest.resetModules();
    const fresh = require('./brightdata-direct');
    expect(fresh.directBrightDataAvailable()).toBe(false);
    expect(await fresh.tryDirectBrightData('search_engine', { query: 'q' })).toBeNull();
  });

  it('never throws — provider errors become null', async () => {
    mockPost.mockRejectedValue(Object.assign(new Error('429'), { response: { status: 429 } }));
    const { tryDirectBrightData } = load();
    await expect(tryDirectBrightData('search_engine', { query: 'q' })).resolves.toBeNull();
  });

  it('scrape_as_markdown empty body → throws DirectEmptyBodyError (deterministic, #85)', async () => {
    mockPost.mockResolvedValue({ data: '   ' });
    const { tryDirectBrightData, DirectEmptyBodyError } = load();
    await expect(tryDirectBrightData('scrape_as_markdown', { url: 'https://example.com/x.pdf' }))
      .rejects.toBeInstanceOf(DirectEmptyBodyError);
  });

  it('search_engine empty body → null (transient-safe contract unchanged, #85)', async () => {
    mockPost.mockResolvedValue({ data: '' });
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' })).toBeNull();
  });

  it('scrape_batch keeps per-URL empty-body inline — no propagation (#85)', async () => {
    mockPost.mockResolvedValue({ data: '' });
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('scrape_batch', { urls: ['https://a.com'] });
    expect(out).toContain('[scrape failed: empty body from BrightData direct]');
  });

  it('empty 200 WITH x-brd-err-code → loud UPSTREAM warn, never the quiet empty-body path', async () => {
    mockPost.mockResolvedValue({
      data: '',
      status: 200,
      headers: { 'x-brd-err-code': 'client_10030', 'x-brd-err': '407 ip_forbidden' },
    });
    const { tryDirectBrightData } = load();
    const logger = require('../../utils/logger').default;
    (logger.warn as jest.Mock).mockClear();
    (logger.info as jest.Mock).mockClear();
    expect(await tryDirectBrightData('search_engine', { query: 'q' })).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('client_10030'), expect.anything());
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('UPSTREAM rejection'), expect.anything());
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('no extractable content'));
  });

  it('scrape_as_markdown with x-brd-err-code → upstream warn + null (gateway fallback), no DirectEmptyBodyError', async () => {
    mockPost.mockResolvedValue({ data: '', status: 200, headers: { 'x-brd-err-code': 'client_10030' } });
    const { tryDirectBrightData, DirectEmptyBodyError } = load();
    const logger = require('../../utils/logger').default;
    (logger.warn as jest.Mock).mockClear();
    let threw: any = null;
    const out = await tryDirectBrightData('scrape_as_markdown', { url: 'https://x.com' }).catch((e: any) => { threw = e; return 'THREW'; });
    expect(out).toBeNull();
    expect(threw).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('client_10030'), expect.anything());
    expect(DirectEmptyBodyError).toBeDefined();
  });

  it('a 200 WITH body AND x-brd-err-code is still an upstream rejection (headers win over body)', async () => {
    mockPost.mockResolvedValue({ data: '{"organic":[]}', status: 200, headers: { 'x-brd-err-code': 'client_10020' } });
    const { tryDirectBrightData } = load();
    const logger = require('../../utils/logger').default;
    (logger.warn as jest.Mock).mockClear();
    expect(await tryDirectBrightData('search_engine', { query: 'q' })).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('client_10020'), expect.anything());
  });

  it('scrape_batch keeps upstream rejections loud: warn fires even though the failure is inlined', async () => {
    mockPost.mockResolvedValue({ data: '', status: 200, headers: { 'x-brd-err-code': 'client_10030' } });
    const { tryDirectBrightData } = load();
    const logger = require('../../utils/logger').default;
    (logger.warn as jest.Mock).mockClear();
    const out = await tryDirectBrightData('scrape_batch', { urls: ['https://a.com'] });
    expect(out).toContain('[scrape failed:');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('UPSTREAM rejection'), expect.anything());
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('client_10030'), expect.anything());
  });

  it('token absent → one loud warn per process, then quiet', () => {
    delete process.env.BRIGHTDATA_API_TOKEN;
    jest.resetModules();
    const logger = require('../../utils/logger').default;
    (logger.warn as jest.Mock).mockClear();
    const fresh = require('./brightdata-direct');
    expect(fresh.directBrightDataAvailable()).toBe(false);
    expect(fresh.directBrightDataAvailable()).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('BRIGHTDATA_API_TOKEN'), expect.anything());
  });

  it('retries a transient 502 and recovers on a later attempt', async () => {
    mockPost
      .mockRejectedValueOnce(Object.assign(new Error('Bad Gateway'), { response: { status: 502 } }))
      .mockResolvedValue({ data: '{"organic": [{"link":"https://x.com","title":"t"}]}' });
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('search_engine', { query: 'q' });
    expect(out).toContain('"organic"');
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it('retries a persistent 403 at most ONCE — permanent auth 403s fail fast to the gateway tier', async () => {
    mockPost.mockRejectedValue(Object.assign(new Error('Forbidden'), { response: { status: 403 } }));
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it('a transient 403 still recovers on the single allowed retry', async () => {
    mockPost
      .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { response: { status: 403 } }))
      .mockResolvedValue({ data: '{"organic": [{"link":"https://x.com","title":"t"}]}' });
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('search_engine', { query: 'q' });
    expect(out).toContain('"organic"');
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it('enforces an overall deadline (~1.5x timeout): a slow failing attempt is not retried', async () => {
    // timeoutMs=200 → total budget 300ms. The attempt burns ~250ms before its
    // retryable 503, so the ≥400ms backoff would land past the deadline.
    mockPost.mockImplementation(() => new Promise((_res, rej) =>
      setTimeout(() => rej(Object.assign(new Error('Service Unavailable'), { response: { status: 503 } })), 250)));
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 200)).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('honors a Retry-After header on 429 (waits at least that long before the retry)', async () => {
    mockPost
      .mockRejectedValueOnce(Object.assign(new Error('Too Many Requests'), {
        response: { status: 429, headers: { 'retry-after': '1' } },
      }))
      .mockResolvedValue({ data: '{"organic": [{"link":"https://x.com","title":"t"}]}' });
    const { tryDirectBrightData } = load();
    const t0 = Date.now();
    const out = await tryDirectBrightData('search_engine', { query: 'q' });
    expect(out).toContain('"organic"');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(950); // ≥ Retry-After (1s), not the 400ms base
  });

  it('scrape_batch shares one retry budget: a batch-wide 429 storm is capped, not multiplied', async () => {
    mockPost.mockRejectedValue(Object.assign(new Error('Too Many Requests'), { response: { status: 429 } }));
    const { tryDirectBrightData } = load();
    const urls = ['https://a.com', 'https://b.com', 'https://c.com', 'https://d.com', 'https://e.com'];
    const out = await tryDirectBrightData('scrape_batch', { urls });
    expect(out).toContain('[scrape failed:');
    // 5 initial requests + a shared budget of 4 retries = 9 total
    // (5 URLs × 3 attempts each = 15 without the shared budget).
    expect(mockPost).toHaveBeenCalledTimes(9);
  }, 10_000);

  it('never retries our own timeout (ECONNABORTED) — a slow target is not a transient', async () => {
    mockPost.mockRejectedValue(Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' }));
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('never retries a zone/ACL rejection (DirectUpstreamError is deterministic)', async () => {
    mockPost.mockResolvedValue({ data: '', status: 200, headers: { 'x-brd-err-code': 'client_10030' } });
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });
});

describe('unfetchable targets (autonomy loop #19: a raw-IP LiteLLM endpoint was refused by policy 26× in 4 h)', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    process.env.BRIGHTDATA_API_TOKEN = 'test-token';
  });
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const load = () => require('./brightdata-direct');

  it('classifyUnfetchableTarget names raw IPs, private hosts, odd ports and bad URLs; public hostnames on 80/443 pass', () => {
    const { classifyUnfetchableTarget } = load();
    expect(classifyUnfetchableTarget('http://203.0.113.18:4000/v1/models')).toMatch(/raw IP address host 203.0.113.18/);
    expect(classifyUnfetchableTarget('http://10.0.0.5/')).toMatch(/raw IP/);
    expect(classifyUnfetchableTarget('http://[::1]/')).toMatch(/raw IP/);
    expect(classifyUnfetchableTarget('http://localhost:3000/')).toMatch(/private hostname/);
    expect(classifyUnfetchableTarget('http://box.internal/x')).toMatch(/private hostname/);
    expect(classifyUnfetchableTarget('https://example.com:8443/')).toMatch(/non-standard port 8443/);
    expect(classifyUnfetchableTarget('ftp://example.com/')).toMatch(/unsupported scheme/);
    expect(classifyUnfetchableTarget('not a url')).toMatch(/not a valid absolute URL/);
    expect(classifyUnfetchableTarget('https://example.com/path')).toBeNull();
    expect(classifyUnfetchableTarget('http://example.com:80/')).toBeNull();
  });

  it('scrape_as_markdown of a raw-IP target rejects DirectUnfetchableTargetError (a DirectEmptyBodyError — the gateway is skipped) with NO request', async () => {
    const { tryDirectBrightData, DirectUnfetchableTargetError, DirectEmptyBodyError } = load();
    await expect(tryDirectBrightData('scrape_as_markdown', { url: 'http://203.0.113.18:4000/v1/models' })).rejects.toBeInstanceOf(DirectUnfetchableTargetError);
    await expect(tryDirectBrightData('scrape_as_markdown', { url: 'http://203.0.113.18:4000/v1/models' })).rejects.toBeInstanceOf(DirectEmptyBodyError);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('scrape_batch skips unfetchable URLs inline (with the sandbox hint) and still fetches the fetchable ones', async () => {
    mockPost.mockResolvedValue({ data: 'md-ok' });
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('scrape_batch', { urls: ['https://a.com', 'http://10.1.2.3:9000/x'] });
    expect(out).toContain('md-ok');
    expect(out).toContain('[scrape failed: unfetchable target: raw IP address host 10.1.2.3 — read it from the sandbox with run_command curl]');
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('a policy_20020 upstream refusal memoizes the HOST: the next scrape of that host fails fast as unfetchable without a request', async () => {
    mockPost.mockResolvedValue({ status: 200, data: '', headers: { 'x-brd-err-code': 'policy_20020', 'x-brd-err': 'target blocked by policy' } });
    const { tryDirectBrightData, classifyUnfetchableTarget, DirectUnfetchableTargetError } = load();
    expect(await tryDirectBrightData('scrape_as_markdown', { url: 'https://blocked.example.org/page' })).toBeNull(); // upstream → null (gateway may try)
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(classifyUnfetchableTarget('https://blocked.example.org/other')).toMatch(/refused this host by policy/);
    await expect(tryDirectBrightData('scrape_as_markdown', { url: 'https://blocked.example.org/other' })).rejects.toBeInstanceOf(DirectUnfetchableTargetError);
    expect(mockPost).toHaveBeenCalledTimes(1); // no second request
  });

  it('directScreenshotPng of an unfetchable target returns null without a request', async () => {
    const { directScreenshotPng } = load();
    expect(await directScreenshotPng('http://203.0.113.18:4000/v1/models')).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('unfetchableGuidance names the URL, the reason and the run_command curl alternative', () => {
    const { unfetchableGuidance } = load();
    const g = unfetchableGuidance('http://203.0.113.18:4000/v1/models', 'raw IP address host 203.0.113.18');
    expect(g.startsWith('[unfetchable target]')).toBe(true);
    expect(g).toContain('raw IP address host');
    expect(g).toContain("run_command: curl -sS --max-time 20 'http://203.0.113.18:4000/v1/models'");
  });
});

// ── PE-06 (2026-09-28): the direct tier names WHY it missed ───────────────────
describe('direct-tier miss class (backlog audit PE-06): every null carries a DirectMissInfo through opts.onMiss', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    process.env.BRIGHTDATA_API_TOKEN = 'test-token';
  });
  function load() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./brightdata-direct');
  }

  // LOG-SIGNAL FAMILY PIN — ticket da74ae16 (2026-11-13): the direct-tier miss
  // classes persist at warn so triage stays actionable. A structured-but-resultless
  // body is NAMED (json_no_organic at brightdata-direct.ts:186 / json_malformed at
  // :188 / html at :194) rather than silently collapsed; UNPARSEABLE text still
  // falls through to 'other' at :195 — this suite asserts both shapes below. A
  // future change that silences or relaxes the class fails here first.
  it('classifySerpBody: consent / captcha / redirect / html / json shapes / other', () => {
    const { classifySerpBody } = load();
    expect(classifySerpBody('<html><body>Before you continue to Google … consent.google.com</body></html>')).toBe('consent');
    expect(classifySerpBody('<html>Our systems have detected unusual traffic … recaptcha</html>')).toBe('captcha');
    expect(classifySerpBody('<html><head><meta http-equiv="refresh" content="0;url=https://x"></head></html>')).toBe('redirect');
    expect(classifySerpBody('<!DOCTYPE html><html><body>hello</body></html>')).toBe('html');
    expect(classifySerpBody('{"general":{"query":"q"},"results":[]}')).toBe('json_no_organic');
    expect(classifySerpBody('{"general":')).toBe('json_malformed');
    expect(classifySerpBody('plain text nobody expected')).toBe('other');
    expect(classifySerpBody('')).toBe('other');
  });

  it('classifyDirectMiss maps every failure family to a stable class', () => {
    const { classifyDirectMiss, DirectUpstreamError, DirectEmptyBodyError, DirectSerpShapeError } = load();
    expect(classifyDirectMiss(new DirectUpstreamError('policy_20020', 200, 'refused'))).toEqual({ class: 'upstream_policy_20020', status: 200, code: 'policy_20020' });
    expect(classifyDirectMiss(new DirectSerpShapeError('captcha'))).toEqual({ class: 'serp_captcha', detail: 'captcha' });
    expect(classifyDirectMiss(new DirectEmptyBodyError('empty'))).toEqual({ class: 'empty_body' });
    expect(classifyDirectMiss({ code: 'ECONNABORTED', message: 'timeout of 60000ms exceeded' })).toEqual({ class: 'timeout', code: 'ECONNABORTED' });
    expect(classifyDirectMiss({ response: { status: 502 }, message: 'Request failed' })).toEqual({ class: 'http_502', status: 502 });
    expect(classifyDirectMiss({ code: 'ECONNRESET', message: 'socket hang up' })).toEqual({ class: 'net_ECONNRESET', code: 'ECONNRESET' });
    expect(classifyDirectMiss(new Error('something odd'))).toEqual({ class: 'error', detail: 'something odd' });
    expect(classifyDirectMiss(undefined).class).toBe('error');
  });

  it('a SERP with no organic key → onMiss serp_<bodyClass> (the old "missing organic results" message survives, now with the class)', async () => {
    mockPost.mockResolvedValue({ data: '<html>Our systems have detected unusual traffic</html>' });
    const { tryDirectBrightData } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(onMiss).toHaveBeenCalledTimes(1);
    expect(onMiss).toHaveBeenCalledWith(expect.objectContaining({ class: 'serp_captcha', detail: 'captcha' }));
    const logger = require('../../utils/logger').default;
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('direct SERP response missing organic results (captcha)'), expect.anything());
  });

  it('empty body (search) → empty_body; upstream header → upstream_<code>; timeout → timeout; token absent → no_token', async () => {
    const { tryDirectBrightData } = load();
    let onMiss = jest.fn();
    mockPost.mockResolvedValue({ data: '' });
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(onMiss).toHaveBeenCalledWith(expect.objectContaining({ class: 'empty_body' }));

    onMiss = jest.fn();
    mockPost.mockResolvedValue({ data: '', status: 200, headers: { 'x-brd-err-code': 'client_10030', 'x-brd-err': 'ip_forbidden' } });
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(onMiss).toHaveBeenCalledWith(expect.objectContaining({ class: 'upstream_client_10030', status: 200, code: 'client_10030' }));

    onMiss = jest.fn();
    mockPost.mockRejectedValue({ code: 'ECONNABORTED', message: 'timeout of 60000ms exceeded' });
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(onMiss).toHaveBeenCalledWith(expect.objectContaining({ class: 'timeout', code: 'ECONNABORTED' }));
    onMiss = jest.fn();
    delete process.env.BRIGHTDATA_API_TOKEN;
    jest.resetModules();
    const fresh = load();
    expect(await fresh.tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(onMiss).toHaveBeenCalledWith({ class: 'no_token' });
  });

  it('a successful call never reports a miss, and a throwing onMiss never breaks the call', async () => {
    mockPost.mockResolvedValue({ data: '{"organic": [{"link":"https://x.com","title":"t"}]}' });
    const { tryDirectBrightData } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toContain('"organic"');
    expect(onMiss).not.toHaveBeenCalled();
    mockPost.mockResolvedValue({ data: '' });
    const boom = jest.fn(() => { throw new Error('telemetry bug'); });
    await expect(tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss: boom })).resolves.toBeNull();
  });

  it('scrape_as_markdown deterministic empty still THROWS (contract #85) and reports no miss (the caller records it as deterministic)', async () => {
    mockPost.mockResolvedValue({ data: '' });
    const { tryDirectBrightData, DirectEmptyBodyError } = load();
    const onMiss = jest.fn();
    await expect(tryDirectBrightData('scrape_as_markdown', { url: 'https://example.com/a' }, 60_000, { onMiss })).rejects.toBeInstanceOf(DirectEmptyBodyError);
    expect(onMiss).not.toHaveBeenCalled();
  });
});

// ── Log-signal family lane — ticket 8843b3bd (2026-10-27) ──────────────────────
// Characterization pin: 67 rows/24h of
//   BrightData direct: search_engine failed:  direct SERP response missing
//   organic results (json_no_organic)
// (the RAW row carries a DOUBLE space — the empty HTTP-status slot in the
// generic warn template; the sweep's fingerprint collapses it). The emitting
// site is THIS module's own SERP sanity check: a 200 body that parses as JSON
// but carries no "organic" key throws DirectSerpShapeError('json_no_organic')
// — a deterministic content shape, NOT retryable (isRetryableBdError has no
// HTTP status to match), so ONE warn per engine, a serp_json_no_organic miss
// row, and null → the gateway tier answers. Designed failover observability,
// not a defect: silence or a retry LOOP on the SAME engine here is exactly what
// the PE-06/#85 contract forbids. Since ticket c58d3cdd the shape costs ONE
// extra POST on the OTHER engine (engine failover), never a same-engine retry.
describe('log-signal 8843b3bd — the json_no_organic SERP shape is designed failover observability (one warn per engine, gateway failover)', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    process.env.BRIGHTDATA_API_TOKEN = 'test-token';
  });
  function load() {
    // re-require after env is set (module reads env at import)
    return require('./brightdata-direct');
  }

  it('REPLAYS the prod row: a JSON body with no "organic" key is not retried on the same engine, logs the exact double-space warn, reports the miss class, and returns null for the gateway tier', async () => {
    mockPost.mockResolvedValue({ data: '{"general":{"query":"q"},"results":[]}' });
    const { tryDirectBrightData, DirectSerpShapeError, classifyDirectMiss } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    // TWO posts = google then bing (engine failover, c58d3cdd) — NOT a retry
    // storm: each engine is asked exactly once, and neither is asked twice.
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[0][1].url).toContain('google.com/search');
    expect(mockPost.mock.calls[1][1].url).toContain('bing.com/search');
    const logger = require('../../utils/logger').default;
    expect(logger.warn).toHaveBeenCalledWith(
      'BrightData direct: search_engine failed:  direct SERP response missing organic results (json_no_organic)',
      { source: 'brightdata-direct', tool: 'search_engine' },
    );
    expect(onMiss).toHaveBeenCalledWith(expect.objectContaining({ class: 'serp_json_no_organic', detail: 'json_no_organic' }));
    // the classifier the web_fetch_path row records (directClass) for this shape
    expect(classifyDirectMiss(new DirectSerpShapeError('json_no_organic'))).toEqual({ class: 'serp_json_no_organic', detail: 'json_no_organic' });
    expect((logger.error as jest.Mock).mock.calls).toHaveLength(0); // warn level — the sweep reads warn+
  });
});

/**
 * ENGINE FAILOVER (ticket c58d3cdd, 2026-11-09).
 *
 * THE REPORT: a user in a live chat read "the search service was unavailable".
 * The backend was up — the DIRECT tier asked Google and only Google, and a
 * Google bot-block ended the direct attempt, so every search paid the slow MCP
 * gateway round trip (which also times out under load: the user's turn sat
 * there and then degraded).
 *
 * MEASURED, live, same unlocker zone, same four queries: google 1/4 answered,
 * bing 4/4. Prod telemetry agreed: `directMissRate` 0.70-0.82 with
 * `directClass` serp_other / serp_json_no_organic, 222 app_error_logs rows/24 h
 * of "direct SERP response missing organic results".
 *
 * The fix is ONE extra attempt on the OTHER engine, and only for a SHAPE miss
 * (a block page or an empty SERP — `DirectSerpShapeError`). A zone, ACL, or
 * network failure answers identically on the next engine, so those still fail
 * fast to the gateway instead of doubling the budget.
 */
describe('engine failover (ticket c58d3cdd) — a Google block/captcha SERP retries ONCE on Bing before the gateway tier', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    process.env.BRIGHTDATA_API_TOKEN = 'test-token';
  });
  function load() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./brightdata-direct');
  }

  it('serpEngineLadder: google → [google, bing]; an explicit bing request never falls BACK to the flakier engine', () => {
    const { serpEngineLadder } = load();
    expect(serpEngineLadder('google')).toEqual(['google', 'bing']);
    expect(serpEngineLadder('bing')).toEqual(['bing']);
  });

  it('google blocked (captcha) → bing answers → the SEARCH SUCCEEDS (the user-visible fix)', async () => {
    mockPost
      .mockResolvedValueOnce({ data: '<html>Our systems have detected unusual traffic — recaptcha</html>' })
      .mockResolvedValueOnce({ data: '{"organic":[{"link":"https://real.example/a","title":"winner deck"}]}' });
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('search_engine', { query: 'one piece tcg winner deck' });
    expect(out).toContain('real.example');
    expect(mockPost.mock.calls[0][1].url).toContain('google.com/search');
    expect(mockPost.mock.calls[1][1].url).toContain('bing.com/search');
  });

  it('google returns an organic-less JSON body → bing answers → success (the exact prod shape: json_no_organic)', async () => {
    mockPost
      .mockResolvedValueOnce({ data: '{"general":{"query":"q"},"results":[]}' })
      .mockResolvedValueOnce({ data: '{"organic":[{"link":"https://real.example/b"}]}' });
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' })).toContain('real.example');
  });

  it('both engines blocked → null (the gateway tier still gets its turn) and the LAST shape class is what telemetry reports', async () => {
    mockPost
      .mockResolvedValueOnce({ data: '<html>recaptcha unusual traffic</html>' })
      .mockResolvedValueOnce({ data: '{"general":{}}' });
    const { tryDirectBrightData } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(onMiss).toHaveBeenCalledWith(expect.objectContaining({ class: 'serp_json_no_organic', detail: 'json_no_organic' }));
  });

  it('a zone/config rejection does NOT fail over — it fails fast to the gateway (no doubled budget)', async () => {
    mockPost.mockResolvedValue({ data: '', status: 200, headers: { 'x-brd-err-code': 'client_10030', 'x-brd-err': 'ip_forbidden' } });
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss: jest.fn() })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1); // upstream rejection — engine choice cannot change it
  });

  it('our own timeout does NOT fail over — ECONNABORTED fails fast to the gateway', async () => {
    mockPost.mockRejectedValue(Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' }));
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss: jest.fn() })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('an explicit engine:bing request is a single attempt — a bing block never falls back to google', async () => {
    mockPost.mockResolvedValue({ data: '<html>recaptcha</html>' });
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q', engine: 'bing' }, 60_000, { onMiss: jest.fn() })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].url).toContain('bing.com/search');
  });

  // ── B1 (reviewer, c58d3cdd): the DOMINANT block shape is a ZERO-BYTE body
  // stamped on the THIRD header spelling. A live probe of the prod zone caught
  // it verbatim: `x-brd-error: redirect location was rejected`,
  // `x-brd-error-code: captcha`, `x-brd-status-code: 502`, 0 bytes. The code
  // read only `x-brd-err-code` / `x-brd-err_code`, so that shape fell to
  // DirectEmptyBodyError — NOT a shape error — and the failover never fired.
  // Six of eight live Google queries took exactly this path. These cases pin
  // the classification AND the failover for it.
  it('a zero-byte 200 stamped x-brd-error-code: captcha is a SHAPE miss (not an empty body) and fails over to bing', async () => {
    mockPost
      .mockResolvedValueOnce({
        data: '',
        status: 200,
        headers: { 'x-brd-error': 'redirect location was rejected', 'x-brd-error-code': 'captcha', 'x-brd-status-code': '502' },
      })
      .mockResolvedValueOnce({ data: '{"organic":[{"link":"https://real.example/c"}]}' });
    const { tryDirectBrightData, classifyDirectMiss, DirectSerpShapeError } = load();
    const out = await tryDirectBrightData('search_engine', { query: 'q' });
    expect(out).toContain('real.example'); // the user-visible fix, on the shape that actually happens
    expect(mockPost.mock.calls[0][1].url).toContain('google.com/search');
    expect(mockPost.mock.calls[1][1].url).toContain('bing.com/search');
    // the class telemetry records for this shape — never "empty_body"
    expect(classifyDirectMiss(new DirectSerpShapeError('captcha'))).toEqual({ class: 'serp_captcha', detail: 'captcha' });
  });

  it('x-brd-error-code: expect_body also fails over (the second block code seen live)', async () => {
    mockPost
      .mockResolvedValueOnce({ data: '', status: 200, headers: { 'x-brd-error-code': 'expect_body', 'x-brd-status-code': '502' } })
      .mockResolvedValueOnce({ data: '{"organic":[{"link":"https://real.example/d"}]}' });
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' })).toContain('real.example');
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it('both engines blocked via x-brd-error-code → null, and the reported class is serp_captcha (not empty_body)', async () => {
    mockPost.mockResolvedValue({ data: '', status: 200, headers: { 'x-brd-error-code': 'captcha', 'x-brd-status-code': '502' } });
    const { tryDirectBrightData } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(2); // google AND bing, each once
    expect(onMiss).toHaveBeenCalledWith(expect.objectContaining({ class: 'serp_captcha', detail: 'captcha' }));
  });

  it('a ZONE rejection on the third spelling still fails fast — a config error is never the failover class', async () => {
    mockPost.mockResolvedValue({ data: '', status: 200, headers: { 'x-brd-error-code': 'client_10002', 'x-brd-status-code': '407' } });
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss: jest.fn() })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1); // zone — the next engine cannot heal config
  });

  it('the total ladder budget is ONE ceiling (timeoutMs × factor), not one per engine', async () => {
    // A slow first engine must not hand the second a fresh full timeout. The
    // pre-review arithmetic subtracted elapsed time cumulatively while bdRequest
    // ALSO multiplied by the factor, overrunning the caller by ~1.5-2x.
    const seen: number[] = [];
    mockPost.mockImplementation(async () => {
      seen.push(1);
      await new Promise((r) => setTimeout(r, 40));
      throw Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' });
    });
    const { tryDirectBrightData } = load();
    const t0 = Date.now();
    await tryDirectBrightData('search_engine', { query: 'q' }, 300, { onMiss: jest.fn() });
    const elapsed = Date.now() - t0;
    // 300ms budget × the existing 1.5 factor = ~450ms ceiling, plus slack for
    // the retry/backoff jitter. A per-engine reset would blow well past this.
    expect(seen.length).toBeLessThanOrEqual(3);
    expect(elapsed).toBeLessThan(1_500);
  });

  // ── RESIDUAL (ticket c58d3cdd, 2026-11-09): a ZERO-BYTE SERP that carries NO
  // recognised error header. The header classification (above) catches the
  // blocks the vendor stamps; this is the shape it does NOT stamp, and it was
  // still ending the direct attempt — `directClass:"empty_body"` dominated the
  // post-fix telemetry (`directMissRate` 0.875-0.9, `winner:"gateway"`). An
  // empty body is band-agnostic trivia about the ENGINE, so the ladder earns
  // one more engine — inside the SAME wall, never a fresh budget.
  it('a zero-byte SERP with NO error header now fails over to bing (the residual class)', async () => {
    mockPost
      .mockResolvedValueOnce({ data: '', status: 200, headers: {} })
      .mockResolvedValueOnce({ data: '{"organic":[{"link":"https://real.example/e"}]}' });
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('search_engine', { query: 'q' });
    expect(out).toContain('real.example'); // the user-visible fix, on the residual shape
    expect(mockPost.mock.calls[0][1].url).toContain('google.com/search');
    expect(mockPost.mock.calls[1][1].url).toContain('bing.com/search');
  });

  it('both engines empty → null for the gateway tier, and telemetry reports the TRUTHFUL class empty_body', async () => {
    mockPost.mockResolvedValue({ data: '', status: 200, headers: {} });
    const { tryDirectBrightData } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(2); // google AND bing, each once — not a retry storm
    expect(onMiss).toHaveBeenCalledWith(expect.objectContaining({ class: 'empty_body' }));
  });

  it('an explicit engine:bing empty body is a SINGLE attempt — never a fallback to the flakier engine', async () => {
    mockPost.mockResolvedValue({ data: '', status: 200, headers: {} });
    const { tryDirectBrightData } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q', engine: 'bing' }, 60_000, { onMiss: jest.fn() })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].url).toContain('bing.com/search');
  });

  it('a vendor 429 failed_query_rejected is NOT retried and NOT failed over (owner constraint)', async () => {
    // This is QUOTA, not an engine refusal: the sibling engine cannot heal it
    // and the sd:serp reply is wave-level. It arrives as a header → classified
    // DirectUpstreamError → outside SERP_BLOCK_CODES → fails fast.
    mockPost.mockResolvedValue({
      data: '',
      status: 429,
      headers: { 'x-brd-error-code': 'failed_query_rejected', 'x-brd-status-code': '429' },
    });
    const { tryDirectBrightData, classifyDirectMiss } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1); // no retry, no failover
    const miss = onMiss.mock.calls[0][0];
    expect(miss.class).toBe('upstream_failed_query_rejected');
    expect(miss.class).not.toContain('empty_body');
    expect(classifyDirectMiss).toBeDefined();
  });

  it('the empty-body rung stays inside the ORIGINAL wall — it does not buy a second full timeout', async () => {
    // First engine burns most of the budget and answers EMPTY (not a timeout):
    // the second rung must be squeezed into what is left of the same wall.
    const seen: Array<{ url: string; timeout: number }> = [];
    mockPost.mockImplementation(async (url: string, body: any, cfg: any) => {
      seen.push({ url: body.url, timeout: cfg.timeout });
      if (body.url.includes('google')) {
        await new Promise((r) => setTimeout(r, 250));
        return { data: '', status: 200, headers: {} };
      }
      return { data: '{"organic":[{"link":"https://real.example/f"}]}' };
    });
    const { tryDirectBrightData } = load();
    const t0 = Date.now();
    const out = await tryDirectBrightData('search_engine', { query: 'q' }, 300, { onMiss: jest.fn() });
    const elapsed = Date.now() - t0;
    expect(out).toContain('real.example');
    expect(seen).toHaveLength(2);
    // 300 × 1.5 = 450ms wall; 250ms already spent, so rung 2 gets the remainder
    // divided back out of the factor — strictly less than the first rung.
    expect(seen[1].timeout).toBeLessThan(seen[0].timeout);
    expect(elapsed).toBeLessThan(1_500);
  });

  // ── RUNG ATTRIBUTION (ticket c58d3cdd, 2026-11-09) ─────────────────────────
  // The ladder used to rethrow ONLY its last error, so `directClass` reported the
  // final rung's class and the triggering rung was destroyed. A rung-0 google
  // `timeout` and a rung-1 bing `timeout` after a FAST rung-0 `empty_body` were
  // therefore byte-identical on the web_fetch_path row — the exact ambiguity that
  // blocked the c58d3cdd outcome read (was the ladder hanging, or was this the
  // pre-existing hedge path?). These two tests pin the discriminator.
  it('a rung-0 timeout does NOT fail over and is traced as ONE rung (the ladder never ran)', async () => {
    mockPost.mockRejectedValue(Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' }));
    const { tryDirectBrightData } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1); // timeout is NOT engine-specific — no bing rung
    const miss = onMiss.mock.calls[0][0];
    expect(miss.class).toBe('timeout');
    expect(miss.rungs).toHaveLength(1);
    expect(miss.rungs[0].engine).toBe('google');
    expect(miss.rungs[0].class).toBe('timeout');
    // no failover edge — this row proves OUR ladder never engaged
    expect(miss.failoverFrom).toBeUndefined();
  });

  it('a FAST rung-0 empty_body that then hangs on rung 1 is traced as TWO rungs with the failover edge', async () => {
    // The regression shape this ticket exists for: google answers empty at once,
    // so the ladder earns its bing rung — and THAT rung burns the wall. Without
    // the trace this row is indistinguishable from the single-rung timeout above.
    const seen: string[] = [];
    mockPost.mockImplementation(async (_url: string, body: any) => {
      seen.push(body.url);
      if (body.url.includes('google')) return { data: '', status: 200, headers: {} }; // instant empty
      throw Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' });
    });
    const { tryDirectBrightData } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    expect(seen).toHaveLength(2); // both engines were tried
    const miss = onMiss.mock.calls[0][0];
    // `class` is still the LAST rung's (unchanged contract) — but now attributable.
    expect(miss.class).toBe('timeout');
    expect(miss.failoverFrom).toBe('google');
    expect(miss.rungs).toHaveLength(2);
    expect(miss.rungs[0]).toEqual(expect.objectContaining({ engine: 'google', class: 'empty_body' }));
    expect(miss.rungs[1]).toEqual(expect.objectContaining({ engine: 'bing', class: 'timeout' }));
    // the rung time is the hang discriminator, not an inference
    expect(typeof miss.rungs[1].ms).toBe('number');
  });

  // ── FAILOVER-RUNG CAP (ticket c58d3cdd, 2026-11-09) ────────────────────────
  // The trace proved the rung-1 bing hang was real; this pins the fix. A rung-0
  // engine-specific miss answers in ~150–2,400 ms in production, so the failover
  // rung must NOT inherit the whole remaining wall: pre-fix, the rung-1 bing
  // attempt inherited ~60 s and production burned ~29 s on it (directMs 30–45 s).
  it('caps a failover rung at 15s while rung 0 keeps the caller timeout (c58d3cdd; raised 2026-11-15 — a measured 7.4 s SUCCESSFUL bing rung was severed by the 6 s cap)', async () => {
    const seen: Array<{ url: string; timeout: number }> = [];
    mockPost.mockImplementation(async (_u: string, body: any, cfg: any) => {
      seen.push({ url: body.url, timeout: cfg.timeout });
      if (body.url.includes('google')) return { data: '', status: 200, headers: {} }; // instant empty
      throw Object.assign(new Error('timeout of 6000ms exceeded'), { code: 'ECONNABORTED' });
    });
    const { tryDirectBrightData, BD_SERP_FAILOVER_RUNG_CAP_MS } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toBeNull();
    // The cap was RAISED 6 s -> 15 s (self-host incident, 2026-11-15): the
    // miss-only rung trace hid SLOW SUCCESSES — a bing rung answering a valid
    // organic SERP at ~7.4 s was severed ~1.4 s before landing. Pin the band
    // around the new ceiling so a future change is a deliberate act.
    expect(BD_SERP_FAILOVER_RUNG_CAP_MS).toBe(15_000);
    expect(BD_SERP_FAILOVER_RUNG_CAP_MS).toBeGreaterThanOrEqual(12_000);
    expect(BD_SERP_FAILOVER_RUNG_CAP_MS).toBeLessThanOrEqual(15_000);
    expect(seen).toHaveLength(2);
    // rung 0 is the ONLY rung the caller sized — untouched.
    expect(seen[0].timeout).toBe(60_000);
    // rung 1: the wall would have offered ~60s; the cap clamps it to 6s exactly.
    expect(seen[1].timeout).toBe(BD_SERP_FAILOVER_RUNG_CAP_MS);
    // attribution is unchanged by the cap: the capped rung still reports its
    // REAL class and the failover edge, so the c58d3cdd read stays answerable.
    const miss = onMiss.mock.calls[0][0];
    expect(miss.class).toBe('timeout');
    expect(miss.failoverFrom).toBe('google');
    expect(miss.rungs).toHaveLength(2);
    expect(miss.rungs[1]).toEqual(expect.objectContaining({ engine: 'bing', class: 'timeout' }));
    expect(miss.rungs[1].ms).toBeLessThan(BD_SERP_FAILOVER_RUNG_CAP_MS);
  });

  it('the cap is a CEILING, not a floor — a small budget still gives the rung only its remainder (ticket c58d3cdd)', async () => {
    // Rung 0 burns 300ms of an 800ms caller timeout, so the wall's remainder is
    // the binding constraint and the 6s cap must NOT lift the rung up to itself.
    const seen: Array<{ url: string; timeout: number }> = [];
    mockPost.mockImplementation(async (_u: string, body: any, cfg: any) => {
      seen.push({ url: body.url, timeout: cfg.timeout });
      if (body.url.includes('google')) {
        await new Promise((r) => setTimeout(r, 300));
        return { data: '', status: 200, headers: {} };
      }
      throw Object.assign(new Error('timeout of 600ms exceeded'), { code: 'ECONNABORTED' });
    });
    const { tryDirectBrightData, BD_SERP_FAILOVER_RUNG_CAP_MS } = load();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 800, { onMiss: jest.fn() })).toBeNull();
    expect(seen).toHaveLength(2);
    expect(seen[0].timeout).toBe(800);
    // remainder/1.5 ≈ 600ms — strictly the smaller side of the min(), and far
    // below the cap, which is exactly what "ceiling, not floor" means.
    expect(seen[1].timeout).toBeLessThan(seen[0].timeout);
    expect(seen[1].timeout).toBeLessThan(BD_SERP_FAILOVER_RUNG_CAP_MS);
  });

  it('a successful failover records NO trace (the ladder resolved; no miss row is written)', async () => {
    mockPost
      .mockResolvedValueOnce({ data: '', status: 200, headers: {} })
      .mockResolvedValueOnce({ data: '{"organic":[{"link":"https://real.example/g"}]}' });
    const { tryDirectBrightData } = load();
    const onMiss = jest.fn();
    expect(await tryDirectBrightData('search_engine', { query: 'q' }, 60_000, { onMiss })).toContain('real.example');
    expect(onMiss).not.toHaveBeenCalled();
  });
});

// ── c58d3cdd (2026-11-10): cap the DIRECT-scrape attempt ceiling ──
// The default was 60 s per attempt × BD_TOTAL_BUDGET_FACTOR 1.5 = a 90 s wall.
// Post-deploy production rows carry directMs:60008 / directClass:"timeout" —
// the 60 s ceiling firing while the hedged gateway then took ~91 s end-to-end.
describe('scrape direct attempt ceiling (ticket c58d3cdd)', () => {

  it('reddit scrape_as_markdown REACHES the reddit reader (PR #44 review r1: the playbook refuse made the reader unreachable dead code)', async () => {
    // FAIL-FIRST PIN: at head 3f009cce the playbook hard-refused reddit.com in
    // classifyUnfetchableTarget, which tryDirectBrightData consults BEFORE
    // directScrapeMarkdown — so the reddit reader (reddit-direct.ts), its
    // fixtures and the 45 s wall were UNREACHABLE. This pin holds the seam:
    // a reddit URL must reach the HTTP layer with format:'raw' (the reader's
    // raw fetch) and return the locally-parsed markdown, never
    // DirectUnfetchableTargetError.
    const { readFileSync } = require('fs');
    const { join } = require('path');
    const feedHtml = readFileSync(join(__dirname, '__fixtures__/reddit-feed.html'), 'utf8');
    mockPost.mockResolvedValue({ data: feedHtml });
    const { tryDirectBrightData } = load();
    const out = await tryDirectBrightData('scrape_as_markdown', { url: 'https://www.reddit.com/r/MachineLearning/' }, 45_000);
    expect(out).toBeTruthy();
    expect(out).toContain('r/MachineLearning');
    // the reader's contract: ONE raw unlocker request, no data_format:'markdown'
    expect(mockPost).toHaveBeenCalledTimes(1);
    const body = mockPost.mock.calls[0][1];
    expect(body.format).toBe('raw');
    expect(body.data_format).toBeUndefined();
  });
  beforeEach(() => {
    jest.resetModules();
    mockPost.mockReset();
    process.env.BRIGHTDATA_API_TOKEN = 'test-token';
    delete process.env.WEB_DIRECT_SCRAPE_TIMEOUT_MS;
  });
  function load() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./brightdata-direct');
  }
  const sentTimeout = () => mockPost.mock.calls[0][2].timeout;

  it('a DEFAULT scrape is capped at 12 s (was 60 s), so the gateway can win inside the wall', async () => {
    mockPost.mockResolvedValue({ data: '# Page\ncontent' });
    const { tryDirectBrightData, WEB_DIRECT_SCRAPE_TIMEOUT_MS } = load();
    expect(WEB_DIRECT_SCRAPE_TIMEOUT_MS).toBe(12_000);
    await tryDirectBrightData('scrape_as_markdown', { url: 'https://example.com' });
    expect(sentTimeout()).toBe(12_000);
  });

  it('an EXPLICIT caller override is never capped (the browser agent / web_pipe use a 45 s window)', async () => {
    mockPost.mockResolvedValue({ data: '# Page\ncontent' });
    const { tryDirectBrightData } = load();
    await tryDirectBrightData('scrape_as_markdown', { url: 'https://example.com' }, 45_000);
    expect(sentTimeout()).toBe(45_000);
  });

  it('REDDIT (review r2-B2): a reddit shape change yields ONE call and the HONEST empty contract — never a second markdown-conversion request returning the dead shell as success', async () => {
    // FAIL-FIRST PIN. At repair head e08c21c a null reddit parse fell through
    // to the generic path — a SECOND unlocker request with data_format:
    // 'markdown' (measured dead for reddit: the 123-char shell) — and
    // returned that shell as a successful string. The honest contract is the
    // empty body (DirectEmptyBodyError semantics: the gateway tier may still
    // serve the call), burned calls: exactly ONE.
    mockPost.mockResolvedValue({ data: '<div>reddit html shape changed beyond recognition</div>' }); // parse yields null
    const { tryDirectBrightData, DirectEmptyBodyError: DEB } = load();
    await expect(tryDirectBrightData('scrape_as_markdown', { url: 'https://www.reddit.com/r/MachineLearning/' }, 45_000))
      .rejects.toBeInstanceOf(DEB);
    expect(mockPost).toHaveBeenCalledTimes(1); // the raw reader fetch ONLY
    const body = mockPost.mock.calls[0][1];
    expect(body.data_format).toBeUndefined();
  });

  it('REDDIT (review r2-B3): the persistent refusal memory binds on ENV-token deployments too — resolveDirectBrightDataCreds with an env token still hydrates the store-backed refusal map', async () => {
    // FAIL-FIRST PIN. At repair head e08c21c bindInstanceStore() sat AFTER
    // the env early-return in resolveDirectBrightDataCreds, so on an
    // env-token deployment (the common shape) _store stayed null: observed
    // refusals never persisted and never hydrated across processes. Contract:
    // an env-token resolution STILL binds the instance store and hydrates it
    // (storeGet reached) — the store bind must precede the env early-return.
    process.env.DATABASE_URL = 'postgresql://test';
    process.env.BRIGHTDATA_API_TOKEN = 'test-token'; // env creds → early-return path
    mockStoreGet.mockClear();
    try {
      const { resolveDirectBrightDataCreds } = load();
      const creds = await resolveDirectBrightDataCreds();
      expect(creds?.source).toBe('env');
      await new Promise((r) => setTimeout(r, 20)); // the bind is fire-and-forget
      expect(mockStoreGet).toHaveBeenCalled();     // the store was bound AND read
    } finally {
      delete process.env.DATABASE_URL;
    }
  });

  it('WEB_DIRECT_SCRAPE_TIMEOUT_MS tunes the default; search is NOT affected by the scrape cap', async () => {
    process.env.WEB_DIRECT_SCRAPE_TIMEOUT_MS = '8000';
    mockPost.mockResolvedValue({ data: '# Page\ncontent' });
    expect(sentTimeout).toBeDefined();
    const { tryDirectBrightData } = load();
    await tryDirectBrightData('scrape_as_markdown', { url: 'https://example.com' });
    expect(sentTimeout()).toBe(8_000);
    // search keeps its own 60 s default — the cap is scrape-only on purpose
    mockPost.mockReset();
    mockPost.mockResolvedValue({ data: '{"organic":[{"link":"https://x.example"}]}' });
    await tryDirectBrightData('search_engine', { query: 'q' });
    expect(mockPost.mock.calls[0][2].timeout).toBe(60_000);
  });

  it('Wave 9B Class 4.1: bdHttpsAgent is bounded and BD_MAX_INFLIGHT (16) semaphore caps bursts with abort-safe waiter cleanup', async () => {
    const {
      tryDirectBrightData,
      bdHttpsAgent,
      BD_MAX_INFLIGHT,
      __getBdInflightForTest,
    } = load();
    expect((bdHttpsAgent as any).keepAlive).toBe(true);
    expect(bdHttpsAgent.maxSockets).toBe(24);
    expect((bdHttpsAgent as any).maxTotalSockets).toBe(64);
    expect(BD_MAX_INFLIGHT).toBe(16);

    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    mockPost.mockImplementation((_u: string, _b: any, cfg: any) => {
      expect(cfg.httpsAgent).toBe(bdHttpsAgent);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        resolvers.push(() => {
          inFlight -= 1;
          resolve({ status: 200, data: 'markdown body '.repeat(30), headers: {} });
        });
      });
    });

    // Launch 24 concurrent calls: 16 enter axios.post, 8 queue on the semaphore
    const abortControllers = Array.from({ length: 24 }, () => new AbortController());
    const calls = abortControllers.map((ac, i) =>
      tryDirectBrightData('scrape_as_markdown', { url: `https://host-${i}.example/p` }, 45_000, { signal: ac.signal }),
    );
    await new Promise((r) => setImmediate(r));
    expect(maxInFlight).toBe(BD_MAX_INFLIGHT);
    expect(__getBdInflightForTest()).toBe(BD_MAX_INFLIGHT);

    // Abort 4 of the queued waiters (indices 18..21) — they exit immediately without leaking slots
    for (let i = 18; i <= 21; i++) abortControllers[i].abort();
    const abortedResults = await Promise.all(calls.slice(18, 22));
    expect(abortedResults).toEqual([null, null, null, null]);

    // Drain remaining active + queued requests
    while (resolvers.length > 0) {
      const next = resolvers.shift()!;
      next();
      await new Promise((r) => setImmediate(r));
    }
    const all = await Promise.all(calls);
    expect(all.filter((x) => typeof x === 'string')).toHaveLength(20);
    expect(maxInFlight).toBe(BD_MAX_INFLIGHT);
    expect(__getBdInflightForTest()).toBe(0);
  });
});
