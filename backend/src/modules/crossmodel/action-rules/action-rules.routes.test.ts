/**
 * SUP-1 — the approval-rule ROUTES over real HTTP (app.listen(0) + fetch, the
 * CHAT-9 / ENG-6 idiom). The real router, zod schemas, validate middleware,
 * controller and service run; prisma is an in-memory fake that behaves like
 * the real table (the unique (userId, scope, match) index raises P2002, an
 * update whose WHERE matches nothing raises P2025).
 *
 * Pins:
 *  - CRUD: list (rules + every category with its built-in note, options and
 *    the admin floor) / create / read / edit / delete, never echoing userId;
 *  - OWNERSHIP: another user's rule is a 404 on read, edit and delete, and is
 *    left untouched; the owner test is in every query's WHERE;
 *  - VOCABULARY: unknown category / tool → 400; Allow on a never-auto-approvable
 *    category (payments, delete, sharing, security) → 400; a custom rule can
 *    only be Ask or Hand off; a non-custom rule's match cannot change;
 *  - BOUNDS: custom text ≤ 500 chars on one line, note ≤ 280, no NUL, a uuid
 *    id; the 100-rule cap (counted under the advisory lock);
 *  - duplicates (same category / tool / text) → 409; two users may share one;
 *  - child accounts are refused (403) on every route;
 *  - the admin's policy (system setting) reaches the listing (floor, allow off).
 */

interface Row {
  id: string;
  userId: string;
  scope: string;
  match: string;
  decision: string;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
}

let rows: Row[] = [];
let seq = 0;
let policyValue: string | null = null;
const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const pick = (r: Row, select: Record<string, boolean>) => Object.fromEntries(Object.keys(select).map((k) => [k, (r as any)[k]]));
const prismaError = (code: string) => Object.assign(new Error(`prisma ${code}`), { code });

const mockExecuteRaw = jest.fn(async (..._a: unknown[]) => 1);
const mockPrisma: any = {
  actionRule: {
    findMany: jest.fn(async ({ where, take, select }: any) =>
      rows.filter((r) => r.userId === where.userId).slice(0, take).map((r) => pick(r, select))),
    findFirst: jest.fn(async ({ where, select }: any) => {
      const r = rows.find((x) => x.id === where.id && x.userId === where.userId);
      return r ? pick(r, select) : null;
    }),
    count: jest.fn(async ({ where }: any) => rows.filter((r) => r.userId === where.userId).length),
    create: jest.fn(async ({ data, select }: any) => {
      if (rows.some((r) => r.userId === data.userId && r.scope === data.scope && r.match === data.match)) throw prismaError('P2002');
      const now = new Date(Date.now() + seq * 1000);
      const row: Row = { id: nextId(), createdAt: now, updatedAt: now, note: null, ...data };
      rows.push(row);
      return pick(row, select);
    }),
    update: jest.fn(async ({ where, data, select }: any) => {
      const r = rows.find((x) => x.id === where.id && x.userId === where.userId);
      if (!r) throw prismaError('P2025');
      if (data.match !== undefined && rows.some((o) => o !== r && o.userId === r.userId && o.scope === r.scope && o.match === data.match)) throw prismaError('P2002');
      Object.assign(r, data, { updatedAt: new Date() });
      return pick(r, select);
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const before = rows.length;
      rows = rows.filter((r) => !(r.id === where.id && r.userId === where.userId));
      return { count: before - rows.length };
    }),
  },
  systemSetting: {
    findUnique: jest.fn(async ({ where }: any) => (where.key === 'action_rules_policy' && policyValue !== null ? { key: where.key, value: policyValue } : null)),
  },
  $executeRawUnsafe: (...a: unknown[]) => mockExecuteRaw(...a),
  $transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>) => fn(mockPrisma)),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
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
import router from './action-rules.routes';
import { ACTION_RULE_LIMITS, invalidateInstancePolicyCache } from './action-rules.service';
import { ACTION_CATEGORY_IDS } from './action-categories';
import { AppError } from '../../../middleware/app-error';

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002';
const MISSING_ID = 'ffffffff-0000-4000-8000-00000000ffff';

let server: Server;
let base: string;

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
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error', details: err.issues });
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
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  jest.clearAllMocks();
  rows = [];
  seq = 0;
  policyValue = null;
  invalidateInstancePolicyCache();
});

const json = (res: { json(): Promise<unknown> }): Promise<any> => res.json();
function call(method: string, path: string, opts: { user?: string | null; child?: boolean; body?: unknown } = {}) {
  const user = opts.user === undefined ? ALICE : opts.user;
  const headers: Record<string, string> = {};
  if (user) headers['x-test-user'] = user;
  if (opts.child) headers['x-test-child'] = '1';
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${base}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}

function seed(userId: string, scope: string, match: string, decision: string): Row {
  const now = new Date('2026-11-01T09:00:00.000Z');
  const row: Row = { id: nextId(), userId, scope, match, decision, note: null, createdAt: now, updatedAt: now };
  rows.push(row);
  return row;
}

