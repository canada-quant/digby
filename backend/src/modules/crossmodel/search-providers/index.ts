/**
 * Web-search provider seam (roadmap CHAT-6) — registry + the chokepoint's
 * dispatch for a NON-Bright-Data provider.
 *
 * WHERE THE SEAM SITS: every search in the product goes through
 * `mcp-search.callMcpTool('search_engine', …)` (the chat/coding search_engine
 * tool, web_pipe, youtube_pipe, the SERP injection, the kid path, moonshot,
 * and — via searchWithBrightData — the news briefing). That chokepoint reads
 * the instance's active provider (resolved by its per-call pre-flight from
 * Admin → Settings → Web search) and:
 *   - 'brightdata' (the default, and every instance that never chose
 *     otherwise) → the existing Bright Data tiers, byte-identical;
 *   - 'searxng' | 'brave' | 'kagi' → runAltProviderSerp below, whose
 *     normalized results are rendered into the SERP JSON shape
 *     (`{"organic":[{title, link, description, date?}]}`) every consumer
 *     already parses (web_pipe topLinks, youtube_pipe, news extract, the
 *     provider-error guard's organic[] fast-pass, the model itself).
 *
 * FAILURE CONTRACT — the same one the Bright Data path has: the chokepoint
 * resolves `null` and hands the classified failure to
 * `opts.onSerpProviderError`, so each surface renders an explicit "the search
 * provider failed" text (never "no results"). There is NO failover to a
 * different provider: an admin who chose SearXNG to keep queries in-house
 * must never have them silently sent to a hosted API, and a broken config
 * must read as broken.
 */

import logger from '../../../utils/logger';
import { logExternal } from '../../../utils/log-level';
import type { SerpProviderError } from '../serp-provider-guard';
import { recordSearchProviderFailure, clearSearchProviderFailure } from '../../digby/platform/search-config-state';
import {
  WebSearchProviderError,
  SEARCH_PROVIDER_LABEL,
  MAX_QUERY_CHARS,
  type AltSearchProviderId,
  type SearchProviderId,
  type SearchVertical,
  type WebSearchProvider,
  type WebSearchResult,
} from './types';
import { createSearxngProvider } from './searxng';
import { createBraveProvider } from './brave';
import { createKagiProvider } from './kagi';

export * from './types';
export { createSearxngProvider } from './searxng';
export { createBraveProvider } from './brave';
export { createKagiProvider } from './kagi';
export { createBrightDataProvider, parseBrightDataSerp, type BrightDataSerpRoute } from './brightdata';

/** A usable config for one CHAT-6 provider (secrets in plaintext — in-process only, never logged or returned). */
export type AltProviderConfig =
  | { id: 'searxng'; baseUrl: string }
  | { id: 'brave'; apiKey: string }
  | { id: 'kagi'; apiKey: string };

/**
 * What the instance resolves as its search backend RIGHT NOW.
 *   id 'brightdata'        → the existing path (config/problem null).
 *   id alt + config        → that adapter runs.
 *   id alt + problem       → the admin selected it but it cannot run (its key
 *                            no longer decrypts after a JWT_SECRET rotation, its
 *                            row vanished) — the call fails honestly with the
 *                            problem; it does NOT fall back to Bright Data.
 */
export interface ResolvedSearchProvider {
  id: SearchProviderId;
  config: AltProviderConfig | null;
  problem: string | null;
}

export const BRIGHTDATA_RESOLUTION: ResolvedSearchProvider = Object.freeze({ id: 'brightdata', config: null, problem: null }) as ResolvedSearchProvider;

/** Build the adapter for a CHAT-6 provider config. */
export function createAltProvider(cfg: AltProviderConfig): WebSearchProvider {
  switch (cfg.id) {
    case 'searxng': return createSearxngProvider({ baseUrl: cfg.baseUrl });
    case 'brave': return createBraveProvider({ apiKey: cfg.apiKey });
    case 'kagi': return createKagiProvider({ apiKey: cfg.apiKey });
  }
}

/**
 * Render normalized results as the SERP JSON text the search_engine consumers
 * parse. `general` mirrors brd_json's metadata block (harmless to consumers,
 * useful to a reader: it names the provider that answered).
 */
