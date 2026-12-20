/**
 * CHAT-2 — Regenerate · Edit and resend · Branch from here, over real HTTP
 * (app.listen(0) + fetch — the chat-transfer.routes.test.ts idiom; supertest is
 * not a dependency). The real router, validate middleware, controller, service
 * and the real truncation step (chat-agent/chat-rerun.ts) run against a small
 * IN-MEMORY transcript store standing in for prisma, so the truncation
 * boundaries are asserted on actual rows. The chat-access primitive, the busy
 * probe, user-space filing, the sidebar push and the stream registry are mocked.
 *
 * Pins:
 *  - ownership: a stranger gets 404 (no existence leak), a project member 403
 *    for regenerate / edit / branch (branch is owner-only, like export);
 *  - 409 while a turn runs or a message is queued — and nothing changes;
 *  - 409 while a row the rerun would delete is still being double-checked
 *    (metadata.pendingCrossCheck, bounded by the checker's hard cap);
 *  - regenerate is offered on the LATEST assistant reply only, re-runs for the
 *    nearest preceding HUMAN message, and refuses a reply to a machine wake or
 *    a turn holding any machine-origin row;
 *  - edit is offered on the caller's own human messages only;
 *  - preparing a rerun mints an ordinary stream token (the composer's
 *    registration) carrying the rerun — and changes NO row;
 *  - the truncation (applied under the run claim in production) removes EXACTLY
 *    the rows strictly after the kept message, honours (createdAt, id) ties,
 *    refuses a stale token without touching anything, keeps feedback/files, and
 *    writes ONE audit row;
 *  - branch copies the prefix up to and including the message into a NEW chat
 *    owned by the caller (fresh ids, order preserved even across tied
 *    timestamps, "<title> (branch)", the caller's user space), leaves the
 *    source untouched, and refuses supervisor / coding / ghost chats.
 */

import { randomUUID } from 'crypto';

