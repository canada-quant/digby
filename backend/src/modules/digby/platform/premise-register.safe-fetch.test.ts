/**
 * Premise source re-check (and the delta gate that reuses it) over the shared
 * guarded transport — the DNS-rebind hole.
 *
 * The hole: fetchPremiseSource checked the host with its OWN pre-flight lookup
 * (assertPublicHost) and then called the global `fetch`, which resolved the
 * name AGAIN when it connected. A host that answered public to the check and
 * private to the connect was fetched from inside the instance's network. The
 * delta gate passed the global `fetch` explicitly, so it had the same gap.
 *
 * Pins:
 *  - REAL transport (real axios + the guarded agents): a pre-flight answer that
 *    is public and a connect-time answer that is loopback is REFUSED with the
 *    attacker marker — the socket never gets the private address;
 *  - the default transport is the guarded one (guarded agents, no automatic
 *    redirects): every hop is re-checked by the pre-flight, the caller's probe
 *    headers ride every hop, a redirect to a private target is refused before
 *    any request to it, and the 1 MB cap aborts mid-stream;
 *  - the delta gate's default is the guarded transport too (no global fetch).
 *
 * `dns` (the pre-flight) and `node:dns` (the guarded socket lookup) are mocked
 * separately so a test chooses each answer; hostnames are under the reserved
 * `.example` TLD. No external network is touched.
 */

jest.setTimeout(30_000);

jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('./loop-metrics.service', () => ({ __esModule: true, recordLoopMetric: jest.fn() }));

const mockPreflightLookup = jest.fn();
jest.mock('dns', () => ({ promises: { lookup: (...a: any[]) => mockPreflightLookup(...a) } }));

const mockConnectLookup = jest.fn();
jest.mock('node:dns', () => ({
  __esModule: true,
  promises: { lookup: (...a: any[]) => mockConnectLookup(...a) },
  lookup: (host: any, opts: any, cb: any) => {
    Promise.resolve(mockConnectLookup(host, opts)).then(
      (v: any) => cb(null, v),
      (e: any) => cb(e),
    );
  },
}));

const mockAxiosGet = jest.fn();
jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return { __esModule: true, ...actual, default: { ...actual.default, get: (...a: any[]) => mockAxiosGet(...a) } };
});

import { Readable } from 'node:stream';
import { fetchPremiseSource, PREMISE_FETCH_MAX_BYTES } from './premise-register';
import { evaluateDeltaGate } from '../coding/delta-gate.service';
import { REFUSED_TARGET_MARKER, guardedHttpsAgent } from '../../crossmodel/safe-fetch';

const PUBLIC = [{ address: '93.184.216.34', family: 4 }];
const PROXY_VARS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
const savedEnv: Record<string, string | undefined> = {};
const realAxiosGet = (...a: any[]) => jest.requireActual('axios').default.get(...a);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const streamed = (status: number, headers: Record<string, string>, chunks: Buffer[] = []) => ({ status, headers, data: Readable.from(chunks) });

