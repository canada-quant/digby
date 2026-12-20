/**
 * ENG-12 — route posture of the Digby CLI API (/api/crossmodel/platform/code),
 * over real HTTP with the REAL agent-token middleware (authenticatePlatform +
 * requireScope) and rejectChild; only the data layer is stubbed. Pins:
 *  - no / bad / revoked token → 401; a token without code:run → 403
 *    insufficient_scope; a child account → 403; a user JWT has full access;
 *  - session routes are owner-only (another user's session is a 404);
 *  - the run endpoint never binds a CLI to a session that is not local, never
 *    starts a local session without an opted-in client, refuses a stale
 *    permission-mode approval and a second attached client;
 *  - an op reply is accepted only from the client the op was sent to.
 */

import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/jwt', () => ({
  verifyAccessToken: jest.fn((t: string) => {
    if (t === 'jwt-owner') return { userId: 'u1', email: 'owner@example.com', role: 'USER' };
    const e = new Error('bad'); e.name = 'JsonWebTokenError'; throw e;
  }),
}));
jest.mock('../../auth/password-change-cutoff', () => ({ isRevokedByPasswordChange: jest.fn(async () => false) }));
jest.mock('../../../middleware/auth-signal', () => ({ buildInvalidTokenSample: jest.fn(), recordInvalidTokenSignal: jest.fn(), isDeadTokenShape: jest.fn(() => false) }));

const TOKENS: Record<string, { userId: string; scopes: string[]; revokedAt?: Date | null }> = {};
const USERS: Record<string, { id: string; email: string; role: string; isChild: boolean; parentId: string | null; isActive: boolean }> = {
  u1: { id: 'u1', email: 'owner@example.com', role: 'USER', isChild: false, parentId: null, isActive: true },
  u2: { id: 'u2', email: 'other@example.com', role: 'USER', isChild: false, parentId: null, isActive: true },
  kid: { id: 'kid', email: 'kid@example.com', role: 'USER', isChild: true, parentId: 'u1', isActive: true },
};
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    agentToken: {
      findUnique: jest.fn(async ({ where }: any) => {
        const hit = Object.entries(TOKENS).find(([raw]) => require('crypto').createHash('sha256').update(raw).digest('hex') === where.tokenHash);
        return hit ? { id: `tok-${hit[0]}`, userId: hit[1].userId, scopes: hit[1].scopes, revokedAt: hit[1].revokedAt ?? null, expiresAt: null, lastUsedAt: new Date() } : null;
      }),
      update: jest.fn(async () => ({})),
    },
    user: { findUnique: jest.fn(async ({ where }: any) => USERS[where.id] ?? null) },
    activity: { create: jest.fn(async () => ({})) },
    agentRun: { findUnique: jest.fn(async () => ({ status: 'completed' })) },
    chatCodingState: { findMany: jest.fn(async () => []) },
    crossModelProject: { findFirst: jest.fn(async ({ where }: any) => (where.id === 'repo-folder' && where.userId === 'u1' ? { id: 'repo-folder', repoProvider: 'github' } : null)) },
  },
}));

const SESSIONS: Record<string, { id: string; userId: string; permissionMode: string; status: string; title: string }> = {
  'sess-local': { id: 'sess-local', userId: 'u1', permissionMode: 'ask', status: 'ready', title: 'app (local)' },
  'sess-server': { id: 'sess-server', userId: 'u1', permissionMode: 'auto', status: 'ready', title: 'server' },
};
jest.mock('./coding-data.service', () => ({
  __esModule: true,
  getSessionForUser: jest.fn(async (id: string, userId: string) => {
    const s = SESSIONS[id];
    return s && s.userId === userId ? { ...s, branch: 'local', project: { id: 'p1', name: 'app (local)' }, updatedAt: new Date() } : null;
  }),
  listRecentCodingTranscript: jest.fn(async () => []),
  listCodingProjects: jest.fn(async () => []),
}));
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (_ns: string[], key: string) => (key === 'sess-local' ? { v: 1, root: '~/src/app', name: 'app', platform: 'linux', fingerprint: 'f'.repeat(64), createdAt: 'x' } : null)),
  storeGetMany: jest.fn(async () => new Map()),
  storePut: jest.fn(async () => {}),
}));
const mockQueue = jest.fn(async (..._a: any[]) => 'run-1');
jest.mock('./run-state', () => {
  class SessionBusyError extends Error { code = 'BUSY'; }
  return {
    __esModule: true,
    SessionBusyError,
    queueAgentRun: (...a: any[]) => mockQueue(...a),
    getActiveRunForSession: jest.fn(async () => null),
    getLatestRunForSession: jest.fn(async () => null),
    getAgentEventsAfter: jest.fn(async () => []),
  };
});
jest.mock('./coding-stream.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true, reached: true });
  return { __esModule: true, default: { stopRun: ok, postApproval: ok, postQuestion: ok }, createFrameWriter: jest.fn() };
});

