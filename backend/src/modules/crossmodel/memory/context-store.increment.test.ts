/**
 * storeIncrementJsonPath (ticket 255b8910, serving-plans counters) — MAJOR-1
 * regression pin: PostgreSQL documents that jsonb_set "returns the value
 * unchanged" unless ALL earlier steps in the path exist, so a single
 * jsonb_set at a nested path on a '{}' row silently lands NOTHING while the
 * UPDATE still reports success. Any unit test whose mock creates intermediate
 * objects itself (the original jest mock did — 18/18 green over a dead
 * counter) is blind to exactly this. This suite therefore pins the SQL SHAPE
 * against the mocked $executeRaw: one jsonb_set PER LEVEL, each parent read
 * from the ORIGINAL value and guarded to '{}' unless it is an object, the
 * root set at the top level, the leaf CASE/COALESCE counting from zero —
 * plus the bootstrap-then-retry row path.
 */
const mockExecuteRaw: jest.Mock = jest.fn(async () => 1);
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    $executeRaw: (...a: any[]) => mockExecuteRaw(...a),
    contextStoreEntry: { findMany: async () => [] },
  },
}));

import { storeIncrementJsonPath } from './context-store';

beforeEach(() => jest.clearAllMocks());

/** Prisma tags a template literal: strings = the SQL chunks, values = the
 *  interpolated params. A composed Prisma.sql passes through $executeRaw as
 *  ONE leading Sql param; flatten it back into chunks+params. */
function rawCall(i: number): { sql: string; values: unknown[] } {
  const call = mockExecuteRaw.mock.calls[i] as unknown[];
  const arg = call[0] as unknown;
  // Template-literal call: (strings, ...values) — strings is an array carrying .raw
  if (Array.isArray(arg) && typeof (arg as { raw?: unknown }).raw !== 'undefined') {
    const strings = arg as unknown as TemplateStringsArray;
    return { sql: strings.join('?'), values: call.slice(1) };
  }
  // Composed Prisma.sql call: (Sql) — .sql chunks joined, .values params.
  const strings = (arg as { strings: string[] }).strings;
  return { sql: strings.join('?'), values: (arg as { values: unknown[] }).values };
}

describe('storeIncrementJsonPath — the MAJOR-1 SQL shape', () => {
  it('a nested path composes ONE jsonb_set PER LEVEL (parents created, not assumed)', async () => {
    expect(await storeIncrementJsonPath(['instance', 'model-roles'], 'serving-plans-state',
      'providers.ZAI_API_KEY.counters.2026-11-12.requests', 1)).toBe(true);
    const { sql, values } = rawCall(0);
    // 5 path parts ⇒ 5 jsonb_set calls: root + 4 nested parents.
    expect((sql.match(/jsonb_set\(/g) ?? []).length).toBe(5);
    // Every parent level re-reads the ORIGINAL value at its base path, guarded
    // to '{}' unless it is an object — this is the parent-creating step a bare
    // jsonb_set at the full path omits (the MAJOR-1 defect).
    expect((sql.match(/CASE WHEN jsonb_typeof\("value" #> string_to_array\(\?, '.'\)\) = 'object'/g) ?? []).length).toBe(4);
    // The root set is at the TOP level (ARRAY[?::text]) — never at the full
    // dotted path, which would be the no-parent-creation defect. Prisma splices
    // the composed expr INLINE (no ? placeholder), so the root's third argument
    // is the outermost wrap, opening with its own object-guarded parent read.
    expect(sql).toMatch(/SET "value" = jsonb_set\("value", ARRAY\[\?::text\], jsonb_set\(CASE WHEN jsonb_typeof\("value" #> string_to_array\(\?, '.'\)\) = 'object'/);
    expect(sql).not.toMatch(/string_to_array\('providers\./);
    // The leaf counts from zero when missing (COALESCE class), still ONE UPDATE.
    expect(sql).toMatch(/^UPDATE "store"/);
    expect(sql).toContain(`jsonb_typeof("value") = 'object'`);
    expect((sql.match(/UPDATE "store"/g) ?? []).length).toBe(1);
    // Params, in order: the ROOT key, then per level from outermost: base path
    // (twice) + setKey, …, the leaf CASE's dotted path (twice) + n, then ns+key.
    expect(values[0]).toBe('providers'); // the root-level set
    // The four nested setKeys, all present.
    for (const k of ['ZAI_API_KEY', 'counters', '2026-11-12', 'requests']) expect(values).toContain(k);
    expect(values[values.length - 3]).toBe(1); // n, after the leaf CASE's two path reads
    expect(values[values.length - 2]).toBe('instance:model-roles');
    expect(values[values.length - 1]).toBe('serving-plans-state');
  });

  it('a single-part path degenerates to the plain top-level jsonb_set (no intermediates)', async () => {
    expect(await storeIncrementJsonPath(['ns'], 'k', 'messageCount', 2)).toBe(true);
    const { sql } = rawCall(0);
    expect((sql.match(/jsonb_set\(/g) ?? []).length).toBe(1);
    expect(sql).toMatch(/SET "value" = jsonb_set\("value", ARRAY\[\?::text\], to_jsonb\(CASE/);
    expect((sql.match(/CASE WHEN jsonb_typeof\("value" #> string_to_array\(\?, '.'\)\) = 'object'/g) ?? []).length).toBe(0); // no parent-level guards (the WHERE's row guard excepted)
  });

  it('bootstraps a missing row (INSERT … ON CONFLICT DO NOTHING) and retries the SAME composed update once', async () => {
    mockExecuteRaw
      .mockResolvedValueOnce(0) // first UPDATE: row absent
      .mockResolvedValueOnce(1) // the bootstrap INSERT
      .mockResolvedValueOnce(1); // the retry UPDATE
    expect(await storeIncrementJsonPath(['ns'], 'k', 'a.b.c', 1)).toBe(true);
    expect(mockExecuteRaw).toHaveBeenCalledTimes(3);
    const upd1 = rawCall(0);
    const ins = rawCall(1);
    const upd2 = rawCall(2);
    expect(upd1.sql).toMatch(/^UPDATE "store"/);
    expect(ins.sql).toMatch(/^INSERT INTO "store"/);
    expect(ins.sql).toContain('ON CONFLICT ("namespace_path", "key") DO NOTHING');
    expect(ins.values).toEqual(['ns', 'k']);
    expect(upd2.sql).toBe(upd1.sql); // identical retry — same composed statement
    expect(upd2.values).toEqual(upd1.values);
  });

  it('reports false when the row never appears after the bootstrap retry', async () => {
    mockExecuteRaw.mockResolvedValue(0);
    expect(await storeIncrementJsonPath(['ns'], 'k', 'a.b', 1)).toBe(false);
    expect(mockExecuteRaw).toHaveBeenCalledTimes(3);
  });

  it('refuses garbage (empty path / non-finite / non-positive n) without touching the database', async () => {
    expect(await storeIncrementJsonPath(['ns'], 'k', '', 1)).toBe(false);
    expect(await storeIncrementJsonPath(['ns'], 'k', '   .  . ', 1)).toBe(false);
    expect(await storeIncrementJsonPath(['ns'], 'k', 'a.b', Number.NaN)).toBe(false);
    expect(await storeIncrementJsonPath(['ns'], 'k', 'a.b', 0)).toBe(false);
    expect(await storeIncrementJsonPath(['ns'], 'k', 'a.b', -3)).toBe(false);
    expect(mockExecuteRaw).not.toHaveBeenCalled();
  });
});
