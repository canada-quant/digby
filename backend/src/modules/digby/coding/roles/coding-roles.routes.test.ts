/**
 * ENG-8 — the admin worker-role routes over real HTTP (app.listen(0) + fetch,
 * the user-skills.routes.test.ts idiom). The real router, zod params, validate
 * middleware, controller, service, schema and registry run; the instance
 * context store is an in-memory map.
 *
 * Pins:
 *  - admin-only (a non-admin is 403 before the service runs), child accounts 403;
 *  - GET: the nine built-ins (source builtin), the shipped definitions, the
 *    tool catalog + the posture ceiling;
 *  - PUT: a custom role is created and becomes delegable at once (active
 *    registry); a built-in override replaces that role in place; the stored
 *    row is an ARRAY (jsonb key order is not preserved);
 *  - SAFETY RAILS (400, nothing written): publish / delegate / full device
 *    input / connector writes; an orchestrator-only or unknown tool; an unknown
 *    model role; a tool the posture does not cover; moving a built-in in/out of
 *    the chat lane; the custom-role cap; a name/path mismatch; a NUL;
 *  - RESTORE: DELETE one built-in override (404 when not overridden), DELETE a
 *    custom role, POST restore-builtins drops every built-in override and keeps
 *    custom roles;
 *  - run-path refresh: refreshCodingRoles applies the stored row (and fails
 *    open on a store error).
 */

const store = new Map<string, any>();
const mockStoreGet = jest.fn(async (ns: string[], key: string) => store.get(`${ns.join('/')}::${key}`) ?? null);
const mockStorePut = jest.fn(async (ns: string[], key: string, value: any) => { store.set(`${ns.join('/')}::${key}`, JSON.parse(JSON.stringify(value))); });
jest.mock('../../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...(a as [string[], string])),
  storePut: (...a: any[]) => mockStorePut(...(a as [string[], string, any])),
}));
jest.mock('../../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// middleware/auth's import chain is jest-unsafe; rejectChild keeps its real one-line contract.
jest.mock('../../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './coding-roles.routes';
import { AppError } from '../../../../middleware/app-error';
import { CODING_ROLES_STORE_NS, CODING_ROLES_STORE_KEY, clearCodingRolesCache, refreshCodingRoles } from './coding-roles.service';
import { BUILTIN_ROLE_NAMES, builtinRole, getWorkerRole, resetActiveRoles, activeRoleRegistry } from './role-registry';
import { MAX_CUSTOM_ROLES } from './role-schema';
import { isCodingRole, isWriterRole, orchestratorRoleGuidance } from '../roles';

const ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const MEMBER = 'bbbbbbbb-0000-4000-8000-000000000002';
const STORE_KEY = `${CODING_ROLES_STORE_NS.join('/')}::${CODING_ROLES_STORE_KEY}`;

let server: Server;
let base: string;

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
  store.clear();
  clearCodingRolesCache();
  resetActiveRoles();
});

function call(method: string, path: string, opts: { user?: string | null; child?: boolean; body?: unknown } = {}) {
  const user = opts.user === undefined ? ADMIN : opts.user;
  const headers: Record<string, string> = {};
  if (user) headers['x-test-user'] = user;
  if (opts.child) headers['x-test-child'] = '1';
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${base}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}
const json = (res: { json(): Promise<unknown> }): Promise<any> => res.json();

/** A valid custom role (low-entropy placeholders). */
function customRole(over: Record<string, any> = {}) {
  const { permissions, ...rest } = over;
  return {
    name: 'doc_auditor',
    label: 'Doc auditor',
    description: 'check the docs against the code and list stale claims (read-only)',
    prompt: 'You are the DOC AUDITOR. Read the docs and the code; report stale claims with file:line.',
    tools: ['@read', '@retrieve', '@feedback'],
    modelRole: 'coding_reviewer',
    permissions: { writesWorktree: false, runCommands: false, web: 'none', connectors: 'none', editPlan: false, chatLane: false, ...(permissions ?? {}) },
    limits: { maxSteps: 20 },
    offloadToMemory: false,
    ...rest,
  };
}

