/**
 * Tests for web_pipe bounded async page-recall storage, 250 ms post-digest grace
 * race, honesty invariant on queue-full/fail, read-your-writes flush, and
 * active straggler-cut thresholds.
 *
 * Bare hermetic environment (zero config/env or config/redis imports).
 */

const mockCallMcpTool = jest.fn();
jest.mock('../mcp-search', () => ({
  __esModule: true,
  callMcpTool: (...a: any[]) => mockCallMcpTool(...a),
  extractPdfTextFromUrl: jest.fn(async () => null),
}));
const mockStoreFindings = jest.fn();
let registeredFlusher: ((sessionId: string, timeoutMs: number) => Promise<void>) | null = null;
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  storeFindings: (...a: any[]) => mockStoreFindings(...a),
  registerSessionStoreFlusher: (fn: any) => { registeredFlusher = fn; },
}));
const mockRunHelper = jest.fn();
jest.mock('./helper-seat', () => ({
  __esModule: true,
  runHelperSeatCompletion: (...a: any[]) => mockRunHelper(...a),
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

import {
  RAG_QUERIES_MARKER,
  STRAGGLER_GRACE_MS,
  STRAGGLER_MIN_INFLIGHT_MS,
  PROTECTED_MIN_INFLIGHT_MS,
  WEB_PIPE_STORE_GRACE_MS,
  WEB_PIPE_STORE_MAX_CONCURRENT,
  WEB_PIPE_STORE_MAX_QUEUE,
  __resetWebPipeStoreQueueForTests,
  flushPendingSessionStores,
  runWebPipe,
} from './web-pipe';
import { createMemoryPageRecallStore, pageRecallKey, registerPageRecallStore } from './web-pipe-page-recall';

const GOOD_BODY = 'A'.repeat(600);
const DIGEST_WITH_HINTS = `Tight summary of facts.\n- Source 1: details.\n\n${RAG_QUERIES_MARKER}\n- query alpha\n- query beta`;

beforeEach(() => {
  jest.clearAllMocks();
  __resetWebPipeStoreQueueForTests();
  registerPageRecallStore(null);
  mockCallMcpTool.mockImplementation(async (tool: string) => {
    if (tool === 'scrape_as_markdown') return GOOD_BODY;
    return null;
  });
  mockRunHelper.mockResolvedValue({
    text: DIGEST_WITH_HINTS,
    model: 'helper-test',
    label: 'helper-test',
  });
});

afterEach(() => {
  __resetWebPipeStoreQueueForTests();
  registerPageRecallStore(null);
});

describe('web_pipe bounded async storage & active straggler thresholds', () => {
  it('exports active straggler-cut thresholds below the 12 s scrape wall', () => {
    expect(STRAGGLER_MIN_INFLIGHT_MS).toBe(9_000);
    expect(STRAGGLER_GRACE_MS).toBe(3_500);
    expect(PROTECTED_MIN_INFLIGHT_MS).toBe(12_000);
    expect(WEB_PIPE_STORE_GRACE_MS).toBe(250);
    expect(WEB_PIPE_STORE_MAX_CONCURRENT).toBe(12);
    expect(WEB_PIPE_STORE_MAX_QUEUE).toBe(64);
    expect(typeof registeredFlusher).toBe('function');
  });

  it('hands slow storeFindings off after the grace window, preserves SEARCH_MEMORY QUERIES, remembers page keys on completion, and flushes cleanly for read-your-writes', async () => {
    const recall = createMemoryPageRecallStore();
    registerPageRecallStore(recall);

    let finishStore!: (n: number) => void;
    let storeCompleted = false;
    mockStoreFindings.mockImplementation(
      () => new Promise<number>((resolve) => {
        finishStore = (n: number) => {
          storeCompleted = true;
          resolve(n);
        };
      }),
    );

    const url = 'https://example.test/async-page';
    const res = await runWebPipe('sess-async-1', { urls: [url] }, undefined, { storeGraceMs: 25, sameHostGapMs: 0 });
    expect(res.ok).toBe(true);
    expect(res.storePending).toBe(true);
    expect(res.storedChunks).toBe(0);
    expect(res.timing?.storeAsync).toBe(true);
    expect(res.summary).toContain(RAG_QUERIES_MARKER);
    expect(storeCompleted).toBe(false);

    const flushP = flushPendingSessionStores('sess-async-1', 2000);
    setTimeout(() => finishStore(3), 15);
    await flushP;
    expect(storeCompleted).toBe(true);

    await new Promise((r) => setTimeout(r, 10));
    const recalled = await recall.recallMany([pageRecallKey('sess-async-1', url)]);
    expect(recalled).toEqual(['1']);
  });

  it('honesty rule: strips SEARCH_MEMORY QUERIES when bounded store queue is full', async () => {
    const releasers: Array<() => void> = [];
    mockStoreFindings.mockImplementation(
      () => new Promise<number>((resolve) => {
        releasers.push(() => resolve(1));
      }),
    );

    const capacity = WEB_PIPE_STORE_MAX_CONCURRENT + WEB_PIPE_STORE_MAX_QUEUE;
    const fillerRuns: Array<Promise<any>> = [];
    for (let i = 0; i < capacity; i++) {
      fillerRuns.push(
        runWebPipe(`sess-fill-${i}`, { urls: [`https://fill-${i}.example.test/p`] }, undefined, { storeGraceMs: 5, sameHostGapMs: 0 }),
      );
    }
    await Promise.all(fillerRuns);

    const overflow = await runWebPipe(
      'sess-overflow',
      { urls: ['https://overflow.example.test/p'] },
      undefined,
      { storeGraceMs: 5, sameHostGapMs: 0 },
    );
    expect(overflow.ok).toBe(true);
    expect(overflow.storePending).toBeUndefined();
    expect(overflow.storedChunks).toBe(0);
    expect(overflow.summary).not.toContain(RAG_QUERIES_MARKER);

    for (const rel of releasers) rel();
    await new Promise((r) => setTimeout(r, 15));
  });

  it('honesty rule: strips SEARCH_MEMORY QUERIES when storeFindings fails within grace window', async () => {
    mockStoreFindings.mockRejectedValue(new Error('pgvector unreachable'));
    const res = await runWebPipe(
      'sess-fail-1',
      { urls: ['https://fail.example.test/p'] },
      undefined,
      { storeGraceMs: 50, sameHostGapMs: 0 },
    );
    expect(res.ok).toBe(true);
    expect(res.storePending).toBeUndefined();
    expect(res.storedChunks).toBe(0);
    expect(res.summary).not.toContain(RAG_QUERIES_MARKER);
  });

  it('honesty rule: handles synchronous throw inside storeFindings without hanging flushPendingSessionStores', async () => {
    mockStoreFindings.mockImplementation(() => {
      throw new Error('sync store boom');
    });
    const res = await runWebPipe(
      'sess-sync-throw-1',
      { urls: ['https://sync-throw.example.test/p'] },
      undefined,
      { storeGraceMs: 50, sameHostGapMs: 0 },
    );
    expect(res.ok).toBe(true);
    expect(res.storePending).toBeUndefined();
    expect(res.storedChunks).toBe(0);
    expect(res.summary).not.toContain(RAG_QUERIES_MARKER);
    await expect(flushPendingSessionStores('sess-sync-throw-1', 200)).resolves.toBeUndefined();
  });
});