// ── In-memory transcript store (the prisma surface these modules touch) ──────
type Row = { id: string; chatId: string; role: string; content: string; metadata: any; parts: any; createdAt: Date };
const db = {
  chats: new Map<string, any>(),
  messages: [] as Row[],
  pending: [] as Array<{ chatId: string }>,
  coding: new Set<string>(),
  files: [] as Array<{ chatId: string; uploadId: string; filename: string; mimeType: string; data: Buffer }>,
  feedback: [] as Array<{ id: string; messageId: string | null }>,
  activity: [] as any[],
};
const val = (x: any) => (x instanceof Date ? x.getTime() : x);
function matches(row: any, where: any): boolean {
  for (const [k, cond] of Object.entries(where ?? {})) {
    if (k === 'OR') { if (!(cond as any[]).some((w) => matches(row, w))) return false; continue; }
    const v = val(row[k]);
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as any;
      if ('in' in c && !c.in.includes(row[k])) return false;
      if ('gt' in c && !(v > val(c.gt))) return false;
      if ('lt' in c && !(v < val(c.lt))) return false;
      if ('gte' in c && !(v >= val(c.gte))) return false;
      if ('lte' in c && !(v <= val(c.lte))) return false;
    } else if (v !== val(cond)) return false;
  }
  return true;
}
function ordered(rows: Row[], orderBy: any): Row[] {
  const keys: Array<[string, 'asc' | 'desc']> = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [])
    .map((o: any) => Object.entries(o)[0] as [string, 'asc' | 'desc']);
  return [...rows].sort((a: any, b: any) => {
    for (const [k, dir] of keys) {
      const x = val(a[k]); const y = val(b[k]);
      if (x === y) continue;
      return (x < y ? -1 : 1) * (dir === 'desc' ? -1 : 1);
    }
    return 0;
  });
}
const pick = (row: any, select?: any) => (row && select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
const mockPrisma: any = {
  crossModelChat: {
    findUnique: jest.fn(async ({ where, select }: any) => pick(db.chats.get(where.id) ?? null, select)),
    create: jest.fn(async ({ data }: any) => {
      const row = { isSupervisor: false, isProjectSupervisor: false, ghostMode: false, ...data };
      db.chats.set(data.id, row);
      return row;
    }),
  },
  crossModelMessage: {
    findUnique: jest.fn(async ({ where, select }: any) => pick(db.messages.find((m) => m.id === where.id) ?? null, select)),
    findFirst: jest.fn(async ({ where, orderBy, select }: any) => pick(ordered(db.messages.filter((m) => matches(m, where)), orderBy)[0] ?? null, select)),
    // Honors `take` like Prisma. With no orderBy the rows come back in
    // insertion order — standing in for Postgres' arbitrary order.
    findMany: jest.fn(async ({ where, orderBy, select, take }: any) =>
      ordered(db.messages.filter((m) => matches(m, where)), orderBy)
        .slice(0, typeof take === 'number' ? take : undefined)
        .map((r) => pick(r, select))),
    deleteMany: jest.fn(async ({ where }: any) => {
      const doomed = db.messages.filter((m) => matches(m, where));
      db.messages = db.messages.filter((m) => !doomed.includes(m));
      // MessageFeedback.messageId is FK onDelete: SetNull — the row survives, unlinked.
      for (const f of db.feedback) if (doomed.some((d) => d.id === f.messageId)) f.messageId = null;
      return { count: doomed.length };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = db.messages.find((m) => m.id === where.id);
      if (!row) throw new Error('not found');
      Object.assign(row, data);
      return row;
    }),
    createMany: jest.fn(async ({ data }: any) => {
      for (const d of data) db.messages.push({ id: randomUUID(), metadata: null, parts: null, ...d });
      return { count: data.length };
    }),
  },
  pendingChatMessage: { count: jest.fn(async ({ where }: any) => db.pending.filter((p) => p.chatId === where.chatId).length) },
  chatCodingState: { findUnique: jest.fn(async ({ where }: any) => (db.coding.has(where.id) ? { id: where.id } : null)) },
  chatFile: { findMany: jest.fn(async ({ where }: any) => db.files.filter((f) => f.chatId === where.chatId && where.uploadId.in.includes(f.uploadId))) },
  activity: { create: jest.fn(async ({ data }: any) => { db.activity.push(data); return data; }) },
  $transaction: jest.fn(async (arg: any) => (typeof arg === 'function' ? arg(mockPrisma) : Promise.all(arg))),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// middleware/auth's import chain is jest-unsafe (chat-transfer.routes.test.ts
// boundary); rejectChild keeps its real one-line contract.
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
const mockGetChatAccess = jest.fn();
jest.mock('../crossmodel.service', () => ({
  __esModule: true,
  default: { getChatAccess: (...a: any[]) => mockGetChatAccess(...a) },
}));
const mockIsChatBusy = jest.fn(async (..._a: any[]) => false);
jest.mock('../../digby/chat-agent/chat-busy', () => ({ isChatBusy: (...a: any[]) => mockIsChatBusy(...a) }));
const mockEnsureUserSpace = jest.fn();
jest.mock('../../digby/platform/user-space.service', () => ({ ensureUserSpace: (...a: any[]) => mockEnsureUserSpace(...a) }));
const mockPublish = jest.fn();
jest.mock('../../digby/platform/chat-events', () => ({ publishChatListEvent: (...a: any[]) => mockPublish(...a) }));
const registrations = new Map<string, any>();
const mockReserveSlot = jest.fn(async (..._a: any[]) => true);
jest.mock('../stream-registration', () => ({
  registrationIdentity: (userId: string | undefined, ip: string) => userId || `ip:${ip}`,
  reserveRegistrationSlot: (...a: any[]) => mockReserveSlot(...a),
  releaseRegistrationSlot: jest.fn(async () => {}),
  storeRegistration: jest.fn(async (token: string, reg: any) => { registrations.set(token, reg); }),
}));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './message-actions.routes';
import { branchTitle, strictlyIncreasingTimes, LATE_CHECK_GUARD_MS } from './message-actions.service';
import { applyChatRerunTruncation, parseChatRerun, loadRerunImageAttachments, type ChatRerun } from '../../digby/chat-agent/chat-rerun';
import { AppError } from '../../../middleware/app-error';

const OWNER = 'aaaaaaaa-0000-4000-8000-000000000001';
const MEMBER = 'bbbbbbbb-0000-4000-8000-000000000002';
const CHAT = 'cccccccc-0000-4000-8000-000000000003';
const SPACE = 'dddddddd-0000-4000-8000-000000000004';
const OTHER_CHAT = 'eeeeeeee-0000-4000-8000-000000000005';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Transcript ids sort in transcript order (u1 < a1 < u2 …) so tie-breaks read naturally.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const U1 = id(1), A1 = id(2), U2 = id(3), A2 = id(4), U3 = id(5), A3a = id(6), A3b = id(7);
const at = (s: number) => new Date(Date.UTC(2026, 10, 1, 9, 0, s));

function seed() {
  db.chats.clear();
  db.messages = [];
  db.pending = [];
  db.coding.clear();
  db.files = [];
  db.feedback = [];
  db.activity = [];
  db.chats.set(CHAT, { id: CHAT, userId: OWNER, title: 'Lisbon trip', isSupervisor: false, isProjectSupervisor: false, ghostMode: false });
  db.chats.set(OTHER_CHAT, { id: OTHER_CHAT, userId: OWNER, title: 'Other', isSupervisor: false, isProjectSupervisor: false, ghostMode: false });
  const m = (rid: string, role: string, content: string, s: number, metadata: any = null) =>
    db.messages.push({ id: rid, chatId: CHAT, role, content, metadata, parts: role === 'assistant' ? [{ type: 'text', text: content }] : null, createdAt: at(s) });
  m(U1, 'user', 'Plan a trip to Lisbon', 1, { authorId: OWNER });
  m(A1, 'assistant', 'Day 1: Alfama', 2, { models: {} });
  m(U2, 'user', 'Add a day in Sintra', 3, { authorId: OWNER, attachments: [{ filename: 'map.png', type: 'image', uploadId: 'up-1' }] });
  m(A2, 'assistant', 'Day 2: Sintra', 4);
  m(U3, 'user', 'Where should we eat?', 5);
  // One turn, TWO assistant rows (an answer + a late addendum) — the SAME
  // createdAt, ordered by id (the (createdAt, id) tie contract).
  m(A3a, 'assistant', 'Try Taberna da Rua das Flores', 6);
  m(A3b, 'assistant', 'Addendum: book ahead', 6);
  db.messages.push({ id: id(99), chatId: OTHER_CHAT, role: 'user', content: 'unrelated', metadata: null, parts: null, createdAt: at(7) });
  db.feedback.push({ id: 'fb-1', messageId: A3a });
  db.files.push({ chatId: CHAT, uploadId: 'up-1', filename: 'map.png', mimeType: 'image/png', data: Buffer.from('PNGDATA') });
}
const chatIds = () => db.messages.filter((m) => m.chatId === CHAT).map((m) => m.id);

let server: Server;
let base: string;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  // Stand-in for the app-level authenticate guard.
  app.use((req: any, _res, next) => {
    const uid = req.header('x-test-user');
    if (uid) req.user = { id: uid, userId: uid, email: `${uid}@x.test`, role: 'USER', isChild: req.header('x-test-child') === '1' };
    next();
  });
  app.use('/api/crossmodel', router);
  // The global errorHandler's mapping, minus its env-bound imports.
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error' });
    return res.status(500).json({ error: 'Internal' });
  });
  return app;
}

