/**
 * chat-busy — the cross-process busy source of truth (P5 audit). Pins:
 *   - the ATOMIC start claim (Redis SET NX): concurrent claims on one chat
 *     have exactly ONE winner; release → claimable again; Redis outage fails
 *     OPEN (the local registry still closes the same-process race);
 *   - isChatBusy unions all three layers: local registry (both key forms),
 *     the Redis liveness key, and durable agent_runs rows;
 *   - getBusyChatIds batches: ONE MGET + ONE agent_runs query, never per-chat;
 *   - the cross-process stop channel round-trips (request → take once), reports
 *     honestly whether the flag landed, and a fresh claim clears a stale stop
 *     request left by the previous run;
 *   - getMachineLockedChatIds is the batched FAIL-SAFE machine-lock read
 *     (attention-watchdog zombie-run stop, 2026-09-10): machine-marked values
 *     only, ONE MGET, Redis outage → empty set.
 *
 * live-runs is the REAL in-memory registry; Redis is an in-memory fake with
 * REAL NX semantics (the atomicity under test); prisma is a stand-in.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const redisStore = new Map<string, string>();
const mockRedis = {
  set: jest.fn(async (k: string, v: string, opts?: { NX?: boolean; EX?: number }) => {
    if (opts?.NX && redisStore.has(k)) return null; // real SET NX contract
    redisStore.set(k, v);
    return 'OK';
  }),
  get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
  del: jest.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
  exists: jest.fn(async (k: string) => (redisStore.has(k) ? 1 : 0)),
  mGet: jest.fn(async (keys: string[]) => keys.map((k) => redisStore.get(k) ?? null)),
};
jest.mock('../../../config/redis', () => ({ __esModule: true, default: mockRedis }));

const mockPrisma: any = {
  agentRun: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import {
  claimChatLiveRun, refreshChatLiveRun, releaseChatLiveRun, REFRESH_IF_OWNER_LUA, TAKE_STOP_IF_MATCH_LUA,
  getOwnedChatLiveRunToken, getChatLiveRunToken,
  consumeChatClaimRefusal, resetChatClaimRefusalMarkers,
  requestChatRunStop, takeChatRunStopRequest,
  isChatBusy, isChatBusyLocally, isChatBusyStrict, getBusyChatIds, hasRemoteChatRun,
  getMachineLockedChatIds, getMachineLockedRuns, parseLiveRunClaimedAtMs,
} from './chat-busy';
import { startLiveRun, endLiveRun } from '../coding/live-runs';

beforeEach(() => {
  jest.clearAllMocks();
  redisStore.clear();
  resetChatClaimRefusalMarkers();
  mockPrisma.agentRun.findFirst.mockResolvedValue(null);
  mockPrisma.agentRun.findMany.mockResolvedValue([]);
});

describe('claimChatLiveRun — the atomic cross-process start gate', () => {
  it('two concurrent starts → exactly ONE winner (SET NX)', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => claimChatLiveRun('c1')));
    expect(results.filter(Boolean)).toHaveLength(1);
    // …and the loser on a DIFFERENT chat is unaffected.
    await expect(claimChatLiveRun('c2')).resolves.toBe(true);
  });

  it('release frees the slot for the next run (the drain re-claims after the finally)', async () => {
    await expect(claimChatLiveRun('c1')).resolves.toBe(true);
    await expect(claimChatLiveRun('c1')).resolves.toBe(false);
    await releaseChatLiveRun('c1');
    await expect(claimChatLiveRun('c1')).resolves.toBe(true);
  });

  it('fails OPEN on a Redis outage — the local registry still guards same-process', async () => {
    mockRedis.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(claimChatLiveRun('c1')).resolves.toBe(true);
  });

  it('sets the liveness key with a TTL and clears any stale stop request', async () => {
    await requestChatRunStop('c1'); // a Stop that raced the PREVIOUS run's end
    await claimChatLiveRun('c1');
    expect(mockRedis.set).toHaveBeenCalledWith('cm:liverun:c1', expect.any(String), { NX: true, EX: 60 });
    // The stale request must not cancel the run it never targeted.
    await expect(takeChatRunStopRequest('c1')).resolves.toBe(false);
  });
});

describe('cross-process stop channel', () => {
  it('round-trips: absent → false, request → take true, taken → false again', async () => {
    await expect(takeChatRunStopRequest('c1')).resolves.toBe(false);
    await requestChatRunStop('c1');
    await expect(takeChatRunStopRequest('c1')).resolves.toBe(true);
    await expect(takeChatRunStopRequest('c1')).resolves.toBe(false);
  });

  it('is per-chat', async () => {
    await requestChatRunStop('c1');
    await expect(takeChatRunStopRequest('c2')).resolves.toBe(false);
    await expect(takeChatRunStopRequest('c1')).resolves.toBe(true);
  });

  it('answers honestly whether the flag landed: true on success, false on a Redis outage (zombie-stop dedupe release, 2026-09-10)', async () => {
    await expect(requestChatRunStop('c1')).resolves.toBe(true);
    mockRedis.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(requestChatRunStop('c2')).resolves.toBe(false);
    await expect(takeChatRunStopRequest('c2')).resolves.toBe(false); // and the flag truly never landed
  });
});

describe('getMachineLockedChatIds — batched machine-lock read (zombie-run stop, 2026-09-10)', () => {
  it('returns ONLY chats whose lock value carries the machine marker — user claims and idle chats are excluded', async () => {
    await claimChatLiveRun('c-machine', { machineTriggered: true });
    await claimChatLiveRun('c-user'); // user-triggered claim (bare pid value)
    redisStore.set('cm:liverun:c-labeled', '1:user'); // explicit non-machine label
    const locked = await getMachineLockedChatIds(['c-machine', 'c-user', 'c-labeled', 'c-idle']);
    expect([...locked]).toEqual(['c-machine']);
    // Batching pinned: ONE MGET over all four keys, never per-chat.
    expect(mockRedis.mGet).toHaveBeenCalledTimes(1);
    expect(mockRedis.mGet).toHaveBeenCalledWith([
      'cm:liverun:c-machine', 'cm:liverun:c-user', 'cm:liverun:c-labeled', 'cm:liverun:c-idle',
    ]);
  });

  it('fails SAFE: a Redis outage answers the empty set (a degraded read can never nominate a chat for a stop)', async () => {
    await claimChatLiveRun('c-machine', { machineTriggered: true });
    mockRedis.mGet.mockRejectedValueOnce(new Error('redis down'));
    await expect(getMachineLockedChatIds(['c-machine'])).resolves.toEqual(new Set());
  });

  it('empty input skips Redis entirely', async () => {
    await expect(getMachineLockedChatIds([])).resolves.toEqual(new Set());
    expect(mockRedis.mGet).not.toHaveBeenCalled();
  });
});

describe("ticket 1b00fbc5 — the live-run value carries the lock's own claim time (zombie silence anchor)", () => {
  it('claimChatLiveRun embeds the claim epoch-ms before the :machine marker; user claims carry it unmarked', async () => {
    const before = Date.now();
    await claimChatLiveRun('c-m', { machineTriggered: true });
    await claimChatLiveRun('c-u');
    const mv = redisStore.get('cm:liverun:c-m')!;
    const uv = redisStore.get('cm:liverun:c-u')!;
    expect(mv).toMatch(/^\d+:[a-f0-9]+:\d{13}:machine$/);
    expect(uv).toMatch(/^\d+:[a-f0-9]+:\d{13}$/);
    const ms = parseLiveRunClaimedAtMs(mv);
    expect(ms).toBeGreaterThanOrEqual(before);
    expect(ms).toBeLessThanOrEqual(Date.now());
    expect(parseLiveRunClaimedAtMs(uv)).toBeGreaterThanOrEqual(before);
  });

  it('parseLiveRunClaimedAtMs is tolerant: legacy values (no claim time) and junk answer undefined', () => {
    expect(parseLiveRunClaimedAtMs('4242:machine')).toBeUndefined();
    expect(parseLiveRunClaimedAtMs('4242:0123456789abcdef:machine')).toBeUndefined(); // nonce form without a claim time
    expect(parseLiveRunClaimedAtMs('1:user')).toBeUndefined();
    expect(parseLiveRunClaimedAtMs('4242')).toBeUndefined();
    expect(parseLiveRunClaimedAtMs(null)).toBeUndefined();
    expect(parseLiveRunClaimedAtMs('4242:1798035000000')).toBe(1798035000000);
    expect(parseLiveRunClaimedAtMs('4242:0123456789abcdef:1798035000000:machine')).toBe(1798035000000);
  });

  it('getMachineLockedRuns returns each machine-locked chat with its OWN claim time (legacy → undefined), ONE MGET', async () => {
    await claimChatLiveRun('c-machine', { machineTriggered: true });
    await claimChatLiveRun('c-user');
    redisStore.set('cm:liverun:c-legacy', '4242:machine'); // legacy value → no claim time
    const runs = await getMachineLockedRuns(['c-machine', 'c-user', 'c-legacy', 'c-idle']);
    expect([...runs.keys()]).toEqual(['c-machine', 'c-legacy']);
    expect(runs.get('c-machine')!.claimedAtMs).toBeGreaterThan(0);
    expect(runs.get('c-legacy')!.claimedAtMs).toBeUndefined();
    expect(mockRedis.mGet).toHaveBeenCalledTimes(1);
  });

  it("refreshChatLiveRun preserves the claim's own start time (the heartbeat must not re-stamp the anchor)", async () => {
    await claimChatLiveRun('c-ref', { machineTriggered: true });
    const before = redisStore.get('cm:liverun:c-ref')!;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_000);
    try {
      await refreshChatLiveRun('c-ref', true);
    } finally {
      nowSpy.mockRestore();
    }
    expect(redisStore.get('cm:liverun:c-ref')).toBe(before);
  });
});

describe('isChatBusy — the ONE union check', () => {
  it('sees a LOCAL chat-agent run (chat:<id>) without touching Redis or the DB', async () => {
    startLiveRun('chat:c1');
    try {
      await expect(isChatBusy('c1')).resolves.toBe(true);
      expect(isChatBusyLocally('c1')).toBe(true);
      expect(mockRedis.exists).not.toHaveBeenCalled();
      expect(mockPrisma.agentRun.findFirst).not.toHaveBeenCalled();
    } finally {
      endLiveRun('chat:c1');
    }
  });

  it('sees a LOCAL coding run (bare id key form)', async () => {
    startLiveRun('c1');
    try {
      await expect(isChatBusy('c1')).resolves.toBe(true);
    } finally {
      endLiveRun('c1');
    }
  });

  it("sees ANOTHER process's chat run through its Redis liveness key", async () => {
    await claimChatLiveRun('c1'); // "instance A" claimed; we are "instance B"
    await expect(isChatBusy('c1')).resolves.toBe(true);
    await expect(hasRemoteChatRun('c1')).resolves.toBe(true);
    expect(mockPrisma.agentRun.findFirst).not.toHaveBeenCalled();
  });

  it('sees a WORKER-executed coding run through the durable agent_runs table', async () => {
    mockPrisma.agentRun.findFirst.mockResolvedValue({ id: 'run-1' });
    await expect(isChatBusy('c1')).resolves.toBe(true);
    expect(mockPrisma.agentRun.findFirst).toHaveBeenCalledWith({
      where: {
        sessionId: 'c1',
        OR: [
          { status: 'running', leaseExpiresAt: { gt: expect.any(Date) } },
          { status: 'queued', OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: expect.any(Date) } }] },
        ],
      },
      select: { id: true },
    });
  });

  it('idle everywhere → false; Redis/DB hiccups degrade to "not busy", never throw', async () => {
    await expect(isChatBusy('c1')).resolves.toBe(false);
    mockRedis.exists.mockRejectedValueOnce(new Error('redis down'));
    mockPrisma.agentRun.findFirst.mockRejectedValueOnce(new Error('db down'));
    await expect(isChatBusy('c1')).resolves.toBe(false);
  });
});

describe('isChatBusyStrict — the fail-CLOSED sweeper probe (ticket 68bc5aec)', () => {
  it('healthy answers match isChatBusy on every layer (local / remote / durable / idle)', async () => {
    // Idle everywhere → false.
    await expect(isChatBusyStrict('c1')).resolves.toBe(false);
    // Local registry.
    startLiveRun('chat:c-local');
    mockRedis.exists.mockClear(); // the idle probe above already used it
    try {
      await expect(isChatBusyStrict('c-local')).resolves.toBe(true);
      expect(mockRedis.exists).not.toHaveBeenCalled(); // local fast path short-circuits
    } finally {
      endLiveRun('chat:c-local');
    }
    // Remote liveness key.
    await claimChatLiveRun('c-remote');
    await expect(isChatBusyStrict('c-remote')).resolves.toBe(true);
    // Durable worker-tier run.
    mockPrisma.agentRun.findFirst.mockResolvedValue({ id: 'run-1' });
    await expect(isChatBusyStrict('c-worker')).resolves.toBe(true);
    expect(mockPrisma.agentRun.findFirst).toHaveBeenCalledWith({
      where: {
        sessionId: 'c-worker',
        OR: [
          { status: 'running', leaseExpiresAt: { gt: expect.any(Date) } },
          { status: 'queued', OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: expect.any(Date) } }] },
        ],
      },
      select: { id: true },
    });
  });

  it('PROPAGATES a Redis error instead of degrading to idle (the sweeper aborts its pass)', async () => {
    mockRedis.exists.mockRejectedValueOnce(new Error('redis down'));
    await expect(isChatBusyStrict('c1')).rejects.toThrow('redis down');
    // …where the fail-open sibling degrades to "not busy" on the same outage.
    mockRedis.exists.mockRejectedValueOnce(new Error('redis down'));
    await expect(isChatBusy('c1')).resolves.toBe(false);
  });

  it('PROPAGATES a DB error from the durable layer', async () => {
    mockPrisma.agentRun.findFirst.mockRejectedValueOnce(new Error('db down'));
    await expect(isChatBusyStrict('c1')).rejects.toThrow('db down');
  });
});

describe('getBusyChatIds — batched for list surfaces', () => {
  it('unions local + Redis + agent_runs in ONE MGET and ONE findMany', async () => {
    startLiveRun('chat:c-local');
    await claimChatLiveRun('c-remote');
    mockPrisma.agentRun.findMany.mockResolvedValue([{ sessionId: 'c-worker' }]);
    try {
      const busy = await getBusyChatIds(['c-local', 'c-remote', 'c-worker', 'c-idle']);
      expect([...busy].sort()).toEqual(['c-local', 'c-remote', 'c-worker']);
      // Batching pinned: one Redis round trip for every non-local chat…
      expect(mockRedis.mGet).toHaveBeenCalledTimes(1);
      expect(mockRedis.mGet).toHaveBeenCalledWith(['cm:liverun:c-remote', 'cm:liverun:c-worker', 'cm:liverun:c-idle']);
      // …and one durable query for whatever Redis did not resolve.
      expect(mockPrisma.agentRun.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.agentRun.findMany).toHaveBeenCalledWith({
        where: {
          sessionId: { in: ['c-worker', 'c-idle'] },
          OR: [
            { status: 'running', leaseExpiresAt: { gt: expect.any(Date) } },
            { status: 'queued', OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: expect.any(Date) } }] },
          ],
        },
        select: { sessionId: true },
      });
    } finally {
      endLiveRun('chat:c-local');
    }
  });

  it('all-local input skips Redis and the DB entirely', async () => {
    startLiveRun('chat:c1');
    try {
      const busy = await getBusyChatIds(['c1']);
      expect(busy.has('c1')).toBe(true);
      expect(mockRedis.mGet).not.toHaveBeenCalled();
      expect(mockPrisma.agentRun.findMany).not.toHaveBeenCalled();
    } finally {
      endLiveRun('chat:c1');
    }
  });

  it('degrades gracefully: a Redis failure still returns the durable layer', async () => {
    mockRedis.mGet.mockRejectedValueOnce(new Error('redis down'));
    mockPrisma.agentRun.findMany.mockResolvedValue([{ sessionId: 'c2' }]);
    const busy = await getBusyChatIds(['c1', 'c2']);
    expect([...busy]).toEqual(['c2']);
  });

  it('refreshChatLiveRun extends the TTL without NX (owner refresh)', async () => {
    await claimChatLiveRun('c1');
    await refreshChatLiveRun('c1');
    expect(mockRedis.set).toHaveBeenLastCalledWith('cm:liverun:c1', expect.any(String), { EX: 60 });
  });
});

/**
 * The durable leg is LEASE-AWARE. A 'running' row whose lease lapsed belongs
 * to no live executor (the heartbeat re-stamps a live one every 2.5 min) — it
 * is a wedged orphan the reaper's head-of-line rule ends, not a run answering
 * in the chat. Evaluated against an in-memory agent_runs table so the test
 * asserts which ROWS count as busy, not just the query shape.
 */
