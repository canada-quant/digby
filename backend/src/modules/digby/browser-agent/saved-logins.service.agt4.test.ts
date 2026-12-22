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

const mockFindFirst = jest.fn();
const mockUpsert = jest.fn();
const mockDeleteMany = jest.fn();
const mockUpdateMany = jest.fn();
const mockChatFind = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    savedLogin: {
      findFirst: (...a: any[]) => mockFindFirst(...a),
      upsert: (...a: any[]) => mockUpsert(...a),
      deleteMany: (...a: any[]) => mockDeleteMany(...a),
      updateMany: (...a: any[]) => mockUpdateMany(...a),
    },
    crossModelChat: { findFirst: (...a: any[]) => mockChatFind(...a) },
  },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  canonicalOrigin, chatAllowsSave, deleteSavedLogin, encryptTotpSecret, generateSavedLoginTotp,
  revealSavedLoginSecret, revealSavedLoginTotpSecret, saveLogin, setSavedLoginTotp,
} from './saved-logins.service';
import { decryptValue } from '../coding/credentials.service';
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

describe('TOTP secret vault encryption & live RFC 6238 minting', () => {
  const TEST_TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 6238 SHA1 test vector ("12345678901234567890")

  it('encrypts password + TOTP secret inside versioned secretEnc envelope and mints valid RFC 6238 codes', async () => {
    await saveLogin({
      userId: 'user-a',
      origin: 'https://2fa.example.test',
      username: TEST_EMAIL,
      password: TEST_PASSWORD,
      totpSecret: TEST_TOTP,
    });
    const secretEnc = mockUpsert.mock.calls[0][0].create.secretEnc;
    expect(secretEnc).not.toContain(TEST_PASSWORD);
    expect(secretEnc).not.toContain(TEST_TOTP);
    expect(await revealSavedLoginSecret(secretEnc)).toBe(TEST_PASSWORD);
    expect(await revealSavedLoginTotpSecret({ secretEnc })).toBe(TEST_TOTP);
    const minted = await generateSavedLoginTotp({ secretEnc }, { timestampMs: 59_000 });
    expect(minted).toMatchObject({ code: '287082', periodSec: 30, digits: 6 });
  });

  it('rejects invalid TOTP secrets before writing to the database', async () => {
    await expect(
      saveLogin({
        userId: 'user-a',
        origin: 'https://2fa.example.test',
        username: TEST_EMAIL,
        password: TEST_PASSWORD,
        totpSecret: 'not-valid-base32!!!',
      }),
    ).rejects.toThrow();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('supports standalone totpSecretEnc and setSavedLoginTotp updates scoped by user', async () => {
    const totpSecretEnc = await encryptTotpSecret(TEST_TOTP);
    expect(totpSecretEnc).not.toContain(TEST_TOTP);
    const minted = await generateSavedLoginTotp({ totpSecretEnc }, { timestampMs: 59_000 });
    expect(minted?.code).toBe('287082');

    // Attach TOTP onto an existing password-only row
    await saveLogin({ userId: 'user-a', origin: 'https://login.example.test', username: TEST_EMAIL, password: TEST_PASSWORD });
    const origSecretEnc = mockUpsert.mock.calls[0][0].create.secretEnc;
    mockFindFirst.mockResolvedValueOnce({ id: 'sl_1', secretEnc: origSecretEnc });
    mockUpdateMany.mockResolvedValueOnce({ count: 1 });
    await setSavedLoginTotp('user-a', 'sl_1', TEST_TOTP);
    const newEnc = mockUpdateMany.mock.calls[0][0].data.secretEnc;
    expect(await revealSavedLoginSecret(newEnc)).toBe(TEST_PASSWORD);
    expect((await generateSavedLoginTotp({ secretEnc: newEnc }, { timestampMs: 59_000 }))?.code).toBe('287082');
  });
});