describe('CRUD', () => {
  it('GET /action-rules: no rules + every category with its built-in note, options and the cap', async () => {
    const res = await call('GET', '/action-rules');
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data.rules).toEqual([]);
    expect(data.limit).toBe(ACTION_RULE_LIMITS.maxPerUser);
    expect(data.categories.map((c: any) => c.id)).toEqual([...ACTION_CATEGORY_IDS]);
    const payments = data.categories.find((c: any) => c.id === 'payments');
    expect(payments).toMatchObject({ neverAutoApprovable: true, decisions: ['ask', 'handoff'], allowBlocked: expect.stringMatching(/never auto-approves/) });
    const schedules = data.categories.find((c: any) => c.id === 'schedules');
    expect(schedules).toMatchObject({ builtin: 'ask', allowBlocked: null, instanceFloor: null });
    expect(typeof schedules.builtinNote).toBe('string');
  });

  it('POST creates a category rule for the caller (201) — a userId in the body is ignored, never echoed', async () => {
    const res = await call('POST', '/action-rules', { body: { scope: 'category', match: 'email_send', decision: 'handoff', userId: BOB } });
    expect(res.status).toBe(201);
    const { data } = await json(res);
    expect(data).toMatchObject({ scope: 'category', match: 'email_send', decision: 'handoff', note: null });
    expect(data).not.toHaveProperty('userId');
    expect(rows[0].userId).toBe(ALICE);
  });

  it('POST a custom rule returns how Digby reads it', async () => {
    const res = await call('POST', '/action-rules', { body: { scope: 'custom', match: '  never post to #general without asking ', decision: 'ask', note: 'company rule' } });
    expect(res.status).toBe(201);
    const { data } = await json(res);
    expect(data).toMatchObject({ scope: 'custom', match: 'never post to #general without asking', note: 'company rule' });
    expect(data.interpretation).toMatchObject({ understood: true, loosening: false });
  });

  it('GET one, PATCH decision + note, DELETE — list order is categories, tools, custom', async () => {
    seed(ALICE, 'custom', 'show me drafts before sending', 'ask');
    const cat = seed(ALICE, 'category', 'schedules', 'ask');
    seed(ALICE, 'tool', 'x_post', 'handoff');
    const list = (await json(await call('GET', '/action-rules'))).data.rules;
    expect(list.map((r: any) => r.scope)).toEqual(['category', 'tool', 'custom']);
    expect((await json(await call('GET', `/action-rules/${cat.id}`))).data).toMatchObject({ match: 'schedules' });
    const patched = await call('PATCH', `/action-rules/${cat.id}`, { body: { decision: 'allow', note: 'I trust it' } });
    expect(patched.status).toBe(200);
    expect((await json(patched)).data).toMatchObject({ decision: 'allow', note: 'I trust it' });
    expect((await call('DELETE', `/action-rules/${cat.id}`)).status).toBe(200);
    expect(rows.find((r) => r.id === cat.id)).toBeUndefined();
  });

  it('PATCH a custom rule’s text; a category rule’s match cannot change', async () => {
    const c = seed(ALICE, 'custom', 'show me drafts before sending', 'ask');
    const ok = await call('PATCH', `/action-rules/${c.id}`, { body: { match: 'show me email drafts before sending' } });
    expect((await json(ok)).data.match).toBe('show me email drafts before sending');
    const cat = seed(ALICE, 'category', 'email_send', 'ask');
    const bad = await call('PATCH', `/action-rules/${cat.id}`, { body: { match: 'schedules' } });
    expect(bad.status).toBe(400);
    expect(rows.find((r) => r.id === cat.id)!.match).toBe('email_send');
  });
});

describe('ownership', () => {
  it('another user’s rule is a 404 on read, edit and delete — and untouched', async () => {
    const bobs = seed(BOB, 'category', 'email_send', 'handoff');
    expect((await call('GET', `/action-rules/${bobs.id}`)).status).toBe(404);
    expect((await call('PATCH', `/action-rules/${bobs.id}`, { body: { decision: 'ask' } })).status).toBe(404);
    expect((await call('DELETE', `/action-rules/${bobs.id}`)).status).toBe(404);
    expect(rows.find((r) => r.id === bobs.id)).toMatchObject({ decision: 'handoff', userId: BOB });
    expect((await json(await call('GET', '/action-rules'))).data.rules).toEqual([]);
  });

  it('every query carries the owner in its WHERE', async () => {
    await call('GET', '/action-rules');
    await call('GET', `/action-rules/${MISSING_ID}`);
    await call('DELETE', `/action-rules/${MISSING_ID}`);
    expect(mockPrisma.actionRule.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: ALICE } }));
    expect(mockPrisma.actionRule.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: MISSING_ID, userId: ALICE } }));
    expect(mockPrisma.actionRule.deleteMany).toHaveBeenCalledWith({ where: { id: MISSING_ID, userId: ALICE } });
  });

  it('duplicates are a 409 per user; two users may hold the same rule', async () => {
    seed(ALICE, 'category', 'email_send', 'ask');
    const dup = await call('POST', '/action-rules', { body: { scope: 'category', match: 'email_send', decision: 'handoff' } });
    expect(dup.status).toBe(409);
    expect((await call('POST', '/action-rules', { user: BOB, body: { scope: 'category', match: 'email_send', decision: 'handoff' } })).status).toBe(201);
  });
});

