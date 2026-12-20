/**
 * Pre-release tool-layer audit (2026-11-10), findings 3 + 5.
 *
 * Finding 3 — ToolCache key case folding. `normalizeKey` used to lowercase
 * every string argument, so `https://Example.com/Path` and
 * `https://example.com/path` (or two case-distinct search queries) hashed to
 * the same key and the second call was served the first's body as a HIT —
 * silent wrong data. Pinned here: strings keep their case, so case-distinct
 * args MISS and each executes; identical args still HIT.
 *
 * Finding 5 — no machine-readable error code. The catch paths now prefix the
 * same human sentence with a stable `[tool_error code=… retryable=…]` header
 * (toolErrorText). Pinned per branch: document tools ⇒ invalid_arguments/true,
 * an unresolvable owner ⇒ not_found/false, the generic catch ⇒ unknown/false;
 * and the existing sentence text is still present after the header.
 */
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  generatedFile: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    aggregate: jest.fn(),
  },
  projectDocument: { findFirst: jest.fn(), findMany: jest.fn() },
  projectChunk: { findMany: jest.fn() },
  chatFile: { findMany: jest.fn() },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('./upload.controller', () => ({
  __esModule: true,
  loadAttachment: jest.fn(async () => null),
}));

jest.mock('./mcp-search', () => ({
  __esModule: true,
  callMcpTool: jest.fn(async () => null),
  webToolsDegraded: jest.fn(() => false),
}));
jest.mock('../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));

// The two seams these tests need to fail on demand.
jest.mock('./document-generator', () => ({
  __esModule: true,
  generateDocument: jest.fn(),
  fillPdfForm: jest.fn(),
  listPdfFormFields: jest.fn(),
}));
jest.mock('./browser-agent', () => ({
  __esModule: true,
  runBrowserAgentSession: jest.fn(),
}));

import { ToolCache, GeneratedFileOwnerError, GENERATED_FILE_OWNER_MSG } from './tool-executor';
import { generateDocument } from './document-generator';
import { runBrowserAgentSession } from './browser-agent';

const mockGenerateDocument = generateDocument as jest.Mock;
const mockRunBrowser = runBrowserAgentSession as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('ToolCache key — string case is preserved (audit finding 3)', () => {
  it('case-distinct URLs MISS and each execute; the identical URL still HITs', async () => {
    const cache = new ToolCache('u1');
    const exec = jest.spyOn(cache as any, 'executeToolCall')
      .mockImplementation(async (...call: any[]) => `body:${call[1].url}`);

    const upper = await cache.getOrExecute('scrape_as_markdown', { url: 'https://Example.com/Path' });
    const lower = await cache.getOrExecute('scrape_as_markdown', { url: 'https://example.com/path' });

    expect(upper).toBe('body:https://Example.com/Path');
    expect(lower).toBe('body:https://example.com/path');
    expect(exec).toHaveBeenCalledTimes(2);

    const again = await cache.getOrExecute('scrape_as_markdown', { url: 'https://example.com/path' });
    expect(again).toBe(lower);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(cache.getStats()).toEqual({ hits: 1, misses: 2, cacheSize: 2 });
  });

  it('case-distinct search queries are different cache entries', async () => {
    const cache = new ToolCache('u1');
    const exec = jest.spyOn(cache as any, 'executeToolCall')
      .mockImplementation(async (...call: any[]) => `serp:${call[1].query}`);

    expect(await cache.getOrExecute('search_engine', { query: 'Swift Concurrency' })).toBe('serp:Swift Concurrency');
    expect(await cache.getOrExecute('search_engine', { query: 'swift concurrency' })).toBe('serp:swift concurrency');
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('trimming and key sorting still normalise: ` x ` and `x` HIT, arg order does not matter', async () => {
    const cache = new ToolCache('u1');
    const exec = jest.spyOn(cache as any, 'executeToolCall').mockResolvedValue('ok');

    await cache.getOrExecute('scrape_as_markdown', { url: 'https://example.com/', note: '  x  ' });
    await cache.getOrExecute('scrape_as_markdown', { note: 'x', url: 'https://example.com/' });

    expect(exec).toHaveBeenCalledTimes(1);
    expect(cache.getStats().hits).toBe(1);
  });
});

describe('tool error envelope (audit finding 5)', () => {
  it('document-tool failure ⇒ [tool_error code=invalid_arguments retryable=true] + the retry sentence', async () => {
    const out = await new ToolCache('u1').getOrExecute('create_document', {
      filename: 'report.xlsx',
      sheets: 'not-an-array',
    });
    expect(out.startsWith('[tool_error code=invalid_arguments retryable=true] Tool call failed: ')).toBe(true);
    expect(out).toContain('`sheets` must be an array');
    expect(out).toContain('correct the arguments and retry (call list_files if you need current file ids).');
  });

  it('unresolvable owner ⇒ [tool_error code=not_found retryable=false] + the unchanged owner message', async () => {
    mockGenerateDocument.mockRejectedValueOnce(new GeneratedFileOwnerError());
    const out = await new ToolCache('u1').getOrExecute('create_document', {
      filename: 'notes.txt',
      content: 'hello',
    });
    expect(out).toBe(`[tool_error code=not_found retryable=false] ${GENERATED_FILE_OWNER_MSG}`);
    expect(out).toContain('File storage is unavailable for this session');
  });

  it('generic thrown failure ⇒ [tool_error code=unknown retryable=false] + the DO NOT retry sentence', async () => {
    mockRunBrowser.mockRejectedValueOnce(new Error('Request failed with status code 500'));
    const out = await new ToolCache('u1').getOrExecute('browser_task', { task: 'open example.com' });
    expect(out.startsWith('[tool_error code=unknown retryable=false] Tool call failed: Request failed with status code 500.')).toBe(true);
    expect(out).toContain('DO NOT retry this tool. Use the information you already have to answer the user\'s question directly.');
  });

  it('the header is stable and parseable (single space, no quotes, boolean literal)', async () => {
    mockGenerateDocument.mockRejectedValueOnce(new Error('boom'));
    const out = await new ToolCache('u1').getOrExecute('create_document', { filename: 'a.txt', content: 'x' });
    expect(out).toMatch(/^\[tool_error code=[a-z_]+ retryable=(?:true|false)\] /);
  });

  /**
   * REGRESSION (adversarial review of this PR, 2026-11-11) — the cached-read
   * hazard the header introduced.
   *
   * `run-read-cache.isUncacheableResult` decided "an error" by matching the
   * sentence's own opening (`Tool [a-z_]+ failed`). Prepending the header put
   * `[tool_error …]` in front of that sentence, so the SAME failure stopped
   * matching and became a CACHEABLE read — a later identical read would be
   * served the failed result as a fresh, successful observation. That is the
   * precise silent-wrong-data class this cache exists to prevent, so it is
   * pinned end-to-end here rather than only at the predicate.
   */
  it('a structured tool-failure result is never cached as a successful read', async () => {
    const { RunReadCache } = require('../digby/coding/run-read-cache');
    mockRunBrowser.mockRejectedValueOnce(new Error('Request failed with status code 500'));
    const out = await new ToolCache('u1').getOrExecute('browser_task', { task: 'open example.com' });
    expect(out.startsWith('[tool_error code=unknown retryable=false]')).toBe(true);

    // The real consumer of every dispatched tool result: recording the failure
    // must be REFUSED, so an identical read a moment later re-executes.
    const cache: any = new RunReadCache(() => 1_000);
    cache.record('schedule_get', '{"id":"x"}', out, 1, 'rcpt-fail');
    expect(cache.lookup('schedule_get', '{"id":"x"}')).toBeNull();

    // Every code the producer can emit is covered, not just the generic branch.
    const { toolErrorText } = require('./tool-executor');
    for (const code of ['invalid_arguments', 'not_found', 'auth', 'rate_limit', 'timeout', 'unavailable', 'unknown']) {
      for (const retryable of [true, false]) {
        const text = toolErrorText({ code, retryable, message: 'Tool call failed: boom.' });
        const c: any = new RunReadCache(() => 0);
        c.record('schedule_get', '{"id":"x"}', text, 1, null);
        expect(c.lookup('schedule_get', '{"id":"x"}')).toBeNull();
      }
    }
  });

  /**
   * The evidence half of the same review: the structured header must not
   * destroy the receipt/id evidence a lane needs. The header is a PREFIX, so
   * the ids stay in the body verbatim — pinned here so a future "prettify the
   * header" change cannot start truncating the sentence behind it.
   */
  it('the header preserves the evidence ids in the sentence behind it', async () => {
    mockRunBrowser.mockRejectedValueOnce(
      new Error('Ambiguous ticket id prefix "abc123de": candidates 9f8e7d6c, 1a2b3c4d (run 42980883427)'),
    );
    const out = await new ToolCache('u1').getOrExecute('browser_task', { task: 'open example.com' });
    expect(out.startsWith('[tool_error code=unknown retryable=false] ')).toBe(true);
    for (const id of ['abc123de', '9f8e7d6c', '1a2b3c4d', '42980883427']) {
      expect(out).toContain(id);
    }
  });
});
