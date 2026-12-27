/**
 * Web-tool budgets & research-loop soft caps — pure leaf (zero env reads).
 *
 * 1. Quick-lane web-tool budget:
 *    Enforces 1 search + 1 page read on Quick runs carrying `input.webToolCaps`.
 *      search class  search_engine, web_pipe, youtube_pipe              — at most QUICK_WEB_CAP_SEARCH (1) per run
 *      fetch class   scrape_as_markdown, scrape_as_html, scrape_batch,
 *                    browser_task                                       — at most QUICK_WEB_CAP_FETCH (1) per run
 *
 * 2. Unbounded Web Research Retry Loop Soft Cap:
 *    Protects non-Quick chat / external-harness runs and long coding runs from
 *    excessive search/fetch bursts or consecutive empty/blocked/failing web lookups.
 */

export type WebToolClass = 'search' | 'fetch';

export const WEB_TOOL_CLASS: Readonly<Record<string, WebToolClass>> = {
  search_engine: 'search',
  web_pipe: 'search',
  youtube_pipe: 'search',
  scrape_as_markdown: 'fetch',
  scrape_as_html: 'fetch',
  scrape_batch: 'fetch',
  browser_task: 'fetch',
};

const EXTERNAL_WEB_SEARCH_RE = /(?:^|_)(?:web_search|search_web|search_engine|search_engine_batch)$/i;
const EXTERNAL_WEB_FETCH_RE = /(?:^|_)(?:web_fetch|fetch_url|scrape_as_markdown|scrape_as_html|scrape_batch)$/i;

export const QUICK_WEB_CAP_SEARCH = 1;
export const QUICK_WEB_CAP_FETCH = 1;

export const RESEARCH_WEB_CAP_CHAT_TOTAL = 15;
export const RESEARCH_WEB_CAP_CODING_TOTAL = 30;
export const RESEARCH_WEB_UNPRODUCTIVE_STREAK_CHAT = 5;
export const RESEARCH_WEB_UNPRODUCTIVE_STREAK_CODING = 6;

export interface WebToolCaps {
  search: number;
  fetch: number;
  /** 'act' refuses past the cap; 'shadow' only counts. */
  mode: 'act' | 'shadow';
}

export interface WebToolCapState {
  search: number;
  fetch: number;
  /** Calls refused (act). */
  refused: number;
  /** Calls a shadow run would have refused. */
  wouldRefuse: number;
  refusedTools: string[];
}

export function quickWebToolCaps(mode: 'act' | 'shadow'): WebToolCaps {
  return { search: QUICK_WEB_CAP_SEARCH, fetch: QUICK_WEB_CAP_FETCH, mode };
}

export function newWebToolCapState(): WebToolCapState {
  return { search: 0, fetch: 0, refused: 0, wouldRefuse: 0, refusedTools: [] };
}

export function webToolClassOf(tool: string): WebToolClass | null {
  const name = String(tool ?? '').trim();
  if (!name) return null;
  const builtin = WEB_TOOL_CLASS[name];
  if (builtin) return builtin;
  if (EXTERNAL_WEB_SEARCH_RE.test(name)) return 'search';
  if (EXTERNAL_WEB_FETCH_RE.test(name)) return 'fetch';
  return null;
}

/** The built-in tools of one class (what leaves the tool list once the class is spent). */
export function webToolsOfClass(cls: WebToolClass): string[] {
  return Object.entries(WEB_TOOL_CLASS).filter(([, c]) => c === cls).map(([t]) => t);
}

const STATIC_SCRAPE_TOOLS = new Set<string>(['scrape_as_markdown', 'scrape_as_html', 'scrape_batch']);
const quickBrowserFallbackStates = new WeakMap<WebToolCapState, 'granted' | 'used'>();

