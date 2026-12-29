type StoreRow = { namespacePath: string; key: string; value: any; createdAt: Date; updatedAt: Date; expiresAt: Date | null };
type UserSkillRow = { id: string; userId: string; name: string; description: string; body: string; createdAt: Date; updatedAt: Date };

const storeRows = new Map<string, StoreRow>();
const userSkillRows: UserSkillRow[] = [];
const skillScans = new Map<string, any>();
let failNextStoreUpsert = false;

const storeKey = (ns: string, key: string) => `${ns}::${key}`;

const mockPrisma: any = {
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => {
      const k = storeKey(where.namespacePath_key.namespacePath, where.namespacePath_key.key);
      const r = storeRows.get(k);
      return r ? { value: r.value, expiresAt: r.expiresAt } : null;
    }),
    findMany: jest.fn(async ({ where, take }: any) => {
      const ns = where?.namespacePath;
      const list = [...storeRows.values()].filter((r) => r.namespacePath === ns);
      return list.slice(0, take ?? 200);
    }),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      if (failNextStoreUpsert) {
        failNextStoreUpsert = false;
        throw new Error('simulated store write failure');
      }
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
        for (const [k, r] of [...storeRows.entries()]) {
          if (r.namespacePath === where.namespacePath) {
            storeRows.delete(k);
            count += 1;
          }
        }
      } else if (Array.isArray(where?.namespacePath?.in)) {
        const targets = new Set<string>(where.namespacePath.in);
        for (const [k, r] of [...storeRows.entries()]) {
          if (targets.has(r.namespacePath)) {
            storeRows.delete(k);
            count += 1;
          }
        }
      }
      return { count };
    }),
  },
  userSkill: {
    findFirst: jest.fn(async ({ where }: any) => {
      return userSkillRows.find((r) => {
        if (where.userId && r.userId !== where.userId) return false;
        if (where.id && r.id !== where.id) return false;
        if (where.name && r.name !== where.name) return false;
        return true;
      }) ?? null;
    }),
    count: jest.fn(async ({ where }: any) => {
      return userSkillRows.filter((r) => (!where?.userId || r.userId === where.userId)).length;
    }),
    create: jest.fn(async ({ data }: any) => {
      const now = new Date();
      const row: UserSkillRow = {
        id: `sk-restored-${userSkillRows.length + 1}`,
        userId: data.userId,
        name: data.name,
        description: data.description,
        body: data.body,
        createdAt: now,
        updatedAt: now,
      };
      userSkillRows.push(row);
      return { ...row };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = userSkillRows.find((r) => r.id === where.id && r.userId === where.userId);
      if (!row) throw Object.assign(new Error('not found'), { code: 'P2025' });
      Object.assign(row, data, { updatedAt: new Date() });
      return { ...row };
    }),
  },
  skillScan: {
    upsert: jest.fn(async ({ where, create, update }: any) => {
      skillScans.set(where.userSkillId, { ...(skillScans.get(where.userSkillId) ?? create), ...update });
    }),
  },
  $transaction: jest.fn(async (fn: (tx: any) => Promise<any>) => {
    // Snapshot state so a thrown error inside the transaction rolls back cleanly.
    const storeSnap = new Map([...storeRows.entries()].map(([k, v]) => [k, { ...v }]));
    const skillSnap = userSkillRows.map((r) => ({ ...r }));
    try {
      return await fn(mockPrisma);
    } catch (err) {
      storeRows.clear();
      for (const [k, v] of storeSnap.entries()) storeRows.set(k, v);
      userSkillRows.splice(0, userSkillRows.length, ...skillSnap);
      throw err;
    }
  }),
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  computeSkillRevisionSha256,
  getSkillRevision,
  listSkillRevisions,
  recordSkillRevision,
  rollbackSkillRevision,
  skillLedgerNamespace,
} from './skill-ledger.service';

const ALICE = 'user-alice';
const BOB = 'user-bob';

beforeEach(() => {
  jest.clearAllMocks();
  storeRows.clear();
  userSkillRows.length = 0;
  skillScans.clear();
  failNextStoreUpsert = false;
});

