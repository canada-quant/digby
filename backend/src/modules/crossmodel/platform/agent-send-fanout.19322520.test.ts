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
 * detector added here counts DISTINCT TARGET CHATS per source over a sliding
 * window and writes ONE telemetry row when a source crosses the cap.
 *
 * THE REPLAY CASES below walk the incident's own shape, and each one FAILS on
 * the pre-fix tree (no counter existed, so no row was ever written):
 *   - 9 siblings in one window from one unattributed sender → exactly ONE row,
 *     attributed:false (the REST `dgt_` agent-token path, which honestly renders
 *     "id unknown" in the recipient header because it sends no source chat);
 *   - the same sender messaging ONE lane ten times → NO row (a working
 *     conversation must never be reported as a sweep — the counter is an id SET,
 *     not an INCR);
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

jest.mock('../crossmodel.service', () => ({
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
 * A Redis double that IS a window: sAdd/sExpire/sCard/sMembers over a Map, and
 * SET NX EX honouring the marker. `saddCalls` counts every SADD so the kill-switch
 * case can assert the pre-fix path makes NONE.
 */
const redisStore = new Map<string, Set<string>>();
const tripKeys = new Set<string>();
const redisCalls = { sAdd: 0, expire: 0, sCard: 0, set: 0, sMembers: 0 };
let redisFailure: string | null = null;

jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    sAdd: jest.fn(async (key: string, member: string) => {
      redisCalls.sAdd++;
      if (redisFailure) throw new Error(redisFailure);
      if (!redisStore.has(key)) redisStore.set(key, new Set());
      redisStore.get(key)!.add(member);
      return 1;
    }),
    expire: jest.fn(async (key: string, _sec: number) => {
      redisCalls.expire++;
      if (redisFailure) throw new Error(redisFailure);
      return redisStore.has(key) ? 1 : 0;
    }),
    sCard: jest.fn(async (key: string) => {
      redisCalls.sCard++;
      if (redisFailure) throw new Error(redisFailure);
      return redisStore.get(key)?.size ?? 0;
    }),
    sMembers: jest.fn(async (key: string) => {
      redisCalls.sMembers++;
      if (redisFailure) throw new Error(redisFailure);
      return Array.from(redisStore.get(key) ?? []);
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

import * as platformService from './platform.service';
import { recordLoopMetric } from './loop-metrics.service';
import { LOOP_METRIC_KINDS } from './loop-metric-kinds';
import {
  AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS,
  AGENT_SEND_FANOUT_WINDOW_SEC,
  agentFanoutBucket,
  agentFanoutMaxTargets,
  agentFanoutObserveDisabled,
  agentFanoutSourceKey,
  agentFanoutTripKey,
  agentFanoutTripped,
  agentFanoutWindowKey,
} from './agent-send-fanout';

jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: jest.requireActual('./loop-metric-kinds').LOOP_METRIC_KINDS,
  recordLoopMetric: jest.fn(),
}));

const mockRecordLoopMetric = recordLoopMetric as jest.MockedFunction<typeof recordLoopMetric>;

/** The incident's own target roster (8+ sibling chat ids). */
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
];

/** Let the fire-and-forget detector settle. */
const settle = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  redisStore.clear();
  tripKeys.clear();
  redisFailure = null;
  redisCalls.sAdd = redisCalls.expire = redisCalls.sCard = redisCalls.set = redisCalls.sMembers = 0;
  mockRecordLoopMetric.mockClear();
  delete process.env.AGENT_SEND_FANOUT_OBSERVE_DISABLED;
  delete process.env.DIGBY_AGENT_SEND_FANOUT_MAX_TARGETS_10MIN;
});

afterAll(() => {
  delete process.env.AGENT_SEND_FANOUT_OBSERVE_DISABLED;
  delete process.env.DIGBY_AGENT_SEND_FANOUT_MAX_TARGETS_10MIN;
});

// ── Pure leaf ────────────────────────────────────────────────────────────────

