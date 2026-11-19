/**
 * CHAT-9 — the saved-prompt ROUTES over real HTTP (app.listen(0) + fetch, the
 * chat-transfer.routes.test.ts idiom; supertest is not a dependency). The real
 * router, zod schemas, validate middleware, controller and service run; prisma
 * is an in-memory fake that behaves like the real table (the unique
 * (userId, command) index raises P2002, an update whose WHERE matches nothing
 * raises P2025).
 *
 * Pins:
 *  - CRUD: list / create / read / edit+rename / delete, with the response never
 *    carrying userId;
 *  - OWNERSHIP: every route is scoped to the caller — another user's prompt is
 *    a 404 on read, edit and delete, and it is left untouched;
 *  - one command per user: a clash is 409 (on create and on rename), while two
 *    users may each own the same command;
 *  - BOUNDS (400): name 1–80 chars on one line, command
 *    ^[a-z0-9][a-z0-9-]{0,31}$ (after trimming a leading "/" and lowercasing),
 *    body non-blank and at most 20,000 chars, no NUL bytes, a well-formed id;
 *  - the 200-PROMPT CAP (400), counted under the per-user advisory lock;
 *  - child accounts are refused (403) on every route.
 */

interface Row {
  id: string;
  userId: string;
  name: string;
  command: string;
  body: string;
  createdAt: Date;
  updatedAt: Date;
}

let rows: Row[] = [];
let seq = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const pickPublic = (r: Row) => ({ id: r.id, name: r.name, command: r.command, body: r.body, createdAt: r.createdAt, updatedAt: r.updatedAt });
const prismaError = (code: string) => Object.assign(new Error(`prisma ${code}`), { code });

const mockExecuteRaw = jest.fn(async (..._a: unknown[]) => 1);
const mockPrisma: any = {
  promptTemplate: {
    findMany: jest.fn(async ({ where, take }: any) =>
      rows
        .filter((r) => r.userId === where.userId)
        .sort((a, b) => a.command.localeCompare(b.command))
        .slice(0, take)
        .map(pickPublic)),
    findFirst: jest.fn(async ({ where }: any) => {
      const r = rows.find((x) => x.id === where.id && x.userId === where.userId);
      return r ? pickPublic(r) : null;
    }),
    count: jest.fn(async ({ where }: any) => rows.filter((r) => r.userId === where.userId).length),
    create: jest.fn(async ({ data }: any) => {
      if (rows.some((r) => r.userId === data.userId && r.command === data.command)) throw prismaError('P2002');
      const now = new Date();
      const row: Row = { id: nextId(), createdAt: now, updatedAt: now, ...data };
      rows.push(row);
      return pickPublic(row);
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const r = rows.find((x) => x.id === where.id && x.userId === where.userId);
      if (!r) throw prismaError('P2025');
      if (data.command !== undefined && rows.some((o) => o !== r && o.userId === r.userId && o.command === data.command)) {
        throw prismaError('P2002');
      }
      Object.assign(r, data, { updatedAt: new Date() });
      return pickPublic(r);
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const before = rows.length;
      rows = rows.filter((r) => !(r.id === where.id && r.userId === where.userId));
      return { count: before - rows.length };
    }),
  },
  $executeRawUnsafe: (...a: unknown[]) => mockExecuteRaw(...a),
  $transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>) => fn(mockPrisma)),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// middleware/auth's import chain is jest-unsafe (chat-files.test.ts boundary);
// rejectChild keeps its real one-line contract.
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './prompt-templates.routes';
import { PROMPT_LIMITS } from './prompt-templates.service';
import { AppError } from '../../../middleware/app-error';

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002';
const MISSING_ID = 'ffffffff-0000-4000-8000-00000000ffff';

let server: Server;
let base: string;

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  // Stand-in for the app-level authenticate guard.
  app.use((req: any, _res, next) => {
    const id = req.header('x-test-user');
    if (id) req.user = { id, userId: id, email: `${id}@x.test`, role: 'USER', isChild: req.header('x-test-child') === '1' };
    next();
  });
  app.use('/api/crossmodel', router);
  // The global errorHandler's mapping, minus its env-bound imports.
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
});

/** fetch's Response.json() is typed unknown; the assertions read fields off it. */
const json = (res: { json(): Promise<unknown> }): Promise<any> => res.json();

function call(method: string, path: string, opts: { user?: string | null; child?: boolean; body?: unknown } = {}) {
  const user = opts.user === undefined ? ALICE : opts.user;
  const headers: Record<string, string> = {};
  if (user) headers['x-test-user'] = user;
  if (opts.child) headers['x-test-child'] = '1';
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${base}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}

