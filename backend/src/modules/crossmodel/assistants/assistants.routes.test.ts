/**
 * CHAT-11 — the assistants ROUTES over real HTTP (app.listen(0) + fetch, the
 * prompt-templates.routes.test.ts idiom). The real router, zod schemas,
 * validate middleware, controller, service and ACCESS WHERE clauses run; prisma
 * is an in-memory fake (assistants.testkit.ts) that evaluates those WHERE
 * clauses, so the access matrix below is pinned against the real queries.
 *
 * Pins:
 *  - the ACCESS MATRIX: owner, user share, group share, workspace member (org
 *    gallery), stranger, kid (parent-shared vs not), guest, admin — for read,
 *    use (start a chat), edit, share and delete; private hides shares;
 *    deprovisioned memberships and owners drop out of the gallery;
 *  - lists: mine / shared with me / the paginated, searchable gallery;
 *  - the ADMIN-ONLY MODEL: a non-admin's model is refused, the field is absent
 *    from every non-admin response, an admin's pick passes the instance policy;
 *  - KNOWLEDGE: only the owner's own documents, only the owner sees them, only
 *    the owner changes them;
 *  - DUPLICATE strips admin-only fields and borrowed knowledge;
 *  - BOUNDS: name 80, description 300, instructions 8,000, 4 starters, 20
 *    knowledge items, known tool groups only, 50 assistants per user.
 */

import type { FakeDb } from './assistants.testkit';

