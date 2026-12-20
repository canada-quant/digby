/**
 * fetch_image — the SSRF guard. The previous hand-rolled fetch had three holes,
 * each pinned here:
 *
 *   1. NO RESOLVED-ADDRESS CHECK. The address test ran only when the hostname
 *      was an IP LITERAL, so `http://127.0.0.1.nip.io/x.png` — a well-formed
 *      public name whose ANSWER is loopback — was fetched from inside the
 *      instance's own network.
 *   2. BLIND REDIRECTS. `redirect: 'follow'` let an innocent-looking `https://`
 *      link 302 to `169.254.169.254`, bypassing even the shape check.
 *   3. POST-BUFFER CAP. The 5 MB cap was tested after `res.arrayBuffer()`, so
 *      the whole body was resident before being refused.
 *
 * Refusal arms assert that NO network call is made at all (the guard fires
 * first) — the difference between "refused" and "attempted and failed". The cap
 * arm asserts the response stream is DESTROYED while chunks are still
 * outstanding.
 *
 * Hermetic: axios and `node:dns` are mocked, so no socket is opened and the
 * resolver answer is chosen by the test.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./mcp-search', () => ({ __esModule: true, callMcpTool: jest.fn(), webToolsDegraded: () => false }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
jest.mock('../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
jest.mock('./browser-agent', () => ({ __esModule: true, runBrowserAgentSession: jest.fn() }));
jest.mock('./computer-agent', () => ({ __esModule: true, runComputerAgentSession: jest.fn() }));
jest.mock('../../config/redis', () => ({ __esModule: true, default: { connect: jest.fn(), isAlive: () => true }, getRedis: jest.fn(() => ({})) }));

jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));

// `safe-fetch` resolves the host through BOTH the promise form (the verdict) and
// the CALLBACK form (`guardedLookup`, pinned on the socket agents). One answer
// feeds both, so a test picks what the name resolves to.
const mockLookupAll = jest.fn();
jest.mock('node:dns', () => ({
  __esModule: true,
  promises: { lookup: (...a: any[]) => mockLookupAll(...a) },
  lookup: (host: any, opts: any, cb: any) => {
    Promise.resolve(mockLookupAll(host, opts)).then(
      (v: any) => cb(null, v),
      (e: any) => cb(e),
    );
  },
}));

import { Readable } from 'node:stream';
import axios from 'axios';
import { ToolCache } from './tool-executor';
import { REFUSED_TARGET_MARKER, guardedHttpAgent, guardedHttpsAgent } from './safe-fetch';

const mockGet = axios.get as unknown as jest.Mock;

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 7),
]);

const PUBLIC = [{ address: '93.184.216.34', family: 4 }];

/** A stand-in for an axios streamed response. `chunks` are yielded in order. */
function streamResponse(chunks: Buffer[], status = 200, contentType = 'image/png') {
  return { status, headers: { 'content-type': contentType }, data: Readable.from(chunks) };
}

async function runFetchImage(args: Record<string, unknown>) {
  const sink = jest.fn();
  const tc = new ToolCache('u1', 'chat1', sink);
  const out = await tc.getOrExecute('fetch_image', args);
  return { tc, out, imgs: tc.takeAttachedImages(), sink };
}

beforeEach(() => {
  mockGet.mockReset();
  mockLookupAll.mockReset();
  mockLookupAll.mockResolvedValue(PUBLIC);
});

afterEach(() => { jest.restoreAllMocks(); });

