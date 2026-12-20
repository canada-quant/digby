/**
 * Wave 3 — Async & DB-backed Continuity Pins
 *
 * Covers:
 *  - `syncUserFactRows`: mid-sync write sets `rerunNeeded` and reconciles on completion
 *  - `getUserMemoryBlock`: injects `[BANNED TOPICS — NEVER MENTION THESE]` even when
 *    0 positive facts clear relevance gating
 *  - `dreamUserMemory`: transient LLM failure preserves prior `__dream` (retries next tick)
 *    and merges brand-new concurrent facts added while LLM consolidation was in flight
 *  - `expireIdleContextStates`: clears stale `currentFocus` / `recentTopics` on users
 *    idle > 14 days even when flat facts did not change since their last dream
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockUserMemoryFindUnique: jest.Mock = jest.fn();
const mockUserMemoryFindMany: jest.Mock = jest.fn();
const mockUserMemoryUpdate: jest.Mock = jest.fn(async () => ({}));
const mockFactRowFindMany: jest.Mock = jest.fn(async () => []);
const mockFactRowUpsert: jest.Mock = jest.fn(async () => ({}));
const mockFactRowDeleteMany: jest.Mock = jest.fn(async () => ({ count: 0 }));

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    userMemory: {
      findUnique: (...a: any[]) => mockUserMemoryFindUnique(...a),
      findMany: (...a: any[]) => mockUserMemoryFindMany(...a),
      update: (...a: any[]) => mockUserMemoryUpdate(...a),
    },
    userMemoryFact: {
      findMany: (...a: any[]) => mockFactRowFindMany(...a),
      upsert: (...a: any[]) => mockFactRowUpsert(...a),
      deleteMany: (...a: any[]) => mockFactRowDeleteMany(...a),
    },
    userMemoryFactVersion: {
      findMany: jest.fn(async () => []),
      create: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 0 })),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    $executeRaw: jest.fn(async () => 0),
    $queryRaw: jest.fn(async () => []),
  },
}));

jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), get: jest.fn(async () => null) },
}));

const mockUtilityChat = jest.fn();
jest.mock('../../../utils/utility-llm', () => ({
  utilityChat: (...a: any[]) => mockUtilityChat(...a),
}));

const mockStoreGet: jest.Mock = jest.fn();
const mockStorePut: jest.Mock = jest.fn(async () => undefined);
jest.mock('./context-store', () => ({
  storeGet: (...a: any[]) => mockStoreGet(...a),
  storePut: (...a: any[]) => mockStorePut(...a),
}));

jest.mock('../rag.service', () => ({
  embedTexts: jest.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3])),
  isEmbeddingConfigured: jest.fn(() => false),
}));

jest.mock('../../digby/coding/coding-memory.service', () => ({
  dreamCodingProjects: jest.fn(async () => 0),
}));

jest.mock('./knowledge-graph.service', () => ({
  purgeRejectedGraphEntities: jest.fn(async () => 0),
}));

jest.mock('./memory-audit', () => ({
  recordMemoryMutation: jest.fn(),
  recordExtractionOutcome: jest.fn(),
  extractionDetailOf: (raw: unknown) => String(raw ?? '').slice(0, 120),
  parseModelJson: jest.requireActual('./model-json').parseModelJson,
  countVisibleFacts: (facts: Record<string, unknown>) =>
    Object.keys(facts || {}).filter((k) => !k.startsWith('__')).length,
}));

import { syncUserFactRows } from './user-facts.service';
import contextService from '../context.service';
import { dreamUserMemory, expireIdleContextStates } from '../memory-maintenance.service';

beforeEach(() => {
  jest.clearAllMocks();
  mockStoreGet.mockResolvedValue(null);
});

describe('Wave 3: syncUserFactRows rerunNeeded coalescing', () => {
  it('re-runs once after completion when a concurrent sync request arrives mid-flight', async () => {
    let resolveFirst!: (val: any) => void;
    let calls = 0;
    mockUserMemoryFindUnique.mockImplementation(() => {
      calls++;
      if (calls === 1) {
        return new Promise((res) => { resolveFirst = res; });
      }
      return Promise.resolve({ facts: { name: 'Breanne', city: 'Victoria' } });
    });

    const p1 = syncUserFactRows('u-sync-1');
    const p2 = syncUserFactRows('u-sync-1'); // arrives while p1 is still in flight (sets rerunNeeded)
    expect(p2).toBe(p1);

    resolveFirst({ facts: { name: 'Breanne' } });
    await p1;
    // Allow the finally-scheduled follow-up syncUserFactRows to finish
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));

    // Must have reconciled a second time for the concurrent write
    expect(calls).toBe(2);
  });
});

describe('Wave 3: getUserMemoryBlock always enforces __rejections even with 0 positive facts', () => {
  it('injects [BANNED TOPICS] block when all positive facts are filtered out or absent', async () => {
    mockUserMemoryFindUnique.mockResolvedValue({
      facts: {
        __rejections: ['Kids in the Spotlight', 'joint health'],
        favorite_surf_spot: 'Tofino',
      },
    });
    const block = await contextService.getUserMemoryBlock('u-ban-1', 'Help me draft an email to our wholesale buyer');
    expect(block).toContain('[BANNED TOPICS — NEVER MENTION THESE]');
    expect(block).toContain('Kids in the Spotlight');
    expect(block).toContain('joint health');
  });
});

describe('Wave 3: dreamUserMemory resilience, concurrent writes, and idle expiry', () => {
  it('does NOT stamp a fresh __dream.lastRunAt on transient LLM failure and preserves concurrent additions', async () => {
    const prevRun = '2026-11-01T00:00:00.000Z';
    const initialFacts = {
      name: 'Ada',
      city: 'Oak Bay',
      role: 'Engineer',
      hobby: 'Sailing',
      __dream: { lastRunAt: prevRun, lastRemovedCount: 0 },
    };
    // Simulate a concurrent turn adding `pet` while the LLM call was failing
    mockUserMemoryFindUnique.mockResolvedValue({
      facts: { ...initialFacts, pet: 'Golden retriever named Sunny' },
    });
    mockUtilityChat.mockRejectedValue(new Error('HTTP 503 overloaded'));

    await dreamUserMemory('u-dream-1', initialFacts, new Date('2026-11-10T00:00:00.000Z'));

    expect(mockUserMemoryUpdate).toHaveBeenCalledTimes(1);
    const saved = (mockUserMemoryUpdate.mock.calls[0] as any)[0].data.facts;
    // Prior __dream preserved (NOT stamped to now!) so next hourly tick retries
    expect(saved.__dream.lastRunAt).toBe(prevRun);
    // Concurrent fact added during LLM pass is preserved
    expect(saved.pet).toBe('Golden retriever named Sunny');
    expect(saved.name).toBe('Ada');
  });

  it('word-boundary rejection scrub keeps "question" when "quest" is rejected', async () => {
    const initialFacts = {
      name: 'Toby',
      interview_question: 'Prefers direct product questions',
      side_quest: 'Completed Zelda side quest',
      __rejections: ['quest'],
    };
    mockUserMemoryFindUnique.mockResolvedValue({ facts: initialFacts });
    mockUtilityChat.mockResolvedValue('{}');

    await dreamUserMemory('u-dream-2', initialFacts, new Date('2026-11-10T00:00:00.000Z'));

    const saved = (mockUserMemoryUpdate.mock.calls[0] as any)[0].data.facts;
    expect(saved.interview_question).toBe('Prefers direct product questions');
    expect(saved.side_quest).toBeUndefined();
  });

  it('expireIdleContextStates clears stale currentFocus/recentTopics for users idle > 14 days', async () => {
    const now = new Date('2026-12-03T12:00:00Z').getTime();
    const twentyDaysAgo = new Date(now - 20 * 86_400_000);
    const twoDaysAgo = new Date(now - 2 * 86_400_000);
    mockUserMemoryFindMany.mockResolvedValue([
      { userId: 'u-idle', facts: { name: 'Idle' }, updatedAt: twentyDaysAgo },
      { userId: 'u-active', facts: { name: 'Active' }, updatedAt: twoDaysAgo },
    ]);
    mockStoreGet.mockImplementation(async (ns: string[]) => {
      if (ns[0] === 'u-idle') {
        return {
          summary: 'Product designer',
          preferences: 'Concise',
          communicationStyle: 'Direct',
          currentFocus: 'Preparing for November launch',
          recentTopics: ['November launch'],
          lastUpdated: twentyDaysAgo.toISOString(),
        };
      }
      return {
        summary: 'Active user',
        preferences: '',
        communicationStyle: '',
        currentFocus: 'Current active sprint',
        recentTopics: ['sprint'],
        lastUpdated: twoDaysAgo.toISOString(),
      };
    });

    const cleared = await expireIdleContextStates(now);
    expect(cleared).toBe(1);
    expect(mockStorePut).toHaveBeenCalledTimes(1);
    expect(mockStorePut).toHaveBeenCalledWith(
      ['u-idle', 'memory'],
      'contextState',
      expect.objectContaining({
        summary: 'Product designer',
        currentFocus: '',
        recentTopics: [],
      }),
    );
  });
});
