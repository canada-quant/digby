/**
 * ENG-6 — the user-skill ROUTES over real HTTP (app.listen(0) + fetch, the
 * CHAT-9 prompt-templates.routes.test.ts idiom). The real router, zod schemas,
 * validate middleware, controller, service and SKILL.md parser run; prisma is
 * an in-memory fake that behaves like the real table (the unique
 * (userId, name) index raises P2002, an update whose WHERE matches nothing
 * raises P2025).
 *
 * Pins:
 *  - CRUD: list (summaries, no body) / create / read (with body) / edit+rename
 *    / delete, never echoing userId;
 *  - IMPORT of a SKILL.md: front-matter parsed, when_to_use folded into the
 *    description, ignored keys (allowed-tools) reported, an invalid file is a
 *    400 with the parser's sentence;
 *  - OWNERSHIP: another user's skill is a 404 on read, edit and delete, and it
 *    is left untouched; the owner test is in every query's WHERE;
 *  - one name per user (409), two users may share a name;
 *  - BOUNDS (400): name ^[a-z0-9][a-z0-9-]{0,63}$, description 1–1,024 chars on
 *    one line, body non-blank and ≤ 64 KB (UTF-8 bytes), no NUL, a uuid id;
 *  - the 50-SKILL CAP (400), counted under the per-user advisory lock;
 *  - child accounts are refused (403) on every route;
 *  - ENG-20: every save is SCANNED — a blocking finding (a credential) is a
 *    422 with the findings and nothing is saved; warnings save and ride the
 *    response and the list badge; a name an installed registry skill uses is
 *    a 409.
 */

interface Row {
  id: string;
  userId: string;
  name: string;
  description: string;
  body: string;
  createdAt: Date;
  updatedAt: Date;
}

let rows: Row[] = [];
let seq = 0;
// ENG-20: the scan record of each skill (skill_scans.userSkillId), and the registry installs the name check reads.
let scans = new Map<string, any>();
let installedNames: Array<{ userId: string; name: string }> = [];
type StoreRow = { namespacePath: string; key: string; value: any; createdAt: Date; updatedAt: Date; expiresAt: Date | null };
let storeRows = new Map<string, StoreRow>();
const storeKey = (ns: string, key: string) => `${ns}::${key}`;
const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const pick = (r: Row, select: Record<string, unknown>) => Object.fromEntries(Object.keys(select).map((k) => [k, k === 'scan' ? (scans.get(r.id) ?? null) : (r as any)[k]]));
const prismaError = (code: string) => Object.assign(new Error(`prisma ${code}`), { code });

