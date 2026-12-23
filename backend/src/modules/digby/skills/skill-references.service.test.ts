type StoreRow = { namespacePath: string; key: string; value: any; createdAt: Date; updatedAt: Date; expiresAt: Date | null };

const storeRows = new Map<string, StoreRow>();
const storeKey = (ns: string, key: string) => `${ns}::${key}`;

const mockPrisma: any = {
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => {
      const k = storeKey(where.namespacePath_key.namespacePath, where.namespacePath_key.key);
      const r = storeRows.get(k);
      return r ? { value: r.value, expiresAt: r.expiresAt } : null;
    }),
    findFirst: jest.fn(async ({ where }: any) => {
      const nsList: string[] = Array.isArray(where?.namespacePath?.in) ? where.namespacePath.in : [];
      for (const r of storeRows.values()) {
        if (nsList.includes(r.namespacePath)) return { key: r.key };
      }
      return null;
    }),
    findMany: jest.fn(async ({ where, take }: any) => {
      const ns = where?.namespacePath;
      const list = [...storeRows.values()].filter((r) => r.namespacePath === ns);
      return list.slice(0, take ?? 200);
    }),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const k = storeKey(where.namespacePath_key.namespacePath, where.namespacePath_key.key);
      const prev = storeRows.get(k);
      const now = new Date();
      const row: StoreRow = prev
        ? { ...prev, value: update.value, updatedAt: now, expiresAt: update.expiresAt ?? null }
        : { namespacePath: create.namespacePath, key: create.key, value: create.value, createdAt: now, updatedAt: now, expiresAt: create.expiresAt ?? null };
      storeRows.set(k, row);
      return row;
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      let count = 0;
      if (where?.namespacePath && typeof where.namespacePath === 'string' && typeof where.key === 'string') {
        if (storeRows.delete(storeKey(where.namespacePath, where.key))) count += 1;
      } else if (where?.namespacePath && typeof where.namespacePath === 'string') {
        for (const [k, row] of [...storeRows.entries()]) {
          if (row.namespacePath === where.namespacePath) {
            storeRows.delete(k);
            count += 1;
          }
        }
      } else if (Array.isArray(where?.namespacePath?.in)) {
        const targets = new Set<string>(where.namespacePath.in);
        for (const [k, row] of [...storeRows.entries()]) {
          if (targets.has(row.namespacePath)) {
            storeRows.delete(k);
            count += 1;
          }
        }
      }
      return { count };
    }),
  },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  SKILL_REFERENCE_LIMITS,
  deleteUserSkillReferencesForSkill,
  getUserSkillReference,
  hasAnyUserSkillReferences,
  listUserSkillReferences,
  normalizeSkillReferencePath,
  prepareSkillReferencesForRestore,
  replaceUserSkillReferencesTx,
  toReferenceMap,
  upsertUserSkillReference,
} from './skill-references.service';
import { SkillScanError } from './skill-scan-records';

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002';
const SKILL_1 = '11111111-0000-4000-8000-000000000001';
const SKILL_2 = '22222222-0000-4000-8000-000000000002';

beforeEach(() => {
  jest.clearAllMocks();
  storeRows.clear();
});

describe('normalizeSkillReferencePath', () => {
  it('normalizes valid relative Markdown paths to lowercase', () => {
    expect(normalizeSkillReferencePath('references/pitfalls.md')).toBe('references/pitfalls.md');
    expect(normalizeSkillReferencePath('  References/API_Guide-v2.md  ')).toBe('references/api_guide-v2.md');
    expect(normalizeSkillReferencePath('templates/sub/report.md')).toBe('templates/sub/report.md');
    expect(normalizeSkillReferencePath('checklist.md')).toBe('checklist.md');
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['leading slash', '/references/foo.md'],
    ['parent traversal', '../secret.md'],
    ['nested traversal', 'references/../secret.md'],
    ['double dots in filename', 'references/a..b.md'],
    ['backslash', 'references\\foo.md'],
    ['hidden dot segment', 'references/.env.md'],
    ['non-markdown extension', 'references/foo.txt'],
    ['NUL byte', 'references/foo\u0000.md'],
    ['newline', 'references/foo\n.md'],
    ['spaces inside path', 'references/my guide.md'],
    ['over 120 characters', `references/${'a'.repeat(115)}.md`],
  ])('rejects invalid path: %s', (_label, bad) => {
    expect(() => normalizeSkillReferencePath(bad)).toThrow();
  });
});

