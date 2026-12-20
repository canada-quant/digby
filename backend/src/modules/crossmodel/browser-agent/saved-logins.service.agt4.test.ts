/**
 * AGT-4 — saved logins persistence (saved-logins.service.ts) with the REAL
 * stored-API-key helper (coding/credentials.service encryptValue/decryptValue).
 *
 * Pins:
 *  - ENCRYPTION ROUND-TRIP: the stored secretEnc is not the password, decrypts
 *    back to it, and is never part of the public shape;
 *  - one row per user + origin (an upsert keyed on userId_origin);
 *  - GHOST: chatAllowsSave is false for a ghost chat, a chat-less run and a
 *    chat that is not the caller's; true for the caller's normal chat;
 *  - delete is scoped by user (another user's id → 404);
 *  - canonicalOrigin normalises and refuses non-web schemes.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'jwt-secret-for-agt4-tests-only';

const mockUpsert = jest.fn();
const mockDeleteMany = jest.fn();
const mockChatFind = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    savedLogin: { upsert: (...a: any[]) => mockUpsert(...a), deleteMany: (...a: any[]) => mockDeleteMany(...a) },
    crossModelChat: { findFirst: (...a: any[]) => mockChatFind(...a) },
  },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { canonicalOrigin, chatAllowsSave, deleteSavedLogin, revealSavedLoginSecret, saveLogin } from './saved-logins.service';
import { decryptValue } from '../../digby/coding/credentials.service';
import { TEST_EMAIL, TEST_PASSWORD } from './agt4.testkit';

beforeEach(() => {
  jest.clearAllMocks();
  mockUpsert.mockImplementation(async ({ create }: any) => ({ id: 'sl_1', origin: create.origin, username: create.username, createdAt: new Date(), lastUsedAt: null }));
});

describe('saveLogin — encryption at rest', () => {
  it('stores the password encrypted with the stored-API-key helper, and it round-trips', async () => {
    const dto = await saveLogin({ userId: 'user-a', origin: 'https://login.example.test', username: TEST_EMAIL, password: TEST_PASSWORD });
    const arg = mockUpsert.mock.calls[0][0];
    expect(arg.where).toEqual({ userId_origin: { userId: 'user-a', origin: 'https://login.example.test' } });
    expect(arg.create.secretEnc).not.toContain(TEST_PASSWORD);
    expect(arg.create.secretEnc).toBe(arg.update.secretEnc);
    expect(decryptValue(arg.create.secretEnc)).toBe(TEST_PASSWORD);
    expect(await revealSavedLoginSecret(arg.create.secretEnc)).toBe(TEST_PASSWORD);
    expect(arg.select).not.toHaveProperty('secretEnc');
    expect(dto).not.toHaveProperty('secretEnc');
  });

  it('two saves of the same password produce different ciphertexts (fresh IV)', async () => {
    await saveLogin({ userId: 'user-a', origin: 'https://login.example.test', username: TEST_EMAIL, password: TEST_PASSWORD });
    await saveLogin({ userId: 'user-a', origin: 'https://login.example.test', username: TEST_EMAIL, password: TEST_PASSWORD });
    expect(mockUpsert.mock.calls[0][0].create.secretEnc).not.toBe(mockUpsert.mock.calls[1][0].create.secretEnc);
  });

  it('an undecryptable secret reveals as null (re-enter), never throws', async () => {
    expect(await revealSavedLoginSecret('not-a-ciphertext')).toBeNull();
  });
});

describe('chatAllowsSave — ghost chats never save', () => {
  it('is false for a ghost chat', async () => {
    mockChatFind.mockResolvedValue({ ghostMode: true });
    expect(await chatAllowsSave('user-a', 'chat-ghost')).toBe(false);
    expect(mockChatFind).toHaveBeenCalledWith({ where: { id: 'chat-ghost', userId: 'user-a' }, select: { ghostMode: true } });
  });
  it('is false for a chat-less run and for a chat that is not the caller\'s', async () => {
    expect(await chatAllowsSave('user-a', null)).toBe(false);
    mockChatFind.mockResolvedValue(null);
    expect(await chatAllowsSave('user-a', 'someone-elses-chat')).toBe(false);
  });
  it('is false when the lookup fails (fail closed), true for the caller\'s normal chat', async () => {
    mockChatFind.mockRejectedValueOnce(new Error('db down'));
    expect(await chatAllowsSave('user-a', 'chat-a')).toBe(false);
    mockChatFind.mockResolvedValue({ ghostMode: false });
    expect(await chatAllowsSave('user-a', 'chat-a')).toBe(true);
  });
});

describe('deleteSavedLogin', () => {
  it('is scoped by user — a stranger\'s id is a 404', async () => {
    mockDeleteMany.mockResolvedValue({ count: 0 });
    await expect(deleteSavedLogin('user-b', 'sl_1')).rejects.toMatchObject({ statusCode: 404 });
    expect(mockDeleteMany).toHaveBeenCalledWith({ where: { id: 'sl_1', userId: 'user-b' } });
  });
});

describe('canonicalOrigin', () => {
  it('normalises and refuses non-web schemes', () => {
    expect(canonicalOrigin('https://Login.Example.test:443/signin?x=1')).toBe('https://login.example.test');
    expect(canonicalOrigin('http://localhost:8080/a')).toBe('http://localhost:8080');
    expect(canonicalOrigin('javascript:alert(1)')).toBeNull();
    expect(canonicalOrigin('')).toBeNull();
    expect(canonicalOrigin(undefined)).toBeNull();
  });
});
