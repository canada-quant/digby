/**
 * Wave-12 P1 Regression Suite — Core Memory, Context Store, & LangGraph Hardening.
 */

const mockPrisma: any = {
  contextStoreEntry: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    upsert: jest.fn(),
    create: jest.fn(),
    deleteMany: jest.fn(),
  },
  crossModelProject: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
  },
  projectDocument: {
    findMany: jest.fn(),
  },
};

const mockRedis: any = {
  isReady: true,
  del: jest.fn(),
};

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: mockPrisma,
}));

jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: mockRedis,
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { storeGet, storeListNamespace, storePut } from './context-store';
import { applyStateOps, type OpsSpec } from './state-ops';
import { parseModelJson, repairModelJson, salvageTruncatedJson } from './model-json';
import { classifyTurnMemorySignals } from './neural-memory-gate';
import {
  getUserWritingStyle,
  invalidateWritingStyleCacheForUser,
  saveUserWritingStyle,
} from './writing-style-calibration';
import {
  __clearMemoryTocCacheForTests,
  buildMemoryTocBlock,
  invalidateMemoryTocCacheForUser,
} from './memory-toc.service';
import { patchStudioLearning } from './memory-studio.service';
import { guardThreadSummaryGrounding } from '../langgraph/thread-grounding';
import {
  maskIp,
  normalizeIp,
  parseCanvasTags,
  parseFollowUps,
  sameIpSession,
} from '../langgraph/pipeline-utils';
import { invalidateIntegrationStatusCache } from '../langgraph/integration-status-cache';

const TEST_SPEC: OpsSpec = {
  lists: {
    todos: { cap: 10, itemCap: 120, idPrefix: 'T' },
  },
  maps: {
    decisions: { cap: 10, keyCap: 40, valueCap: 120, idPrefix: 'D' },
    kv: { cap: 10, keyCap: 40, valueCap: 120, idPrefix: 'K' },
  },
};

