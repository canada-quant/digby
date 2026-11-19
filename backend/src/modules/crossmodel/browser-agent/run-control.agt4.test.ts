/**
 * AGT-4 — the run-control store's one-time credential token (run-control.ts).
 *
 * Pins:
 *  - a token works exactly ONCE (replay → refused);
 *  - it EXPIRES (an expired request is refused and removed);
 *  - a WRONG USER, a WRONG RUN or a BAD TOKEN is refused and does NOT burn the
 *    request — the rightful owner can still answer it;
 *  - peek proves without consuming;
 *  - the store only ever holds the token's hash, never the token;
 *  - the inbox delivers FIFO and skips malformed entries.
 */

import {
  __setControlStoreForTests,
  __sha256ForTests,
  ControlStore,
  memoryControlStore,
  mintCredentialRequest,
  postRunControl,
  redeemCredentialRequest,
  takeRunControl,
} from './run-control';

let now = 1_700_000_000_000;
let store: ControlStore;
let raw: Map<string, string>;

beforeEach(() => {
  now = 1_700_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const mem = memoryControlStore(() => now);
  raw = new Map();
  store = {
    ...mem,
    async set(k, v, ttl) { raw.set(k, v); return mem.set(k, v, ttl); },
  };
  __setControlStoreForTests(store);
});
afterEach(() => {
  __setControlStoreForTests(null);
  jest.restoreAllMocks();
});

const mint = (over: Partial<Parameters<typeof mintCredentialRequest>[0]> = {}) =>
  mintCredentialRequest({ runId: 'br_run-a', userId: 'user-a', chatId: 'chat-a', origin: 'https://login.example.test', fields: ['username', 'password'], allowSave: true, ...over });

describe('one-time credential token', () => {
  it('redeems once; the second use is refused as a replay', async () => {
    const { request, token } = await mint();
    const first = await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-a', runId: 'br_run-a' });
    expect(first.ok).toBe(true);
    const second = await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-a', runId: 'br_run-a' });
    expect(second).toEqual({ ok: false, reason: 'not_found' });
  });

  it('expires', async () => {
    const { request, token } = await mint({ ttlMs: 60_000 });
    now += 60_001;
    const r = await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-a', runId: 'br_run-a' });
    expect(r.ok).toBe(false);
    expect(['expired', 'not_found']).toContain((r as any).reason);
  });

  it('refuses another user without burning the request', async () => {
    const { request, token } = await mint();
    expect(await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-b', runId: 'br_run-a' })).toEqual({ ok: false, reason: 'wrong_user' });
    expect((await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-a', runId: 'br_run-a' })).ok).toBe(true);
  });

  it('refuses another run without burning the request', async () => {
    const { request, token } = await mint();
    expect(await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-a', runId: 'br_run-b' })).toEqual({ ok: false, reason: 'wrong_run' });
    expect((await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-a', runId: 'br_run-a' })).ok).toBe(true);
  });

  it('refuses a bad token without burning the request', async () => {
    const { request, token } = await mint();
    expect(await redeemCredentialRequest({ requestId: request.requestId, token: token.slice(0, -2) + 'xx', userId: 'user-a', runId: 'br_run-a' })).toEqual({ ok: false, reason: 'bad_token' });
    expect((await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-a', runId: 'br_run-a' })).ok).toBe(true);
  });

  it('peek proves the token without consuming it', async () => {
    const { request, token } = await mint();
    expect((await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-a', runId: 'br_run-a', peek: true })).ok).toBe(true);
    expect((await redeemCredentialRequest({ requestId: request.requestId, token, userId: 'user-a', runId: 'br_run-a' })).ok).toBe(true);
  });

  it('stores only the token hash', async () => {
    const { request, token } = await mint();
    const stored = [...raw.values()].join('\n');
    expect(stored).not.toContain(token);
    expect(stored).toContain(__sha256ForTests(token));
    expect(request).not.toHaveProperty('tokenHash');
    expect(request).not.toHaveProperty('userId');
  });
});

describe('run inbox', () => {
  it('delivers FIFO and skips malformed entries', async () => {
    await store.rPush('bagent:inbox:br_run-a', 'not json', 60);
    await postRunControl('br_run-a', { kind: 'credentials_cancel', requestId: 'cr_1' });
    await postRunControl('br_run-a', { kind: 'credentials', requestId: 'cr_2', payloadEnc: 'enc', save: false });
    expect(await takeRunControl('br_run-a')).toEqual({ kind: 'credentials_cancel', requestId: 'cr_1' });
    expect(await takeRunControl('br_run-a')).toEqual({ kind: 'credentials', requestId: 'cr_2', payloadEnc: 'enc', save: false });
    expect(await takeRunControl('br_run-a')).toBeNull();
  });
});
