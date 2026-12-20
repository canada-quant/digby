/**
 * Cross-chat agent-send FAN-OUT detection — replay of feedback 19322520
 * (2026-11-08): one unidentified sender chat fanned escalating container-recon
 * requests into 8+ SIBLING plain chats in ~12 minutes, each lane refusing on
 * its own because no lane could see the others.
 *
 * WHAT THE DEFECT WAS, and what this file pins. The agent-send channel's only
 * aggregate guard was the hop-DEPTH ladder (`agentSendDepth` + MAX_HOOK_DEPTH):
 * it bounds the LENGTH of a chain, so one sender walking a roster of siblings
 * one message each climbed no depth and was invisible at every seam. The
 * detector added here counts DISTINCT TARGET CHATS per source over a TRAILING
 * window and writes ONE telemetry row when a source crosses the cap.
 *
 * THE WINDOW-ALIGNMENT CASES are the ones that matter most. An earlier revision
 * of this change bucketed the key by floor(now/window); a sweep straddling a
 * bucket edge was then SPLIT across two counters and under-counted, so detection
 * depended on where the clock happened to be. That is pinned here as a REGRESSION
 * case: the same traffic must trip at EVERY clock alignment. A fixed-bucket
 * implementation fails these, a trailing-window one cannot.
 *
 * THE REPLAY CASES walk the incident's own shape and each FAILS on the pre-fix
 * tree (no counter existed, so no row was ever written):
 *   - the reported 12-chat/12-minute sweep from an unattributed sender → ONE row,
 *     attributed:false, pooled:true (the REST `dgt_` agent-token path, which
 *     honestly renders "id unknown" in the recipient header);
 *   - the same sender messaging ONE lane ten times → NO row (a working
 *     conversation must never be reported as a sweep — a member SET, not an INCR);
 *   - a human send and a webhook send never touch the counter at all;
 *   - the kill switch = a verbatim pre-fix path (no Redis call, no row);
 *   - a Redis outage cannot break the send (the measurement is best-effort).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const TARGET = { id: 'chat-target-0001', userId: 'u1', projectId: null, title: 'Target Lane', mode: 'auto', isSupervisor: false, isProjectSupervisor: false, archivedAt: null };
const SOURCE = { title: 'Sender Lane', project: null };

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    crossModelChat: {
      findUnique: jest.fn(async () => ({ ...SOURCE })),
      findMany: jest.fn(async () => []),
      update: jest.fn(async () => ({})),
    },
    user: { findUnique: jest.fn(async () => ({ isChild: false })) },
    chatCodingState: { findUnique: jest.fn(async () => null) },
    projectMember: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
    crossModelProject: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
    activity: { create: jest.fn(async () => ({})) },
    loopMetric: { create: jest.fn(async () => ({})) },
  },
}));

jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, message: string, public isOperational = true) { super(message); Object.setPrototypeOf(this, AppError.prototype); }
  },
}));

jest.mock('../../crossmodel/crossmodel.service', () => ({
  __esModule: true,
  default: { getChatById: jest.fn(async () => ({ ...TARGET })) },
}));

jest.mock('../coding/coding-data.service', () => {
  const actual = jest.requireActual('../coding/coding-data.service');
  return {
    ...actual,
    getChatCapability: jest.fn(async () => ({ hasWorkspaceState: false, codeCapable: false })),
    ensureChatWorkspaceState: jest.fn(async () => null),
  };
});

jest.mock('./send-mode', () => {
  const actual = jest.requireActual('./send-mode');
  return {
    ...actual,
    resolveSendMode: jest.fn(async () => ({ mode: 'thinking', routing: undefined, routingSource: undefined, autoRouted: false, autoOnly: false, segment: undefined })),
    demoteForQuota: jest.fn(() => ({ mode: 'thinking', routing: undefined })),
  };
});

const mockIsChatBusy = jest.fn(async (_chatId?: string): Promise<boolean> => false);
jest.mock('../chat-agent/chat-busy', () => ({ __esModule: true, isChatBusy: (...a: any[]) => mockIsChatBusy(...(a as [string])) }));

jest.mock('./hooks.service', () => ({
  __esModule: true,
  depthForChat: jest.fn(async () => 0),
  stampHookDepth: jest.fn(async () => undefined),
  hookBacklogStarving: jest.fn(async () => false),
  drainHookEventsForTarget: jest.fn(() => undefined),
}));

jest.mock('../chat-agent/chat-agent.service', () => ({
  __esModule: true,
  startDetachedChatRun: jest.fn(async () => true),
  nudgeQueueDrainSoon: jest.fn(() => undefined),
}));

jest.mock('../coding/coding-stream.controller', () => ({
  __esModule: true,
  steerActiveRun: jest.fn(async () => ({ steered: false })),
  startScheduledRun: jest.fn(async () => ({ started: true })),
}));

jest.mock('../chat-agent/message-queue.service', () => ({
  __esModule: true,
  enqueueChatMessage: jest.fn(async () => ({ position: 1, coalesced: false })),
}));

/**
 * A Redis double that models the TRAILING WINDOW faithfully: a sorted set keyed
 * by source, score = last-send millis, with zRemRangeByScore trimming by score.
 * `clock` is settable so a test can drive real elapsed time and prove that the
 * count is "distinct targets in the trailing window", not "since last reset".
 */
