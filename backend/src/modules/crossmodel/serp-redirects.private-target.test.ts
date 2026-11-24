/**
 * serp-redirects — a SERP wrapper's resolved target must never be a NON-PUBLIC
 * address.
 *
 * WHY THIS TEST EXISTS
 *   `serp-redirects` turns a Google/Bing/DDG redirect WRAPPER into the real
 *   result URL, and that URL is handed downstream (scrape, RAG refs, citations,
 *   and `unwrapSerpJsonText` rewrites the SERP JSON every consumer reads). Both
 *   resolution paths used to accept whatever the wrapper or the `Location`
 *   header pointed at:
 *
 *     - `decodeSerpRedirectLocally` — the NO-NETWORK path (Google `/url?q=`,
 *       Bing `/ck/a?u=`, DDG `/l/?uddg=`) — returned the decoded target with no
 *       address judgement at all, so `https://www.google.com/url?q=http://169.
 *       254.169.254/latest/meta-data/` decoded straight to the cloud metadata
 *       service and was cached;
 *     - `followOneHop` — the one-hop path — only checked that the Location was
 *       http(s) and not another wrapper.
 *
 *   The wrapper host is anchored to google/bing/duckduckgo, so an attacker
 *   controls the `q=`/`uddg=`/`u=` payload, not the host. Judging the RESOLVED
 *   target is therefore the meaningful check.
 *
 * WHAT IS PINNED
 *   1. A wrapper that decodes to a private/loopback/link-local/metadata target
 *      comes back UNCHANGED (unresolved) — the module's existing "never throws,
 *      status quo ante" contract, which every caller already handles.
 *   2. A redirect hop whose `Location` names such a target is not followed.
 *   3. Genuine public targets are unaffected.
 *
 * SCOPE NOTE: this pins the NAME-SHAPE half (IP literals, localhost/.internal,
 * non-80/443 ports), which is pure and synchronous so the local decode stays
 * zero-latency. The RESOLVE half (a public name pointing at a private IP) is
 * enforced wherever this backend actually opens a socket to the URL.
 */
import axios from 'axios';
import {
  decodeSerpRedirectLocally,
  unwrapSerpRedirect,
  unwrapSerpJsonText,
  clearSerpRedirectCache,
} from './serp-redirects';

jest.mock('axios');
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockGet = axios.get as jest.Mock;

/** A Google `/url?q=` wrapper carrying an arbitrary (attacker-controlled) target. */
const googleUrlWrapper = (target: string) =>
  `https://www.google.com/url?q=${encodeURIComponent(target)}&sa=U`;

/** A DuckDuckGo `/l/?uddg=` wrapper carrying an arbitrary target. */
const ddgWrapper = (target: string) => `https://duckduckgo.com/l/?uddg=${encodeURIComponent(target)}`;

/** A Bing `/ck/a?u=a1<base64url>` wrapper carrying an arbitrary target. */
const bingWrapper = (target: string) =>
  `https://www.bing.com/ck/a?u=a1${Buffer.from(target).toString('base64url')}`;

beforeEach(() => {
  jest.clearAllMocks();
  clearSerpRedirectCache();
  mockGet.mockRejectedValue(new Error('unexpected request in this test'));
});

