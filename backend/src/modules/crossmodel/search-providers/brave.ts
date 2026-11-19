/**
 * Brave Search API adapter (CHAT-6) — a hosted search API with its own index.
 *
 *   GET https://api.search.brave.com/res/v1/web/search?q=…   (web)
 *       → { type: 'search', web?: { results: [{ title, url, description, page_age?, age? }] }, … }
 *   GET https://api.search.brave.com/res/v1/news/search?q=…  (news)
 *       → { type: 'news', results: [{ title, url, description, page_age?, age? }] }
 *   Header: X-Subscription-Token: <key>
 *
 * A zero-hit web search omits the `web` block entirely — that is an empty
 * result, not a malformed body. `description` carries <strong> highlight
 * markup, stripped by the shared normalizer.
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
  bodyExcerpt,
  normalizeResults,
} from './http';

export const BRAVE_WEB_SEARCH_URL = 'https://api.search.brave.com/res/v1/web/search';
export const BRAVE_NEWS_SEARCH_URL = 'https://api.search.brave.com/res/v1/news/search';

export interface BraveConfig {
  apiKey: string;
}

const KEY_FIX = 'Re-enter the Brave Search API key in Admin → Settings → Web search (api-dashboard.search.brave.com → API keys).';

async function braveSearch(cfg: BraveConfig, query: string, vertical: 'web' | 'news', opts?: WebSearchOpts): Promise<WebSearchResponse> {
  const q = String(query || '').trim().slice(0, MAX_QUERY_CHARS);
  if (!q) return { results: [] };
  const max = clampMaxResults(opts?.maxResults);
  const params = new URLSearchParams({ q, count: String(max) });
  const base = vertical === 'news' ? BRAVE_NEWS_SEARCH_URL : BRAVE_WEB_SEARCH_URL;
  const res = await providerGet('brave', `${base}?${params.toString()}`, {
    Accept: 'application/json',
    'X-Subscription-Token': cfg.apiKey,
  }, providerTimeoutMs(opts?.timeoutMs));

  if (res.status >= 300 && res.status < 400) {
    throw redirectError('brave', res, 'The Brave Search API should never redirect — check for an intercepting proxy between Digby and api.search.brave.com.');
  }
  const excerpt = bodyExcerpt(res, 120);
  if (res.status === 401 || res.status === 403 || (res.status === 422 && /SUBSCRIPTION_TOKEN|token/i.test(res.text.slice(0, 2000)))) {
    throw new WebSearchProviderError('brave', 'auth', `Brave Search rejected the API key (HTTP ${res.status}). ${KEY_FIX}`, res.status);
  }
  if (res.status === 429) {
    throw new WebSearchProviderError('brave', 'rate_limited', 'Brave Search rate-limited the request (HTTP 429) — the plan\'s per-second or monthly quota is used up.', 429, retryAfterMs(res));
  }
  if (res.status >= 400 || res.status === 0) {
    throw new WebSearchProviderError('brave', 'http', `Brave Search answered HTTP ${res.status || 'error'}${excerpt ? ` (${excerpt})` : ''}.`, res.status || undefined);
  }
  const body = parseJsonObject(res.text);
  if (!body) {
    throw new WebSearchProviderError('brave', 'malformed', `Brave Search answered something that is not a JSON object (${res.text ? 'unparseable body' : 'empty body'}).`, res.status);
  }

  let rows: any[];
  if (vertical === 'news') {
    if (Array.isArray(body.results)) rows = body.results;
    else if (body.type === 'news' && body.results === undefined) rows = [];
    else throw new WebSearchProviderError('brave', 'malformed', 'Brave Search news answer carries no results[] array.', res.status);
  } else if (body.web === undefined) {
    // Zero hits: Brave omits the web block. Anything that is not a search answer at all is malformed.
    if (body.type !== 'search' && body.query === undefined) {
      throw new WebSearchProviderError('brave', 'malformed', 'Brave Search answered a JSON object that is not a search response.', res.status);
    }
    rows = [];
  } else if (body.web && Array.isArray(body.web.results)) {
    rows = body.web.results;
  } else {
    throw new WebSearchProviderError('brave', 'malformed', 'Brave Search web answer carries no web.results[] array.', res.status);
  }

  const results = normalizeResults(
    rows.map((r: any) => ({ title: r?.title, url: r?.url, snippet: r?.description, publishedAt: r?.page_age ?? r?.age })),
    max,
  );
  return { results };
}

export function createBraveProvider(cfg: BraveConfig): WebSearchProvider {
  return {
    id: 'brave',
    search: (q, opts) => braveSearch(cfg, q, 'web', opts),
    searchNews: (q, opts) => braveSearch(cfg, q, 'news', opts),
  };
}
