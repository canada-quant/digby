/**
 * Zero-lock DDL guard pins for `unified-memory.service.ts` and
 * `knowledge-graph.service.ts`.
 *
 * Root cause (live prod incident 2026-12-04 08:35Z): unconditional
 * `ALTER TABLE digby_memory ADD COLUMN IF NOT EXISTS last_hit_at timestamptz`
 * acquires an ACCESS EXCLUSIVE lock BEFORE checking column existence. When a
 * fresh process boots while nightly `pg_dump` holds ACCESS SHARE on
 * `digby_memory`, the waiting ALTER TABLE blocks EVERY subsequent SELECT/INSERT/
 * UPDATE/DELETE behind it and causes a site-wide 503 outage.
 *
 * Fix: guard ALTER TABLE and non-concurrent CREATE INDEX inside PostgreSQL
 * `DO $$` catalog checks with `SET LOCAL lock_timeout = '3000ms'` over
 * `$executeRawUnsafe` (zero table locks once objects exist, zero extra
 * `$queryRawUnsafe` calls).
 */
const mockExec: jest.Mock = jest.fn(async () => 0);
const mockQuery: jest.Mock = jest.fn(async () => []);

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    $executeRawUnsafe: (...a: any[]) => mockExec(...a),
    $queryRawUnsafe: (...a: any[]) => mockQuery(...a),
  },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./memory-access', () => ({
  __esModule: true,
  authorizedProjectScopeIds: jest.fn(async (_u: string, ids: string[]) => ids),
  ownedProjectIds: jest.fn(async () => []),
  ownsAllProjects: jest.fn(async () => true),
}));
jest.mock('../rag.service', () => ({
  __esModule: true,
  embedTexts: jest.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3])),
  rerankTexts: jest.fn(async () => []),
}));

import { memClear, __resetMemoryTablesForTests } from './unified-memory.service';
import { recallGraphContextForTurn, __resetGraphTablesForTests } from './knowledge-graph.service';

beforeEach(() => {
  mockExec.mockReset().mockResolvedValue(0);
  mockQuery.mockReset().mockResolvedValue([]);
  __resetMemoryTablesForTests();
  __resetGraphTablesForTests();
});

describe('zero-lock DO $$ DDL guards (prevents pg_dump ALTER TABLE deadlocks)', () => {
  it('unified-memory never issues bare ALTER TABLE ADD COLUMN IF NOT EXISTS and guards hot indexes with pg_indexes + lock_timeout', async () => {
    await memClear({ type: 'user', id: 'u1' });

    const sqls = mockExec.mock.calls.map((c) => String(c[0]));
    const createHot = sqls.find((s) => s.includes('CREATE TABLE IF NOT EXISTS digby_memory ('));
    expect(createHot).toContain('last_hit_at timestamptz');

    // Never issue a bare unguarded `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`
    expect(sqls.some((s) => /ALTER TABLE digby_memory ADD COLUMN IF NOT EXISTS/i.test(s))).toBe(false);

    // Guarded DO $$ block checks information_schema.columns and bounds lock_timeout
    const alterBlock = sqls.find((s) => s.includes('ALTER TABLE digby_memory ADD COLUMN last_hit_at'));
    expect(alterBlock).toBeDefined();
    expect(alterBlock).toContain('information_schema.columns');
    expect(alterBlock).toContain("SET LOCAL lock_timeout = '3000ms'");

    // Hot non-concurrent indexes check pg_indexes first + lock_timeout
    for (const idx of ['digby_mem_scope_idx', 'digby_mem_user_idx', 'digby_mem_fts_idx', 'digby_mem_vec_idx']) {
      const idxBlock = sqls.find((s) => s.includes(idx));
      expect(idxBlock).toBeDefined();
      expect(idxBlock).toContain('pg_indexes');
      expect(idxBlock).toContain("SET LOCAL lock_timeout = '3000ms'");
    }
  });

  it('knowledge-graph guards all 5 CREATE INDEX statements with pg_indexes + lock_timeout', async () => {
    await recallGraphContextForTurn({ userId: 'u1', query: 'CQL infrastructure architecture' });

    const sqls = mockExec.mock.calls.map((c) => String(c[0]));
    for (const idx of [
      'digby_kg_ent_scope_norm_uidx',
      'digby_kg_ent_user_norm_idx',
      'digby_kg_edge_scope_active_idx',
      'digby_kg_edge_subj_pred_idx',
      'digby_kg_edge_obj_idx',
    ]) {
      const idxBlock = sqls.find((s) => s.includes(idx));
      expect(idxBlock).toBeDefined();
      expect(idxBlock).toContain('pg_indexes');
      expect(idxBlock).toContain("SET LOCAL lock_timeout = '3000ms'");
    }
  });
});
