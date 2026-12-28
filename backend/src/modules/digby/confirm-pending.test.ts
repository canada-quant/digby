/**
 * First-class confirmation UX — confirm:pending presence keys.
 * publish writes ONE JSON key per chat (TTL'd backstop), clear deletes it, and
 * readConfirmPendingForChats batch-reads the fleet with ONE MGET (malformed and
 * missing entries skipped). Redis is mocked with the in-memory stand-in (the
 * question-registry test pattern) so config/env never loads.
 */

const mockStore = new Map<string, string>();

jest.mock('../../config/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(async (k: string, v: string, opts?: { NX?: boolean; EX?: number }) => {
      if (opts?.NX && mockStore.has(k)) return null;
      mockStore.set(k, v);
      return 'OK';
    }),
    get: jest.fn(async (k: string) => mockStore.get(k) ?? null),
    del: jest.fn(async (k: string) => { mockStore.delete(k); return 1; }),
    mGet: jest.fn(async (keys: string[]) => keys.map(k => mockStore.get(k) ?? null)),
  },
}));

import redisClient from '../../config/redis';
import {
  publishConfirmPending,
  clearConfirmPending,
  readConfirmPendingForChats,
  claimQuestionResolution,
  releaseQuestionResolutionClaim,
  resetLocalQuestionClaimsForTests,
} from './confirm-pending';

const KEY = (chatId: string) => `confirm:pending:${chatId}`;

beforeEach(() => {
  mockStore.clear();
  resetLocalQuestionClaimsForTests();
  jest.clearAllMocks();
});

describe('publishConfirmPending / clearConfirmPending', () => {
  it('publishes the JSON entry under confirm:pending:{chatId} with the TTL backstop', async () => {
    await publishConfirmPending('c1', { kind: 'question', id: 'q-1', question: 'Proceed?', options: ['yes', 'no'], ts: 123 });
    const raw = mockStore.get(KEY('c1'));
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!)).toEqual({ kind: 'question', id: 'q-1', question: 'Proceed?', options: ['yes', 'no'], ts: 123 });
    expect(redisClient.set).toHaveBeenCalledWith(KEY('c1'), expect.any(String), { EX: 3960 });
  });

  it('clear deletes the key', async () => {
    await publishConfirmPending('c1', { kind: 'approval', id: 'a-1', question: 'Allow delete_chat?', options: ['allow', 'always', 'deny'], tool: 'delete_chat', ts: 1 });
    await clearConfirmPending('c1');
    expect(mockStore.has(KEY('c1'))).toBe(false);
  });

  it('a Redis hiccup degrades to a no-op (never throws)', async () => {
    (redisClient.set as jest.Mock).mockRejectedValueOnce(new Error('redis down'));
    await expect(publishConfirmPending('c1', { kind: 'question', id: 'q', question: '?', options: [], ts: 0 })).resolves.toBeUndefined();
    (redisClient.del as jest.Mock).mockRejectedValueOnce(new Error('redis down'));
    await expect(clearConfirmPending('c1')).resolves.toBeUndefined();
  });
});

