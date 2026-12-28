/**
 * AGT-4 — the browser-agent ROUTES over real HTTP (app.listen(0) + fetch, the
 * prompt-templates.routes.test.ts idiom). The real router, controller,
 * run-control store (in memory), consent seam and stored-API-key encryption
 * run; prisma is an in-memory fake; the hosted browser service is a mock.
 *
 * Pins:
 *  - SAVED LOGINS: list / delete / ask-every-time are owner-only (another
 *    user's id is a 404 and the row is untouched); the list never carries a
 *    secret;
 *  - CONFIRM CARD: answering is owner-only and one-shot;
 *  - PRIVATE FORM: the one-time token is refused for the wrong user (404, not
 *    burned), the wrong run (404, not burned), a bad token (403), after use
 *    (410) and after expiry (410); an incomplete answer is a 400 that does not
 *    burn it; a ghost chat's save:true is ignored; the run's inbox holds the
 *    values ENCRYPTED (round-trips with the stored-API-key helper); no response
 *    body and no log line carries a value;
 *  - TAKEOVER: owner-only; refused on a run that cannot be taken over; input is
 *    refused outside an ACTIVE takeover (requested, handed back, none) and for
 *    another user, and forwarded to the session's browser while active;
 *  - child accounts are refused on every route (403).
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'jwt-secret-for-agt4-tests-only';

interface LoginRow { id: string; userId: string; origin: string; username: string; secretEnc: string; allowUnattended?: boolean; createdAt: Date; lastUsedAt: Date | null }
let mockLogins: LoginRow[] = [];
const mockConfirmRows: any[] = [];
const mockChats: Array<{ id: string; userId: string; ghostMode: boolean }> = [];
const pickPublic = (r: LoginRow) => ({ id: r.id, origin: r.origin, username: r.username, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt });
function mockJsonMatch(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (v && typeof v === 'object' && Array.isArray(v.path)) {
      let cur = row[k];
      for (const p of v.path) cur = cur?.[p];
      return cur === v.equals;
    }
    return row[k] === v;
  });
}
const mockPrisma: any = {
  savedLogin: {
    findMany: jest.fn(async ({ where }: any) => mockLogins.filter((r) => r.userId === where.userId).map(pickPublic)),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const m = mockLogins.filter((r) => r.id === where.id && r.userId === where.userId);
      m.forEach((r) => Object.assign(r, data));
      return { count: m.length };
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const before = mockLogins.length;
      mockLogins = mockLogins.filter((r) => !(r.id === where.id && r.userId === where.userId));
      return { count: before - mockLogins.length };
    }),
  },
  pendingConfirmation: {
    findUnique: jest.fn(async ({ where }: any) => mockConfirmRows.find((r) => r.id === where.id) ?? null),
    findMany: jest.fn(async ({ where, take }: any) => mockConfirmRows.filter((r) => mockJsonMatch(r, where)).slice(0, take ?? 100)),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const m = mockConfirmRows.filter((r) => mockJsonMatch(r, where));
      m.forEach((r) => Object.assign(r, data));
      return { count: m.length };
    }),
  },
  crossModelChat: {
    findFirst: jest.fn(async ({ where }: any) => {
      const c = mockChats.find((x) => x.id === where.id && x.userId === where.userId);
      return c ? { ghostMode: c.ghostMode } : null;
    }),
  },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('../push/web-push-notify', () => ({ __esModule: true, notifyWebPushLazy: jest.fn() }));
const mockSessionAction = jest.fn();
const mockSessionAvailable = jest.fn().mockResolvedValue(true);
const mockBrowserEnabled = jest.fn().mockReturnValue(true);
jest.mock('./session-browser-client', () => ({
  __esModule: true,
  BROWSER_SERVICE_ENABLED: () => mockBrowserEnabled(),
  sessionBrowserAvailable: (...a: any[]) => mockSessionAvailable(...a),
  sessionBrowserAction: (...a: any[]) => mockSessionAction(...a),
  sessionBrowserStreamConfig: () => ({ url: 'http://browser-service:3100/v1/stream?sessionId=test', token: 'tok' }),
}));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import logger from '../../../utils/logger';
import router from './browser-agent.routes';
import { AppError } from '../../../middleware/app-error';
import { decryptValue } from '../coding/credentials.service';
import {
  __setControlStoreForTests, getTakeover, memoryControlStore, mintCredentialRequest, putBrowserRun, putTakeover, takeRunControl,
} from './run-control';
import { __stopAllSessionPumpsForTests } from './session-relay';
import { TEST_EMAIL, TEST_PASSWORD } from './agt4.testkit';

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002';
const RUN_A = 'br_00000000-0000-4000-8000-00000000000a';
const RUN_B = 'br_00000000-0000-4000-8000-00000000000b';
const RUN_CLOUD = 'br_00000000-0000-4000-8000-00000000000c';
const LOGIN_A = '11111111-0000-4000-8000-000000000001';
const LOGIN_B = '22222222-0000-4000-8000-000000000002';

let server: Server;
let base: string;
const bodies: unknown[] = [];

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: any, _res, next) => {
    const id = req.header('x-test-user');
    if (id) req.user = { id, userId: id, email: `${id}@x.test`, role: 'USER', isChild: req.header('x-test-child') === '1' };
    next();
  });
  app.use('/api/crossmodel', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error' });
    return res.status(500).json({ error: 'Internal' });
  });
  return app;
}

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel`;
});
afterAll(async () => {
  __setControlStoreForTests(null);
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(async () => {
  jest.clearAllMocks();
  bodies.length = 0; // the leak pin reads only its own test's responses
  __setControlStoreForTests(memoryControlStore());
  const t = new Date('2026-11-01T09:00:00.000Z');
  mockLogins = [
    { id: LOGIN_A, userId: ALICE, origin: 'https://login.example.test', username: TEST_EMAIL, secretEnc: 'CIPHERTEXT-A', createdAt: t, lastUsedAt: null },
    { id: LOGIN_B, userId: BOB, origin: 'https://other.example.test', username: 'bob.test', secretEnc: 'CIPHERTEXT-B', createdAt: t, lastUsedAt: t },
  ];
  mockConfirmRows.length = 0;
  mockChats.length = 0;
  mockChats.push({ id: 'chat-a', userId: ALICE, ghostMode: false }, { id: 'chat-ghost', userId: ALICE, ghostMode: true });
  await putBrowserRun({ runId: RUN_A, userId: ALICE, chatId: 'chat-a', sessionKey: 'chat:chat-a', driver: 'hosted', takeoverCapable: true, startedAt: Date.now() });
  await putBrowserRun({ runId: RUN_B, userId: ALICE, chatId: 'chat-a', sessionKey: 'chat:chat-a', driver: 'hosted', takeoverCapable: true, startedAt: Date.now() });
  await putBrowserRun({ runId: RUN_CLOUD, userId: ALICE, chatId: 'chat-a', sessionKey: null, driver: 'cloud', takeoverCapable: false, startedAt: Date.now() });
  mockSessionAction.mockImplementation(async (_k: string, a: any) =>
    a.name === 'screenshot' ? { ok: true, action: 'screenshot', url: 'https://login.example.test/', screenshotBase64: 'FRAME' } : { ok: true, action: a.name, url: 'https://login.example.test/' });
});

async function call(method: string, path: string, opts: { user?: string | null; child?: boolean; body?: unknown } = {}) {
  const user = opts.user === undefined ? ALICE : opts.user;
  const headers: Record<string, string> = {};
  if (user) headers['x-test-user'] = user;
  if (opts.child) headers['x-test-child'] = '1';
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const body: any = await res.json().catch(() => null);
  bodies.push(body);
  return { status: res.status, body };
}

const mintFor = (over: Partial<Parameters<typeof mintCredentialRequest>[0]> = {}) =>
  mintCredentialRequest({ runId: RUN_A, userId: ALICE, chatId: 'chat-a', origin: 'https://login.example.test', fields: ['email', 'password'], allowSave: true, ...over });
const VALUES = { email: TEST_EMAIL, password: TEST_PASSWORD };

// ── Saved logins ─────────────────────────────────────────────────────────────

describe('saved logins — owner only', () => {
  it('lists only the caller\'s logins, with host and no secret', async () => {
    const { status, body } = await call('GET', '/browser-agent/saved-logins');
    expect(status).toBe(200);
    expect(body.data.logins).toEqual([
      { id: LOGIN_A, origin: 'https://login.example.test', host: 'login.example.test', username: TEST_EMAIL, createdAt: '2026-11-01T09:00:00.000Z', lastUsedAt: null, alwaysAllowed: false },
    ]);
    expect(JSON.stringify(body)).not.toContain('CIPHERTEXT');
  });

  it('deletes the caller\'s own login; another user\'s is a 404 and stays', async () => {
    expect((await call('DELETE', `/browser-agent/saved-logins/${LOGIN_B}`)).status).toBe(404);
    expect(mockLogins.some((r) => r.id === LOGIN_B)).toBe(true);
    expect((await call('DELETE', `/browser-agent/saved-logins/${LOGIN_A}`)).status).toBe(200);
    expect(mockLogins.some((r) => r.id === LOGIN_A)).toBe(false);
  });

  it('ask-every-time revokes the caller\'s standing approval; another user\'s login is a 404', async () => {
    mockConfirmRows.push({ id: 'cf_1', userId: ALICE, tool: 'browser.saved_login_reuse', status: 'consumed', args: { savedLoginId: LOGIN_A }, result: { decision: 'always' }, createdAt: new Date() });
    expect((await call('GET', '/browser-agent/saved-logins')).body.data.logins[0].alwaysAllowed).toBe(true);
    expect((await call('POST', `/browser-agent/saved-logins/${LOGIN_B}/ask-every-time`)).status).toBe(404);
    const r = await call('POST', `/browser-agent/saved-logins/${LOGIN_A}/ask-every-time`);
    expect(r.body.data.revoked).toBe(1);
    expect((await call('GET', '/browser-agent/saved-logins')).body.data.logins[0].alwaysAllowed).toBe(false);
  });

  it('a malformed id is a 400', async () => {
    expect((await call('DELETE', '/browser-agent/saved-logins/not-a-uuid')).status).toBe(400);
  });
});

describe('saved-login confirm card', () => {
  const CF = 'cf_00000000-0000-4000-8000-000000000001';
  beforeEach(() => {
    mockConfirmRows.push({ id: CF, userId: ALICE, chatId: 'chat-a', tool: 'browser.saved_login_reuse', status: 'pending', args: { savedLoginId: LOGIN_A }, createdAt: new Date() });
  });
  it('the owner answers it once; a second answer is a 409; another user gets a 404', async () => {
    expect((await call('POST', `/browser-agent/saved-login-confirmations/${CF}`, { user: BOB, body: { decision: 'once' } })).status).toBe(404);
    expect((await call('POST', `/browser-agent/saved-login-confirmations/${CF}`, { body: { decision: 'always' } })).status).toBe(200);
    expect(mockConfirmRows[0]).toMatchObject({ status: 'consumed', result: { decision: 'always' } });
    expect((await call('POST', `/browser-agent/saved-login-confirmations/${CF}`, { body: { decision: 'deny' } })).status).toBe(409);
  });
  it('an unknown decision is a 400', async () => {
    expect((await call('POST', `/browser-agent/saved-login-confirmations/${CF}`, { body: { decision: 'maybe' } })).status).toBe(400);
  });
});

// ── Private credential form ──────────────────────────────────────────────────

describe('private credential form — one-time token', () => {
  it('accepts the owner once; the values reach the run ENCRYPTED and round-trip', async () => {
    const { request, token } = await mintFor();
    const r = await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: VALUES, save: true } });
    expect(r).toEqual({ status: 200, body: { success: true, data: { accepted: true, saved: true } } });
    const msg = await takeRunControl(RUN_A);
    expect(msg?.kind).toBe('credentials');
    const enc = (msg as any).payloadEnc as string;
    expect(enc).not.toContain(TEST_PASSWORD);
    expect(enc).not.toContain(TEST_EMAIL);
    expect(JSON.parse(decryptValue(enc))).toEqual({ values: VALUES });
    // Replay: the same token again is gone.
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: VALUES } })).status).toBe(410);
  });

  it('refuses the wrong user (404) without burning the form', async () => {
    const { request, token } = await mintFor();
    // Bob cannot even see Alice's run.
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { user: BOB, body: { requestId: request.requestId, token, values: VALUES } })).status).toBe(404);
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: VALUES } })).status).toBe(200);
  });

  it('refuses the wrong run (404) without burning the form', async () => {
    const { request, token } = await mintFor();
    expect((await call('POST', `/browser-agent/runs/${RUN_B}/credentials`, { body: { requestId: request.requestId, token, values: VALUES } })).status).toBe(404);
    expect(await takeRunControl(RUN_B)).toBeNull();
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: VALUES } })).status).toBe(200);
  });

  it('refuses a bad token (403) and an expired form (410)', async () => {
    const { request, token } = await mintFor();
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token: `${token}x`, values: VALUES } })).status).toBe(403);
    const expired = await mintFor({ ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 15));
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: expired.request.requestId, token: expired.token, values: VALUES } })).status).toBe(410);
  });

  it('an incomplete or extra-field answer is a 400 that does not burn the form', async () => {
    const { request, token } = await mintFor();
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: { email: TEST_EMAIL } } })).status).toBe(400);
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: { ...VALUES, otp: '4242' } } })).status).toBe(400);
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: { ...VALUES, ssn: 'x' } } })).status).toBe(400);
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: VALUES } })).status).toBe(200);
  });

  it('a ghost chat never saves, whatever the client sends', async () => {
    const { request, token } = await mintFor({ chatId: 'chat-ghost', allowSave: true });
    const r = await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: VALUES, save: true } });
    expect(r.body.data.saved).toBe(false);
    expect((await takeRunControl(RUN_A) as any).save).toBe(false);
  });

  it('cancel uses the same proof and tells the run', async () => {
    const { request, token } = await mintFor();
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials/cancel`, { user: BOB, body: { requestId: request.requestId, token } })).status).toBe(404);
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/credentials/cancel`, { body: { requestId: request.requestId, token } })).status).toBe(200);
    expect(await takeRunControl(RUN_A)).toEqual({ kind: 'credentials_cancel', requestId: request.requestId });
  });

  it('no response body and no log line ever carries a value', async () => {
    const { request, token } = await mintFor();
    await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: VALUES } });
    await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: request.requestId, token, values: VALUES } });
    await call('POST', `/browser-agent/runs/${RUN_A}/credentials`, { body: { requestId: 'cr_x', token: 'y', values: { password: `${TEST_PASSWORD}\u0000` } } });
    const logs = JSON.stringify([(logger.info as jest.Mock).mock.calls, (logger.warn as jest.Mock).mock.calls, (logger.error as jest.Mock).mock.calls]);
    const surface = JSON.stringify(bodies) + logs;
    expect(surface).not.toContain(TEST_PASSWORD);
    expect(surface).not.toContain(TEST_EMAIL);
  });
});

// ── Takeover ─────────────────────────────────────────────────────────────────

describe('takeover — owner only, active only', () => {
  const input = { type: 'click', x: 100, y: 120 };

  it('refuses input before a takeover, while only requested, and after hand-back', async () => {
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/takeover/input`, { body: input })).status).toBe(409);
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/takeover`)).body.data.state).toBe('requested');
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/takeover/input`, { body: input })).status).toBe(409);
    expect((await call('GET', `/browser-agent/runs/${RUN_A}/takeover/frame`)).status).toBe(409);
    expect(mockSessionAction).not.toHaveBeenCalled();
  });

  it('forwards input to the session\'s browser while active, then refuses it after hand-back', async () => {
    await call('POST', `/browser-agent/runs/${RUN_A}/takeover`);
    const t = await getTakeover(RUN_A);
    await putTakeover({ ...t!, state: 'active', activatedAt: Date.now() }); // the run paused
    const r = await call('POST', `/browser-agent/runs/${RUN_A}/takeover/input`, { body: input });
    expect(r.status).toBe(200);
    expect(r.body.data.frame).toMatchObject({ screenshotBase64: 'FRAME', mime: 'image/jpeg' });
    expect(mockSessionAction).toHaveBeenCalledWith('chat:chat-a', { name: 'input', input }, 15_000);
    expect((await call('GET', `/browser-agent/runs/${RUN_A}/takeover`)).body.data.state).toBe('active');
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/takeover/hand-back`)).body.data.state).toBe('handed_back');
    expect((await call('POST', `/browser-agent/runs/${RUN_A}/takeover/input`, { body: input })).status).toBe(409);
  });

  it('another user can neither take over, send input, read frames nor hand back (404)', async () => {
    await putTakeover({ runId: RUN_A, userId: ALICE, state: 'active', requestedAt: Date.now(), activatedAt: Date.now(), lastActivityAt: Date.now() });
    for (const [m, p, b] of [
      ['POST', `/browser-agent/runs/${RUN_A}/takeover`, undefined],
      ['POST', `/browser-agent/runs/${RUN_A}/takeover/input`, input],
      ['GET', `/browser-agent/runs/${RUN_A}/takeover/frame`, undefined],
      ['POST', `/browser-agent/runs/${RUN_A}/takeover/hand-back`, undefined],
      ['GET', `/browser-agent/runs/${RUN_A}/takeover`, undefined],
    ] as const) {
      expect((await call(m, p, { user: BOB, body: b })).status).toBe(404);
    }
    expect(mockSessionAction).not.toHaveBeenCalled();
    expect((await getTakeover(RUN_A))!.state).toBe('active');
  });

  it('a run that cannot be taken over (cloud) is a 409; an unknown run is a 404', async () => {
    expect((await call('POST', `/browser-agent/runs/${RUN_CLOUD}/takeover`)).status).toBe(409);
    expect((await call('POST', '/browser-agent/runs/br_00000000-0000-4000-8000-0000000000ff/takeover')).status).toBe(404);
  });

  it('malformed input is a 400 and never forwarded', async () => {
    await putTakeover({ runId: RUN_A, userId: ALICE, state: 'active', requestedAt: Date.now(), activatedAt: Date.now(), lastActivityAt: Date.now() });
    for (const bad of [{ type: 'click', x: 'a', y: 1 }, { type: 'text', text: '' }, { type: 'teleport' }, { type: 'click', x: 1, y: 1, button: 'fourth' }]) {
      expect((await call('POST', `/browser-agent/runs/${RUN_A}/takeover/input`, { body: bad })).status).toBe(400);
    }
    expect(mockSessionAction).not.toHaveBeenCalled();
  });
});

describe('standalone cloud browser session routes', () => {
  beforeEach(() => {
    mockBrowserEnabled.mockReturnValue(true);
    mockSessionAvailable.mockResolvedValue(true);
  });
  afterEach(() => {
    __stopAllSessionPumpsForTests();
  });

  it('GET /session/status reports availability and open tabs for the caller profile', async () => {
    mockSessionAction.mockResolvedValueOnce({
      ok: true, action: 'tabs', url: 'https://oplaytcg.com/login',
      tabs: [{ index: 0, url: 'https://oplaytcg.com/login', title: 'Login', active: true }],
    });
    const r = await call('GET', '/browser-agent/session/status');
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({
      enabled: true, available: true, profileScope: 'user', url: 'https://oplaytcg.com/login',
    });
    expect(mockSessionAction).toHaveBeenCalledWith(`user:${ALICE}`, { name: 'tabs' }, 10_000);
  });

  it('POST /session/open normalizes bare domains, navigates and returns a JPEG frame + BrightData proxy flags', async () => {
    mockSessionAction
      .mockResolvedValueOnce({ ok: true, action: 'tabs', tabs: [] })
      .mockResolvedValueOnce({
        ok: true,
        action: 'navigate',
        url: 'https://oplaytcg.com/',
        proxyUsed: true,
        proxyEscalated: true,
        proxyReason: 'cloudflare-security-verification',
      })
      .mockResolvedValueOnce({
        ok: true,
        action: 'screenshot',
        url: 'https://oplaytcg.com/',
        screenshotBase64: 'JPEG_DATA',
        mime: 'image/jpeg',
        tabs: [],
        proxyUsed: true,
      });
    const r = await call('POST', '/browser-agent/session/open', { body: { url: 'oplaytcg.com' } });
    expect(r.status).toBe(200);
    expect(r.body.data.frame).toMatchObject({ screenshotBase64: 'JPEG_DATA', mime: 'image/jpeg', proxyUsed: true });
    expect(r.body.data.proxyUsed).toBe(true);
    expect(r.body.data.proxyEscalated).toBe(true);
    expect(r.body.data.proxyReason).toBe('cloudflare-security-verification');
    expect(mockSessionAction).toHaveBeenCalledWith(`user:${ALICE}`, { name: 'navigate', url: 'https://oplaytcg.com/' }, 60_000);
  });

  it('POST /session/navigate supports goto, back, forward, reload and tab switching', async () => {
    mockSessionAction
      .mockResolvedValueOnce({ ok: true, action: 'back', url: 'https://oplaytcg.com/', tabs: [] })
      .mockResolvedValueOnce({ ok: true, action: 'screenshot', url: 'https://oplaytcg.com/', screenshotBase64: 'F2', mime: 'image/jpeg', tabs: [] });
    const r = await call('POST', '/browser-agent/session/navigate', { body: { action: 'back' } });
    expect(r.status).toBe(200);
    expect(r.body.data.url).toBe('https://oplaytcg.com/');
    expect((await call('POST', '/browser-agent/session/navigate', { body: { action: 'goto', url: 'javascript:alert(1)' } })).status).toBe(400);
  });

  it('POST /session/reset wipes the caller profile', async () => {
    mockSessionAction.mockResolvedValueOnce({ ok: true, action: 'reset_profile', tabs: [] });
    const r = await call('POST', '/browser-agent/session/reset');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ reset: true });
    expect(mockSessionAction).toHaveBeenCalledWith(`user:${ALICE}`, { name: 'reset_profile' }, 15_000);
  });

  it('returns 503 when BROWSER_SERVICE_ENABLED is off', async () => {
    mockBrowserEnabled.mockReturnValue(false);
    const st = await call('GET', '/browser-agent/session/status');
    expect(st.status).toBe(200);
    expect(st.body.data.enabled).toBe(false);
    expect((await call('POST', '/browser-agent/session/open', { body: {} })).status).toBe(503);
  });
});

describe('child accounts', () => {
  it('are refused on every route', async () => {
    for (const [m, p] of [
      ['GET', '/browser-agent/saved-logins'],
      ['DELETE', `/browser-agent/saved-logins/${LOGIN_A}`],
      ['POST', `/browser-agent/runs/${RUN_A}/credentials`],
      ['POST', `/browser-agent/runs/${RUN_A}/takeover`],
      ['POST', `/browser-agent/runs/${RUN_A}/takeover/input`],
      ['POST', `/browser-agent/runs/${RUN_A}/takeover/navigate`],
      ['GET', '/browser-agent/session/status'],
      ['POST', '/browser-agent/session/open'],
      ['POST', '/browser-agent/session/input'],
      ['POST', '/browser-agent/session/reset'],
    ] as const) {
      expect((await call(m, p, { child: true, body: m === 'GET' ? undefined : {} })).status).toBe(403);
    }
  });
});