export const QUICK_BROWSER_FALLBACK_HINT =
  '[HARNESS — Quick lane browser recovery] That static scrape returned a 404, blocked page, or JS-rendered shell with no usable data. Your Quick-lane page-read budget has been refunded ONCE for `browser_task` — call `browser_task` on the site now to fetch the live answer instead of telling the user to check the website themselves.';

/**
 * Count one about-to-execute call against the Quick budget. Mutates `state`. Returns whether the call must be REFUSED
 * (act mode, over the cap) — a refused call is not counted as executed. Pure otherwise.
 */
export function webToolCapCheck(caps: WebToolCaps, state: WebToolCapState, tool: string): { cls: WebToolClass | null; over: boolean; refuse: boolean } {
  const cls = webToolClassOf(tool);
  if (!cls) return { cls: null, over: false, refuse: false };
  const cap = cls === 'search' ? caps.search : caps.fetch;
  const used = cls === 'search' ? state.search : state.fetch;
  const over = used >= cap;
  if (over && cls === 'fetch' && tool === 'browser_task' && quickBrowserFallbackStates.get(state) === 'granted') {
    quickBrowserFallbackStates.set(state, 'used');
    state.fetch += 1;
    return { cls, over: false, refuse: false };
  }
  if (over && caps.mode === 'act') {
    state.refused += 1;
    if (!state.refusedTools.includes(tool)) state.refusedTools.push(tool);
    return { cls, over, refuse: true };
  }
  if (over) state.wouldRefuse += 1;
  if (cls === 'search') state.search += 1; else state.fetch += 1;
  return { cls, over, refuse: false };
}

/**
 * Refund ONE `browser_task` fallback slot on a Quick-lane run when a static
 * scrape spent the fetch budget on a soft-404, blocked page, empty body, or
 * JS-rendered SPA shell. At most one refund per run.
 */
export function webToolCapRefundFailedStaticFetch(
  caps: WebToolCaps,
  state: WebToolCapState,
  tool: string,
  result: string,
): boolean {
  if (!STATIC_SCRAPE_TOOLS.has(tool)) return false;
  if (state.fetch < caps.fetch) return false;
  if (quickBrowserFallbackStates.has(state)) return false;
  if (!isStaticScrapeBrowserFallbackCandidate(result)) return false;
  quickBrowserFallbackStates.set(state, 'granted');
  return true;
}

/**
 * Class-aware Quick-lane web-budget refusal: when the other class's budget is
 * still unspent, tells the model it may still use it; never tells the model to
 * punt to a manual button. Pure.
 */
export function webToolCapRefusal(
  tool: string,
  cls: WebToolClass,
  caps: WebToolCaps,
  state?: Pick<WebToolCapState, 'search' | 'fetch'>,
): string {
  const kind = cls === 'search' ? 'search' : 'page read';
  const otherRemaining = state
    ? (cls === 'search' ? state.fetch < caps.fetch : state.search < caps.search)
    : false;
  const head = `Tool ${tool} failed: [HARNESS — Quick lane web budget] this Quick answer has already used its ${kind} budget (the lane allows ${caps.search} search + ${caps.fetch} page read, then answers). `;
  if (otherRemaining) {
    const kept = cls === 'search'
      ? 'You MAY still open ONE page with scrape_as_markdown from the results you already have (that page-read budget is unspent) — do that if they do not answer the question, otherwise '
      : 'You MAY still run ONE search_engine search (that search budget is unspent) if you have not searched yet — otherwise ';
    return `${head}Do NOT ${cls === 'search' ? 'search' : 'read pages'} again: ${tool} and its kind are removed from your tool list for the rest of this answer. ${kept}answer NOW from what you have, name the source, and if the evidence is still insufficient state clearly what could not be verified so the harness can escalate automatically.`;
  }
  return `${head}Do NOT search or read more: answer NOW from what you already have, name the source, and if the evidence is still insufficient state clearly what could not be verified so the harness can escalate automatically. ${tool} and its kind are removed from your tool list for the rest of this answer.`;
}

// ── Unbounded Web Research Retry Loop Soft Cap ────────────────────────────────