beforeAll(async () => {
  server = buildApp().listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  jest.clearAllMocks();
  seed();
  registrations.clear();
  mockGetChatAccess.mockImplementation(async (chatId: string, userId: string) => {
    const chat = db.chats.get(chatId);
    if (!chat) return { access: 'none', exists: false };
    return { access: chat.userId === userId ? 'owner' : 'none', exists: true };
  });
  mockIsChatBusy.mockResolvedValue(false);
  mockReserveSlot.mockResolvedValue(true);
  mockEnsureUserSpace.mockResolvedValue({ id: SPACE, repoProvider: null });
});

async function post(path: string, user: string | null, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}), ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json };
}
const regenerate = (msg: string, user: string | null = OWNER, body: unknown = {}) => post(`/chats/${CHAT}/messages/${msg}/regenerate`, user, body);
const edit = (msg: string, content: unknown, user: string | null = OWNER) => post(`/chats/${CHAT}/messages/${msg}/edit`, user, { content });
const branch = (msg: string, user: string | null = OWNER, chat = CHAT) => post(`/chats/${chat}/messages/${msg}/branch`, user);

describe('ownership (getChatAccess semantics)', () => {
  it('a stranger gets 404 on every action — and no row changes', async () => {
    const before = chatIds();
    expect((await regenerate(A3b, MEMBER)).status).toBe(404);
    expect((await edit(U3, 'x', MEMBER)).status).toBe(404);
    expect((await branch(A1, MEMBER)).status).toBe(404);
    expect(chatIds()).toEqual(before);
    expect(registrations.size).toBe(0);
  });

  it('a missing chat is 404', async () => {
    const res = await post(`/chats/${randomUUID()}/messages/${A3b}/regenerate`, OWNER, {});
    expect(res.status).toBe(404);
  });

  it('a project member (read or write) gets 403 for regenerate, edit AND branch (branch is owner-only, like export)', async () => {
    const chatsBefore = db.chats.size;
    for (const access of ['read', 'write']) {
      mockGetChatAccess.mockResolvedValue({ access, exists: true });
      expect((await regenerate(A3b, MEMBER)).status).toBe(403);
      expect((await edit(U3, 'x', MEMBER)).status).toBe(403);
      expect((await branch(A1, MEMBER)).status).toBe(403);
    }
    expect(db.chats.size).toBe(chatsBefore); // no copy was made
  });

  it('child accounts are refused on all three (rejectChild)', async () => {
    const child = { 'x-test-child': '1' };
    expect((await post(`/chats/${CHAT}/messages/${A3b}/regenerate`, OWNER, {}, child)).status).toBe(403);
    expect((await post(`/chats/${CHAT}/messages/${U3}/edit`, OWNER, { content: 'x' }, child)).status).toBe(403);
    expect((await post(`/chats/${CHAT}/messages/${A1}/branch`, OWNER, undefined, child)).status).toBe(403);
  });

  it('malformed ids are a validation error', async () => {
    expect((await post(`/chats/not-a-uuid/messages/${A1}/regenerate`, OWNER, {})).status).toBe(400);
    expect((await post(`/chats/${CHAT}/messages/nope/edit`, OWNER, { content: 'x' })).status).toBe(400);
    expect((await post(`/chats/${CHAT}/messages/${U3}/edit`, OWNER, {})).status).toBe(400); // content required
  });
});

