/**
 * Web-search provider seam (roadmap CHAT-6) — the shared types.
 *
 * Before CHAT-6 Bright Data was the only search backend. Every web search in
 * the product (the chat / coding `search_engine` tool, `web_pipe({query})`,
 * `youtube_pipe`, the deterministic SERP injection, the kid path and the news
 * briefing) converges on ONE chokepoint — `mcp-search.callMcpTool('search_engine')`
 * — so the seam lives there: the chokepoint asks the instance which provider
 * is active and either runs the existing Bright Data tiers (direct REST →
 * MCP gateway, byte-identical) or one of the adapters below, whose normalized
 * results are rendered back into the SERP JSON shape (`{"organic":[…]}`) every
 * consumer already parses.
 *
 * PURE leaf: no imports, so jest suites and the pure config module can load it
 * without dragging axios / prisma / logger.
 */

/** Every search backend the instance can be pointed at. */
export const SEARCH_PROVIDER_IDS = ['brightdata', 'searxng', 'brave', 'kagi'] as const;
export type SearchProviderId = (typeof SEARCH_PROVIDER_IDS)[number];
/** The providers configured through the CHAT-6 store columns (Bright Data keeps its own key/zone path). */
export type AltSearchProviderId = Exclude<SearchProviderId, 'brightdata'>;
export const ALT_SEARCH_PROVIDER_IDS: readonly AltSearchProviderId[] = ['searxng', 'brave', 'kagi'];

export function isSearchProviderId(v: unknown): v is SearchProviderId {
  return typeof v === 'string' && (SEARCH_PROVIDER_IDS as readonly string[]).includes(v);
}
export function isAltSearchProviderId(v: unknown): v is AltSearchProviderId {
  return typeof v === 'string' && (ALT_SEARCH_PROVIDER_IDS as readonly string[]).includes(v);
}

/** Human label for logs, tool errors and the admin panel. */
export const SEARCH_PROVIDER_LABEL: Record<SearchProviderId, string> = {
  brightdata: 'Bright Data',
  searxng: 'SearXNG',
  brave: 'Brave Search',
  kagi: 'Kagi',
};

/**
 * Whether queries leave the operator's own infrastructure. The sovereign
 * profile's egress guard covers hosted MODEL APIs only — search providers stay
 * reachable under it — so the admin panel uses this to say plainly where
 * queries go.
 */
export const SEARCH_PROVIDER_HOSTED: Record<SearchProviderId, boolean> = {
  brightdata: true,
  searxng: false,
  brave: true,
  kagi: true,
};

/** One normalized result. Every string is already sanitized and capped. */
export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  /** ISO-8601 when the provider gave a parseable date, else the provider's own short string; absent when none. */
  publishedAt?: string;
}

export interface WebSearchResponse {
  results: WebSearchResult[];
  /**
   * The provider's NATIVE SERP text, when it has one (Bright Data's brd_json
   * body). The chokepoint passes it through untouched so the Bright Data path
   * stays byte-identical for every consumer.
   */
  raw?: string;
}

export interface WebSearchOpts {
  /** Hard wall for the provider call (ms). */
  timeoutMs?: number;
  /** Results wanted (clamped to MAX_RESULTS_CAP). */
  maxResults?: number;
}

/** A provider adapter. `searchNews` may alias `search` (Kagi has no news endpoint). */
export interface WebSearchProvider {
  readonly id: SearchProviderId;
  search(query: string, opts?: WebSearchOpts): Promise<WebSearchResponse>;
  searchNews(query: string, opts?: WebSearchOpts): Promise<WebSearchResponse>;
}

/** Which vertical a search_engine call wants. Absent = 'web'. */
export type SearchVertical = 'web' | 'news';

/** Failure classes — the honest error shape every adapter throws. */
export type WebSearchErrorKind =
  | 'not_configured'
  | 'json_format_disabled'
  | 'redirect'
  | 'auth'
  | 'rate_limited'
  | 'timeout'
  | 'http'
  | 'network'
  | 'malformed'
  | 'unavailable';

export class WebSearchProviderError extends Error {
  constructor(
    public readonly provider: SearchProviderId,
    public readonly kind: WebSearchErrorKind,
    message: string,
    public readonly status?: number,
    /** Retry-After the provider stated (ms, capped), when any. */
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'WebSearchProviderError';
  }

  /** A retry can plausibly succeed (transient vendor/network state, not our configuration). */
  get retryable(): boolean {
    return this.kind === 'timeout' || this.kind === 'rate_limited' || this.kind === 'network' || this.kind === 'unavailable'
      || (this.kind === 'http' && typeof this.status === 'number' && this.status >= 500);
  }
}

// ── Defensive caps (responses are untrusted) ────────────────────────────────

/** Results returned when the caller does not ask (Bright Data's organic page is ~10). */
export const DEFAULT_MAX_RESULTS = 10;
/** Hard ceiling on results kept from any provider response. */
export const MAX_RESULTS_CAP = 20;
export const MAX_TITLE_CHARS = 300;
export const MAX_SNIPPET_CHARS = 500;
export const MAX_URL_CHARS = 2048;
export const MAX_DATE_CHARS = 64;
/** Query length sent to a provider (Brave documents 400 chars / 50 words). */
export const MAX_QUERY_CHARS = 400;
/** Response body ceiling (bytes) — a search API answer is tens of KB. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Per-call wall when the caller passes none. SearXNG fans out to several engines. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;
/** Ceiling on a caller-supplied wall (Bright Data's direct default is 60 s; a provider API never needs that). */
export const MAX_PROVIDER_TIMEOUT_MS = 60_000;
