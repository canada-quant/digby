/**
 * AGT-3 — Microsoft token storage and refresh: encrypted at rest with the
 * Google helper (round-trip through the REAL crypto), refresh rotates and
 * stores the new refresh token, invalid_grant removes the dead connection,
 * a rejected app latches refreshes off, concurrent refreshes share one call.
 */
const store = new Map<string, any>();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    microsoftOAuthToken: {
      findUnique: jest.fn(async ({ where }: any) => [...store.values()].find((r) => r.userId === where.userId) ?? null),
      update: jest.fn(async ({ where, data }: any) => { const r = store.get(where.id); Object.assign(r, data); return r; }),
      delete: jest.fn(async ({ where }: any) => { const r = store.get(where.id); store.delete(where.id); return r; }),
    },
  },
}));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockInvalidate = jest.fn(async () => undefined);
jest.mock('../langgraph/integration-status-cache', () => ({ invalidateIntegrationStatusCache: (...a: any[]) => (mockInvalidate as any)(...a) }));

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { encrypt, decrypt } from '../google/crypto';
import { getValidMicrosoftToken, refreshMicrosoftToken, __resetMicrosoftTokenStateForTests, microsoftClientLatched } from './token-manager';
import { makeFakeFetch } from './__fixtures__/fake-fetch';
import { FAKE_ACCESS_TOKEN, FAKE_REFRESH_TOKEN, tokenResponse } from './__fixtures__/graph-fixtures';

const realFetch = globalThis.fetch;
const KEY = 'a'.repeat(64); // test-only key, the crypto.test.ts convention

function seed(over: Record<string, any> = {}) {
  const row = {
    id: 'ms-row-1', userId: 'u1',
    accessToken: encrypt('test-old-access-token'), refreshToken: encrypt(FAKE_REFRESH_TOKEN),
    expiresAt: new Date(Date.now() + 60 * 60_000), scopes: ['offline_access', 'user.read', 'mail.readwrite', 'mail.send'],
    email: 'test.user@contoso.example', displayName: 'Test User', disabledFeatures: [], createdAt: new Date(),
    ...over,
  };
  store.set(row.id, row);
  return row;
}

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
  __resetMicrosoftTokenStateForTests();
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = KEY;
  process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
  delete process.env.MS_GRAPH_CLIENT_SECRET;
  delete process.env.MS_GRAPH_TENANT;
  delete process.env.MS_REFRESH_LATCH_MS;
});
afterEach(() => { globalThis.fetch = realFetch; });
afterAll(() => { delete process.env.MS_GRAPH_CLIENT_ID; delete process.env.GOOGLE_TOKEN_ENCRYPTION_KEY; });

describe('encryption at rest', () => {
  it('stored tokens are ciphertext that only the shared helper turns back into the token', () => {
    const row = seed();
    expect(row.refreshToken).not.toContain(FAKE_REFRESH_TOKEN);
    expect(decrypt(row.refreshToken)).toBe(FAKE_REFRESH_TOKEN);
    process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'b'.repeat(64); // a different key cannot read it
    expect(() => decrypt(row.refreshToken)).toThrow();
  });
});

