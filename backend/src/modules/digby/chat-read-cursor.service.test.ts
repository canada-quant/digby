const mockFindFirst = jest.fn();
const mockStoreGet = jest.fn();
const mockStorePut = jest.fn();

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    crossModelMessage: {
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
    },
  },
}));

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: {
    warn: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('./memory/context-store', () => ({
  __esModule: true,
  storeGet: (...args: unknown[]) => mockStoreGet(...args),
  storePut: (...args: unknown[]) => mockStorePut(...args),
}));

import {
  getChatReadCursor,
  mergeChatReadCursors,
  parseChatReadCursor,
  sameChatReadCursor,
  updateChatReadCursor,
  type ChatReadCursor,
} from './chat-read-cursor.service';

describe('chat-read-cursor pure helpers', () => {
  it('parses valid cursors and drops malformed values safely', () => {
    expect(parseChatReadCursor(null)).toBeNull();
    expect(parseChatReadCursor({})).toBeNull();
    expect(parseChatReadCursor({ lastReadMessageId: '', lastReadAt: 'nope' })).toBeNull();

    const parsed = parseChatReadCursor({
      lastReadMessageId: 'msg-1',
      lastReadAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:05:00.000Z',
    });
    expect(parsed).toEqual({
      lastReadMessageId: 'msg-1',
      lastReadAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:05:00.000Z',
    });
  });

  it('merges read cursors monotonically forward (never regresses when re-reading older scroll)', () => {
    const older: ChatReadCursor = {
      lastReadMessageId: 'msg-10',
      lastReadAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:01:00.000Z',
    };
    const newer: ChatReadCursor = {
      lastReadMessageId: 'msg-18',
      lastReadAt: '2026-12-08T10:15:00.000Z',
      updatedAt: '2026-12-08T10:16:00.000Z',
    };

    expect(mergeChatReadCursors(older, newer)).toEqual(newer);
    expect(mergeChatReadCursors(newer, older)).toEqual(newer);
    expect(mergeChatReadCursors(null, older)).toEqual(older);
    expect(mergeChatReadCursors(older, null)).toEqual(older);
  });

  it('breaks equal-millisecond ties by newer updatedAt', () => {
    const a: ChatReadCursor = {
      lastReadMessageId: 'msg-1',
      lastReadAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:00:01.000Z',
    };
    const b: ChatReadCursor = {
      lastReadMessageId: 'msg-2',
      lastReadAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:00:05.000Z',
    };
    expect(mergeChatReadCursors(a, b)).toEqual(b);
    expect(mergeChatReadCursors(b, a)).toEqual(b);
  });

  it('detects unchanged cursors to avoid redundant writes', () => {
    const a: ChatReadCursor = {
      lastReadMessageId: 'msg-1',
      lastReadAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:00:01.000Z',
    };
    const b: ChatReadCursor = { ...a, updatedAt: '2026-12-08T10:05:00.000Z' };
    expect(sameChatReadCursor(a, b)).toBe(true);
    expect(sameChatReadCursor(a, { ...a, lastReadMessageId: 'msg-2' })).toBe(false);
  });
});

describe('chat-read-cursor store service', () => {
  beforeEach(() => {
    mockFindFirst.mockReset();
    mockStoreGet.mockReset();
    mockStorePut.mockReset();
  });

  it('resolves canonical DB timestamp for persisted message IDs and advances monotonically', async () => {
    mockStoreGet.mockResolvedValue({
      lastReadMessageId: '11111111-1111-4111-8111-111111111111',
      lastReadAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:00:05.000Z',
    });
    mockFindFirst.mockResolvedValue({
      id: '22222222-2222-4222-8222-222222222222',
      createdAt: new Date('2026-12-08T10:15:00.000Z'),
    });
    mockStorePut.mockResolvedValue(undefined);

    const saved = await updateChatReadCursor('user-1', 'chat-1', {
      lastReadMessageId: '22222222-2222-4222-8222-222222222222',
      lastReadAt: '2026-12-08T10:14:00.000Z',
    });

    expect(saved?.lastReadMessageId).toBe('22222222-2222-4222-8222-222222222222');
    expect(saved?.lastReadAt).toBe('2026-12-08T10:15:00.000Z');
    expect(mockStorePut).toHaveBeenCalledTimes(1);
  });

  it('does not regress or rewrite when incoming cursor is older than stored cursor', async () => {
    const existing: ChatReadCursor = {
      lastReadMessageId: '22222222-2222-4222-8222-222222222222',
      lastReadAt: '2026-12-08T10:15:00.000Z',
      updatedAt: '2026-12-08T10:16:00.000Z',
    };
    mockStoreGet.mockResolvedValue(existing);
    mockFindFirst.mockResolvedValue({
      id: '11111111-1111-4111-8111-111111111111',
      createdAt: new Date('2026-12-08T10:00:00.000Z'),
    });

    const saved = await updateChatReadCursor('user-1', 'chat-1', {
      lastReadMessageId: '11111111-1111-4111-8111-111111111111',
    });

    expect(saved).toEqual(existing);
    expect(mockStorePut).not.toHaveBeenCalled();
  });

  it('fails open to null if store read throws', async () => {
    mockStoreGet.mockRejectedValue(new Error('db busy'));
    expect(await getChatReadCursor('user-1', 'chat-1')).toBeNull();
  });
});