const VALID = { name: 'Daily standup', command: 'standup', body: 'Summarize yesterday for {{team}} in three bullets.' };

function seed(userId: string, command: string, over: Partial<Row> = {}): Row {
  const now = new Date('2026-11-01T09:00:00.000Z');
  const row: Row = { id: nextId(), userId, name: `Prompt ${command}`, command, body: `Body of ${command}`, createdAt: now, updatedAt: now, ...over };
  rows.push(row);
  return row;
}

// ── CRUD ──────────────────────────────────────────────────────────────────────

describe('CRUD', () => {
  it('GET /prompts on an empty library is an empty list with the cap', async () => {
    const res = await call('GET', '/prompts');
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ success: true, data: { prompts: [], limit: 200 } });
  });

  it('POST /prompts saves a prompt for the caller (201) and never echoes userId', async () => {
    const res = await call('POST', '/prompts', { body: VALID });
    expect(res.status).toBe(201);
    const { data } = await json(res);
    expect(data).toMatchObject({ name: 'Daily standup', command: 'standup', body: VALID.body });
    expect(data.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(data).not.toHaveProperty('userId');
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(ALICE);
  });

  it('a userId in the body is ignored — the owner is always the caller', async () => {
    const res = await call('POST', '/prompts', { body: { ...VALID, userId: BOB } });
    expect(res.status).toBe(201);
    expect(rows[0].userId).toBe(ALICE);
  });

  it('normalizes the command ("/Standup " → "standup") and trims the name, but keeps the body exactly as written', async () => {
    const body = '  Indented line\n\n    - keep this {{x}}\n';
    const res = await call('POST', '/prompts', { body: { name: '  Standup  ', command: ' /Standup ', body } });
    expect(res.status).toBe(201);
    const { data } = await json(res);
    expect(data.command).toBe('standup');
    expect(data.name).toBe('Standup');
    expect(data.body).toBe(body);
  });

  it('GET /prompts lists only the caller\'s prompts, alphabetical by command', async () => {
    seed(ALICE, 'zeta');
    seed(ALICE, 'alpha');
    seed(BOB, 'bobs-only');
    const res = await call('GET', '/prompts');
    const { data } = await json(res);
    expect(data.prompts.map((p: any) => p.command)).toEqual(['alpha', 'zeta']);
    expect(data.prompts.every((p: any) => !('userId' in p))).toBe(true);
  });

  it('GET /prompts/:id returns one of the caller\'s prompts', async () => {
    const row = seed(ALICE, 'review');
    const res = await call('GET', `/prompts/${row.id}`);
    expect(res.status).toBe(200);
    expect((await json(res)).data).toMatchObject({ id: row.id, command: 'review', name: 'Prompt review' });
  });

  it('PATCH /prompts/:id renames, re-commands and edits the body', async () => {
    const row = seed(ALICE, 'review');
    const res = await call('PATCH', `/prompts/${row.id}`, { body: { name: 'Code review', command: 'cr', body: 'Review {{file}}' } });
    expect(res.status).toBe(200);
    expect((await json(res)).data).toMatchObject({ id: row.id, name: 'Code review', command: 'cr', body: 'Review {{file}}' });
    expect(rows[0]).toMatchObject({ name: 'Code review', command: 'cr', body: 'Review {{file}}', userId: ALICE });
  });

  it('PATCH with only one field leaves the others alone', async () => {
    const row = seed(ALICE, 'review', { body: 'Original body' });
    const res = await call('PATCH', `/prompts/${row.id}`, { body: { name: 'Renamed' } });
    expect(res.status).toBe(200);
    expect(rows[0]).toMatchObject({ name: 'Renamed', command: 'review', body: 'Original body' });
  });

  it('PATCH keeping its own command is not a clash', async () => {
    const row = seed(ALICE, 'review');
    const res = await call('PATCH', `/prompts/${row.id}`, { body: { command: 'review', name: 'Same command' } });
    expect(res.status).toBe(200);
  });

  it('DELETE /prompts/:id removes it', async () => {
    const row = seed(ALICE, 'review');
    const res = await call('DELETE', `/prompts/${row.id}`);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ success: true, data: { deleted: true } });
    expect(rows).toHaveLength(0);
    expect((await call('GET', `/prompts/${row.id}`)).status).toBe(404);
  });
});

// ── Ownership ─────────────────────────────────────────────────────────────────

