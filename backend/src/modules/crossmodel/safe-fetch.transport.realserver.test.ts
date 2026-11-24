/**
 * safe-fetch — the rebind and redirect guards, proven against the REAL
 * transport (real axios + follow-redirects + node:http against local servers).
 *
 * The unit suite (safe-fetch.test.ts) calls `guardedLookup` and the
 * `beforeRedirect` callback directly. That proves what each function returns,
 * but not that the transport actually consults them at the moment that
 * matters. These arms close that gap:
 *
 *   1. DNS REBIND — the agent's lookup is what the SOCKET uses. A name whose
 *      connect-time answer is private never produces a connection to the
 *      server listening there, while the identical request through an
 *      unguarded agent does (the control proves the test can see a hit).
 *   2. END-TO-END REBIND — `safeFetchBuffer` with a pre-flight answer that is
 *      public and a connect-time answer that is private is refused with the
 *      attacker marker (the window between check and connect is closed).
 *   3. REDIRECT HOP — follow-redirects really calls the guard before following
 *      a 30x, a refused hop never reaches its target server, and the refusal
 *      survives the transport's re-wrap with the marker intact (control: the
 *      same chain without the guard does reach it).
 *   4. REDIRECT CAP — the guarded fetch's default cap bounds a redirect loop.
 *
 * `node:dns` is mocked so names are resolved by the test; the servers listen on
 * 127.0.0.1 only. No external network is touched.
 */

const mockLookup = jest.fn();
const mockPromiseLookup = jest.fn();
jest.mock('node:dns', () => ({
  __esModule: true,
  promises: { lookup: (...a: any[]) => mockPromiseLookup(...a) },
  lookup: (host: any, opts: any, cb: any) => {
    Promise.resolve(mockLookup(host, opts)).then(
      (v: any) => cb(null, v),
      (e: any) => cb(e),
    );
  },
}));

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import {
  guardedHttpAgent,
  safeFetchBuffer,
  REFUSED_TARGET_MARKER,
  SAFE_FETCH_MAX_REDIRECTS,
} from './safe-fetch';

const PROXY_VARS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
const savedProxyEnv: Record<string, string | undefined> = {};

/** A local server that counts the requests it receives. */
function countingServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const state = { hits: 0, port: 0, server: null as unknown as http.Server };
  state.server = http.createServer((req, res) => { state.hits += 1; handler(req, res); });
  return state;
}

const target = countingServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('secret'); });
let redirectTo = '';
const hopper = countingServer((_req, res) => { res.writeHead(302, { location: redirectTo }); res.end(); });
const looper = countingServer((_req, res) => { res.writeHead(302, { location: '/again' }); res.end(); });

/** An UNGUARDED agent whose lookup answers loopback for any name — the shape a
 *  plain transport has. Used only as the control and as the first hop. */
const loopbackAgent = new http.Agent({
  lookup: ((_h: string, opts: any, cb: any) => {
    if (opts && opts.all) return cb(null, [{ address: '127.0.0.1', family: 4 }]);
    return cb(null, '127.0.0.1', 4);
  }) as any,
});

beforeAll(async () => {
  for (const k of PROXY_VARS) { savedProxyEnv[k] = process.env[k]; delete process.env[k]; }
  for (const s of [target, hopper, looper]) {
    await new Promise<void>((resolve) => s.server.listen(0, '127.0.0.1', resolve));
    s.port = (s.server.address() as AddressInfo).port;
  }
});

