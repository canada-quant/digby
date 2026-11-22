/**
 * AGT-7 — the connector catalogue ROUTES over real HTTP (app.listen(0) +
 * fetch, the action-rules.routes idiom). The real router, zod schemas,
 * validate middleware, controller and services run over an in-memory store.
 * Pins: the catalogue answers per viewer (admin sees local servers as
 * available); the demand body takes ONLY kind + app (anything else is a 400)
 * and the ranked list is ADMIN-ONLY (403 otherwise); the fallback setting
 * defaults to "ask" and accepts only off / ask / allow; child accounts are
 * refused everywhere; air-gap mode hides egress entries.
 */

const mockStore = new Map<string, any>();
const k = (ns: string, key: string) => `${ns}\u0000${key}`;
const mockPrisma: any = {
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => {
      const v = mockStore.get(k(where.namespacePath_key.namespacePath, where.namespacePath_key.key));
      return v === undefined ? null : { key: where.namespacePath_key.key, value: v, expiresAt: null };
    }),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const id = k(where.namespacePath_key.namespacePath, where.namespacePath_key.key);
      mockStore.set(id, mockStore.has(id) ? update.value : create.value);
    }),
    count: jest.fn(async ({ where }: any) => [...mockStore.keys()].filter((x) => x.startsWith(`${where.namespacePath}\u0000`)).length),
    findMany: jest.fn(async ({ where }: any) => [...mockStore.entries()].filter(([x]) => x.startsWith(`${where.namespacePath}\u0000`) && (!where.key?.startsWith || x.split('\u0000')[1].startsWith(where.key.startsWith))).map(([x, value]) => ({ key: x.split('\u0000')[1], value }))),
  },
  $executeRaw: jest.fn(async (_s: TemplateStringsArray, ns: string, key: string, first: string, name: string, s: number, r: number, day: string) => {
    const id = k(ns, key);
    const prev = mockStore.get(id);
    mockStore.set(id, prev ? { name: prev.name ?? name, searches: prev.searches + s, requests: prev.requests + r, firstDay: prev.firstDay, lastDay: day } : JSON.parse(first));
    return 1;
  }),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('../imessage/imessage.service', () => ({ __esModule: true, listAgents: jest.fn(async () => []), isOnline: () => false }));
jest.mock('../browser-agent/router', () => ({ __esModule: true, localBrowserAvailable: () => false }));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './connectors.routes';
import { _resetDemandBounds } from './connector-demand';
import { invalidateFallbackNote } from './connector-fallback';

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const ADMIN = 'cccccccc-0000-4000-8000-000000000003';

