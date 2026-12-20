/**
 * REPLAY — ticket 46e12ad6 (2026-12-05): the cross-process content-filter
 * latch + the storm-bar hold classifier.
 *
 * The incident: chat anon-371 tripped DashScope's data_inspection_failed on
 * box-a/web at 07:16:23Z; 8 minutes later box-b/web paid its OWN discovery
 * refusal on the SAME chat (07:24:26Z) — the latch was process-local, so each
 * load-balanced box re-derived it (anon-26b: 05:16:52Z + 05:30:19Z, 13 min
 * apart). The 6 latched consult rows then pushed chat_orchestrator's real
 * failure count from 11 to 17 and falsely tripped the ≥15/6h provider-watch
 * storm bar.
 *
 * These pins: (a) the latch mirrors to the shared context store and a fresh
 * process consults it (fail-open, kill switch governs stored rows); (b) the
 * ^-anchored hold classifier separates consult rows (no round trip paid) from
 * the lane's discovery rows (a real round trip). Deterministic clocks — every
 * read is an explicit `now`, no fake timers; the store is an in-memory map,
 * so the cross-process path itself runs.
 */
const rows = new Map<string, Record<string, unknown>>();
const putCalls: Array<{ ns: string[]; key: string; value: Record<string, unknown>; opts?: { ttlMs?: number } }> = [];
const mockStoreGet: jest.Mock = jest.fn(async (_ns: string[], key: string) => rows.get(key) ?? null);
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...(a as [string[], string])),
  storePut: jest.fn(async (ns: string[], key: string, value: Record<string, unknown>, opts?: { ttlMs?: number }) => {
    rows.set(key, value);
    putCalls.push({ ns, key, value, opts });
  }),
}));

import {
  latchSeatContentFilter,
  seatContentFilterLatch,
  seatContentFilterLatchConsult,
  seatContentFilterLatchMs,
  listSeatContentFilterLatches,
  clearSeatContentFilterLatch,
  isSeatFallbackContentFilterLatchHold,
  __resetSeatContentFilterLatchesForTests,
} from './seat-content-filter';

const CLS = { status: 400, detail: 'Input text data may contain inappropriate content.' };
const T0 = Date.parse('2026-12-05T07:16:23.000Z');
const ROLE = 'chat_orchestrator';
const CHAT = 'chat-anon-371';
const SPEC = 'dashscope-plan:deepseek-v4.1-flash-1017';
const KEY = `${ROLE}::${CHAT}::${SPEC}`;
/** latchSeatContentFilter fires the storePut fire-and-forget — flush the microtask queue. */
const flush = () => new Promise<void>((r) => setImmediate(r));

beforeEach(() => {
  rows.clear();
  putCalls.length = 0;
  mockStoreGet.mockClear();
  __resetSeatContentFilterLatchesForTests();
  delete process.env.SEAT_CONTENT_FILTER_LATCH_MIN;
});