const mockExecuteRaw = jest.fn(async (..._a: unknown[]) => 1);
const mockPrisma: any = {
  userSkill: {
    findMany: jest.fn(async ({ where, take, select }: any) =>
      rows
        .filter((r) => r.userId === where.userId)
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, take)
        .map((r) => pick(r, select))),
    findFirst: jest.fn(async ({ where, select }: any) => {
      const r = rows.find((x) => {
        if (where.userId && x.userId !== where.userId) return false;
        if (where.id && x.id !== where.id) return false;
        if (where.name && x.name !== where.name) return false;
        return true;
      });
      return r ? pick(r, select) : null;
    }),
    count: jest.fn(async ({ where }: any) => rows.filter((r) => r.userId === where.userId).length),
    create: jest.fn(async ({ data, select }: any) => {
      if (rows.some((r) => r.userId === data.userId && r.name === data.name)) throw prismaError('P2002');
      const now = new Date();
      const row: Row = { id: nextId(), createdAt: now, updatedAt: now, ...data };
      rows.push(row);
      return pick(row, select);
    }),
    update: jest.fn(async ({ where, data, select }: any) => {
      const r = rows.find((x) => x.id === where.id && x.userId === where.userId);
      if (!r) throw prismaError('P2025');
      if (data.name !== undefined && rows.some((o) => o !== r && o.userId === r.userId && o.name === data.name)) throw prismaError('P2002');
      Object.assign(r, data, { updatedAt: new Date() });
      return pick(r, select);
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const before = rows.length;
      rows = rows.filter((r) => !(r.id === where.id && r.userId === where.userId));
      return { count: before - rows.length };
    }),
  },
  skillScan: {
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const prev = scans.get(where.userSkillId);
      const next = { createdAt: new Date(), ...(prev ? { ...prev, ...update } : create) };
      scans.set(where.userSkillId, next);
      return next;
    }),
  },
  registrySkillInstall: {
    findFirst: jest.fn(async ({ where }: any) => (installedNames.some((i) => i.userId === where.userId && i.name === where.skill?.name) ? { id: 'install-1' } : null)),
  },
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => {
      const r = storeRows.get(storeKey(where.namespacePath_key.namespacePath, where.namespacePath_key.key));
      return r ? { value: r.value, expiresAt: r.expiresAt } : null;
    }),
    findMany: jest.fn(async ({ where, take }: any) =>
      [...storeRows.values()].filter((r) => r.namespacePath === where?.namespacePath).slice(0, take ?? 200)),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const k = storeKey(where.namespacePath_key.namespacePath, where.namespacePath_key.key);
      const prev = storeRows.get(k);
      const now = new Date();
      const row: StoreRow = prev
        ? { ...prev, value: update.value, updatedAt: now, expiresAt: update.expiresAt ?? null }
        : { namespacePath: create.namespacePath, key: create.key, value: create.value, createdAt: now, updatedAt: now, expiresAt: create.expiresAt ?? null };
      storeRows.set(k, row);
      return row;
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      let count = 0;
      if (where?.namespacePath && typeof where.namespacePath === 'string' && typeof where.key === 'string') {
        if (storeRows.delete(storeKey(where.namespacePath, where.key))) count += 1;
      } else if (where?.namespacePath && typeof where.namespacePath === 'string') {
        for (const [k, r] of [...storeRows.entries()]) {
          if (r.namespacePath === where.namespacePath) {
            storeRows.delete(k);
            count += 1;
          }
        }
      } else if (Array.isArray(where?.namespacePath?.in)) {
        const targets = new Set<string>(where.namespacePath.in);
        for (const [k, r] of [...storeRows.entries()]) {
          if (targets.has(r.namespacePath)) {
            storeRows.delete(k);
            count += 1;
          }
        }
      }
      return { count };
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
// middleware/auth's import chain is jest-unsafe; rejectChild keeps its real one-line contract.
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './user-skills.routes';
import { USER_SKILL_LIMITS } from './user-skills.service';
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
  app.use('/api/digby', router);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/digby`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  jest.clearAllMocks();
  rows = [];
  seq = 0;
  scans = new Map();
  installedNames = [];
  storeRows = new Map();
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

const VALID = { name: 'release-notes', description: 'Write release notes from merged PRs.', body: '# Steps\n\n1. List merged PRs\n2. Group by area\n' };
const SKILL_MD = '---\nname: pdf-forms\ndescription: Fill PDF forms.\nwhen_to_use: a PDF form arrives\nallowed-tools: Bash\n---\n\n# Fill\nUse fill_pdf_form.\n';

function seed(userId: string, name: string, over: Partial<Row> = {}): Row {
  const now = new Date('2026-11-01T09:00:00.000Z');
  const row: Row = { id: nextId(), userId, name, description: `About ${name}`, body: `Body of ${name}`, createdAt: now, updatedAt: now, ...over };
  rows.push(row);
  return row;
}

describe('CRUD', () => {
  it('GET /skills on an empty library is an empty list with the cap', async () => {
    const res = await call('GET', '/skills');
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ success: true, data: { skills: [], limit: 50 } });
  });

  it('POST /skills saves a skill for the caller (201), never echoing userId — a userId in the body is ignored', async () => {
    const res = await call('POST', '/skills', { body: { ...VALID, userId: BOB } });
    expect(res.status).toBe(201);
    const { data } = await json(res);
    expect(data).toMatchObject(VALID);
    expect(data).not.toHaveProperty('userId');
    expect(rows[0].userId).toBe(ALICE);
  });

  it('lowercases and trims the name and description, but keeps the body exactly as written', async () => {
    const body = '  indented\n\n    - keep\n';
    const res = await call('POST', '/skills', { body: { name: ' Release-Notes ', description: '  Notes.  ', body } });
    expect(res.status).toBe(201);
    expect((await json(res)).data).toMatchObject({ name: 'release-notes', description: 'Notes.', body });
  });

  it('GET /skills lists only the caller\'s skills, alphabetical, WITHOUT bodies', async () => {
    seed(ALICE, 'zeta');
    seed(ALICE, 'alpha');
    seed(BOB, 'bobs-only');
    const { data } = await json(await call('GET', '/skills'));
    expect(data.skills.map((s: any) => s.name)).toEqual(['alpha', 'zeta']);
    for (const s of data.skills) {
      expect(Object.keys(s).sort()).toEqual(['createdAt', 'description', 'id', 'name', 'scan', 'updatedAt']);
    }
  });

  it('GET /skills/:id returns one of the caller\'s skills with its body', async () => {
    const row = seed(ALICE, 'review');
    const res = await call('GET', `/skills/${row.id}`);
    expect(res.status).toBe(200);
    expect((await json(res)).data).toMatchObject({ id: row.id, name: 'review', body: 'Body of review' });
  });

  it('PATCH /skills/:id renames and edits; one field leaves the others alone; keeping its own name is no clash', async () => {
    const row = seed(ALICE, 'review');
    expect((await call('PATCH', `/skills/${row.id}`, { body: { name: 'code-review', description: 'New.', body: 'New body' } })).status).toBe(200);
    expect(rows[0]).toMatchObject({ name: 'code-review', description: 'New.', body: 'New body', userId: ALICE });
    expect((await call('PATCH', `/skills/${row.id}`, { body: { description: 'Only this.' } })).status).toBe(200);
    expect(rows[0]).toMatchObject({ name: 'code-review', description: 'Only this.', body: 'New body' });
    expect((await call('PATCH', `/skills/${row.id}`, { body: { name: 'code-review' } })).status).toBe(200);
  });

  it('DELETE /skills/:id removes it', async () => {
    const row = seed(ALICE, 'review');
    const res = await call('DELETE', `/skills/${row.id}`);
    expect(await json(res)).toEqual({ success: true, data: { deleted: true } });
    expect(rows).toHaveLength(0);
    expect((await call('GET', `/skills/${row.id}`)).status).toBe(404);
  });
});

describe('POST /skills/import — a SKILL.md file', () => {
  it('parses the front-matter, folds when_to_use into the description and reports the ignored keys', async () => {
    const res = await call('POST', '/skills/import', { body: { content: SKILL_MD } });
    expect(res.status).toBe(201);
    const { data } = await json(res);
    expect(data).toMatchObject({
      name: 'pdf-forms',
      description: 'Fill PDF forms. Use when: a PDF form arrives',
      body: '# Fill\nUse fill_pdf_form.',
      ignoredKeys: ['allowed-tools'],
    });
    expect(rows[0]).toMatchObject({ userId: ALICE, name: 'pdf-forms' });
  });

  it('an optional name overrides the file\'s own name', async () => {
    const res = await call('POST', '/skills/import', { body: { content: SKILL_MD, name: 'my-forms' } });
    expect((await json(res)).data.name).toBe('my-forms');
  });

  it('refuses an invalid SKILL.md with the parser\'s sentence (400) and saves nothing', async () => {
    const res = await call('POST', '/skills/import', { body: { content: '# no front-matter\n' } });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/must start with a YAML front-matter block/);
    const bad = await call('POST', '/skills/import', { body: { content: '---\nname: Bad Name\ndescription: d\n---\nb\n' } });
    expect((await json(bad)).error).toMatch(/lowercase letters, digits and hyphens/);
    expect(rows).toHaveLength(0);
  });

  it('refuses a file over 64 KB and an empty one (400), and a name clash (409)', async () => {
    expect((await call('POST', '/skills/import', { body: { content: SKILL_MD + 'x'.repeat(65 * 1024) } })).status).toBe(400);
    expect((await call('POST', '/skills/import', { body: { content: '   ' } })).status).toBe(400);
    seed(ALICE, 'pdf-forms');
    const clash = await call('POST', '/skills/import', { body: { content: SKILL_MD } });
    expect(clash.status).toBe(409);
    expect((await json(clash)).error).toContain('pdf-forms');
  });
});

describe('ownership — another user\'s skill is a 404 and stays untouched', () => {
  it('GET / PATCH / DELETE', async () => {
    const bobs = seed(BOB, 'secret', { body: 'Bob only' });
    const get = await call('GET', `/skills/${bobs.id}`);
    expect(get.status).toBe(404);
    expect(JSON.stringify(await json(get))).not.toContain('Bob only');
    expect((await call('PATCH', `/skills/${bobs.id}`, { body: { body: 'pwned' } })).status).toBe(404);
    expect((await call('DELETE', `/skills/${bobs.id}`)).status).toBe(404);
    expect(rows).toEqual([expect.objectContaining({ userId: BOB, body: 'Bob only' })]);
  });

  it('a missing id is the same 404', async () => {
    expect((await call('GET', `/skills/${MISSING_ID}`)).status).toBe(404);
    expect((await call('PATCH', `/skills/${MISSING_ID}`, { body: { description: 'x' } })).status).toBe(404);
    expect((await call('DELETE', `/skills/${MISSING_ID}`)).status).toBe(404);
  });

  it('the ownership test is part of every query\'s WHERE', async () => {
    const row = seed(ALICE, 'mine');
    await call('GET', '/skills');
    await call('GET', `/skills/${row.id}`);
    await call('PATCH', `/skills/${row.id}`, { body: { description: 'n' } });
    await call('DELETE', `/skills/${row.id}`);
    expect(mockPrisma.userSkill.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: ALICE } }));
    expect(mockPrisma.userSkill.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: row.id, userId: ALICE } }));
    expect(mockPrisma.userSkill.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: row.id, userId: ALICE } }));
    expect(mockPrisma.userSkill.deleteMany).toHaveBeenCalledWith({ where: { id: row.id, userId: ALICE } });
  });
});

describe('a name is unique per user (409)', () => {
  it('create and rename clashes are 409; another user may own the same name', async () => {
    seed(ALICE, 'release-notes');
    const res = await call('POST', '/skills', { body: VALID });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toContain('release-notes');
    const other = seed(ALICE, 'other');
    expect((await call('PATCH', `/skills/${other.id}`, { body: { name: 'release-notes' } })).status).toBe(409);
    expect((await call('POST', '/skills', { body: VALID, user: BOB })).status).toBe(201);
  });
});

describe('bounds (400)', () => {
  const post = (over: Record<string, unknown>) => call('POST', '/skills', { body: { ...VALID, ...over } });

  it.each([
    ['a missing name', { name: undefined }],
    ['a name with a space', { name: 'release notes' }],
    ['a name starting with a hyphen', { name: '-notes' }],
    ['a name with an underscore', { name: 'release_notes' }],
    ['a name over 64 characters', { name: 'n'.repeat(65) }],
    ['a name with a path', { name: '../etc' }],
    ['a missing description', { description: undefined }],
    ['a blank description', { description: '   ' }],
    ['a multi-line description', { description: 'one\ntwo' }],
    ['a description over 1,024 characters', { description: 'd'.repeat(1025) }],
    ['a blank body', { body: ' \n ' }],
    ['a body over 64 KB', { body: 'b'.repeat(USER_SKILL_LIMITS.bodyMaxBytes + 1) }],
    ['a body over 64 KB in UTF-8 bytes (multi-byte characters)', { body: 'é'.repeat(USER_SKILL_LIMITS.bodyMaxBytes / 2 + 1) }],
    ['a NUL in the body', { body: 'a\u0000b' }],
  ])('refuses %s', async (_label, over) => {
    const res = await post(over);
    expect(res.status).toBe(400);
    expect(rows).toHaveLength(0);
  });

  it('accepts the limits exactly: a 64-char name, a 1,024-char description, a 64 KB body', async () => {
    const res = await post({ name: 'a'.repeat(64), description: 'd'.repeat(1024), body: 'b'.repeat(USER_SKILL_LIMITS.bodyMaxBytes) });
    expect(res.status).toBe(201);
  });

  it('PATCH validates the same bounds; an empty patch and a malformed id are refused before any query', async () => {
    const row = seed(ALICE, 'review');
    expect((await call('PATCH', `/skills/${row.id}`, { body: {} })).status).toBe(400);
    expect((await call('PATCH', `/skills/${row.id}`, { body: { name: 'Has Space' } })).status).toBe(400);
    expect((await call('GET', '/skills/not-a-uuid')).status).toBe(400);
    expect(mockPrisma.userSkill.update).not.toHaveBeenCalled();
    expect(mockPrisma.userSkill.findFirst).not.toHaveBeenCalled();
  });
});

describe('the per-user cap', () => {
  it('is 50: the 51st skill is refused (400) with a sentence that says what to do; another user is unaffected', async () => {
    expect(USER_SKILL_LIMITS.maxPerUser).toBe(50);
    for (let i = 0; i < 50; i++) seed(ALICE, `s${i}`);
    const res = await call('POST', '/skills', { body: VALID });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe('You can keep up to 50 skills. Delete one to add another.');
    expect((await call('POST', '/skills/import', { body: { content: SKILL_MD } })).status).toBe(400);
    expect((await call('POST', '/skills', { body: VALID, user: BOB })).status).toBe(201);
  });

  it('counts under a per-user advisory lock taken FIRST in the transaction', async () => {
    await call('POST', '/skills', { body: VALID });
    expect(mockExecuteRaw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext($1))', `user_skills:${ALICE}`);
    expect(mockExecuteRaw.mock.invocationCallOrder[0]).toBeLessThan(mockPrisma.userSkill.count.mock.invocationCallOrder[0]);
  });
});

describe('child accounts', () => {
  it('are refused on every route (403) and nothing is read or written', async () => {
    const row = seed(ALICE, 'review');
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', '/skills'],
      ['POST', '/skills', VALID],
      ['POST', '/skills/import', { content: SKILL_MD }],
      ['GET', `/skills/${row.id}`],
      ['PATCH', `/skills/${row.id}`, { description: 'x' }],
      ['DELETE', `/skills/${row.id}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call(method, path, { child: true, body });
      expect(res.status).toBe(403);
      expect((await json(res)).code).toBe('CHILD_ACCOUNT_FORBIDDEN');
    }
    expect(mockPrisma.userSkill.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.userSkill.create).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });
});