describe('durable leg — a lapsed-lease running row is not busy', () => {
  type Row = { id: string; sessionId: string; status: string; leaseExpiresAt: Date | null };
  const cmp = (v: any, cond: any): boolean => {
    if (cond === null) return v === null;
    if (cond instanceof Date || typeof cond !== 'object') return v === cond;
    if ('in' in cond) return cond.in.includes(v);
    if ('gt' in cond) return v != null && v > cond.gt;
    if ('lt' in cond) return v != null && v < cond.lt;
    throw new Error(`unsupported condition ${JSON.stringify(cond)}`);
  };
  const matches = (row: any, where: any): boolean => Object.entries(where).every(([k, cond]) => (
    k === 'OR' ? (cond as any[]).some((w) => matches(row, w)) : cmp(row[k], cond)
  ));
  let table: Row[] = [];
  beforeEach(() => {
    table = [];
    mockPrisma.agentRun.findFirst.mockImplementation(async (a: any) => {
      const r = table.find((row) => matches(row, a.where));
      return r ? { id: r.id } : null;
    });
    mockPrisma.agentRun.findMany.mockImplementation(async (a: any) => (
      table.filter((row) => matches(row, a.where)).map((r) => ({ sessionId: r.sessionId }))
    ));
  });
  const ago = (ms: number) => new Date(Date.now() - ms);
  const ahead = (ms: number) => new Date(Date.now() + ms);

  it('a wedged running row (lease lapsed an hour ago) with a successor queued behind a future not-before → idle on every surface', async () => {
    table = [
      { id: 'head', sessionId: 'c-wedged', status: 'running', leaseExpiresAt: ago(60 * 60_000) },
      { id: 'next', sessionId: 'c-wedged', status: 'queued', leaseExpiresAt: ahead(10_000) },
    ];
    await expect(isChatBusy('c-wedged')).resolves.toBe(false);
    await expect(isChatBusyStrict('c-wedged')).resolves.toBe(false);
    await expect(getBusyChatIds(['c-wedged'])).resolves.toEqual(new Set());
  });

  it('a running row with a live lease is busy', async () => {
    table = [{ id: 'r', sessionId: 'c-live', status: 'running', leaseExpiresAt: ahead(3 * 60_000) }];
    await expect(isChatBusy('c-live')).resolves.toBe(true);
    await expect(isChatBusyStrict('c-live')).resolves.toBe(true);
    await expect(getBusyChatIds(['c-live'])).resolves.toEqual(new Set(['c-live']));
  });

  it('a claimable queued row (no not-before, or one already passed) is busy', async () => {
    table = [
      { id: 'q1', sessionId: 'c-fresh', status: 'queued', leaseExpiresAt: null },
      { id: 'q2', sessionId: 'c-due', status: 'queued', leaseExpiresAt: ago(1_000) },
    ];
    await expect(isChatBusy('c-fresh')).resolves.toBe(true);
    await expect(isChatBusyStrict('c-due')).resolves.toBe(true);
    await expect(getBusyChatIds(['c-fresh', 'c-due', 'c-none'])).resolves.toEqual(new Set(['c-fresh', 'c-due']));
  });

  it('terminal rows never count', async () => {
    table = [
      { id: 'a', sessionId: 'c-done', status: 'completed', leaseExpiresAt: null },
      { id: 'b', sessionId: 'c-done', status: 'interrupted', leaseExpiresAt: null },
    ];
    await expect(isChatBusy('c-done')).resolves.toBe(false);
  });
});

