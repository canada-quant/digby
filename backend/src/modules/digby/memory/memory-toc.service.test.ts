const mockPrisma: any = {
  projectDocument: { findMany: jest.fn() },
  crossModelProject: { findMany: jest.fn() },
  $queryRawUnsafe: jest.fn(),
  $executeRawUnsafe: jest.fn(),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./memory-access', () => ({
  __esModule: true,
  filterCrossProjectEnabledIds: jest.fn(async (ids: string[]) => ids),
  ownedProjectIds: jest.fn(async () => ['proj-alpha', 'proj-beta']),
}));
jest.mock('./procedural-learnings.service', () => ({
  __esModule: true,
  listProceduralLearnings: jest.fn(async () => []),
}));

import { buildMemoryTocBlock, __clearMemoryTocCacheForTests } from './memory-toc.service';
import {
  recallGraphContextForTurn,
  __resetGraphTablesForTests,
} from './knowledge-graph.service';

describe('memory-toc.service & knowledge-graph unified chat coherence', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __clearMemoryTocCacheForTests();
    __resetGraphTablesForTests();
    mockPrisma.projectDocument.findMany.mockResolvedValue([]);
    mockPrisma.crossModelProject.findMany.mockResolvedValue([
      { id: 'proj-alpha', name: 'Launch Roadmap' },
      { id: 'proj-beta', name: 'Customer Ops' },
    ]);
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('to_regclass')) return [{ e: 'digby_memory_entities', r: 'digby_memory_edges' }];
      if (sql.includes('FROM digby_memory_entities e')) {
        return [{ canonical_name: 'Victoria HQ', entity_type: 'location' }];
      }
      return [];
    });
  });

  it('lists sibling owned projects and user-scope KG entities in Tier-0 TOC for projectless unified chats', async () => {
    const block = await buildMemoryTocBlock({
      userId: 'u-1',
      projectId: null,
      crossProjectMemory: true,
    });
    expect(block).toContain('Launch Roadmap');
    expect(block).toContain('Customer Ops');
    expect(block).toContain('Victoria HQ (location)');
  });

  it('lists sibling owned projects and user-scope KG entities on User Space chats when crossProjectMemory is enabled, keeping User Space KB docs isolated', async () => {
    const block = await buildMemoryTocBlock({
      userId: 'u-1',
      projectId: 'workspace-hidden',
      projectMemoryIsolated: true,
      crossProjectMemory: true,
    });
    expect(block).toContain('Launch Roadmap');
    expect(block).toContain('Victoria HQ (location)');
    expect(mockPrisma.projectDocument.findMany).not.toHaveBeenCalled();
  });

  it('respects strict isolation when crossProjectMemory is false or sharedRestricted is true', async () => {
    const optedOut = await buildMemoryTocBlock({
      userId: 'u-1',
      projectId: 'workspace-hidden',
      projectMemoryIsolated: true,
      crossProjectMemory: false,
    });
    expect(optedOut).toBe('');
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();

    const shared = await buildMemoryTocBlock({
      userId: 'u-1',
      projectId: null,
      crossProjectMemory: true,
      sharedRestricted: true,
    });
    expect(shared).toBe('');

    const ghost = await buildMemoryTocBlock({
      userId: 'u-1',
      projectId: 'proj-alpha',
      crossProjectMemory: true,
      ghostMode: true,
    });
    expect(ghost).toBe('');
    expect(mockPrisma.projectDocument.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.crossModelProject.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('recallGraphContextForTurn supports optional allowOtherProjects while defaulting to false', async () => {
    const { ownedProjectIds } = jest.requireMock('./memory-access');
    await recallGraphContextForTurn({
      userId: 'u-1',
      query: 'Check Launch Roadmap status',
      projectIds: [],
    });
    expect(ownedProjectIds).not.toHaveBeenCalled();

    await recallGraphContextForTurn({
      userId: 'u-1',
      query: 'Check Launch Roadmap status',
      projectIds: [],
      allowOtherProjects: true,
    });
    expect(ownedProjectIds).toHaveBeenCalledWith('u-1', { excludeUserSpace: true });
  });
});