export type WebResearchCapReason = 'total_cap' | 'unproductive_streak';

export interface WebResearchCaps {
  /** Total executed web search + fetch calls permitted in one turn/run. */
  maxTotal: number;
  /** Consecutive empty/blocked/failing web calls before refusing further lookups. */
  maxUnproductiveStreak: number;
}

export interface WebResearchCapState {
  search: number;
  fetch: number;
  totalCalls: number;
  unproductiveStreak: number;
  unproductiveTotal: number;
  refused: number;
  refusedTools: string[];
  lastTripReason: WebResearchCapReason | null;
}

export function defaultWebResearchCaps(profileKind: 'chat' | 'coding'): WebResearchCaps {
  return profileKind === 'coding'
    ? { maxTotal: RESEARCH_WEB_CAP_CODING_TOTAL, maxUnproductiveStreak: RESEARCH_WEB_UNPRODUCTIVE_STREAK_CODING }
    : { maxTotal: RESEARCH_WEB_CAP_CHAT_TOTAL, maxUnproductiveStreak: RESEARCH_WEB_UNPRODUCTIVE_STREAK_CHAT };
}

export function newWebResearchCapState(): WebResearchCapState {
  return {
    search: 0,
    fetch: 0,
    totalCalls: 0,
    unproductiveStreak: 0,
    unproductiveTotal: 0,
    refused: 0,
    refusedTools: [],
    lastTripReason: null,
  };
}

const EXPLICIT_FAILURE_PREFIX_RE = /^(?:\[(?:tool error|unfetchable target|premium domain)\]|Tool\s+\S+\s+failed:|(?:error|failed)\s*:|web_pipe failed|NOT RUN\s*—|FAILED\s*—)/i;
const EMPTY_JSON_RESULTS_RE = /^\{\s*"(?:results|organic|items|data)"\s*:\s*\[\s*\]\s*(?:,|\})/;
const SHORT_EMPTY_SIGNAL_RE = /\b(?:no (?:search )?results(?: found)?|0 results|nothing (?:was )?found|returned no (?:content|results)|empty (?:response|result|body)|no extractable content|could not (?:fetch|retrieve|scrape|load))\b/i;
const SHORT_ERROR_SIGNAL_RE = /\b(?:requires BrightData Premium permissions|cannot be scraped directly|scrape failed|HTTP\s+(?:400|401|402|403|404|429|5\d\d)\b|timed?\s*out|rate[- ]?limit(?:ed)?|blocked by (?:policy|cloudflare|captcha|bot)|access denied|403 forbidden|connection refused|ECONNRESET|ETIMEDOUT|ENOTFOUND)\b/i;
const SHORT_JS_SHELL_RE = /\b(?:enable\s+javascript|javascript\s+(?:is\s+required|must\s+be\s+enabled|is\s+disabled)|please\s+enable\s+javascript|checking\s+your\s+browser|just\s+a\s+moment)\b/i;
const SOFT_ERROR_PAGE_HEAD_RE = /(?:^|[\n|·•—–-])\s*(?:404\b[^\n]{0,40}\bnot\s+found|page\s+not\s+found|not\s*found|error\s*404|403\s+forbidden|access\s+denied)\s*(?:$|\n|\||·|•|—|–|-)/im;
const WEB_PIPE_PRODUCTIVE_RE = /(?:^|\n)SOURCES:\s*\n|chunks embedded to session memory|drawn from search_engine snippets only|served from session memory|(?:^|\n)Digest by \S+/i;

export function isUnproductiveWebResult(result: string): boolean {
  const trimmed = String(result ?? '').trim();
  if (!trimmed) return true;
  if (EXPLICIT_FAILURE_PREFIX_RE.test(trimmed)) return true;
  if (WEB_PIPE_PRODUCTIVE_RE.test(trimmed)) return false;
  if (trimmed.length < 600) {
    if (trimmed === '[]' || trimmed === '{}' || EMPTY_JSON_RESULTS_RE.test(trimmed)) return true;
    if (SHORT_EMPTY_SIGNAL_RE.test(trimmed)) return true;
    if (SHORT_ERROR_SIGNAL_RE.test(trimmed)) return true;
  }
  return false;
}