describe('fetch_image — literal non-public targets are refused before any network call', () => {
  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1/x.png',
    'http://0.0.0.0/x.png',
    'http://2130706433/x.png',            // decimal spelling of 127.0.0.1
    'http://[::1]/x.png',
    'http://[::ffff:127.0.0.1]/x.png',
    'http://[::ffff:7f00:1]/x.png',       // the hex spelling of the same address
    'http://[fd00::1]/x.png',
    'http://[fe80::1]/x.png',
    'http://localhost/x.png',
    'http://metadata.google.internal/computeMetadata/v1/',
    'https://cdn.example.com:6379/x.png', // a non-80/443 port
  ])('refuses %s', async (url) => {
    const { out, imgs } = await runFetchImage({ url });
    expect(out).toMatch(/^Refusing to fetch/);
    expect(out).toContain('non-public target');
    expect(out).toContain('fetch_image only fetches public internet hosts');
    expect(out).not.toMatch(/\n\s+at /); // honest text, never a stack
    expect(imgs).toHaveLength(0);
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('fetch_image — the resolved address is judged (nip.io class)', () => {
  it.each([
    ['loopback', '127.0.0.1', 4],
    ['cloud metadata', '169.254.169.254', 4],
    ['RFC1918', '10.0.0.8', 4],
    ['CGNAT', '100.64.1.1', 4],
    ['IPv6 loopback', '::1', 6],
    ['IPv6 ULA', 'fd00::1', 6],
    ['IPv6 link-local', 'fe80::1', 6],
    ['IPv4-mapped loopback (hex)', '::ffff:7f00:1', 6],
  ])('REFUSES a public-looking name that resolves to %s, without fetching it', async (_label, address, family) => {
    mockLookupAll.mockResolvedValue([{ address, family }]);
    const { out, imgs } = await runFetchImage({ url: 'http://pics.attacker.example/secret.png' });
    expect(out).toMatch(/^Refusing to fetch/);
    expect(out).toContain(REFUSED_TARGET_MARKER);
    expect(out).toContain(String(address));
    expect(imgs).toHaveLength(0);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('still fetches a name that resolves PUBLIC (the guard is not a blanket refusal)', async () => {
    mockGet.mockResolvedValueOnce(streamResponse([PNG_BYTES]));
    const { imgs } = await runFetchImage({ url: 'https://cdn.example.com/pic.png' });
    expect(imgs).toHaveLength(1);
    expect(imgs[0].mediaType).toBe('image/png');
  });

  it('reports a resolver OUTAGE as operational, never as an SSRF refusal', async () => {
    mockLookupAll.mockRejectedValueOnce(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
    const { out, imgs } = await runFetchImage({ url: 'https://cdn.example.com/pic.png' });
    expect(out).toMatch(/DNS unavailable/);
    expect(out).not.toContain(REFUSED_TARGET_MARKER);
    expect(imgs).toHaveLength(0);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('a connect-time (rebind) refusal from the socket guard is reported as a refusal too', async () => {
    // The transport surfaces the socket lookup's ENONPUBLIC error.
    mockGet.mockRejectedValueOnce(Object.assign(
      new Error(`${REFUSED_TARGET_MARKER}: refused a non-public address (127.0.0.1) for cdn.example.com`),
      { code: 'ENONPUBLIC' },
    ));
    const { out, imgs } = await runFetchImage({ url: 'https://cdn.example.com/pic.png' });
    expect(out).toMatch(/^Refusing to fetch/);
    expect(imgs).toHaveLength(0);
  });
});

describe('fetch_image — the socket and every redirect hop are guarded', () => {
  it('pins the socket lookup on both protocols (DNS-rebind defence)', async () => {
    mockGet.mockResolvedValueOnce(streamResponse([PNG_BYTES]));
    await runFetchImage({ url: 'https://cdn.example.com/pic.png' });
    const opts = mockGet.mock.calls[0][1];
    expect(opts.httpAgent).toBe(guardedHttpAgent);
    expect(opts.httpsAgent).toBe(guardedHttpsAgent);
  });

  it('wires a per-hop redirect guard that REFUSES internal targets', async () => {
    mockGet.mockResolvedValueOnce(streamResponse([PNG_BYTES]));
    await runFetchImage({ url: 'https://cdn.example.com/pic.png' });
    const { beforeRedirect } = mockGet.mock.calls[0][1];
    // A no-op callback would satisfy `typeof === 'function'` while restoring
    // the blind-redirect bug, so assert that it actually refuses.
    expect(() => beforeRedirect({ href: 'http://169.254.169.254/latest/meta-data/' }))
      .toThrow(new RegExp(REFUSED_TARGET_MARKER));
    expect(() => beforeRedirect({ href: 'http://127.0.0.1:4001/admin' })).toThrow(/non-public target/);
    expect(() => beforeRedirect({ href: 'http://[::ffff:7f00:1]/x.png' })).toThrow(/non-public target/);
    expect(() => beforeRedirect({ href: 'https://internal.example:6379/x.png' })).toThrow(/non-public target/);
    expect(() => beforeRedirect({ href: 'file:///etc/passwd' })).toThrow(/non-public target/);
    expect(() => beforeRedirect({ href: 'https://cdn2.example.com/x.png' })).not.toThrow();
  });

  it('bounds the redirect count instead of following without limit', async () => {
    mockGet.mockResolvedValueOnce(streamResponse([PNG_BYTES]));
    await runFetchImage({ url: 'https://cdn.example.com/pic.png' });
    const opts = mockGet.mock.calls[0][1];
    expect(opts.maxRedirects).toBe(3);
    expect(opts.redirect).toBeUndefined();
  });

  it('records the FINAL hop as pageUrl, not the URL the model asked for', async () => {
    mockGet.mockResolvedValueOnce({
      ...streamResponse([PNG_BYTES]),
      request: { res: { responseUrl: 'https://cdn2.example.com/real.png' } },
    });
    const { imgs } = await runFetchImage({ url: 'https://cdn.example.com/pic.png' });
    expect(imgs).toHaveLength(1);
    expect(imgs[0].pageUrl).toBe('https://cdn2.example.com/real.png');
  });

  it('a refused redirect hop (re-wrapped by the transport) is reported as a refusal', async () => {
    mockGet.mockRejectedValueOnce(Object.assign(
      new Error(`Redirected request failed: ${REFUSED_TARGET_MARKER}: blocked redirect to a non-public target (IP-literal host 169.254.169.254)`),
      { code: 'ERR_FR_REDIRECTION_FAILURE' },
    ));
    const { out, imgs } = await runFetchImage({ url: 'https://cdn.example.com/pic.png' });
    expect(out).toMatch(/^Refusing to fetch/);
    expect(out).toContain('169.254.169.254');
    expect(imgs).toHaveLength(0);
  });
});

describe('fetch_image — the byte cap bites MID-STREAM, not post-buffer', () => {
  it('aborts the stream once the running total crosses 5MB', async () => {
    // 40 x 256KB = 10MB, twice the cap.
    const chunk = Buffer.alloc(256 * 1024, 1);
    const stream = Readable.from(Array.from({ length: 40 }, () => chunk));
    const destroySpy = jest.spyOn(stream, 'destroy');
    mockGet.mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'image/png' }, data: stream });

    const { out, imgs } = await runFetchImage({ url: 'https://example.com/huge.png' });
    expect(out).toMatch(/exceeds the 5MB cap/i);
    expect(imgs).toHaveLength(0);
    // Not post-buffer: we tore the response down ourselves and never drained it.
    expect(destroySpy).toHaveBeenCalled();
    expect(stream.readableEnded).toBe(false);
  });

  it('attaches a payload that is just UNDER the cap (no off-by-one refusal)', async () => {
    const almost = Buffer.concat([PNG_BYTES, Buffer.alloc(1024 * 1024, 2)]);
    mockGet.mockResolvedValueOnce(streamResponse([almost]));
    const { imgs } = await runFetchImage({ url: 'https://example.com/ok.png' });
    expect(imgs).toHaveLength(1);
  });

  it('gives the request one wall-clock deadline and leaves the byte cap to the leaf', async () => {
    mockGet.mockResolvedValueOnce(streamResponse([PNG_BYTES]));
    await runFetchImage({ url: 'https://cdn.example.com/pic.png' });
    const opts = mockGet.mock.calls[0][1];
    expect(opts.timeout).toBe(15_000);
    expect(opts.signal).toBeDefined();
    // A finite maxContentLength makes axios throw before our per-chunk cap runs.
    expect(opts.maxContentLength).toBe(-1);
    // The outbound identity this tool always sent.
    expect(opts.headers['user-agent']).toBe('Digby/1.0 (+https://digby.ai)');
  });
});