describe('ticket 46e12ad6 — cross-process latch (shared context-store row)', () => {
  it('latching mirrors the row to the shared store: one row per (role, chat, spec), bounded TTL', async () => {
    const l = latchSeatContentFilter(ROLE, CHAT, SPEC, CLS, T0);
    expect(l).not.toBeNull();
    await flush();
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].ns).toEqual(['instance', 'seat-content-filter']);
    expect(putCalls[0].key).toBe(KEY);
    expect(putCalls[0].value).toMatchObject({ role: ROLE, chatId: CHAT, spec: SPEC, status: 400, strikes: 1 });
    expect(putCalls[0].opts?.ttlMs).toBe(24 * 3_600_000);
  });

  it('the SECOND box (fresh process-local cache) consults the store and reads the latch — no second discovery refusal', async () => {
    latchSeatContentFilter(ROLE, CHAT, SPEC, CLS, T0);
    await flush();
    // box B: local cache empty, store row live — the incident's 07:24:26Z re-discovery.
    __resetSeatContentFilterLatchesForTests();
    const got = await seatContentFilterLatchConsult(ROLE, CHAT, SPEC, T0 + 60_000);
    expect(got).toMatchObject({ role: ROLE, chatId: CHAT, spec: SPEC, status: 400, strikes: 1 });
    expect(got!.until).toBeGreaterThan(T0 + 60_000);
    // rehydrated: the process-local cache now sees it too
    expect(listSeatContentFilterLatches(T0 + 60_000).map((x) => x.chatId)).toEqual([CHAT]);
  });

  it('the local hit is the fast path — no store read when this process already latched', async () => {
    latchSeatContentFilter(ROLE, CHAT, SPEC, CLS, T0);
    const got = await seatContentFilterLatchConsult(ROLE, CHAT, SPEC, T0 + 1);
    expect(got).not.toBeNull();
    expect(mockStoreGet).not.toHaveBeenCalled();
  });

  it('fail-open: a store error reads as no latch and never throws (the process-local answer stands)', async () => {
    mockStoreGet.mockRejectedValueOnce(new Error('db down'));
    await expect(seatContentFilterLatchConsult(ROLE, 'chat-a', 'spec:one', T0)).resolves.toBeNull();
  });

  it('the kill switch governs STORED rows too — SEAT_CONTENT_FILTER_LATCH_MIN=0 retires the latch immediately', async () => {
    latchSeatContentFilter(ROLE, 'chat-a', 'spec:one', CLS, T0);
    await flush();
    __resetSeatContentFilterLatchesForTests();
    process.env.SEAT_CONTENT_FILTER_LATCH_MIN = '0';
    await expect(seatContentFilterLatchConsult(ROLE, 'chat-a', 'spec:one', T0 + 1)).resolves.toBeNull();
    expect(seatContentFilterLatchMs()).toBe(0);
  });

  it('an expired store row reads as no latch (the lapse re-admits the primary, half-open)', async () => {
    latchSeatContentFilter(ROLE, 'chat-a', 'spec:one', CLS, T0);
    await flush();
    __resetSeatContentFilterLatchesForTests();
    await expect(seatContentFilterLatchConsult(ROLE, 'chat-a', 'spec:one', T0 + seatContentFilterLatchMs())).resolves.toBeNull();
  });

  it('a malformed or foreign store row normalizes to no latch', async () => {
    rows.set('chat_orchestrator::chat-a::spec:one', { garbage: true });
    await expect(seatContentFilterLatchConsult(ROLE, 'chat-a', 'spec:one', T0)).resolves.toBeNull();
    rows.set('chat_orchestrator::chat-a::spec:one', { role: ROLE, chatId: 'chat-a', spec: 'spec:one', until: 'not-a-number' } as unknown as Record<string, unknown>);
    await expect(seatContentFilterLatchConsult(ROLE, 'chat-a', 'spec:one', T0)).resolves.toBeNull();
  });

  it('clearSeatContentFilterLatch zeroes the shared row — the other box re-admits the primary too', async () => {
    latchSeatContentFilter(ROLE, 'chat-a', 'spec:one', CLS, T0);
    await flush();
    expect(seatContentFilterLatch(ROLE, 'chat-a', 'spec:one', T0 + 1)).not.toBeNull();
    clearSeatContentFilterLatch(ROLE, 'chat-a', 'spec:one');
    await flush();
    __resetSeatContentFilterLatchesForTests();
    await expect(seatContentFilterLatchConsult(ROLE, 'chat-a', 'spec:one', T0 + 1)).resolves.toBeNull();
  });
});

describe('ticket 46e12ad6 — isSeatFallbackContentFilterLatchHold (the storm-bar hold classifier)', () => {
  it('matches the consult marker ^-anchored', () => {
    expect(isSeatFallbackContentFilterLatchHold({ reason: 'content_filter (latched) — content filter refused this conversation — data_inspection_failed' })).toBe(true);
    expect(isSeatFallbackContentFilterLatchHold({ reason: 'content_filter (latched)' })).toBe(true);
  });

  it('rejects the LANE discovery row (a REAL failure — a round trip was paid), mid-string echoes, and sibling hold markers', () => {
    expect(isSeatFallbackContentFilterLatchHold({ reason: 'content_filter — Input text data may contain inappropriate content.' })).toBe(false);
    expect(isSeatFallbackContentFilterLatchHold({ reason: 'provider echoed "content_filter (latched)" mid-body' })).toBe(false);
    expect(isSeatFallbackContentFilterLatchHold({ reason: 'seat breaker: quarantined after 3 consecutive hard failures (HTTP 503) until 17:42:11Z' })).toBe(false);
    expect(isSeatFallbackContentFilterLatchHold({ reason: 'invalid_request:tools_too_long (latched) — …' })).toBe(false);
    expect(isSeatFallbackContentFilterLatchHold({})).toBe(false);
    expect(isSeatFallbackContentFilterLatchHold(null)).toBe(false);
    expect(isSeatFallbackContentFilterLatchHold(undefined)).toBe(false);
  });
});