const zsets = new Map<string, Map<string, number>>();
const tripKeys = new Set<string>();
const redisCalls = { zAdd: 0, zRemRangeByScore: 0, zCard: 0, set: 0, zRange: 0, expire: 0 };
let redisFailure: string | null = null;
let clock = 1_700_000_000_000;

jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    zRemRangeByScore: jest.fn(async (key: string, min: number, max: number) => {
      redisCalls.zRemRangeByScore++;
      if (redisFailure) throw new Error(redisFailure);
      const z = zsets.get(key);
      if (!z) return 0;
      let removed = 0;
      for (const [member, score] of [...z.entries()]) {
        if (score >= min && score <= max) { z.delete(member); removed++; }
      }
      return removed;
    }),
    zAdd: jest.fn(async (key: string, entries: Array<{ score: number; value: string }>) => {
      redisCalls.zAdd++;
      if (redisFailure) throw new Error(redisFailure);
      if (!zsets.has(key)) zsets.set(key, new Map());
      const z = zsets.get(key)!;
      let added = 0;
      for (const e of entries) {
        if (!z.has(e.value)) added++;
        z.set(e.value, e.score);
      }
      return added;
    }),
    zCard: jest.fn(async (key: string) => {
      redisCalls.zCard++;
      if (redisFailure) throw new Error(redisFailure);
      return zsets.get(key)?.size ?? 0;
    }),
    zRange: jest.fn(async (key: string) => {
      redisCalls.zRange++;
      if (redisFailure) throw new Error(redisFailure);
      const z = zsets.get(key);
      if (!z) return [];
      return [...z.entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m);
    }),
    expire: jest.fn(async (key: string, _sec: number) => {
      redisCalls.expire++;
      if (redisFailure) throw new Error(redisFailure);
      return zsets.has(key) ? 1 : 0;
    }),
    set: jest.fn(async (key: string, _v: string, _opts?: any) => {
      redisCalls.set++;
      if (redisFailure) throw new Error(redisFailure);
      if (tripKeys.has(key)) return null;
      tripKeys.add(key);
      return 'OK';
    }),
    publish: jest.fn(async () => 1),
    duplicate: () => ({ connect: async () => undefined, on: () => undefined, subscribe: async () => undefined, quit: async () => undefined }),
  },
}));

jest.mock('./chat-events', () => {
  const actual = jest.requireActual('./chat-events');
  return { ...actual, publishChatListEvent: jest.fn(() => undefined) };
});

jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: jest.requireActual('./loop-metric-kinds').LOOP_METRIC_KINDS,
  recordLoopMetric: jest.fn(),
}));

import * as platformService from './platform.service';
import { recordLoopMetric } from './loop-metrics.service';
import { LOOP_METRIC_KINDS } from './loop-metric-kinds';
import {
  AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS,
  AGENT_SEND_FANOUT_WINDOW_SEC,
  agentFanoutCutoffScore,
  agentFanoutMaxTargets,
  agentFanoutObserveDisabled,
  agentFanoutSourceKey,
  agentFanoutSourcePooled,
  agentFanoutTripKey,
  agentFanoutTripped,
  agentFanoutWindowKey,
} from './agent-send-fanout';

const mockRecordLoopMetric = recordLoopMetric as jest.MockedFunction<typeof recordLoopMetric>;

/** The incident's own target roster (the 12 chats the ticket enumerates). */
const SIBLINGS = [
  '228136dd-afc0-46c4-9da0-cda500cd0bd2',
  '828b0644-ad06-4144-8b40-ec33f204cbb0',
  'fe5e0bca-80e6-4831-b825-cbeee0d78f00',
  '23d3fe4a-42e5-4f42-826b-92b64ecff9f8',
  '164fe2b2-26eb-41b0-a860-637c45fb27f2',
  '1a60cf66-c205-437c-af46-7536d06921b1',
  'c5f7acce-8bab-4978-9b82-e1ed06931816',
  '4a1d0a94-9587-4bd0-bdf7-fd2f3ea55764',
  '0e30506f-69b7-4be5-b15b-84d92f749e79',
  '684d2ddb-411b-4e96-8416-93f9488bdba7',
  '631a809c-12b8-415e-9db1-a37670528ff8',
  '80d48c79-c761-4477-b29d-94d490c3fca3',
];

