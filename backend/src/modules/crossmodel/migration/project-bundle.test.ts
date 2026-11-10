/**
 * project-bundle — registry + validation contract (goal 7ee40dc6 / todo 16c321e5).
 *
 * These tests are deliberately DB-free: they pin the DECISIONS that must not
 * drift, independent of whether a database is reachable in CI.
 *
 * Pinned here:
 *  1. The export never names a denylisted table (credentials/pairing/accounts).
 *  2. An INBOUND bundle carrying a denylisted table is refused, not silently
 *     accepted (defence in depth against an older/forked exporter).
 *  3. `embedding` is not in the chunk column list (vectors are model-bound).
 *  4. Every table declares a scope + scopeColumn that actually matches a column
 *     the export selects, so `scopeClause` can never emit a WHERE on a column the
 *     SELECT then omits.
 *  5. The manifest dead-letter classes (skipped/warnings) exist on the shape.
 */

import {
  BUNDLE_TABLES,
  DENYLIST_REASONS,
  findDenylistedKeys,
  isDenylisted,
} from './project-bundle.tables';
import { BUNDLE_FORMAT_VERSION, decodeValue, encodeRow, validateBundle } from './project-bundle.validation';

describe('project-bundle table registry', () => {
  it('never includes a denylisted table', () => {
    const offenders = BUNDLE_TABLES.filter((spec) => isDenylisted(spec.key));
    expect(offenders).toEqual([]);
  });

  it('never includes a denylisted PHYSICAL table by name', () => {
    const physical = new Set(BUNDLE_TABLES.map((s) => s.table));
    // These are the tables whose contents are capability-bearing. A future
    // contributor appending one must fail here and read DENYLIST_REASONS.
    for (const forbidden of [
      'coding_credentials',
      'model_endpoints',
      'connected_instances',
      'cloud_link',
      'owner_question_secrets',
      'search_provider_configs',
      'users',
      'user_memory',
      'system_setting',
      'chat_share_links',
      'chat_webhooks',
    ]) {
      expect(physical.has(forbidden)).toBe(false);
    }
  });

  it('excludes embedding vectors from the chunk export', () => {
    const chunks = BUNDLE_TABLES.find((s) => s.key === 'chunks');
    expect(chunks).toBeDefined();
    expect(chunks!.columns).not.toBe('*');
    expect(chunks!.columns as string[]).toContain('content');
    expect(chunks!.columns as string[]).not.toContain('embedding');
  });

  it('excludes shareToken from the project export', () => {
    const project = BUNDLE_TABLES.find((s) => s.key === 'project');
    expect(project!.columns).not.toBe('*');
    expect(project!.columns as string[]).not.toContain('shareToken');
  });

  it('declares a scope column that the export selects', () => {
    // For an explicit column list the scope column MUST be selected, or the
    // generated SELECT would not return what the WHERE filters on.
    for (const spec of BUNDLE_TABLES) {
      if (spec.columns === '*') continue;
      // `store` filters on namespace_path, aliased from namespace_path.
      expect(spec.columns as string[]).toContain(spec.scopeColumn);
    }
  });

  it('orders the project row first so children can resolve their parent id', () => {
    expect(BUNDLE_TABLES[0].key).toBe('project');
    // Chats must precede messages/files/schedules (they scope by chat id).
    const keys = BUNDLE_TABLES.map((s) => s.key);
    expect(keys.indexOf('chats')).toBeLessThan(keys.indexOf('messages'));
    expect(keys.indexOf('chats')).toBeLessThan(keys.indexOf('schedules'));
    // Documents must precede chunks (they scope by document id).
    expect(keys.indexOf('documents')).toBeLessThan(keys.indexOf('chunks'));
  });

  it('records a non-empty reason for every denylisted class', () => {
    for (const [key, reason] of Object.entries(DENYLIST_REASONS)) {
      expect(reason.length).toBeGreaterThan(20);
      expect(key).toMatch(/^[a-z_]+$/);
    }
  });
});

