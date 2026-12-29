/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchMemory, type DigbyApiClient, type StudioProceduralLearning } from '@digby/api';
import { filterVisibleMemoryFacts, groupStudioLearnings, shortMemoryDate } from './memory-studio';

test('filters hidden __ and profile bookkeeping keys while sorting visible facts', () => {
  const out = filterVisibleMemoryFacts({
    __rejections: '["foo"]',
    __dream: '2026-12-01',
    __contextState: 'x',
    persona: 'default',
    persona_label: 'Default',
    role: 'Architect',
    location: 'Victoria, BC',
  });
  assert.deepEqual(out, [
    ['location', 'Victoria, BC'],
    ['role', 'Architect'],
  ]);
});

test('groups procedural learnings into proposed, active, and archived buckets', () => {
  const base: Omit<StudioProceduralLearning, 'id' | 'status' | 'rawStatus'> = {
    scopeType: 'user',
    scopeId: 'u1',
    scopeName: null,
    key: 'k',
    trigger: 'briefs',
    rule: 'Use CAD currency',
    confidence: 0.9,
    source: 'user',
    hitCount: 0,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    reviewedAt: null,
  };
  const grouped = groupStudioLearnings([
    { ...base, id: '1', status: 'proposed', rawStatus: 'proposed' },
    { ...base, id: '2', status: 'active', rawStatus: 'approved' },
    { ...base, id: '3', status: 'archived', rawStatus: 'rejected' },
  ]);
  assert.deepEqual(grouped.proposed.map((x) => x.id), ['1']);
  assert.deepEqual(grouped.active.map((x) => x.id), ['2']);
  assert.deepEqual(grouped.archived.map((x) => x.id), ['3']);
});

test('formats short ISO dates safely', () => {
  assert.equal(shortMemoryDate('2026-12-20T18:30:00.000Z'), '2026-12-20');
  assert.equal(shortMemoryDate(null), '');
});

test('fetchMemory calls all Memory Studio endpoints with proper paths and methods', async () => {
  const calls: Array<{ path: string; opts?: unknown }> = [];
  const client = {
    request: async (path: string, opts?: unknown) => {
      calls.push({ path, opts });
      return { success: true, data: {} };
    },
  } as unknown as DigbyApiClient;
  const api = fetchMemory(client);

  await api.getFactHistory({ key: 'work/role', limit: 20 });
  assert.equal(calls.at(-1)?.path, '/api/digby/memory-studio/facts/history?key=work%2Frole&limit=20');

  await api.getKnowledgeGraph({ q: 'CQL', includeExpired: true, limit: 30 });
  assert.equal(calls.at(-1)?.path, '/api/digby/memory-studio/knowledge-graph?q=CQL&includeExpired=true&limit=30');

  await api.expireKnowledgeGraphEdge('edg_1');
  assert.deepEqual(calls.at(-1), {
    path: '/api/digby/memory-studio/knowledge-graph/edges/edg_1',
    opts: { method: 'DELETE' },
  });

  await api.listLearnings('proposed');
  assert.equal(calls.at(-1)?.path, '/api/digby/memory-studio/learnings?status=proposed');

  await api.patchLearning('lrn_1', { status: 'active' });
  assert.deepEqual(calls.at(-1), {
    path: '/api/digby/memory-studio/learnings/lrn_1',
    opts: { method: 'PATCH', body: { status: 'active' } },
  });

  await api.getWritingStyle();
  assert.equal(calls.at(-1)?.path, '/api/digby/memory-studio/style');

  await api.saveWritingStyle({ tone: 'direct', conciseness: 'concise', signOff: 'Thanks,' });
  assert.deepEqual(calls.at(-1), {
    path: '/api/digby/memory-studio/style',
    opts: { method: 'PUT', body: { tone: 'direct', conciseness: 'concise', signOff: 'Thanks,' } },
  });
});