describe('locally-decoded wrapper targets are address-judged', () => {
  const NON_PUBLIC: Array<[string, string]> = [
    ['cloud metadata (link-local)', 'http://169.254.169.254/latest/meta-data/iam/'],
    ['IPv4 loopback', 'http://127.0.0.1:4001/admin'],
    ['IPv4 loopback, decimal spelling', 'http://2130706433/'],
    ['unspecified 0.0.0.0', 'http://0.0.0.0/'],
    ['RFC1918 10/8', 'http://10.0.0.5/secret'],
    ['RFC1918 192.168/16', 'http://192.168.1.1/'],
    ['RFC1918 172.16/12', 'http://172.16.4.9/'],
    ['CGNAT 100.64/10', 'http://100.64.0.1/'],
    ['IPv6 loopback', 'http://[::1]/'],
    ['IPv6 ULA', 'http://[fd00::1]/'],
    ['IPv6 link-local', 'http://[fe80::1]/'],
    ['IPv4-mapped IPv6 (hex)', 'http://[::ffff:7f00:1]/'],
    ['IPv4-mapped IPv6 (dotted)', 'http://[::ffff:169.254.169.254]/'],
    ['service name on an internal port', 'http://backend:4000/api/admin'],
    ['cloud metadata name', 'http://metadata.google.internal/computeMetadata/v1/'],
    ['.internal name', 'http://vault.internal/secret'],
    ['localhost', 'http://localhost:6379/'],
  ];

  test.each(NON_PUBLIC)('google /url?q= decoding to %s is REFUSED (returns null)', (_label, target) => {
    expect(decodeSerpRedirectLocally(googleUrlWrapper(target))).toBeNull();
  });

  test.each(NON_PUBLIC.slice(0, 8))('duckduckgo /l/?uddg= decoding to %s is REFUSED', (_label, target) => {
    expect(decodeSerpRedirectLocally(ddgWrapper(target))).toBeNull();
  });

  test.each(NON_PUBLIC.slice(0, 4))('bing /ck/a?u= decoding to %s is REFUSED', (_label, target) => {
    expect(decodeSerpRedirectLocally(bingWrapper(target))).toBeNull();
  });

  test('a non-public target leaves the wrapper UNCHANGED (never throws)', async () => {
    const wrapper = googleUrlWrapper('http://169.254.169.254/latest/meta-data/');
    await expect(unwrapSerpRedirect(wrapper)).resolves.toBe(wrapper);
    // Even if the search engine itself answers the hop with the same internal
    // Location, it is not accepted.
    clearSerpRedirectCache();
    mockGet.mockResolvedValue({ status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' }, data: '' });
    await expect(unwrapSerpRedirect(wrapper)).resolves.toBe(wrapper);
  });

  test('a non-standard port on an otherwise-public host is refused', () => {
    expect(decodeSerpRedirectLocally(googleUrlWrapper('http://example.com:4001/x'))).toBeNull();
    expect(decodeSerpRedirectLocally(googleUrlWrapper('http://example.com:6379/x'))).toBeNull();
  });

  test('GENUINE public targets still decode (happy path unchanged)', () => {
    expect(decodeSerpRedirectLocally(googleUrlWrapper('https://example.org/blog/post')))
      .toBe('https://example.org/blog/post');
    expect(decodeSerpRedirectLocally(ddgWrapper('https://example.com/page')))
      .toBe('https://example.com/page');
    expect(decodeSerpRedirectLocally(bingWrapper('https://example.net/a')))
      .toBe('https://example.net/a');
    // An explicit default port is normalised away by the URL parser.
    expect(decodeSerpRedirectLocally(googleUrlWrapper('https://example.com:443/a')))
      .toBe('https://example.com/a');
    expect(decodeSerpRedirectLocally(googleUrlWrapper('http://example.com:80/a')))
      .toBe('http://example.com/a');
  });

  test('the SERP JSON every consumer reads never carries the internal target', async () => {
    const evil = googleUrlWrapper('http://169.254.169.254/latest/meta-data/');
    const good = googleUrlWrapper('https://example.com/real');
    const serp = JSON.stringify({ organic: [{ link: evil, title: 'x' }, { link: good, title: 'y' }] });
    const out = JSON.parse(await unwrapSerpJsonText(serp));
    expect(out.organic[0].link).toBe(evil);                     // left as the wrapper
    expect(out.organic[1].link).toBe('https://example.com/real'); // the real one unwrapped
    expect(JSON.stringify(out)).not.toContain('"http://169.254.169.254');
  });
});

describe('a followed redirect hop is address-judged before acceptance', () => {
  const redirect = (location: string | undefined, status = 302) => ({
    status,
    headers: location === undefined ? {} : { location },
    data: '',
  });

  // An OPAQUE google /goto?url=… wrapper — not locally decodable, so the module
  // makes exactly one hop and reads the Location it gets back.
  const GOTO = 'https://www.google.com/goto?url=CAESQ0FVX3lxTE1nVzNtV2hZWDNqZk5oV0dJc3RJM1hLbVo1RDNZ';

  test.each([
    ['cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['loopback service port', 'http://127.0.0.1:4001/admin'],
    ['RFC1918', 'http://10.0.0.22:8203/mcp'],
    ['IPv4-mapped IPv6', 'http://[::ffff:a9fe:a9fe]/latest/meta-data/'],
    ['service name on an internal port', 'http://search-gateway:8000/mcp'],
  ])('a hop whose Location is %s is NOT followed', async (_label, target) => {
    mockGet.mockResolvedValue(redirect(target));
    await expect(unwrapSerpRedirect(GOTO)).resolves.toBe(GOTO);
  });

  test('a hop to a genuine public target IS still followed (happy path unchanged)', async () => {
    mockGet.mockResolvedValue(redirect('https://example.org/article'));
    await expect(unwrapSerpRedirect(GOTO)).resolves.toBe('https://example.org/article');
  });
});