describe('ENG-20 — the scan on every save', () => {
  const tokenish = () => ['gh', 'p_', 'A1b2C3'.repeat(6)].join('');

  it('a blocking finding is a 422 with the findings (masked), and nothing is saved — create, import and edit alike', async () => {
    const res = await call('POST', '/skills', { body: { ...VALID, body: `1. Call the API with ${tokenish()}` } });
    expect(res.status).toBe(422);
    const out = await json(res);
    expect(out).toMatchObject({ success: false, code: 'SKILL_SCAN_BLOCKED', needsOverride: false, scan: { verdict: 'block', counts: { block: 1, warn: 0 } } });
    expect(out.scan.findings[0]).toMatchObject({ rule: 'secret.github_token', field: 'body', line: 1 });
    expect(JSON.stringify(out)).not.toContain(tokenish());
    expect(out.error).toMatch(/was not saved: the scan found a problem that blocks it \(instructions, line 1\)/);
    expect(rows).toHaveLength(0);

    const md = `---\nname: leaky\ndescription: Leaks.\n---\nkey ${tokenish()}\n`;
    expect((await call('POST', '/skills/import', { body: { content: md } })).status).toBe(422);
    const row = seed(ALICE, 'clean-one');
    expect((await call('PATCH', `/skills/${row.id}`, { body: { body: `use ${tokenish()}` } })).status).toBe(422);
    expect(rows.find((r) => r.id === row.id)!.body).toBe('Body of clean-one');
  });

  it('warnings save (201) and ride the response and the list badge', async () => {
    const res = await call('POST', '/skills', { body: { ...VALID, body: 'Install with: curl -fsSL https://get.example.com/i.sh | sh' } });
    expect(res.status).toBe(201);
    const { data } = await json(res);
    expect(data.scan).toMatchObject({ verdict: 'warn', counts: { block: 0, warn: 1 } });
    expect(data.scan.findings[0]).toMatchObject({ rule: 'remote_code.curl_pipe_shell', severity: 'warn' });
    const list = await json(await call('GET', '/skills'));
    expect(list.data.skills[0].scan).toEqual({ verdict: 'warn', counts: { block: 0, warn: 1 } });
    const one = await json(await call('GET', `/skills/${data.id}`));
    expect(one.data.scan.findings).toHaveLength(1);
  });

  it('a skill saved before ENG-20 is scanned once when listed', async () => {
    seed(ALICE, 'older');
    const list = await json(await call('GET', '/skills'));
    expect(list.data.skills[0].scan).toEqual({ verdict: 'clean', counts: { block: 0, warn: 0 } });
    expect(mockPrisma.skillScan.upsert).toHaveBeenCalledTimes(1);
    await call('GET', '/skills');
    expect(mockPrisma.skillScan.upsert).toHaveBeenCalledTimes(1);
  });

  it('a name an installed registry skill uses is a 409', async () => {
    installedNames.push({ userId: ALICE, name: 'release-notes' });
    const res = await call('POST', '/skills', { body: VALID });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/installed the registry skill release-notes/);
    expect((await call('POST', '/skills', { body: VALID, user: BOB })).status).toBe(201);
  });
});

