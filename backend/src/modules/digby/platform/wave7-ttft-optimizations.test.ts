/**
 * Unit tests for Wave 7 pre-model TTFT optimizations (ticket 86e91b5e):
 *   1. `user-child-flag.ts`: bounded 30 s TTL cache + concurrent in-flight
 *      coalescing + fail-closed uncached DB errors + Jest mock isolation.
 *   2. `seat-content-filter.ts`: bounded 15 s negative-miss cache + immediate
 *      invalidation on latch/clear + uncached store errors.
 *   3. `seat-breaker.ts`: parallelized `breakerKey` + `specHoldKey` consults
 *      preserving role-hold precedence over spec-burst hold.
 *   4. `user-facts.service.ts`: `buildUserFactsEmbedQueryText` + speculative
 *      `precomputedEmbedding` reuse when query text matches vs. fallback on shift.
 */

const mockStoreRows = new Map<string, Record<string, unknown>>();
const mockStoreGet = jest.fn(async (_ns: string[], key: string) => mockStoreRows.get(key) ?? null);
const mockStorePut = jest.fn(async (_ns: string[], key: string, val: Record<string, unknown>) => {
  mockStoreRows.set(key, val);
});

jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: (...args: any[]) => mockStoreGet(...(args as [string[], string])),
  storePut: (...args: any[]) => mockStorePut(...(args as [string[], string, Record<string, unknown>])),
  storeListNamespace: jest.fn(async () => []),
  storeClaimFieldLease: jest.fn(async () => true),
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockEmbedQueryCoalesced = jest.fn();
const mockRerankTexts = jest.fn();
jest.mock('../rag.service', () => ({
  __esModule: true,
  embedQueryCoalesced: (...args: any[]) => mockEmbedQueryCoalesced(...args),
  embedTexts: jest.fn(async () => [[0.1, 0.2]]),
  embeddingsBackendConfigured: jest.fn(async () => true),
  rerankTexts: (...args: any[]) => mockRerankTexts(...args),
}));

jest.mock('../suggested-questions.service', () => ({
  __esModule: true,
  invalidateQuestionsCache: jest.fn(async () => undefined),
}));

const mockPrisma: any = {
  userMemoryFact: { count: jest.fn(async () => 2) },
  $queryRawUnsafe: jest.fn(async () => []),
};
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: mockPrisma,
}));

import {
  clearUserIsChildCache,
  getUserIsChildCached,
  peekUserIsChildCached,
  seedUserIsChildCache,
  USER_IS_CHILD_CACHE_TTL_MS,
} from './user-child-flag';
import {
  __resetSeatContentFilterLatchesForTests,
  __setSeatContentFilterNegativeCacheInTests,
  clearSeatContentFilterLatch,
  latchSeatContentFilter,
  SEAT_CONTENT_FILTER_NEGATIVE_CACHE_TTL_MS,
  seatContentFilterLatchConsult,
} from '../coding/seat-content-filter';
import { seatBreakerConsult } from '../coding/seat-breaker';
import { buildUserFactsEmbedQueryText, selectRelevantFacts } from '../memory/user-facts.service';

beforeEach(() => {
  jest.clearAllMocks();
  clearUserIsChildCache();
  mockStoreRows.clear();
  __resetSeatContentFilterLatchesForTests();
});

