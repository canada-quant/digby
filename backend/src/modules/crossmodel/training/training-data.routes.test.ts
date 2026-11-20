/**
 * ENG-17 — the training-data routes over real HTTP (app.listen(0) + fetch, the
 * plugins.routes.test.ts idiom): the real router, zod validation, controller,
 * loader, builder and exporter run against an in-memory instance (fake Prisma
 * + an in-memory context store) and a temp TRAINING_DATA_DIR.
 *
 * Pins: admin-only (a member is 403 before anything runs), rejectChild on every
 * route (the per-person ones too), settings validation, the 409 while the
 * instance switch is off, export → poll → download (gzip JSONL, every line
 * valid) → delete, the live stream (plain + gzip, limit), the dry-run stats
 * with filters, and the person's own opt-in / opt-out.
 */

jest.mock('../memory/context-store', () => {
  const rows = new Map<string, any>();
  const k = (ns: string[], key: string) => `${ns.join(':')}::${key}`;
  return {
    __esModule: true,
    __rows: rows,
    storeGet: jest.fn(async (ns: string[], key: string) => rows.get(k(ns, key)) ?? null),
    storePut: jest.fn(async (ns: string[], key: string, value: any) => { rows.set(k(ns, key), JSON.parse(JSON.stringify(value))); }),
    storeDelete: jest.fn(async (ns: string[], key: string) => { rows.delete(k(ns, key)); }),
    storeListNamespace: jest.fn(async (ns: string[]) => [...rows.entries()].filter(([key]) => key.startsWith(`${ns.join(':')}::`)).map(([key, value]) => ({ key: key.split('::')[1], value, createdAt: null, updatedAt: null }))),
  };
});
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_t, prop) => (globalThis as any).__eng17Db?.[prop] }),
}));
// middleware/auth's import chain is jest-unsafe; rejectChild keeps its real one-line contract.
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));

import crypto from 'crypto';
import express, { Express, NextFunction, Request, Response } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './training-data.routes';
import { validateTrajectoryLine } from './trajectory-schema';
import { TRAINING_CONFIG_KEY, TRAINING_STORE_NS } from './trajectory-settings';
import { scenario, WINDOW } from './__fixtures__/scenario.testkit';
import { OWNER } from './__fixtures__/runs';

const ADMIN = OWNER; // the instance admin is also the owner of the fixture runs
const MEMBER = 'bbbbbbbb-1111-4111-8111-000000000002';

let server: Server;
let base: string;
let dir: string;
let store: Map<string, any>;

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: any, _res, next) => {
    const id = req.header('x-test-user');
    if (id) req.user = { id, userId: id, email: `${id}@x.test`, role: req.header('x-test-role') ?? 'USER', isChild: req.header('x-test-child') === '1' };
    next();
  });
  app.use('/api/crossmodel', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error', details: err.issues });
    return res.status(500).json({ error: String(err?.message ?? err) });
  });
  return app;
}

type Who = 'admin' | 'member' | 'child' | 'none';
const send = (method: string, p: string, who: Who, body?: unknown) => fetch(`${base}/api/crossmodel${p}`, {
  method,
  headers: {
    ...(who === 'none' ? {} : { 'x-test-user': who === 'admin' ? ADMIN : MEMBER }),
    ...(who === 'admin' ? { 'x-test-role': 'ADMIN' } : {}),
    ...(who === 'child' ? { 'x-test-child': '1' } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});
const json = async (res: Response | globalThis.Response): Promise<any> => (res as globalThis.Response).json();
const since = WINDOW.since.toISOString();
const until = WINDOW.until.toISOString();
const turnOn = () => store.set(`${TRAINING_STORE_NS.join(':')}::${TRAINING_CONFIG_KEY}`, { enabled: true });

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.on('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

beforeEach(async () => {
  store = ((await import('../memory/context-store')) as any).__rows;
  store.clear();
  const s = scenario({ secret: `ghp_${crypto.randomBytes(24).toString('hex').slice(0, 36)}` });
  (globalThis as any).__eng17Db = s.client;
  // The scenario's stored choices go into the context store the controller reads.
  for (const r of s.db.store) store.set(`${r.namespacePath}::${r.key}`, r.value);
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'eng17-routes-'));
  process.env.TRAINING_DATA_DIR = dir;
});
afterEach(async () => {
  delete process.env.TRAINING_DATA_DIR;
  await fs.promises.rm(dir, { recursive: true, force: true });
});

const ADMIN_ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/admin/training-data'],
  ['PUT', '/admin/training-data/config', { enabled: true }],
  ['POST', '/admin/training-data/exports', { since }],
  ['GET', '/admin/training-data/exports'],
  ['GET', '/admin/training-data/exports/tx_0123456789abcdef'],
  ['GET', '/admin/training-data/exports/tx_0123456789abcdef/download'],
  ['DELETE', '/admin/training-data/exports/tx_0123456789abcdef'],
  ['GET', `/admin/training-data/stream?since=${encodeURIComponent(since)}`],
  ['POST', '/admin/training-data/stats', { since }],
];

