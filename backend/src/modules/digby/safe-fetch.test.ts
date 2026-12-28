/**
 * safe-fetch — the shared SSRF-safe outbound fetch leaf.
 *
 * WHAT THIS PINS. The leaf's own contract: the name-shape refusal, the
 * resolved-address verdict (fail-closed except "name does not exist"), the
 * numeric IPv4/IPv6 classifier (every spelling of an IPv4-mapped address), the
 * socket-level lookup guard (the DNS-rebind defence), the per-hop redirect
 * guard, the two refusal markers, and the bounds handed to the transport.
 * Caller-side pins live next to each caller (mcp-search, tool-executor
 * fetch_image, serp-redirects, coding/web-pipe); the real-transport pins live in
 * safe-fetch.*.realserver.test.ts.
 *
 * Hermetic: axios and `node:dns` are mocked — no socket is opened and every
 * resolver answer is chosen by the test.
 */

jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));

const mockLookupAll = jest.fn();
jest.mock('node:dns', () => ({
  __esModule: true,
  promises: { lookup: (...a: any[]) => mockLookupAll(...a) },
  // `guardedLookup` uses the CALLBACK form, so the mock must honour it —
  // otherwise the lookup never completes and the pin times out instead of
  // asserting. Same `mockLookupAll` result feeds both shapes.
  lookup: (host: any, opts: any, cb: any) => {
    Promise.resolve(mockLookupAll(host, opts)).then(
      (v: any) => cb(null, v),
      (e: any) => cb(e),
    );
  },
}));

import axios from 'axios';
import {
  safeFetchBlockedReason,
  safeFetchResolveBlockedReason,
  safeFetchResolveVerdict,
  safeFetchBuffer,
  safeFetchStream,
  guardedFetch,
  isPrivateAddress,
  guardedLookup,
  guardedHttpAgent,
  guardedHttpsAgent,
  SafeFetchRefusedError,
  REFUSED_TARGET_MARKER,
  RESOLVER_UNAVAILABLE_MARKER,
  SAFE_FETCH_MAX_REDIRECTS,
  SAFE_FETCH_HTTP_STATUS_CODE,
} from './safe-fetch';

const mockGet = axios.get as unknown as jest.Mock;

/** Escape a literal string for use inside `new RegExp(...)`. The operational
 *  marker contains parentheses, so an unescaped interpolation would be read as
 *  a capture group and the assertion would pass/fail for the wrong reason. */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Run `guardedLookup` and resolve with what it handed the socket. */
function lookupVia(host: string, opts: any = {}): Promise<{ err: any; address?: any; family?: any }> {
  return new Promise((resolve) => {
    guardedLookup(host, opts, (err: any, address?: any, family?: any) => resolve({ err, address, family }));
  });
}