import { authenticatePlatform } from '../../../middleware/agent-auth';
import codeCliRoutes from './code-cli.routes';
import { setClientWorkspaceStoreForTests, registerClientPresence, readClientPresence, type ClientWorkspaceStore } from './client-workspace';

function memoryStore(): ClientWorkspaceStore {
  const kv = new Map<string, string>();
  const lists = new Map<string, string[]>();
  return {
    async set(k, v) { kv.set(k, v); return 'OK'; },
    async get(k) { return kv.get(k) ?? null; },
    async del(k) { kv.delete(k); lists.delete(k); return 1; },
    async rPush(k, v) { const l = lists.get(k) ?? []; l.push(v); lists.set(k, l); return l.length; },
    async lPop(k) { const l = lists.get(k); return l?.length ? l.shift()! : null; },
    async expire() { return 1; },
  };
}

let server: Server;
let base: string;
let store: ClientWorkspaceStore;
beforeAll(async () => {
  // The platform router's order: self-authenticate, then the CLI sub-router.
  const platform = express.Router();
  platform.use(authenticatePlatform as any);
  platform.use('/code', codeCliRoutes);
  const app = express();
  app.use(express.json());
  app.use('/api/crossmodel/platform', platform);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel/platform/code`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); setClientWorkspaceStoreForTests(null); });
beforeEach(() => {
  mockQueue.mockClear();
  store = memoryStore();
  setClientWorkspaceStoreForTests(store);
  for (const k of Object.keys(TOKENS)) delete TOKENS[k];
  TOKENS.dgt_owner_code = { userId: 'u1', scopes: ['code:run', 'chats:read'] };
  TOKENS.dgt_owner_read = { userId: 'u1', scopes: ['chats:read'] };
  TOKENS.dgt_revoked = { userId: 'u1', scopes: ['code:run'], revokedAt: new Date() };
  TOKENS.dgt_kid = { userId: 'kid', scopes: ['code:run'] };
  TOKENS.dgt_other = { userId: 'u2', scopes: ['code:run'] };
});

const call = (method: string, path: string, token?: string, body?: unknown) => fetch(`${base}${path}`, {
  method,
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});
const CLIENT = 'cliRoutes0123456789';
const binding = (over: Record<string, unknown> = {}) => ({ v: 1, clientId: CLIENT, root: '~/src/app', name: 'app', platform: 'linux', permissionAck: 'ask', opTimeoutMs: 60_000, ...over });

const ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/status'], ['GET', '/folders'], ['GET', '/sessions'], ['POST', '/sessions', {}],
  ['GET', '/sessions/sess-local'], ['POST', '/sessions/sess-local/run', { message: 'x' }], ['GET', '/sessions/sess-local/stream'],
  ['POST', '/sessions/sess-local/stop', {}], ['POST', '/sessions/sess-local/ops/op-1', { clientId: CLIENT, ok: true }],
  ['DELETE', `/sessions/sess-local/client?clientId=${CLIENT}`], ['POST', '/approvals/a1', { decision: 'allow' }], ['POST', '/questions/q1', { answer: 'x' }],
];

describe('authentication and scope', () => {
  it('401s every route without a token, with an unknown token, and with a revoked token', async () => {
    for (const [m, p, b] of ROUTES) {
      expect((await call(m, p, undefined, b)).status).toBe(401);
      expect((await call(m, p, 'dgt_nope', b)).status).toBe(401);
      expect((await call(m, p, 'dgt_revoked', b)).status).toBe(401);
    }
  });

  it('403s an agent token without code:run (insufficient_scope) and a child account', async () => {
    for (const [m, p, b] of ROUTES) {
      const r = await call(m, p, 'dgt_owner_read', b);
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ error: 'insufficient_scope', required: ['code:run'] });
      const k = await call(m, p, 'dgt_kid', b);
      expect(k.status).toBe(403);
      expect(await k.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('accepts a code:run agent token and a user JWT', async () => {
    const a = await call('GET', '/status', 'dgt_owner_code');
    expect(a.status).toBe(200);
    expect(await a.json()).toMatchObject({ ok: true, protocol: 1, auth: 'agent_token', scopes: ['code:run', 'chats:read'], user: { id: 'u1' } });
    const j = await call('GET', '/status', 'jwt-owner');
    expect(await j.json()).toMatchObject({ auth: 'session', scopes: null });
  });
});

describe('ownership', () => {
  it("another user's session is a 404 on every session route", async () => {
    for (const p of ['/sessions/sess-local', '/sessions/sess-local/stream']) expect((await call('GET', p, 'dgt_other')).status).toBe(404);
    expect((await call('POST', '/sessions/sess-local/run', 'dgt_other', { message: 'x', client: binding() })).status).toBe(404);
    expect((await call('POST', '/sessions/sess-local/ops/op-1', 'dgt_other', { clientId: CLIENT, ok: true })).status).toBe(404);
    expect((await call('DELETE', `/sessions/sess-local/client?clientId=${CLIENT}`, 'dgt_other')).status).toBe(404);
    expect(mockQueue).not.toHaveBeenCalled();
  });
});

describe('run start: the opt-in rules', () => {
  it('a local session never starts without an opted-in client', async () => {
    const r = await call('POST', '/sessions/sess-local/run', 'dgt_owner_code', { message: 'hi' });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'LOCAL_SESSION' });
    expect(mockQueue).not.toHaveBeenCalled();
  });

  it('a server session never takes a client binding', async () => {
    const r = await call('POST', '/sessions/sess-server/run', 'dgt_owner_code', { message: 'hi', client: binding({ permissionAck: 'auto' }) });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'NOT_LOCAL' });
    expect(mockQueue).not.toHaveBeenCalled();
  });

  it('refuses a stale permission-mode approval and a malformed binding', async () => {
    const r = await call('POST', '/sessions/sess-local/run', 'dgt_owner_code', { message: 'hi', client: binding({ permissionAck: 'auto' }) });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'MODE_CHANGED', permissionMode: 'ask' });
    expect((await call('POST', '/sessions/sess-local/run', 'dgt_owner_code', { message: 'hi', client: { clientId: 'x' } })).status).toBe(400);
    expect(mockQueue).not.toHaveBeenCalled();
  });

  it('refuses while ANOTHER client is attached', async () => {
    await registerClientPresence('sess-local', 'anotherClient123456', 20, store);
    const r = await call('POST', '/sessions/sess-local/run', 'dgt_owner_code', { message: 'hi', client: binding() });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'CLIENT_CONFLICT' });
  });

  it('queues a user-anchored run carrying the binding and registers the presence', async () => {
    const r = await call('POST', '/sessions/sess-local/run', 'dgt_owner_code', { message: 'bump it', client: binding() });
    expect(r.status).toBe(202);
    expect(await r.json()).toEqual({ started: true, runId: 'run-1' });
    expect(mockQueue).toHaveBeenCalledTimes(1);
    const [sid, input] = mockQueue.mock.calls[0];
    expect(sid).toBe('sess-local');
    expect(input).toMatchObject({ message: 'bump it', userId: 'u1', origin: 'user', clientWorkspace: { clientId: CLIENT, permissionAck: 'ask', opTimeoutMs: 60_000 } });
    expect(typeof input.userTurnAt).toBe('string');
    expect(await readClientPresence('sess-local', store)).toMatchObject({ clientId: CLIENT, local: true });
  });

  it('a server session run carries no binding', async () => {
    expect((await call('POST', '/sessions/sess-server/run', 'dgt_owner_code', { message: 'hi' })).status).toBe(202);
    expect(mockQueue.mock.calls[0][1].clientWorkspace).toBeUndefined();
  });

  it('the stream refuses local=1 on a server session and a conflicting client', async () => {
    expect((await call('GET', `/sessions/sess-server/stream?local=1&clientId=${CLIENT}`, 'dgt_owner_code')).status).toBe(409);
    await registerClientPresence('sess-local', 'anotherClient123456', 20, store);
    expect((await call('GET', `/sessions/sess-local/stream?local=1&clientId=${CLIENT}`, 'dgt_owner_code')).status).toBe(409);
    expect((await call('GET', '/sessions/sess-local/stream?local=1&clientId=bad', 'dgt_owner_code')).status).toBe(400);
  });
});

describe('session creation', () => {
  const local = { root: '~/src/app', name: 'app', fingerprint: 'a'.repeat(64), platform: 'linux' };
  it('a local session needs the approved permission mode, and never lives in a repo-backed folder', async () => {
    expect((await call('POST', '/sessions', 'dgt_owner_code', { local })).status).toBe(400);
    const r = await call('POST', '/sessions', 'dgt_owner_code', { local, permissionMode: 'ask', folderId: 'repo-folder' });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error).toMatch(/repo-backed folder/);
    expect((await call('POST', '/sessions', 'dgt_owner_code', { local, permissionMode: 'ask', folderId: 'someone-elses' })).status).toBe(404);
    expect((await call('POST', '/sessions', 'dgt_owner_code', { local: { ...local, fingerprint: 'nothex' }, permissionMode: 'ask' })).status).toBe(400);
    expect((await call('POST', '/sessions', 'dgt_owner_code', {})).status).toBe(400);
  });
});

describe('op replies', () => {
  it('accept a reply only from the client the op was sent to, once', async () => {
    await store.set('coding:clientws:op:op-7', JSON.stringify({ sessionId: 'sess-local', clientId: CLIENT }));
    expect((await call('POST', '/sessions/sess-local/ops/op-7', 'dgt_owner_code', { clientId: 'intruder1234567', ok: true })).status).toBe(403);
    expect((await call('POST', '/sessions/sess-local/ops/op-nope', 'dgt_owner_code', { clientId: CLIENT, ok: true })).status).toBe(404);
    expect((await call('POST', '/sessions/sess-local/ops/op-7', 'dgt_owner_code', { clientId: CLIENT, ok: 'yes' })).status).toBe(400);
    expect((await call('POST', '/sessions/sess-local/ops/op-7', 'dgt_owner_code', { clientId: CLIENT, ok: true, result: { content: 'x' } })).status).toBe(200);
    expect((await call('POST', '/sessions/sess-local/ops/op-7', 'dgt_owner_code', { clientId: CLIENT, ok: true })).status).toBe(404);
  });

  it('DELETE /client drops the presence immediately', async () => {
    await registerClientPresence('sess-local', CLIENT, 20, store);
    expect((await call('DELETE', `/sessions/sess-local/client?clientId=${CLIENT}`, 'dgt_owner_code')).status).toBe(204);
    expect(await readClientPresence('sess-local', store)).toBeNull();
  });

  it('approvals / questions / stop reach the shared stream-controller handlers', async () => {
    for (const [p, b] of [['/approvals/a1', { decision: 'allow' }], ['/questions/q1', { answer: 'x' }], ['/sessions/sess-local/stop', {}]] as const) {
      const r = await call('POST', p, 'dgt_owner_code', b);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ reached: true });
    }
  });
});