afterAll(async () => {
  for (const s of [target, hopper, looper]) {
    await new Promise<void>((resolve) => s.server.close(() => resolve()));
  }
  loopbackAgent.destroy();
  for (const k of PROXY_VARS) { if (savedProxyEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedProxyEnv[k]; }
});

beforeEach(() => {
  target.hits = 0; hopper.hits = 0; looper.hits = 0;
  mockLookup.mockReset();
  mockPromiseLookup.mockReset();
});

/** Capture the exact axios options a guarded fetch sends (redirect guard + cap). */
async function captureGuardedOptions(): Promise<any> {
  mockPromiseLookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
  const spy = jest.spyOn(axios, 'get').mockResolvedValueOnce({ data: Buffer.from('%PDF-'), headers: {}, status: 200 } as any);
  try {
    await safeFetchBuffer('https://cdn.example.test/doc.pdf', { timeoutMs: 2_000, maxBytes: 1024 });
    return spy.mock.calls[0][1];
  } finally {
    spy.mockRestore();
  }
}

describe('DNS rebind — the socket connects only to an address the guard judged', () => {
  it('a connect-time PRIVATE answer never reaches the server (guarded agent)', async () => {
    mockLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    let err: any = null;
    try {
      await axios.get(`http://rebind.example.test:${target.port}/secret`, {
        httpAgent: guardedHttpAgent, proxy: false, timeout: 5_000,
      });
    } catch (e) { err = e; }
    expect(err).not.toBeNull();
    expect(err.code).toBe('ENONPUBLIC');
    expect(String(err.message)).toContain(REFUSED_TARGET_MARKER);
    // The decisive half: the transport asked OUR lookup, and nothing connected.
    expect(mockLookup).toHaveBeenCalledWith('rebind.example.test', expect.anything());
    expect(target.hits).toBe(0);
  });

  it('CONTROL: the same request through an unguarded agent DOES reach the server', async () => {
    const r = await axios.get(`http://rebind.example.test:${target.port}/secret`, {
      httpAgent: loopbackAgent, proxy: false, timeout: 5_000,
    });
    expect(r.data).toBe('secret');
    expect(target.hits).toBe(1);
  });

  it('end to end: a public pre-flight answer followed by a private connect-time answer is refused', async () => {
    // The rebind shape: the check sees a public address, the socket would see
    // loopback. The guard re-judges at connect time, so the swap is refused.
    mockPromiseLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    mockLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    await expect(safeFetchBuffer('http://rebind.example.test/doc.pdf', { timeoutMs: 5_000, maxBytes: 1024 }))
      .rejects.toThrow(new RegExp(REFUSED_TARGET_MARKER));
    expect(mockPromiseLookup).toHaveBeenCalledTimes(1);
    expect(mockLookup).toHaveBeenCalledWith('rebind.example.test', expect.anything());
  });
});

describe('redirect hops — re-validated by the real transport before they are followed', () => {
  it('a 302 to an internal target is refused BEFORE the hop connects, with the marker intact', async () => {
    const guarded = await captureGuardedOptions();
    redirectTo = `http://127.0.0.1:${target.port}/secret`;
    let err: any = null;
    try {
      await axios.get(`http://hop.example.test:${hopper.port}/start`, {
        httpAgent: loopbackAgent, proxy: false, timeout: 5_000,
        maxRedirects: guarded.maxRedirects,
        beforeRedirect: guarded.beforeRedirect,
      });
    } catch (e) { err = e; }
    expect(hopper.hits).toBe(1);   // the first hop was served…
    expect(target.hits).toBe(0);   // …the refused hop never reached its server
    expect(err).not.toBeNull();
    // follow-redirects re-wraps the throw; only the MESSAGE crosses, so the
    // marker must survive in it.
    expect(String(err.message)).toContain(REFUSED_TARGET_MARKER);
    expect(String(err.message)).toMatch(/blocked redirect to a non-public target/);
  });

  it('a 302 to the cloud metadata address is refused the same way', async () => {
    const guarded = await captureGuardedOptions();
    redirectTo = 'http://169.254.169.254/latest/meta-data/';
    let err: any = null;
    try {
      await axios.get(`http://hop.example.test:${hopper.port}/start`, {
        httpAgent: loopbackAgent, proxy: false, timeout: 5_000,
        maxRedirects: guarded.maxRedirects,
        beforeRedirect: guarded.beforeRedirect,
      });
    } catch (e) { err = e; }
    expect(String(err?.message)).toContain(REFUSED_TARGET_MARKER);
    expect(String(err?.message)).toMatch(/IP-literal host 169\.254\.169\.254/);
  });

  it('CONTROL: without the guard the same redirect chain DOES reach the internal server', async () => {
    redirectTo = `http://127.0.0.1:${target.port}/secret`;
    const r = await axios.get(`http://hop.example.test:${hopper.port}/start`, {
      httpAgent: loopbackAgent, proxy: false, timeout: 5_000, maxRedirects: 3,
    });
    expect(r.data).toBe('secret');
    expect(target.hits).toBe(1);
  });

  it('the guarded default redirect cap bounds a redirect loop', async () => {
    const guarded = await captureGuardedOptions();
    expect(guarded.maxRedirects).toBe(SAFE_FETCH_MAX_REDIRECTS);
    let err: any = null;
    try {
      // The guard itself would refuse this loopback hop; the cap is what is
      // under test here, so only the cap is carried over.
      await axios.get(`http://loop.example.test:${looper.port}/start`, {
        httpAgent: loopbackAgent, proxy: false, timeout: 5_000, maxRedirects: guarded.maxRedirects,
      });
    } catch (e) { err = e; }
    expect(err?.code).toBe('ERR_FR_TOO_MANY_REDIRECTS');
    expect(looper.hits).toBe(SAFE_FETCH_MAX_REDIRECTS + 1);
  });
});