describe('ownership — another user\'s prompt is a 404 and stays untouched', () => {
  it('GET', async () => {
    const bobs = seed(BOB, 'secret', { body: 'Bob only' });
    const res = await call('GET', `/prompts/${bobs.id}`);
    expect(res.status).toBe(404);
    const body = await json(res);
    expect(body).toEqual({ error: 'Prompt not found' });
    expect(JSON.stringify(body)).not.toContain('Bob only');
  });

  it('PATCH', async () => {
    const bobs = seed(BOB, 'secret', { name: 'Bob prompt', body: 'Bob only' });
    const res = await call('PATCH', `/prompts/${bobs.id}`, { body: { name: 'Hijacked', body: 'pwned' } });
    expect(res.status).toBe(404);
    expect(rows[0]).toMatchObject({ userId: BOB, name: 'Bob prompt', body: 'Bob only' });
  });

  it('DELETE', async () => {
    const bobs = seed(BOB, 'secret');
    const res = await call('DELETE', `/prompts/${bobs.id}`);
    expect(res.status).toBe(404);
    expect(rows).toHaveLength(1);
  });

  it('a missing id is the same 404 as a stranger\'s', async () => {
    expect((await call('GET', `/prompts/${MISSING_ID}`)).status).toBe(404);
    expect((await call('PATCH', `/prompts/${MISSING_ID}`, { body: { name: 'x' } })).status).toBe(404);
    expect((await call('DELETE', `/prompts/${MISSING_ID}`)).status).toBe(404);
  });

  it('the ownership test is part of every query\'s WHERE (no read-then-write gap)', async () => {
    const row = seed(ALICE, 'mine');
    await call('GET', `/prompts/${row.id}`);
    await call('PATCH', `/prompts/${row.id}`, { body: { name: 'n' } });
    await call('DELETE', `/prompts/${row.id}`);
    expect(mockPrisma.promptTemplate.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: row.id, userId: ALICE } }));
    expect(mockPrisma.promptTemplate.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: row.id, userId: ALICE } }));
    expect(mockPrisma.promptTemplate.deleteMany).toHaveBeenCalledWith({ where: { id: row.id, userId: ALICE } });
  });
});

// ── One command per user ──────────────────────────────────────────────────────

describe('a command is unique per user (409 on a clash)', () => {
  it('creating a second /standup for the same user is 409 and names the command', async () => {
    seed(ALICE, 'standup');
    const res = await call('POST', '/prompts', { body: VALID });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toContain('/standup');
    expect(rows).toHaveLength(1);
  });

  it('the clash is detected after normalization ("/STANDUP" is /standup)', async () => {
    seed(ALICE, 'standup');
    const res = await call('POST', '/prompts', { body: { ...VALID, command: '/STANDUP' } });
    expect(res.status).toBe(409);
  });

  it('renaming onto another of your commands is 409 and changes nothing', async () => {
    seed(ALICE, 'standup');
    const other = seed(ALICE, 'review');
    const res = await call('PATCH', `/prompts/${other.id}`, { body: { command: 'standup' } });
    expect(res.status).toBe(409);
    expect(rows.find((r) => r.id === other.id)!.command).toBe('review');
  });

  it('two different users may each own the same command', async () => {
    seed(BOB, 'standup');
    const res = await call('POST', '/prompts', { body: VALID });
    expect(res.status).toBe(201);
  });
});

// ── Bounds ────────────────────────────────────────────────────────────────────