describe('concurrency — refused while a turn runs or a message is queued', () => {
  it('409 while a turn is running, nothing minted, nothing changed', async () => {
    mockIsChatBusy.mockResolvedValue(true);
    const before = chatIds();
    expect((await regenerate(A3b)).status).toBe(409);
    expect((await edit(U3, 'Somewhere cheap?')).status).toBe(409);
    expect(registrations.size).toBe(0);
    expect(chatIds()).toEqual(before);
    expect(mockIsChatBusy).toHaveBeenCalledWith(CHAT);
  });

  it('409 while a row it would delete is still being double-checked (late reconcile in flight) — bounded by age', async () => {
    // The late Double Checker runs AFTER the run that wrote the answer ended:
    // the chat reads idle, but the checker may still rewrite this row or post
    // an addendum for it.
    const LATE = id(60);
    db.messages.push({ id: LATE, chatId: CHAT, role: 'assistant', content: 'fresh answer', metadata: { pendingCrossCheck: true }, parts: null, createdAt: new Date(Date.now() - 60_000) });
    const regen = await regenerate(LATE);
    expect(regen.status).toBe(409);
    expect(regen.json.error).toMatch(/double-checking/);
    expect((await edit(U2, 'x')).status).toBe(409); // the edit would delete it too
    expect(registrations.size).toBe(0);
    // An edit of a row AFTER the checked one deletes nothing still being checked.
    db.messages.push({ id: id(61), chatId: CHAT, role: 'user', content: 'and lunch?', metadata: null, parts: null, createdAt: new Date(Date.now() - 30_000) });
    expect((await edit(id(61), 'and dinner?')).status).toBe(200);
    db.messages = db.messages.filter((m) => m.id !== id(61));
    // A flag older than the checker's hard cap is stranded — it never blocks.
    db.messages.find((m) => m.id === LATE)!.createdAt = new Date(Date.now() - LATE_CHECK_GUARD_MS - 60_000);
    expect((await regenerate(LATE)).status).toBe(200);
  });

  it('the capped late-check scan reads the NEWEST rows — 50+ recent rows never hide the one still being checked', async () => {
    // Older recent assistant rows first, the checked (newest) answer last: an
    // unordered `take: 50` returned the first 50 and missed it.
    for (let i = 0; i < 55; i++) {
      db.messages.push({ id: id(100 + i), chatId: CHAT, role: 'assistant', content: `note ${i}`, metadata: null, parts: null, createdAt: new Date(Date.now() - 120_000 + i) });
    }
    db.messages.push({ id: id(200), chatId: CHAT, role: 'assistant', content: 'fresh answer', metadata: { pendingCrossCheck: true }, parts: null, createdAt: new Date(Date.now() - 30_000) });
    const res = await edit(U2, 'x');
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/double-checking/);
    expect(registrations.size).toBe(0);
  });

  it('409 while a message is queued behind a run', async () => {
    db.pending.push({ chatId: CHAT });
    expect((await regenerate(A3b)).status).toBe(409);
    expect((await edit(U3, 'x')).status).toBe(409);
  });
});