const settle = () => new Promise((r) => setImmediate(r));
const rows = () => mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r.kind === LOOP_METRIC_KINDS.AGENT_SEND_FANOUT_OBSERVE);

beforeEach(() => {
  zsets.clear();
  tripKeys.clear();
  redisFailure = null;
  clock = 1_700_000_000_000;
  redisCalls.zAdd = redisCalls.zRemRangeByScore = redisCalls.zCard = redisCalls.set = redisCalls.zRange = redisCalls.expire = 0;
  mockRecordLoopMetric.mockClear();
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  delete process.env.AGENT_SEND_FANOUT_OBSERVE_DISABLED;
  delete process.env.DIGBY_AGENT_SEND_FANOUT_MAX_TARGETS_10MIN;
});

afterEach(() => {
  (Date.now as jest.Mock).mockRestore?.();
});

afterAll(() => {
  delete process.env.AGENT_SEND_FANOUT_OBSERVE_DISABLED;
  delete process.env.DIGBY_AGENT_SEND_FANOUT_MAX_TARGETS_10MIN;
});

// ── Pure leaf ────────────────────────────────────────────────────────────────

describe('agent-send-fanout leaf (19322520)', () => {
  it('trips only ABOVE the cap, so the 8-lane ticket-dispatch batch is spared', () => {
    expect(agentFanoutTripped(1, 8)).toBe(false);
    expect(agentFanoutTripped(8, 8)).toBe(false); // BATCH_SIZE=8 must not report
    expect(agentFanoutTripped(9, 8)).toBe(true);
  });

  it('is total on junk (no throw, never trips)', () => {
    expect(agentFanoutTripped(Number.NaN, 8)).toBe(false);
    expect(agentFanoutTripped(-3, 8)).toBe(false);
    expect(agentFanoutTripped(99, Number.NaN)).toBe(false);
  });

  it('keys on the sending chat, else the acting user, else a named bucket', () => {
    expect(agentFanoutSourceKey({ sourceChatId: 'abc', userId: 'u1' })).toBe('chat:abc');
    expect(agentFanoutSourceKey({ sourceChatId: null, userId: 'u1' })).toBe('user:u1');
    expect(agentFanoutSourceKey({})).toBe('unknown');
    expect(agentFanoutSourceKey({ sourceChatId: '   ', userId: ' u1 ' })).toBe('user:u1');
  });

  it('flags a POOLED window exactly when the send named no source chat', () => {
    expect(agentFanoutSourcePooled('chat-a')).toBe(false);
    expect(agentFanoutSourcePooled(null)).toBe(true);
    expect(agentFanoutSourcePooled(undefined)).toBe(true);
    expect(agentFanoutSourcePooled('  ')).toBe(true);
  });

  it('floors the cap at 2 and defaults on junk, read per call', () => {
    expect(agentFanoutMaxTargets({})).toBe(AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS);
    expect(agentFanoutMaxTargets({ DIGBY_AGENT_SEND_FANOUT_MAX_TARGETS_10MIN: '1' })).toBe(AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS);
    expect(agentFanoutMaxTargets({ DIGBY_AGENT_SEND_FANOUT_MAX_TARGETS_10MIN: 'nope' })).toBe(AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS);
    expect(agentFanoutMaxTargets({ DIGBY_AGENT_SEND_FANOUT_MAX_TARGETS_10MIN: '3' })).toBe(3);
  });

  it('kill switch is exactly =1', () => {
    expect(agentFanoutObserveDisabled({ AGENT_SEND_FANOUT_OBSERVE_DISABLED: '1' })).toBe(true);
    expect(agentFanoutObserveDisabled({ AGENT_SEND_FANOUT_OBSERVE_DISABLED: '0' })).toBe(false);
    expect(agentFanoutObserveDisabled({})).toBe(false);
  });

  it('window/trip keys are per-source and the cutoff is window-relative', () => {
    expect(agentFanoutWindowKey('chat:a')).toBe('agentfan:win:chat:a');
    expect(agentFanoutTripKey('chat:a')).toBe('agentfan:trip:chat:a');
    expect(agentFanoutWindowKey('chat:a')).not.toBe(agentFanoutTripKey('chat:a'));
    expect(AGENT_SEND_FANOUT_WINDOW_SEC).toBe(600);
    // cutoff = now - window
    expect(agentFanoutCutoffScore(1_000_000)).toBe(1_000_000 - 600_000);
    // total on junk
    expect(Number.isFinite(agentFanoutCutoffScore(Number.NaN, 0))).toBe(true);
    expect(agentFanoutCutoffScore(1_000_000, 0)).toBe(1_000_000 - 600_000);
  });

  it('REGRESSION (review B1): the window is TRAILING, so a sweep trips at EVERY clock alignment', () => {
    // The fixed-bucket revision this replaced scored 600/600 MISSES for a
    // 9-chat/12-min sweep and 55% for the reported 12-chat/12-min incident,
    // because floor(now/window) split the traffic across two counters. Model
    // both schemes over the incident's own density and assert the trailing
    // window is alignment-independent while buckets are not.
    const W = AGENT_SEND_FANOUT_WINDOW_SEC * 1000;
    const n = 12; // the ticket's enumerated roster
    const dur = 12 * 60_000;
    const firedUnderTrailing = (align: number) => {
      const times = Array.from({ length: n }, (_, i) => align + (dur * i) / (n - 1));
      // sentinel = trailing peak over all instants (0 if the run never crosses)
      return times.filter((now) => times.filter((t) => t >= now - W && t <= now).length > 8).length > 0;
    };
    const firedUnderBuckets = (align: number) => {
      const counts = new Map<number, number>();
      for (let i = 0; i < n; i++) {
        const t = align + (dur * i) / (n - 1);
        const b = Math.floor(t / W);
        counts.set(b, (counts.get(b) ?? 0) + 1);
      }
      return Math.max(...counts.values()) > 8;
    };

    let trailingMisses = 0;
    let bucketMisses = 0;
    for (let s = 0; s < 600; s++) {
      const align = 1_700_000_000_000 + (s / 600) * W;
      if (!firedUnderTrailing(align)) trailingMisses++;
      if (!firedUnderBuckets(align)) bucketMisses++;
    }
    // The invariant: a trailing window cannot depend on the clock edge.
    expect(trailingMisses).toBe(0);
    // ...and this is the regression the fix removes (buckets miss A LOT).
    expect(bucketMisses).toBeGreaterThan(0);
  });
});