describe('access', () => {
  it('a non-admin is 403 on every route and the store is never touched', async () => {
    for (const [m, p, body] of [
      ['GET', '/admin/coding-roles'], ['PUT', '/admin/coding-roles/doc_auditor', customRole()],
      ['DELETE', '/admin/coding-roles/doc_auditor'], ['POST', '/admin/coding-roles/restore-builtins'],
    ] as Array<[string, string, unknown?]>) {
      const res = await call(m, p, { user: MEMBER, body });
      expect(res.status).toBe(403);
      expect(await json(res)).toEqual({ error: 'Forbidden: admin access required' });
    }
    expect(mockStoreGet).not.toHaveBeenCalled();
    expect(mockStorePut).not.toHaveBeenCalled();
  });

  it('a child account is refused before the handler', async () => {
    const res = await call('GET', '/admin/coding-roles', { child: true });
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('an invalid role name in the path is a 400', async () => {
    expect((await call('PUT', '/admin/coding-roles/Bad%20Name', { body: customRole({ name: 'Bad Name' }) })).status).toBe(400);
    expect((await call('DELETE', '/admin/coding-roles/x')).status).toBe(400);
  });
});

describe('GET /admin/coding-roles', () => {
  it('lists the nine built-ins, the shipped definitions, the catalog and the ceiling', async () => {
    const res = await call('GET', '/admin/coding-roles');
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data.roles.map((r: any) => r.name)).toEqual([...BUILTIN_ROLE_NAMES]);
    expect(data.roles.every((r: any) => r.source === 'builtin')).toBe(true);
    expect(data.builtins.map((d: any) => d.name)).toEqual([...BUILTIN_ROLE_NAMES]);
    expect(data.roles.find((r: any) => r.name === 'verifier')).toMatchObject({ modelRole: 'coding_helper', maxSteps: 30, permissions: { writesWorktree: false, runCommands: true } });
    expect(data.catalog.ceiling).toMatchObject({ publish: false, delegate: false, deviceInput: 'observe', connectors: 'read' });
    expect(Object.keys(data.catalog.toolGroups)).toEqual(expect.arrayContaining(['read', 'write', 'web', 'web_read', 'process', 'retrieve', 'connectors_read', 'feedback']));
    expect(data.catalog.modelRoles).toEqual(['coding_default', 'coding_helper', 'coding_reviewer', 'coding_architect', 'coding_explorer']);
    expect(data.rejected).toEqual([]);
  });
});

describe('PUT /admin/coding-roles/:name', () => {
  it('creates a custom role, stores it as an array entry, and makes it delegable immediately', async () => {
    const res = await call('PUT', '/admin/coding-roles/doc_auditor', { body: customRole() });
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data.roles.map((r: any) => r.name)).toEqual([...BUILTIN_ROLE_NAMES, 'doc_auditor']);
    expect(data.roles.at(-1)).toMatchObject({ source: 'custom', modelRole: 'coding_reviewer' });
    expect(Array.isArray(store.get(STORE_KEY).roles)).toBe(true);
    expect(store.get(STORE_KEY)).toMatchObject({ updatedBy: ADMIN, roles: [expect.objectContaining({ name: 'doc_auditor' })] });
    expect(isCodingRole('doc_auditor')).toBe(true);
    expect(isWriterRole('doc_auditor')).toBe(false);
    expect(orchestratorRoleGuidance()).toContain('  - doc_auditor: check the docs against the code');
  });

  it('the name may come from the path alone; a mismatching body name is refused', async () => {
    const { name: _n, ...noName } = customRole();
    expect((await call('PUT', '/admin/coding-roles/doc_auditor', { body: noName })).status).toBe(200);
    const res = await call('PUT', '/admin/coding-roles/doc_auditor', { body: customRole({ name: 'other_role' }) });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain('must match the path');
  });

  it('overrides a built-in in place; editing keeps a custom role in its position', async () => {
    await call('PUT', '/admin/coding-roles/doc_auditor', { body: customRole() });
    await call('PUT', '/admin/coding-roles/second_role', { body: customRole({ name: 'second_role' }) });
    const coder = { ...builtinRole('coder')!.definition, prompt: 'You are the CODER (instance edition).' };
    const res = await call('PUT', '/admin/coding-roles/coder', { body: coder });
    expect(res.status).toBe(200);
    expect(getWorkerRole('coder')).toMatchObject({ source: 'override', prompt: 'You are the CODER (instance edition).' });
    await call('PUT', '/admin/coding-roles/doc_auditor', { body: customRole({ label: 'Docs' }) });
    const { data } = await json(await call('GET', '/admin/coding-roles'));
    expect(data.roles.map((r: any) => r.name)).toEqual([...BUILTIN_ROLE_NAMES, 'doc_auditor', 'second_role']);
    expect(data.roles.find((r: any) => r.name === 'doc_auditor').label).toBe('Docs');
  });

  it.each([
    ['publish', customRole({ permissions: { publish: true } }), 'workers never publish'],
    ['delegate', customRole({ permissions: { delegate: true } }), 'depth-1'],
    ['device input', customRole({ permissions: { deviceInput: 'full' } }), 'camera-only'],
    ['connector writes', customRole({ permissions: { connectors: 'write' } }), 'connector reads only'],
    ['orchestrator-only tool', customRole({ tools: ['@read', 'git_push'] }), '"git_push" cannot be granted to a worker'],
    ['unknown tool', customRole({ tools: ['@read', 'deploy_prod'] }), 'unknown tool "deploy_prod"'],
    ['unknown model role', customRole({ modelRole: 'chat_orchestrator' }), 'unknown model role "chat_orchestrator"'],
    ['uncovered tool', customRole({ tools: ['@read', 'edit_file'] }), '"edit_file" needs permissions.writesWorktree: true'],
    ['over the step ceiling', customRole({ limits: { maxSteps: 500 } }), 'limits.maxSteps'],
  ])('safety rail: %s → 400, nothing written', async (_label, body, needle) => {
    const res = await call('PUT', `/admin/coding-roles/${(body as any).name}`, { body });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain(needle);
    expect(mockStorePut).not.toHaveBeenCalled();
    expect(isCodingRole('doc_auditor')).toBe(false);
  });

  it('safety rail: a built-in cannot be moved out of the chat lane', async () => {
    const def = builtinRole('web_researcher')!.definition;
    const res = await call('PUT', '/admin/coding-roles/web_researcher', { body: { ...def, permissions: { ...def.permissions, chatLane: false } } });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain('out of the chat lane');
  });

  it(`safety rail: at most ${MAX_CUSTOM_ROLES} custom roles`, async () => {
    store.set(STORE_KEY, { roles: Array.from({ length: MAX_CUSTOM_ROLES }, (_, i) => customRole({ name: `role_${i}` })) });
    const res = await call('PUT', '/admin/coding-roles/one_more', { body: customRole({ name: 'one_more' }) });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain(`At most ${MAX_CUSTOM_ROLES}`);
    // editing an existing one is still fine
    expect((await call('PUT', '/admin/coding-roles/role_0', { body: customRole({ name: 'role_0', label: 'Edited' }) })).status).toBe(200);
  });

  it('a NUL character is refused at the route', async () => {
    const res = await call('PUT', '/admin/coding-roles/doc_auditor', { body: customRole({ prompt: 'bad\u0000prompt' }) });
    expect(res.status).toBe(400);
    expect(mockStorePut).not.toHaveBeenCalled();
  });
});

