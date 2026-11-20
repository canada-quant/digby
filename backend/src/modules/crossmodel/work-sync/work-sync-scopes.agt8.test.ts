/**
 * AGT-8 — INCREMENTAL scopes: work sync's read-only scopes are requested only
 * by the sync toggle / an admin's "connect a source", only the ones missing,
 * with the reason shown — never silently at connect time, never widening the
 * connection's features.
 *
 * Pins:
 *  - the scope table per provider × kind, satisfied by broader grants;
 *  - Microsoft /auth?sync=personal|org adds exactly the allowlisted sync
 *    scopes to the features the UI says are on — with no features listed it
 *    asks for the base + sync scopes only (never every feature); the code
 *    exchange asks for the same list; the default connect is unchanged;
 *  - an extraScopes value smuggled into the state is dropped unless allowlisted;
 *  - the token refresh keeps the sync scopes (MICROSOFT_ALL_SCOPES);
 *  - Google /auth?workSync=directory adds ONLY the Directory group scope, with
 *    include_granted_scopes; the default connect is unchanged.
 */

const kv = new Map<string, { v: string; ttl: number }>();
const store = new Map<string, any>();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    microsoftOAuthToken: {
      findUnique: jest.fn(async ({ where }: any) => store.get(where.userId) ?? null),
      upsert: jest.fn(async ({ where, create, update }: any) => { const row = { ...(store.get(where.userId) ?? { id: 'r1', ...create }), ...update }; store.set(where.userId, row); return row; }),
    },
    googleOAuthToken: { upsert: jest.fn(async () => ({})) },
  },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    setEx: jest.fn(async (k: string, ttl: number, v: string) => { kv.set(k, { v, ttl }); }),
    getDel: jest.fn(async (k: string) => { const e = kv.get(k); kv.delete(k); return e?.v ?? null; }),
    get: jest.fn(async (k: string) => kv.get(k)?.v ?? null),
    del: jest.fn(async (k: string) => { kv.delete(k); }),
  },
}));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../langgraph/integration-status-cache', () => ({ invalidateIntegrationStatusCache: jest.fn(async () => undefined) }));
jest.mock('../integration-health', () => ({ getReadHealth: jest.fn(async () => null) }));

import msController from '../microsoft/microsoft-oauth.controller';
import googleController from '../google/google-oauth.controller';
import { MICROSOFT_ALL_SCOPES, normalizeMicrosoftScope, missingMicrosoftScopesForTool } from '../microsoft/microsoft-scopes';
import { GOOGLE_DIRECTORY_GROUP_READONLY, GOOGLE_DRIVE_READONLY, googleDirectoryGranted, missingWorkSyncScopes, WORK_SYNC_SCOPE_NEEDS } from './work-sync-scopes';

const FRONT = 'https://digby.example.test';
function mockRes() {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.redirect = jest.fn(() => res);
  return res;
}
const req = (query: any = {}) => ({ query, body: {}, user: { id: 'u1' } }) as any;
async function msStart(query: any) {
  const res = mockRes();
  await msController.startAuth(req(query), res, jest.fn());
  const url = new URL(String(res.redirect.mock.calls[0][0]));
  const state = url.searchParams.get('state')!;
  return { url, scopes: url.searchParams.get('scope')!.split(' '), stored: JSON.parse(kv.get(`ms_oauth_state:${state}`)!.v), state };
}
async function gStart(query: any) {
  const res = mockRes();
  await googleController.startAuth(req(query), res, jest.fn());
  return new URL(String(res.redirect.mock.calls[0][0]));
}

