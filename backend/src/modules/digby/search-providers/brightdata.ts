/**
 * Bright Data adapter (CHAT-6) — the EXISTING search path behind the seam's
 * interface. Behaviour is unchanged by construction: the adapter does not talk
 * to Bright Data itself, it wraps the route mcp-search already runs (direct
 * REST tier with the SERP engine ladder → MCP gateway tier, hedged, with every
 * provider-error guard and redirect unwrap) and hands back that route's text
 * verbatim as `raw`. The chokepoint never re-renders a Bright Data answer, so
 * every consumer keeps reading the exact brd_json payload it read before.
 *
 * `results` (the normalized view) is parsed from that same text for callers
 * that want the interface's shape (the admin "Test search" button).
 */

import {
  WebSearchProviderError,
  type WebSearchOpts,
  type WebSearchProvider,
  type WebSearchResponse,
  type WebSearchResult,
} from './types';
import { clampMaxResults, normalizeResults } from './http';

/** The Bright Data search route: query → SERP text, or null (the existing honest-null contract). */
export type BrightDataSerpRoute = (query: string, timeoutMs: number | undefined) => Promise<string | null>;

/** brd_json SERP text → normalized results (organic[] and news[]). Never throws. */
export function parseBrightDataSerp(raw: string, maxResults?: number): WebSearchResult[] {
  if (typeof raw !== 'string' || !raw) return [];
  const start = raw.indexOf('{');
  if (start < 0) return [];
  let parsed: any;
  try { parsed = JSON.parse(raw.slice(start)); } catch { return []; }
  const organic: any[] = Array.isArray(parsed?.organic) ? parsed.organic : [];
  const news: any[] = Array.isArray(parsed?.news) ? parsed.news : [];
  return normalizeResults(
    [...organic, ...news].map((o: any) => ({
      title: o?.title,
      url: o?.link ?? o?.url,
      snippet: o?.description ?? o?.snippet,
      publishedAt: o?.date ?? o?.age,
    })),
    clampMaxResults(maxResults),
  );
}

export function createBrightDataProvider(route: BrightDataSerpRoute): WebSearchProvider {
  const run = async (query: string, opts?: WebSearchOpts): Promise<WebSearchResponse> => {
    const raw = await route(query, opts?.timeoutMs);
    if (!raw) {
      throw new WebSearchProviderError(
        'brightdata',
        'unavailable',
        'Bright Data returned no results page (no credential resolvable, or both the direct API and the MCP gateway failed) — check Admin → Settings → Web search.',
      );
    }
    return { results: parseBrightDataSerp(raw, opts?.maxResults), raw };
  };
  return {
    id: 'brightdata',
    search: run,
    // The news briefing has always ridden Bright Data's Google SERP — unchanged.
    searchNews: run,
  };
}
