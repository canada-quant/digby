/**
 * Web-search provider seam (CHAT-6) — the ONE defensive HTTP + normalization
 * layer every non-Bright-Data adapter uses.
 *
 * Responses are UNTRUSTED (a provider, a misconfigured reverse proxy, or a
 * hijacked DNS name can answer anything), so:
 *  - redirects are NEVER followed (`maxRedirects: 0`) — a search API call that
 *    redirects is reported as a configuration problem naming the Location, so
 *    an API key can never be replayed to a different host;
 *  - the body is read as TEXT with a byte ceiling and parsed here, never by
 *    axios' JSON transform;
 *  - every status code comes back to the adapter (`validateStatus: () => true`)
 *    so each provider maps its own 401/403/429 semantics;
 *  - every result string is stripped of markup/control characters and capped,
 *    URLs must parse as http(s), duplicates are dropped and the list is capped.
 *
 * Uses the repo's existing HTTP client (axios) — no new dependency.
 */

import axios from 'axios';
import {
  WebSearchProviderError,
  MAX_RESPONSE_BYTES,
  MAX_RESULTS_CAP,
  DEFAULT_MAX_RESULTS,
  MAX_TITLE_CHARS,
  MAX_SNIPPET_CHARS,
  MAX_URL_CHARS,
  MAX_DATE_CHARS,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  MAX_PROVIDER_TIMEOUT_MS,
  SEARCH_PROVIDER_LABEL,
  type SearchProviderId,
  type WebSearchResult,
} from './types';

export interface ProviderHttpResponse {
  status: number;
  /** Lower-cased header map (axios already lower-cases in Node). */
  headers: Record<string, unknown>;
  /** The raw body as text ('' when none). */
  text: string;
}

/** Clamp a caller-supplied wall to a sane window; undefined → the default. */
export function providerTimeoutMs(timeoutMs?: number): number {
  const n = Number(timeoutMs);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PROVIDER_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(n), 1_000), MAX_PROVIDER_TIMEOUT_MS);
}

/** Clamp a requested result count to [1, MAX_RESULTS_CAP]. */
export function clampMaxResults(n?: number): number {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_MAX_RESULTS;
  return Math.min(Math.floor(v), MAX_RESULTS_CAP);
}

const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT']);

/**
 * GET a provider API URL. Resolves with EVERY HTTP status (the adapter maps
 * them); rejects only with a WebSearchProviderError for transport failures
 * (timeout, DNS/connection errors, an oversized body).
 */