describe('fail-closed claims, fenced refresh/release, and tokenized STOP_KEY (Wave 9A)', () => {
  it('failClosed REFUSES on a Redis command error and when client is not ready', async () => {
    mockRedis.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(claimChatLiveRun('c1', { failClosed: true })).resolves.toBe(false);
    expect(redisStore.has('cm:liverun:c1')).toBe(false);
    expect(consumeChatClaimRefusal('c1')).toBe(true);
    expect(consumeChatClaimRefusal('c1')).toBe(false);

    (mockRedis as any).isReady = false;
    try {
      await expect(claimChatLiveRun('c1', { failClosed: true })).resolves.toBe(false);
      expect(consumeChatClaimRefusal('c1')).toBe(true);
    } finally {
      delete (mockRedis as any).isReady;
    }
  });

  it('plain NX loss sets no refusal marker and a later WON claim clears any stale refusal', async () => {
    redisStore.set('cm:liverun:c1', 'other-process-token');
    await expect(claimChatLiveRun('c1', { failClosed: true })).resolves.toBe(false);
    expect(consumeChatClaimRefusal('c1')).toBe(false);

    redisStore.delete('cm:liverun:c1');
    mockRedis.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(claimChatLiveRun('c1', { failClosed: true })).resolves.toBe(false);
    await expect(claimChatLiveRun('c1', { failClosed: true })).resolves.toBe(true);
    expect(consumeChatClaimRefusal('c1')).toBe(false);
  });

  it('REFRESH_IF_OWNER_LUA refreshes owner TTL (1), NX re-acquires absent key when ARGV[2] == "1" (2), and refuses foreign owners (0)', () => {
    expect(REFRESH_IF_OWNER_LUA).toContain("if v == ARGV[1] then");
    expect(REFRESH_IF_OWNER_LUA).toContain("elseif not v and ARGV[2] == '1' then");
    expect(REFRESH_IF_OWNER_LUA).toContain("redis.call('set', KEYS[1], ARGV[1], 'NX', 'EX', tonumber(ARGV[3]))");
  });

  it('evicted/missing cm:liverun mid-run IS re-acquired via NX by an active unreleased owner heartbeat, NEVER overwrites a successor, and NEVER re-creates after release', async () => {
    // (a) Normal SET NX claim loses its Redis key mid-run (eviction / Redis restart) -> heartbeat re-acquires via NX!
    await expect(claimChatLiveRun('c-evict')).resolves.toBe(true);
    const ownerTok = getOwnedChatLiveRunToken('c-evict')!;
    expect(ownerTok).toBeTruthy();
    redisStore.delete('cm:liverun:c-evict');
    mockRedis.set.mockClear();
    await refreshChatLiveRun('c-evict');
    expect(redisStore.get('cm:liverun:c-evict')).toBe(ownerTok);
    expect(mockRedis.set).toHaveBeenCalledWith('cm:liverun:c-evict', ownerTok, { NX: true, EX: 60 });

    // (b) TOCTOU race: GET returns null (evicted), peer claims before SET NX -> NX loses and successor's token survives untouched!
    mockRedis.get.mockResolvedValueOnce(null);
    redisStore.set('cm:liverun:c-evict', 'successor-peer-token');
    await refreshChatLiveRun('c-evict');
    expect(redisStore.get('cm:liverun:c-evict')).toBe('successor-peer-token');

    // (c) Once released, a subsequent heartbeat NEVER re-creates the key!
    redisStore.set('cm:liverun:c-evict', ownerTok);
    await releaseChatLiveRun('c-evict');
    expect(redisStore.has('cm:liverun:c-evict')).toBe(false);
    mockRedis.set.mockClear();
    await refreshChatLiveRun('c-evict');
    expect(redisStore.has('cm:liverun:c-evict')).toBe(false);
    expect(mockRedis.set).not.toHaveBeenCalled();

    // (d) Degraded local-only claim heals via NX when Redis returns AND keeps healing on subsequent evictions while unreleased.
    mockRedis.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(claimChatLiveRun('c-heal')).resolves.toBe(true);
    const healTok = getOwnedChatLiveRunToken('c-heal')!;
    expect(redisStore.has('cm:liverun:c-heal')).toBe(false);
    await refreshChatLiveRun('c-heal');
    expect(redisStore.get('cm:liverun:c-heal')).toBe(healTok);
    redisStore.delete('cm:liverun:c-heal');
    await refreshChatLiveRun('c-heal');
    expect(redisStore.get('cm:liverun:c-heal')).toBe(healTok);
    await releaseChatLiveRun('c-heal');
    expect(redisStore.has('cm:liverun:c-heal')).toBe(false);
    await refreshChatLiveRun('c-heal');
    expect(redisStore.has('cm:liverun:c-heal')).toBe(false);
  });

  it('Lua eval path: evicted key mid-run re-acquires via NX (return 2), foreign token never overwritten (return 0), post-release heartbeat no-ops', async () => {
    (mockRedis as any).eval = jest.fn(async (script: string, opts: { keys: string[]; arguments: string[] }) => {
      const k = opts.keys[0];
      if (script === REFRESH_IF_OWNER_LUA) {
        const [tok, createIfAbsent] = opts.arguments;
        const cur = redisStore.get(k);
        if (cur === tok) { redisStore.set(k, tok); return 1; }
        if (!cur && createIfAbsent === '1') {
          if (!redisStore.has(k)) { redisStore.set(k, tok); return 2; }
        }
        return 0;
      }
      if (redisStore.get(k) === opts.arguments[0]) { redisStore.delete(k); return 1; }
      return 0;
    });
    try {
      await expect(claimChatLiveRun('c-lua-evict')).resolves.toBe(true);
      const tok = getOwnedChatLiveRunToken('c-lua-evict')!;
      // Key evicted mid-run -> active unreleased owner re-acquires!
      redisStore.delete('cm:liverun:c-lua-evict');
      await refreshChatLiveRun('c-lua-evict');
      expect(redisStore.get('cm:liverun:c-lua-evict')).toBe(tok);

      // Foreign successor holds key -> heartbeat returns 0 and never overwrites!
      redisStore.set('cm:liverun:c-lua-evict', 'foreign-owner-token');
      await refreshChatLiveRun('c-lua-evict');
      expect(redisStore.get('cm:liverun:c-lua-evict')).toBe('foreign-owner-token');

      // Restore owner, release -> heartbeat does not re-create!
      redisStore.set('cm:liverun:c-lua-evict', tok);
      await releaseChatLiveRun('c-lua-evict');
      expect(redisStore.has('cm:liverun:c-lua-evict')).toBe(false);
      await refreshChatLiveRun('c-lua-evict');
      expect(redisStore.has('cm:liverun:c-lua-evict')).toBe(false);
    } finally {
      delete (mockRedis as any).eval;
    }
  });

  it('Wave 9A P0 #4: releaseChatLiveRun awaits in-flight refresh BEFORE deleting so a racing heartbeat cannot resurrect the lock', async () => {
    let releaseEval!: () => void;
    const evalGate = new Promise<void>((r) => { releaseEval = r; });
    const evalCalls: Array<{ script: string; args: string[] }> = [];
    (mockRedis as any).eval = jest.fn(async (script: string, opts: { keys: string[]; arguments: string[] }) => {
      evalCalls.push({ script, args: opts.arguments });
      if (script === REFRESH_IF_OWNER_LUA) {
        await evalGate;
        const cur = redisStore.get(opts.keys[0]);
        if (cur === opts.arguments[0] || (!cur && opts.arguments[1] === '1')) {
          redisStore.set(opts.keys[0], opts.arguments[0]);
          return 1;
        }
        return 0;
      }
      if (redisStore.get(opts.keys[0]) === opts.arguments[0]) {
        redisStore.delete(opts.keys[0]);
        return 1;
      }
      return 0;
    });
    try {
      await expect(claimChatLiveRun('c-race')).resolves.toBe(true);
      const refreshP = refreshChatLiveRun('c-race');
      const releaseP = releaseChatLiveRun('c-race');
      releaseEval();
      await Promise.all([refreshP, releaseP]);
      expect(redisStore.has('cm:liverun:c-race')).toBe(false);
      const countBefore = evalCalls.length;
      await refreshChatLiveRun('c-race');
      expect(evalCalls.length).toBe(countBefore);
    } finally {
      delete (mockRedis as any).eval;
    }
  });

  it('Wave 9A P1 #5: tokenized STOP_KEY — a delayed Stop targeting Turn 1 NEVER kills Turn 2', async () => {
    await claimChatLiveRun('c-tok');
    const tok1 = getOwnedChatLiveRunToken('c-tok')!;
    expect(tok1).toBeTruthy();
    expect(await getChatLiveRunToken('c-tok')).toBe(tok1);

    await releaseChatLiveRun('c-tok');
    await claimChatLiveRun('c-tok');
    const tok2 = getOwnedChatLiveRunToken('c-tok')!;
    expect(tok2).not.toBe(tok1);

    await requestChatRunStop('c-tok', tok1);
    await expect(takeChatRunStopRequest('c-tok', tok2)).resolves.toBe(false);
    await expect(takeChatRunStopRequest('c-tok', tok1)).resolves.toBe(true);

    await releaseChatLiveRun('c-tok');
    await requestChatRunStop('c-tok');
    expect(redisStore.get('cm:liverun:stop:c-tok')).toBe('1');
    await expect(takeChatRunStopRequest('c-tok', 'any-token')).resolves.toBe(true);
    await requestChatRunStop('c-tok', '*');
    await expect(takeChatRunStopRequest('c-tok', 'any-token')).resolves.toBe(true);
    expect(TAKE_STOP_IF_MATCH_LUA).toContain("v == ARGV[1] or v == '*' or v == '1'");
  });

  it('the owner-fenced refresh does not overwrite a DIFFERENT process claim on the JS fallback path', async () => {
    await claimChatLiveRun('c1');
    redisStore.set('cm:liverun:c1', 'successor-token');
    await refreshChatLiveRun('c1');
    expect(redisStore.get('cm:liverun:c1')).toBe('successor-token');
  });
});