describe('readConfirmPendingForChats', () => {
  it('batch-reads the fleet with ONE MGET and returns chatId → entry', async () => {
    await publishConfirmPending('c1', { kind: 'question', id: 'q-1', question: 'Which env?', options: ['staging', 'prod'], ts: 10 });
    await publishConfirmPending('c3', { kind: 'approval', id: 'a-9', question: 'Allow run_command: rm -rf build?', options: ['allow', 'always', 'deny'], tool: 'run_command', ts: 20 });

    const out = await readConfirmPendingForChats(['c1', 'c2', 'c3']);
    expect(redisClient.mGet).toHaveBeenCalledTimes(1);
    expect(out.size).toBe(2);
    expect(out.get('c1')).toEqual({ kind: 'question', id: 'q-1', question: 'Which env?', options: ['staging', 'prod'], ts: 10 });
    expect(out.get('c3')).toEqual({ kind: 'approval', id: 'a-9', question: 'Allow run_command: rm -rf build?', options: ['allow', 'always', 'deny'], tool: 'run_command', ts: 20 });
    expect(out.has('c2')).toBe(false); // no key → no entry
  });

  it('round-trips the question expiresAt deadline (omitted when absent/invalid)', async () => {
    await publishConfirmPending('c1', { kind: 'question', id: 'q-1', question: 'Proceed?', options: ['yes'], ts: 10, expiresAt: 10 + 3_600_000 });
    await publishConfirmPending('c2', { kind: 'approval', id: 'a-1', question: 'Allow?', options: ['allow'], ts: 20 });
    const out = await readConfirmPendingForChats(['c1', 'c2']);
    expect(out.get('c1')?.expiresAt).toBe(10 + 3_600_000);
    expect(out.get('c2')).not.toHaveProperty('expiresAt'); // approvals carry no answer deadline
  });

  it('skips malformed entries and non-string values instead of failing the poll', async () => {
    mockStore.set(KEY('bad-json'), '{not json');
    mockStore.set(KEY('bad-shape'), JSON.stringify({ kind: 'other', id: 1 }));
    await publishConfirmPending('good', { kind: 'question', id: 'q-2', question: 'OK?', options: [], ts: 5 });
    const out = await readConfirmPendingForChats(['bad-json', 'bad-shape', 'good']);
    expect(out.size).toBe(1);
    expect(out.get('good')?.id).toBe('q-2');
  });

  it('an empty chat list short-circuits without touching Redis', async () => {
    const out = await readConfirmPendingForChats([]);
    expect(out.size).toBe(0);
    expect(redisClient.mGet).not.toHaveBeenCalled();
  });

  it('a Redis hiccup degrades to "nothing pending"', async () => {
    (redisClient.mGet as jest.Mock).mockRejectedValueOnce(new Error('redis down'));
    const out = await readConfirmPendingForChats(['c1']);
    expect(out.size).toBe(0);
  });

  it('round-trips structured optionDetails, multiSelect, and batched questions[] for reload durability', async () => {
    const questions = [
      {
        id: 'audience',
        header: 'Audience',
        question: 'Who is the event poster aimed at?',
        labels: ['Developers (Recommended)', 'Executives'],
        details: [
          { label: 'Developers (Recommended)', description: 'Technical launch showcase', recommended: true },
          { label: 'Executives', description: 'Boardroom overview' },
        ],
        multiSelect: false,
        recommendedIndex: 0,
      },
      {
        id: 'formats',
        header: 'Formats',
        question: 'Which outputs do you want?',
        labels: ['Print PDF', 'Square social'],
        details: [{ label: 'Print PDF' }, { label: 'Square social' }],
        multiSelect: true,
      },
    ];
    await publishConfirmPending('c-batch', {
      kind: 'question',
      id: 'q-batch',
      question: 'Audience: Who is the event poster aimed at?',
      options: [],
      optionDetails: questions[0].details,
      multiSelect: true,
      questions,
      ts: 100,
      expiresAt: 999999,
    });
    const out = await readConfirmPendingForChats(['c-batch']);
    const entry = out.get('c-batch');
    expect(entry?.questions).toHaveLength(2);
    expect(entry?.questions?.[0].header).toBe('Audience');
    expect(entry?.questions?.[0].recommendedIndex).toBe(0);
    expect(entry?.questions?.[0].details?.[0].recommended).toBe(true);
    expect(entry?.questions?.[1].multiSelect).toBe(true);
    expect(entry?.optionDetails?.[0].recommended).toBe(true);
    expect(entry?.multiSelect).toBe(true);
  });

  it('clamps oversized question/label/description strings, caps options[] & questions[], and drops out-of-bounds recommendedIndex', async () => {
    const hugeQ = 'Q'.repeat(6000);
    const hugeLabel = 'L'.repeat(900);
    const hugeDesc = 'D'.repeat(900);
    const tooManyOptions = Array.from({ length: 20 }, (_, i) => (i === 0 ? hugeLabel : `opt-${i}`));
    const tooManyQuestions = Array.from({ length: 8 }, (_, i) => ({
      id: `q${i + 1}`,
      question: i === 0 ? hugeQ : `Question ${i + 1}?`,
      labels: [hugeLabel, 'Second'],
      details: [{ label: hugeLabel, description: hugeDesc, recommended: true }, { label: 'Second' }],
      recommendedIndex: i === 0 ? 99 : i === 1 ? -1 : i === 2 ? 1.5 : 1,
    }));
    mockStore.set(
      KEY('c-bounds'),
      JSON.stringify({
        kind: 'question',
        id: 'q-bounds',
        question: hugeQ,
        options: tooManyOptions,
        optionDetails: [{ label: hugeLabel, description: hugeDesc, recommended: true }],
        questions: tooManyQuestions,
        ts: 42,
      }),
    );
    const out = await readConfirmPendingForChats(['c-bounds']);
    const entry = out.get('c-bounds')!;
    expect(entry.question.length).toBe(4000);
    expect(entry.options).toHaveLength(12);
    expect(entry.options[0].length).toBe(500);
    expect(entry.optionDetails?.[0].label.length).toBe(500);
    expect(entry.optionDetails?.[0].description?.length).toBe(500);
    expect(entry.questions).toHaveLength(5);
    expect(entry.questions?.[0].question.length).toBe(4000);
    expect(entry.questions?.[0].labels[0].length).toBe(500);
    expect(entry.questions?.[0].details?.[0].description?.length).toBe(500);
    expect(entry.questions?.[0]).not.toHaveProperty('recommendedIndex');
    expect(entry.questions?.[1]).not.toHaveProperty('recommendedIndex');
    expect(entry.questions?.[2]).not.toHaveProperty('recommendedIndex');
    expect(entry.questions?.[3].recommendedIndex).toBe(1);
  });
});