export async function providerGet(
  provider: SearchProviderId,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<ProviderHttpResponse> {
  const label = SEARCH_PROVIDER_LABEL[provider];
  try {
    const r = await axios.get(url, {
      headers,
      timeout: timeoutMs,
      maxRedirects: 0,
      maxContentLength: MAX_RESPONSE_BYTES,
      responseType: 'text',
      transformResponse: [(d: any) => d],
      validateStatus: () => true,
    });
    const data = (r as any)?.data;
    const text = typeof data === 'string' ? data : (data == null ? '' : (() => { try { return JSON.stringify(data); } catch { return ''; } })());
    return { status: Number((r as any)?.status) || 0, headers: ((r as any)?.headers ?? {}) as Record<string, unknown>, text };
  } catch (err: any) {
    const code = typeof err?.code === 'string' ? err.code : '';
    const msg = String(err?.message || err || '');
    if (TIMEOUT_CODES.has(code) || /timeout/i.test(msg)) {
      throw new WebSearchProviderError(provider, 'timeout', `${label} did not answer within ${Math.round(timeoutMs / 1000)} s (timeout).`);
    }
    if (/maxContentLength|max(imum)? ?body ?length/i.test(msg) || code === 'ERR_FR_MAX_BODY_LENGTH_EXCEEDED') {
      throw new WebSearchProviderError(provider, 'malformed', `${label} answered with a body larger than ${Math.round(MAX_RESPONSE_BYTES / 1024)} KB — refused (not a search API response).`);
    }
    throw new WebSearchProviderError(provider, 'network', `${label} could not be reached (${code || msg.slice(0, 80) || 'network error'}).`);
  }
}

/** The response's content-type header, lower-cased ('' when absent). */
export function contentTypeOf(res: ProviderHttpResponse): string {
  return String(res.headers?.['content-type'] ?? '').toLowerCase();
}

/** An HTML page where JSON was expected (a web UI, a login wall, an error page). */
export function looksLikeHtml(res: ProviderHttpResponse): boolean {
  if (contentTypeOf(res).includes('text/html')) return true;
  return /^\s*<(?:!doctype|html|head|body|\?xml|[a-z])/i.test(res.text.slice(0, 200));
}

/** Parse a JSON OBJECT body; null for anything else (array, scalar, garbage). */
export function parseJsonObject(text: string): Record<string, any> | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** Retry-After (seconds or HTTP date) → ms, capped at 60 s; undefined when absent/unparseable. */
export function retryAfterMs(res: ProviderHttpResponse): number | undefined {
  const raw = res.headers?.['retry-after'];
  if (raw == null) return undefined;
  const s = String(raw).trim();
  if (/^\d{1,6}$/.test(s)) return Math.min(parseInt(s, 10) * 1000, 60_000);
  const when = Date.parse(s);
  if (!Number.isNaN(when)) return Math.min(Math.max(when - Date.now(), 0), 60_000);
  return undefined;
}

/** A redirect from a search API is a configuration problem — never followed. */
export function redirectError(provider: SearchProviderId, res: ProviderHttpResponse, fix: string): WebSearchProviderError {
  const loc = cleanText(res.headers?.['location'], 200);
  return new WebSearchProviderError(
    provider,
    'redirect',
    `${SEARCH_PROVIDER_LABEL[provider]} answered HTTP ${res.status} redirecting${loc ? ` to ${loc}` : ''} — Digby does not follow redirects for search API calls. ${fix}`,
    res.status,
  );
}

/** A short, sanitized excerpt of an error body for the operator-facing message. */
export function bodyExcerpt(res: ProviderHttpResponse, max = 160): string {
  return cleanText(res.text, max);
}

// ── Normalization ────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'", '&apos;': "'", '&nbsp;': ' ' };

/** Plain text: markup stripped, a few entities decoded, control chars removed, whitespace collapsed, capped. */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  let s = String(v);
  // Bound the work on a hostile body before any regex runs over it.
  if (s.length > max * 8 + 1024) s = s.slice(0, max * 8 + 1024);
  s = s.replace(/<[^>]{0,500}>/g, ' ');
  s = s.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39|#x27);/gi, (m) => ENTITIES[m.toLowerCase()] ?? m);
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max).trimEnd() : s;
}

/** An absolute http(s) URL within the length cap, or null. */
export function cleanUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > MAX_URL_CHARS) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u.href.length > MAX_URL_CHARS ? null : u.href;
  } catch {
    return null;
  }
}

/** ISO-8601 for a plausible date, else the provider's own short text ("2 days ago"), else undefined. */
export function cleanDate(v: unknown): string | undefined {
  if (v == null || v === '') return undefined;
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const s = String(v).trim();
  if (!s) return undefined;
  // Only date-shaped strings go through Date.parse (it accepts oddities like "1").
  if (/^\d{4}-\d{2}-\d{2}/.test(s) || /\b\d{4}\b/.test(s)) {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) {
      const y = new Date(t).getUTCFullYear();
      if (y >= 1990 && y <= 2100) return new Date(t).toISOString();
    }
  }
  const text = cleanText(s, MAX_DATE_CHARS);
  return text || undefined;
}

/** Raw provider items → sanitized, deduped, capped results. Items without a usable URL are dropped. */
export function normalizeResults(
  items: Array<{ title?: unknown; url?: unknown; snippet?: unknown; publishedAt?: unknown }>,
  maxResults: number,
): WebSearchResult[] {
  const out: WebSearchResult[] = [];
  const seen = new Set<string>();
  // Bound the scan, not just the output: a hostile array of a million junk rows
  // must not be walked end to end.
  const scanLimit = Math.max(maxResults * 5, 50);
  for (let i = 0; i < items.length && i < scanLimit && out.length < maxResults; i++) {
    const it = items[i];
    if (!it || typeof it !== 'object') continue;
    const url = cleanUrl(it.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    let title = cleanText(it.title, MAX_TITLE_CHARS);
    if (!title) {
      try { title = new URL(url).hostname; } catch { title = url.slice(0, MAX_TITLE_CHARS); }
    }
    const snippet = cleanText(it.snippet, MAX_SNIPPET_CHARS);
    const publishedAt = cleanDate(it.publishedAt);
    out.push(publishedAt ? { title, url, snippet, publishedAt } : { title, url, snippet });
  }
  return out;
}