beforeAll(() => {
  // A forward proxy would make the guarded lookup judge the PROXY (the known
  // limit in safe-fetch.ts) — the rebind arm must see the target's own lookup.
  for (const k of PROXY_VARS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
});
afterAll(() => {
  for (const k of PROXY_VARS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});
beforeEach(() => {
  mockPreflightLookup.mockReset();
  mockConnectLookup.mockReset();
  mockAxiosGet.mockReset();
  mockPreflightLookup.mockResolvedValue(PUBLIC);
  mockConnectLookup.mockResolvedValue(PUBLIC);
});

describe('fetchPremiseSource — the DNS-rebind window is closed (real transport)', () => {
  it('a host public to the pre-flight but loopback at connect time is refused with the attacker marker', async () => {
    mockAxiosGet.mockImplementation(realAxiosGet);
    mockConnectLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    await expect(fetchPremiseSource('https://rebind.example/summary.json'))
      .rejects.toThrow(new RegExp(escapeRe(REFUSED_TARGET_MARKER)));
    expect(mockPreflightLookup).toHaveBeenCalledWith('rebind.example', { all: true });
    expect(mockConnectLookup).toHaveBeenCalledWith('rebind.example', expect.anything());
  });
});

describe('fetchPremiseSource — the default transport is the guarded one', () => {
  it('rides the guarded agents, never auto-follows, re-checks every hop, and drops the probe headers on a cross-host hop', async () => {
    mockAxiosGet
      .mockResolvedValueOnce(streamed(302, { location: 'https://second.example/b.json' }))
      .mockResolvedValueOnce(streamed(200, { 'content-type': 'application/json' }, [Buffer.from('{"v":'), Buffer.from('1}')]));
    const got = await fetchPremiseSource('https://first.example/a.json', undefined, { authorization: 'Bearer probe' });
    expect(got).toEqual({ body: '{"v":1}', contentType: 'application/json' });
    expect(mockAxiosGet).toHaveBeenCalledTimes(2);
    expect(mockAxiosGet.mock.calls.map((c) => c[0])).toEqual(['https://first.example/a.json', 'https://second.example/b.json']);
    for (const [, opts] of mockAxiosGet.mock.calls) {
      expect(opts.httpsAgent).toBe(guardedHttpsAgent);
      expect(opts.maxRedirects).toBe(0);
      expect(opts.headers).toMatchObject({ 'user-agent': expect.stringContaining('digby-premise-check') });
    }
    // The probe credential goes to the origin it was configured for, never to
    // the host a redirect names (the same rule browsers and curl apply).
    expect(mockAxiosGet.mock.calls[0][1].headers.authorization).toBe('Bearer probe');
    expect(mockAxiosGet.mock.calls[1][1].headers).not.toHaveProperty('authorization');
    expect(mockPreflightLookup.mock.calls.map((c) => c[0])).toEqual(['first.example', 'second.example']);
  });

  it('keeps the probe headers on a same-origin redirect', async () => {
    mockAxiosGet
      .mockResolvedValueOnce(streamed(302, { location: '/v2/a.json' }))
      .mockResolvedValueOnce(streamed(200, { 'content-type': 'application/json' }, [Buffer.from('{"v":2}')]));
    await fetchPremiseSource('https://first.example/a.json', undefined, { authorization: 'Bearer probe' });
    expect(mockAxiosGet.mock.calls.map((c) => c[1].headers.authorization)).toEqual(['Bearer probe', 'Bearer probe']);
  });

  it('a redirect to a private target is refused before any request to it', async () => {
    mockAxiosGet.mockResolvedValueOnce(streamed(302, { location: 'https://10.0.0.9/internal' }));
    await expect(fetchPremiseSource('https://first.example/a.json')).rejects.toThrow(/private/);
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
  });

  it('an over-size body is cut mid-stream (1 MB cap kept)', async () => {
    const big = Readable.from([Buffer.alloc(PREMISE_FETCH_MAX_BYTES), Buffer.alloc(1024), Buffer.alloc(1024)]);
    const destroy = jest.spyOn(big, 'destroy');
    mockAxiosGet.mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'text/plain' }, data: big });
    await expect(fetchPremiseSource('https://first.example/big')).rejects.toThrow(/1 MB/);
    expect(destroy).toHaveBeenCalled();
  });

  it('an error status keeps its message', async () => {
    mockAxiosGet.mockResolvedValueOnce(streamed(404, {}));
    await expect(fetchPremiseSource('https://first.example/missing')).rejects.toThrow(/source returned HTTP 404/);
  });
});

describe('delta gate — no global fetch by default', () => {
  it('evaluateDeltaGate without an injected fetch reads its probe through the guarded transport', async () => {
    mockAxiosGet.mockResolvedValueOnce(streamed(200, { 'content-type': 'application/json' }, [Buffer.from('{"build":"42"}')]));
    const verdict = await evaluateDeltaGate(
      { probes: [{ url: 'https://status.example/build.json', jsonPath: 'build', headers: { 'x-probe': 'k' } }] },
      { now: new Date('2026-11-20T12:00:00Z'), lastFiredAt: null },
    );
    expect(verdict.reason).toBe('baseline');
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    expect(mockAxiosGet.mock.calls[0][1].httpsAgent).toBe(guardedHttpsAgent);
    expect(mockAxiosGet.mock.calls[0][1].headers).toMatchObject({ 'x-probe': 'k' });
  });
});