describe('restore', () => {
  it('DELETE restores an overridden built-in to its shipped definition; 404 when it is not overridden', async () => {
    const shipped = builtinRole('reviewer')!.prompt;
    await call('PUT', '/admin/coding-roles/reviewer', { body: { ...builtinRole('reviewer')!.definition, prompt: 'Custom reviewer prompt.' } });
    expect(getWorkerRole('reviewer')!.prompt).toBe('Custom reviewer prompt.');
    const res = await call('DELETE', '/admin/coding-roles/reviewer');
    expect(res.status).toBe(200);
    expect(getWorkerRole('reviewer')).toMatchObject({ source: 'builtin', prompt: shipped });
    const again = await call('DELETE', '/admin/coding-roles/reviewer');
    expect(again.status).toBe(404);
    expect((await json(again)).error).toContain('not overridden');
  });

  it('DELETE removes a custom role (404 for an unknown one)', async () => {
    await call('PUT', '/admin/coding-roles/doc_auditor', { body: customRole() });
    expect((await call('DELETE', '/admin/coding-roles/doc_auditor')).status).toBe(200);
    expect(isCodingRole('doc_auditor')).toBe(false);
    expect((await call('DELETE', '/admin/coding-roles/doc_auditor')).status).toBe(404);
  });

  it('POST restore-builtins drops every built-in override in one action and keeps custom roles', async () => {
    await call('PUT', '/admin/coding-roles/doc_auditor', { body: customRole() });
    await call('PUT', '/admin/coding-roles/coder', { body: { ...builtinRole('coder')!.definition, prompt: 'x coder' } });
    await call('PUT', '/admin/coding-roles/verifier', { body: { ...builtinRole('verifier')!.definition, limits: { maxSteps: 10 } } });
    const res = await call('POST', '/admin/coding-roles/restore-builtins');
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data.roles.filter((r: any) => r.source === 'override')).toEqual([]);
    expect(data.roles.map((r: any) => r.name)).toEqual([...BUILTIN_ROLE_NAMES, 'doc_auditor']);
    expect(getWorkerRole('coder')!.prompt).toBe(builtinRole('coder')!.prompt);
    expect(getWorkerRole('verifier')!.maxSteps).toBe(30);
    expect(store.get(STORE_KEY).roles.map((r: any) => r.name)).toEqual(['doc_auditor']);
  });
});