describe('skill-ledger.service — SHA-256 revisions & atomic rollback', () => {
  it('records content-addressed SHA-256 revisions in ContextStoreEntry and lists them newest-first per skill', async () => {
    const r1 = await recordSkillRevision({
      userId: ALICE,
      skillName: 'release-notes',
      skillId: 'sk-1',
      previousBody: null,
      nextBody: 'Step 1: gather merged PRs.',
      nextDescription: 'Write release notes.',
      references: { 'references/format.md': 'Use bullet groups.' },
      reason: 'Initial skill creation',
      source: 'user_create',
      now: new Date('2026-12-20T10:00:00Z'),
    });

    const r2 = await recordSkillRevision({
      userId: ALICE,
      skillName: 'release-notes',
      skillId: 'sk-1',
      previousBody: 'Step 1: gather merged PRs.',
      nextBody: 'Step 1: gather merged PRs.\nStep 2: group by subsystem.',
      previousDescription: 'Write release notes.',
      nextDescription: 'Write release notes grouped by subsystem.',
      references: { 'references/format.md': 'Use subsystem headings.' },
      reason: 'Added subsystem grouping',
      source: 'patch_accept',
      now: new Date('2026-12-20T11:00:00Z'),
    });

    await recordSkillRevision({
      userId: ALICE,
      skillName: 'other-skill',
      previousBody: null,
      nextBody: 'Other body',
      source: 'user_create',
      now: new Date('2026-12-20T12:00:00Z'),
    });

    expect(r1.sha256).toBe(
      computeSkillRevisionSha256({
        skillName: 'release-notes',
        description: 'Write release notes.',
        body: 'Step 1: gather merged PRs.',
        references: { 'references/format.md': 'Use bullet groups.' },
      }),
    );
    expect(r2.sha256).not.toBe(r1.sha256);

    const list = await listSkillRevisions(ALICE, { skillName: 'release-notes' });
    expect(list.map((r) => r.revId)).toEqual([r2.revId, r1.revId]);
    expect(await listSkillRevisions(BOB)).toEqual([]);
    expect(await getSkillRevision(BOB, r1.revId)).toBeNull();
  });

  it('atomically rolls back a skill revision, captures pre_rollback safety entry, and records rollback revision', async () => {
    const now = new Date('2026-12-20T10:00:00Z');
    userSkillRows.push({
      id: 'sk-1',
      userId: ALICE,
      name: 'release-notes',
      description: 'Updated description',
      body: 'Broken v2 instructions',
      createdAt: now,
      updatedAt: now,
    });

    const rev2 = await recordSkillRevision({
      userId: ALICE,
      skillName: 'release-notes',
      skillId: 'sk-1',
      previousDescription: 'Clean v1 description',
      nextDescription: 'Updated description',
      previousBody: 'Clean v1 instructions',
      nextBody: 'Broken v2 instructions',
      reason: 'Patch v2',
      source: 'patch_accept',
      now: new Date('2026-12-20T11:00:00Z'),
    });

    const res = await rollbackSkillRevision(ALICE, rev2.revId, {
      reason: 'Revert broken v2 patch',
      now: new Date('2026-12-20T12:00:00Z'),
    });

    expect(res.mode).toBe('undo');
    expect(res.skill.body).toBe('Clean v1 instructions');
    expect(res.skill.description).toBe('Clean v1 description');
    expect(userSkillRows[0].body).toBe('Clean v1 instructions');

    const safety = await getSkillRevision(ALICE, res.safetyRevId);
    expect(safety).toMatchObject({
      source: 'pre_rollback',
      nextBody: 'Broken v2 instructions',
      rollbackOfRevId: rev2.revId,
    });

    const rb = await getSkillRevision(ALICE, res.rollbackRevId);
    expect(rb).toMatchObject({
      source: 'rollback',
      previousBody: 'Broken v2 instructions',
      nextBody: 'Clean v1 instructions',
      rollbackOfRevId: rev2.revId,
    });
  });

  it('fails closed on tampered SHA-256, cross-tenant rollback, or safety-capture write failure', async () => {
    const now = new Date('2026-12-20T10:00:00Z');
    userSkillRows.push({
      id: 'sk-1',
      userId: ALICE,
      name: 'release-notes',
      description: 'Desc',
      body: 'Current body',
      createdAt: now,
      updatedAt: now,
    });

    const rev = await recordSkillRevision({
      userId: ALICE,
      skillName: 'release-notes',
      previousBody: 'Old body',
      nextBody: 'Current body',
      source: 'user_edit',
    });

    // Cross-tenant attempt -> 404
    await expect(rollbackSkillRevision(BOB, rev.revId)).rejects.toMatchObject({ statusCode: 404 });

    // Safety-capture write failure aborts transaction; live skill untouched
    failNextStoreUpsert = true;
    await expect(rollbackSkillRevision(ALICE, rev.revId)).rejects.toThrow(/simulated store write failure/);
    expect(userSkillRows[0].body).toBe('Current body');

    // Tamper stored body -> 409 integrity failure
    const nsPath = skillLedgerNamespace(ALICE).join(':');
    const stored = storeRows.get(storeKey(nsPath, rev.revId))!;
    stored.value = { ...stored.value, nextBody: 'TAMPERED' };
    await expect(rollbackSkillRevision(ALICE, rev.revId)).rejects.toMatchObject({ statusCode: 409 });
    expect(userSkillRows[0].body).toBe('Current body');
  });

  it('atomically restores previousReferences on undo rollback and next references on restore rollback', async () => {
    const { listUserSkillReferences, upsertUserSkillReference } = await import('./skill-references.service');
    const now = new Date('2026-12-20T10:00:00Z');
    userSkillRows.push({
      id: 'sk-1',
      userId: ALICE,
      name: 'release-notes',
      description: 'Write notes.',
      body: 'Body v1',
      createdAt: now,
      updatedAt: now,
    });

    await upsertUserSkillReference(ALICE, 'sk-1', 'release-notes', 'references/pitfalls.md', 'New v2 pitfalls');
    const rev = await recordSkillRevision({
      userId: ALICE,
      skillName: 'release-notes',
      skillId: 'sk-1',
      previousBody: 'Body v1',
      nextBody: 'Body v1',
      previousReferences: { 'references/format.md': 'Original v1 format' },
      references: { 'references/pitfalls.md': 'New v2 pitfalls' },
      reason: 'Updated reference',
      source: 'background_review',
    });

    // Undo restores previousReferences
    const undoRes = await rollbackSkillRevision(ALICE, rev.revId, { mode: 'undo' });
    expect(undoRes.mode).toBe('undo');
    const afterUndo = await listUserSkillReferences(ALICE, 'sk-1');
    expect(afterUndo.map((r) => [r.path, r.content])).toEqual([['references/format.md', 'Original v1 format']]);

    // Restore jumps back to rev.references
    const restoreRes = await rollbackSkillRevision(ALICE, rev.revId, { mode: 'restore' });
    expect(restoreRes.mode).toBe('restore');
    const afterRestore = await listUserSkillReferences(ALICE, 'sk-1');
    expect(afterRestore.map((r) => [r.path, r.content])).toEqual([['references/pitfalls.md', 'New v2 pitfalls']]);
  });

  it('re-creates a deleted skill (e.g. merged-away secondary skill) and restores its saved references from its backup revision', async () => {
    const { listUserSkillReferences } = await import('./skill-references.service');
    const rev = await recordSkillRevision({
      userId: ALICE,
      skillName: 'merged-secondary',
      skillId: 'sk-old-secondary',
      previousDescription: 'Secondary skill description.',
      nextDescription: 'Secondary skill description.',
      previousBody: '# Secondary\n\nKeep these detailed checks.',
      nextBody: '# Secondary\n\nKeep these detailed checks.',
      references: { 'references/checklist.md': '1. Check backups.' },
      previousReferences: { 'references/checklist.md': '1. Check backups.' },
      reason: 'Safety backup before merging into primary',
      source: 'pre_rollback',
    });

    // Secondary skill row was deleted by merge — rollback must restore it cleanly
    expect(userSkillRows.find((r) => r.name === 'merged-secondary')).toBeUndefined();
    const restored = await rollbackSkillRevision(ALICE, rev.revId, { mode: 'restore' });
    expect(restored.skill.name).toBe('merged-secondary');
    expect(restored.skill.body).toBe('# Secondary\n\nKeep these detailed checks.');
    const restoredRefs = await listUserSkillReferences(ALICE, restored.skill.id);
    expect(restoredRefs.map((r) => [r.path, r.content])).toEqual([['references/checklist.md', '1. Check backups.']]);
  });
});
