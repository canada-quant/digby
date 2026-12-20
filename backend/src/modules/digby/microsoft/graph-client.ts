/**
 * Microsoft Graph v1.0 client (AGT-3) — `fetch` only, no SDK.
 *
 *  - Base URL https://graph.microsoft.com/v1.0. Absolute URLs (an
 *    `@odata.nextLink`) are followed ONLY when they point back at
 *    graph.microsoft.com over https — the bearer token never leaves for another
 *    host, whatever a response body says.
 *  - 429 and 503 are retried, honouring `Retry-After` (seconds or an HTTP
 *    date), bounded three ways: at most `maxRetries` (default 3) retries, no
 *    single wait above MAX_RETRY_WAIT_MS, and no more than RETRY_BUDGET_MS of
 *    waiting in total. A throttled request was not processed, so retrying a
 *    POST (a send) is safe here; network errors and timeouts are NOT retried
 *    (a send may have landed).
 *  - Paging via `@odata.nextLink`, capped by pages AND items (graphPaged).
 *  - Callers pass `$select` so payloads stay small.
 *  - Every failure is a GraphApiError carrying Graph's status + error code;
 *    graphErrorText() turns it into ONE readable line for a tool result
 *    (integrations/integration-error.ts wording, plus Graph-specific 403 / 404).
 *
 * SOVEREIGN PROFILE: the global `fetch` is resolved at CALL time, never
 * captured at import, so config/model-profile.ts's egress guard (which wraps
 * globalThis.fetch at boot) sees every Graph request exactly as it sees the
 * Google connector's. graph.microsoft.com and login.microsoftonline.com are
 * not hosted MODEL APIs, so the guard lets them through — the same rule as
 * Google Workspace. The hard boundary on a sovereign / air-gapped instance is
 * network egress control (docs/MICROSOFT_365.md).
 */

import { INTEGRATION_SERVICES, integrationErrorText, clipErrorDetail } from '../integrations/integration-error';
import { GRAPH_BASE_URL, GRAPH_ORIGIN } from './microsoft-config';

const SERVICE = INTEGRATION_SERVICES.microsoft;

export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RETRIES = 3;
export const MAX_RETRY_WAIT_MS = 10_000;
export const RETRY_BUDGET_MS = 20_000;
/** Paging caps — a caller may ask for less, never more. */
export const PAGE_CAP_MAX = 10;
export const ITEM_CAP_MAX = 500;

export interface GraphDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}
let injected: GraphDeps = {};
/** Tests only: replace fetch / sleep / clock (null restores the defaults). */
export function __setGraphDepsForTests(deps: GraphDeps | null): void {
  injected = deps ?? {};
}
const doFetch: typeof fetch = (input: any, init?: any) => (injected.fetch ?? globalThis.fetch)(input, init);
const sleep = (ms: number) => (injected.sleep ? injected.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms)));
const now = () => (injected.now ? injected.now() : Date.now());

/** A failed Graph call. status 0 = no HTTP answer (network / timeout / refused URL). */
export class GraphApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly detail: string,
    public readonly operation: string,
    public readonly retryAfterMs?: number,
  ) {
    super(`Graph ${operation} failed: ${status || 'no response'} ${code}${detail ? ` — ${detail}` : ''}`);
    this.name = 'GraphApiError';
  }
  /** Platform-side (Graph unreachable / failing for everyone) vs the user's own request. */
  get platformSide(): boolean {
    return this.status === 0 || this.status >= 500;
  }
}

/** Retry-After: delta-seconds or an HTTP date → ms from now; null when absent/unparseable. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number = now()): number | null {
  if (value == null) return null;
  const v = String(value).trim();
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.max(0, Math.round(Number(v) * 1000));
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - nowMs);
}

/** OData-friendly query string: `$select` / `@microsoft.graph.*` keys stay literal, values are encoded. */
export function buildGraphQuery(query: Record<string, string | number | boolean | undefined | null> | undefined): string {
  if (!query) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k).replace(/^%24/, '$').replace(/^%40/, '@')}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/** Resolve a relative Graph path or a nextLink. Throws on any URL that is not https://graph.microsoft.com/… */
export function resolveGraphUrl(pathOrUrl: string, operation: string): string {
  const p = String(pathOrUrl ?? '');
  if (/^https?:\/\//i.test(p)) {
    let u: URL;
    try { u = new URL(p); } catch { throw new GraphApiError(0, 'invalid_url', 'unparseable link', operation); }
    if (u.protocol !== 'https:' || u.origin !== GRAPH_ORIGIN || u.username || u.password) {
      throw new GraphApiError(0, 'refused_url', `refused to send the token to ${u.host}`, operation);
    }
    return u.toString();
  }
  return `${GRAPH_BASE_URL}${p.startsWith('/') ? '' : '/'}${p}`;
}

