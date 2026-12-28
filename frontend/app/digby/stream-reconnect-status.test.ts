/**
 * Reconnect legibility (ticket eda9119a — Edge stuck on "Connection lost —
 * retrying…"): the pure halves of stream-reconnect-status.ts.
 *   - the status line carries the attempt number (1-based);
 *   - the reachability probe classifies offline / network / unreachable /
 *     server / stream, with a fetch injected per case;
 *   - the diagnosis is informational: a throwing probe yields 'unknown' and
 *     no hint — never an exception into the retry loop;
 *   - the hint renders ONLY under a reconnect status.
 */
import { describe, it, expect } from 'vitest';
import {
  reconnectStatusLine, classifyStreamDrop, streamDropHint, probeReachability, diagnoseStreamDrop,
  isReconnectStatus, healthUrl,
} from './stream-reconnect-status';
import { reconnectBackoff } from './guest-reconnect';

const ok = (r: Response = new Response('{}', { status: 200 })) => Promise.resolve(r);
const fail = () => Promise.reject(new TypeError('Failed to fetch'));

describe('reconnectStatusLine — the attempt count is legible', () => {
  it('fast phase: "Reconnecting… (attempt N)"; slow phase keeps the "Connection lost — retrying" wording with the count', () => {
    expect(reconnectStatusLine(0, false)).toBe('Reconnecting… (attempt 1)');
    expect(reconnectStatusLine(5, true)).toBe('Connection lost — retrying (attempt 6)…');
  });
  it('the slow phase starts where the shared backoff says it does', () => {
    expect(reconnectBackoff(5).slow).toBe(false);
    expect(reconnectBackoff(6).slow).toBe(true);
    expect(reconnectStatusLine(6, reconnectBackoff(6).slow)).toMatch(/^Connection lost — retrying \(attempt 7\)/);
  });
  it('isReconnectStatus recognises only the reconnect lines', () => {
    expect(isReconnectStatus(reconnectStatusLine(0, false))).toBe(true);
    expect(isReconnectStatus(reconnectStatusLine(6, true))).toBe(true);
    expect(isReconnectStatus('Working…')).toBe(false);
    expect(isReconnectStatus(undefined)).toBe(false);
  });
});

describe('classifyStreamDrop — what the two probes saw', () => {
  it('offline wins over everything', () => {
    expect(classifyStreamDrop({ sameOrigin: 'ok', api: 'ok' }, false)).toBe('offline');
  });
  it('origin unreachable ⇒ network (nothing answers)', () => {
    expect(classifyStreamDrop({ sameOrigin: 'fail', api: 'fail' })).toBe('network');
  });
  it('origin ok, API fetch throws ⇒ unreachable (blocked / Digby down)', () => {
    expect(classifyStreamDrop({ sameOrigin: 'ok', api: 'fail' })).toBe('unreachable');
  });
  it('origin ok, API 5xx ⇒ server', () => {
    expect(classifyStreamDrop({ sameOrigin: 'ok', api: 503 })).toBe('server');
    expect(classifyStreamDrop({ sameOrigin: 'ok', api: 502 })).toBe('server');
  });
  it('origin ok, API healthy (200 or a 4xx that still proves reachability) ⇒ stream-only cut', () => {
    expect(classifyStreamDrop({ sameOrigin: 'ok', api: 'ok' })).toBe('stream');
    expect(classifyStreamDrop({ sameOrigin: 'ok', api: 404 })).toBe('stream');
  });
  it('no reading ⇒ unknown', () => {
    expect(classifyStreamDrop(null)).toBe('unknown');
  });
});

describe('streamDropHint — plain language, nothing internal', () => {
  it('every diagnosis except unknown has a hint with no vendor / endpoint / status code', () => {
    for (const d of ['offline', 'network', 'unreachable', 'server', 'stream'] as const) {
      const h = streamDropHint(d)!;
      expect(h.length).toBeGreaterThan(20);
      expect(h).not.toMatch(/https?:|net::|ERR_|\/api\//);
    }
    expect(streamDropHint('unknown')).toBeUndefined();
  });
  it('the "only the stream is cut" hint points at extensions / security settings / proxies and a private window', () => {
    expect(streamDropHint('stream')).toMatch(/extension|security setting|proxy/);
    expect(streamDropHint('stream')).toMatch(/private window/);
  });
});

describe('probeReachability — injected fetch, never throws', () => {
  const mk = (impl: (url: string, init?: RequestInit) => Promise<Response>) => ((url: string, init?: RequestInit) => impl(url, init)) as unknown as typeof fetch;

  it('no fetch available ⇒ a null reading (SSR), diagnosis unknown', async () => {
    const r = await probeReachability({ fetchFn: null, origin: 'https://x', onLine: true, now: 1 });
    expect(r.reading).toBeNull();
    expect((await diagnoseStreamDrop({ fetchFn: null, origin: 'https://x', now: 1 })).diagnosis).toBe('unknown');
  });

  it('probes the origin (HEAD) then GET /health on the API base with cache:no-store', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchSpy = (async (url: string, init?: RequestInit) => { calls.push([url, init]); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    await probeReachability({ fetchFn: fetchSpy, origin: 'https://digby.example', onLine: true, now: 42 });
    expect(calls[0][0]).toBe('https://digby.example/');
    expect(calls[0][1]).toMatchObject({ method: 'HEAD', cache: 'no-store' });
    expect(calls[1][0]).toBe(healthUrl(42));
    expect(calls[1][1]).toMatchObject({ method: 'GET', cache: 'no-store' });
    expect(healthUrl(42)).toMatch(/\/api\/health\?_t=42$/);
  });

  it('API fetch throws ⇒ unreachable; API 503 ⇒ server; all ok ⇒ stream', async () => {
    const bad = mk(async (url) => (url.endsWith('/') ? new Response('', { status: 200 }) : Promise.reject(new TypeError('Failed to fetch'))));
    expect((await diagnoseStreamDrop({ fetchFn: bad, origin: 'https://x', now: 1 })).diagnosis).toBe('unreachable');
    const s503 = mk(async (url) => (url.endsWith('/') ? new Response('', { status: 200 }) : new Response('', { status: 503 })));
    expect((await diagnoseStreamDrop({ fetchFn: s503, origin: 'https://x', now: 1 })).diagnosis).toBe('server');
    const good = mk(async () => new Response('{}', { status: 200 }));
    const d = await diagnoseStreamDrop({ fetchFn: good, origin: 'https://x', now: 1 });
    expect(d.diagnosis).toBe('stream');
    expect(d.hint).toBe(streamDropHint('stream'));
  });

  it('offline (navigator.onLine false) is reported before any probe result', async () => {
    const good = mk(async () => new Response('{}', { status: 200 }));
    expect((await diagnoseStreamDrop({ fetchFn: good, origin: 'https://x', onLine: false, now: 1 })).diagnosis).toBe('offline');
  });

  it('a hanging fetch is aborted at the probe timeout and counts as a failure', async () => {
    const hang = mk((_url, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    const r = await diagnoseStreamDrop({ fetchFn: hang, origin: 'https://x', now: 1, timeoutMs: 50 });
    expect(r.diagnosis).toBe('network');
  });
});