describe('posture', () => {
  it('a member reaches the admin handlers, which 403 before anything runs', async () => {
    for (const [method, p, body] of ADMIN_ROUTES) {
      const res = await send(method, p, 'member', body);
      expect([method, p, res.status]).toEqual([method, p, 403]);
      expect(await json(res)).toEqual({ error: 'Forbidden: admin access required' });
    }
    expect(store.get(`${TRAINING_STORE_NS.join(':')}::${TRAINING_CONFIG_KEY}`)).toBeUndefined();
  });

  it('a child account is refused on every route (rejectChild), the per-person ones included', async () => {
    for (const [method, p, body] of [...ADMIN_ROUTES, ['GET', '/training-data/me'], ['PUT', '/training-data/me', { choice: 'in' }]] as Array<[string, string, unknown?]>) {
      const res = await send(method, p, 'child', body);
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });
});

describe('admin settings', () => {
  it('overview: defaults (off, auto → excluded on this multi-user instance), the consent picture, local storage', async () => {
    const res = await send('GET', '/admin/training-data', 'admin');
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data.config).toMatchObject({ enabled: false, userDefault: 'auto', piiRedaction: true, includeSystemPrompt: false, capture: { enabled: false } });
    expect(data.consent).toMatchObject({ adultUsers: 3, multiUser: true, defaultIncluded: false, optedIn: 0, optedOut: 1 });
    expect(data.storage.dir).toBe(path.resolve(dir));
  });

  it('PUT validates (unknown keys, out-of-range caps) and persists', async () => {
    expect((await send('PUT', '/admin/training-data/config', 'admin', { enabled: 'yes' })).status).toBe(400);
    expect((await send('PUT', '/admin/training-data/config', 'admin', { surprise: true })).status).toBe(400);
    expect((await send('PUT', '/admin/training-data/config', 'admin', { toolResultMaxChars: 10 })).status).toBe(400);
    const ok = await send('PUT', '/admin/training-data/config', 'admin', { enabled: true, piiRedaction: false, userDefault: 'include', capture: { enabled: true, retentionDays: 7 } });
    expect(ok.status).toBe(200);
    expect((await json(ok)).data).toMatchObject({ enabled: true, piiRedaction: false, userDefault: 'include', capture: { enabled: true, retentionDays: 7, maxMb: 2048 }, updatedBy: ADMIN });
  });
});

