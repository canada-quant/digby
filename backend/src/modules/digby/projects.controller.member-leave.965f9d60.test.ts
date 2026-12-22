/**
 * Regression suite: member-side Leave project (self-removal) + owner-cannot-be-removed
 * guard + 404 on stale/non-member removal.
 */
const mockPrisma: any = {
  crossModelProject: { findUnique: jest.fn() },
  projectMember: { deleteMany: jest.fn() },
};
jest.mock('../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' }, default: { NODE_ENV: 'test' } }));
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { removeProjectMember } from './projects.controller';

function mockRes() {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  return res;
}

beforeEach(() => jest.clearAllMocks());

describe('removeProjectMember — member self-leave & owner guards', () => {
  it('allows a non-owner member to leave the project themselves and flags left:true', async () => {
    mockPrisma.crossModelProject.findUnique.mockResolvedValue({ id: 'p1', userId: 'owner-1' });
    mockPrisma.projectMember.deleteMany.mockResolvedValue({ count: 1 });
    const res = mockRes();
    await removeProjectMember({ user: { id: 'member-1' }, params: { id: 'p1', memberId: 'member-1' } } as any, res);
    expect(res.json).toHaveBeenCalledWith({ success: true, left: true });
    expect(mockPrisma.projectMember.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'p1', userId: 'member-1' } });
  });

  it('refuses removing the project owner with 400', async () => {
    mockPrisma.crossModelProject.findUnique.mockResolvedValue({ id: 'p1', userId: 'owner-1' });
    const res = mockRes();
    await removeProjectMember({ user: { id: 'owner-1' }, params: { id: 'p1', memberId: 'owner-1' } } as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockPrisma.projectMember.deleteMany).not.toHaveBeenCalled();
  });

  it('returns 404 when the member row is already absent', async () => {
    mockPrisma.crossModelProject.findUnique.mockResolvedValue({ id: 'p1', userId: 'owner-1' });
    mockPrisma.projectMember.deleteMany.mockResolvedValue({ count: 0 });
    const res = mockRes();
    await removeProjectMember({ user: { id: 'member-1' }, params: { id: 'p1', memberId: 'member-1' } } as any, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('forbids a non-owner from removing another member', async () => {
    mockPrisma.crossModelProject.findUnique.mockResolvedValue({ id: 'p1', userId: 'owner-1' });
    const res = mockRes();
    await removeProjectMember({ user: { id: 'member-1' }, params: { id: 'p1', memberId: 'member-2' } } as any, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockPrisma.projectMember.deleteMany).not.toHaveBeenCalled();
  });
});
