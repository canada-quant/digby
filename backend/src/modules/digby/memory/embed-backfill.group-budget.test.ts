/**
 * embed-backfill.service.ts — G4 backfill group-budget regression (2026-12-30;
 * separate from the default-budget fix in rag.service.ts).
 *
 * Production evidence (rag_embed_call, 2026-12-30): a BACKFILL_SUB_BATCH_SIZE
 * (10) group on digby-van-a/blue@e3ad2655 split into batchCount 8–10 outbound
 * batches and the flat BACKFILL_EMBED_TIMEOUT_MS = 8 000 ms budget aborted it
 * at batch 3–4 (03:10:51–03:12:47Z and 03:30:03Z; elapsed 6 886–8 003 ms,
 * caller_timeout) — discarding every batch already computed and falling into
 * 10 extra per-row isolation calls.
 *
 * These tests are FAIL-FIRST against the old flat 8 s budget: the replay test
 * asserts the group call receives the batch-aware budget (30 000 ms for 10
 * rows) and that the group completes in ONE call instead of aborting at 8 s.
 */
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    $executeRawUnsafe: jest.fn(async () => 1),
    $queryRawUnsafe: jest.fn(async () => []),
  },
}));
jest.mock('../rag.service', () => ({
  __esModule: true,
  embedTextsForSpec: jest.fn(async () => [[0.1, 0.2, 0.3]]),
  authoritativeEmbedTargetSpec: jest.fn(() => 'dashscope:text-embedding-v4'),
  embedTexts: jest.fn(async () => [[0.1, 0.2, 0.3]]),
  embeddingsBackendConfigured: jest.fn(async () => true),
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from '../../../config/database';
import { embedTextsForSpec } from '../rag.service';
import {
  runMemoryEmbedBackfillOnce,
  runSecondaryEmbedBackfillOnce,
  __resetBackfillCooldownForTests,
  backfillEmbedGroupBudgetMs,
  BACKFILL_EMBED_TIMEOUT_MS,
  BACKFILL_EMBED_BATCH_ALLOWANCE_MS,
  BACKFILL_EMBED_CALL_BUDGET_CAP_MS,
  BACKFILL_SUB_BATCH_SIZE,
  BACKFILL_BATCH_SIZE_DEFAULT,
  BACKFILL_TICK_DEADLINE_MS,
} from './embed-backfill.service';

const NOW = new Date('2026-12-30T03:40:00Z');
/** A NULL-embedding row as the scan returns it. 3 500-char content (no title)
 *  gives the observed ~35 KB 10-row group → one outbound batch per row under
 *  splitEmbedBatches (≤ 6 500 chars), i.e. batchCount == rowCount. */
const row = (id: string, chars = 3500): { id: string; title: string | null; content: string; createdAt: Date } => ({
  id, title: null, content: 'x'.repeat(chars), createdAt: new Date(NOW.getTime() - 2 * 3_600_000),
});

const mockQuery = prisma.$queryRawUnsafe as jest.Mock;
const mockExec = prisma.$executeRawUnsafe as jest.Mock;
const mockEmbed = embedTextsForSpec as jest.Mock;

describe('backfillEmbedGroupBudgetMs — bounded batch-aware group budget (G4 2026-12-30)', () => {
  it('keeps the 8 s floor for a single row / tiny group and scales per row', () => {
    expect(backfillEmbedGroupBudgetMs(1)).toBe(BACKFILL_EMBED_TIMEOUT_MS);
    expect(backfillEmbedGroupBudgetMs(2)).toBe(BACKFILL_EMBED_TIMEOUT_MS);
    expect(backfillEmbedGroupBudgetMs(3)).toBe(3 * BACKFILL_EMBED_BATCH_ALLOWANCE_MS);
    expect(backfillEmbedGroupBudgetMs(8)).toBe(24_000);
    expect(backfillEmbedGroupBudgetMs(10)).toBe(30_000);
  });

  it('is hard-capped at 30 s — never unbounded — and a full tick still fits BACKFILL_TICK_DEADLINE_MS', () => {
    expect(backfillEmbedGroupBudgetMs(50)).toBe(BACKFILL_EMBED_CALL_BUDGET_CAP_MS);
    expect(backfillEmbedGroupBudgetMs(1_000)).toBe(BACKFILL_EMBED_CALL_BUDGET_CAP_MS);
    expect(BACKFILL_EMBED_CALL_BUDGET_CAP_MS).toBeLessThanOrEqual(30_000);
    // 50-row tick = 5 groups of BACKFILL_SUB_BATCH_SIZE (10) at the cap, worst case.
    const worstTick = Math.ceil(BACKFILL_BATCH_SIZE_DEFAULT / BACKFILL_SUB_BATCH_SIZE) * BACKFILL_EMBED_CALL_BUDGET_CAP_MS;
    expect(worstTick).toBeLessThan(BACKFILL_TICK_DEADLINE_MS);
  });

  it('falls back to the 8 s floor for a non-finite / non-positive count', () => {
    expect(backfillEmbedGroupBudgetMs(Number.NaN)).toBe(BACKFILL_EMBED_TIMEOUT_MS);
    expect(backfillEmbedGroupBudgetMs(0)).toBe(BACKFILL_EMBED_TIMEOUT_MS);
    expect(backfillEmbedGroupBudgetMs(-5)).toBe(BACKFILL_EMBED_TIMEOUT_MS);
  });
});

describe('runMemoryEmbedBackfillOnce — multi-batch group abort replay (G4 2026-12-30)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetBackfillCooldownForTests();
    mockExec.mockResolvedValue(1);
    mockQuery.mockResolvedValue([]);
  });

  it('REPLAY: a 10-row group (10 serial batches, ~18 s on the gate) is no longer aborted at the old flat 8 s budget', async () => {
    mockQuery.mockResolvedValue(Array.from({ length: 10 }, (_, i) => row(`r${i}`)));
    // Gateway model: each outbound batch costs ~1.8 s; a call is aborted
    // (caller_timeout) when its TOTAL budget is shorter than
    // batchCount × 1.8 s — exactly the prod abort at batch 3–4 of 10 under the
    // old flat 8 000 ms budget.
    mockEmbed.mockImplementation(async (_spec: string, texts: string[], opts?: { timeoutMs?: number }) => {
      const needed = texts.length * 1_800;
      if ((opts?.timeoutMs ?? 0) < needed) {
        throw Object.assign(new Error(`embed call exceeded its ${opts?.timeoutMs}ms budget before batch 4/${texts.length}`), { code: 'ECONNABORTED' });
      }
      return texts.map(() => [0.1, 0.2, 0.3]);
    });
    const summary = await runMemoryEmbedBackfillOnce({ now: NOW });
    // FAIL-FIRST: under the old flat budget the first call got timeoutMs 8000
    // and aborted, producing 10 per-row isolation calls instead of this 1 call.
    expect(mockEmbed).toHaveBeenCalledTimes(1);
    expect(mockEmbed.mock.calls[0][1]).toHaveLength(10);
    expect(mockEmbed.mock.calls[0][2]).toMatchObject({ timeoutMs: 30_000, bucket: 'backfill' });
    // Per-attempt ceiling stays the callee's (EMBED_ATTEMPT_TIMEOUT_MS = 12 s):
    // the caller passes no attemptTimeoutMs override.
    expect(mockEmbed.mock.calls[0][2].attemptTimeoutMs).toBeUndefined();
    expect(summary).toContain('scanned 10 embedded 10 failed 0');
    expect(mockExec).toHaveBeenCalledTimes(10);
  });

  it('preserves per-row isolation when the group call itself fails (non-429) — row 1 poison never stalls siblings', async () => {
    mockQuery.mockResolvedValue([row('a', 400), row('b', 400), row('c', 400)]);
    mockEmbed.mockImplementation(async (_spec: string, texts: string[]) => {
      if (texts.length > 1) {
        throw Object.assign(new Error('embed call exceeded its 9000ms budget before batch 2/3'), { code: 'ECONNABORTED' });
      }
      return [[0.1, 0.2, 0.3]];
    });
    const summary = await runMemoryEmbedBackfillOnce({ now: NOW });
    // 1 group call (batch-aware budget) + 3 single-row isolation calls (8 s floor).
    expect(mockEmbed).toHaveBeenCalledTimes(4);
    expect(mockEmbed.mock.calls[0][2]).toMatchObject({ timeoutMs: 9_000 });
    expect(mockEmbed.mock.calls.slice(1).map((c) => c[2].timeoutMs)).toEqual([8_000, 8_000, 8_000]);
    expect(summary).toContain('scanned 3 embedded 3 failed 0');
  });

  it('ordinary single-row path keeps the 8 s floor and one call', async () => {
    mockQuery.mockResolvedValue([row('solo', 400)]);
    mockEmbed.mockResolvedValue([[0.1, 0.2, 0.3]]);
    const summary = await runMemoryEmbedBackfillOnce({ now: NOW });
    expect(mockEmbed).toHaveBeenCalledTimes(1);
    expect(mockEmbed.mock.calls[0][2]).toMatchObject({ timeoutMs: 8_000, bucket: 'backfill' });
    expect(summary).toContain('scanned 1 embedded 1 failed 0');
  });

  it('ordinary 3-row group gets the scaled 9 s budget and still completes in one call', async () => {
    mockQuery.mockResolvedValue([row('g0', 400), row('g1', 400), row('g2', 400)]);
    mockEmbed.mockResolvedValue([[0.1, 0.2, 0.3], [0.1, 0.2, 0.3], [0.1, 0.2, 0.3]]);
    const summary = await runMemoryEmbedBackfillOnce({ now: NOW });
    expect(mockEmbed).toHaveBeenCalledTimes(1);
    expect(mockEmbed.mock.calls[0][2]).toMatchObject({ timeoutMs: 9_000, bucket: 'backfill' });
    expect(summary).toContain('scanned 3 embedded 3 failed 0');
  });

  it('secondary pass (project_chunks / user_memory_facts groups) uses the same batch-aware budget', async () => {
    const chunks = Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, content: 'y'.repeat(3500) }));
    const facts = [{ id: 'f0', content: 'z' }];
    mockQuery.mockResolvedValueOnce(chunks).mockResolvedValueOnce(facts);
    mockEmbed.mockImplementation(async (_spec: string, texts: string[]) => texts.map(() => [0.1, 0.2, 0.3]));
    const res = await runSecondaryEmbedBackfillOnce();
    expect(res.chunksEmbedded).toBe(9);
    expect(res.factsEmbedded).toBe(1);
    expect(mockEmbed.mock.calls[0][2]).toMatchObject({ timeoutMs: 27_000, bucket: 'backfill' });
    expect(mockEmbed.mock.calls[1][2]).toMatchObject({ timeoutMs: 8_000, bucket: 'backfill' });
  });
});
