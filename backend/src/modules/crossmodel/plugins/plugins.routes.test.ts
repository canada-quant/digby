/**
 * ENG-9 — the admin plugin routes over real HTTP (app.listen(0) + fetch, the
 * coding-roles.routes.test.ts idiom). The real router, zod validation,
 * controller and registry run against a temp plugin directory; the instance
 * context store is an in-memory map. (401 without a token is pinned with the
 * real guard in route-posture.test.ts.)
 *
 * Pins: a non-admin is 403 before the registry runs, a child account 403;
 * GET lists the plugins (status, version, hooks, tools); PUT enables (digest
 * pinned) / disables; 409 when plugins are off on the server, 404 unknown, 400
 * invalid plugin / bad name / bad body; there is no route that writes files.
 */

const store = new Map<string, any>();
const mockStoreGet = jest.fn(async (ns: string[], key: string) => store.get(`${ns.join('/')}::${key}`) ?? null);
const mockStorePut = jest.fn(async (ns: string[], key: string, value: any) => { store.set(`${ns.join('/')}::${key}`, JSON.parse(JSON.stringify(value))); });
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...(a as [string[], string])),
  storePut: (...a: any[]) => mockStorePut(...(a as [string[], string, any])),
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// middleware/auth's import chain is jest-unsafe; rejectChild keeps its real one-line contract.
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import router from './plugins.routes';
import { AppError } from '../../../middleware/app-error';
import { clearPluginCache, PLUGINS_STORE_NS, PLUGINS_STORE_KEY } from './plugin-registry';

const ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const MEMBER = 'bbbbbbbb-0000-4000-8000-000000000002';
const REFERENCE_DIR = path.resolve(__dirname, '../../../../../plugins/examples/audit-log');
const STORE_KEY = `${PLUGINS_STORE_NS.join('/')}::${PLUGINS_STORE_KEY}`;

let server: Server;
let base: string;
let root: string;

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: any, _res, next) => {
    const id = req.header('x-test-user');
    if (id) req.user = { id, userId: id, email: `${id}@x.test`, role: id === ADMIN ? 'ADMIN' : 'USER', isChild: req.header('x-test-child') === '1' };
    next();
  });
  app.use('/api/crossmodel', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error', details: err.issues });
    return res.status(500).json({ error: 'Internal' });
  });
  return app;
}

const send = (method: string, p: string, opts: { user?: string; child?: boolean; body?: unknown } = {}) => fetch(`${base}${p}`, {
  method,
  headers: {
    ...(opts.user ? { 'x-test-user': opts.user } : {}),
    ...(opts.child ? { 'x-test-child': '1' } : {}),
    ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
  },
  body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
});

const json = (res: { json(): Promise<unknown> }): Promise<any> => res.json();

const ENV = { ...process.env };
beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(async () => {
  jest.clearAllMocks();
  store.clear();
  clearPluginCache();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'eng9-routes-'));
  await fs.cp(REFERENCE_DIR, path.join(root, 'audit-log'), { recursive: true });
  process.env = { ...ENV, DIGBY_PLUGINS_DIR: root };
});
afterEach(async () => {
  process.env = ENV;
  await fs.rm(root, { recursive: true, force: true });
});

describe('admin plugin routes (ENG-9)', () => {
  it('a non-admin gets 403 on every route before the registry runs; a child account 403s', async () => {
    for (const [method, p, body] of [['GET', '/admin/plugins', undefined], ['PUT', '/admin/plugins/audit-log', { enabled: true }]] as const) {
      const res = await send(method, p, { user: MEMBER, body });
      expect(res.status).toBe(403);
      expect(await json(res)).toEqual({ error: 'Forbidden: admin access required' });
      const child = await send(method, p, { user: ADMIN, child: true, body });
      expect(child.status).toBe(403);
      expect(await json(child)).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
    expect(mockStoreGet).not.toHaveBeenCalled();
    expect(mockStorePut).not.toHaveBeenCalled();
  });

  it('GET lists the installed plugins with status, version, hooks and tools', async () => {
    const res = await send('GET', '/admin/plugins', { user: ADMIN });
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data).toMatchObject({ configured: true, dir: expect.any(String), rootError: null, problems: [] });
    expect(data.plugins).toEqual([expect.objectContaining({
      name: 'audit-log', version: '1.0.0', status: 'disabled', tools: [],
      hooks: [{ point: 'afterToolCall', module: 'hooks.js', export: 'afterToolCall', required: false, timeoutMs: 500, order: 100 }],
    })]);
  });

  it('PUT enables (pins the digest) and disables', async () => {
    let res = await send('PUT', '/admin/plugins/audit-log', { user: ADMIN, body: { enabled: true } });
    expect(res.status).toBe(200);
    let data = (await json(res)).data;
    expect(data.plugins[0]).toMatchObject({ status: 'enabled', enabledBy: ADMIN });
    expect(store.get(STORE_KEY).enabled).toEqual([expect.objectContaining({ name: 'audit-log', digest: data.plugins[0].digest })]);
    res = await send('PUT', '/admin/plugins/audit-log', { user: ADMIN, body: { enabled: false } });
    data = (await json(res)).data;
    expect(data.plugins[0].status).toBe('disabled');
    expect(store.get(STORE_KEY).enabled).toEqual([]);
  });

  it('400 for a bad name / body or an invalid plugin; 404 unknown; 409 when plugins are off', async () => {
    expect((await send('PUT', '/admin/plugins/Bad_Name', { user: ADMIN, body: { enabled: true } })).status).toBe(400);
    expect((await send('PUT', '/admin/plugins/audit-log', { user: ADMIN, body: { enabled: 'yes' } })).status).toBe(400);
    expect((await send('PUT', '/admin/plugins/audit-log', { user: ADMIN, body: { enabled: true, digest: 'forged' } })).status).toBe(400);
    expect((await send('PUT', '/admin/plugins/nothing-here', { user: ADMIN, body: { enabled: true } })).status).toBe(404);
    await fs.mkdir(path.join(root, 'broken'));
    await fs.writeFile(path.join(root, 'broken', 'digby-plugin.json'), '{"name":"broken"}');
    const bad = await send('PUT', '/admin/plugins/broken', { user: ADMIN, body: { enabled: true } });
    expect(bad.status).toBe(400);
    expect((await json(bad)).error).toMatch(/Plugin "broken" is not valid/);
    expect(mockStorePut).not.toHaveBeenCalled();

    delete process.env.DIGBY_PLUGINS_DIR;
    const off = await send('GET', '/admin/plugins', { user: ADMIN });
    expect((await json(off)).data).toMatchObject({ configured: false, plugins: [] });
    const put = await send('PUT', '/admin/plugins/audit-log', { user: ADMIN, body: { enabled: true } });
    expect(put.status).toBe(409);
    expect((await json(put)).error).toMatch(/set DIGBY_PLUGINS_DIR/);
  });

  it('there is no route that uploads or writes plugin files', async () => {
    for (const [method, p] of [['POST', '/admin/plugins'], ['POST', '/admin/plugins/audit-log'], ['DELETE', '/admin/plugins/audit-log'], ['PATCH', '/admin/plugins/audit-log']]) {
      expect((await send(method, p, { user: ADMIN, body: { manifest: {} } })).status).toBe(404);
    }
  });
});
