/**
 * AGT-3 — the connect flow: state + PKCE (S256 over the stored verifier),
 * single-use state, callback errors mapped to a fixed reason vocabulary, the
 * code exchange carrying the verifier, encrypted storage, status, per-feature
 * toggles and disconnect.
 */
import { createHash } from 'crypto';

const store = new Map<string, any>();
const kv = new Map<string, { v: string; ttl: number }>();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    microsoftOAuthToken: {
      findUnique: jest.fn(async ({ where, select }: any) => {
        const r = store.get(where.userId) ?? null;
        if (!r || !select) return r;
        return Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]));
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const prev = store.get(where.userId);
        const row = prev ? { ...prev, ...update } : { id: 'ms-row-1', createdAt: new Date('2026-11-19T10:00:00Z'), ...create };
        store.set(where.userId, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = [...store.values()].find((r) => r.id === where.id);
        Object.assign(row, data);
        return row;
      }),
      deleteMany: jest.fn(async ({ where }: any) => ({ count: store.delete(where.userId) ? 1 : 0 })),
    },
  },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    setEx: jest.fn(async (k: string, ttl: number, v: string) => { kv.set(k, { v, ttl }); }),
    getDel: jest.fn(async (k: string) => { const e = kv.get(k); kv.delete(k); return e?.v ?? null; }),
  },
}));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockInvalidate = jest.fn(async () => undefined);
jest.mock('../langgraph/integration-status-cache', () => ({ invalidateIntegrationStatusCache: (...a: any[]) => (mockInvalidate as any)(...a) }));
jest.mock('../integration-health', () => ({ getReadHealth: jest.fn(async () => null), recordReadOutcome: jest.fn(async () => undefined) }));

import controller, { callbackErrorReason, codeChallengeFromVerifier } from './microsoft-oauth.controller';
import { decrypt } from '../google/crypto';
import { makeFakeFetch } from './__fixtures__/fake-fetch';
import { FAKE_ACCESS_TOKEN, FAKE_REFRESH_TOKEN, FAKE_CODE, tokenResponse, me } from './__fixtures__/graph-fixtures';

const realFetch = globalThis.fetch;
const FRONT = 'https://digby.example.test';

function mockRes() {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.redirect = jest.fn(() => res);
  return res;
}
const req = (over: any = {}) => ({ query: {}, body: {}, user: { id: 'u1' }, ...over }) as any;
const next = jest.fn();
const redirectOf = (res: any) => String(res.redirect.mock.calls[0]?.[0] ?? '');

async function start(query: any = {}): Promise<{ url: URL; state: string; stored: any }> {
  const res = mockRes();
  await controller.startAuth(req({ query }), res, next);
  const url = new URL(redirectOf(res));
  const state = url.searchParams.get('state')!;
  const stored = JSON.parse(kv.get(`ms_oauth_state:${state}`)!.v);
  return { url, state, stored };
}

beforeEach(() => {
  store.clear();
  kv.clear();
  jest.clearAllMocks();
  process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
  process.env.FRONTEND_URL = FRONT;
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
  for (const k of ['MS_GRAPH_CLIENT_SECRET', 'MS_GRAPH_TENANT', 'MS_GRAPH_FEATURES', 'MS_GRAPH_EXTRA_SCOPES', 'MS_GRAPH_REDIRECT_URI']) delete process.env[k];
});
afterEach(() => { globalThis.fetch = realFetch; });
afterAll(() => { for (const k of ['MS_GRAPH_CLIENT_ID', 'FRONTEND_URL', 'GOOGLE_TOKEN_ENCRYPTION_KEY']) delete process.env[k]; });

describe('startAuth — state + PKCE', () => {
  it('401s without a user', async () => {
    const res = mockRes();
    await controller.startAuth(req({ user: undefined }), res, next);
    expect(res.status).toHaveBeenCalledWith(401);
  });
  it('off (no client id) → the not_configured redirect, nothing stored', async () => {
    delete process.env.MS_GRAPH_CLIENT_ID;
    const res = mockRes();
    await controller.startAuth(req(), res, next);
    expect(redirectOf(res)).toBe(`${FRONT}/account?tab=integrations&microsoft=not_configured`);
    expect(kv.size).toBe(0);
  });
  it('a malformed tenant is not_configured (reason=tenant), never a silent fallback to common', async () => {
    process.env.MS_GRAPH_TENANT = 'bad tenant';
    const res = mockRes();
    await controller.startAuth(req(), res, next);
    expect(redirectOf(res)).toContain('microsoft=not_configured&reason=tenant');
  });
  it('redirects to the v2.0 authorize endpoint with S256 PKCE over the server-side verifier and a 10-minute single-use state', async () => {
    const { url, state, stored } = await start();
    expect(`${url.origin}${url.pathname}`).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    expect(url.searchParams.get('client_id')).toBe('test-client-id');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(`${FRONT}/api/crossmodel/microsoft/callback`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(state).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.userId).toBe('u1');
    expect(stored.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(stored.codeVerifier).digest('base64url'));
    expect(url.searchParams.get('code_challenge')).toBe(codeChallengeFromVerifier(stored.codeVerifier));
    expect(url.toString()).not.toContain(stored.codeVerifier); // the verifier never leaves the server
    expect(kv.get(`ms_oauth_state:${state}`)!.ttl).toBe(600);
    expect(url.searchParams.get('scope')).toBe('offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send Chat.ReadWrite Files.ReadWrite.All Sites.Read.All');
  });
  it('?features narrows the consent; the admin list caps it', async () => {
    process.env.MS_GRAPH_FEATURES = 'mail,calendar';
    const { url, stored } = await start({ features: 'mail,teams' });
    expect(url.searchParams.get('scope')).toBe('offline_access User.Read Mail.ReadWrite Mail.Send');
    expect(stored.features).toEqual(['mail']);
  });
  it('a single-tenant authority is used verbatim', async () => {
    process.env.MS_GRAPH_TENANT = '11111111-2222-3333-4444-555555555555';
    const { url } = await start();
    expect(url.pathname).toBe('/11111111-2222-3333-4444-555555555555/oauth2/v2.0/authorize');
  });
});