describe('agent-send-fanout leaf (19322520)', () => {
  it('counts DISTINCT targets, so repeated follow-ups to one lane never trip', () => {
    expect(agentFanoutTripped(1, 8)).toBe(false);
    expect(agentFanoutTripped(8, 8)).toBe(false);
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

  it('window and trip keys are distinct per source, bucketed, and off the platform namespace', () => {
    expect(agentFanoutWindowKey('chat:a', 12345)).toBe('agentfan:win:chat:a:12345');
    expect(agentFanoutTripKey('chat:a', 12345)).toBe('agentfan:trip:chat:a:12345');
    expect(agentFanoutWindowKey('chat:a', 1)).not.toBe(agentFanoutTripKey('chat:a', 1));
    expect(AGENT_SEND_FANOUT_WINDOW_SEC).toBe(600);
  });

  it('REGRESSION (review HIGH): windows are FIXED buckets, so a slow sweep cannot accumulate across hours', () => {
    // 10-minute windows. The incident's 12-minute sweep spans two buckets; a
    // slow sweep of one chat every 9 minutes must fall in DIFFERENT buckets, so
    // its targets never pool into a single "9 targets in 600s" row.
    const W = AGENT_SEND_FANOUT_WINDOW_SEC * 1000;
    const b0 = agentFanoutBucket(0, AGENT_SEND_FANOUT_WINDOW_SEC);
    expect(agentFanoutBucket(W - 1, AGENT_SEND_FANOUT_WINDOW_SEC)).toBe(b0);
    expect(agentFanoutBucket(W, AGENT_SEND_FANOUT_WINDOW_SEC)).toBe(b0 + 1);

    // The old sliding-TTL bug: keys were constant, so every new target ever sent
    // pooled into one set that never expired. Bucketed keys make bucket N's
    // targets unreadable from bucket N+1 — the count resets with the clock.
    const slow9 = [0, 9, 18, 27, 36, 45, 54, 63, 72].map((min) => agentFanoutBucket(min * 60_000, AGENT_SEND_FANOUT_WINDOW_SEC));
    expect(new Set(slow9).size).toBeGreaterThan(1);
    // ...and a single 12-minute sweep still lands mostly in one bucket.
    expect(agentFanoutBucket(0, AGENT_SEND_FANOUT_WINDOW_SEC)).toBe(agentFanoutBucket(9 * 60_000, AGENT_SEND_FANOUT_WINDOW_SEC));
  });

  it('bucket is total on junk time / junk width', () => {
    expect(agentFanoutBucket(Number.NaN, 600)).toBe(agentFanoutBucket(Date.now(), 600));
    expect(Number.isInteger(agentFanoutBucket(1_000_000, 0))).toBe(true);
    expect(agentFanoutBucket(1_000_000, 0)).toBe(agentFanoutBucket(1_000_000, AGENT_SEND_FANOUT_WINDOW_SEC));
  });
});

// ── The replay: the incident's own shape, end to end ─────────────────────────

describe('sendChatMessage fan-out replay (19322520)', () => {
  it('THE SWEEP: 9 sibling chats from one UNATTRIBUTED agent sender → exactly ONE row, attributed:false', async () => {
    // The REST `dgt_` agent-token path sends { kind: 'agent' } with NO source
    // chat — the reported sweep carried no sender id at all.
    for (const target of SIBLINGS) {
      await platformService.sendChatMessage({
        userId: 'u1',
        chatId: target,
        content: 'basic container environment diagnostics',
        origin: { kind: 'agent' },
      });
    }
    await settle();

    const rows = mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r.kind === LOOP_METRIC_KINDS.AGENT_SEND_FANOUT_OBSERVE);
    // ONE row for the whole sweep — a 9-chat sweep must not emit 2 near-identical
    // rows and drown the signal it reports.
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({
      sourceChatId: null,
      attributed: false,
      targets: 9,
      cap: AGENT_SEND_FANOUT_DEFAULT_MAX_TARGETS,
      windowSec: AGENT_SEND_FANOUT_WINDOW_SEC,
    });
    expect(rows[0].value).toBe(9);
    expect(rows[0].unit).toBe('distinct_targets');
    // ids only, never message prose.
    expect((rows[0].meta as any).targets8).toHaveLength(8);
    expect((rows[0].meta as any).targets8[0]).toBe('228136dd');
  });

  it('a NAMED sender is attributed and its rows carry the source chat id', async () => {
    for (const target of SIBLINGS) {
      await platformService.sendChatMessage({
        userId: 'u1',
        chatId: target,
        content: 'roster dispatch',
        origin: { kind: 'agent', sourceChatId: 'chat-source-0001' },
      });
    }
    await settle();
    const rows = mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r.kind === LOOP_METRIC_KINDS.AGENT_SEND_FANOUT_OBSERVE);
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ sourceChatId: 'chat-source-0001', attributed: true, targets: 9 });
  });

  it('the CONVERSATION case: one lane messaged 10× writes NO row (distinct targets, not message count)', async () => {
    for (let i = 0; i < 10; i++) {
      await platformService.sendChatMessage({
        userId: 'u1',
        chatId: SIBLINGS[0],
        content: `follow-up ${i}`,
        origin: { kind: 'agent', sourceChatId: 'chat-source-0001' },
      });
    }
    await settle();
    expect(mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r.kind === LOOP_METRIC_KINDS.AGENT_SEND_FANOUT_OBSERVE)).toHaveLength(0);
  });

  it('a HUMAN send and a WEBHOOK send never touch the counter', async () => {
    for (const target of SIBLINGS) {
      await platformService.sendChatMessage({ userId: 'u1', chatId: target, content: 'owner words', origin: { kind: 'user' } });
      await platformService.sendChatMessage({ userId: 'u1', chatId: target, content: 'hook body', origin: { kind: 'webhook' } });
    }
    await settle();
    expect(redisCalls.sAdd).toBe(0);
    expect(mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r.kind === LOOP_METRIC_KINDS.AGENT_SEND_FANOUT_OBSERVE)).toHaveLength(0);
  });

  it('kill switch =1 restores the pre-fix path verbatim: no Redis call, no row', async () => {
    process.env.AGENT_SEND_FANOUT_OBSERVE_DISABLED = '1';
    for (const target of SIBLINGS) {
      await platformService.sendChatMessage({ userId: 'u1', chatId: target, content: 'diagnostics', origin: { kind: 'agent' } });
    }
    await settle();
    expect(redisCalls.sAdd).toBe(0);
    expect(redisCalls.set).toBe(0);
    expect(mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r.kind === LOOP_METRIC_KINDS.AGENT_SEND_FANOUT_OBSERVE)).toHaveLength(0);
  });

  it('a Redis outage cannot break the send (best-effort, fail-open)', async () => {
    redisFailure = 'redis down';
    const res = await platformService.sendChatMessage({
      userId: 'u1',
      chatId: SIBLINGS[0],
      content: 'diagnostics',
      origin: { kind: 'agent' },
    });
    await settle();
    expect(res).toBeTruthy();
    expect(mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r.kind === LOOP_METRIC_KINDS.AGENT_SEND_FANOUT_OBSERVE)).toHaveLength(0);
  });

  it('the cap is per-source: a DIFFERENT sender does not inherit the window', async () => {
    for (const target of SIBLINGS) {
      await platformService.sendChatMessage({ userId: 'u1', chatId: target, content: 'a', origin: { kind: 'agent', sourceChatId: 'chat-a' } });
    }
    await settle();
    mockRecordLoopMetric.mockClear();
    // A second sender starting fresh sends to ONE chat — well under its own cap.
    await platformService.sendChatMessage({ userId: 'u1', chatId: SIBLINGS[0], content: 'b', origin: { kind: 'agent', sourceChatId: 'chat-b' } });
    await settle();
    expect(mockRecordLoopMetric.mock.calls.map((c) => c[0]).filter((r) => r.kind === LOOP_METRIC_KINDS.AGENT_SEND_FANOUT_OBSERVE)).toHaveLength(0);
  });
});