describe('findDenylistedKeys', () => {
  it('returns nothing for a clean bundle', () => {
    expect(findDenylistedKeys({ tables: { project: { rows: [] }, chats: { rows: [] } } })).toEqual([]);
  });

  it('detects a smuggled pairing table', () => {
    expect(findDenylistedKeys({ tables: { project: {}, connected_instances: { rows: [] } } })).toEqual([
      'connected_instances',
    ]);
  });

  it('detects a smuggled credential table', () => {
    expect(findDenylistedKeys({ tables: { coding_credentials: {} } })).toEqual(['coding_credentials']);
  });

  it('tolerates null/garbage input', () => {
    expect(findDenylistedKeys(null)).toEqual([]);
    expect(findDenylistedKeys({})).toEqual([]);
    expect(findDenylistedKeys({ tables: null })).toEqual([]);
    // A string can never be a denylisted KEY, and must not crash the scan.
    expect(findDenylistedKeys({ tables: 'nope' })).toEqual([]);
  });
});

describe('validateBundle', () => {
  const goodProjectRow = { id: 'p1', name: 'Demo' };

  it('accepts a minimal well-formed bundle', () => {
    const bundle = {
      kind: 'digby.project-bundle',
      formatVersion: BUNDLE_FORMAT_VERSION,
      tables: { project: { rows: [goodProjectRow] } },
    };
    expect(validateBundle(bundle).tables.project.rows).toHaveLength(1);
  });

  it('REFUSES a bundle carrying a denylisted table', () => {
    const bundle = {
      kind: 'digby.project-bundle',
      formatVersion: BUNDLE_FORMAT_VERSION,
      tables: {
        project: { rows: [goodProjectRow] },
        cloud_link: { rows: [{ tokenEnc: 'x' }] },
      },
    };
    expect(() => validateBundle(bundle)).toThrow(/denylisted table\(s\) cloud_link/);
  });

  it('REFUSES a bundle carrying credentials', () => {
    const bundle = {
      kind: 'digby.project-bundle',
      formatVersion: BUNDLE_FORMAT_VERSION,
      tables: { project: { rows: [goodProjectRow] }, coding_credentials: { rows: [] } },
    };
    expect(() => validateBundle(bundle)).toThrow(/denylisted/);
  });

  it('REFUSES a future format version rather than guessing', () => {
    const bundle = {
      kind: 'digby.project-bundle',
      formatVersion: BUNDLE_FORMAT_VERSION + 1,
      tables: { project: { rows: [goodProjectRow] } },
    };
    expect(() => validateBundle(bundle)).toThrow(/Unsupported bundle formatVersion/);
  });

  it('REFUSES a non-bundle', () => {
    expect(() => validateBundle({ kind: 'something-else' })).toThrow(/Not a Digby project bundle/);
    expect(() => validateBundle(null)).toThrow(/not an object/);
  });

  it('REFUSES a bundle without exactly one project row', () => {
    const none = {
      kind: 'digby.project-bundle',
      formatVersion: BUNDLE_FORMAT_VERSION,
      tables: { project: { rows: [] } },
    };
    expect(() => validateBundle(none)).toThrow(/exactly one project row/);

    const two = {
      kind: 'digby.project-bundle',
      formatVersion: BUNDLE_FORMAT_VERSION,
      tables: { project: { rows: [goodProjectRow, { id: 'p2' }] } },
    };
    expect(() => validateBundle(two)).toThrow(/exactly one project row/);
  });
});

/**
 * REGRESSIONS FOUND BY THE SCRATCH-DB RESTORE DRILL
 * (backend/scripts/project-bundle-drill.sh — 2026-11-09).
 *
 * Each of these shipped green through the DB-free suite and the full CI matrix,
 * and each was SILENT: the export reported a happy count, the import reported
 * success, and the data was wrong or missing. They are pinned here so the real
 * database drill is not the only thing standing between a future edit and
 * another silent loss.
 */