let server: Server;
let base: string;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    const id = req.header('x-test-user');
    if (id) req.user = { id, userId: id, email: `${id}@x.test`, role: req.header('x-test-role') || 'USER', isChild: req.header('x-test-child') === '1' };
    next();
  });
  app.use('/api/crossmodel/connectors', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error' });
    return res.status(err?.statusCode ?? 500).json({ error: err?.message ?? 'Internal' });
  });
  return app;
}

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel/connectors`;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });
const ENV = { ...process.env };
beforeEach(() => { mockStore.clear(); _resetDemandBounds(); invalidateFallbackNote(); process.env = { ...ENV }; delete process.env.DIGBY_AIRGAP; });

function call(method: string, path: string, opts: { user?: string; admin?: boolean; child?: boolean; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'x-test-user': opts.user ?? ALICE };
  if (opts.admin) headers['x-test-role'] = 'ADMIN';
  if (opts.child) headers['x-test-child'] = '1';
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${base}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}

describe('GET /catalog', () => {
  it('answers the viewer\'s catalogue: statuses, the fallback context, categories', async () => {
    const res = await call('GET', '/catalog');
    expect(res.status).toBe(200);
    const { data } = await res.json() as any;
    expect(data).toMatchObject({ airgap: false, hiddenForAirgap: 0, admin: false, fallback: { mode: 'ask', computer: 'none', browser: 'read' } });
    const fs = data.entries.find((e: any) => e.id === 'mcp:filesystem');
    expect(fs).toMatchObject({ status: 'needs_admin', statusReason: 'admin_only' });
    const asAdmin = await (await call('GET', '/catalog', { user: ADMIN, admin: true })).json() as any;
    expect(asAdmin.data.admin).toBe(true);
    expect(asAdmin.data.entries.find((e: any) => e.id === 'mcp:filesystem').status).toBe('available');
  });

  it('air-gap mode hides every entry that needs egress', async () => {
    process.env.DIGBY_AIRGAP = '1';
    const { data } = await (await call('GET', '/catalog')).json() as any;
    expect(data.airgap).toBe(true);
    expect(data.hiddenForAirgap).toBeGreaterThan(0);
    expect(data.entries.every((e: any) => e.airgap)).toBe(true);
  });
});

describe('demand log', () => {
  it('POST takes ONLY { kind, app }: extra fields, unknown kinds and over-long names are 400; a valid one is 202 and never echoes', async () => {
    expect((await call('POST', '/demand', { body: { kind: 'request', app: 'Figma', email: 'x@y.z' } })).status).toBe(400);
    expect((await call('POST', '/demand', { body: { kind: 'vote', app: 'Figma' } })).status).toBe(400);
    expect((await call('POST', '/demand', { body: { kind: 'request', app: 'x'.repeat(81) } })).status).toBe(400);
    const ok = await call('POST', '/demand', { body: { kind: 'request', app: 'Figma' } });
    expect(ok.status).toBe(202);
    expect(await ok.json()).toEqual({ success: true, data: { recorded: true } });
    const dropped = await call('POST', '/demand', { body: { kind: 'search_miss', app: 'jane@example.com' } });
    expect(await dropped.json()).toEqual({ success: true, data: { recorded: false } });
  });

  it('GET is ADMIN-ONLY and ranks by requests, then searches — with no user content but the app name', async () => {
    await call('POST', '/demand', { body: { kind: 'search_miss', app: 'Procore' } });
    await call('POST', '/demand', { user: ADMIN, body: { kind: 'search_miss', app: 'procore' } });
    await call('POST', '/demand', { body: { kind: 'request', app: 'Figma' } });
    expect((await call('GET', '/demand')).status).toBe(403);
    const res = await call('GET', '/demand', { user: ADMIN, admin: true });
    expect(res.status).toBe(200);
    const { data } = await res.json() as any;
    expect(data.total).toBe(2);
    expect(data.rows.map((r: any) => [r.name, r.requests, r.searches])).toEqual([['figma', 1, 0], ['procore', 0, 2]]);
    expect(JSON.stringify(data)).not.toContain(ALICE);
    expect(Object.keys(data.rows[0]).sort()).toEqual(['firstDay', 'lastDay', 'name', 'requests', 'searches']);
  });
});

describe('fallback setting', () => {
  it('defaults to ask; accepts only off / ask / allow; persists per user', async () => {
    expect(await (await call('GET', '/preferences')).json()).toEqual({ success: true, data: { fallback: 'ask' } });
    expect((await call('PUT', '/preferences', { body: { fallback: 'always' } })).status).toBe(400);
    expect((await call('PUT', '/preferences', { body: { fallback: 'allow', extra: 1 } })).status).toBe(400);
    expect((await call('PUT', '/preferences', { body: { fallback: 'allow' } })).status).toBe(200);
    expect(await (await call('GET', '/preferences')).json()).toEqual({ success: true, data: { fallback: 'allow' } });
    expect(await (await call('GET', '/preferences', { user: ADMIN })).json()).toEqual({ success: true, data: { fallback: 'ask' } });
  });
});

describe('child accounts', () => {
  it.each([['GET', '/catalog'], ['POST', '/demand'], ['GET', '/demand'], ['GET', '/preferences'], ['PUT', '/preferences']])('%s %s → 403', async (method, path) => {
    const res = await call(method, path, { child: true, body: method === 'GET' ? undefined : { kind: 'request', app: 'x', fallback: 'off' } });
    expect(res.status).toBe(403);
  });
});