beforeEach(() => {
  kv.clear(); store.clear();
  process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
  process.env.FRONTEND_URL = FRONT;
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'g-id';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'g-secret';
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
  delete process.env.MS_GRAPH_FEATURES;
});
afterAll(() => { for (const k of ['MS_GRAPH_CLIENT_ID', 'FRONTEND_URL', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_TOKEN_ENCRYPTION_KEY']) delete process.env[k]; });

describe('the scope table', () => {
  it('personal Microsoft needs Files.Read — the files feature\'s Files.ReadWrite.All already satisfies it', () => {
    expect(missingWorkSyncScopes('microsoft', 'personal', ['User.Read', 'offline_access']).map((n) => n.scope)).toEqual(['Files.Read']);
    expect(missingWorkSyncScopes('microsoft', 'personal', ['files.readwrite.all'])).toEqual([]);
  });
  it('org Microsoft needs Files.Read.All + Sites.Read.All (a broader grant satisfies each)', () => {
    expect(missingWorkSyncScopes('microsoft', 'org', ['Files.Read']).map((n) => n.scope)).toEqual(['Files.Read.All', 'Sites.Read.All']);
    expect(missingWorkSyncScopes('microsoft', 'org', ['https://graph.microsoft.com/Files.ReadWrite.All', 'Sites.ReadWrite.All'])).toEqual([]);
  });
  it('Google needs drive.readonly (the broad drive scope satisfies it); Directory groups are optional', () => {
    expect(missingWorkSyncScopes('google', 'personal', []).map((n) => n.scope)).toEqual([GOOGLE_DRIVE_READONLY]);
    expect(missingWorkSyncScopes('google', 'org', ['https://www.googleapis.com/auth/drive'])).toEqual([]);
    expect(missingWorkSyncScopes('google', 'org', [GOOGLE_DRIVE_READONLY], { includeOptional: true }).map((n) => n.scope)).toEqual([GOOGLE_DIRECTORY_GROUP_READONLY]);
    expect(googleDirectoryGranted([GOOGLE_DIRECTORY_GROUP_READONLY])).toBe(true);
    expect(googleDirectoryGranted([GOOGLE_DRIVE_READONLY])).toBe(false);
  });
  it('every need says why, in a plain sentence, and is read-only', () => {
    for (const p of ['microsoft', 'google'] as const) for (const k of ['personal', 'org'] as const) {
      for (const n of WORK_SYNC_SCOPE_NEEDS[p][k]) {
        expect(n.why.length).toBeGreaterThan(20);
        expect(n.scope).not.toMatch(/ReadWrite|\.file$|compose|send/i);
      }
    }
  });
  it('the token refresh keeps the sync scopes; the feature precheck still names the feature consent\'s scope', () => {
    const all = MICROSOFT_ALL_SCOPES.map(normalizeMicrosoftScope);
    expect(all).toEqual(expect.arrayContaining(['files.read', 'files.read.all', 'sites.read.all']));
    expect(missingMicrosoftScopesForTool('onedrive_search_files', ['User.Read'])).toEqual(['Files.ReadWrite.All']);
  });
});

describe('Microsoft — /auth?sync= is incremental', () => {
  it('the default connect is unchanged (no sync scope requested)', async () => {
    const { scopes, stored } = await msStart({});
    expect(scopes).not.toContain('Files.Read');
    expect(scopes).not.toContain('Files.Read.All');
    expect(stored.extraScopes).toEqual([]);
  });
  it('sync=personal with the features already on: those features + Files.Read, nothing else', async () => {
    const { scopes, stored } = await msStart({ features: 'mail', sync: 'personal' });
    expect(scopes).toEqual(['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Files.Read']);
    expect(stored.extraScopes).toEqual(['Files.Read']);
  });
  it('sync=org with NO features listed asks for the base + sync scopes only — never every feature', async () => {
    const { scopes } = await msStart({ sync: 'org' });
    expect(scopes).toEqual(['offline_access', 'User.Read', 'Files.Read.All', 'Sites.Read.All']);
  });
  it('an unknown sync value adds nothing', async () => {
    const { scopes } = await msStart({ features: 'mail', sync: 'Directory.ReadWrite.All' });
    expect(scopes).toEqual(['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send']);
  });
  it('the code exchange asks for the same list, and a smuggled scope in the state is dropped', async () => {
    const { state } = await msStart({ features: 'mail', sync: 'personal' });
    const raw = JSON.parse(kv.get(`ms_oauth_state:${state}`)!.v);
    kv.set(`ms_oauth_state:${state}`, { v: JSON.stringify({ ...raw, extraScopes: ['Files.Read', 'Directory.ReadWrite.All'] }), ttl: 600 });
    const calls: any[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: init?.body });
      if (String(url).includes('/token')) return new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'offline_access User.Read Mail.ReadWrite Mail.Send Files.Read' }), { status: 200 });
      return new Response(JSON.stringify({ id: 'oid', mail: 'u@contoso.example' }), { status: 200 });
    }) as any;
    try {
      const res = mockRes();
      await msController.handleCallback({ query: { code: 'c', state }, user: undefined } as any, res, jest.fn());
      expect(String(res.redirect.mock.calls[0][0])).toBe(`${FRONT}/account?tab=integrations&microsoft=connected&workSync=1`);
      expect(new URLSearchParams(calls[0].body).get('scope')).toBe('offline_access User.Read Mail.ReadWrite Mail.Send Files.Read');
      expect(store.get('u1').scopes).toEqual(expect.arrayContaining(['files.read', 'mail.send']));
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('Google — /auth?workSync=', () => {
  it('the default connect is unchanged; workSync=directory adds ONLY the Directory group scope, incrementally', async () => {
    const plain = await gStart({ label: 'Work' });
    expect(plain.searchParams.get('scope')).not.toContain('admin.directory');
    expect(plain.searchParams.has('include_granted_scopes')).toBe(false);
    const dir = await gStart({ label: 'Work', workSync: 'directory' });
    const extra = dir.searchParams.get('scope')!.split(' ').filter((s) => !plain.searchParams.get('scope')!.split(' ').includes(s));
    expect(extra).toEqual([GOOGLE_DIRECTORY_GROUP_READONLY]);
    expect(dir.searchParams.get('include_granted_scopes')).toBe('true');
    const personal = await gStart({ label: 'Work', workSync: 'personal' });
    expect(personal.searchParams.get('scope')!.split(' ').sort()).toEqual(plain.searchParams.get('scope')!.split(' ').sort());
  });
});