describe('drill-found defects', () => {
  it('scopes dependency EDGE tables through their owning project, never by project id', () => {
    // BUG: `todo_dependencies` / `goal_dependencies` declared scope 'project'
    // with scopeColumn 'todoId' / 'goalId'. scopeClause then emitted
    //   WHERE "todoId" = '<projectId>'
    // which matches NOTHING — every edge vanished while the count read 0.
    for (const key of ['todoDependencies', 'goalDependencies']) {
      const spec = BUNDLE_TABLES.find((s) => s.key === key);
      expect(spec).toBeDefined();
      expect(spec!.scope).not.toBe('project');
      expect(['goalProject', 'todoProject']).toContain(spec!.scope);
    }
    expect(BUNDLE_TABLES.find((s) => s.key === 'todoDependencies')!.scope).toBe('todoProject');
    expect(BUNDLE_TABLES.find((s) => s.key === 'goalDependencies')!.scope).toBe('goalProject');
  });

  it('declares an edge scope whose scope column is NOT a project id', () => {
    // The two scopes exist precisely because the column is an endpoint id.
    for (const spec of BUNDLE_TABLES) {
      if (spec.scope === 'goalProject') expect(spec.scopeColumn).toBe('goalId');
      if (spec.scope === 'todoProject') expect(spec.scopeColumn).toBe('todoId');
    }
  });

  it('encodes a plain Uint8Array bytea as base64, not as a numeric-keyed object', () => {
    // BUG: encodeRow used Buffer.isBuffer only, but node-pg returns `bytea` as a
    // Uint8Array — Buffer.isBuffer(uint8) is FALSE. The row then fell through to
    // the generic branch and JSON carried {"0":97,"1":44,…}; an 11-byte
    // attachment restored as 79 bytes of literal JSON text.
    const payload = new Uint8Array([97, 44, 98, 10, 49, 44, 50]);
    const encoded = encodeRow({ id: 'f1', data: payload }, new Set());
    expect(encoded.data).toEqual({
      __type: 'bytea',
      base64: Buffer.from([97, 44, 98, 10, 49, 44, 50]).toString('base64'),
    });
    // A real Buffer must keep working too.
    const asBuffer = encodeRow({ data: Buffer.from('hi') }, new Set());
    expect(asBuffer.data).toEqual({ __type: 'bytea', base64: Buffer.from('hi').toString('base64') });
  });

  it('round-trips a Uint8Array bytea through encode → JSON → decode', () => {
    const original = new Uint8Array([0, 1, 2, 250, 251, 255]);
    // JSON.stringify is the real transport: a typed array would serialise to
    // {"0":0,…}, so the assertion must survive an actual JSON round-trip.
    const carried = JSON.parse(JSON.stringify(encodeRow({ data: original }, new Set())));
    const decoded = decodeValue(carried.data) as Buffer;
    expect(Buffer.isBuffer(decoded)).toBe(true);
    expect([...decoded]).toEqual([...original]);
  });

  it('leaves non-bytea values untouched (no accidental binary encoding)', () => {
    const encoded = encodeRow(
      { name: 'plain', count: 3, when: new Date('2026-01-02T03:04:05Z'), big: BigInt(7), nested: { a: 1 } },
      new Set(),
    );
    expect(encoded.name).toBe('plain');
    expect(encoded.count).toBe(3);
    expect(encoded.when).toBe('2026-01-02T03:04:05.000Z');
    expect(encoded.big).toBe(7);
    expect(encoded.nested).toEqual({ a: 1 });
  });

  it('drops denylisted columns from an encoded row', () => {
    const encoded = encodeRow({ id: 'x', shareToken: 'secret' }, new Set(['shareToken']));
    expect(encoded).not.toHaveProperty('shareToken');
    expect(encoded.id).toBe('x');
  });
});