describe('regenerate — the latest reply only', () => {
  it('mints an ordinary stream token re-running the nearest preceding HUMAN message, and changes NO row', async () => {
    const before = JSON.stringify(db.messages);
    const res = await regenerate(A3b, OWNER, { mode: 'thinking', modeSource: 'picked' });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({ userMessageId: U3, kind: 'regenerate' });
    expect(res.json.data.streamToken).toMatch(UUID_RE);
    const reg = registrations.get(res.json.data.streamToken);
    // The composer's registration shape — the stream consumer is the same.
    expect(reg).toMatchObject({
      message: 'Where should we eat?', chatId: CHAT, userId: OWNER, mode: 'thinking', modeSource: 'picked', uploadIds: [],
      rerun: { kind: 'regenerate', userMessageId: U3, expectLastMessageId: A3b },
    });
    expect(JSON.stringify(db.messages)).toBe(before); // preparing changes nothing
    expect(mockPrisma.crossModelMessage.deleteMany).not.toHaveBeenCalled();
  });

  it('an omitted mode is Auto, like a composer send', async () => {
    const res = await regenerate(A3b, OWNER, {});
    expect(registrations.get(res.json.data.streamToken).mode).toBe('auto');
  });

  it('the browser-agent mode is refused (its session path would persist a duplicate user turn)', async () => {
    expect((await regenerate(A3b, OWNER, { mode: 'browser_agent' })).status).toBe(400);
    expect(registrations.size).toBe(0);
  });

  it('refuses an older reply (409) and a user message (400)', async () => {
    expect((await regenerate(A3a)).status).toBe(409); // tied createdAt, lower id → not the newest
    expect((await regenerate(A2)).status).toBe(409);
    expect((await regenerate(U3)).status).toBe(400);
  });

  it('refuses a reply to a MACHINE wake (the preceding user row is a schedule firing)', async () => {
    db.messages.find((m) => m.id === U3)!.metadata = { origin: 'schedule' };
    expect((await regenerate(A3b)).status).toBe(400);
  });

  it('a message from another chat is 404', async () => {
    expect((await regenerate(id(99))).status).toBe(404);
  });

  it('refuses when a row it would replace carries a MACHINE origin (an automated note is not this turn\'s to delete)', async () => {
    db.messages.find((m) => m.id === A3a)!.metadata = { kind: 'control_note', origin: 'agent' };
    const before = chatIds();
    const res = await regenerate(A3b);
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/automated run/);
    expect(registrations.size).toBe(0);
    expect(chatIds()).toEqual(before);
    db.messages.find((m) => m.id === A3a)!.metadata = { origin: 'user' }; // an explicit human origin is fine
    expect((await regenerate(A3b)).status).toBe(200);
  });

  it('the LATEST reply itself carrying a machine origin is refused too', async () => {
    db.messages.find((m) => m.id === A3b)!.metadata = { origin: 'owner-inbox' };
    expect((await regenerate(A3b)).status).toBe(400);
    expect(registrations.size).toBe(0);
  });
});

describe('edit and resend — the caller\'s own human messages', () => {
  it('mints a token carrying the trimmed new text and the chat\'s newest row as the concurrency token', async () => {
    const res = await edit(U2, '  Add two days in Sintra  ');
    expect(res.status).toBe(200);
    const reg = registrations.get(res.json.data.streamToken);
    expect(reg.message).toBe('Add two days in Sintra');
    expect(reg.rerun).toEqual({ kind: 'edit', userMessageId: U2, expectLastMessageId: A3b, content: 'Add two days in Sintra' });
    expect(db.messages.find((m) => m.id === U2)!.content).toBe('Add a day in Sintra'); // unchanged until the run claims the chat
  });

  it('refuses an assistant row, a machine row, a teammate\'s message and an empty edit', async () => {
    expect((await edit(A1, 'x')).status).toBe(400);
    db.messages.find((m) => m.id === U3)!.metadata = { origin: 'agent' };
    expect((await edit(U3, 'x')).status).toBe(400);
    db.messages.find((m) => m.id === U1)!.metadata = { authorId: MEMBER };
    expect((await edit(U1, 'x')).status).toBe(403);
    expect((await edit(U2, '   ')).status).toBe(400);
  });
});