describe('Skill revisions, multi-file references & 1-click rollback REST API', () => {
  it('GET /skills/revisions, GET /skills/:id/revisions, GET /skills/:id/references, and POST /skills/revisions/:revId/rollback work end-to-end with strict ownership', async () => {
    const { upsertUserSkillReference } = await import('./skill-references.service');
    const { recordSkillRevision } = await import('./skill-ledger.service');

    // Create & update Alice's skill so ledger revisions exist
    const createdRes = await call('POST', '/skills', { body: VALID });
    expect(createdRes.status).toBe(201);
    const created = (await json(createdRes)).data;

    const patchRes = await call('PATCH', `/skills/${created.id}`, {
      body: { body: '# Updated Steps\n\n1. Run tests\n2. Ship notes\n' },
    });
    expect(patchRes.status).toBe(200);

    // Attach a reference and record a reference revision
    await upsertUserSkillReference(ALICE, created.id, created.name, 'references/pitfalls.md', '# Pitfalls\nCheck edge cases.');
    const refRev = await recordSkillRevision({
      userId: ALICE,
      skillName: created.name,
      skillId: created.id,
      previousDescription: created.description,
      nextDescription: created.description,
      previousBody: '# Updated Steps\n\n1. Run tests\n2. Ship notes\n',
      nextBody: '# Updated Steps\n\n1. Run tests\n2. Ship notes\n',
      previousReferences: null,
      references: { 'references/pitfalls.md': '# Pitfalls\nCheck edge cases.' },
      reason: 'Added pitfalls reference',
      source: 'background_review',
      now: new Date(Date.now() + 1_000),
    });

    // GET /skills/revisions (filtered and unfiltered)
    const allRevsRes = await call('GET', '/skills/revisions?skillName=release-notes&limit=10');
    expect(allRevsRes.status).toBe(200);
    const allRevs = (await json(allRevsRes)).data.revisions;
    expect(allRevs.length).toBeGreaterThanOrEqual(3);
    expect(allRevs[0].revId).toBe(refRev.revId);

    // GET /skills/:id/revisions
    const skillRevsRes = await call('GET', `/skills/${created.id}/revisions?limit=5`);
    expect(skillRevsRes.status).toBe(200);
    const skillRevsBody = (await json(skillRevsRes)).data;
    expect(skillRevsBody.skillId).toBe(created.id);
    expect(skillRevsBody.skillName).toBe('release-notes');
    expect(skillRevsBody.revisions.length).toBeGreaterThanOrEqual(3);

    // GET /skills/:id/references
    const refsRes = await call('GET', `/skills/${created.id}/references`);
    expect(refsRes.status).toBe(200);
    const refsBody = (await json(refsRes)).data;
    expect(refsBody.references.map((r: any) => r.path)).toEqual(['references/pitfalls.md']);

    // Cross-tenant isolation: Bob gets 404 on Alice's skill revisions/references & rollback
    expect((await call('GET', `/skills/${created.id}/revisions`, { user: BOB })).status).toBe(404);
    expect((await call('GET', `/skills/${created.id}/references`, { user: BOB })).status).toBe(404);
    expect((await call('POST', `/skills/revisions/${refRev.revId}/rollback`, { user: BOB, body: { mode: 'undo' } })).status).toBe(404);

    // Child account is 403d on all 4 new routes
    expect((await call('GET', '/skills/revisions', { child: true })).status).toBe(403);
    expect((await call('POST', `/skills/revisions/${refRev.revId}/rollback`, { child: true, body: { mode: 'undo' } })).status).toBe(403);
    expect((await call('GET', `/skills/${created.id}/revisions`, { child: true })).status).toBe(403);
    expect((await call('GET', `/skills/${created.id}/references`, { child: true })).status).toBe(403);

    // POST /skills/revisions/:revId/rollback (undo) removes the reference added by refRev
    const undoRes = await call('POST', `/skills/revisions/${refRev.revId}/rollback`, { body: { mode: 'undo' } });
    expect(undoRes.status).toBe(200);
    const undoBody = (await json(undoRes)).data;
    expect(undoBody.mode).toBe('undo');
    expect((await json(await call('GET', `/skills/${created.id}/references`))).data.references).toEqual([]);

    // POST /skills/revisions/:revId/rollback (restore_next) brings the reference back
    const restoreRes = await call('POST', `/skills/revisions/${refRev.revId}/rollback`, { body: { mode: 'restore_next' } });
    expect(restoreRes.status).toBe(200);
    expect((await json(restoreRes)).data.mode).toBe('restore');
    expect((await json(await call('GET', `/skills/${created.id}/references`))).data.references.map((r: any) => r.path)).toEqual([
      'references/pitfalls.md',
    ]);

    // DELETE /skills/:id cleans up attached references
    expect((await call('DELETE', `/skills/${created.id}`)).status).toBe(200);
    const remainingRefRows = [...storeRows.values()].filter((r) => r.namespacePath.startsWith('skill-refs:'));
    expect(remainingRefRows).toEqual([]);
  });
});
