/**
 * AGT-8 — a small Google API client for work sync (Drive v3 + Admin SDK
 * Directory), `fetch` only, with the SAME throttling contract as the Graph
 * client (microsoft/graph-client.ts):
 *
 *  - 429 and 503 (and Drive's 403 rateLimitExceeded / userRateLimitExceeded)
 *    are retried, honouring `Retry-After` (seconds or an HTTP date), bounded
 *    three ways — at most MAX_RETRIES retries, no single wait above
 *    MAX_RETRY_WAIT_MS, no more than RETRY_BUDGET_MS of waiting per call;
 *    beyond that the call fails with ProviderHttpError carrying the wait, and
 *    the engine parks the source until then (work_sync_sources.backoffUntil).
 *  - Only https://www.googleapis.com and https://admin.googleapis.com are ever
 *    called: the bearer token never leaves for another host.
 *  - The global `fetch` is resolved at CALL time (the sovereign egress guard
 *    wraps it at boot — Google Workspace is not a model API, so it passes, the
 *    same rule as the existing Google connector).
 *
 * Errors carry the status and Google's reason code — never the message body
 * (it can echo a file name).
 */

import { ProviderHttpError } from './errors';
import { parseRetryAfter } from '../microsoft/graph-client';

export const DRIVE_API = 'https://www.googleapis.com/drive/v3';
export const DIRECTORY_API = 'https://admin.googleapis.com/admin/directory/v1';
const ALLOWED_ORIGINS = new Set(['https://www.googleapis.com', 'https://admin.googleapis.com']);

export const MAX_RETRIES = 3;
export const MAX_RETRY_WAIT_MS = 10_000;
export const RETRY_BUDGET_MS = 20_000;
const TIMEOUT_MS = 30_000;

export interface GoogleHttpDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}
let injected: GoogleHttpDeps = {};
/** Tests only: replace fetch / sleep (null restores the defaults). */
export function __setGoogleHttpDepsForTests(deps: GoogleHttpDeps | null): void { injected = deps ?? {}; }
const doFetch: typeof fetch = (input: any, init?: any) => (injected.fetch ?? globalThis.fetch)(input, init);
const sleep = (ms: number) => (injected.sleep ? injected.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));

function buildUrl(base: string, query?: Record<string, string | number | boolean | undefined | null>): string {
  const u = new URL(base);
  if (!ALLOWED_ORIGINS.has(u.origin) || u.protocol !== 'https:') throw new ProviderHttpError(0, 'refused_url');
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    u.searchParams.set(k, String(v));
  }
  return u.toString();
}

async function reasonOf(res: Response): Promise<string> {
  try {
    const j: any = await res.json();
    const reason = j?.error?.errors?.[0]?.reason || j?.error?.status || j?.error;
    return typeof reason === 'string' ? reason.slice(0, 64) : `http_${res.status}`;
  } catch {
    return `http_${res.status}`;
  }
}

const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'RESOURCE_EXHAUSTED']);

/** One Google call with bounded throttling retries. `as: 'json'` parses; 'buffer' returns the bytes (capped). */
export async function googleRequest<T = any>(
  token: string,
  url: string,
  opts: { query?: Record<string, string | number | boolean | undefined | null>; as?: 'json' | 'buffer'; maxBytes?: number } = {},
): Promise<T> {
  const full = buildUrl(url, opts.query);
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    let res: Response;
    try {
      res = await doFetch(full, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: opts.as === 'buffer' ? '*/*' : 'application/json' }, signal: ctrl.signal });
    } catch (err: any) {
      clearTimeout(timer);
      throw new ProviderHttpError(0, ctrl.signal.aborted ? 'timeout' : 'network_error');
    }
    clearTimeout(timer);
    if (res.ok) {
      if (opts.as === 'buffer') {
        const len = Number(res.headers.get('content-length'));
        if (opts.maxBytes && Number.isFinite(len) && len > opts.maxBytes) {
          try { await res.body?.cancel(); } catch { /* drain best-effort */ }
          throw new ProviderHttpError(413, 'too_large');
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (opts.maxBytes && buf.length > opts.maxBytes) throw new ProviderHttpError(413, 'too_large');
        return buf as unknown as T;
      }
      const text = await res.text();
      if (!text) return undefined as T;
      try { return JSON.parse(text) as T; } catch { throw new ProviderHttpError(res.status, 'invalid_json'); }
    }
    const reason = await reasonOf(res);
    const throttled = res.status === 429 || res.status === 503 || (res.status === 403 && RATE_REASONS.has(reason));
    const hinted = parseRetryAfter(res.headers.get('retry-after'));
    if (throttled && attempt < MAX_RETRIES) {
      const wait = hinted ?? Math.min(1000 * 2 ** attempt, MAX_RETRY_WAIT_MS);
      if (wait <= MAX_RETRY_WAIT_MS && waited + wait <= RETRY_BUDGET_MS) {
        waited += wait;
        await sleep(wait);
        continue;
      }
      throw new ProviderHttpError(429, reason, wait);
    }
    if (throttled) throw new ProviderHttpError(429, reason, hinted ?? MAX_RETRY_WAIT_MS);
    throw new ProviderHttpError(res.status, reason, hinted ?? undefined);
  }
}
