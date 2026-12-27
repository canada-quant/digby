/**
 * Unit tests for `plain-http-scrape.ts` (Wave 7 single-page scrape fast path):
 *   1. `isEligibleForPlainHttpFastPath`: allows public HTML/text URLs; excludes
 *      playbook login-walled/special hosts, Reddit, PDFs/binaries, non-http(s),
 *      SSRF targets, and skip-memoized hosts.
 *   2. `plainHttpSkipHosts`: bounded LRU (512 max), 60 min TTL expiry, test reset.
 *   3. `scrapeWithPlainHttpFastPath`:
 *        - plain-HTTP fast win aborts BrightData immediately & emits web_fetch_path
 *        - BrightData fast win aborts plain-HTTP immediately (0 ms added latency)
 *        - 403 / 429 / challenge / JS-shell memoizes host & awaits BrightData
 *        - skip-memoized host skips plain-HTTP on subsequent scrapes
 *        - BrightData empty/null falls back cleanly to readable plain-HTTP text
 *        - SSRF DNS rebind to loopback refuses plain-HTTP before axios.get
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockRecordWebFetchPath = jest.fn();
jest.mock('./web-fetch-path-metric', () => ({
  __esModule: true,
  recordWebFetchPath: (...args: any[]) => mockRecordWebFetchPath(...args),
}));

jest.mock('axios');
jest.mock('node:dns', () => ({
  __esModule: true,
  promises: { lookup: jest.fn() },
  lookup: jest.fn(),
}));

import axios from 'axios';
import {
  clearPlainHttpSkipHostsForTest,
  directFetchResolveBlockedReason,
  isEligibleForPlainHttpFastPath,
  isPlainHttpSkipHost,
  notePlainHttpSkipHost,
  PLAIN_HTTP_SKIP_MAX_HOSTS,
  PLAIN_HTTP_SKIP_TTL_MS,
  scrapeWithPlainHttpFastPath,
} from './plain-http-scrape';

const mockAxiosGet = axios.get as jest.Mock;
const mockDnsLookup = (require('node:dns').promises.lookup as jest.Mock);

const CLEAN_HTML = `<!doctype html><html><head><title>Docs</title><script>var secret = 1;</script></head><body><main><h1>API Reference</h1><p>${'Readable documentation paragraph with concrete technical facts. '.repeat(20)}</p></main></body></html>`;
const CHALLENGE_HTML = '<!doctype html><html><head><title>Just a moment...</title></head><body><div id="challenge-platform"></div><p>Checking your browser before accessing. Verify you are human.</p></body></html>';
const JS_SHELL_HTML = '<!doctype html><html><body><div id="root"></div><p>You need to enable JavaScript to run this app.</p></body></html>';

beforeEach(() => {
  jest.resetAllMocks();
  clearPlainHttpSkipHostsForTest();
  mockDnsLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

describe('isEligibleForPlainHttpFastPath & plainHttpSkipHosts LRU', () => {
  it('accepts public http(s) article/doc URLs and rejects login-walled, reddit, PDF/binary, SSRF, and non-http URLs', () => {
    expect(isEligibleForPlainHttpFastPath('https://docs.python.org/3/library/asyncio.html')).toBe(true);
    expect(isEligibleForPlainHttpFastPath('http://example.org/blog/post')).toBe(true);

    // Non-http(s) & SSRF targets
    expect(isEligibleForPlainHttpFastPath('ftp://example.org/file')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('http://127.0.0.1/admin')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('http://localhost/health')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('http://svc.internal/metrics')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('https://example.org:8443/private')).toBe(false);

    // PDFs & binaries
    expect(isEligibleForPlainHttpFastPath('https://arxiv.org/pdf/2501.00001')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('https://example.org/report.pdf')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('https://example.org/photo.png')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('https://example.org/archive.tar.gz')).toBe(false);

    // Curated login-walled/special domains & Reddit
    expect(isEligibleForPlainHttpFastPath('https://x.com/user/status/123')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('https://www.linkedin.com/in/someone')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('https://www.tiktok.com/@someone/video/123')).toBe(false);
    expect(isEligibleForPlainHttpFastPath('https://www.reddit.com/r/typescript/comments/abc/title/')).toBe(false);
  });

  it('memoizes skip hosts with a 60 min TTL and bounded 512-host LRU eviction', () => {
    const t0 = 1_700_000_000_000;
    notePlainHttpSkipHost('https://cf-walled.example/page', t0);
    expect(isPlainHttpSkipHost('cf-walled.example', t0 + 1_000)).toBe(true);
    expect(isEligibleForPlainHttpFastPath('https://cf-walled.example/other', t0 + 1_000)).toBe(false);

    // Expires after 60 min
    expect(isPlainHttpSkipHost('cf-walled.example', t0 + PLAIN_HTTP_SKIP_TTL_MS)).toBe(false);
    expect(isEligibleForPlainHttpFastPath('https://cf-walled.example/other', t0 + PLAIN_HTTP_SKIP_TTL_MS)).toBe(true);

    // LRU cap evicts oldest host once > 512
    for (let i = 0; i < PLAIN_HTTP_SKIP_MAX_HOSTS + 5; i++) {
      notePlainHttpSkipHost(`host-${i}.example`, t0 + i);
    }
    expect(isPlainHttpSkipHost('host-0.example', t0 + 10_000)).toBe(false);
    expect(isPlainHttpSkipHost(`host-${PLAIN_HTTP_SKIP_MAX_HOSTS + 4}.example`, t0 + 10_000)).toBe(true);
  });
});

describe('scrapeWithPlainHttpFastPath', () => {
  it('returns plain-HTTP text immediately when clean >= 500 chars beats slow BrightData, aborts BrightData, and records web_fetch_path', async () => {
    mockAxiosGet.mockResolvedValueOnce({
      status: 200,
      data: CLEAN_HTML,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });

    let bdSignalAborted = false;
    const callBrightData = jest.fn(
      (signal: AbortSignal) =>
        new Promise<string | null>((resolve) => {
          signal.addEventListener('abort', () => {
            bdSignalAborted = true;
            resolve(null);
          });
        }),
    );

    const res = await scrapeWithPlainHttpFastPath('https://docs.example.org/api', callBrightData);
    expect(res.winner).toBe('plain_http');
    expect(res.plainHttpAttempted).toBe(true);
    expect(res.plainHttpHtml).toBe(true);
    expect(res.text).toContain('API Reference');
    expect(res.text).not.toContain('<script');
    expect(bdSignalAborted).toBe(true);
    expect(mockRecordWebFetchPath).toHaveBeenCalledWith(
      'scrape_as_markdown',
      expect.objectContaining({ winner: 'plain_http', directOutcome: 'ok', html: true }),
      expect.any(Number),
    );
  });

  it('returns BrightData result immediately and aborts plain-HTTP when BrightData wins first', async () => {
    let plainAborted = false;
    mockAxiosGet.mockImplementationOnce((_url: string, cfg: any) => {
      return new Promise((_resolve, reject) => {
        cfg?.signal?.addEventListener('abort', () => {
          plainAborted = true;
          reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' }));
        });
      });
    });

    const callBrightData = jest.fn(async () => '# Fast BrightData Page\n' + 'Content line. '.repeat(30));
    const res = await scrapeWithPlainHttpFastPath('https://fast-bd.example.org/article', callBrightData);
    expect(res.winner).toBe('brightdata');
    expect(res.text).toContain('Fast BrightData Page');
    // BrightData resolved on microtask 1, so plain-HTTP was aborted either pre-GET or via signal
    expect(plainAborted || mockAxiosGet.mock.calls.length === 0).toBe(true);
    expect(mockRecordWebFetchPath).not.toHaveBeenCalled();
  });

  it('memoizes host on 403/429/challenge/JS-shell and seamlessly awaits BrightData with 0 added latency', async () => {
    const cases: Array<{ name: string; host: string; setup: () => void }> = [
      {
        name: 'HTTP 403',
        host: 'walled-403.example',
        setup: () => mockAxiosGet.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { response: { status: 403 } })),
      },
      {
        name: 'HTTP 429',
        host: 'walled-429.example',
        setup: () => mockAxiosGet.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { response: { status: 429 } })),
      },
      {
        name: 'bot challenge',
        host: 'walled-cf.example',
        setup: () => mockAxiosGet.mockResolvedValueOnce({ status: 200, data: CHALLENGE_HTML, headers: { 'content-type': 'text/html' } }),
      },
      {
        name: 'JS shell',
        host: 'walled-spa.example',
        setup: () => mockAxiosGet.mockResolvedValueOnce({ status: 200, data: JS_SHELL_HTML, headers: { 'content-type': 'text/html' } }),
      },
    ];

    for (const c of cases) {
      c.setup();
      const bdMarkdown = `# BrightData Recovered (${c.name})\n` + 'Real content from unlocker. '.repeat(25);
      const callBrightData = jest.fn(
        () => new Promise<string>((resolve) => setTimeout(() => resolve(bdMarkdown), 15)),
      );

      const url = `https://${c.host}/doc`;
      const res = await scrapeWithPlainHttpFastPath(url, callBrightData);
      expect(res.winner).toBe('brightdata');
      expect(res.text).toBe(bdMarkdown);
      expect(isPlainHttpSkipHost(c.host)).toBe(true);

      // Next scrape on the same host skips plain-HTTP completely
      mockAxiosGet.mockClear();
      const res2 = await scrapeWithPlainHttpFastPath(`https://${c.host}/second`, async () => bdMarkdown);
      expect(res2.winner).toBe('brightdata');
      expect(res2.plainHttpAttempted).toBe(false);
      expect(mockAxiosGet).not.toHaveBeenCalled();
    }
  });

  it('falls back to readable plain-HTTP text (>= 200 chars) when BrightData returns null', async () => {
    const shortCleanHtml = `<!doctype html><html><body><h1>Notice</h1><p>${'Valid readable content. '.repeat(14)}</p></body></html>`;
    mockAxiosGet.mockResolvedValueOnce({ status: 200, data: shortCleanHtml, headers: { 'content-type': 'text/html' } });

    const res = await scrapeWithPlainHttpFastPath('https://fallback.example/note', async () => null);
    expect(res.winner).toBe('plain_http');
    expect(res.brightDataEmpty).toBe(true);
    expect(res.text).toContain('Valid readable content.');
    expect(mockRecordWebFetchPath).toHaveBeenCalledWith(
      'scrape_as_markdown',
      expect.objectContaining({ winner: 'plain_http', directOutcome: 'ok', fallback: true }),
      expect.any(Number),
    );
  });

  it('refuses SSRF DNS rebind to loopback before axios.get while allowing BrightData to complete', async () => {
    mockDnsLookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    const bdResult = '# Publicly Cached Content\n' + 'Details. '.repeat(30);
    const res = await scrapeWithPlainHttpFastPath(
      'https://rebind.example/page',
      () => new Promise<string>((resolve) => setTimeout(() => resolve(bdResult), 10)),
    );
    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(res.winner).toBe('brightdata');
    expect(res.text).toBe(bdResult);
    expect(res.plainHttpTerminalReject).toBe(true);
  });

  it('sets plainHttpTerminalReject=false on short fast-path timeout vs true on 403/challenge/JS-shell so slow public hosts still get the 10s direct fallback', async () => {
    // 2.5 s fast-path timeout + BrightData null → plainHttpTerminalReject MUST be false
    mockAxiosGet.mockRejectedValueOnce(Object.assign(new Error('timeout of 2500ms exceeded'), { code: 'ECONNABORTED' }));
    const timeoutRes = await scrapeWithPlainHttpFastPath('https://slow-public.example/doc', async () => null);
    expect(timeoutRes.winner).toBe('none');
    expect(timeoutRes.plainHttpAttempted).toBe(true);
    expect(timeoutRes.plainHttpTerminalReject).toBe(false);

    // HTTP 403 + BrightData null → plainHttpTerminalReject MUST be true
    mockAxiosGet.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { response: { status: 403 } }));
    const forbiddenRes = await scrapeWithPlainHttpFastPath('https://blocked-403.example/doc', async () => null);
    expect(forbiddenRes.winner).toBe('none');
    expect(forbiddenRes.plainHttpTerminalReject).toBe(true);

    // Bot challenge + BrightData null → plainHttpTerminalReject MUST be true
    mockAxiosGet.mockResolvedValueOnce({ status: 200, data: CHALLENGE_HTML, headers: { 'content-type': 'text/html' } });
    const challengeRes = await scrapeWithPlainHttpFastPath('https://challenge-only.example/doc', async () => null);
    expect(challengeRes.winner).toBe('none');
    expect(challengeRes.plainHttpTerminalReject).toBe(true);
  });

  it('bounds hung DNS lookups in directFetchResolveBlockedReason and fails closed without hanging', async () => {
    mockDnsLookup.mockImplementationOnce(() => new Promise(() => {})); // never resolves
    const t0 = Date.now();
    const reason = await directFetchResolveBlockedReason('https://hung-dns.example/page', 30);
    const elapsed = Date.now() - t0;
    expect(reason).toContain('ETIMEOUT');
    expect(reason).toContain('refusing rather than fetching an unverified host');
    expect(elapsed).toBeLessThan(500);
  });
});