describe('getValidMicrosoftToken', () => {
  it('not configured / not connected are distinct, actionable answers', async () => {
    delete process.env.MS_GRAPH_CLIENT_ID;
    expect(await getValidMicrosoftToken('u1')).toMatchObject({ ok: false, reason: 'not_configured' });
    process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
    expect(await getValidMicrosoftToken('u1')).toMatchObject({ ok: false, reason: 'not_connected' });
  });
  it('a fresh token is decrypted and returned without a network call', async () => {
    seed();
    const fake = makeFakeFetch([]);
    globalThis.fetch = fake.fetch;
    const r = await getValidMicrosoftToken('u1');
    expect(r).toMatchObject({ ok: true, token: 'test-old-access-token' });
    expect(fake.calls).toHaveLength(0);
  });
  it('near expiry → refresh: posts the refresh grant, stores the NEW access + rotated refresh token encrypted', async () => {
    seed({ expiresAt: new Date(Date.now() + 60_000) });
    process.env.MS_GRAPH_CLIENT_SECRET = 'test-client-secret';
    const fake = makeFakeFetch([{ method: 'POST', match: /login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/token$/, json: tokenResponse({ refresh_token: 'test-rotated-refresh-token' }) }]);
    globalThis.fetch = fake.fetch;
    const r = await getValidMicrosoftToken('u1');
    expect(r).toMatchObject({ ok: true, token: FAKE_ACCESS_TOKEN });
    const form = new URLSearchParams(fake.calls[0].body);
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe(FAKE_REFRESH_TOKEN);
    expect(form.get('client_id')).toBe('test-client-id');
    expect(form.get('client_secret')).toBe('test-client-secret');
    expect(form.get('scope')).toBe('offline_access User.Read Mail.ReadWrite Mail.Send');
    const row = store.get('ms-row-1');
    expect(decrypt(row.accessToken)).toBe(FAKE_ACCESS_TOKEN);
    expect(decrypt(row.refreshToken)).toBe('test-rotated-refresh-token');
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3000 * 1000);
    expect(row.scopes).toContain('files.readwrite.all');
  });
  it('a public client (no secret) refreshes without client_secret; a single-tenant authority is used', async () => {
    seed({ expiresAt: new Date(Date.now() - 1000) });
    process.env.MS_GRAPH_TENANT = 'contoso.example';
    const fake = makeFakeFetch([{ method: 'POST', match: /\/contoso\.example\/oauth2\/v2\.0\/token$/, json: tokenResponse() }]);
    globalThis.fetch = fake.fetch;
    expect(await getValidMicrosoftToken('u1')).toMatchObject({ ok: true });
    expect(new URLSearchParams(fake.calls[0].body).has('client_secret')).toBe(false);
  });
  it('invalid_grant: the dead connection is deleted and the status cache dropped (user reconnects)', async () => {
    seed({ expiresAt: new Date(Date.now() - 1000) });
    globalThis.fetch = makeFakeFetch([{ method: 'POST', match: /token$/, status: 400, json: { error: 'invalid_grant', error_description: 'AADSTS700082: The refresh token has expired.' } }]).fetch;
    expect(await getValidMicrosoftToken('u1')).toMatchObject({ ok: false, reason: 'refresh_failed' });
    expect(store.size).toBe(0);
    expect(mockInvalidate).toHaveBeenCalledWith('u1');
  });
  it('invalid_client latches refreshes off with ONE error and keeps the user\'s row', async () => {
    seed({ expiresAt: new Date(Date.now() - 1000) });
    const fake = makeFakeFetch([{ method: 'POST', match: /token$/, status: 401, json: { error: 'invalid_client', error_description: 'AADSTS7000222: client secret expired' }, sticky: true }]);
    globalThis.fetch = fake.fetch;
    expect(await getValidMicrosoftToken('u1')).toMatchObject({ ok: false, reason: 'refresh_failed' });
    expect(microsoftClientLatched()).toBe(true);
    expect(await getValidMicrosoftToken('u1')).toMatchObject({ ok: false });
    expect(fake.calls).toHaveLength(1); // latched: no second attempt
    expect((logger.error as jest.Mock).mock.calls.filter((c) => /client id\/secret is rejected/.test(String(c[0])))).toHaveLength(1);
    expect(store.size).toBe(1);
  });
  it('a transient failure keeps the row and answers refresh_failed', async () => {
    seed({ expiresAt: new Date(Date.now() - 1000) });
    globalThis.fetch = makeFakeFetch([{ method: 'POST', match: /token$/, throws: new Error('ECONNRESET') }]).fetch;
    expect(await getValidMicrosoftToken('u1')).toMatchObject({ ok: false, reason: 'refresh_failed' });
    expect(store.size).toBe(1);
  });
  it('concurrent refreshes of one row share a single request', async () => {
    const row = seed({ expiresAt: new Date(Date.now() - 1000) });
    const fake = makeFakeFetch([{ method: 'POST', match: /token$/, json: tokenResponse() }]);
    globalThis.fetch = fake.fetch;
    const [a, b] = await Promise.all([refreshMicrosoftToken(row as any), refreshMicrosoftToken(row as any)]);
    expect(a).toBe(FAKE_ACCESS_TOKEN);
    expect(b).toBe(FAKE_ACCESS_TOKEN);
    expect(fake.calls).toHaveLength(1);
    expect((prisma as any).microsoftOAuthToken.update).toHaveBeenCalledTimes(1);
  });
});
