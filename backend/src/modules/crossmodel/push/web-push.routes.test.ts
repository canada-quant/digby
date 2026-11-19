/**
 * AGT-1 — the /push/web/* routes over real HTTP (app.listen(0) + fetch; the
 * route-posture idiom — supertest is not a dependency). The service layer is
 * mocked; what is pinned is the HTTP contract and OWNERSHIP:
 *  - every handler acts on req.user.id — a userId in the body or path is
 *    never trusted;
 *  - subscribe validates shape (zod) and the push-service allowlist (400);
 *  - deleting someone else's subscription id is a 404, not a delete;
 *  - a child account is refused (rejectChild) on every web route;
 *  - the test button is spaced (429 on a rapid repeat).
 * The 401-without-token posture is pinned in route-posture.test.ts.
 */

import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';

const mockSvc = {
  getWebPushConfig: jest.fn(async () => ({ available: true, publicKey: 'BPUBLIC', sovereign: false })),
  listWebPushSubscriptions: jest.fn(async (_userId: string) => [{ id: 's1', userAgent: 'Firefox', createdAt: new Date(0), lastSuccessAt: null }]),
  saveWebPushSubscription: jest.fn(async (_userId: string, _input: unknown) => ({ id: 's-new' })),
  removeWebPushSubscriptionByEndpoint: jest.fn(async (_userId: string, _endpoint: string) => true),
  removeWebPushSubscriptionById: jest.fn(async (userId: string, id: string) => userId === 'u1' && id === 'mine'),
  notifyWebPush: jest.fn(async (_userId: string, _event: unknown) => ({ sent: 1, pruned: 0, failed: 0 })),
  validateSubscriptionInput: jest.fn((input: { endpoint: string }) =>
    input.endpoint.startsWith('https://fcm.googleapis.com/') ? { ok: true } : { ok: false, error: 'endpoint must be an https URL on a known browser push service' }),
};
jest.mock('./web-push.service', () => ({ __esModule: true, ...mockSvc }));
// middleware/auth (rejectChild runs for real) pulls jwt/logger/db/redis → config/env,
// which exits without env vars — load-time stand-ins, as in route-posture.test.ts.
jest.mock('../../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('./push.service', () => ({
  __esModule: true,
  registerPushToken: jest.fn(),
  unregisterPushToken: jest.fn(),
  pushTransportsConfigured: jest.fn(() => ({ expo: true, apns: false, fcm: false })),
}));