export function isStaticScrapeBrowserFallbackCandidate(result: string): boolean {
  const trimmed = String(result ?? '').trim();
  if (!trimmed) return true;
  if (WEB_PIPE_PRODUCTIVE_RE.test(trimmed)) return false;
  if (isUnproductiveWebResult(trimmed)) return true;
  if (trimmed.length < 1500 && SHORT_JS_SHELL_RE.test(trimmed)) return true;
  const head = trimmed.slice(0, 260);
  if (SOFT_ERROR_PAGE_HEAD_RE.test(head)) return true;
  return false;
}

export function webResearchCapCheck(
  caps: WebResearchCaps,
  state: WebResearchCapState,
  tool: string,
): { cls: WebToolClass | null; refuse: boolean; reason: WebResearchCapReason | null } {
  const cls = webToolClassOf(tool);
  if (!cls) return { cls: null, refuse: false, reason: null };

  if (caps.maxUnproductiveStreak > 0 && state.unproductiveStreak >= caps.maxUnproductiveStreak) {
    state.refused += 1;
    state.lastTripReason = 'unproductive_streak';
    if (!state.refusedTools.includes(tool)) state.refusedTools.push(tool);
    return { cls, refuse: true, reason: 'unproductive_streak' };
  }

  if (caps.maxTotal > 0 && state.totalCalls >= caps.maxTotal) {
    state.refused += 1;
    state.lastTripReason = 'total_cap';
    if (!state.refusedTools.includes(tool)) state.refusedTools.push(tool);
    return { cls, refuse: true, reason: 'total_cap' };
  }

  state.totalCalls += 1;
  if (cls === 'search') state.search += 1;
  else state.fetch += 1;
  return { cls, refuse: false, reason: null };
}

export function webResearchCapRecordOutcome(
  state: WebResearchCapState,
  tool: string,
  result: string,
): { cls: WebToolClass | null; unproductive: boolean } {
  const cls = webToolClassOf(tool);
  if (!cls) return { cls: null, unproductive: false };
  const unproductive = isUnproductiveWebResult(result);
  if (unproductive) {
    state.unproductiveStreak += 1;
    state.unproductiveTotal += 1;
  } else {
    state.unproductiveStreak = 0;
  }
  return { cls, unproductive };
}

export function webResearchWouldExceed(
  caps: WebResearchCaps,
  state: WebResearchCapState,
  toolNames: readonly string[],
): boolean {
  let webCount = 0;
  for (const name of toolNames) {
    if (webToolClassOf(name) !== null) webCount += 1;
  }
  if (webCount === 0) return false;
  if (caps.maxUnproductiveStreak > 0 && state.unproductiveStreak >= caps.maxUnproductiveStreak) return true;
  if (caps.maxTotal > 0 && state.totalCalls + webCount > caps.maxTotal) return true;
  return false;
}

export function webResearchCapRefusal(
  tool: string,
  state: WebResearchCapState,
  caps: WebResearchCaps,
  reason: WebResearchCapReason,
): string {
  const cause = reason === 'unproductive_streak'
    ? `the last ${state.unproductiveStreak} consecutive web search/fetch call(s) returned empty, blocked, or failed results (limit: ${caps.maxUnproductiveStreak})`
    : `this turn has already made ${state.totalCalls} web search/fetch calls (${state.search} search + ${state.fetch} fetch; soft cap: ${caps.maxTotal})`;
  return `Tool ${tool} failed: [HARNESS — web research cap] ${cause}. Stop searching and synthesize your best verified answer from what you already have right now, with explicit caveats for any sources or details that could not be verified. Web search and fetch tools are removed for the rest of this turn.`;
}
