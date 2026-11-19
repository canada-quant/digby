/**
 * AGT-3 — the Graph client against a scripted fetch: Retry-After honoured and
 * bounded, paging caps, nextLink origin pinning, the token never sent to a
 * download host, and Graph errors mapped to one readable line.
 */
import {
  graphRequest, graphPaged, graphDownload, graphErrorText, parseRetryAfter, buildGraphQuery, resolveGraphUrl,
  GraphApiError, __setGraphDepsForTests, MAX_RETRY_WAIT_MS, PAGE_CAP_MAX,
} from './graph-client';
import { makeFakeFetch } from './__fixtures__/fake-fetch';
import { FAKE_ACCESS_TOKEN as TOKEN, messagesPage1, messagesPage2, graphError } from './__fixtures__/graph-fixtures';

const sleeps: number[] = [];
const install = (routes: Parameters<typeof makeFakeFetch>[0]) => {
  const fake = makeFakeFetch(routes);
  __setGraphDepsForTests({ fetch: fake.fetch, sleep: async (ms) => { sleeps.push(ms); }, now: () => Date.parse('2026-11-19T10:00:00Z') });
  return fake;
};

beforeEach(() => { sleeps.length = 0; });
afterAll(() => __setGraphDepsForTests(null));

describe('request shape', () => {
  it('builds the v1.0 URL with a literal $select and the bearer token', async () => {
    const fake = install([{ match: /\/v1\.0\/me\?/, json: { id: 'x' } }]);
    await graphRequest(TOKEN, '/me', { operation: 'profile read', query: { $select: 'id,displayName', $top: 5, empty: '' } });
    expect(fake.calls[0].url).toBe('https://graph.microsoft.com/v1.0/me?$select=id%2CdisplayName&$top=5');
    expect(fake.calls[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
  });
  it('buildGraphQuery keeps $ and @microsoft.graph keys literal and encodes values', () => {
    expect(buildGraphQuery({ $search: '"q3 invoice"', '@microsoft.graph.conflictBehavior': 'rename' })).toBe('?$search=%22q3%20invoice%22&@microsoft.graph.conflictBehavior=rename');
  });
  it('a JSON body is serialised with its content type; 202 resolves undefined', async () => {
    const fake = install([{ method: 'POST', match: /sendMail$/, status: 202 }]);
    await expect(graphRequest(TOKEN, '/me/sendMail', { operation: 'mail send', method: 'POST', json: { message: { subject: 's' } } })).resolves.toBeUndefined();
    expect(fake.calls[0].headers['content-type']).toBe('application/json');
    expect(fake.calls[0].body).toEqual({ message: { subject: 's' } });
  });
});

describe('Retry-After', () => {
  it('parses delta-seconds and HTTP dates; garbage is null', () => {
    const now = Date.parse('2026-11-19T10:00:00Z');
    expect(parseRetryAfter('3', now)).toBe(3000);
    expect(parseRetryAfter('0.5', now)).toBe(500);
    expect(parseRetryAfter('Thu, 19 Nov 2026 10:00:07 GMT', now)).toBe(7000);
    expect(parseRetryAfter('Thu, 19 Nov 2026 09:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });
  it('429 then 503 then 200: waits exactly what Retry-After said, then succeeds', async () => {
    const fake = install([
      { match: /messages/, status: 429, json: graphError('TooManyRequests', 'Too many requests'), headers: { 'Retry-After': '2' } },
      { match: /messages/, status: 503, json: graphError('serviceNotAvailable', 'busy'), headers: { 'Retry-After': '1' } },
      { match: /messages/, json: { value: [] } },
    ]);
    await expect(graphRequest(TOKEN, '/me/messages', { operation: 'mail search' })).resolves.toEqual({ value: [] });
    expect(sleeps).toEqual([2000, 1000]);
    expect(fake.calls).toHaveLength(3);
  });
  it('no Retry-After header → exponential backoff (1 s, 2 s)', async () => {
    install([
      { match: /x/, status: 503, json: {} },
      { match: /x/, status: 503, json: {} },
      { match: /x/, json: { ok: 1 } },
    ]);
    await graphRequest(TOKEN, '/x', { operation: 'x' });
    expect(sleeps).toEqual([1000, 2000]);
  });
  it('is bounded by maxRetries: the 4th 429 surfaces as a rate-limited error', async () => {
    install([{ match: /x/, status: 429, json: graphError('TooManyRequests', 'slow down'), headers: { 'Retry-After': '1' }, sticky: true }]);
    const err = await graphRequest(TOKEN, '/x', { operation: 'mail search' }).catch((e) => e);
    expect(err).toBeInstanceOf(GraphApiError);
    expect(err.status).toBe(429);
    expect(sleeps).toEqual([1000, 1000, 1000]);
    expect(graphErrorText(err)).toMatch(/rate-limited by Microsoft Graph \(HTTP 429\).*try again in a minute/);
  });
  it('a Retry-After longer than the per-wait cap fails at once and says how long Graph asked for', async () => {
    const fake = install([{ match: /x/, status: 429, json: graphError('TooManyRequests', 'slow'), headers: { 'Retry-After': String(MAX_RETRY_WAIT_MS / 1000 + 50) } }]);
    const err = await graphRequest(TOKEN, '/x', { operation: 'mail search' }).catch((e) => e);
    expect(sleeps).toEqual([]);
    expect(fake.calls).toHaveLength(1);
    expect(err.retryAfterMs).toBe(MAX_RETRY_WAIT_MS + 50_000);
    expect(graphErrorText(err)).toContain(`asked to wait ${MAX_RETRY_WAIT_MS / 1000 + 50} s`);
  });
  it('never retries other statuses (a 500, a 404) or a network error', async () => {
    install([{ match: /a/, status: 500, json: graphError('generalException', 'boom') }]);
    expect((await graphRequest(TOKEN, '/a', { operation: 'a' }).catch((e) => e)).status).toBe(500);
    install([{ match: /b/, throws: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }]);
    const net = await graphRequest(TOKEN, '/b', { operation: 'mail send', method: 'POST', json: {} }).catch((e) => e);
    expect(net).toMatchObject({ status: 0, code: 'network_error' });
    expect(sleeps).toEqual([]);
  });
});

describe('paging', () => {
  it('follows @odata.nextLink and concatenates', async () => {
    const fake = install([
      { match: /\/me\/messages\?\$select/, json: messagesPage1 },
      { match: /skiptoken=FAKE-SKIP-1/, json: messagesPage2 },
    ]);
    const page = await graphPaged(TOKEN, '/me/messages', { operation: 'mail search', query: { $select: 'id', $top: 2 } });
    expect(page.items.map((m: any) => m.id)).toEqual(['AAMkFAKE-MSG-1', 'AAMkFAKE-MSG-2', 'AAMkFAKE-MSG-3']);
    expect(page).toMatchObject({ truncated: false, pages: 2 });
    expect(fake.calls[1].url).toBe(messagesPage1['@odata.nextLink']); // the nextLink verbatim, no re-appended query
  });
  it('stops at maxItems and reports truncation', async () => {
    install([{ match: /messages/, json: messagesPage1 }]);
    const page = await graphPaged(TOKEN, '/me/messages', { operation: 'mail search', maxItems: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.truncated).toBe(true);
  });
  it('stops at maxPages (clamped to PAGE_CAP_MAX) with a nextLink left over → truncated', async () => {
    const loop = { value: [{ id: 'x' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=again' };
    const fake = install([{ match: /messages/, json: loop, sticky: true }]);
    const page = await graphPaged(TOKEN, '/me/messages', { operation: 'mail search', maxPages: 999, maxItems: 500 });
    expect(page.pages).toBe(PAGE_CAP_MAX);
    expect(page.truncated).toBe(true);
    expect(fake.calls).toHaveLength(PAGE_CAP_MAX);
  });
  it('refuses a nextLink that points anywhere but https://graph.microsoft.com (the token never leaves)', async () => {
    const fake = install([{ match: /messages/, json: { value: [{ id: 'a' }], '@odata.nextLink': 'https://evil.example/steal?x=1' } }]);
    const err = await graphPaged(TOKEN, '/me/messages', { operation: 'mail search' }).catch((e) => e);
    expect(err).toMatchObject({ status: 0, code: 'refused_url' });
    expect(fake.calls).toHaveLength(1);
    expect(() => resolveGraphUrl('http://graph.microsoft.com/v1.0/me', 'x')).toThrow(GraphApiError);
    expect(() => resolveGraphUrl('https://user:pw@graph.microsoft.com/v1.0/me', 'x')).toThrow(GraphApiError);
  });
});

describe('download', () => {
  it('follows the 302 to the pre-authenticated URL WITHOUT the bearer token', async () => {
    const fake = install([
      { match: /\/content$/, status: 302, headers: { Location: 'https://contoso-my.sharepoint.example/download?tempauth=FAKE' } },
      { match: /tempauth=FAKE/, bytes: Buffer.from('hello') },
    ]);
    const buf = await graphDownload(TOKEN, '/me/drive/items/FAKE-ITEM/content', { operation: 'file download', maxBytes: 100 });
    expect(buf.toString()).toBe('hello');
    expect(fake.calls[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(fake.calls[1].headers.authorization).toBeUndefined();
  });
  it('enforces maxBytes from content-length and from the bytes received', async () => {
    install([{ match: /content/, bytes: Buffer.alloc(200) }]);
    const err = await graphDownload(TOKEN, '/me/drive/items/x/content', { operation: 'file download', maxBytes: 100 }).catch((e) => e);
    expect(err).toMatchObject({ status: 413, code: 'too_large' });
  });
  it('refuses a non-https download redirect', async () => {
    install([{ match: /content/, status: 302, headers: { Location: 'http://plain.example/file' } }]);
    expect(await graphDownload(TOKEN, '/x/content', { operation: 'file download', maxBytes: 100 }).catch((e) => e)).toMatchObject({ code: 'refused_url' });
  });
});

describe('error mapping', () => {
  const err = (status: number, code = 'c', detail = 'd') => new GraphApiError(status, code, detail, 'mail read');
  it('401 → reconnect; 403 → permission / admin policy, do not retry; 404 → check the id', () => {
    expect(graphErrorText(err(401, 'InvalidAuthenticationToken', 'expired'))).toMatch(/Microsoft 365 mail read was rejected by Microsoft 365 \(HTTP 401.*reconnect/);
    expect(graphErrorText(err(403, 'ErrorAccessDenied', 'Access is denied'))).toMatch(/HTTP 403.*not allowed.*Do not retry/);
    expect(graphErrorText(err(404, 'ErrorItemNotFound', 'not found'))).toMatch(/not found \(HTTP 404.*check the id/);
  });
  it('5xx → Graph is down; network / timeout → retry shortly; 400 → the detail rides along', () => {
    expect(graphErrorText(err(502))).toMatch(/failed on Microsoft 365's side \(HTTP 502\)/);
    expect(graphErrorText(new GraphApiError(0, 'timeout', 'no answer within 20 s', 'mail search'))).toMatch(/could not reach Microsoft 365 \(network error/);
    expect(graphErrorText(err(400, 'BadRequest', 'Invalid filter clause'))).toMatch(/HTTP 400: BadRequest: Invalid filter clause/);
  });
  it('masks a bearer token that leaks into an error detail', () => {
    expect(graphErrorText(err(400, 'BadRequest', `Authorization: Bearer ${TOKEN}`))).not.toContain(TOKEN);
  });
  it('reads Graph\'s {error:{code,message}} body', async () => {
    install([{ match: /x/, status: 404, json: graphError('ErrorItemNotFound', 'The specified object was not found in the store.') }]);
    const e = await graphRequest(TOKEN, '/x', { operation: 'mail read' }).catch((x) => x);
    expect(e).toMatchObject({ status: 404, code: 'ErrorItemNotFound' });
    expect(e.detail).toContain('not found in the store');
  });
});