import { pushRoutes } from './push.routes';

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  // Stand-in for the app-level authenticate guard: the token names the user.
  app.use((req, _res, next) => {
    const auth = String(req.headers.authorization || '');
    if (auth === 'Bearer u1') (req as any).user = { id: 'u1', userId: 'u1', email: 'u1@example.com', role: 'USER' };
    if (auth === 'Bearer u2') (req as any).user = { id: 'u2', userId: 'u2', email: 'u2@example.com', role: 'USER' };
    if (auth === 'Bearer kid') (req as any).user = { id: 'kid', userId: 'kid', email: 'k@example.com', role: 'USER', isChild: true };
    next();
  });
  app.use('/api/crossmodel/push', pushRoutes);
  // Zod failures surface as 400 (the real error handler's contract).
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err?.name === 'ZodError' ? 400 : 500).json({ error: String(err?.message || err) }));
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel/push/web`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => jest.clearAllMocks());

const json = (token: string, body?: unknown, method = 'POST') => ({
  method,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

const SUB = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/device-one',
  keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
  userAgent: 'Mozilla/5.0',
};

describe('GET /push/web/config', () => {
  it('returns the public key + sovereign flag', async () => {
    const res = await fetch(`${base}/config`, { headers: { authorization: 'Bearer u1' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { available: true, publicKey: 'BPUBLIC', sovereign: false } });
  });
});

describe('POST /push/web/subscriptions', () => {
  it('saves for the CALLER, never a userId from the body', async () => {
    const res = await fetch(`${base}/subscriptions`, json('u1', { ...SUB, userId: 'u2' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { id: 's-new' } });
    expect(mockSvc.saveWebPushSubscription).toHaveBeenCalledTimes(1);
    expect(mockSvc.saveWebPushSubscription).toHaveBeenCalledWith('u1', {
      endpoint: SUB.endpoint, p256dh: SUB.keys.p256dh, auth: SUB.keys.auth, userAgent: SUB.userAgent,
    });
  });

  it('400s a non-push-service endpoint (allowlist) without saving', async () => {
    const res = await fetch(`${base}/subscriptions`, json('u1', { ...SUB, endpoint: 'https://169.254.169.254/latest' }));
    expect(res.status).toBe(400);
    expect(mockSvc.saveWebPushSubscription).not.toHaveBeenCalled();
  });

  it('400s a body without keys (zod)', async () => {
    const res = await fetch(`${base}/subscriptions`, json('u1', { endpoint: SUB.endpoint }));
    expect(res.status).toBe(400);
    expect(mockSvc.saveWebPushSubscription).not.toHaveBeenCalled();
  });
});

describe('removal is owner-scoped', () => {
  it('POST /subscriptions/remove removes by endpoint for the caller only', async () => {
    const res = await fetch(`${base}/subscriptions/remove`, json('u2', { endpoint: SUB.endpoint }));
    expect(res.status).toBe(200);
    expect(mockSvc.removeWebPushSubscriptionByEndpoint).toHaveBeenCalledWith('u2', SUB.endpoint);
  });

  it('DELETE /subscriptions/:id deletes the caller\'s own row', async () => {
    const res = await fetch(`${base}/subscriptions/mine`, json('u1', undefined, 'DELETE'));
    expect(res.status).toBe(200);
    expect(mockSvc.removeWebPushSubscriptionById).toHaveBeenCalledWith('u1', 'mine');
  });

  it('DELETE of another user\'s subscription id is a 404 (scoped to the caller, nothing deleted)', async () => {
    const res = await fetch(`${base}/subscriptions/mine`, json('u2', undefined, 'DELETE'));
    expect(res.status).toBe(404);
    expect(mockSvc.removeWebPushSubscriptionById).toHaveBeenCalledWith('u2', 'mine');
  });
});

describe('GET /subscriptions + POST /test', () => {
  it('lists the caller\'s browsers', async () => {
    const res = await fetch(`${base}/subscriptions`, { headers: { authorization: 'Bearer u1' } });
    expect(res.status).toBe(200);
    expect(mockSvc.listWebPushSubscriptions).toHaveBeenCalledWith('u1');
  });

  it('sends ONE test notification to the caller, then spaces repeats (429)', async () => {
    const first = await fetch(`${base}/test`, json('u2', {}));
    expect(first.status).toBe(200);
    expect(mockSvc.notifyWebPush).toHaveBeenCalledTimes(1);
    expect(mockSvc.notifyWebPush).toHaveBeenCalledWith('u2', { kind: 'test' });
    const second = await fetch(`${base}/test`, json('u2', {}));
    expect(second.status).toBe(429);
    expect(mockSvc.notifyWebPush).toHaveBeenCalledTimes(1);
  });
});

describe('Digby Kids', () => {
  it.each([
    ['GET', '/config'],
    ['GET', '/subscriptions'],
    ['POST', '/subscriptions'],
    ['POST', '/subscriptions/remove'],
    ['DELETE', '/subscriptions/x'],
    ['POST', '/test'],
  ])('%s %s 403s a child account (rejectChild)', async (method, path) => {
    const res = await fetch(`${base}${path}`, json('kid', method === 'GET' ? undefined : SUB, method));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('401s a request with no user (handler self-check)', async () => {
    const res = await fetch(`${base}/config`);
    expect(res.status).toBe(401);
  });
});
