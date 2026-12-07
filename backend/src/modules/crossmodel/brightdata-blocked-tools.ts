/**
 * Bright Data paid-batch / dataset / scraper-polling tool blocklist.
 *
 * Owner standing requirement: Digby must NEVER expose or be allowed to call
 * Bright Data `data_*`, `web_data_*`, dataset, scraper-polling, snapshot, or
 * AI-insights tools (per-batch/watch billing surfaces exposed when
 * `@brightdata/mcp` runs with `PRO_MODE="true"`).
 *
 * Legitimate Bright Data tools used by Digby, `x-mcp`, and `cloud-driver.ts`:
 *   - `search_engine`, `search_engine_batch`
 *   - `scrape_as_markdown`, `scrape_as_html`, `scrape_batch`, `web_fetch`
 *   - `scraping_browser_*`
 *
 * Pure zero-dependency leaf imported by `mcp-search.ts`, `user-mcp/mcp-client.ts`,
 * `user-mcp/user-mcp-tools.ts`, and `user-mcp/user-mcp.service.ts`.
 * Keep in lockstep with `mcp-gateway/auth-proxy.js` (verified by unit tests).
 */

export const BLOCKED_BRIGHTDATA_TOOL_REASON =
  'Blocked by Digby policy: Bright Data paid batch/dataset/scraper/data_* tools are disabled. Use search_engine, scrape_as_markdown, scrape_as_html, scrape_batch, or scraping_browser_* instead.';

/** Exact Bright Data paid batch/dataset/scraper/AI-insights tool names (lowercase). */
export const BLOCKED_BRIGHTDATA_EXACT_TOOLS: ReadonlySet<string> = new Set([
  'list_dataset_fields',
  'search_dataset',
  'business_search',
  'search_scrapers',
  'get_scraper_details',
  'run_scraper',
  'get_scraper_progress',
  'get_scraper_results',
  'refresh_scrapers',
  'chatgpt_ai_insights',
  'perplexity_ai_insights',
  'ask_brightdata_assistant',
]);

const DATA_PREFIX_RE = /(?:^|[:/._-])(?:web_)?data_/i;
const WEB_DATA_PREFIX_RE = /(?:^|[:/._-])web_data_/i;
const SNAPSHOT_PREFIX_RE = /(?:^|[:/._-])snapshot_/i;
const TRIGGER_DATASET_RE = /(?:^|[:/._-])trigger_[a-z0-9_-]*dataset/i;
const POLL_SNAPSHOT_RE = /(?:^|[:/._-])poll_[a-z0-9_-]*snapshot/i;
const SCRAPING_BROWSER_RE = /^scraping_browser_[a-z0-9_]+$/i;

const BLOCKED_EXACT_SUFFIX_RE = new RegExp(
  `(?:^|[:/._-])(?:${[...BLOCKED_BRIGHTDATA_EXACT_TOOLS].join('|')})$`,
  'i',
);

/**
 * True when `toolName` is a Bright Data `web_data_*` tool (Bright Data's
 * unique prefix — blocked globally across ALL user-MCP servers regardless of
 * hostname, including custom reverse proxies).
 */
export function isWebDataPrefixTool(toolName: string): boolean {
  const raw = String(toolName ?? '').trim();
  if (!raw) return false;
  return WEB_DATA_PREFIX_RE.test(raw);
}

/**
 * True when `toolName` matches ANY blocked Bright Data paid-batch / dataset /
 * scraper-polling / `data_*` / `web_data_*` / `snapshot_*` / insights tool.
 *
 * Returns `false` for all legitimate Bright Data tools:
 *   `search_engine`, `search_engine_batch`, `scrape_as_markdown`,
 *   `scrape_as_html`, `scrape_batch`, `web_fetch`, and `scraping_browser_*`.
 */
export function isBlockedBrightDataTool(toolName: string): boolean {
  const raw = String(toolName ?? '').trim();
  if (!raw) return false;
  if (DATA_PREFIX_RE.test(raw)) return true;
  if (SCRAPING_BROWSER_RE.test(raw)) return false;
  const lower = raw.toLowerCase();
  if (BLOCKED_BRIGHTDATA_EXACT_TOOLS.has(lower)) return true;
  if (BLOCKED_EXACT_SUFFIX_RE.test(raw)) return true;
  if (SNAPSHOT_PREFIX_RE.test(raw)) return true;
  if (TRIGGER_DATASET_RE.test(raw)) return true;
  if (POLL_SNAPSHOT_RE.test(raw)) return true;
  return false;
}

/**
 * True when `url` points at a Bright Data MCP host (`*.brightdata.com`,
 * `brightdata.com`, `brightdata-mcp*`, or `mcp.digby.ai`). Hostname-only check
 * (path/query substrings on unrelated hosts do not match).
 */
export function isBrightDataMcpUrl(url: string): boolean {
  const raw = String(url ?? '').trim();
  if (!raw) return false;
  let host = '';
  try {
    host = new URL(raw).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    if (/^[a-z0-9.-]+(?::\d+)?(?:\/.*)?$/i.test(raw)) {
      try {
        host = new URL(`https://${raw}`).hostname.toLowerCase().replace(/\.$/, '');
      } catch {
        return false;
      }
    } else {
      return false;
    }
  }
  if (!host) return false;
  if (host === 'brightdata.com' || host.endsWith('.brightdata.com')) return true;
  if (host === 'mcp.digby.ai' || host.endsWith('.mcp.digby.ai')) return true;
  if (host === 'brightdata-mcp' || host.startsWith('brightdata-mcp.') || host.includes('brightdata-mcp')) return true;
  return false;
}

/**
 * Combined policy check for user-added MCP servers:
 *  - Blocks `web_data_*` globally across EVERY user-MCP server.
 *  - Blocks the full Bright Data dataset/scraper/`data_*` list whenever the
 *    server URL targets a Bright Data MCP host.
 */
export function isBlockedUserMcpTool(serverUrl: string, toolName: string): boolean {
  if (isWebDataPrefixTool(toolName)) return true;
  return isBrightDataMcpUrl(serverUrl) && isBlockedBrightDataTool(toolName);
}