let mockDb: FakeDb;
jest.mock('../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('./assistants.testkit');
  const { Prisma } = jest.requireActual('@prisma/client');
  return { __esModule: true, default: makeFakePrisma(() => mockDb, { dbNull: Prisma.DbNull }) };
});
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
// The ONE admin predicate, without its store / redis chain: the ADMIN role.
jest.mock('../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));
const mockValidateLead: jest.Mock = jest.fn();
jest.mock('../../digby/chat-agent/chat-lead-model', () => ({
  validateChatLeadPick: (...a: unknown[]) => mockValidateLead(...a),
  listChatLeadOptions: jest.fn(async () => [{ spec: 'kimi-k3', name: 'Kimi K3', source: 'builtin', vision: false }]),
}));
jest.mock('../org/org.service', () => ({ ensurePersonalOrgForUser: jest.fn(async (id: string) => ({ id: `personal-${id}` })) }));
const mockCreateChat: jest.Mock = jest.fn();
jest.mock('../crossmodel.service', () => ({ __esModule: true, default: { createChat: (...a: unknown[]) => mockCreateChat(...a) } }));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './assistants.routes';
import { AppError } from '../../../middleware/app-error';
import { emptyDb } from './assistants.testkit';
import { ASSISTANT_LIMITS } from './assistant-limits';

// ── People ───────────────────────────────────────────────────────────────────
const ALICE = 'a11ce000-0000-4000-8000-000000000001'; // owner
const BOB = 'b0b00000-0000-4000-8000-000000000002'; // user share
const GRACE = '96ace000-0000-4000-8000-000000000003'; // group share (SCIM group in W1)
const OLIVER = '011e0000-0000-4000-8000-000000000004'; // workspace member (W1)
const SAM = '5a300000-0000-4000-8000-000000000005'; // stranger
const KID = 'c1d00000-0000-4000-8000-000000000006'; // Alice's child
const OTHERKID = 'c1d00000-0000-4000-8000-000000000007'; // Sam's child
const ADMIN = 'ad300000-0000-4000-8000-000000000008'; // instance admin
const W1 = 'e1000000-0000-4000-8000-0000000000a1';
const G1 = '91000000-0000-4000-8000-0000000000b1';
const DOC_A1 = 'd0c00000-0000-4000-8000-0000000000c1';
const DOC_A2 = 'd0c00000-0000-4000-8000-0000000000c2';
const DOC_SAM = 'd0c00000-0000-4000-8000-0000000000c3';
const MISSING = 'ffffffff-0000-4000-8000-00000000ffff';

const ROLES: Record<string, { role: string; isChild?: boolean; parentId?: string }> = {
  [ALICE]: { role: 'USER' }, [BOB]: { role: 'USER' }, [GRACE]: { role: 'USER' }, [OLIVER]: { role: 'USER' },
  [SAM]: { role: 'USER' }, [KID]: { role: 'USER', isChild: true, parentId: ALICE }, [OTHERKID]: { role: 'USER', isChild: true, parentId: SAM },
  [ADMIN]: { role: 'ADMIN' },
};
const EMAIL: Record<string, string> = {
  [ALICE]: 'alice@x.test', [BOB]: 'bob@x.test', [GRACE]: 'grace@x.test', [OLIVER]: 'oliver@x.test',
  [SAM]: 'sam@x.test', [KID]: 'kid@x.test', [OTHERKID]: 'otherkid@x.test', [ADMIN]: 'admin@x.test',
};

function seed(): FakeDb {
  const db = emptyDb();
  for (const [id, r] of Object.entries(ROLES)) {
    db.user.push({ id, email: EMAIL[id], name: id === ALICE ? 'Alice Owner' : null, firstName: null, lastName: null, role: r.role, isChild: !!r.isChild, parentId: r.parentId ?? null, isActive: true, deletedAt: null });
  }
  db.organization.push({ id: W1, name: 'Acme', personal: false });
  for (const [uid, role] of [[ALICE, 'OWNER'], [GRACE, 'MEMBER'], [OLIVER, 'MEMBER']] as const) {
    db.membership.push({ id: `m-${uid}`, userId: uid, organizationId: W1, role, isDefault: false, deactivatedAt: null });
  }
  db.scimGroup.push({ id: G1, organizationId: W1, displayName: 'Design', members: [GRACE] });
  db.projectDocument.push(
    { id: DOC_A1, userId: ALICE, name: 'Brand book.pdf', mimeType: 'pdf', status: 'ready' },
    { id: DOC_A2, userId: ALICE, name: 'Tone notes', mimeType: 'pasted', status: 'ready' },
    { id: DOC_SAM, userId: SAM, name: 'Sam private.pdf', mimeType: 'pdf', status: 'ready' },
  );
  return db;
}

let server: Server;
let base: string;

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  // Stand-in for the app-level authenticate guard (no header ⇒ a guest ⇒ 401).
  app.use((req: any, res, next) => {
    const id = req.header('x-test-user');
    if (!id) return res.status(401).json({ error: 'Unauthorized' });
    const r = ROLES[id] ?? { role: 'USER' };
    req.user = { id, userId: id, email: EMAIL[id] ?? `${id}@x.test`, role: r.role, isChild: !!r.isChild, parentId: r.parentId };
    next();
  });
  app.use('/api/crossmodel', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error', details: err.issues });
    console.error(err); // an unexpected 500 should be loud in the test log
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
  mockDb = seed();
  mockValidateLead.mockImplementation(async (pick: string) => (pick === 'kimi-k3' || pick === 'lab:llama-70b'
    ? { ok: true, spec: pick }
    : pick === 'gpt-6'
      ? { ok: false, reason: 'sovereign', message: '"gpt-6" is a hosted vendor model and this instance runs MODEL_PROFILE=sovereign.' }
      : { ok: false, reason: 'not_offered' }));
  mockCreateChat.mockImplementation(async (userId: string, title: string, mode: string, projectId: unknown, ghost: boolean, extra?: { assistantId?: string }) => {
    const row = { id: `chat-${mockDb.chat.length + 1}`, userId, title, mode, projectId, ghostMode: ghost, assistantId: extra?.assistantId ?? null };
    mockDb.chat.push(row);
    return { id: row.id, title, mode, projectId: null, isSupervisor: false, ghostMode: false, messages: [], messageCount: 0 };
  });
});

