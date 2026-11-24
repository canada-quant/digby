/**
 * safe-fetch byte cap — enforced by OUR reader, proven against a REAL axios
 * stream.
 *
 * WHY A REAL SERVER. With `responseType: 'stream'` plus a finite axios
 * `maxContentLength`, axios wraps the socket stream in its own limiter that
 * THROWS `AxiosError(ERR_BAD_RESPONSE, 'maxContentLength size of N exceeded')`
 * BEFORE yielding the chunk that would cross the limit. Then:
 *   - the per-chunk cap in `readCappedStream` never runs (dead branch);
 *   - the caller's coded `ESAFETOOLARGE` is never produced, so `fetch_image`
 *     falls through to its generic transport sentence and the model-visible
 *     "Image too large … 5MB cap" wording is lost.
 *
 * Suites that mock `axios.get` hand `readCappedStream` a bare `Readable`, so the
 * axios wrapper — the very thing that pre-empts the cap — never runs there.
 * These arms use a REAL local HTTP server and REAL axios: the first pins the
 * axios behaviour that makes `maxContentLength: -1` necessary, the others pin
 * the fixed behaviour.
 *
 * No DNS guard is exercised here (that is safe-fetch.test.ts's job); these arms
 * call axios directly so the transport is genuine.
 */

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import {
  readCappedStream,
  SAFE_FETCH_TOO_LARGE_CODE,
} from './safe-fetch';

const CAP = 64 * 1024;          // 64 KB
const CHUNK = 8 * 1024;         // 8 KB
const CHUNKS = 24;              // 192 KB total => 3x the cap

let server: http.Server;
let baseUrl: string;
/** Bytes the server actually flushed for the last request — the mid-stream proof. */
let bytesFlushed = 0;

const PROXY_VARS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
const savedProxyEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  // Hermetic: never route the loopback request through a forward proxy.
  for (const k of PROXY_VARS) { savedProxyEnv[k] = process.env[k]; delete process.env[k]; }
  server = http.createServer((req, res) => {
    bytesFlushed = 0;
    res.writeHead(200, { 'content-type': 'image/png' });
    const chunk = Buffer.alloc(CHUNK, 1);
    let sent = 0;
    const pump = () => {
      // Stop pumping if the client destroyed the connection — that is exactly
      // what a mid-stream abort looks like from the server side.
      if (res.destroyed || (res.writableEnded === false && res.writableLength === 0 && sent >= CHUNKS)) {
        if (!res.destroyed) res.end();
        return;
      }
      while (sent < CHUNKS) {
        sent += 1;
        bytesFlushed += CHUNK;
        const ok = res.write(chunk);
        if (!ok) { res.once('drain', pump); return; }
        if (res.destroyed) return;
      }
      res.end();
    };
    // A short delay keeps chunks flowing across ticks, so an abort is observable.
    setTimeout(pump, 5);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/pic.png`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const k of PROXY_VARS) { if (savedProxyEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedProxyEnv[k]; }
});

beforeEach(() => { bytesFlushed = 0; });

describe('byte cap — against the REAL axios stream wrapper', () => {
  it('REGRESSION PIN: axios maxContentLength + stream pre-empts a hand-rolled cap (the bug)', async () => {
    // A finite maxContentLength alongside a stream. This asserts the axios
    // behaviour that would make our cap unreachable — if a future axios stops
    // wrapping, this arm turns red and the -1 workaround can be reconsidered.
    let caught: any = null;
    try {
      const r = await axios.get(baseUrl, {
        responseType: 'stream',
        maxContentLength: CAP,       // <- a finite transport cap
        validateStatus: () => true,
      });
      await readCappedStream(r.data, CAP);
    } catch (err: any) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    // It fails — but with the TRANSPORT's code, not ours: the caller could
    // never map it back to "image too large".
    expect(String(caught?.code)).toBe('ERR_BAD_RESPONSE');
    expect(String(caught?.message)).toMatch(/maxContentLength size of/);
    expect(caught?.code).not.toBe(SAFE_FETCH_TOO_LARGE_CODE);
  });

  it('FIXED: with maxContentLength:-1 OUR reader caps mid-stream and sets ESAFETOOLARGE', async () => {
    // The options safeFetchStream actually sends.
    const r = await axios.get(baseUrl, {
      responseType: 'stream',
      maxContentLength: -1,        // <- axios must not enforce; the cap is ours
      validateStatus: () => true,
    });
    let caught: any = null;
    try {
      await readCappedStream(r.data, CAP);
    } catch (err: any) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    // The code the caller actually maps — reachable ONLY with -1.
    expect(caught.code).toBe(SAFE_FETCH_TOO_LARGE_CODE);
    expect(caught.limit).toBe(CAP);
    expect(caught.observed).toBeGreaterThan(CAP);
    // And it bit mid-stream: fewer than all CHUNKS*CHUNK bytes were produced.
    expect(caught.observed).toBeLessThan(CHUNKS * CHUNK);
  });

  it('FIXED: a body under the cap is read to completion byte-for-byte', async () => {
    const r = await axios.get(baseUrl, { responseType: 'stream', maxContentLength: -1, validateStatus: () => true });
    const buf = await readCappedStream(r.data, CAP * 100);
    expect(buf.length).toBeGreaterThan(0);
    expect(buf.length).toBe(CHUNKS * CHUNK);
  });
});