describe('exports', () => {
  it('refused (409) while the instance switch is off', async () => {
    expect((await send('POST', '/admin/training-data/exports', 'admin', { since })).status).toBe(409);
    expect((await send('GET', `/admin/training-data/stream?since=${encodeURIComponent(since)}`, 'admin')).status).toBe(409);
    expect((await send('POST', '/admin/training-data/stats', 'admin', { since })).status).toBe(409);
  });

  it('start → poll → download (gzip JSONL, every line valid) → delete; written under the local directory only', async () => {
    turnOn();
    store.set(`user:${OWNER}:training-data::state`, { choice: 'in' });
    const bad = await send('POST', '/admin/training-data/exports', 'admin', { since, kinds: ['everything'] });
    expect(bad.status).toBe(400);
    const started = await send('POST', '/admin/training-data/exports', 'admin', { since, until, kinds: ['coding', 'chat'] });
    expect(started.status).toBe(202);
    const { data: rec } = await json(started);
    expect(rec).toMatchObject({ status: 'running', id: expect.stringMatching(/^tx_[0-9a-f]{16}$/) });
    let done: any = null;
    for (let i = 0; i < 100 && !done; i += 1) {
      const r = await json(await send('GET', `/admin/training-data/exports/${rec.id}`, 'admin'));
      if (r.data.status !== 'running') done = r.data;
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(done).toMatchObject({ status: 'done', stats: { exported: 3, byKind: { coding: 1, chat: 2 } } });
    expect((await json(await send('GET', '/admin/training-data/exports', 'admin'))).data.map((r: any) => r.id)).toEqual([rec.id]);
    expect(fs.readdirSync(path.join(dir, 'exports'))).toEqual([`${rec.id}.jsonl.gz`]);

    const dl = await send('GET', `/admin/training-data/exports/${rec.id}/download`, 'admin');
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-type')).toBe('application/gzip');
    expect(dl.headers.get('content-disposition')).toContain(`digby-trajectories-${rec.id}.jsonl.gz`);
    const lines = zlib.gunzipSync(Buffer.from(await dl.arrayBuffer())).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    for (const l of lines) expect(validateTrajectoryLine(l)).toEqual([]);

    expect((await send('DELETE', `/admin/training-data/exports/${rec.id}`, 'admin')).status).toBe(200);
    expect((await send('GET', `/admin/training-data/exports/${rec.id}`, 'admin')).status).toBe(404);
    expect(fs.readdirSync(path.join(dir, 'exports'))).toEqual([]);
    expect((await send('GET', '/admin/training-data/exports/not-an-id/download', 'admin')).status).toBe(400);
  });

  it('the live stream: JSONL as it is built (plain and gzip), filters and limit applied', async () => {
    turnOn();
    store.set(`user:${OWNER}:training-data::state`, { choice: 'in' });
    const q = `since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`;
    const plain = await send('GET', `/admin/training-data/stream?${q}`, 'admin');
    expect(plain.status).toBe(200);
    expect(plain.headers.get('content-type')).toContain('application/x-ndjson');
    const lines = (await plain.text()).trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.id).sort()).toEqual(['chat:msg-chat-1', 'chat:msg-chat-2', 'coding:run-coding-1']);
    for (const l of lines) expect(validateTrajectoryLine(l)).toEqual([]);

    const gz = await send('GET', `/admin/training-data/stream?${q}&gzip=1&kinds=coding&limit=5`, 'admin');
    expect(gz.headers.get('content-type')).toBe('application/gzip');
    const coding = zlib.gunzipSync(Buffer.from(await gz.arrayBuffer())).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(coding.map((l) => l.id)).toEqual(['coding:run-coding-1']);

    const one = await send('GET', `/admin/training-data/stream?${q}&limit=1`, 'admin');
    expect((await one.text()).trim().split('\n')).toHaveLength(1);
    expect((await send('GET', `/admin/training-data/stream?${q}&minReward=lots`, 'admin')).status).toBe(400);
  });

  it('dry-run stats with filters: counts, exclusions, label coverage', async () => {
    turnOn();
    store.set(`user:${OWNER}:training-data::state`, { choice: 'in' });
    const all = (await json(await send('POST', '/admin/training-data/stats', 'admin', { since, until }))).data.stats;
    expect(all).toMatchObject({ exported: 3, excluded: { kid: 1, deleted: 1, opted_out: 1, ghost: 2, author_excluded: 1 } });
    expect(all.labelCoverage).toMatchObject({ outcome: 3, check: 1 });
    const checks = (await json(await send('POST', '/admin/training-data/stats', 'admin', { since, until, hasChecks: true, minReward: 0, model: 'glm', role: 'coding' }))).data.stats;
    expect(checks.exported).toBe(1);
    expect(checks.excluded.filtered).toBe(2);
  });
});

describe('the person\'s own choice', () => {
  it('GET / PUT — opt in, opt out, back to the default; never another person\'s', async () => {
    turnOn();
    const me = await json(await send('GET', '/training-data/me', 'member'));
    expect(me.data).toMatchObject({ choice: null, included: false, reason: 'not_opted_in', instanceEnabled: true, defaultIncluded: false, piiRedaction: true });
    expect((await send('PUT', '/training-data/me', 'member', { choice: 'maybe' })).status).toBe(400);
    const inn = await json(await send('PUT', '/training-data/me', 'member', { choice: 'in' }));
    expect(inn.data).toMatchObject({ choice: 'in', included: true });
    expect(store.get(`user:${MEMBER}:training-data::state`)).toMatchObject({ choice: 'in' });
    expect(store.get(`user:${OWNER}:training-data::state`)).toBeUndefined();
    const out = await json(await send('PUT', '/training-data/me', 'member', { choice: 'out' }));
    expect(out.data).toMatchObject({ choice: 'out', included: false, reason: 'opted_out' });
    const reset = await json(await send('PUT', '/training-data/me', 'member', { choice: null }));
    expect(reset.data).toMatchObject({ choice: null, included: false, reason: 'not_opted_in' });
    expect((await send('GET', '/training-data/me', 'none')).status).toBe(401);
  });
});
