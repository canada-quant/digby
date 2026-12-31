/**
 * Cycle #6 (2026-12-30 23:07Z) — caller-budget skip for a budget that cannot
 * outwait the sovereign gate's WAIT_SLOT_S 4.0 s slot wait.
 *
 * Measured: caller_timeout rows at 3,501/3,502 ms = USER_FACTS_RERANK_TIMEOUT_MS
 * (user-facts.service.ts:209, 3,500 ms) — above RERANK_CALLER_BUDGET_SKIP_MS
 * (2,500 ms), so they struck the rung; but 3,500 ms < WAIT_SLOT_S 4.0 s
 * (the embed gate's documented budget), so a queued gate can never
 * answer in time. The pre-flight clean skip stays at 2,500 ms: an idle gate
 * answers in ~2.0 s p50, so a 3,500 ms budget still succeeds.
 */
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));

import {
  RERANK_CALLER_BUDGET_SKIP_MS,
  RERANK_CALLER_GATE_WAIT_SKIP_MS,
  rerankAbortCannotOutwaitGate,
} from './rag.service';

describe('Cycle #6 — a budget that cannot outwait WAIT_SLOT_S 4.0 s is a skip, not a rung strike', () => {
  const timeoutErr = Object.assign(new Error('timeout of 3500ms exceeded'), { code: 'ECONNABORTED' });
  const rateErr = Object.assign(new Error('Request failed with status code 429'), { response: { status: 429, headers: {} } });

  it('pins the gate slot-wait boundary at 4,000 ms and keeps the pre-flight clean skip at 2,500 ms', () => {
    expect(RERANK_CALLER_GATE_WAIT_SKIP_MS).toBe(4_000);
    expect(RERANK_CALLER_BUDGET_SKIP_MS).toBe(2_500);
  });

  it('a USER_FACTS 3,500 ms timeout (3,501/3,502 ms rows) is a skip; > 4,000 ms is a strike', () => {
    expect(rerankAbortCannotOutwaitGate(3_500, timeoutErr)).toBe(true);
    expect(rerankAbortCannotOutwaitGate(2_500, timeoutErr)).toBe(true);
    expect(rerankAbortCannotOutwaitGate(4_000, timeoutErr)).toBe(true);
    expect(rerankAbortCannotOutwaitGate(4_001, timeoutErr)).toBe(false);
    expect(rerankAbortCannotOutwaitGate(15_000, timeoutErr)).toBe(false);
  });

  it('only a caller_timeout qualifies — a provider error at a tight budget is still a strike', () => {
    expect(rerankAbortCannotOutwaitGate(3_500, rateErr)).toBe(false);
    expect(rerankAbortCannotOutwaitGate(0, timeoutErr)).toBe(false);
  });
});