describe('unsupported chat kinds', () => {
  it('supervisor chats and coding sessions refuse every action; ghost chats refuse branching only', async () => {
    db.chats.get(CHAT).isProjectSupervisor = true;
    expect((await regenerate(A3b)).status).toBe(400);
    expect((await branch(A1)).status).toBe(400);
    db.chats.get(CHAT).isProjectSupervisor = false;
    db.coding.add(CHAT);
    expect((await edit(U3, 'x')).status).toBe(400);
    expect((await branch(A1)).status).toBe(400);
    db.coding.delete(CHAT);
    db.chats.get(CHAT).ghostMode = true;
    expect((await branch(A1)).status).toBe(409);
    expect((await regenerate(A3b)).status).toBe(200); // the run applies the ghost posture itself
  });
});

describe('the truncation (applied under the run claim) — exact boundaries', () => {
  const rerunFrom = async (res: { json: any }): Promise<ChatRerun> => registrations.get(res.json.data.streamToken).rerun;

  it('regenerate removes the whole turn after the question — both tied assistant rows — and nothing earlier', async () => {
    const rerun = await rerunFrom(await regenerate(A3b));
    const r = await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun });
    expect(r).toEqual({ ok: true, removed: 2, removedIds: [A3a, A3b] });
    expect(chatIds()).toEqual([U1, A1, U2, A2, U3]);
    expect(db.messages.find((m) => m.id === id(99))).toBeDefined(); // other chats untouched
  });

  it('edit replaces the kept row\'s text and removes exactly the rows strictly after it', async () => {
    const rerun = await rerunFrom(await edit(U2, 'Add two days in Sintra'));
    const r = await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun });
    expect(r.ok && r.removedIds).toEqual([A2, U3, A3a, A3b]);
    expect(chatIds()).toEqual([U1, A1, U2]);
    const kept = db.messages.find((m) => m.id === U2)!;
    expect(kept.content).toBe('Add two days in Sintra');
    expect(typeof kept.metadata.editedAt).toBe('string');
    expect(kept.metadata.attachments).toEqual([{ filename: 'map.png', type: 'image', uploadId: 'up-1' }]); // chips survive
  });

  it('rows TIED with the kept row\'s createdAt split by id: sorting before it → kept, sorting after it → removed', async () => {
    const PRE_TIE = id(0); // same ms as U3, lower id
    const POST_TIE = id(55); // same ms as U3, higher id
    db.messages.push({ id: PRE_TIE, chatId: CHAT, role: 'assistant', content: 'pre-tie', metadata: null, parts: null, createdAt: at(5) });
    db.messages.push({ id: POST_TIE, chatId: CHAT, role: 'assistant', content: 'post-tie', metadata: null, parts: null, createdAt: at(5) });
    const rerun = await rerunFrom(await edit(U3, 'Somewhere cheap?'));
    const r = await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun });
    expect(r.ok && [...r.removedIds].sort()).toEqual([A3a, A3b, POST_TIE].sort());
    expect(chatIds()).toEqual([U1, A1, U2, A2, U3, PRE_TIE]);
  });

  it('a double click cannot run two turns: the second token is STALE once the first applied — nothing changes', async () => {
    const res1 = await edit(U2, 'first click');
    const res2 = await edit(U2, 'first click');
    const first = await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun: await rerunFrom(res1) });
    expect(first.ok).toBe(true);
    const afterFirst = JSON.stringify(db.messages);
    expect(await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun: await rerunFrom(res2) })).toEqual({ ok: false, reason: 'stale' });
    expect(JSON.stringify(db.messages)).toBe(afterFirst);
    // …and still stale after the first run's answer lands (it never deletes newer history).
    db.messages.push({ id: id(50), chatId: CHAT, role: 'assistant', content: 'new answer', metadata: null, parts: null, createdAt: at(30) });
    const snapshot = JSON.stringify(db.messages);
    expect(await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun: await rerunFrom(res2) })).toEqual({ ok: false, reason: 'stale' });
    expect(JSON.stringify(db.messages)).toBe(snapshot);
  });

  it('a regenerate token is single-shot: once its reply is gone the next one is stale', async () => {
    const rerun = await rerunFrom(await regenerate(A3b));
    expect((await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun })).ok).toBe(true);
    expect(await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun })).toEqual({ ok: false, reason: 'stale' });
  });

  it('a kept row that vanished, or one in another chat, refuses', async () => {
    const rerun: ChatRerun = { kind: 'regenerate', userMessageId: id(99), expectLastMessageId: A3b };
    expect(await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun })).toEqual({ ok: false, reason: 'message_gone' });
    expect(await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun: { ...rerun, userMessageId: randomUUID() } })).toEqual({ ok: false, reason: 'message_gone' });
  });

  it('feedback rows survive unlinked, the chat\'s files stay, and ONE audit row is written (none on refusal)', async () => {
    const rerun = await rerunFrom(await regenerate(A3b));
    await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun });
    expect(db.feedback).toEqual([{ id: 'fb-1', messageId: null }]);
    expect(db.files).toHaveLength(1);
    expect(db.activity).toHaveLength(1);
    expect(db.activity[0]).toMatchObject({
      userId: OWNER, action: 'chat.message.regenerate', resource: 'platform',
      metadata: { chatId: CHAT, messageId: U3, removed: 2, removedIds: [A3a, A3b] },
    });
    await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun }); // stale now
    expect(db.activity).toHaveLength(1);
  });

  it('a rerun resets a PREVIOUS run\'s orphan-recovery stamp on the kept row (fresh budget for the new turn)', async () => {
    db.messages.find((m) => m.id === U3)!.metadata = { authorId: OWNER, recovery: { attempts: 2, escalatedAt: '2026-11-01T00:00:00Z' } };
    const rerun = await rerunFrom(await regenerate(A3b));
    await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun });
    expect(db.messages.find((m) => m.id === U3)!.metadata).toEqual({ authorId: OWNER });
  });

  it('an edit resets the stamp too, keeping the rest of the row\'s metadata', async () => {
    db.messages.find((m) => m.id === U2)!.metadata = { authorId: OWNER, recovery: { attempts: 3 } };
    const rerun = await rerunFrom(await edit(U2, 'Add two days in Sintra'));
    await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun });
    const meta = db.messages.find((m) => m.id === U2)!.metadata;
    expect(meta.recovery).toBeUndefined();
    expect(meta).toMatchObject({ authorId: OWNER, editedAt: expect.any(String) });
  });

  it('a rerun strips the branch-copy marker from the kept row (its own run recovers normally)', async () => {
    db.messages.find((m) => m.id === U3)!.metadata = { branchedFrom: { chatId: OTHER_CHAT, messageId: id(99) } };
    const rerun = await rerunFrom(await regenerate(A3b));
    await applyChatRerunTruncation({ chatId: CHAT, userId: OWNER, rerun });
    expect(db.messages.find((m) => m.id === U3)!.metadata).toEqual({});
  });

  it('the kept row\'s images are re-read from the chat\'s durable files for the re-run', async () => {
    const imgs = await loadRerunImageAttachments(CHAT, U2);
    expect(imgs).toEqual([{ type: 'image', filename: 'map.png', mimeType: 'image/png', base64: Buffer.from('PNGDATA').toString('base64') }]);
    expect(await loadRerunImageAttachments(OTHER_CHAT, U2)).toEqual([]); // chat-scoped
    expect(await loadRerunImageAttachments(CHAT, U3)).toEqual([]); // no chips
  });
});

