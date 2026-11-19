/**
 * Kagi Search API adapter (CHAT-6) — a hosted, paid search API.
 *
 *   GET https://kagi.com/api/v0/search?q=…&limit=…
 *   Header: Authorization: Bot <token>
 *   → { meta: {…}, data: [ { t: 0, url, title, snippet?, published? }, { t: 1, list: [...] }, … ] }
 *     (t=0 is a search result, t=1 a related-searches block — skipped)
 *   error answers carry { data: null, error: [{ code, msg }] }.
 *
 * Kagi has NO separate news endpoint, so the news vertical uses the same
 * search call (results carry `published` when Kagi knows it).
 */

import {
  WebSearchProviderError,
  MAX_QUERY_CHARS,
  type WebSearchOpts,
  type WebSearchProvider,
  type WebSearchResponse,
} from './types';
import {
  providerGet,
  providerTimeoutMs,
  clampMaxResults,
  parseJsonObject,
  retryAfterMs,
  redirectError,
  cleanText,
  normalizeResults,
} from './http';

export const KAGI_SEARCH_URL = 'https://kagi.com/api/v0/search';

export interface KagiConfig {
  apiKey: string;
}

/** Kagi's own error text, sanitized and capped ('' when the body carries none). */
function kagiErrorText(body: Record<string, any> | null): string {
  const first = Array.isArray(body?.error) ? body!.error[0] : null;
  if (!first || typeof first !== 'object') return '';
  return cleanText(first.msg ?? first.message ?? first.code, 160);
}

async function kagiSearch(cfg: KagiConfig, query: string, opts?: WebSearchOpts): Promise<WebSearchResponse> {
  const q = String(query || '').trim().slice(0, MAX_QUERY_CHARS);
  if (!q) return { results: [] };
  const max = clampMaxResults(opts?.maxResults);
  const params = new URLSearchParams({ q, limit: String(max) });
  const res = await providerGet('kagi', `${KAGI_SEARCH_URL}?${params.toString()}`, {
    Accept: 'application/json',
    Authorization: `Bot ${cfg.apiKey}`,
  }, providerTimeoutMs(opts?.timeoutMs));

  if (res.status >= 300 && res.status < 400) {
    throw redirectError('kagi', res, 'The Kagi API should never redirect — check for an intercepting proxy between Digby and kagi.com.');
  }
  const body = parseJsonObject(res.text);
  const why = kagiErrorText(body);
  if (res.status === 401 || res.status === 403) {
    throw new WebSearchProviderError('kagi', 'auth', `Kagi rejected the API token (HTTP ${res.status}${why ? `: ${why}` : ''}). Re-enter it in Admin → Settings → Web search (kagi.com → Settings → API).`, res.status);
  }
  if (res.status === 402) {
    throw new WebSearchProviderError('kagi', 'auth', `Kagi refused the search for billing reasons (HTTP 402${why ? `: ${why}` : ''}) — top up the API balance on kagi.com.`, 402);
  }
  if (res.status === 429) {
    throw new WebSearchProviderError('kagi', 'rate_limited', `Kagi rate-limited the request (HTTP 429${why ? `: ${why}` : ''}).`, 429, retryAfterMs(res));
  }
  if (res.status >= 400 || res.status === 0) {
    throw new WebSearchProviderError('kagi', 'http', `Kagi answered HTTP ${res.status || 'error'}${why ? ` (${why})` : ''}.`, res.status || undefined);
  }
  if (!body) {
    throw new WebSearchProviderError('kagi', 'malformed', `Kagi answered something that is not a JSON object (${res.text ? 'unparseable body' : 'empty body'}).`, res.status);
  }
  if (why && !Array.isArray(body.data)) {
    throw new WebSearchProviderError('kagi', 'http', `Kagi answered with an error: ${why}.`, res.status);
  }
  if (!Array.isArray(body.data)) {
    throw new WebSearchProviderError('kagi', 'malformed', 'Kagi answered a JSON object with no data[] array.', res.status);
  }
  const rows = body.data.filter((d: any) => d && typeof d === 'object' && d.t === 0);
  const results = normalizeResults(
    rows.map((r: any) => ({ title: r.title, url: r.url, snippet: r.snippet, publishedAt: r.published })),
    max,
  );
  return { results };
}

export function createKagiProvider(cfg: KagiConfig): WebSearchProvider {
  return {
    id: 'kagi',
    search: (q, opts) => kagiSearch(cfg, q, opts),
    // No news endpoint on Kagi's API — the news vertical uses search.
    searchNews: (q, opts) => kagiSearch(cfg, q, opts),
  };
}