describe('Wave-12 P1 — Memory, Context Store & LangGraph Hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __clearMemoryTocCacheForTests();
    invalidateWritingStyleCacheForUser('u-style-1');
    mockRedis.isReady = true;
    mockRedis.del.mockResolvedValue(1);
  });

  describe('state-ops prototype pollution & ordering', () => {
    it('blocks __proto__, constructor, and prototype keys in lists and maps without crashing', () => {
      const base = { todos: [] as string[], decisions: {} as Record<string, string>, kv: {} as Record<string, string> };
      const res = applyStateOps(
        base,
        {
          add: {
            __proto__: ['polluted'],
            constructor: ['bad'],
            todos: [42 as unknown as string],
          },
          put: {
            __proto__: { isAdmin: 'true' },
            decisions: {
              __proto__: 'bad',
              constructor: 'bad',
              prototype: 'bad',
              db: 'postgres',
            },
          },
        },
        TEST_SPEC,
      );
      expect(({} as any).isAdmin).toBeUndefined();
      expect(({} as any).polluted).toBeUndefined();
      expect(res.state.decisions.db).toBe('postgres');
      expect(Object.prototype.hasOwnProperty.call(res.state.decisions, 'constructor')).toBe(false);
      expect(res.state.todos).toEqual(['42']);
      expect(res.counts.added).toBe(1);
      expect(res.counts.put).toBe(1);
    });

    it('refreshes key order on put overwrite and counts empty map update as removed', () => {
      const base = { todos: [] as string[], decisions: {} as Record<string, string>, kv: {} as Record<string, string> };
      const s1 = applyStateOps(base, { put: { kv: { first: '1', second: '2' } } }, TEST_SPEC);
      const s2 = applyStateOps(s1.state, { put: { kv: { first: '1-updated' } } }, TEST_SPEC);
      expect(Object.keys(s2.state.kv)).toEqual(['second', 'first']);
      const s3 = applyStateOps(s2.state, { update: { K1: '' } }, TEST_SPEC);
      expect(s3.counts.removed).toBe(1);
      expect(s3.state.kv.second).toBeUndefined();
    });
  });

  describe('model-json fenced strings & salvage guards', () => {
    it('preserves fenced code blocks embedded inside valid JSON string values', () => {
      const raw = JSON.stringify({
        summary: 'Use this snippet:\n```ts\nconst x = 1;\n```\nDone.',
      });
      const parsed = parseModelJson<{ summary: string }>(raw);
      expect(parsed?.summary).toContain('```ts');
      expect(parsed?.summary).toContain('const x = 1;');
    });

    it('rejects empty salvaged shells in Step 1 and repairs odd trailing backslashes safely', () => {
      expect(salvageTruncatedJson('{}')).toBeNull();
      const repaired = repairModelJson('{"note":"trailing\\\\\\"');
      expect(typeof repaired).toBe('string');
      expect(repaired.length).toBeGreaterThan(0);
    });
  });

  describe('neural-memory-gate strict numeric coercion', () => {
    it('does not treat null/non-numeric rerank scores as 0 topic shift', async () => {
      const res = await classifyTurnMemorySignals(
        {
          currentMessage: 'Continue with the deployment plan',
          priorExchange: 'User: Let us deploy the service',
        },
        {
          decide: async () => null,
          rerank: async () => [{ index: 0, score: null as unknown as number }],
        },
      );
      expect(res).toBeNull();
    });

    it('rejects out-of-range decision-gate noul scores (>1 or <0)', async () => {
      const res = await classifyTurnMemorySignals(
        {
          currentMessage: 'Continue with the deployment plan',
          priorExchange: 'User: Let us deploy the service',
        },
        {
          decide: async () => ({
            answers: {
              unrelated_new_topic: { type: 'noul', noul: 1.5 },
              needs_user_location: { type: 'noul', noul: -0.2 },
            },
          }),
          rerank: async () => [],
        },
      );
      expect(res).toBeNull();
    });
  });

  describe('context-store TTL & PG-unsafe guards', () => {
    it('clears stale expiresAt on storePut without TTL and short-circuits NUL storeGet', async () => {
      mockPrisma.contextStoreEntry.upsert.mockResolvedValue({});
      await storePut(['user', 'u1'], 'k1', { text: 'hello\u0000world' });
      const call = mockPrisma.contextStoreEntry.upsert.mock.calls[0][0];
      expect(call.update.expiresAt).toBeNull();
      expect(call.create.value.text).toBe('helloworld');

      const nulHit = await storeGet(['user', 'u1'], 'bad\u0000key');
      expect(nulHit).toBeNull();
      expect(mockPrisma.contextStoreEntry.findUnique).not.toHaveBeenCalled();
    });

    it('pushes expiresAt filter into SQL in storeListNamespace', async () => {
      mockPrisma.contextStoreEntry.findMany.mockResolvedValue([]);
      await storeListNamespace(['user', 'u1'], { limit: 10 });
      const where = mockPrisma.contextStoreEntry.findMany.mock.calls[0][0].where;
      expect(where.OR).toEqual(
        expect.arrayContaining([
          { expiresAt: null },
          expect.objectContaining({ expiresAt: expect.objectContaining({ gt: expect.any(Date) }) }),
        ]),
      );
    });
  });

  describe('writing-style-calibration read-error preservation', () => {
    it('propagates DB read errors in saveUserWritingStyle without wiping existing style or leaking unhandledRejection', async () => {
      mockPrisma.contextStoreEntry.findUnique.mockRejectedValueOnce(new Error('DB temporarily down'));
      await expect(saveUserWritingStyle('u-style-1', { tone: 'direct' })).rejects.toThrow('DB temporarily down');
      expect(mockPrisma.contextStoreEntry.upsert).not.toHaveBeenCalled();
    });

    it('does not cache an empty profile when getUserWritingStyle hits a transient DB error', async () => {
      mockPrisma.contextStoreEntry.findUnique
        .mockRejectedValueOnce(new Error('DB blip'))
        .mockResolvedValueOnce({
          value: {
            tone: 'direct',
            signOff: '',
            conciseness: 'concise',
            customNotes: '',
            learnedSignals: [],
            updatedAt: new Date().toISOString(),
          },
          expiresAt: null,
        });
      const fallback = await getUserWritingStyle('u-style-1');
      expect(fallback.tone).toBeNull();
      const recovered = await getUserWritingStyle('u-style-1');
      expect(recovered.tone).toBe('direct');
    });
  });

  describe('memory-studio scope isolation & TOC epoch fence', () => {
    it('does not widen scopeType=project without scopeId into user scope', async () => {
      mockPrisma.crossModelProject.findMany.mockResolvedValue([]);
      await expect(
        patchStudioLearning('u1', 'learn-1', {
          scopeType: 'project',
          status: 'active',
        }),
      ).rejects.toThrow('Learning not found');
      // Must NOT have touched the user procedural-learning namespace.
      expect(mockPrisma.contextStoreEntry.findUnique).not.toHaveBeenCalled();
    });

    it('does not re-poison TOC cache when invalidated mid-flight', async () => {
      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      mockPrisma.crossModelProject.findMany
        .mockImplementationOnce(async () => {
          await gate;
          return [{ id: 'p-1', name: 'Old Project' }];
        })
        .mockResolvedValue([{ id: 'p-1', name: 'New Project' }]);
      mockPrisma.contextStoreEntry.findMany.mockResolvedValue([]);
      mockPrisma.projectDocument.findMany.mockResolvedValue([]);

      const inFlight = buildMemoryTocBlock({ userId: 'u-toc-1', projectId: null });
      invalidateMemoryTocCacheForUser('u-toc-1');
      releaseFirst();
      await inFlight;

      // Second call must NOT read stale cached block (it must re-query crossModelProject.findMany).
      await buildMemoryTocBlock({ userId: 'u-toc-1', projectId: null });
      expect(mockPrisma.crossModelProject.findMany.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('langgraph thread-grounding, pipeline-utils, integration-status-cache', () => {
    it('avoids false path positives on dates and slash-pairs in thread-grounding', () => {
      const res = guardThreadSummaryGrounding(
        'Planned review on 12/05/2026 for CI/CD/deploy pipeline.\nSecond line stays intact.',
        ['User asked about review schedule for the deployment pipeline.'],
      );
      expect(res.strippedSentences).toHaveLength(0);
      expect(res.text).toContain('12/05/2026');
      expect(res.text).toContain('Second line stays intact.');
    });

    it('canonicalizes RFC 4291 IPv6 for sameIpSession & maskIp and rejects invalid IPv4', () => {
      expect(sameIpSession('2001:db8::1', '2001:0db8:0000:0000::abcd')).toBe(true);
      expect(sameIpSession('2001:db8:0:1::1', '2001:db8:0:2::1')).toBe(false);
      expect(maskIp('2001:db8::1234:5678')).toBe('2001:db8:0:0:x');
      expect(normalizeIp('::FFFF:192.0.2.1%eth0')).toBe('192.0.2.1');
      expect(sameIpSession('999.1.1.1', '999.1.1.2')).toBe(false);
      expect(maskIp('999.1.1.1')).toBe('unknown');
    });

    it('parses bare [CANVAS] blocks alongside attributed [CANVAS:...] comma-bearing titles and preserves leading years in follow-ups', () => {
      const c = parseCanvasTags(
        '[CANVAS]\n# Hello\nBody content here[/CANVAS]\n[CANVAS:type=document, title=Q1, Q2 Plan]\nDetails here\n[/CANVAS]',
      );
      expect(c.canvases).toHaveLength(2);
      expect(c.canvases[0].title).toBe('Q1, Q2 Plan');
      expect(c.canvases[1].title).toBe('Hello');
      const fu = parseFollowUps('Answer\n[FOLLOWUPS]\n- 2026 roadmap priorities?\n[/FOLLOWUPS]');
      expect(fu.followUps[0]).toContain('2026 roadmap');
    });

    it('skips redis.del when offline and never hangs on blank userId', async () => {
      await invalidateIntegrationStatusCache('   ');
      expect(mockRedis.del).not.toHaveBeenCalled();

      mockRedis.isReady = false;
      await invalidateIntegrationStatusCache('user-123');
      expect(mockRedis.del).not.toHaveBeenCalled();
    });
  });
});
