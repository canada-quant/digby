/**
 * Cycle #4 G4 residuals (2026-12-29) — rerank outbound payload bound and the
 * caller-budget skip rule.
 *
 * Gate evidence 23:21–23:27Z: /v1/rerank POSTs of 7,715–8,177 bytes timed out on
 * BOTH provider nodes; 1,200/2,000 ms interactive caller deadlines
 * were being counted as rungHealth strikes.
 */
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

import {
  prepareRerankDocuments,
  RERANK_DOC_MAX_CHARS,
  RERANK_BATCH_MAX_DOCS,
  RERANK_BATCH_MAX_CHARS,
  RERANK_CALLER_BUDGET_SKIP_MS,
  rerankAbortIsCallerBudgetSkip,
} from './rag.service';

describe('prepareRerankDocuments — Cycle #4 payload bound (POST stays < 4.5 KB)', () => {
  it('caps the outbound documents at 6 docs and 2,400 chars (Cycle #5 audit; was 12 / 6,000, then 8 / 3,200)', () => {
    expect(RERANK_BATCH_MAX_DOCS).toBe(6);
    expect(RERANK_BATCH_MAX_CHARS).toBe(2_400);
    const docs = Array.from({ length: 20 }, (_, i) => `doc-${i} ` + 'x'.repeat(2_000));
    const out = prepareRerankDocuments(docs);
    expect(out.length).toBeLessThanOrEqual(RERANK_BATCH_MAX_DOCS);
    expect(out.reduce((n, d) => n + d.length, 0)).toBeLessThanOrEqual(RERANK_BATCH_MAX_CHARS);
    expect(Math.max(...out.map(d => d.length))).toBeLessThanOrEqual(RERANK_DOC_MAX_CHARS);
    // prefix slices so the provider's indexes still map 1:1 onto the caller's array
    expect(out[0].startsWith('doc-0 ')).toBe(true);
    expect(out[1].startsWith('doc-1 ')).toBe(true);
    expect(out[0].length).toBe(RERANK_DOC_MAX_CHARS);
  });

  it('a payload inside the budget is kept whole; an over-budget one never exceeds the caps', () => {
    const fits = prepareRerankDocuments(Array.from({ length: 8 }, () => 'y'.repeat(400)));
    expect(fits.length).toBe(6); // 6 × 400 = 2,400 = the Cycle #5 cap
    expect(fits.reduce((n, d) => n + d.length, 0)).toBeLessThanOrEqual(2_400);
    const over = prepareRerankDocuments(Array.from({ length: 8 }, () => 'y'.repeat(500)));
    expect(over.length).toBeLessThanOrEqual(6);
    expect(over.length).toBe(4); // 4 × 500 = 2,000; a 5th would exceed 2,400
    expect(over.reduce((n, d) => n + d.length, 0)).toBeLessThanOrEqual(2_400);
    expect(prepareRerankDocuments([])).toEqual([]);
  });
});

describe('caller-budget abort is a skip, not a rungHealth strike (2,500 vs >2,500)', () => {
  const timeoutErr = Object.assign(new Error('timeout of 2000ms exceeded'), { code: 'ECONNABORTED' });
  const rateErr = Object.assign(new Error('Request failed with status code 429'), { response: { status: 429, headers: {} } });

  it('boundary: budget <= 2,500 ms + timeout => skip; budget > 2,500 ms + timeout => strike', () => {
    expect(RERANK_CALLER_BUDGET_SKIP_MS).toBe(2_500);
    expect(rerankAbortIsCallerBudgetSkip(2_500, timeoutErr)).toBe(true);
    expect(rerankAbortIsCallerBudgetSkip(2_501, timeoutErr)).toBe(false);
    expect(rerankAbortIsCallerBudgetSkip(2_000, timeoutErr)).toBe(true);
    expect(rerankAbortIsCallerBudgetSkip(1_200, timeoutErr)).toBe(true);
    expect(rerankAbortIsCallerBudgetSkip(15_000, timeoutErr)).toBe(false);
  });

  it('only a caller_timeout is a skip — a provider error at a tight budget is still a strike', () => {
    expect(rerankAbortIsCallerBudgetSkip(1_500, rateErr)).toBe(false);
    expect(rerankAbortIsCallerBudgetSkip(2_500, rateErr)).toBe(false);
    expect(rerankAbortIsCallerBudgetSkip(0, timeoutErr)).toBe(false);
  });
});