beforeEach(() => {
  mockGet.mockReset();
  mockLookupAll.mockReset();
  mockLookupAll.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

describe('safe-fetch — name-shape refusal (pure, no DNS)', () => {
  it('refuses every non-public target SHAPE', () => {
    // The cloud metadata service — the single most damaging target.
    expect(safeFetchBlockedReason('http://169.254.169.254/latest/meta-data/')).toMatch(/IP-literal/);
    // Loopback, including the instance's own service ports.
    expect(safeFetchBlockedReason('http://127.0.0.1:4001/admin')).toMatch(/IP-literal/);
    expect(safeFetchBlockedReason('http://[::1]:4002/internal')).toMatch(/IP-literal/);
    expect(safeFetchBlockedReason('http://0.0.0.0/')).toMatch(/IP-literal/);
    // RFC1918 / CGNAT space.
    expect(safeFetchBlockedReason('http://10.0.0.5/doc.pdf')).toMatch(/IP-literal/);
    expect(safeFetchBlockedReason('http://192.168.1.9/doc.pdf')).toMatch(/IP-literal/);
    expect(safeFetchBlockedReason('http://172.16.4.4/doc.pdf')).toMatch(/IP-literal/);
    expect(safeFetchBlockedReason('http://100.64.0.1:4001/v1/doc.pdf')).toMatch(/IP-literal/);
    // Local / internal host names.
    expect(safeFetchBlockedReason('http://localhost/doc.pdf')).toMatch(/private hostname/);
    expect(safeFetchBlockedReason('http://api.localhost/doc.pdf')).toMatch(/private hostname/);
    expect(safeFetchBlockedReason('http://postgres.internal/doc.pdf')).toMatch(/private hostname/);
    expect(safeFetchBlockedReason('http://printer.local/doc.pdf')).toMatch(/private hostname/);
    // Non-http schemes.
    expect(safeFetchBlockedReason('file:///etc/passwd')).toMatch(/unsupported scheme/);
    expect(safeFetchBlockedReason('ftp://example.com/x.pdf')).toMatch(/unsupported scheme/);
    expect(safeFetchBlockedReason('gopher://example.com/x')).toMatch(/unsupported scheme/);
    expect(safeFetchBlockedReason('data:text/plain;base64,SGk=')).toMatch(/unsupported scheme/);
    // Credentials smuggled in the authority.
    expect(safeFetchBlockedReason('https://user:pw@example.com/x.pdf')).toMatch(/credentials/);
    // Non-standard ports — internal service ports are only reachable if the URL
    // is allowed to choose the port.
    expect(safeFetchBlockedReason('https://example.com:8443/x.pdf')).toMatch(/non-standard port/);
    expect(safeFetchBlockedReason('not a url')).toMatch(/not a valid absolute URL/);
  });

  it('refuses every IPv4 / IPv6 literal SPELLING (the URL parser normalises them first)', () => {
    // Decimal, hex and short-form IPv4 all normalise to dotted 127.0.0.1.
    expect(safeFetchBlockedReason('http://2130706433/')).toMatch(/IP-literal host 127\.0\.0\.1/);
    expect(safeFetchBlockedReason('http://0x7f.1/')).toMatch(/IP-literal host 127\.0\.0\.1/);
    expect(safeFetchBlockedReason('http://127.1/')).toMatch(/IP-literal host 127\.0\.0\.1/);
    expect(safeFetchBlockedReason('http://0/')).toMatch(/IP-literal host 0\.0\.0\.0/);
    // Every IPv6 literal, including IPv4-mapped in both spellings.
    for (const u of [
      'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[fd00::1]/',
      'http://[fe80::1]/', 'http://[::]/', 'http://[2606:4700::1111]/',
    ]) {
      expect(safeFetchBlockedReason(u)).toMatch(/IP-literal/);
    }
  });

  it('ALLOWS an ordinary public http(s) target', () => {
    expect(safeFetchBlockedReason('https://example.com/doc.pdf')).toBeNull();
    expect(safeFetchBlockedReason('http://example.com/a?b=c')).toBeNull();
    expect(safeFetchBlockedReason('https://example.com:443/x.pdf')).toBeNull();
    expect(safeFetchBlockedReason('http://example.com:80/x.pdf')).toBeNull();
  });
});

describe('safe-fetch — resolved-address refusal (the half name-shape cannot see)', () => {
  it('refuses a PUBLIC NAME that resolves to a private address', async () => {
    mockLookupAll.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    expect(await safeFetchResolveBlockedReason('https://localtest.me/doc.pdf'))
      .toMatch(/resolves to the non-public address 127\.0\.0\.1/);
    mockLookupAll.mockResolvedValue([{ address: '10.0.0.1', family: 4 }]);
    expect(await safeFetchResolveBlockedReason('https://10.0.0.1.nip.io/doc.pdf'))
      .toMatch(/resolves to the non-public address 10\.0\.0\.1/);
    // A dotless service name passes the shape rule but is caught on its answer.
    mockLookupAll.mockResolvedValue([{ address: '172.18.0.4', family: 4 }]);
    expect(await safeFetchResolveBlockedReason('http://backend/api/admin'))
      .toMatch(/resolves to the non-public address 172\.18\.0\.4/);
    // ANY private answer is enough — a multi-record host does not get a pass
    // because one of its answers is public.
    mockLookupAll.mockResolvedValue([{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }]);
    expect(await safeFetchResolveBlockedReason('https://mixed.example.com/doc.pdf'))
      .toMatch(/resolves to the non-public address 169\.254\.169\.254/);
    // IPv6 answers are judged numerically too.
    mockLookupAll.mockResolvedValue([{ address: '::ffff:7f00:1', family: 6 }]);
    expect(await safeFetchResolveBlockedReason('https://v6.example.com/doc.pdf'))
      .toMatch(/non-public address ::ffff:7f00:1/);
  });

  it('a name that does not exist is fail-open; EVERY other lookup error refuses', async () => {
    for (const code of ['ENOTFOUND', 'ENODATA']) {
      mockLookupAll.mockRejectedValue(Object.assign(new Error('nope'), { code }));
      expect(await safeFetchResolveBlockedReason('https://example.com/doc.pdf')).toBeNull();
    }
    for (const code of ['EAI_AGAIN', 'ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED', 'EAI_FAIL', 'EBADRESP', 'ECANCELLED', 'EINVAL', '']) {
      const err: any = new Error('lookup blew up');
      if (code) err.code = code;
      mockLookupAll.mockRejectedValue(err);
      expect(await safeFetchResolveBlockedReason('https://example.com/doc.pdf'))
        .toMatch(/refusing rather than fetching an unverified host/);
    }
    // No answers at all is the same problem, refused the same way.
    mockLookupAll.mockResolvedValue([]);
    expect(await safeFetchResolveBlockedReason('https://example.com/x.pdf')).toMatch(/no addresses/);
  });

  it('classifies a DNS outage as resolver-unavailable and a private answer as non-public', async () => {
    mockLookupAll.mockRejectedValue(Object.assign(new Error('transient'), { code: 'EAI_AGAIN' }));
    expect((await safeFetchResolveVerdict('https://example.com/x'))?.kind).toBe('resolver-unavailable');
    mockLookupAll.mockResolvedValue([{ address: '10.1.2.3', family: 4 }]);
    expect((await safeFetchResolveVerdict('https://example.com/x'))?.kind).toBe('non-public');
    expect((await safeFetchResolveVerdict('http://169.254.169.254/'))?.kind).toBe('non-public');
  });
});

describe('safe-fetch — isPrivateAddress (numeric, every spelling)', () => {
  it('covers loopback / RFC1918 / link-local / CGNAT / multicast / reserved IPv4', () => {
    for (const ip of ['127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.0.1',
      '169.254.169.254', '100.64.0.1', '100.127.255.254', '0.0.0.0', '192.0.0.1', '198.18.0.1',
      '224.0.0.1', '240.0.0.1', '255.255.255.255', '']) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '172.15.255.255', '100.63.255.255', '100.128.0.1', '1.1.1.1']) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  it('covers ::1 / :: / fe80::/10 / fc00::/7 (incl. fd00::/8) / fec0::/10 / multicast', () => {
    for (const ip of ['::1', '::', 'fe80::1', 'febf::1', 'fc00::1', 'fd00::1', 'fd12:3456::1', 'fdff:ffff::1',
      'fec0::1', 'fec1::1', 'fecf::1', 'fedc::1', 'feef::1', 'feff::1', 'fee0::1', 'ff00::1', 'ff02::1', 'fe80::1%eth0']) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    // Boundaries: fe7f:: is below link-local, fbff:: is below unique-local,
    // 2001:db8:: and the public resolvers are public.
    for (const ip of ['2001:db8::1', '2606:4700:4700::1111', '2001:4860:4860::8888', 'fe7f::1', 'fbff::1']) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  it('every embedded-IPv4 shape is judged by the IPv4 address it reaches', () => {
    for (const ip of [
      '::ffff:127.0.0.1',            // IPv4-mapped, dotted
      '::ffff:7f00:1',               // IPv4-mapped, hex — the same address
      '0:0:0:0:0:ffff:7f00:1',       // IPv4-mapped, full form
      '::ffff:a9fe:a9fe',            // 169.254.169.254 (cloud metadata)
      '0:0:0:0:0:ffff:a9fe:a9fe',
      '::ffff:10.0.0.1',
      '::ffff:0:7f00:1',             // IPv4-translated
      '64:ff9b::7f00:1',             // NAT64 of 127.0.0.1
      '64:ff9b:0:0:0:0:7f00:1',
      '::7f00:1',                    // deprecated IPv4-compatible
      '::ffff:0.0.0.0',
      '0000:0000:0000:0000:0000:0000:0000:0001', // ::1 zero-padded
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    // Public mapped/translated addresses stay public (no over-blocking).
    for (const ip of ['::ffff:8.8.8.8', '0:0:0:0:0:ffff:808:808', '::ffff:0:808:808', '64:ff9b::808:808']) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  it('IPv6 transition prefixes that can relay to an IPv4 host are refused outright (6to4, Teredo, local-use NAT64)', () => {
    for (const ip of [
      '2002:7f00:1::1',              // 6to4 wrapping 127.0.0.1
      '2002:a9fe:a9fe::1',           // 6to4 wrapping 169.254.169.254
      '2002:808:808::1',             // 6to4 wrapping a PUBLIC v4 — still refused (relay path)
      '2002::',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2', // Teredo
      '2001::1',
      '2001:0000:abcd::1',
      '64:ff9b:1::7f00:1',           // local-use NAT64 (RFC 8215) — operator-defined translation
      '64:ff9b:1:abcd::1',
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    // Boundaries: other 2001::/16 space (documentation, public resolvers) and
    // the well-known NAT64 of a public v4 stay public.
    for (const ip of ['2001:db8::1', '2001:4860:4860::8888', '2001:1::1', '2003::1', '64:ff9b::808:808', '64:ff9b:2::1']) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  it('an unparseable address is REFUSED, never guessed public', () => {
    for (const ip of [':::', '1:2:3:4:5:6:7:8:9', 'gggg::1', '::ffff:', '999.1.1.1', 'example.com', '1.2.3']) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
  });
});

describe('safe-fetch — guardedLookup (the per-socket rebind defence)', () => {
  it('refuses a non-public socket answer with the marker and ENONPUBLIC', async () => {
    mockLookupAll.mockResolvedValue([{ address: '10.0.0.1', family: 4 }]);
    const r = await lookupVia('rebind.example.com');
    expect(r.err).toBeTruthy();
    expect(r.err.code).toBe('ENONPUBLIC');
    expect(r.err.message).toContain(REFUSED_TARGET_MARKER);
    expect(r.address).toBeUndefined();
  });

  it('refuses when ANY answer is non-public, in both the single and the all:true form', async () => {
    mockLookupAll.mockResolvedValue([{ address: '93.184.216.34', family: 4 }, { address: '::ffff:a9fe:a9fe', family: 6 }]);
    expect((await lookupVia('mixed.example.com')).err?.code).toBe('ENONPUBLIC');
    expect((await lookupVia('mixed.example.com', { all: true })).err?.code).toBe('ENONPUBLIC');
  });

  it('hands the socket the judged public address (single and all:true)', async () => {
    mockLookupAll.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const one = await lookupVia('example.com');
    expect(one.err).toBeNull();
    expect(one.address).toBe('93.184.216.34');
    expect(one.family).toBe(4);
    const all = await lookupVia('example.com', { all: true });
    expect(all.err).toBeNull();
    expect(all.address).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('a resolver failure is passed through as itself, never stamped as a refusal', async () => {
    mockLookupAll.mockRejectedValue(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
    const r = await lookupVia('example.com');
    expect(r.err.code).toBe('EAI_AGAIN');
    expect(r.err.message).not.toContain(REFUSED_TARGET_MARKER);
  });

  it('an empty answer never hands the socket an undefined address', async () => {
    mockLookupAll.mockResolvedValue([]);
    const r = await lookupVia('example.com');
    expect(r.err).toBeTruthy();
    expect(r.address).toBeUndefined();
  });

  it('a name that is NXDOMAIN at check time but private at connect time is still refused', async () => {
    // The fail-open on ENOTFOUND is safe ONLY because the socket re-judges.
    mockLookupAll.mockRejectedValueOnce(Object.assign(new Error('nope'), { code: 'ENOTFOUND' }));
    expect(await safeFetchResolveBlockedReason('https://flip.example.com/x')).toBeNull();
    mockLookupAll.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    expect((await lookupVia('flip.example.com')).err?.code).toBe('ENONPUBLIC');
  });

  it('both guarded agents carry the guarded lookup', () => {
    expect((guardedHttpAgent as any).options.lookup).toBe(guardedLookup);
    expect((guardedHttpsAgent as any).options.lookup).toBe(guardedLookup);
  });
});

describe('safe-fetch — refusal markers', () => {
  it('a DNS OUTAGE is tagged operational, a non-public answer keeps the attacker marker', async () => {
    mockLookupAll.mockRejectedValue(Object.assign(new Error('transient'), { code: 'EAI_AGAIN' }));
    let msg = '';
    try { await safeFetchBuffer('https://example.com/x.pdf', { timeoutMs: 1000, maxBytes: 1024 }); } catch (e: any) { msg = e.message; }
    expect(msg).toMatch(new RegExp(escapeRe(RESOLVER_UNAVAILABLE_MARKER)));
    expect(msg).not.toContain(REFUSED_TARGET_MARKER);
    mockLookupAll.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    await expect(safeFetchBuffer('https://localtest.me/x.pdf', { timeoutMs: 1000, maxBytes: 1024 }))
      .rejects.toThrow(new RegExp(escapeRe(REFUSED_TARGET_MARKER)));
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('the two markers are distinct strings (a log sweep can tell them apart)', () => {
    expect(REFUSED_TARGET_MARKER).not.toBe(RESOLVER_UNAVAILABLE_MARKER);
    expect(REFUSED_TARGET_MARKER).not.toContain(RESOLVER_UNAVAILABLE_MARKER);
    expect(RESOLVER_UNAVAILABLE_MARKER).not.toContain(REFUSED_TARGET_MARKER);
  });

  it('a refusal message is honest text naming the reason, never a stack', async () => {
    let err: any;
    try { await safeFetchBuffer('http://169.254.169.254/latest/meta-data/', { timeoutMs: 1000, maxBytes: 1024 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SafeFetchRefusedError);
    expect(err.message).toBe(`${REFUSED_TARGET_MARKER}: IP-literal host 169.254.169.254`);
    expect(err.kind).toBe('non-public');
  });
});

describe('safe-fetch — safeFetchBuffer', () => {
  it('a REFUSED target never reaches the network (axios is not called at all)', async () => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:4001/admin',
      'http://[::ffff:7f00:1]/x.pdf',
      'http://[fd00::1]/x.pdf',
      'http://0.0.0.0/x.pdf',
      'file:///etc/passwd',
      'https://user:pw@example.com/x.pdf',
    ]) {
      await expect(safeFetchBuffer(url, { timeoutMs: 1000, maxBytes: 1024 }))
        .rejects.toBeInstanceOf(SafeFetchRefusedError);
    }
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('a resolved-private host never reaches the network either', async () => {
    mockLookupAll.mockResolvedValue([{ address: 'fe80::1', family: 6 }]);
    await expect(safeFetchBuffer('https://localtest.me/x.pdf', { timeoutMs: 1000, maxBytes: 1024 }))
      .rejects.toBeInstanceOf(SafeFetchRefusedError);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('a public target IS fetched, and carries every bound to axios', async () => {
    mockGet.mockResolvedValue({ data: Buffer.from('%PDF-1.7 body'), headers: { 'content-type': 'application/pdf' }, status: 200 });
    const r = await safeFetchBuffer('https://example.com/doc.pdf', { timeoutMs: 7_000, maxBytes: 4096, maxRedirects: 2 });
    expect(r.buffer.toString('latin1')).toBe('%PDF-1.7 body');
    expect(r.contentType).toBe('application/pdf');
    const opts = mockGet.mock.calls[0][1];
    expect(opts.timeout).toBe(7_000);
    expect(opts.maxContentLength).toBe(4096);
    expect(opts.maxBodyLength).toBe(4096);
    expect(opts.maxRedirects).toBe(2);
    // The socket is pinned to the guarded lookup on BOTH protocols.
    expect(opts.httpAgent).toBe(guardedHttpAgent);
    expect(opts.httpsAgent).toBe(guardedHttpsAgent);
    expect(typeof opts.beforeRedirect).toBe('function');
  });

  it('a redirect hop to a non-public target is REFUSED, not followed — and carries the marker', async () => {
    mockGet.mockResolvedValue({ data: Buffer.from('%PDF-'), headers: {}, status: 200 });
    await safeFetchBuffer('https://example.com/doc.pdf', { timeoutMs: 1000, maxBytes: 4096 });
    const beforeRedirect = mockGet.mock.calls[0][1].beforeRedirect;
    for (const hop of [
      { href: 'http://169.254.169.254/latest/meta-data/' },
      { protocol: 'http:', hostname: '127.0.0.1', path: '/admin' },
      { href: 'http://[::ffff:7f00:1]/' },
      { href: 'http://metadata.google.internal/computeMetadata/v1/' },
      { href: 'https://example.com:6379/' },
      { href: 'file:///etc/passwd' },
    ]) {
      let msg = '';
      try { beforeRedirect(hop); } catch (e: any) { msg = e.message; }
      expect(msg).toMatch(/blocked redirect to a non-public target/);
      expect(msg).toContain(REFUSED_TARGET_MARKER);
    }
    // A public hop is still allowed (its ADDRESS is judged on its own socket).
    expect(() => beforeRedirect({ href: 'https://example.com/other.pdf' })).not.toThrow();
  });

  it('finalUrl reports where the body ACTUALLY came from after redirects', async () => {
    mockGet.mockResolvedValue({
      data: Buffer.from('%PDF-'), headers: {}, status: 200,
      request: { res: { responseUrl: 'https://cdn.example.com/real-final.pdf' } },
    });
    const r = await safeFetchBuffer('https://example.com/doc.pdf', { timeoutMs: 1000, maxBytes: 4096 });
    expect(r.finalUrl).toBe('https://cdn.example.com/real-final.pdf');
    mockGet.mockResolvedValue({ data: Buffer.from('%PDF-'), headers: {}, status: 200 });
    const r2 = await safeFetchBuffer('https://example.com/doc.pdf', { timeoutMs: 1000, maxBytes: 4096 });
    expect(r2.finalUrl).toBe('https://example.com/doc.pdf');
  });

  it('the byte cap is ASSERTED on the buffer, not merely requested', async () => {
    mockGet.mockResolvedValue({ data: Buffer.alloc(5000, 0x41), headers: {}, status: 200 });
    await expect(safeFetchBuffer('https://example.com/big.pdf', { timeoutMs: 1000, maxBytes: 4096 }))
      .rejects.toThrow(/exceeds the 4096-byte cap/);
  });

  it('defaults: bounded redirects when the caller names none', async () => {
    mockGet.mockResolvedValue({ data: Buffer.from('%PDF-'), headers: {}, status: 200 });
    await safeFetchBuffer('https://example.com/doc.pdf', { timeoutMs: 1000, maxBytes: 4096 });
    expect(mockGet.mock.calls[0][1].maxRedirects).toBe(SAFE_FETCH_MAX_REDIRECTS);
    expect(SAFE_FETCH_MAX_REDIRECTS).toBe(3);
  });
});

describe('safe-fetch — guardedFetch (fetch-shaped, caller-owned redirects)', () => {
  it('refuses a non-public URL before the network; otherwise rides the guarded agents and never follows a redirect', async () => {
    await expect(guardedFetch('https://10.0.0.7/a.json')).rejects.toThrow(new RegExp(escapeRe(REFUSED_TARGET_MARKER)));
    await expect(guardedFetch('https://bench.example:8443/a.json')).rejects.toThrow(/non-standard port/);
    expect(mockGet).not.toHaveBeenCalled();
    const { Readable } = await import('node:stream');
    mockGet.mockResolvedValue({ status: 302, headers: { location: 'https://next.example/b.json' }, data: Readable.from([]) });
    const ctl = new AbortController();
    const res = await guardedFetch('https://bench.example/a.json', { headers: { accept: 'application/json', authorization: 'x' }, signal: ctl.signal });
    expect(res.status).toBe(302);
    expect(res.ok).toBe(false);
    expect(res.headers.get('Location')).toBe('https://next.example/b.json');
    const opts = mockGet.mock.calls[0][1];
    expect(opts.httpAgent).toBe(guardedHttpAgent);
    expect(opts.httpsAgent).toBe(guardedHttpsAgent);
    expect(opts.maxRedirects).toBe(0);
    expect(opts.maxContentLength).toBe(-1);
    expect(opts.signal).toBe(ctl.signal);
    expect(opts.headers).toEqual({ accept: 'application/json', authorization: 'x' });
  });

  it('exposes the body as a reader the caller can cap and cancel', async () => {
    const { Readable } = await import('node:stream');
    const data = Readable.from([Buffer.from('{"v":'), Buffer.from('1}')]);
    mockGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'application/json' }, data });
    const res = await guardedFetch('https://bench.example/a.json');
    expect(res.ok).toBe(true);
    expect(res.headers.get('content-type')).toBe('application/json');
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value!).toString()).toBe('{"v":');
    const destroy = jest.spyOn(data, 'destroy');
    await reader.cancel();
    expect(destroy).toHaveBeenCalled();
  });
});

describe('safe-fetch — safeFetchStream', () => {
  it('refuses before the network and wires the same guards as safeFetchBuffer', async () => {
    await expect(safeFetchStream('http://169.254.169.254/', { timeoutMs: 1000, maxBytes: 1024 }))
      .rejects.toThrow(new RegExp(escapeRe(REFUSED_TARGET_MARKER)));
    expect(mockGet).not.toHaveBeenCalled();
    const { Readable } = await import('node:stream');
    mockGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, data: Readable.from([Buffer.from('abc')]) });
    const r = await safeFetchStream('https://example.com/x.png', { timeoutMs: 1000, maxBytes: 1024 });
    expect(r.buffer.toString()).toBe('abc');
    const opts = mockGet.mock.calls[0][1];
    expect(opts.httpAgent).toBe(guardedHttpAgent);
    expect(opts.httpsAgent).toBe(guardedHttpsAgent);
    expect(opts.maxRedirects).toBe(SAFE_FETCH_MAX_REDIRECTS);
    expect(opts.maxContentLength).toBe(-1); // the cap is ours (see the realserver pin)
    expect(() => opts.beforeRedirect({ href: 'http://10.0.0.1/' })).toThrow(new RegExp(escapeRe(REFUSED_TARGET_MARKER)));
  });

  it('a non-2xx is a coded error carrying the status, and the body is not read', async () => {
    const { Readable } = await import('node:stream');
    const body = Readable.from([Buffer.from('error page')]);
    const destroy = jest.spyOn(body, 'destroy');
    mockGet.mockResolvedValue({ status: 404, headers: {}, data: body });
    let err: any;
    try { await safeFetchStream('https://example.com/x.png', { timeoutMs: 1000, maxBytes: 1024 }); } catch (e) { err = e; }
    expect(err.code).toBe(SAFE_FETCH_HTTP_STATUS_CODE);
    expect(err.status).toBe(404);
    expect(destroy).toHaveBeenCalled();
  });
});

describe('Wave 9B Class 4.3 — bounded guarded agents & readCappedStream abort listener cleanup', () => {
  it('guardedHttpAgent and guardedHttpsAgent bound keepAlive, maxSockets (16), and maxTotalSockets (128)', async () => {
    const { guardedHttpAgent, guardedHttpsAgent } = await import('./safe-fetch');
    expect((guardedHttpAgent as any).keepAlive).toBe(true);
    expect(guardedHttpAgent.maxSockets).toBe(16);
    expect((guardedHttpAgent as any).maxTotalSockets).toBe(128);
    expect((guardedHttpsAgent as any).keepAlive).toBe(true);
    expect(guardedHttpsAgent.maxSockets).toBe(16);
    expect((guardedHttpsAgent as any).maxTotalSockets).toBe(128);
  });

  it('readCappedStream removes the EXACT onAbort listener in finally (zero closure/buffer leak)', async () => {
    const { Readable } = await import('node:stream');
    const { readCappedStream } = await import('./safe-fetch');
    const ac = new AbortController();
    const added: Array<(...a: any[]) => void> = [];
    const removed: Array<(...a: any[]) => void> = [];
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRem = ac.signal.removeEventListener.bind(ac.signal);
    jest.spyOn(ac.signal, 'addEventListener').mockImplementation((ev: any, fn: any, opts?: any) => {
      if (ev === 'abort') added.push(fn);
      return origAdd(ev, fn, opts);
    });
    jest.spyOn(ac.signal, 'removeEventListener').mockImplementation((ev: any, fn: any, opts?: any) => {
      if (ev === 'abort') removed.push(fn);
      return origRem(ev, fn, opts);
    });

    const stream = Readable.from([Buffer.from('hello '), Buffer.from('world')]);
    const buf = await readCappedStream(stream, 1024, { signal: ac.signal, timeoutMs: 5000 });
    expect(buf.toString('utf8')).toBe('hello world');
    expect(added).toHaveLength(1);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toBe(added[0]);
  });
});
