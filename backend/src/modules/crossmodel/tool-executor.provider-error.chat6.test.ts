/**
 * CHAT-6 — what the MODEL sees when a SearXNG / Brave / Kagi search fails.
 *
 * The search tier resolves null and hands the classified failure to
 * onSerpProviderError (the same contract the Bright Data path uses). The
 * search_engine tool must render an explicit "the configured provider failed"
 * text naming that provider and its fix — never "No search results found",
 * never Bright Data's x-brd header names, never the Bright Data
 * not-configured text. A Bright Data detail keeps its existing wording.
 *
 * Harness: the partial-factory mcp-search mock every tool-executor suite uses
 * (callMcpTool replaced), with the callback driven by the test.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  generatedFile: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), aggregate: jest.fn() },
  projectDocument: { findFirst: jest.fn(), findMany: jest.fn() },
  projectChunk: { findMany: jest.fn() },
  chatFile: { findMany: jest.fn() },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));

const mockCall = jest.fn();
jest.mock('./mcp-search', () => ({
  __esModule: true,
  callMcpTool: (...a: any[]) => mockCall(...a),
  webToolsDegraded: jest.fn(() => false),
}));
jest.mock('../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
jest.mock('./browser-agent/glm-client', () => ({ __esModule: true, glmChat: jest.fn(), stripThink: (s: string) => s || '' }));
jest.mock('./browser-agent/router', () => ({ __esModule: true, selectBrowserDriver: jest.fn(), selectLocalFallbackDriver: jest.fn() }));

import { ToolCache } from './tool-executor';
import { recordSearchConfigState, __resetSearchConfigStateForTest, SEARCH_NOT_CONFIGURED_MSG } from '../digby/platform/search-config-state';

async function runSearch(query: string): Promise<string> {
  const cache = new ToolCache({} as any);
  return (cache as any).executeToolCall('search_engine', { query }) as Promise<string>;
}

describe('search_engine tool — CHAT-6 provider failure render', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetSearchConfigStateForTest();
    recordSearchConfigState({ at: Date.now(), anyBackendArmed: true });
  });

  it('a SearXNG JSON-format failure names SearXNG, the class, HTTP 403 and the settings.yml fix', async () => {
    mockCall.mockImplementation(async (_t: string, _a: any, _to: any, opts: any) => {
      opts?.onSerpProviderError?.({
        provider: 'searxng', code: 'json_format_disabled', status: 403, retryable: false,
        snippet: 'x', message: 'SearXNG at http://searxng:8080 refused the JSON API (HTTP 403) — add json to search.formats in settings.yml.',
      });
      return null;
    });
    const out = await runSearch('quarterly earnings calendar');
    expect(out).toContain('the configured search provider (SearXNG)');
    expect(out).toContain('SearXNG error=json_format_disabled');
    expect(out).toContain('HTTP 403');
    expect(out).toContain('search.formats');
    expect(out).toContain('NOT an indication that no results exist');
    expect(out).not.toMatch(/No search results found|x-brd-error-code/);
    expect(out).not.toBe(SEARCH_NOT_CONFIGURED_MSG);
  });

  it('a transient Brave failure says a retry can help', async () => {
    mockCall.mockImplementation(async (_t: string, _a: any, _to: any, opts: any) => {
      opts?.onSerpProviderError?.({ provider: 'brave', code: 'rate_limited', status: 429, retryable: true, snippet: 'x', message: 'Brave Search rate-limited the request (HTTP 429).' });
      return null;
    });
    const out = await runSearch('weather in Toronto');
    expect(out).toContain('Brave Search');
    expect(out).toContain('retry shortly');
  });

  it('a Bright Data provider error keeps its existing x-brd wording (unchanged)', async () => {
    mockCall.mockImplementation(async (_t: string, _a: any, _to: any, opts: any) => {
      opts?.onSerpProviderError?.({ code: 'unexpected_q', status: 502, retryable: false, snippet: 'x' });
      return null;
    });
    const out = await runSearch('anything at all');
    expect(out).toContain('x-brd-error-code=unexpected_q');
    expect(out).not.toContain('configured search provider');
  });
});