describe('parseChatRerun — a registration\'s rerun is re-validated at consume time', () => {
  it('accepts the two shapes and rejects anything else', () => {
    expect(parseChatRerun({ kind: 'regenerate', userMessageId: U3, expectLastMessageId: A3b })).toEqual({ kind: 'regenerate', userMessageId: U3, expectLastMessageId: A3b });
    expect(parseChatRerun({ kind: 'edit', userMessageId: U3, expectLastMessageId: A3b, content: 'hi' })).toMatchObject({ kind: 'edit', content: 'hi' });
    expect(parseChatRerun({ kind: 'edit', userMessageId: U3, expectLastMessageId: A3b, content: '  ' })).toBeNull();
    expect(parseChatRerun({ kind: 'delete', userMessageId: U3, expectLastMessageId: A3b })).toBeNull();
    expect(parseChatRerun({ kind: 'regenerate', userMessageId: 'x', expectLastMessageId: A3b })).toBeNull();
    expect(parseChatRerun(null)).toBeNull();
    expect(parseChatRerun([1])).toBeNull();
  });
});

describe('branch from here', () => {
  it('copies the prefix up to AND including the message into a new chat owned by the caller, with fresh ids', async () => {
    const res = await branch(U2);
    expect(res.status).toBe(201);
    const { id: newId, title, messageCount, sourceChatId, branchedFromMessageId } = res.json.data;
    expect(newId).toMatch(UUID_RE);
    expect(newId).not.toBe(CHAT);
    expect({ title, messageCount, sourceChatId, branchedFromMessageId }).toEqual({ title: 'Lisbon trip (branch)', messageCount: 3, sourceChatId: CHAT, branchedFromMessageId: U2 });
    expect(db.chats.get(newId)).toMatchObject({ userId: OWNER, title: 'Lisbon trip (branch)', mode: 'auto', projectId: SPACE });
    const copies = ordered(db.messages.filter((m) => m.chatId === newId), [{ createdAt: 'asc' }, { id: 'asc' }]);
    expect(copies.map((m) => [m.role, m.content])).toEqual([
      ['user', 'Plan a trip to Lisbon'], ['assistant', 'Day 1: Alfama'], ['user', 'Add a day in Sintra'],
    ]);
    for (const c of copies) expect([U1, A1, U2]).not.toContain(c.id);
    expect(copies[1].parts).toEqual([{ type: 'text', text: 'Day 1: Alfama' }]);
    // The trailing copied USER row is marked: it never had a run, so the orphan sweeper leaves it alone.
    expect(copies[2].metadata).toMatchObject({ authorId: OWNER, branchedFrom: { chatId: CHAT, messageId: U2 } });
    expect(copies[0].metadata).toEqual({ authorId: OWNER });
  });

  it('is non-destructive: the source transcript is byte-identical afterwards', async () => {
    const before = JSON.stringify(db.messages.filter((m) => m.chatId === CHAT));
    await branch(A3b);
    expect(JSON.stringify(db.messages.filter((m) => m.chatId === CHAT))).toBe(before);
    expect(db.chats.get(CHAT).title).toBe('Lisbon trip');
  });

  it('keeps the original order across tied timestamps (fresh random ids cannot reorder the copy)', async () => {
    const res = await branch(A3b);
    const copies = ordered(db.messages.filter((m) => m.chatId === res.json.data.id), [{ createdAt: 'asc' }, { id: 'asc' }]);
    expect(copies.map((m) => m.content)).toEqual([
      'Plan a trip to Lisbon', 'Day 1: Alfama', 'Add a day in Sintra', 'Day 2: Sintra', 'Where should we eat?',
      'Try Taberna da Rua das Flores', 'Addendum: book ahead',
    ]);
    expect(copies[copies.length - 1].metadata).toBeNull(); // an assistant row is never marked
  });

  it('writes one audit row and pushes the sidebar hint for the new chat', async () => {
    const res = await branch(A1);
    expect(db.activity).toEqual([{ userId: OWNER, action: 'chat.branch', resource: 'platform', metadata: { chatId: res.json.data.id, sourceChatId: CHAT, messageId: A1, messages: 2 } }]);
    expect(mockPublish).toHaveBeenCalledWith(OWNER, { kind: 'chat.created', chatId: res.json.data.id });
  });

  it('a message of another chat is 404', async () => {
    expect((await branch(id(99))).status).toBe(404);
  });

  it('works while a turn is running (it only reads persisted rows)', async () => {
    mockIsChatBusy.mockResolvedValue(true);
    expect((await branch(A1)).status).toBe(201);
  });
});

describe('pure helpers', () => {
  it('branchTitle appends " (branch)" and keeps the result within the 200-char title limit', () => {
    expect(branchTitle('Trip')).toBe('Trip (branch)');
    expect(branchTitle('   ')).toBe('New chat (branch)');
    const long = branchTitle('x'.repeat(300));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith('… (branch)')).toBe(true);
  });

  it('strictlyIncreasingTimes nudges ties forward by 1 ms and never reorders', () => {
    const t = (ms: number) => new Date(ms);
    expect(strictlyIncreasingTimes([t(10), t(10), t(10), t(12), t(11)]).map((d) => d.getTime())).toEqual([10, 11, 12, 13, 14]);
  });
});
