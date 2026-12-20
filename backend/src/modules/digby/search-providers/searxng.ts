/**
 * SearXNG adapter (CHAT-6) — a self-hosted metasearch instance the operator
 * runs (air-gap safe: queries go only to the instance you point Digby at,
 * and from there to whichever engines YOU enabled in its settings.yml).
 *
 *   GET {baseUrl}/search?q=…&format=json          (web)
 *   GET {baseUrl}/search?q=…&format=json&categories=news   (news)
 *   → { results: [{ title, url, content, publishedDate? }, …], … }
 *
 * The JSON output format is OFF by default in SearXNG: an instance without
 * `json` in `search.formats` answers the JSON request with HTTP 403 (or, behind
 * some proxies, an HTML page). That is the #1 setup mistake, so it gets its own
 * error naming the exact setting.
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
  looksLikeHtml,
  parseJsonObject,
  retryAfterMs,
  redirectError,
  bodyExcerpt,
  cleanText,
  normalizeResults,
} from './http';

export interface SearxngConfig {
  /** Normalized base URL (no trailing slash), e.g. http://searxng:8080 */
  baseUrl: string;
}

/** The operator-facing explanation for the JSON-format-disabled class. */
export function searxngJsonDisabledMessage(baseUrl: string, how: string): string {
  return `SearXNG at ${baseUrl} ${how} — its JSON output format is not enabled. `
    + 'Add json to search.formats in the instance\'s settings.yml (search: { formats: [html, json] }) and restart SearXNG; '
    + 'if it already is, check that the base URL points at SearXNG itself and not at a login page or another site.';
}

/** Build the request URL (exported for tests). */
export function searxngSearchUrl(baseUrl: string, query: string, vertical: 'web' | 'news'): string {
  const params = new URLSearchParams({ q: query, format: 'json' });
  if (vertical === 'news') params.set('categories', 'news');
  return `${baseUrl.replace(/\/+$/, '')}/search?${params.toString()}`;
}

async function searxngSearch(cfg: SearxngConfig, query: string, vertical: 'web' | 'news', opts?: WebSearchOpts): Promise<WebSearchResponse> {
  const q = String(query || '').trim().slice(0, MAX_QUERY_CHARS);
  if (!q) return { results: [] };
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const res = await providerGet('searxng', searxngSearchUrl(base, q, vertical), { Accept: 'application/json' }, providerTimeoutMs(opts?.timeoutMs));

  if (res.status >= 300 && res.status < 400) {
    throw redirectError('searxng', res, 'Set the SearXNG base URL to the final address (including https:// and any path prefix).');
  }
  if (res.status === 403) {
    throw new WebSearchProviderError('searxng', 'json_format_disabled', searxngJsonDisabledMessage(base, 'refused the JSON API (HTTP 403)'), 403);
  }
  if (res.status === 401) {
    throw new WebSearchProviderError('searxng', 'auth', `SearXNG at ${base} answered HTTP 401 — Digby sends no credentials to SearXNG; expose the instance to the Digby backend without an authenticating proxy (e.g. on the internal Docker network).`, 401);
  }
  if (res.status === 429) {
    throw new WebSearchProviderError('searxng', 'rate_limited', `SearXNG at ${base} rate-limited the request (HTTP 429). If its bot limiter is on (server.limiter), allow the Digby backend's address (botdetection pass_ip) or turn the limiter off for a private instance.`, 429, retryAfterMs(res));
  }
  if (res.status >= 400 || res.status === 0) {
    throw new WebSearchProviderError('searxng', 'http', `SearXNG at ${base} answered HTTP ${res.status || 'error'}${bodyExcerpt(res) ? ` (${bodyExcerpt(res, 120)})` : ''}.`, res.status || undefined);
  }
  if (looksLikeHtml(res)) {
    throw new WebSearchProviderError('searxng', 'json_format_disabled', searxngJsonDisabledMessage(base, 'answered with an HTML page instead of JSON'), res.status);
  }
  const body = parseJsonObject(res.text);
  if (!body || !Array.isArray(body.results)) {
    throw new WebSearchProviderError('searxng', 'malformed', `SearXNG at ${base} answered something that is not a SearXNG JSON result (${res.text ? 'no results[] array' : 'empty body'}).`, res.status);
  }
  const results = normalizeResults(
    body.results.map((r: any) => ({ title: r?.title, url: r?.url, snippet: r?.content, publishedAt: r?.publishedDate ?? r?.pubdate })),
    clampMaxResults(opts?.maxResults),
  );
  // An EMPTY answer while SearXNG reports engines that did not respond is not
  // "no results" — its upstream engines are blocked / rate-limited / timing
  // out (the common failure of a fresh instance). Say so instead of letting
  // the model read an empty topic.
  const unresponsive: unknown[] = Array.isArray(body.unresponsive_engines) ? body.unresponsive_engines : [];
  if (!results.length && unresponsive.length) {
    const names = unresponsive.slice(0, 5)
      .map((e: any) => (Array.isArray(e) ? `${cleanText(e[0], 40)}${e[1] ? ` (${cleanText(e[1], 60)})` : ''}` : cleanText(e?.engine ?? e, 40)))
      .filter(Boolean)
      .join(', ');
    throw new WebSearchProviderError(
      'searxng',
      'unavailable',
      `SearXNG at ${base} returned no results and reported ${unresponsive.length} unresponsive engine(s)${names ? `: ${names}` : ''} — its upstream engines are failing (blocked, rate-limited or timing out); check the engines enabled in its settings.yml.`,
      res.status,
    );
  }
  return { results };
}

export function createSearxngProvider(cfg: SearxngConfig): WebSearchProvider {
  return {
    id: 'searxng',
    search: (q, opts) => searxngSearch(cfg, q, 'web', opts),
    searchNews: (q, opts) => searxngSearch(cfg, q, 'news', opts),
  };
}