export function renderSerpJson(provider: SearchProviderId, query: string, vertical: SearchVertical, results: WebSearchResult[]): string {
  return JSON.stringify({
    general: { search_engine: provider, query: query.slice(0, MAX_QUERY_CHARS), vertical, results_cnt: results.length },
    organic: results.map((r, i) => ({
      rank: i + 1,
      title: r.title,
      link: r.url,
      description: r.snippet,
      ...(r.publishedAt ? { date: r.publishedAt } : {}),
    })),
  });
}

/** Map an adapter failure onto the chokepoint's existing provider-error shape. */
export function toSerpProviderError(e: WebSearchProviderError): SerpProviderError {
  return {
    provider: e.provider,
    code: e.kind,
    ...(typeof e.status === 'number' && e.status > 0 ? { status: e.status } : {}),
    ...(e.retryAfterMs ? { minWaitMs: e.retryAfterMs } : {}),
    retryable: e.retryable,
    snippet: e.message.slice(0, 160),
    message: e.message,
  };
}

export interface AltSerpRequest {
  query: string;
  vertical?: SearchVertical;
  /** The caller's wall for this call (callMcpTool's timeoutMsOverride). */
  timeoutMs?: number;
}

export interface AltSerpHooks {
  onSerpProviderError?: (detail: SerpProviderError) => void;
}

/**
 * Run one search on the resolved CHAT-6 provider and return the SERP JSON
 * text, or null with the classified failure handed to onSerpProviderError.
 * Never throws.
 */
export async function runAltProviderSerp(active: ResolvedSearchProvider, req: AltSerpRequest, hooks?: AltSerpHooks): Promise<string | null> {
  const vertical: SearchVertical = req.vertical === 'news' ? 'news' : 'web';
  const query = String(req.query ?? '').trim();
  const fail = (e: WebSearchProviderError): null => {
    const detail = toSerpProviderError(e);
    try { hooks?.onSerpProviderError?.(detail); } catch { /* caller telemetry only */ }
    recordSearchProviderFailure({ at: Date.now(), provider: e.provider, code: e.kind, status: e.status, message: e.message });
    const line = `Digby Web Search: ${SEARCH_PROVIDER_LABEL[e.provider]} search failed (${e.kind}${e.status ? `, HTTP ${e.status}` : ''}) — ${e.message}`;
    const meta = { source: 'web-search', tool: 'search_engine', provider: e.provider };
    // The Bright Data taxonomy: the vendor's transient degradation is tagged
    // external (it self-heals); OUR configuration being wrong (auth, JSON
    // format off, redirect, not configured, malformed) stays an untagged warn.
    if (e.retryable) logExternal(line, meta); else logger.warn(line, meta);
    return null;
  };

  if (active.id === 'brightdata') {
    // Defensive: the chokepoint never routes Bright Data here.
    return fail(new WebSearchProviderError('brightdata', 'not_configured', 'internal: Bright Data is served by the existing search tiers, not the provider seam.'));
  }
  const label = SEARCH_PROVIDER_LABEL[active.id];
  if (!active.config || active.config.id !== active.id) {
    return fail(new WebSearchProviderError(
      active.id,
      'not_configured',
      active.problem
        || `${label} is selected as the web-search provider but is not configured — an admin must ${active.id === 'searxng' ? 'enter its base URL' : 're-enter its API key'} in Account → Admin → Settings → Web search (or select another provider).`,
    ));
  }

  const provider = createAltProvider(active.config);
  try {
    const resp = vertical === 'news'
      ? await provider.searchNews(query, { timeoutMs: req.timeoutMs })
      : await provider.search(query, { timeoutMs: req.timeoutMs });
    clearSearchProviderFailure(active.id);
    logger.info(`Digby Web Search: ${label} ${vertical} search ok for "${query.slice(0, 50)}" (${resp.results.length} results)`);
    return renderSerpJson(active.id, query, vertical, resp.results);
  } catch (err: any) {
    if (err instanceof WebSearchProviderError) return fail(err);
    return fail(new WebSearchProviderError(active.id as AltSearchProviderId, 'malformed', `${label} adapter error: ${String(err?.message || err).slice(0, 160)}`));
  }
}