describe('user-child-flag: 30s TTL cache + in-flight coalescing', () => {
  it('coalesces 4 concurrent cold lookups into 1 Prisma read and serves warm turns from cache with 0 DB calls', async () => {
    let resolveQuery!: (v: { isChild: boolean }) => void;
    const findUnique = jest.fn(
      () => new Promise<{ isChild: boolean }>((resolve) => { resolveQuery = resolve; }),
    );
    const fakePrisma = { user: { findUnique } };
    const t0 = 1_700_000_000_000;

    const all4 = Promise.all([
      getUserIsChildCached('user-1', fakePrisma, { now: t0, enableCacheInJest: true }),
      getUserIsChildCached('user-1', fakePrisma, { now: t0, enableCacheInJest: true }),
      getUserIsChildCached('user-1', fakePrisma, { now: t0, enableCacheInJest: true }),
      getUserIsChildCached('user-1', fakePrisma, { now: t0, enableCacheInJest: true }),
    ]);

    expect(findUnique).toHaveBeenCalledTimes(1);
    resolveQuery({ isChild: false });
    expect(await all4).toEqual([false, false, false, false]);

    // Warm turn within 30 s TTL → 0 additional DB queries
    expect(await getUserIsChildCached('user-1', fakePrisma, { now: t0 + 10_000, enableCacheInJest: true })).toBe(false);
    expect(findUnique).toHaveBeenCalledTimes(1);

    // After 30 s TTL expires → queries DB again
    findUnique.mockResolvedValueOnce({ isChild: true });
    expect(await getUserIsChildCached('user-1', fakePrisma, { now: t0 + USER_IS_CHILD_CACHE_TTL_MS, enableCacheInJest: true })).toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('returns null (fail-closed) on DB errors without caching failures, and supports seeding/peeking', async () => {
    const findUnique = jest.fn()
      .mockRejectedValueOnce(new Error('db timeout'))
      .mockResolvedValueOnce({ isChild: false });
    const fakePrisma = { user: { findUnique } };
    const t0 = 1_700_000_000_000;

    expect(await getUserIsChildCached('user-err', fakePrisma, { now: t0, enableCacheInJest: true })).toBeNull();
    // Retry immediately — failure must NOT have been cached
    expect(await getUserIsChildCached('user-err', fakePrisma, { now: t0 + 10, enableCacheInJest: true })).toBe(false);
    expect(findUnique).toHaveBeenCalledTimes(2);

    seedUserIsChildCache('user-seeded', true, { now: t0, enableCacheInJest: true });
    expect(peekUserIsChildCached('user-seeded', { now: t0 + 1_000, enableCacheInJest: true })).toBe(true);
    clearUserIsChildCache();
    expect(peekUserIsChildCached('user-seeded', { now: t0 + 1_000, enableCacheInJest: true })).toBeUndefined();
  });

  it('bypasses cache by default under JEST_WORKER_ID so unit tests mocking Prisma never cross-contaminate', async () => {
    const findUnique = jest.fn()
      .mockResolvedValueOnce({ isChild: true })
      .mockResolvedValueOnce({ isChild: false });
    const fakePrisma = { user: { findUnique } };

    expect(await getUserIsChildCached('same-user', fakePrisma)).toBe(true);
    expect(await getUserIsChildCached('same-user', fakePrisma)).toBe(false);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});

describe('seat-content-filter: 15s negative-miss cache', () => {
  const ROLE = 'chat_orchestrator';
  const CHAT = 'chat-unlatched';
  const SPEC = 'dashscope:deepseek-flash';
  const T0 = 1_700_000_000_000;

  it('caches negative misses for 15 s, re-queries after TTL, and invalidates immediately on latch/clear', async () => {
    __setSeatContentFilterNegativeCacheInTests(true);

    // Cold miss hits storeGet once
    expect(await seatContentFilterLatchConsult(ROLE, CHAT, SPEC, T0)).toBeNull();
    expect(mockStoreGet).toHaveBeenCalledTimes(1);

    // Repeat consult within 15 s hits negative cache (0 storeGet calls)
    expect(await seatContentFilterLatchConsult(ROLE, CHAT, SPEC, T0 + 5_000)).toBeNull();
    expect(mockStoreGet).toHaveBeenCalledTimes(1);

    // After 15 s TTL expires, queries storeGet again
    expect(await seatContentFilterLatchConsult(ROLE, CHAT, SPEC, T0 + SEAT_CONTENT_FILTER_NEGATIVE_CACHE_TTL_MS)).toBeNull();
    expect(mockStoreGet).toHaveBeenCalledTimes(2);

    // Latching clears negative cache immediately
    latchSeatContentFilter(ROLE, CHAT, SPEC, { status: 400, detail: 'data_inspection_failed' }, T0 + 16_000);
    const hit = await seatContentFilterLatchConsult(ROLE, CHAT, SPEC, T0 + 16_500);
    expect(hit).not.toBeNull();
    expect(hit?.status).toBe(400);

    // Clearing invalidates local + negative cache so storeGet is re-consulted cleanly
    clearSeatContentFilterLatch(ROLE, CHAT, SPEC);
    mockStoreRows.clear();
    expect(await seatContentFilterLatchConsult(ROLE, CHAT, SPEC, T0 + 17_000)).toBeNull();
    expect(mockStoreGet).toHaveBeenCalledTimes(3);
  });

  it('never negative-caches storeGet failures (transient DB outage fails open and retries)', async () => {
    __setSeatContentFilterNegativeCacheInTests(true);
    mockStoreGet.mockRejectedValueOnce(new Error('pg transient'));

    expect(await seatContentFilterLatchConsult(ROLE, 'chat-err', SPEC, T0)).toBeNull();
    expect(await seatContentFilterLatchConsult(ROLE, 'chat-err', SPEC, T0 + 100)).toBeNull();
    expect(mockStoreGet).toHaveBeenCalledTimes(2);
  });
});

describe('seat-breaker: role consult returns active hold with parsed HTTP status', () => {
  it('returns active role hold and parsed HTTP status from storeGet', async () => {
    const T0 = 1_700_000_000_000;
    mockStoreGet.mockResolvedValueOnce({
      consecutiveHard: 2,
      trips: 1,
      quarantineUntil: T0 + 60_000,
      lastHardReason: 'HTTP 502',
    });

    const hold = await seatBreakerConsult('chat_orchestrator', 'api-cql:test-model', T0);
    expect(hold).toMatchObject({ until: T0 + 60_000, lastHttpStatus: 502 });
  });
});

describe('user-facts: speculative precomputedEmbedding reuse', () => {
  it('reuses matching precomputedEmbedding without calling embedQueryCoalesced again', async () => {
    const msg = 'What restaurants should I try tonight near Victoria BC?';
    const expectedText = buildUserFactsEmbedQueryText(msg, []);
    mockPrisma.$queryRawUnsafe.mockResolvedValueOnce([
      { key: 'diet', score: 0.72, lastSeenAt: new Date() },
    ]);
    mockRerankTexts.mockResolvedValueOnce([{ index: 0, score: 0.85 }]);

    const res = await selectRelevantFacts(
      'u1',
      { diet: 'pescatarian', hobby: 'woodworking' },
      msg,
      [],
      { precomputedEmbedding: { text: expectedText, promise: Promise.resolve([0.1, 0.2, 0.3]) } },
    );

    expect(res.semantic).toBe(true);
    expect(res.relevant.diet).toBe('pescatarian');
    expect(mockEmbedQueryCoalesced).not.toHaveBeenCalled();
  });

  it('calls embedQueryCoalesced when topicShifted changed embedQueryText away from the speculative text', async () => {
    const shortFollowUp = 'what about the other one?';
    const speculativeWithPrior = buildUserFactsEmbedQueryText(shortFollowUp, ['Earlier topic about cars']);
    const shiftedWithoutPrior = buildUserFactsEmbedQueryText(shortFollowUp, []);
    expect(speculativeWithPrior).not.toBe(shiftedWithoutPrior);

    mockEmbedQueryCoalesced.mockResolvedValueOnce([0.4, 0.5, 0.6]);
    mockPrisma.$queryRawUnsafe.mockResolvedValueOnce([]);

    await selectRelevantFacts(
      'u1',
      { diet: 'pescatarian' },
      shortFollowUp,
      [], // topicShifted cleared recentUserMessages
      { precomputedEmbedding: { text: speculativeWithPrior, promise: Promise.resolve([0.1, 0.2, 0.3]) } },
    );

    expect(mockEmbedQueryCoalesced).toHaveBeenCalledTimes(1);
    expect(mockEmbedQueryCoalesced).toHaveBeenCalledWith(shiftedWithoutPrior, 'dashscope', expect.any(Object));
  });
});

describe('chat-agent: skipCheckerPoolResolve preserves checker pool for supervisor deep_research / council turns', () => {
  it('resolves checkerCandidates on supervisor deep_research and council turns while skipping plain supervisor/machine/quickLane/ghost turns', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src: string = fs.readFileSync(
      path.join(__dirname, '..', 'chat-agent', 'chat-agent.service.ts'),
      'utf8',
    );
    const match = src.match(/const skipCheckerPoolResolve\s*=\s*([^;]+);/);
    expect(match).not.toBeNull();
    const expr = match![1];

    const evalSkip = (vars: {
      ghostSingleModel: boolean;
      isCouncilMode: boolean;
      isDeepResearchMode: boolean;
      legacyVerifyEscalation: boolean;
      isSupervisorChat: boolean;
      runIsMachineTriggered: boolean;
      quickLaneModel: string | null;
    }) =>
      new Function(
        'ghostSingleModel',
        'isCouncilMode',
        'isDeepResearchMode',
        'legacyVerifyEscalation',
        'isSupervisorChat',
        'runIsMachineTriggered',
        'quickLaneModel',
        `return Boolean(${expr});`,
      )(
        vars.ghostSingleModel,
        vars.isCouncilMode,
        vars.isDeepResearchMode,
        vars.legacyVerifyEscalation,
        vars.isSupervisorChat,
        vars.runIsMachineTriggered,
        vars.quickLaneModel,
      );

    // Supervisor in deep_research (e.g. SUPERVISOR_AUTO_RESEARCH_ENABLED=1) MUST resolve checkerCandidates
    expect(
      evalSkip({
        ghostSingleModel: false,
        isCouncilMode: false,
        isDeepResearchMode: true,
        legacyVerifyEscalation: false,
        isSupervisorChat: true,
        runIsMachineTriggered: true,
        quickLaneModel: null,
      }),
    ).toBe(false);

    // Supervisor in council mode MUST resolve checkerCandidates
    expect(
      evalSkip({
        ghostSingleModel: false,
        isCouncilMode: true,
        isDeepResearchMode: false,
        legacyVerifyEscalation: false,
        isSupervisorChat: true,
        runIsMachineTriggered: false,
        quickLaneModel: null,
      }),
    ).toBe(false);

    // Plain supervisor turn skips checker pool resolution
    expect(
      evalSkip({
        ghostSingleModel: false,
        isCouncilMode: false,
        isDeepResearchMode: false,
        legacyVerifyEscalation: false,
        isSupervisorChat: true,
        runIsMachineTriggered: false,
        quickLaneModel: null,
      }),
    ).toBe(true);

    // Ghost mode always skips even in deep_research
    expect(
      evalSkip({
        ghostSingleModel: true,
        isCouncilMode: false,
        isDeepResearchMode: true,
        legacyVerifyEscalation: false,
        isSupervisorChat: false,
        runIsMachineTriggered: false,
        quickLaneModel: null,
      }),
    ).toBe(true);

    // Plain interactive human turn resolves checkerCandidates
    expect(
      evalSkip({
        ghostSingleModel: false,
        isCouncilMode: false,
        isDeepResearchMode: false,
        legacyVerifyEscalation: false,
        isSupervisorChat: false,
        runIsMachineTriggered: false,
        quickLaneModel: null,
      }),
    ).toBe(false);
  });
});
