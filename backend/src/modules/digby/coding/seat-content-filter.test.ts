/**
 * Per-CHAT content-filter latch (ticket f4a1e285, 2026-12-04) — unit tests.
 *
 * The incident: chat anon-9d4 tripped DashScope's data_inspection_failed 4×
 * in 11 min — every subsequent turn carries the same history and is refused
 * deterministically BEFORE the content_filter lane fails over. The latch
 * must be keyed (role, chatId, spec) so the seat stays first choice for
 * every OTHER chat, must be TTL-bounded, and must be kill-switchable.
 *
 * 46e12ad6: the latch is cross-process now — latchSeatContentFilter mirrors
 * each row to the shared context store. The store is mocked (in-memory map,
 * the seat-breaker.test.ts pattern) so these local-semantics pins keep
 * running without the DB env chain; the cross-process consult itself has
 * its own suite (seat-content-filter.46e12ad6.test.ts).
 */
const storeRows = new Map<string, Record<string, unknown>>();
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (_ns: string[], key: string) => storeRows.get(key) ?? null),
  storePut: jest.fn(async (_ns: string[], key: string, value: Record<string, unknown>) => { storeRows.set(key, value); }),
}));

import {
  latchSeatContentFilter,
  seatContentFilterLatch,
  listSeatContentFilterLatches,
  clearSeatContentFilterLatch,
  seatContentFilterLatchMs,
  __resetSeatContentFilterLatchesForTests,
} from './seat-content-filter';

const CLS = { status: 400, detail: 'InternalError.Algo.DataInspectionFailed: Input text data may contain inappropriate content.' };

beforeEach(() => {
  storeRows.clear();
  __resetSeatContentFilterLatchesForTests();
  delete process.env.SEAT_CONTENT_FILTER_LATCH_MIN;
});


describe('seatContentFilterLatchMs (env SEAT_CONTENT_FILTER_LATCH_MIN)', () => {
  it('defaults to 30 minutes; a number is honored; 0 disables; garbage falls back to the default', () => {
    expect(seatContentFilterLatchMs()).toBe(30 * 60_000);
    process.env.SEAT_CONTENT_FILTER_LATCH_MIN = '5';
    expect(seatContentFilterLatchMs()).toBe(5 * 60_000);
    process.env.SEAT_CONTENT_FILTER_LATCH_MIN = '0';
    expect(seatContentFilterLatchMs()).toBe(0);
    process.env.SEAT_CONTENT_FILTER_LATCH_MIN = 'not-a-number';
    expect(seatContentFilterLatchMs()).toBe(30 * 60_000);
    process.env.SEAT_CONTENT_FILTER_LATCH_MIN = '-7';
    expect(seatContentFilterLatchMs()).toBe(30 * 60_000);
  });
});