describe('vocabulary and bounds', () => {
  it.each([
    [{ scope: 'category', match: 'nope', decision: 'ask' }, /Unknown action category/],
    [{ scope: 'category', match: 'payments', decision: 'allow' }, /always asks/],
    [{ scope: 'category', match: 'delete', decision: 'allow' }, /always asks/],
    [{ scope: 'category', match: 'public_share', decision: 'allow' }, /always asks/],
    [{ scope: 'category', match: 'account_security', decision: 'allow' }, /always asks/],
    [{ scope: 'tool', match: 'create_share_link', decision: 'allow' }, /always asks/],
    [{ scope: 'tool', match: 'mcp_stripe_create_payment', decision: 'allow' }, /always asks/],
    [{ scope: 'tool', match: 'read_file', decision: 'ask' }, /not an action Digby asks about/],
    [{ scope: 'custom', match: 'let it all through', decision: 'allow' }, /only make Digby more careful/],
  ])('400: %j', async (body, msg) => {
    const res = await call('POST', '/action-rules', { body });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(msg);
    expect(rows).toHaveLength(0);
  });

  it('allows a tool rule for a known tool and an MCP tool', async () => {
    expect((await call('POST', '/action-rules', { body: { scope: 'tool', match: 'x_post', decision: 'handoff' } })).status).toBe(201);
    expect((await call('POST', '/action-rules', { body: { scope: 'tool', match: 'mcp_linear_create_issue', decision: 'ask' } })).status).toBe(201);
  });

  it.each([
    [{ scope: 'custom', match: 'x'.repeat(ACTION_RULE_LIMITS.customMax + 1), decision: 'ask' }],
    [{ scope: 'custom', match: 'two\nlines', decision: 'ask' }],
    [{ scope: 'custom', match: 'nul\u0000here', decision: 'ask' }],
    [{ scope: 'custom', match: '   ', decision: 'ask' }],
    [{ scope: 'custom', match: 'ok', decision: 'ask', note: 'n'.repeat(ACTION_RULE_LIMITS.noteMax + 1) }],
    [{ scope: 'everything', match: 'email_send', decision: 'ask' }],
    [{ scope: 'category', match: 'email_send', decision: 'sometimes' }],
  ])('400 (schema): %j', async (body) => {
    expect((await call('POST', '/action-rules', { body })).status).toBe(400);
  });

  it('a non-uuid id is a 400; a missing one a 404', async () => {
    expect((await call('GET', '/action-rules/not-a-uuid')).status).toBe(400);
    expect((await call('GET', `/action-rules/${MISSING_ID}`)).status).toBe(404);
    expect((await call('PATCH', `/action-rules/${MISSING_ID}`, { body: {} })).status).toBe(400);
  });

  it('the per-user cap (100) is counted under the advisory lock', async () => {
    for (let i = 0; i < ACTION_RULE_LIMITS.maxPerUser; i++) seed(ALICE, 'custom', `rule ${i} about email`, 'ask');
    const res = await call('POST', '/action-rules', { body: { scope: 'custom', match: 'one more about email', decision: 'ask' } });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/up to 100 rules/);
    expect(mockExecuteRaw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext($1))', `action_rules:${ALICE}`);
  });
});

describe('child accounts and the admin policy', () => {
  it('a child account is 403 on every route', async () => {
    const id = seed(ALICE, 'category', 'email_send', 'ask').id;
    for (const [method, path, body] of [
      ['GET', '/action-rules'],
      ['POST', '/action-rules', { scope: 'category', match: 'schedules', decision: 'allow' }],
      ['GET', `/action-rules/${id}`],
      ['PATCH', `/action-rules/${id}`, { decision: 'allow' }],
      ['DELETE', `/action-rules/${id}`],
    ] as Array<[string, string, unknown?]>) {
      const res = await call(method, path, { child: true, body });
      expect(res.status).toBe(403);
    }
    expect(rows).toHaveLength(1);
  });

  it('the listing shows the admin floor and an instance with Allow rules off', async () => {
    policyValue = JSON.stringify({ allowRules: false, floors: { email_send: 'ask', bogus: 'allow', schedules: 'allow' } });
    const { data } = await json(await call('GET', '/action-rules'));
    const email = data.categories.find((c: any) => c.id === 'email_send');
    expect(email.instanceFloor).toBe('ask');
    // an invalid floor value never parses into a loosening
    expect(data.categories.find((c: any) => c.id === 'schedules').instanceFloor).toBeNull();
    expect(data.categories.find((c: any) => c.id === 'coding_work').allowBlocked).toMatch(/turned off Allow rules/);
  });
});