describe('bounds (400)', () => {
  const post = (over: Record<string, unknown>) => call('POST', '/prompts', { body: { ...VALID, ...over } });

  it.each([
    ['a missing name', { name: undefined }],
    ['a blank name', { name: '   ' }],
    ['a name over 80 characters', { name: 'n'.repeat(81) }],
    ['a multi-line name', { name: 'line one\nline two' }],
    ['a missing command', { command: undefined }],
    ['an empty command', { command: '' }],
    ['a bare slash', { command: '/' }],
    ['a command starting with a hyphen', { command: '-standup' }],
    ['a command with a space', { command: 'stand up' }],
    ['a command with an underscore', { command: 'stand_up' }],
    ['a command with a non-ASCII letter', { command: 'résumé' }],
    ['a command over 32 characters', { command: 'c'.repeat(33) }],
    ['a missing body', { body: undefined }],
    ['a blank body', { body: '  \n\t ' }],
    ['a body over 20,000 characters', { body: 'b'.repeat(PROMPT_LIMITS.bodyMax + 1) }],
    ['a NUL byte in the body', { body: 'hello\u0000world' }],
    ['a NUL byte in the name', { name: 'bad\u0000name' }],
    ['a non-string body', { body: 42 }],
  ])('refuses %s', async (_label, over) => {
    const res = await post(over);
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe('Validation error');
    expect(rows).toHaveLength(0);
  });

  it('accepts the limits exactly: an 80-char name, a 32-char command, a 20,000-char body', async () => {
    const res = await post({ name: 'n'.repeat(80), command: 'a' + '-9'.repeat(15) + 'z', body: 'b'.repeat(PROMPT_LIMITS.bodyMax) });
    expect(res.status).toBe(201);
    expect(rows[0].command).toHaveLength(32);
  });

  it('accepts a one-character command (digits and hyphens allowed after the first character)', async () => {
    expect((await post({ command: '7' })).status).toBe(201);
    expect((await post({ command: 'q-3-a' })).status).toBe(201);
  });

  it('PATCH validates the same bounds, and an empty patch is refused', async () => {
    const row = seed(ALICE, 'review');
    expect((await call('PATCH', `/prompts/${row.id}`, { body: {} })).status).toBe(400);
    expect((await call('PATCH', `/prompts/${row.id}`, { body: { name: 'n'.repeat(81) } })).status).toBe(400);
    expect((await call('PATCH', `/prompts/${row.id}`, { body: { command: 'Has Space' } })).status).toBe(400);
    expect((await call('PATCH', `/prompts/${row.id}`, { body: { body: 'b'.repeat(PROMPT_LIMITS.bodyMax + 1) } })).status).toBe(400);
    expect(rows[0]).toMatchObject({ name: 'Prompt review', command: 'review' });
  });

  it('a malformed id is 400 before any query runs', async () => {
    for (const [method, body] of [['GET', undefined], ['PATCH', { name: 'x' }], ['DELETE', undefined]] as const) {
      const res = await call(method, '/prompts/not-a-uuid', { body });
      expect(res.status).toBe(400);
    }
    expect(mockPrisma.promptTemplate.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.promptTemplate.update).not.toHaveBeenCalled();
    expect(mockPrisma.promptTemplate.deleteMany).not.toHaveBeenCalled();
  });
});

// ── The 200 cap ───────────────────────────────────────────────────────────────

describe('the per-user cap', () => {
  it('is 200', () => {
    expect(PROMPT_LIMITS.maxPerUser).toBe(200);
  });

  it('the 201st prompt is refused with 400 and a sentence that says what to do', async () => {
    for (let i = 0; i < 200; i++) seed(ALICE, `p${i}`);
    const res = await call('POST', '/prompts', { body: VALID });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe('You can save up to 200 prompts. Delete one to add another.');
    expect(rows.filter((r) => r.userId === ALICE)).toHaveLength(200);
  });

  it('the 200th prompt is still accepted, and deleting one makes room again', async () => {
    for (let i = 0; i < 199; i++) seed(ALICE, `p${i}`);
    expect((await call('POST', '/prompts', { body: VALID })).status).toBe(201);
    expect((await call('POST', '/prompts', { body: { ...VALID, command: 'one-more' } })).status).toBe(400);
    const victim = rows.find((r) => r.command === 'p0')!;
    expect((await call('DELETE', `/prompts/${victim.id}`)).status).toBe(200);
    expect((await call('POST', '/prompts', { body: { ...VALID, command: 'one-more' } })).status).toBe(201);
  });

  it('is per user — another user\'s full library does not block the caller', async () => {
    for (let i = 0; i < 200; i++) seed(BOB, `p${i}`);
    expect((await call('POST', '/prompts', { body: VALID })).status).toBe(201);
  });

  it('counts under a per-user advisory lock taken FIRST in the transaction', async () => {
    await call('POST', '/prompts', { body: VALID });
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockExecuteRaw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext($1))', `prompt_templates:${ALICE}`);
    const lockOrder = mockExecuteRaw.mock.invocationCallOrder[0];
    const countOrder = mockPrisma.promptTemplate.count.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(countOrder);
  });
});

// ── Child accounts ────────────────────────────────────────────────────────────

describe('child accounts', () => {
  it('are refused on every route (403) and nothing is read or written', async () => {
    const row = seed(ALICE, 'review');
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', '/prompts'],
      ['POST', '/prompts', VALID],
      ['GET', `/prompts/${row.id}`],
      ['PATCH', `/prompts/${row.id}`, { name: 'x' }],
      ['DELETE', `/prompts/${row.id}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call(method, path, { child: true, body });
      expect(res.status).toBe(403);
      expect((await json(res)).code).toBe('CHILD_ACCOUNT_FORBIDDEN');
    }
    expect(mockPrisma.promptTemplate.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.promptTemplate.create).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });
});
