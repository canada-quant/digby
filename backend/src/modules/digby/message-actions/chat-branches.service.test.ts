jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const storeMap = new Map<string, any>();
const mockChatAccess = jest.fn(async () => ({ access: 'owner', exists: true }));
const mockIsChatBusy = jest.fn(async () => false);

let liveRows: Array<{
  id: string;
  chatId: string;
  role: string;
  content: string;
  metadata: any;
  createdAt: Date;
}> = [];

const mockPrisma: any = {
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => {
      const k = `${where.namespacePath_key.namespacePath}::${where.namespacePath_key.key}`;
      const val = storeMap.get(k);
      return val ? { value: val, expiresAt: null } : null;
    }),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const k = `${where.namespacePath_key.namespacePath}::${where.namespacePath_key.key}`;
      storeMap.set(k, (update ?? create).value);
      return {};
    }),
  },
  user: { findUnique: jest.fn(async () => ({ isChild: false })) },
  crossModelChat: {
    findUnique: jest.fn(async () => ({ id: 'chat-1', ghostMode: false, isSupervisor: false, isProjectSupervisor: false })),
  },
  chatCodingState: { findUnique: jest.fn(async () => null) },
  pendingChatMessage: { count: jest.fn(async () => 0) },
  activity: { create: jest.fn(async () => ({})) },
  crossModelMessage: {
    findMany: jest.fn(async ({ where }: any) => {
      let rows = liveRows.filter((r) => r.chatId === where.chatId);
      if (where.OR) {
        const gt = where.OR[0]?.createdAt?.gt as Date | undefined;
        if (gt) rows = rows.filter((r) => r.createdAt.getTime() > gt.getTime());
      }
      if (where.role) rows = rows.filter((r) => r.role === where.role);
      return [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    }),
    findUnique: jest.fn(async ({ where }: any) => liveRows.find((r) => r.id === where.id) ?? null),
    deleteMany: jest.fn(async ({ where }: any) => {
      const ids = new Set<string>(where.id.in);
      const before = liveRows.length;
      liveRows = liveRows.filter((r) => !ids.has(r.id));
      return { count: before - liveRows.length };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = liveRows.find((r) => r.id === where.id);
      if (row) {
        if (data.content !== undefined) row.content = data.content;
        if (data.metadata !== undefined) row.metadata = data.metadata;
      }
      return row;
    }),
    create: jest.fn(async ({ data }: any) => {
      const row = {
        id: data.id,
        chatId: data.chatId,
        role: data.role,
        content: data.content,
        metadata: data.metadata ?? null,
        createdAt: data.createdAt instanceof Date ? data.createdAt : new Date(),
      };
      liveRows.push(row);
      return row;
    }),
  },
  $transaction: jest.fn(async (fn: any) => fn({ ...mockPrisma, $queryRaw: jest.fn(async () => []) })),
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../digby.service', () => ({
  __esModule: true,
  default: { getChatAccess: (...a: any[]) => (mockChatAccess as any)(...a) },
}));
jest.mock('../chat-agent/chat-busy', () => ({
  isChatBusy: (...a: any[]) => (mockIsChatBusy as any)(...a),
}));

import {
  applyArchiveToBranchesDoc,
  archiveBranchSnapshot,
  listChatBranches,
  switchChatBranch,
} from './chat-branches.service';

beforeEach(() => {
  storeMap.clear();
  liveRows = [];
  jest.clearAllMocks();
  mockChatAccess.mockResolvedValue({ access: 'owner', exists: true });
  mockIsChatBusy.mockResolvedValue(false);
});