describe('run-path refresh (refreshCodingRoles)', () => {
  it('applies the stored row to the active registry; a stored entry that no longer validates is ignored and reported in GET', async () => {
    store.set(STORE_KEY, { roles: [customRole(), customRole({ name: 'bad_role', tools: ['git_push'] })] });
    await refreshCodingRoles();
    expect(isCodingRole('doc_auditor')).toBe(true);
    expect(isCodingRole('bad_role')).toBe(false);
    const { data } = await json(await call('GET', '/admin/coding-roles'));
    expect(data.rejected).toEqual([expect.objectContaining({ name: 'bad_role' })]);
  });

  it('is cached: a second call within the TTL does not read the store', async () => {
    await refreshCodingRoles();
    await refreshCodingRoles();
    expect(mockStoreGet).toHaveBeenCalledTimes(1);
  });

  it('fails open: a store error keeps the built-ins (cold) and never throws', async () => {
    mockStoreGet.mockRejectedValueOnce(new Error('db down'));
    await expect(refreshCodingRoles()).resolves.toBeUndefined();
    expect(activeRoleRegistry().roles.map((r) => r.name)).toEqual([...BUILTIN_ROLE_NAMES]);
  });

  it('a garbage row is treated as no overrides', async () => {
    store.set(STORE_KEY, { roles: 'not-an-array', something: 1 });
    await refreshCodingRoles();
    expect(activeRoleRegistry().roles.map((r) => r.name)).toEqual([...BUILTIN_ROLE_NAMES]);
  });
});
