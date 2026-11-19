/**
 * AGT-3 — route posture for /api/crossmodel/microsoft/*, driven over real
 * HTTP with the REAL router, middleware and controller (only jwt, prisma,
 * redis and logger are stand-ins). Mounted the way app.ts mounts it: inside
 * the OPEN router, before the single app-level guard.
 *
 *   - authed routes 401 without a token and 403 a Digby Kids child token;
 *   - /auth (browser redirect, ?token=) 401s without a user, 403s a child and
 *     redirects an adult to the identity platform;
 *   - /callback is public (the identity platform calls it with no token).
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import { Server } from 'http';
import { AddressInfo } from 'net';

jest.mock('../../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../../auth/password-change-cutoff', () => ({ isRevokedByPasswordChange: jest.fn(async () => false) }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { microsoftOAuthToken: { findUnique: jest.fn(async () => null), deleteMany: jest.fn(async () => ({ count: 0 })), update: jest.fn() } },
}));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { setEx: jest.fn(async () => undefined), getDel: jest.fn(async () => null), get: jest.fn(), del: jest.fn() } }));
jest.mock('../langgraph/integration-status-cache', () => ({ invalidateIntegrationStatusCache: jest.fn(async () => undefined) }));
jest.mock('../integration-health', () => ({ getReadHealth: jest.fn(async () => null), recordReadOutcome: jest.fn() }));

import { verifyAccessToken } from '../../../utils/jwt';
import { authenticate } from '../../../middleware/auth';
import microsoftRouter from './microsoft-oauth.routes';

const ADULT = { userId: 'u1', email: 'a@b.example', role: 'USER' };
let server: Server;
let base: string;

beforeAll(async () => {
  process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
  process.env.FRONTEND_URL = 'https://digby.example.test';
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/crossmodel/microsoft', microsoftRouter); // open router position (crossmodel-open.routes.ts)
  app.use('/api/crossmodel', authenticate);               // the single guard
  app.use('/api/crossmodel', (_req, res) => { res.status(404).json({ error: 'fell through' }); });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel/microsoft`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  delete process.env.MS_GRAPH_CLIENT_ID;
  delete process.env.FRONTEND_URL;
});
beforeEach(() => {
  (verifyAccessToken as jest.Mock).mockImplementation((t: string) => {
    if (t === 'good-token') return ADULT;
    if (t === 'child-token') return { ...ADULT, isChild: true };
    throw new Error('bad token');
  });
});

const call = (method: string, path: string, token?: string, body?: unknown) => fetch(`${base}${path}`, {
  method,
  redirect: 'manual',
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});

// Every row has all three cells — a short row would make jest pass `done` as the body.
const AUTHED: Array<[string, string, unknown]> = [
  ['GET', '/status', undefined],
  ['PATCH', '/features', { feature: 'mail', enabled: false }],
  ['DELETE', '/disconnect', undefined],
];

describe('authed routes', () => {
  it.each(AUTHED)('%s %s → 401 without a token', async (method, path, body) => {
    expect((await call(method, path, undefined, body)).status).toBe(401);
  });
  it.each(AUTHED)('%s %s → 401 with an invalid token', async (method, path, body) => {
    expect((await call(method, path, 'nope', body)).status).toBe(401);
  });
  it.each(AUTHED)('%s %s → 403 for a child account', async (method, path, body) => {
    const res = await call(method, path, 'child-token', body);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });
  it('an adult reaches the handlers', async () => {
    const status = await call('GET', '/status', 'good-token');
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ success: true, data: { configured: true, connected: false } });
    expect((await call('PATCH', '/features', 'good-token', { feature: 'mail', enabled: false })).status).toBe(404); // not connected
    expect((await call('DELETE', '/disconnect', 'good-token')).status).toBe(200);
  });
});

describe('/auth (browser redirect, ?token=)', () => {
  it('401 without a user', async () => {
    expect((await fetch(`${base}/auth`, { redirect: 'manual' })).status).toBe(401);
  });
  it('403 for a child token in the query string', async () => {
    expect((await fetch(`${base}/auth?token=child-token`, { redirect: 'manual' })).status).toBe(403);
  });
  it('an adult is redirected to the Microsoft identity platform', async () => {
    const res = await fetch(`${base}/auth?token=good-token`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(/^https:\/\/login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/authorize\?/);
  });
});

describe('/callback is public', () => {
  it('reaches the handler with no token (and refuses the missing code by redirect, not 401)', async () => {
    const res = await fetch(`${base}/callback`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://digby.example.test/account?tab=integrations&microsoft=error&reason=missing_code');
  });
});
