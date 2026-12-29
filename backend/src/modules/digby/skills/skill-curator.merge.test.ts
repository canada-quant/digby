/**
 * Fail-closed merge backup & secondary reference preservation tests for
 * `mergeOverlappingSkills` (skills/skill-curator.service.ts).
 */

const mockGetUserSkill = jest.fn();
const mockUpdateUserSkill = jest.fn();
const mockDeleteUserSkill = jest.fn();
const mockRecordSkillRevision = jest.fn();
const mockListUserSkillReferences = jest.fn();
const mockStoreDelete = jest.fn(async (..._args: unknown[]) => undefined);
const mockStoreListNamespace = jest.fn(async (..._args: unknown[]) => []);

jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./user-skills.service', () => ({
  getUserSkill: (...args: unknown[]) => mockGetUserSkill(...args),
  updateUserSkill: (...args: unknown[]) => mockUpdateUserSkill(...args),
  deleteUserSkill: (...args: unknown[]) => mockDeleteUserSkill(...args),
}));
jest.mock('./skill-ledger.service', () => ({
  recordSkillRevision: (...args: unknown[]) => mockRecordSkillRevision(...args),
}));
jest.mock('./skill-references.service', () => ({
  listUserSkillReferences: (...args: unknown[]) => mockListUserSkillReferences(...args),
  toReferenceMap: (rows: Array<{ path: string; content: string }>) =>
    Object.fromEntries(rows.map((r) => [r.path, r.content])),
}));
jest.mock('../memory/context-store', () => ({
  storeDelete: (...args: unknown[]) => mockStoreDelete(...args),
  storeListNamespace: (...args: unknown[]) => mockStoreListNamespace(...args),
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => undefined),
}));

import { mergeOverlappingSkills } from './skill-curator.service';

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const PRIMARY = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'release-notes',
  description: 'Write release notes from merged PRs.',
  body: '# Release Notes\n\n1. Group by New, Improved, Fixed.',
  createdAt: new Date(),
  updatedAt: new Date(),
};
const SECONDARY = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'changelog-notes',
  description: 'Draft release notes from merged PRs.',
  body: '# Release Notes\n\n2. Add breaking-changes callout.',
  createdAt: new Date(),
  updatedAt: new Date(),
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetUserSkill.mockImplementation(async (_uid: string, id: string) =>
    id === PRIMARY.id ? PRIMARY : SECONDARY,
  );
  mockUpdateUserSkill.mockImplementation(async (_uid: string, _id: string, patch: any) => ({
    ...PRIMARY,
    ...patch,
  }));
  mockDeleteUserSkill.mockResolvedValue(undefined);
  mockListUserSkillReferences.mockResolvedValue([
    { path: 'references/checklist.md', content: 'Always verify tags.' },
  ]);
});

describe('mergeOverlappingSkills fail-closed backup invariants', () => {
  it('aborts fail-closed without updating primary or deleting secondary when backup revision write fails', async () => {
    mockRecordSkillRevision.mockRejectedValueOnce(new Error('ledger disk full'));

    await expect(mergeOverlappingSkills(ALICE, PRIMARY.id, SECONDARY.id)).rejects.toThrow(/ledger disk full/);
    expect(mockUpdateUserSkill).not.toHaveBeenCalled();
    expect(mockDeleteUserSkill).not.toHaveBeenCalled();
  });

  it('captures secondary attached references in the pre-merge backup snapshot before deleting secondary', async () => {
    mockRecordSkillRevision.mockResolvedValue({ revId: 'rev-1' });

    const res = await mergeOverlappingSkills(ALICE, PRIMARY.id, SECONDARY.id);
    expect(res.removedSkillId).toBe(SECONDARY.id);
    expect(mockRecordSkillRevision).toHaveBeenCalledTimes(2);
    expect(mockRecordSkillRevision).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        skillName: SECONDARY.name,
        skillId: SECONDARY.id,
        source: 'pre_rollback',
        references: { 'references/checklist.md': 'Always verify tags.' },
        previousReferences: { 'references/checklist.md': 'Always verify tags.' },
      }),
    );
    expect(mockUpdateUserSkill).toHaveBeenCalledTimes(1);
    expect(mockDeleteUserSkill).toHaveBeenCalledWith(ALICE, SECONDARY.id);
  });
});