describe('Wave 9A P0 #3 — claimQuestionResolution atomic one-shot claim', () => {
  it('wins exactly once via Redis SET NX EX 3600 and rejects concurrent/second callers', async () => {
    const [a, b, c] = await Promise.all([
      claimQuestionResolution('q-race-1'),
      claimQuestionResolution('q-race-1'),
      claimQuestionResolution('q-race-1'),
    ]);
    expect([a, b, c].filter(Boolean)).toHaveLength(1);
    expect(redisClient.set).toHaveBeenCalledWith('coding:question:claimed:q-race-1', '1', { NX: true, EX: 3600 });
  });

  it('falls back to in-memory one-shot Set when Redis is unavailable or throws', async () => {
    (redisClient.set as jest.Mock).mockRejectedValue(new Error('redis down'));
    try {
      await expect(claimQuestionResolution('q-fallback-1')).resolves.toBe(true);
      await expect(claimQuestionResolution('q-fallback-1')).resolves.toBe(false);
    } finally {
      (redisClient.set as jest.Mock).mockImplementation(async (k: string, v: string, opts?: { NX?: boolean }) => {
        if (opts?.NX && mockStore.has(k)) return null;
        mockStore.set(k, v);
        return 'OK';
      });
    }
  });

  it('releaseQuestionResolutionClaim clears both Redis and in-memory claim locks so a retry after failure can win', async () => {
    await expect(claimQuestionResolution('q-retry-1')).resolves.toBe(true);
    await expect(claimQuestionResolution('q-retry-1')).resolves.toBe(false);
    await releaseQuestionResolutionClaim('q-retry-1');
    await expect(claimQuestionResolution('q-retry-1')).resolves.toBe(true);

    // Also releases the in-memory fallback when Redis is unavailable
    (redisClient.set as jest.Mock).mockRejectedValue(new Error('redis down'));
    try {
      await expect(claimQuestionResolution('q-retry-mem')).resolves.toBe(true);
      await expect(claimQuestionResolution('q-retry-mem')).resolves.toBe(false);
      await releaseQuestionResolutionClaim('q-retry-mem');
      await expect(claimQuestionResolution('q-retry-mem')).resolves.toBe(true);
    } finally {
      (redisClient.set as jest.Mock).mockImplementation(async (k: string, v: string, opts?: { NX?: boolean }) => {
        if (opts?.NX && mockStore.has(k)) return null;
        mockStore.set(k, v);
        return 'OK';
      });
    }
  });
});