export interface GraphRequestInit {
  /** What was attempted, in words ("mail search") — used in error text. */
  operation: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  query?: Record<string, string | number | boolean | undefined | null>;
  /** JSON body (serialised here). */
  json?: unknown;
  /** Raw body (uploads). */
  rawBody?: Buffer | string;
  contentType?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
}

async function readGraphError(res: Response, operation: string, retryAfterMs?: number): Promise<GraphApiError> {
  let code = `http_${res.status}`;
  let detail = '';
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text);
      const e = j?.error;
      if (e && typeof e === 'object') {
        code = String(e.code || code);
        detail = String(e.message || '');
      } else if (typeof j?.error === 'string') {
        code = j.error;
        detail = String(j.error_description || '');
      }
    } catch {
      detail = text.slice(0, 200);
    }
  } catch { /* body unreadable */ }
  return new GraphApiError(res.status, code, clipErrorDetail(detail, 200), operation, retryAfterMs);
}

/**
 * One Graph call with bounded 429/503 retries. Resolves the parsed JSON (or
 * undefined for 202/204 / an empty body); rejects with GraphApiError.
 */
export async function graphRequest<T = any>(token: string, pathOrUrl: string, init: GraphRequestInit): Promise<T> {
  const res = await graphFetch(token, pathOrUrl, init);
  if (res.status === 202 || res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new GraphApiError(res.status, 'invalid_json', 'Graph answered with a non-JSON body', init.operation);
  }
}

/** The retry loop. Returns the successful (2xx/3xx) Response; rejects with GraphApiError otherwise. */
async function graphFetch(token: string, pathOrUrl: string, init: GraphRequestInit, redirect: 'follow' | 'manual' = 'follow'): Promise<Response> {
  const operation = init.operation;
  const isAbsolute = /^https?:\/\//i.test(String(pathOrUrl));
  const url = resolveGraphUrl(pathOrUrl, operation) + (isAbsolute ? '' : buildGraphQuery(init.query));
  const maxRetries = Math.max(0, Math.min(init.maxRetries ?? DEFAULT_MAX_RETRIES, 5));
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    ...(init.headers ?? {}),
  };
  let body: string | Uint8Array | undefined;
  if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers['Content-Type'] = 'application/json';
  } else if (init.rawBody !== undefined) {
    body = typeof init.rawBody === 'string' ? init.rawBody : new Uint8Array(init.rawBody);
    headers['Content-Type'] = init.contentType || 'application/octet-stream';
  }

  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    let res: Response;
    try {
      res = await doFetch(url, { method: init.method ?? 'GET', headers, body, signal: ctrl.signal, redirect });
    } catch (err: any) {
      clearTimeout(timer);
      if (err instanceof GraphApiError) throw err;
      const aborted = ctrl.signal.aborted || err?.name === 'AbortError';
      throw new GraphApiError(0, aborted ? 'timeout' : 'network_error', aborted ? `no answer within ${Math.round(timeoutMs / 1000)} s` : String(err?.code || err?.cause?.code || err?.message || err), operation);
    }
    clearTimeout(timer);
    if (res.ok || (redirect === 'manual' && res.status >= 300 && res.status < 400)) return res;

    if ((res.status === 429 || res.status === 503) && attempt < maxRetries) {
      const hinted = parseRetryAfter(res.headers.get('retry-after'));
      const wait = hinted ?? Math.min(1000 * 2 ** attempt, MAX_RETRY_WAIT_MS);
      if (wait <= MAX_RETRY_WAIT_MS && waited + wait <= RETRY_BUDGET_MS) {
        try { await res.body?.cancel(); } catch { /* drain best-effort */ }
        waited += wait;
        await sleep(wait);
        continue;
      }
      // The server asked for longer than we will hold a tool call open — fail now, say how long.
      throw await readGraphError(res, operation, wait);
    }
    const ra = parseRetryAfter(res.headers.get('retry-after'));
    throw await readGraphError(res, operation, ra ?? undefined);
  }
}

export interface GraphPage<T> {
  items: T[];
  /** More results exist beyond the caps (a nextLink was left unfollowed, or items were cut). */
  truncated: boolean;
  pages: number;
}

/**
 * GET a collection and follow `@odata.nextLink` up to `maxPages` pages and
 * `maxItems` items (both clamped to PAGE_CAP_MAX / ITEM_CAP_MAX).
 */