const json = (res: { json(): Promise<unknown> }): Promise<any> => res.json();
const req = (method: string, path: string, user: string | null, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

/** Insert an assistant row directly (the matrix setup). */
function insertAssistant(over: Record<string, unknown> = {}): string {
  const id = `a5000000-0000-4000-8000-${String(mockDb.assistant.length + 1).padStart(12, '0')}`;
  const now = new Date(Date.UTC(2026, 10, 20, 10, mockDb.assistant.length));
  mockDb.assistant.push({
    id, ownerId: ALICE, name: 'Brand writer', description: 'Writes in our voice', emoji: '✍️', instructions: 'Use British spelling.',
    starters: ['Draft a launch post'], knowledgeDocumentIds: [DOC_A1], toolGroups: null, model: null, modelSetById: null,
    visibility: 'org', organizationId: W1, createdAt: now, updatedAt: now, ...over,
  });
  return id;
}
function insertShare(assistantId: string, target: { userId?: string; groupId?: string }, createdById = ALICE) {
  mockDb.assistantShare.push({ id: `5a000000-0000-4000-8000-${String(mockDb.assistantShare.length + 1).padStart(12, '0')}`, assistantId, userId: target.userId ?? null, groupId: target.groupId ?? null, createdById, createdAt: new Date() });
}

describe('access matrix (owner, user share, group share, org, stranger, kid, guest, admin)', () => {
  let A: string;
  beforeEach(() => {
    A = insertAssistant();
    insertShare(A, { userId: BOB });
    insertShare(A, { groupId: G1 });
    insertShare(A, { userId: KID }); // made by Alice, the kid's parent
  });

  const VIEW: Array<[string, number, string | null]> = [
    ['owner', 200, ALICE], ['user share', 200, BOB], ['group share', 200, GRACE], ['workspace member (org)', 200, OLIVER],
    ['stranger', 404, SAM], ['kid (shared by parent)', 200, KID], ['kid (not shared)', 404, OTHERKID], ['admin', 200, ADMIN], ['guest', 401, null],
  ];
  it.each(VIEW)('read: %s → %i', async (_who, status, user) => {
    expect((await req('GET', `/assistants/${A}`, user)).status).toBe(status);
  });
  it.each(VIEW)('use (start a chat): %s → %i', async (_who, status, user) => {
    const res = await req('POST', `/assistants/${A}/chats`, user);
    expect(res.status).toBe(status === 200 ? 201 : status);
    if (status === 200) {
      expect(mockCreateChat).toHaveBeenCalledWith(user, 'New chat', 'auto', null, false, { assistantId: A });
      expect((await json(res)).data.assistant).toMatchObject({ id: A, name: 'Brand writer', starters: ['Draft a launch post'] });
    } else {
      expect(mockCreateChat).not.toHaveBeenCalled();
    }
  });

  const EDIT: Array<[string, number, string | null]> = [
    ['owner', 200, ALICE], ['admin', 200, ADMIN], ['user share', 403, BOB], ['group share', 403, GRACE], ['workspace member', 403, OLIVER],
    ['stranger', 404, SAM], ['kid', 403, KID], ['guest', 401, null],
  ];
  it.each(EDIT)('edit: %s → %i', async (_who, status, user) => {
    const res = await req('PATCH', `/assistants/${A}`, user, { description: 'Edited' });
    expect(res.status).toBe(status);
    expect(mockDb.assistant.find((a) => a.id === A)!.description).toBe(status === 200 ? 'Edited' : 'Writes in our voice');
  });
  it.each(EDIT)('share: %s → %i', async (_who, status, user) => {
    const res = await req('POST', `/assistants/${A}/shares`, user, { email: 'sam@x.test' });
    expect(res.status).toBe(status === 200 ? 201 : status);
  });
  it.each(EDIT)('delete: %s → %i', async (_who, status, user) => {
    const res = await req('DELETE', `/assistants/${A}`, user);
    expect(res.status).toBe(status);
    expect(mockDb.assistant.some((a) => a.id === A)).toBe(status !== 200);
  });

  it('a kid can never see a group share or the gallery, and a share made by someone other than its parent or an admin does not count', async () => {
    const samsOwn = insertAssistant({ ownerId: SAM, visibility: 'shared', organizationId: null });
    insertShare(samsOwn, { userId: KID }, SAM); // Sam is not the kid's parent
    expect((await req('GET', `/assistants/${samsOwn}`, KID)).status).toBe(404);
    insertShare(samsOwn, { userId: OTHERKID }, SAM); // Sam IS this kid's parent
    expect((await req('GET', `/assistants/${samsOwn}`, OTHERKID)).status).toBe(200);
    const byAdmin = insertAssistant({ ownerId: SAM, visibility: 'shared', organizationId: null });
    insertShare(byAdmin, { userId: KID }, ADMIN); // an admin shared it
    expect((await req('GET', `/assistants/${byAdmin}`, KID)).status).toBe(200);
    expect((await req('GET', '/assistants/gallery', KID)).status).toBe(403);
  });

  it('private hides every share: only the owner and admins can see it', async () => {
    const P = insertAssistant({ visibility: 'private', organizationId: null });
    insertShare(P, { userId: BOB });
    insertShare(P, { groupId: G1 });
    for (const [user, status] of [[ALICE, 200], [ADMIN, 200], [BOB, 404], [GRACE, 404], [OLIVER, 404]] as const) {
      expect((await req('GET', `/assistants/${P}`, user)).status).toBe(status);
    }
  });

  it('a deprovisioned membership loses the gallery and group access; a deprovisioned owner leaves the gallery', async () => {
    const shared = insertAssistant({ visibility: 'org' });
    mockDb.membership.find((m) => m.userId === OLIVER)!.deactivatedAt = new Date();
    expect((await req('GET', `/assistants/${shared}`, OLIVER)).status).toBe(404);
    mockDb.membership.find((m) => m.userId === GRACE)!.deactivatedAt = new Date();
    expect((await req('GET', `/assistants/${A}`, GRACE)).status).toBe(404); // group share needs an active workspace
    mockDb.membership.find((m) => m.userId === OLIVER)!.deactivatedAt = null;
    mockDb.membership.find((m) => m.userId === ALICE)!.deactivatedAt = new Date();
    expect((await req('GET', `/assistants/${shared}`, OLIVER)).status).toBe(404);
  });

  it('an unknown id is a 404 for everyone, like a stranger\'s', async () => {
    for (const u of [ALICE, ADMIN, BOB]) expect((await req('GET', `/assistants/${MISSING}`, u)).status).toBe(404);
  });
});

describe('lists, gallery and shares', () => {
  it('GET /assistants: mine + shared with me; a kid has no own list', async () => {
    const A = insertAssistant({ visibility: 'shared', organizationId: null });
    insertShare(A, { userId: BOB });
    insertShare(A, { userId: KID });
    insertAssistant({ ownerId: BOB, name: 'Bob own', visibility: 'private', organizationId: null });
    const bob = (await json(await req('GET', '/assistants', BOB))).data;
    expect(bob.mine.map((a: any) => a.name)).toEqual(['Bob own']);
    expect(bob.shared.map((a: any) => a.id)).toEqual([A]);
    expect(bob.shared[0]).toMatchObject({ isOwner: false, canEdit: false, owner: { id: ALICE, name: 'Alice Owner' } });
    expect(bob.limit).toBe(50);
    const kid = (await json(await req('GET', '/assistants', KID))).data;
    expect(kid.mine).toEqual([]);
    expect(kid.shared.map((a: any) => a.id)).toEqual([A]);
  });

  it('the org gallery: workspace members only, searchable, paginated', async () => {
    for (let i = 0; i < 30; i++) insertAssistant({ name: i % 3 === 0 ? `Writer ${i}` : `Analyst ${i}`, description: i === 4 ? 'Excellent at writing' : 'Helps' });
    insertAssistant({ name: 'Private one', visibility: 'private', organizationId: null });
    const page1 = (await json(await req('GET', '/assistants/gallery?limit=12', OLIVER))).data;
    expect(page1.items).toHaveLength(12);
    expect(page1.total).toBe(30);
    expect(page1.nextOffset).toBe(12);
    const page3 = (await json(await req('GET', '/assistants/gallery?limit=12&offset=24', OLIVER))).data;
    expect(page3.items).toHaveLength(6);
    expect(page3.nextOffset).toBeNull();
    const ids = new Set([...page1.items, ...page3.items].map((a: any) => a.id));
    expect(ids.size).toBe(18);
    const search = (await json(await req('GET', '/assistants/gallery?q=writ', OLIVER))).data;
    expect(search.total).toBe(11); // 10 "Writer" names + 1 description hit
    expect((await json(await req('GET', '/assistants/gallery', SAM))).data.total).toBe(0); // not in the workspace
    expect((await req('GET', '/assistants/gallery?limit=49', OLIVER)).status).toBe(400);
  });

  it('sharing: by email (private → shared), unknown email 404, a kid only by its parent-owner or an admin, groups only from the sharer\'s set', async () => {
    const A = insertAssistant({ visibility: 'private', organizationId: null });
    const res = await req('POST', `/assistants/${A}/shares`, ALICE, { email: 'BOB@x.test' });
    expect(res.status).toBe(201);
    expect((await json(res)).data).toMatchObject({ visibility: 'shared', shares: [{ type: 'user', user: { id: BOB, email: 'bob@x.test' } }] });
    expect(mockDb.assistant.find((a) => a.id === A)!.visibility).toBe('shared');
    expect((await req('GET', `/assistants/${A}`, BOB)).status).toBe(200);
    expect((await req('POST', `/assistants/${A}/shares`, ALICE, { email: 'nobody@x.test' })).status).toBe(404);
    expect((await req('POST', `/assistants/${A}/shares`, ALICE, { email: 'alice@x.test' })).status).toBe(400);
    expect((await req('POST', `/assistants/${A}/shares`, ALICE, { email: 'otherkid@x.test' })).status).toBe(404); // not Alice's child
    expect((await req('POST', `/assistants/${A}/shares`, ALICE, { email: 'kid@x.test' })).status).toBe(201); // Alice's own child
    const samA = insertAssistant({ ownerId: SAM, visibility: 'private', organizationId: null });
    expect((await req('POST', `/assistants/${samA}/shares`, ADMIN, { email: 'kid@x.test' })).status).toBe(201); // an admin may
    expect((await req('POST', `/assistants/${A}/shares`, ALICE, { groupId: G1 })).status).toBe(201); // Alice is OWNER of W1
    expect((await req('POST', `/assistants/${samA}/shares`, SAM, { groupId: G1 })).status).toBe(404); // Sam is not in W1
    expect((await req('POST', `/assistants/${A}/shares`, ALICE, { email: 'bob@x.test', groupId: G1 })).status).toBe(400);
    const shares = (await json(await req('GET', `/assistants/${A}/shares`, ALICE))).data.shares;
    expect(shares.map((s: any) => s.type)).toEqual(['user', 'user', 'group']);
    expect((await req('GET', `/assistants/${A}/shares`, BOB)).status).toBe(403);
    expect((await req('GET', `/assistants/${A}/shares`, SAM)).status).toBe(404);
    const bobShare = shares.find((s: any) => s.user?.id === BOB);
    expect((await req('DELETE', `/assistants/${A}/shares/${bobShare.id}`, ALICE)).status).toBe(200);
    expect((await req('GET', `/assistants/${A}`, BOB)).status).toBe(404);
  });

  it('GET /assistants/groups: every group where I am OWNER/ADMIN, only my own groups elsewhere', async () => {
    mockDb.scimGroup.push({ id: '92000000-0000-4000-8000-0000000000b2', organizationId: W1, displayName: 'Sales', members: [OLIVER] });
    const alice = (await json(await req('GET', '/assistants/groups', ALICE))).data.groups;
    expect(alice.map((g: any) => g.name)).toEqual(['Design', 'Sales']);
    const grace = (await json(await req('GET', '/assistants/groups', GRACE))).data.groups;
    expect(grace.map((g: any) => g.name)).toEqual(['Design']);
    expect(grace[0]).toMatchObject({ workspace: 'Acme', memberCount: 1 });
  });
});

describe('the admin-only model', () => {
  it('a non-admin cannot set a model (403); an explicit null is ignored', async () => {
    expect((await req('POST', '/assistants', ALICE, { name: 'X', model: 'kimi-k3' })).status).toBe(403);
    const ok = await req('POST', '/assistants', ALICE, { name: 'X', model: null });
    expect(ok.status).toBe(201);
    expect('model' in (await json(ok)).data).toBe(false);
    expect(mockValidateLead).not.toHaveBeenCalled();
  });

  it('an admin sets it (validated against the instance policy); a refused pick is a 400 with the policy sentence', async () => {
    const res = await req('POST', '/assistants', ADMIN, { name: 'Lab', model: 'kimi-k3' });
    expect(res.status).toBe(201);
    const body = (await json(res)).data;
    expect(body.model).toBe('kimi-k3');
    expect(mockValidateLead).toHaveBeenCalledWith('kimi-k3', ADMIN);
    expect(mockDb.assistant.find((a) => a.id === body.id)).toMatchObject({ model: 'kimi-k3', modelSetById: ADMIN });
    const refused = await req('POST', '/assistants', ADMIN, { name: 'Lab 2', model: 'gpt-6' });
    expect(refused.status).toBe(400);
    expect((await json(refused)).error).toMatch(/sovereign/);
    expect((await req('POST', '/assistants', ADMIN, { name: 'Lab 3', model: 'made-up' })).status).toBe(400);
  });

  it('the model is ABSENT from every non-admin response (read, lists, gallery) and present for an admin', async () => {
    const A = insertAssistant({ model: 'kimi-k3', modelSetById: ADMIN });
    insertShare(A, { userId: BOB });
    for (const user of [ALICE, BOB, OLIVER]) {
      const one = (await json(await req('GET', `/assistants/${A}`, user))).data;
      expect(Object.keys(one)).not.toContain('model');
    }
    const lists = (await json(await req('GET', '/assistants', BOB))).data;
    expect(Object.keys(lists.shared[0])).not.toContain('model');
    const gallery = (await json(await req('GET', '/assistants/gallery', OLIVER))).data;
    expect(Object.keys(gallery.items[0])).not.toContain('model');
    expect((await json(await req('GET', `/assistants/${A}`, ADMIN))).data.model).toBe('kimi-k3');
    expect(JSON.stringify(await json(await req('GET', '/assistants/meta', ALICE)))).not.toContain('"models"');
    expect((await json(await req('GET', '/assistants/meta', ADMIN))).data.models).toEqual([expect.objectContaining({ spec: 'kimi-k3' })]);
  });

  it('a non-admin owner editing: a model is refused, a null is ignored (the admin\'s pick survives)', async () => {
    const A = insertAssistant({ model: 'kimi-k3', modelSetById: ADMIN });
    expect((await req('PATCH', `/assistants/${A}`, ALICE, { model: 'lab:llama-70b' })).status).toBe(403);
    expect((await req('PATCH', `/assistants/${A}`, ALICE, { model: null, name: 'Renamed' })).status).toBe(200);
    expect(mockDb.assistant.find((a) => a.id === A)).toMatchObject({ name: 'Renamed', model: 'kimi-k3', modelSetById: ADMIN });
    expect((await req('PATCH', `/assistants/${A}`, ADMIN, { model: null })).status).toBe(200);
    expect(mockDb.assistant.find((a) => a.id === A)).toMatchObject({ model: null, modelSetById: null });
  });
});

describe('knowledge (references to the owner\'s own documents)', () => {
  it('only the owner\'s documents; only the owner sees them; only the owner changes them', async () => {
    expect((await req('POST', '/assistants', ALICE, { name: 'K', knowledgeDocumentIds: [DOC_SAM] })).status).toBe(400);
    const res = await req('POST', '/assistants', ALICE, { name: 'K', knowledgeDocumentIds: [DOC_A1, DOC_A2], visibility: 'shared' });
    expect(res.status).toBe(201);
    const created = (await json(res)).data;
    expect(created.knowledge.map((d: any) => d.name)).toEqual(['Brand book.pdf', 'Tone notes']);
    insertShare(created.id, { userId: BOB });
    const asBob = (await json(await req('GET', `/assistants/${created.id}`, BOB))).data;
    expect(asBob.knowledgeCount).toBe(2);
    expect(Object.keys(asBob)).not.toContain('knowledge');
    expect(JSON.stringify(asBob)).not.toContain('Brand book');
    const asAdmin = (await json(await req('GET', `/assistants/${created.id}`, ADMIN))).data;
    expect(Object.keys(asAdmin)).not.toContain('knowledge');
    expect((await req('PATCH', `/assistants/${created.id}`, ADMIN, { knowledgeDocumentIds: [] })).status).toBe(403);
    // A deleted document drops out of the owner's list and the count.
    mockDb.projectDocument = mockDb.projectDocument.filter((d) => d.id !== DOC_A2);
    expect((await json(await req('GET', `/assistants/${created.id}`, ALICE))).data.knowledgeCount).toBe(1);
  });
});

describe('duplicate', () => {
  it('a viewer\'s copy is private, has no model and no borrowed knowledge; the owner\'s copy keeps its knowledge', async () => {
    const A = insertAssistant({ model: 'kimi-k3', modelSetById: ADMIN, toolGroups: ['web'], starters: ['One', 'Two'] });
    insertShare(A, { userId: BOB });
    const res = await req('POST', `/assistants/${A}/duplicate`, BOB);
    expect(res.status).toBe(201);
    const copy = (await json(res)).data;
    const row = mockDb.assistant.find((a) => a.id === copy.id)!;
    expect(row).toMatchObject({ ownerId: BOB, name: 'Brand writer (copy)', visibility: 'private', organizationId: null, model: null, modelSetById: null, knowledgeDocumentIds: [], toolGroups: ['web'], starters: ['One', 'Two'], instructions: 'Use British spelling.' });
    expect(Object.keys(copy)).not.toContain('model');
    const byAdmin = (await json(await req('POST', `/assistants/${A}/duplicate`, ADMIN))).data;
    expect(mockDb.assistant.find((a) => a.id === byAdmin.id)).toMatchObject({ model: null, modelSetById: null, knowledgeDocumentIds: [] });
    const own = (await json(await req('POST', `/assistants/${A}/duplicate`, ALICE))).data;
    expect(mockDb.assistant.find((a) => a.id === own.id)!.knowledgeDocumentIds).toEqual([DOC_A1]);
    expect((await req('POST', `/assistants/${A}/duplicate`, SAM)).status).toBe(404);
    expect((await req('POST', `/assistants/${A}/duplicate`, KID)).status).toBe(403);
  });

  it('deleting an assistant leaves its chats as normal chats (assistantId cleared)', async () => {
    const A = insertAssistant();
    await req('POST', `/assistants/${A}/chats`, ALICE);
    expect(mockDb.chat[0].assistantId).toBe(A);
    expect((await req('DELETE', `/assistants/${A}`, ALICE)).status).toBe(200);
    expect(mockDb.chat[0]).toMatchObject({ id: 'chat-1', assistantId: null });
  });
});

describe('bounds and the per-user cap', () => {
  const BAD: Array<[string, Record<string, unknown>]> = [
    ['empty name', { name: '  ' }],
    ['name 81', { name: 'x'.repeat(81) }],
    ['two-line name', { name: 'a\nb' }],
    ['description 301', { name: 'ok', description: 'x'.repeat(301) }],
    ['instructions 8001', { name: 'ok', instructions: 'x'.repeat(8001) }],
    ['5 starters', { name: 'ok', starters: ['a', 'b', 'c', 'd', 'e'] }],
    ['starter 201', { name: 'ok', starters: ['x'.repeat(201)] }],
    ['21 knowledge items', { name: 'ok', knowledgeDocumentIds: Array.from({ length: 21 }, (_, i) => `d0c00000-0000-4000-8000-${String(i).padStart(12, '0')}`) }],
    ['unknown tool group', { name: 'ok', toolGroups: ['web', 'root_shell'] }],
    ['bad visibility', { name: 'ok', visibility: 'public' }],
    ['NUL in instructions', { name: 'ok', instructions: 'a\u0000b' }],
  ];
  it.each(BAD)('400: %s', async (_label, body) => {
    expect((await req('POST', '/assistants', ALICE, body)).status).toBe(400);
  });

  it('accepts the maxima exactly and normalizes starters and tool groups', async () => {
    const res = await req('POST', '/assistants', ALICE, {
      name: 'x'.repeat(80), description: 'd'.repeat(300), instructions: 'i'.repeat(8000), emoji: '🧭',
      starters: [' One ', 'Two', 'Two', 'Four'], toolGroups: ['web', 'web', 'memory'],
    });
    expect(res.status).toBe(201);
    const a = (await json(res)).data;
    expect(a.starters).toEqual(['One', 'Two', 'Four']);
    expect(a.toolGroups).toEqual(['web', 'memory']);
    expect(a.instructions).toHaveLength(8000);
    expect((await json(await req('POST', '/assistants', ALICE, { name: 'Default tools' }))).data.toolGroups).toBeNull();
    const cleared = await req('PATCH', `/assistants/${a.id}`, ALICE, { toolGroups: null });
    expect((await json(cleared)).data.toolGroups).toBeNull();
    expect(mockDb.assistant.find((r) => r.id === a.id)!.toolGroups).toBeNull();
  });

  it('50 assistants per user (counted under the per-user lock); duplicates count too', async () => {
    for (let i = 0; i < ASSISTANT_LIMITS.maxPerUser; i++) insertAssistant({ ownerId: BOB, name: `B${i}`, visibility: 'private', organizationId: null });
    const res = await req('POST', '/assistants', BOB, { name: 'One too many' });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/up to 50 assistants/);
    const A = insertAssistant({ visibility: 'shared', organizationId: null });
    insertShare(A, { userId: BOB });
    expect((await req('POST', `/assistants/${A}/duplicate`, BOB)).status).toBe(400);
    expect(mockDb.assistant.filter((a) => a.ownerId === BOB)).toHaveLength(50);
  });

  it('publishing to the org gallery needs a workspace the OWNER is in', async () => {
    const res = await req('POST', '/assistants', ALICE, { name: 'Pub', visibility: 'org' });
    expect((await json(res)).data).toMatchObject({ visibility: 'org', organizationId: W1 });
    expect((await req('POST', '/assistants', ALICE, { name: 'Pub', visibility: 'org', organizationId: MISSING })).status).toBe(400);
    const A = insertAssistant({ visibility: 'private', organizationId: null });
    const pub = await req('PATCH', `/assistants/${A}`, ALICE, { visibility: 'org' });
    expect((await json(pub)).data.organizationId).toBe(W1);
    const back = await req('PATCH', `/assistants/${A}`, ALICE, { visibility: 'private' });
    expect((await json(back)).data.organizationId).toBeNull();
  });
});