describe('latchSeatContentFilter / seatContentFilterLatch', () => {
  it('latches per (role, chatId, spec): the SAME trio hits, any other role/chat/spec does not', () => {
    const t0 = 1_000_000;
    const l = latchSeatContentFilter('chat_orchestrator', 'chat-anon-9d4', 'dashscope-plan:deepseek-v4.1-flash-1017', CLS, t0);
    expect(l).toMatchObject({ role: 'chat_orchestrator', chatId: 'chat-anon-9d4', spec: 'dashscope-plan:deepseek-v4.1-flash-1017', status: 400, strikes: 1 });

    expect(seatContentFilterLatch('chat_orchestrator', 'chat-anon-9d4', 'dashscope-plan:deepseek-v4.1-flash-1017', t0 + 1)).toBe(l);
    // a DIFFERENT chat on the same seat+spec (the seat is fine for other content)
    expect(seatContentFilterLatch('chat_orchestrator', 'chat-other', 'dashscope-plan:deepseek-v4.1-flash-1017', t0 + 1)).toBeNull();
    // the same chat on a different seat role (double_checker has its own spec anyway)
    expect(seatContentFilterLatch('double_checker', 'chat-anon-9d4', 'dashscope-plan:deepseek-v4.1-flash-1017', t0 + 1)).toBeNull();
    // the same chat+role on a different spec (the fallback)
    expect(seatContentFilterLatch('chat_orchestrator', 'chat-anon-9d4', 'exampleorg-litellm:qwen3.8-max', t0 + 1)).toBeNull();
  });

  it('is TTL-bounded: the latch lapses and is dropped on read', () => {
    const t0 = 1_000_000;
    latchSeatContentFilter('chat_orchestrator', 'chat-a', 'spec:one', CLS, t0);
    const ms = seatContentFilterLatchMs();
    expect(seatContentFilterLatch('chat_orchestrator', 'chat-a', 'spec:one', t0 + ms - 1)).not.toBeNull();
    expect(seatContentFilterLatch('chat_orchestrator', 'chat-a', 'spec:one', t0 + ms)).toBeNull();
    expect(listSeatContentFilterLatches(t0 + ms)).toEqual([]);
  });

  it('re-latching extends the window and counts strikes (the 4-in-11-min loop reads as strikes, not fresh latches)', () => {
    const t0 = 1_000_000;
    const ms = seatContentFilterLatchMs();
    latchSeatContentFilter('chat_orchestrator', 'chat-a', 'spec:one', CLS, t0);
    const second = latchSeatContentFilter('chat_orchestrator', 'chat-a', 'spec:one', CLS, t0 + 5 * 60_000);
    expect(second).toMatchObject({ strikes: 2, since: t0, until: t0 + 5 * 60_000 + ms });
    // a lapsed latch restarts the strike count
    const fresh = latchSeatContentFilter('chat_orchestrator', 'chat-a', 'spec:one', CLS, t0 + 10 * ms);
    expect(fresh).toMatchObject({ strikes: 1, since: t0 + 10 * ms });
  });

  it('SEAT_CONTENT_FILTER_LATCH_MIN=0 (kill switch) never latches', () => {
    process.env.SEAT_CONTENT_FILTER_LATCH_MIN = '0';
    expect(latchSeatContentFilter('chat_orchestrator', 'chat-a', 'spec:one', CLS)).toBeNull();
    expect(listSeatContentFilterLatches()).toEqual([]);
  });

  it('an empty role / chatId / spec never latches (a run without a chat identity does not poison anything)', () => {
    expect(latchSeatContentFilter('', 'chat-a', 'spec:one', CLS)).toBeNull();
    expect(latchSeatContentFilter('chat_orchestrator', '', 'spec:one', CLS)).toBeNull();
    expect(latchSeatContentFilter('chat_orchestrator', 'chat-a', '', CLS)).toBeNull();
    expect(latchSeatContentFilter(undefined, 'chat-a', 'spec:one', CLS)).toBeNull();
  });

  it('clearSeatContentFilterLatch drops one trio only (a healthy turn on the primary re-admits it for that chat)', () => {
    const t0 = 1_000_000;
    latchSeatContentFilter('chat_orchestrator', 'chat-a', 'spec:one', CLS, t0);
    latchSeatContentFilter('chat_orchestrator', 'chat-b', 'spec:one', CLS, t0);
    clearSeatContentFilterLatch('chat_orchestrator', 'chat-a', 'spec:one');
    expect(seatContentFilterLatch('chat_orchestrator', 'chat-a', 'spec:one', t0 + 1)).toBeNull();
    expect(seatContentFilterLatch('chat_orchestrator', 'chat-b', 'spec:one', t0 + 1)).not.toBeNull();
  });

  it('the reason carries the provider verdict, bounded', () => {
    const l = latchSeatContentFilter('chat_orchestrator', 'chat-a', 'spec:one', { status: 400, detail: 'x'.repeat(900) });
    expect(String(l!.reason)).toMatch(/^content filter refused this conversation — /);
    expect(String(l!.reason).length).toBeLessThanOrEqual(300 + 'content filter refused this conversation — '.length);
  });
});