describe('handleCallback', () => {
  const callback = async (query: any) => { const res = mockRes(); await controller.handleCallback(req({ query, user: undefined }), res, next); return redirectOf(res); };
  const err = (reason: string) => `${FRONT}/account?tab=integrations&microsoft=error&reason=${reason}`;

  it('maps identity-platform errors to a fixed vocabulary (never the raw description) and burns the state', async () => {
    const { state } = await start();
    expect(await callback({ error: 'access_denied', error_description: 'AADSTS65004: User declined to consent.', state })).toBe(err('access_denied'));
    expect(kv.has(`ms_oauth_state:${state}`)).toBe(false);
    expect(await callback({ error: 'consent_required', error_description: 'AADSTS65001: The user or administrator has not consented' })).toBe(err('admin_consent_required'));
    expect(callbackErrorReason('invalid_request', 'AADSTS50194: Application is not configured as a multi-tenant application.')).toBe('tenant_not_allowed');
    expect(callbackErrorReason('server_error', 'trace id 123')).toBe('oauth_error');
  });
  it('missing code / unknown state / replayed state are refused before any token call', async () => {
    const fake = makeFakeFetch([]);
    globalThis.fetch = fake.fetch;
    expect(await callback({ state: 'a'.repeat(64) })).toBe(err('missing_code'));
    expect(await callback({ code: FAKE_CODE, state: 'f'.repeat(64) })).toBe(err('invalid_state'));
    expect(await callback({ code: FAKE_CODE, state: '../../etc' })).toBe(err('invalid_state'));
    expect(fake.calls).toHaveLength(0);
  });
  it('exchanges the code WITH the PKCE verifier (and the secret when set), stores encrypted tokens, redirects connected', async () => {
    process.env.MS_GRAPH_CLIENT_SECRET = 'test-client-secret';
    const { state, stored } = await start();
    const fake = makeFakeFetch([
      { method: 'POST', match: /login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/token$/, json: tokenResponse() },
      { match: /graph\.microsoft\.com\/v1\.0\/me\?/, json: me },
    ]);
    globalThis.fetch = fake.fetch;
    expect(await callback({ code: FAKE_CODE, state })).toBe(`${FRONT}/account?tab=integrations&microsoft=connected`);
    const form = new URLSearchParams(fake.calls[0].body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe(FAKE_CODE);
    expect(form.get('code_verifier')).toBe(stored.codeVerifier);
    expect(form.get('client_secret')).toBe('test-client-secret');
    expect(form.get('redirect_uri')).toBe(`${FRONT}/api/crossmodel/microsoft/callback`);
    expect(fake.calls[1].headers.authorization).toBe(`Bearer ${FAKE_ACCESS_TOKEN}`);
    const row = store.get('u1');
    expect(row.accessToken).not.toContain(FAKE_ACCESS_TOKEN);
    expect(decrypt(row.accessToken)).toBe(FAKE_ACCESS_TOKEN);
    expect(decrypt(row.refreshToken)).toBe(FAKE_REFRESH_TOKEN);
    expect(row).toMatchObject({ email: 'test.user@contoso.example', displayName: 'Test User' });
    expect(row.scopes).toEqual(expect.arrayContaining(['mail.send', 'files.readwrite.all', 'offline_access']));
    expect(mockInvalidate).toHaveBeenCalledWith('u1');
    // single use: the same state cannot be redeemed twice
    expect(await callback({ code: FAKE_CODE, state })).toBe(err('invalid_state'));
  });
  it('a public client omits client_secret', async () => {
    const { state } = await start();
    const fake = makeFakeFetch([{ method: 'POST', match: /token$/, json: tokenResponse() }, { match: /\/me\?/, json: me }]);
    globalThis.fetch = fake.fetch;
    await callback({ code: FAKE_CODE, state });
    expect(new URLSearchParams(fake.calls[0].body).has('client_secret')).toBe(false);
  });
  it('token exchange failures and a missing refresh token are reported, nothing stored', async () => {
    let s = (await start()).state;
    globalThis.fetch = makeFakeFetch([{ method: 'POST', match: /token$/, status: 400, json: { error: 'invalid_grant', error_description: 'AADSTS70008: code expired' } }]).fetch;
    expect(await callback({ code: FAKE_CODE, state: s })).toBe(err('code_expired'));
    s = (await start()).state;
    globalThis.fetch = makeFakeFetch([{ method: 'POST', match: /token$/, json: tokenResponse({ refresh_token: undefined }) }]).fetch;
    expect(await callback({ code: FAKE_CODE, state: s })).toBe(err('no_refresh_token'));
    s = (await start()).state;
    globalThis.fetch = makeFakeFetch([{ method: 'POST', match: /token$/, status: 401, json: { error: 'invalid_client' } }]).fetch;
    expect(await callback({ code: FAKE_CODE, state: s })).toBe(err('app_misconfigured'));
    expect(store.size).toBe(0);
  });
  it('a missing encryption key is a configuration answer, not "try again"', async () => {
    const { state } = await start();
    delete process.env.GOOGLE_TOKEN_ENCRYPTION_KEY;
    globalThis.fetch = makeFakeFetch([{ method: 'POST', match: /token$/, json: tokenResponse() }, { match: /\/me\?/, json: me }]).fetch;
    expect(await callback({ code: FAKE_CODE, state })).toBe(`${FRONT}/account?tab=integrations&microsoft=not_configured&reason=encryption_key`);
  });
  it('reconnecting a feature clears it from the user\'s own off-list', async () => {
    store.set('u1', { id: 'ms-row-1', userId: 'u1', disabledFeatures: ['teams', 'files'], scopes: [] });
    const { state } = await start({ features: 'teams' });
    globalThis.fetch = makeFakeFetch([{ method: 'POST', match: /token$/, json: tokenResponse() }, { match: /\/me\?/, json: me }]).fetch;
    await callback({ code: FAKE_CODE, state });
    expect(store.get('u1').disabledFeatures).toEqual(['files']);
  });
});

describe('status / features / disconnect', () => {
  const seedRow = () => store.set('u1', {
    id: 'ms-row-1', userId: 'u1', email: 'test.user@contoso.example', displayName: 'Test User', createdAt: new Date('2026-11-19T10:00:00Z'),
    scopes: ['offline_access', 'user.read', 'mail.readwrite', 'mail.send', 'calendars.readwrite'], disabledFeatures: [],
    accessToken: 'ciphertext', refreshToken: 'ciphertext', expiresAt: new Date(),
  });
  it('status never exposes a token and reports per-feature state', async () => {
    seedRow();
    const res = mockRes();
    await controller.getStatus(req(), res, next);
    const data = res.json.mock.calls[0][0].data;
    expect(JSON.stringify(data)).not.toContain('ciphertext');
    expect(data).toMatchObject({ configured: true, connected: true, email: 'test.user@contoso.example', scopes: expect.arrayContaining(['Mail.Send', 'Calendars.ReadWrite']) });
    expect(data.features.map((f: any) => [f.id, f.enabled])).toEqual([['mail', true], ['calendar', true], ['teams', false], ['files', false]]);
  });
  it('status when not connected', async () => {
    const res = mockRes();
    await controller.getStatus(req(), res, next);
    expect(res.json.mock.calls[0][0].data).toMatchObject({ configured: true, connected: false });
  });
  it('turning a granted feature off and on again is local; an ungranted one asks for consent; the admin list wins', async () => {
    seedRow();
    let res = mockRes();
    await controller.updateFeature(req({ body: { feature: 'calendar', enabled: false } }), res, next);
    expect(res.json.mock.calls[0][0].data.needsConsent).toBe(false);
    expect(store.get('u1').disabledFeatures).toEqual(['calendar']);
    res = mockRes();
    await controller.updateFeature(req({ body: { feature: 'calendar', enabled: true } }), res, next);
    expect(store.get('u1').disabledFeatures).toEqual([]);
    res = mockRes();
    await controller.updateFeature(req({ body: { feature: 'teams', enabled: true } }), res, next);
    expect(res.json.mock.calls[0][0].data).toMatchObject({ needsConsent: true, feature: 'teams' });
    process.env.MS_GRAPH_FEATURES = 'mail,calendar';
    res = mockRes();
    await controller.updateFeature(req({ body: { feature: 'files', enabled: true } }), res, next);
    expect(res.status).toHaveBeenCalledWith(409);
    res = mockRes();
    await controller.updateFeature(req({ body: { feature: 'bogus', enabled: true } }), res, next);
    expect(res.status).toHaveBeenCalledWith(400);
  });
  it('disconnect deletes the row, drops the status cache and says where to remove the app consent', async () => {
    seedRow();
    const res = mockRes();
    await controller.disconnect(req(), res, next);
    expect(store.size).toBe(0);
    expect(mockInvalidate).toHaveBeenCalledWith('u1');
    expect(res.json.mock.calls[0][0].message).toMatch(/myapps\.microsoft\.com/);
    const again = mockRes();
    await controller.disconnect(req(), again, next);
    expect(again.json.mock.calls[0][0].message).toBe('Microsoft 365 was not connected.');
  });
});
