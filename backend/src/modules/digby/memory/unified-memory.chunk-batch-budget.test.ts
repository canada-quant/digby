/**
 * G4 embed-batch budget lever (2026-12-31, todo eb82ca61 / Fleet Supervisor
 * steer 16:46Z) — CHUNK_CHARS <= 3,200 so TWO store chunks share ONE 6,500-char
 * outbound embed batch.
 *
 * MEASURED (get_fleet_telemetry view=metrics, 15:00Z/16:00Z buckets on e2a82fe1):
 *   - unified_memory_embed_failed 15:00Z 13 rows / 152 rows lost (web_pipe 18,
 *     cross_checker 12, orchestrator 5, all caller_timeout, maxChars 3500);
 *     16:00Z 8 rows (web_pipe caller_timeout bursts 16:01:18–16:03:26Z).
 *   - rag_embed_call 15:00 attempt 27/39 ok (0.6923), roll-up 3/30 (0.10);
 *     attempt chars p50 3,496 / p95 5,747.
 *
 * CAUSE: CHUNK_CHARS was 3,500 — MORE than half of EMBED_BATCH_MAX_CHARS
 * (6,500). splitEmbedBatches admits a row only when `curChars + len <=
 * maxChars`, so 2 × 3,500 = 7,000 > 6,500 -> every store chunk was a SOLO
 * outbound batch. An 18-chunk memStore call was 18 serial HTTP requests under
 * the 6 s/batch call budget (cap 90 s) with EMBED_OUTBOUND_CONCURRENCY 2 + the
 * gate's 2 slots (WAIT_SLOT_S 4.0 s) -> budget exhausted mid-loop ->
 * caller_timeout (ms 0) -> the whole store landed keyword-only.
 *
 * FIX: CHUNK_CHARS = 3,200 (<= 6,500 / 2) -> two chunks per outbound batch
 * (2 × 3,200 = 6,400 <= 6,500), 18 chunks -> 9 batches, still <= the 3-row
 * EMBED_BATCH_SIZE cap and inside the gate's MICRO_BATCH_MAX_CHARS 6,500
 * pass-through threshold (no gate micro-split).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./text-utils', () => ({ stripNulBytes: (s: string) => s, stripPgUnsafe: (s: string) => s }));
jest.mock('../model-endpoints/matryoshka', () => ({ truncateMatryoshka: (v: any) => v }));
jest.mock('../../../utils/utility-llm', () => ({ utilityChat: jest.fn() }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../model-endpoints/model-roles.service', () => ({
  __esModule: true,
  getModelRoleOverrides: jest.fn(async () => ({})),
  getModelRoleFallbacks: jest.fn(async () => ({})),
}));
jest.mock('../model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: jest.fn(async () => null),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: {
    RAG_RERANK_CALL: 'rag_rerank_call',
    RAG_EMBED_CALL: 'rag_embed_call',
    MEMORY_SCOPE_EVICTED: 'memory_scope_evicted',
    MEMORY_STORE_DEDUPED: 'memory_store_deduped',
  },
}));
jest.mock('../../../utils/telemetry/telemetry', () => ({
  __esModule: true,
  tapLoopMetric: jest.fn(),
}));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock('../fleet/infra-watch.service', () => ({
  __esModule: true,
  adminFleetSupervisors: jest.fn(async () => []),
  deliver: jest.fn(),
}));
jest.mock('../platform/secret-scan', () => ({ __esModule: true, redactSecrets: (s: string) => s }));
jest.mock('../fleet/day-filing-budget', () => ({ __esModule: true, reserveDayFilingSlot: jest.fn(async () => true) }));

import {
  EMBED_BATCH_MAX_CHARS,
  EMBED_BATCH_SIZE,
  splitEmbedBatches,
} from '../rag.service';
import {
  CHUNK_CHARS,
  MAX_ITEM_CHARS,
  chunkMemoryContent,
} from './unified-memory.service';

const chunkText = (n: number) => 'x'.repeat(n);

describe('CHUNK_CHARS vs EMBED_BATCH_MAX_CHARS — two store chunks per outbound batch', () => {
  test('CHUNK_CHARS is <= half of the 6,500-char outbound batch cap (and <= 3,200)', () => {
    expect(EMBED_BATCH_MAX_CHARS).toBe(6_500);
    expect(CHUNK_CHARS).toBeLessThanOrEqual(3_200);
    expect(CHUNK_CHARS).toBeLessThanOrEqual(EMBED_BATCH_MAX_CHARS / 2);
    // Two chunks MUST still fit one outbound batch...
    expect(CHUNK_CHARS * 2).toBeLessThanOrEqual(EMBED_BATCH_MAX_CHARS);
    // ...and three chunks MUST NOT (a pair stays <= 3 rows, no gate micro-split).
    expect(CHUNK_CHARS * 3).toBeGreaterThan(EMBED_BATCH_MAX_CHARS);
    expect(EMBED_BATCH_SIZE).toBe(3);
  });

  test('a full 40,000-char item is 13 chunks -> 7 outbound batches (was 12 solo batches at 3,500)', () => {
    const content = chunkText(MAX_ITEM_CHARS);
    const chunks = chunkMemoryContent(content);
    expect(chunks).toHaveLength(Math.ceil(MAX_ITEM_CHARS / CHUNK_CHARS)); // 13
    expect(chunks.slice(0, -1).every((c) => c.length === CHUNK_CHARS)).toBe(true);

    const batches = splitEmbedBatches(chunks);
    // 12 chunks pair into 6 batches (+ the 1,600-char tail — wait: the tail pairs
    // with the preceding 3,200 when 3,200 + 1,600 <= 6,500, so it is 7 batches).
    expect(batches).toHaveLength(7);
    expect(batches.every((b) => b.length <= EMBED_BATCH_SIZE)).toBe(true);
    expect(batches.every((b) => b.join('').length <= EMBED_BATCH_MAX_CHARS)).toBe(true);
    expect(batches.slice(0, 6).every((b) => b.length === 2)).toBe(true);
    expect(batches[6]).toHaveLength(1);

    // The old 3,500-char chunk size on the same item: 12 chunks -> 12 solo batches.
    const old = Array.from({ length: 12 }, () => chunkText(3_500));
    expect(splitEmbedBatches(old)).toHaveLength(12);
  });

  test('an 18-chunk store (multi-item) is 9 outbound batches of 2 — was 18 solo batches at 3,500', () => {
    const chunks = Array.from({ length: 18 }, () => chunkText(CHUNK_CHARS));
    const batches = splitEmbedBatches(chunks);
    expect(batches).toHaveLength(9);
    expect(batches.every((b) => b.length === 2)).toBe(true);
    expect(batches.every((b) => b.join('').length <= EMBED_BATCH_MAX_CHARS)).toBe(true);

    // The observed bug shape: 18 chunks of 3,500 chars -> 18 solo outbound batches.
    const old = Array.from({ length: 18 }, () => chunkText(3_500));
    expect(splitEmbedBatches(old)).toHaveLength(18);
  });

  test('chunkMemoryContent boundaries are unchanged: exact-CHUNK size is ONE chunk, +1 is two', () => {
    expect(chunkMemoryContent(chunkText(CHUNK_CHARS - 1))).toHaveLength(1);
    expect(chunkMemoryContent(chunkText(CHUNK_CHARS))).toHaveLength(1);
    const two = chunkMemoryContent(chunkText(CHUNK_CHARS + 1));
    expect(two).toHaveLength(2);
    expect(two[0].length).toBe(CHUNK_CHARS);
    expect(two[1].length).toBe(1);
    // Empty / short content keeps its single chunk.
    expect(chunkMemoryContent('short memory')).toEqual(['short memory']);
  });

  test('MAX_ITEM_CHARS truncation is preserved and every chunk round-trips the prefix', () => {
    const content = chunkText(MAX_ITEM_CHARS + 10_000);
    const chunks = chunkMemoryContent(content);
    expect(chunks.join('').length).toBe(MAX_ITEM_CHARS);
    expect(chunks).toHaveLength(Math.ceil(MAX_ITEM_CHARS / CHUNK_CHARS));
    expect(chunkMemoryContent(content).join('')).toBe(content.slice(0, MAX_ITEM_CHARS));
  });

  test('a mixed-size store still pairs chunks greedily and never exceeds the batch cap', () => {
    const chunks = [
      chunkText(3_200), chunkText(3_200),        // pair -> 6,400
      chunkText(3_200), chunkText(100), chunkText(3_200), // 3,200+100 pair; 3,200 solo
      chunkText(1_600), chunkText(1_600), chunkText(1_600), // 1,600+1,600 pair, 1,600 solo
    ];
    const batches = splitEmbedBatches(chunks);
    expect(batches.every((b) => b.length <= EMBED_BATCH_SIZE)).toBe(true);
    expect(batches.every((b) => b.reduce((n, t) => n + t.length, 0) <= EMBED_BATCH_MAX_CHARS)).toBe(true);
    // [3,200+3,200] | [3,200+100+3,200 = 6,500, 3 rows] | [1,600+1,600+1,600]
    expect(batches.map((b) => b.length)).toEqual([2, 3, 3]);
  });
});