describe('chat-branches.service (SOTA Phase 4A)', () => {
  it('archives outgoing branch versions cleanly and preserves multiple regenerations', () => {
    const t0 = '2026-12-21T01:00:00.000Z';
    const doc1 = applyArchiveToBranchesDoc({ v: 1, slots: {} }, {
      anchorMessageId: 'u-1',
      kind: 'regenerate',
      previousAnchorContent: 'Explain caching',
      previousAnchorMetadata: null,
      nextAnchorContent: 'Explain caching',
      nextAnchorMetadata: null,
      outgoingTail: [{ id: 'a-1', role: 'assistant', content: 'First answer', metadata: null, createdAt: t0 }],
      nowIso: t0,
    });
    expect(doc1.slots['u-1'].versions).toHaveLength(2);
    expect(doc1.slots['u-1'].activeIndex).toBe(1);
    expect(doc1.slots['u-1'].versions[0].tail[0].content).toBe('First answer');

    const doc2 = applyArchiveToBranchesDoc(doc1, {
      anchorMessageId: 'u-1',
      kind: 'regenerate',
      previousAnchorContent: 'Explain caching',
      previousAnchorMetadata: null,
      nextAnchorContent: 'Explain caching',
      nextAnchorMetadata: null,
      outgoingTail: [{ id: 'a-2', role: 'assistant', content: 'Second answer', metadata: null, createdAt: t0 }],
      nowIso: '2026-12-21T01:01:00.000Z',
    });
    expect(doc2.slots['u-1'].versions).toHaveLength(3);
    expect(doc2.slots['u-1'].activeIndex).toBe(2);
    expect(doc2.slots['u-1'].versions[0].tail[0].content).toBe('First answer');
    expect(doc2.slots['u-1'].versions[1].tail[0].content).toBe('Second answer');
  });

  it('never archives branch snapshots for ghost chats', async () => {
    const saved = await archiveBranchSnapshot({
      chatId: 'chat-ghost',
      ghostMode: true,
      anchorMessageId: 'u-1',
      kind: 'regenerate',
      previousAnchorContent: 'secret',
      previousAnchorMetadata: null,
      nextAnchorContent: 'secret',
      nextAnchorMetadata: null,
      outgoingTail: [{ id: 'a-1', role: 'assistant', content: 'private reply', createdAt: new Date() }],
    });
    expect(saved).toBe(false);
    expect(storeMap.size).toBe(0);
  });

  it('switches cleanly back and forth between sibling branches without losing follow-up turns', async () => {
    const u1Time = new Date('2026-12-21T01:00:00.000Z');
    const a1Time = new Date('2026-12-21T01:00:05.000Z');
    const a2Time = new Date('2026-12-21T01:01:05.000Z');
    const u2Time = new Date('2026-12-21T01:01:10.000Z');

    // Archive branch 0 (`a-1`) when user regenerated to branch 1.
    await archiveBranchSnapshot({
      chatId: 'chat-1',
      ghostMode: false,
      anchorMessageId: 'u-1',
      kind: 'regenerate',
      previousAnchorContent: 'Hello',
      previousAnchorMetadata: null,
      nextAnchorContent: 'Hello',
      nextAnchorMetadata: null,
      outgoingTail: [{ id: 'a-1', role: 'assistant', content: 'Answer V1', createdAt: a1Time }],
    });

    // Live chat now has branch 1 (`a-2`) plus a follow-up user turn (`u-2`).
    liveRows = [
      { id: 'u-1', chatId: 'chat-1', role: 'user', content: 'Hello', metadata: null, createdAt: u1Time },
      { id: 'a-2', chatId: 'chat-1', role: 'assistant', content: 'Answer V2', metadata: null, createdAt: a2Time },
      { id: 'u-2', chatId: 'chat-1', role: 'user', content: 'Follow up on V2', metadata: null, createdAt: u2Time },
    ];

    const before = await listChatBranches({ userId: 'user-1', chatId: 'chat-1' });
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ anchorMessageId: 'u-1', targetMessageId: 'a-2', activeIndex: 1, total: 2 });

    // Switch back to branch 0 — restores `a-1` and preserves `a-2` + `u-2` in branch 1.
    const sw0 = await switchChatBranch({ userId: 'user-1', chatId: 'chat-1', anchorMessageId: 'u-1', index: 0 });
    expect(sw0.slot.activeIndex).toBe(0);
    expect(sw0.slot.targetMessageId).toBe('a-1');
    expect(liveRows.map((r) => r.content)).toEqual(['Hello', 'Answer V1']);

    // Switch forward to branch 1 again — both `a-2` and `u-2` return intact!
    const sw1 = await switchChatBranch({ userId: 'user-1', chatId: 'chat-1', anchorMessageId: 'u-1', index: 1 });
    expect(sw1.slot.activeIndex).toBe(1);
    expect(liveRows.map((r) => r.content)).toEqual(['Hello', 'Answer V2', 'Follow up on V2']);
  });

  it('refuses switching while the chat is busy (409)', async () => {
    mockIsChatBusy.mockResolvedValueOnce(true);
    await expect(
      switchChatBranch({ userId: 'user-1', chatId: 'chat-1', anchorMessageId: 'u-1', index: 0 }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});