export async function graphPaged<T = any>(
  token: string,
  path: string,
  init: GraphRequestInit & { maxPages?: number; maxItems?: number },
): Promise<GraphPage<T>> {
  const maxPages = Math.max(1, Math.min(init.maxPages ?? 5, PAGE_CAP_MAX));
  const maxItems = Math.max(1, Math.min(init.maxItems ?? 100, ITEM_CAP_MAX));
  const items: T[] = [];
  let next: string | undefined = path;
  let pages = 0;
  let truncated = false;
  while (next) {
    const page: any = await graphRequest(token, next, { ...init, method: 'GET', query: pages === 0 ? init.query : undefined });
    pages++;
    const value: T[] = Array.isArray(page?.value) ? page.value : [];
    const room = maxItems - items.length;
    if (value.length > room) {
      items.push(...value.slice(0, room));
      truncated = true;
      break;
    }
    items.push(...value);
    const link = typeof page?.['@odata.nextLink'] === 'string' ? page['@odata.nextLink'] : undefined;
    if (!link) break;
    if (pages >= maxPages || items.length >= maxItems) { truncated = true; break; }
    next = link;
  }
  return { items, truncated, pages };
}

/**
 * Download a driveItem's bytes: GET …/content answers 302 to a pre-authenticated
 * URL on the file host — followed WITHOUT the bearer token. `maxBytes` caps
 * the read (content-length first, then the bytes actually received).
 */
export async function graphDownload(token: string, path: string, opts: { operation: string; maxBytes: number; timeoutMs?: number }): Promise<Buffer> {
  const first = await graphFetch(token, path, { operation: opts.operation, timeoutMs: opts.timeoutMs }, 'manual');
  let res = first;
  if (first.status >= 300 && first.status < 400) {
    const loc = first.headers.get('location');
    if (!loc) throw new GraphApiError(first.status, 'no_location', 'download redirect without a Location', opts.operation);
    let u: URL;
    try { u = new URL(loc); } catch { throw new GraphApiError(first.status, 'invalid_location', 'unparseable download URL', opts.operation); }
    if (u.protocol !== 'https:') throw new GraphApiError(first.status, 'refused_url', 'download URL is not https', opts.operation);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    try {
      res = await doFetch(u.toString(), { method: 'GET', signal: ctrl.signal, redirect: 'follow' });
    } catch (err: any) {
      throw new GraphApiError(0, ctrl.signal.aborted ? 'timeout' : 'network_error', String(err?.code || err?.message || err), opts.operation);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw await readGraphError(res, opts.operation);
  }
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > opts.maxBytes) {
    try { await res.body?.cancel(); } catch { /* drain best-effort */ }
    throw new GraphApiError(413, 'too_large', `file is ${Math.round(len / 1024)} KB (limit ${Math.round(opts.maxBytes / 1024)} KB)`, opts.operation);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > opts.maxBytes) {
    throw new GraphApiError(413, 'too_large', `file is ${Math.round(buf.length / 1024)} KB (limit ${Math.round(opts.maxBytes / 1024)} KB)`, opts.operation);
  }
  return buf;
}

/** ONE readable line for a failed call — what the model reads in a tool result. */
export function graphErrorText(err: unknown, fallbackOperation = 'call'): string {
  if (!(err instanceof GraphApiError)) {
    return integrationErrorText(SERVICE, fallbackOperation, 'other', null, String((err as any)?.message ?? err));
  }
  const op = err.operation || fallbackOperation;
  const detail = [err.code, err.detail].filter(Boolean).join(': ');
  if (err.status === 0) {
    if (err.code === 'refused_url' || err.code === 'invalid_url') return integrationErrorText(SERVICE, op, 'other', null, detail);
    return integrationErrorText(SERVICE, op, 'network', null, detail);
  }
  if (err.status === 401) return integrationErrorText(SERVICE, op, 'auth', 401, detail);
  if (err.status === 403) {
    return `Microsoft 365 ${op} was refused (HTTP 403: ${clipErrorDetail(detail)}) — the connected account is not allowed to do this. ` +
      'It may be a resource the account cannot see, a permission this connection was never granted (turn the feature on in Account → Integrations → Microsoft 365), ' +
      "or a policy of the organisation's admin. Do not retry; say which of these it likely is.";
  }
  if (err.status === 404) {
    return `Microsoft 365 ${op}: not found (HTTP 404${err.detail ? `: ${clipErrorDetail(err.detail)}` : ''}) — check the id; ids come from the list/search tools of the SAME connected account.`;
  }
  if (err.status === 413) return `Microsoft 365 ${op} refused: ${clipErrorDetail(err.detail || 'too large')}.`;
  if (err.status === 429) {
    const secs = err.retryAfterMs ? ` (Graph asked to wait ${Math.ceil(err.retryAfterMs / 1000)} s)` : '';
    return `Microsoft 365 ${op} was rate-limited by Microsoft Graph (HTTP 429)${secs} — try again in a minute.`;
  }
  if (err.status >= 500) return integrationErrorText(SERVICE, op, 'down', err.status, detail);
  return integrationErrorText(SERVICE, op, 'other', err.status, detail);
}