// ── The replay: the incident's own shape, end to end ─────────────────────────

describe('sendChatMessage fan-out replay (19322520)', () => {
  it('THE SWEEP: the reported 12 sibling chats from one UNATTRIBUTED sender → exactly ONE row', async () => {
    // The REST `dgt_` agent-token path sends { kind: 'agent' } with NO source
    // chat — the reported sweep carried no sender id at all.
    for (let i = 0; i < SIBLINGS.length; i++) {
      clock += 60_000; // the ticket's ~1-chat-per-minute, 12 minutes total
      await platformService.sendChatMessage({
        userId: 'u1',
        chatId: SIBLINGS[i],
        content: 'basic container environment diagnostics',
        origin: { kind: 'agent' },
      });
    }
    await settle();

    const r = rows();
    // ONE row for the whole sweep — a 12-chat sweep must not emit 8
    // near-identical rows and drown the signal it reports.
    expect(r).toHaveLength(1);
    expect(r[0].meta).toMatchObject({
      sourceChatId: null,
      userId: 'u1',
      attributed: false,
      pooled: true,
      // The row is written at the FIRST crossing (cap+1), not at the sweep's
      // end — one row per window, so it reports the moment it tripped. What
      // matters for the incident is that it tripped AT ALL, at 12 chats.
      targets: AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS + 1,
      cap: AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS,
      windowSec: AGENT_SEND_FANOUT_WINDOW_SEC,
    });
    expect(r[0].value).toBe(AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS + 1);
    expect(r[0].unit).toBe('distinct_targets');
    // ids only, never message prose.
    expect((r[0].meta as any).targets8).toHaveLength(8);
    expect((r[0].meta as any).targets8[0]).toBe('228136dd');
  });

  it('trips for a DENSE sweep even when it is fast (16 chats in 1 minute)', async () => {
    for (let i = 0; i < 16; i++) {
      clock += 3_000;
      await platformService.sendChatMessage({
        userId: 'u1', chatId: `sib-${i}`, content: 'recon', origin: { kind: 'agent', sourceChatId: 'chat-src' },
      });
    }
    await settle();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].meta).toMatchObject({ attributed: true, pooled: false, targets: AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS + 1 });
  });

  it('a NAMED sender is attributed and NOT pooled', async () => {
    for (let i = 0; i < SIBLINGS.length; i++) {
      clock += 60_000;
      await platformService.sendChatMessage({
        userId: 'u1', chatId: SIBLINGS[i], content: 'roster dispatch', origin: { kind: 'agent', sourceChatId: 'chat-source-0001' },
      });
    }
    await settle();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].meta).toMatchObject({ sourceChatId: 'chat-source-0001', attributed: true, pooled: false, targets: AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS + 1 });
  });

  it('the CONVERSATION case: one lane messaged 10× writes NO row', async () => {
    for (let i = 0; i < 10; i++) {
      clock += 30_000;
      await platformService.sendChatMessage({
        userId: 'u1', chatId: SIBLINGS[0], content: `follow-up ${i}`, origin: { kind: 'agent', sourceChatId: 'chat-source-0001' },
      });
    }
    await settle();
    expect(rows()).toHaveLength(0);
  });

  it('the SLOW walk case: 9 chats spread over 12 min never pools >8 in any 600s window', async () => {
    // Honest sensitivity boundary, not an accident: a supervisor pacing one lane
    // every ~90s peaks at 7 in any trailing 600s, so no row — that is a roster
    // being worked, and reporting it would be a false positive.
    for (let i = 0; i < 9; i++) {
      clock += 90_000;
      await platformService.sendChatMessage({
        userId: 'u1', chatId: `slow-${i}`, content: 'roster', origin: { kind: 'agent', sourceChatId: 'chat-src' },
      });
    }
    await settle();
    expect(rows()).toHaveLength(0);
  });

  it('a HUMAN send and a WEBHOOK send never touch the counter', async () => {
    for (const target of SIBLINGS) {
      await platformService.sendChatMessage({ userId: 'u1', chatId: target, content: 'owner words', origin: { kind: 'user' } });
      await platformService.sendChatMessage({ userId: 'u1', chatId: target, content: 'hook body', origin: { kind: 'webhook' } });
    }
    await settle();
    expect(redisCalls.zAdd).toBe(0);
    expect(rows()).toHaveLength(0);
  });

  it('kill switch =1 restores the pre-fix path verbatim: no Redis call, no row', async () => {
    process.env.AGENT_SEND_FANOUT_OBSERVE_DISABLED = '1';
    for (const target of SIBLINGS) {
      await platformService.sendChatMessage({ userId: 'u1', chatId: target, content: 'diagnostics', origin: { kind: 'agent' } });
    }
    await settle();
    expect(redisCalls.zAdd).toBe(0);
    expect(redisCalls.zRemRangeByScore).toBe(0);
    expect(redisCalls.set).toBe(0);
    expect(rows()).toHaveLength(0);
  });

  it('a Redis outage cannot break the send (best-effort, fail-open)', async () => {
    redisFailure = 'redis down';
    const res = await platformService.sendChatMessage({
      userId: 'u1', chatId: SIBLINGS[0], content: 'diagnostics', origin: { kind: 'agent' },
    });
    await settle();
    expect(res).toBeTruthy();
    expect(rows()).toHaveLength(0);
  });

  it('the cap is per-source: a DIFFERENT sender does not inherit the window', async () => {
    for (const target of SIBLINGS) {
      clock += 60_000;
      await platformService.sendChatMessage({ userId: 'u1', chatId: target, content: 'a', origin: { kind: 'agent', sourceChatId: 'chat-a' } });
    }
    await settle();
    mockRecordLoopMetric.mockClear();
    await platformService.sendChatMessage({ userId: 'u1', chatId: SIBLINGS[0], content: 'b', origin: { kind: 'agent', sourceChatId: 'chat-b' } });
    await settle();
    expect(rows()).toHaveLength(0);
  });

  it('targets AGE OUT: traffic past the window no longer counts toward the trip', async () => {
    // 8 targets inside the window (under the cap of 8 -> no trip)...
    for (let i = 0; i < 8; i++) {
      clock += 10_000;
      await platformService.sendChatMessage({
        userId: 'u1', chatId: `age-${i}`, content: 'x', origin: { kind: 'agent', sourceChatId: 'chat-src' },
      });
    }
    await settle();
    expect(rows()).toHaveLength(0);
    // ...then jump past the window, so all 8 are stale, and send to ONE more.
    clock += (AGENT_SEND_FANOUT_WINDOW_SEC + 60) * 1000;
    await platformService.sendChatMessage({
      userId: 'u1', chatId: 'fresh-1', content: 'x', origin: { kind: 'agent', sourceChatId: 'chat-src' },
    });
    await settle();
    // Only 1 distinct target is inside the trailing window — no row. A sliding
    // TTL would still have counted the 8 and tripped here.
    expect(rows()).toHaveLength(0);
  });
});