describe('skill-references.service — CRUD, bounds, tenancy & fail-closed scanning', () => {
  it('upserts, lists alphabetically, fetches one, converts to map, and isolates tenancy', async () => {
    const r2 = await upsertUserSkillReference(ALICE, SKILL_1, 'release-notes', 'References/Zeta.md', '# Zeta\nDetails');
    const r1 = await upsertUserSkillReference(ALICE, SKILL_1, 'release-notes', 'references/alpha.md', '# Alpha\r\nLine 2');

    expect(r2.path).toBe('references/zeta.md');
    expect(r1.content).toBe('# Alpha\nLine 2');
    expect(r1.sha256).toHaveLength(64);

    const list = await listUserSkillReferences(ALICE, SKILL_1);
    expect(list.map((r) => r.path)).toEqual(['references/alpha.md', 'references/zeta.md']);
    expect(toReferenceMap(list)).toEqual({
      'references/alpha.md': '# Alpha\nLine 2',
      'references/zeta.md': '# Zeta\nDetails',
    });
    expect(toReferenceMap([])).toBeNull();

    const fetched = await getUserSkillReference(ALICE, SKILL_1, 'REFERENCES/ALPHA.MD');
    expect(fetched?.content).toBe('# Alpha\nLine 2');

    // Cross-tenant isolation & invalid path returns null
    expect(await listUserSkillReferences(BOB, SKILL_1)).toEqual([]);
    expect(await getUserSkillReference(BOB, SKILL_1, 'references/alpha.md')).toBeNull();
    expect(await getUserSkillReference(ALICE, SKILL_1, '../escape.md')).toBeNull();

    // Fast existence probe
    expect(await hasAnyUserSkillReferences(ALICE, [SKILL_1, SKILL_2])).toBe(true);
    expect(await hasAnyUserSkillReferences(ALICE, [SKILL_2])).toBe(false);
    expect(await hasAnyUserSkillReferences(BOB, [SKILL_1])).toBe(false);
  });

  it('enforces max 10 references per skill (allowing in-place updates at the cap) and max 16 KB UTF-8 per file', async () => {
    expect(SKILL_REFERENCE_LIMITS.maxPerSkill).toBe(10);
    expect(SKILL_REFERENCE_LIMITS.maxBytesPerFile).toBe(16 * 1024);

    for (let i = 0; i < 10; i++) {
      await upsertUserSkillReference(ALICE, SKILL_1, 'release-notes', `references/ref-${i}.md`, `Content ${i}`);
    }

    // 11th distinct path is refused
    await expect(
      upsertUserSkillReference(ALICE, SKILL_1, 'release-notes', 'references/ref-10.md', 'Too many'),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Updating an existing path at the cap succeeds
    const updated = await upsertUserSkillReference(ALICE, SKILL_1, 'release-notes', 'references/ref-0.md', 'Updated 0');
    expect(updated.content).toBe('Updated 0');

    // Exceeding 16 KB UTF-8 bytes is refused (including multi-byte UTF-8)
    await expect(
      upsertUserSkillReference(ALICE, SKILL_2, 'release-notes', 'references/big.md', 'a'.repeat(16 * 1024 + 1)),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      upsertUserSkillReference(ALICE, SKILL_2, 'release-notes', 'references/utf8.md', 'é'.repeat(8 * 1024 + 1)),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Empty / NUL content refused
    await expect(
      upsertUserSkillReference(ALICE, SKILL_2, 'release-notes', 'references/empty.md', '   \n '),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      upsertUserSkillReference(ALICE, SKILL_2, 'release-notes', 'references/nul.md', 'ok\u0000bad'),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('fails closed with SkillScanError (422) when a reference contains a blocking secret and saves nothing', async () => {
    const fakeToken = ['gh', 'p_', 'A1b2C3'.repeat(6)].join('');
    await expect(
      upsertUserSkillReference(ALICE, SKILL_1, 'release-notes', 'references/auth.md', `Use token ${fakeToken}`),
    ).rejects.toBeInstanceOf(SkillScanError);

    expect(await listUserSkillReferences(ALICE, SKILL_1)).toEqual([]);
  });

  it('deletes all references for one skill without touching sibling skills or other users', async () => {
    await upsertUserSkillReference(ALICE, SKILL_1, 'sk1', 'references/a.md', 'A');
    await upsertUserSkillReference(ALICE, SKILL_1, 'sk1', 'references/b.md', 'B');
    await upsertUserSkillReference(ALICE, SKILL_2, 'sk2', 'references/keep.md', 'Keep');
    await upsertUserSkillReference(BOB, SKILL_1, 'sk1', 'references/bob.md', 'Bob');

    const deleted = await deleteUserSkillReferencesForSkill(ALICE, SKILL_1);
    expect(deleted).toBe(2);
    expect(await listUserSkillReferences(ALICE, SKILL_1)).toEqual([]);
    expect((await listUserSkillReferences(ALICE, SKILL_2)).map((r) => r.path)).toEqual(['references/keep.md']);
    expect((await listUserSkillReferences(BOB, SKILL_1)).map((r) => r.path)).toEqual(['references/bob.md']);
  });

  it('prepareSkillReferencesForRestore & replaceUserSkillReferencesTx fail closed on blocked refs and replace cleanly', async () => {
    await upsertUserSkillReference(ALICE, SKILL_1, 'sk1', 'references/old.md', 'Old');
    const fakeToken = ['gh', 'p_', 'Z9y8X7'.repeat(6)].join('');

    expect(() =>
      prepareSkillReferencesForRestore('sk1', { 'references/bad.md': `key=${fakeToken}` }),
    ).toThrow(SkillScanError);

    const prepared = prepareSkillReferencesForRestore('sk1', { 'references/new.md': 'Restored content' });
    await replaceUserSkillReferencesTx(mockPrisma, ALICE, SKILL_1, prepared);

    const after = await listUserSkillReferences(ALICE, SKILL_1);
    expect(after.map((r) => r.path)).toEqual(['references/new.md']);
    expect(after[0].content).toBe('Restored content');
  });
});
