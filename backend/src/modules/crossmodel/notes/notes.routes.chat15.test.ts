/**
 * CHAT-15 — the Notes routes over real HTTP (app.listen(0) + fetch, the SUP-2
 * idiom). The real router, zod schemas, validate middleware, controller and
 * service run; prisma is the in-memory fake (notes.testkit.ts) evaluating the
 * service's WHERE clauses.
 *
 * Pins:
 *  - CRUD: create (title defaults to the first line), get, list with search /
 *    folder / tag / pinned / archived filters and the facet lists, update
 *    (content vs metadata), delete (history and chat links go with it);
 *  - OWNER-ONLY: another user's note or chat is a 404 on every route;
 *  - CHILD accounts get 403 on every route (rejectChild) — and from the
 *    service itself;
 *  - REVISIONS: create is version 1; autosaves coalesce into one 'user'
 *    revision; a stale save is a 409 with the current note; restore makes a
 *    NEW revision; only the newest 50 are kept; undo of an assistant edit
 *    works only while it is the latest change;
 *  - ATTACH: attach / list / detach on the owner's chat, at most 5 notes per
 *    chat, archived notes cannot be attached and leave the chat list;
 *  - bounds and validation (title one line, body cap, nothing to update).
 */

import type { NotesDb } from './notes.testkit';

let mockDb: NotesDb;
jest.mock('../../../config/database', () => {
  const { makeNotesPrisma } = jest.requireActual('./notes.testkit');
  return { __esModule: true, default: makeNotesPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
// CHAT-14: who is an active member of which chat (the real service is covered by its own suite).
const mockMembers = new Map<string, 'participant' | 'viewer'>();
jest.mock('../shared-chats/chat-members.service', () => ({
  memberChatAccess: async (chatId: string, userId: string) => {
    const role = mockMembers.get(`${chatId}:${userId}`);
    return role ? { role } : null;
  },
}));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import { AppError } from '../../../middleware/app-error';
import router from './notes.routes';
import { ALICE, BOB, KID, emptyNotesDb, id, seedNotesDb } from './notes.testkit';
import { NOTE_LIMITS } from './note-limits';
import { listNotes, writeNoteContent } from './notes.service';

let server: Server;
let base: string;
let chats: ReturnType<typeof seedNotesDb>;

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req: any, res, next) => {
    const uid = req.header('x-test-user');
    if (!uid) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { id: uid, userId: uid, role: 'USER', isChild: uid === KID };
    next();
  });
  app.use('/api/crossmodel', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error', details: err.issues });
    console.error(err);
    return res.status(500).json({ error: 'Internal' });
  });
  return app;
}

async function call(method: string, path: string, user: string | null, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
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
  mockDb = emptyNotesDb();
  chats = seedNotesDb(mockDb);
  mockMembers.clear();
});

const create = async (body: Record<string, unknown>, user = ALICE) => {
  const r = await call('POST', '/notes', user, body);
  expect(r.status).toBe(201);
  return r.json.data;
};

describe('CRUD', () => {
  it('creates a note (version 1, a "create" revision) and reads it back', async () => {
    const note = await create({ title: 'Groceries', body: '- eggs\n- milk', folder: ' Home ', tags: ['#Food', 'food', 'weekly'] });
    expect(note).toMatchObject({ title: 'Groceries', body: '- eggs\n- milk', folder: 'Home', tags: ['food', 'weekly'], version: 1, pinned: false, archived: false, createdVia: 'user', attachedChats: [] });
    const got = await call('GET', `/notes/${note.id}`, ALICE);
    expect(got.status).toBe(200);
    expect(got.json.data.excerpt).toBe('eggs milk');
    expect(mockDb.noteRevision).toEqual([expect.objectContaining({ noteId: note.id, version: 1, source: 'create', summary: 'Created' })]);
  });

  it('defaults the title to the note\'s first line', async () => {
    const note = await create({ body: '## Ideas for the trip\nmore' });
    expect(note.title).toBe('Ideas for the trip');
    const blank = await create({});
    expect(blank.title).toBe('Untitled note');
  });

  it('lists with search, folder, tag, pinned and archived filters, pinned first, plus the facet lists', async () => {
    const a = await create({ title: 'Groceries', body: 'eggs', folder: 'Home', tags: ['food'] });
    const b = await create({ title: 'Trip', body: 'Book the FERRY', folder: 'Travel', pinned: true });
    const c = await create({ title: 'Old', body: 'archived thing' });
    await call('PUT', `/notes/${c.id}`, ALICE, { archived: true });
    const all = await call('GET', '/notes', ALICE);
    expect(all.json.data.notes.map((n: any) => n.id)).toEqual([b.id, a.id]);
    expect(all.json.data.folders).toEqual(['Home', 'Travel']);
    expect(all.json.data.tags).toEqual(['food']);
    expect(all.json.data.limits).toMatchObject({ bodyMax: NOTE_LIMITS.bodyMax, attachmentsPerChat: 5 });
    expect((await call('GET', '/notes?q=ferry', ALICE)).json.data.notes.map((n: any) => n.id)).toEqual([b.id]);
    expect((await call('GET', '/notes?folder=Home', ALICE)).json.data.notes.map((n: any) => n.id)).toEqual([a.id]);
    expect((await call('GET', '/notes?tag=food', ALICE)).json.data.notes.map((n: any) => n.id)).toEqual([a.id]);
    expect((await call('GET', '/notes?pinned=true', ALICE)).json.data.notes.map((n: any) => n.id)).toEqual([b.id]);
    expect((await call('GET', '/notes?archived=true', ALICE)).json.data.notes.map((n: any) => n.id)).toEqual([c.id]);
  });

  it('metadata changes do not make a revision; a content change does', async () => {
    const note = await create({ title: 'T', body: 'one' });
    const meta = await call('PUT', `/notes/${note.id}`, ALICE, { pinned: true, tags: ['x'], folder: 'F' });
    expect(meta.json.data).toMatchObject({ pinned: true, tags: ['x'], folder: 'F', version: 1 });
    expect(mockDb.noteRevision).toHaveLength(1);
    const content = await call('PUT', `/notes/${note.id}`, ALICE, { body: 'two', expectedVersion: 1 });
    expect(content.json.data).toMatchObject({ body: 'two', version: 2 });
    expect(mockDb.noteRevision.map((r) => [r.version, r.source])).toEqual([[1, 'create'], [2, 'user']]);
  });

  it('deletes a note with its history and its chat links', async () => {
    const note = await create({ title: 'T', body: 'x' });
    await call('POST', `/chats/${chats.aliceChat}/notes`, ALICE, { noteId: note.id });
    const del = await call('DELETE', `/notes/${note.id}`, ALICE);
    expect(del.status).toBe(200);
    expect(mockDb.note).toHaveLength(0);
    expect(mockDb.noteRevision).toHaveLength(0);
    expect(mockDb.noteChatAttachment).toHaveLength(0);
    expect((await call('GET', `/notes/${note.id}`, ALICE)).status).toBe(404);
  });

  it('validates: a multi-line title, an oversized body, an empty update, a bad id', async () => {
    expect((await call('POST', '/notes', ALICE, { title: 'a\nb' })).status).toBe(400);
    expect((await call('POST', '/notes', ALICE, { body: 'x'.repeat(NOTE_LIMITS.bodyMax + 1) })).status).toBe(400);
    const note = await create({ title: 'T', body: 'x' });
    expect((await call('PUT', `/notes/${note.id}`, ALICE, { expectedVersion: 1 })).status).toBe(400);
    expect((await call('GET', '/notes/not-a-uuid', ALICE)).status).toBe(400);
  });

  it('caps the notes one account may hold', async () => {
    for (let i = 0; i < NOTE_LIMITS.notesPerUser; i += 1) mockDb.note.push({ id: id('n'), userId: ALICE, title: `n${i}`, body: '', tags: [], pinned: false, archivedAt: null, version: 1, createdVia: 'user', createdAt: new Date(), updatedAt: new Date() });
    const r = await call('POST', '/notes', ALICE, { title: 'one more' });
    expect(r.status).toBe(409);
  });
});

describe('tenancy — owner-only, adults only', () => {
  it('another user\'s note is a 404 on every note route', async () => {
    const note = await create({ title: 'Private', body: 'secret' });
    await call('PUT', `/notes/${note.id}`, ALICE, { body: 'secret 2', expectedVersion: 1 });
    const rev = mockDb.noteRevision[0];
    const routes: Array<[string, string, unknown?]> = [
      ['GET', `/notes/${note.id}`],
      ['PUT', `/notes/${note.id}`, { title: 'mine now' }],
      ['DELETE', `/notes/${note.id}`],
      ['GET', `/notes/${note.id}/revisions`],
      ['GET', `/notes/${note.id}/revisions/${rev.id}`],
      ['POST', `/notes/${note.id}/revisions/${rev.id}/restore`, {}],
      ['POST', `/notes/${note.id}/undo`, { version: 2 }],
    ];
    for (const [m, p, b] of routes) expect([m, p, (await call(m, p, BOB, b)).status]).toEqual([m, p, 404]);
    expect((await call('GET', '/notes', BOB)).json.data.notes).toEqual([]);
    expect((await call('GET', '/notes?q=secret', BOB)).json.data.notes).toEqual([]);
    expect(mockDb.note[0]).toMatchObject({ title: 'Private', body: 'secret 2' });
  });

  it('a chat that is not yours is a 404 — and so is attaching someone else\'s note to your chat', async () => {
    const aliceNote = await create({ title: 'A', body: 'a' });
    expect((await call('GET', `/chats/${chats.bobChat}/notes`, ALICE)).status).toBe(404);
    expect((await call('POST', `/chats/${chats.bobChat}/notes`, ALICE, { noteId: aliceNote.id })).status).toBe(404);
    expect((await call('POST', `/chats/${chats.bobChat}/notes`, BOB, { noteId: aliceNote.id })).status).toBe(404);
    expect((await call('DELETE', `/chats/${chats.aliceChat}/notes/${aliceNote.id}`, BOB)).status).toBe(404);
    expect(mockDb.noteChatAttachment).toHaveLength(0);
  });

  it('a child account is refused on every route (rejectChild) and by the service itself', async () => {
    const note = await create({ title: 'T', body: 'x' });
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/notes'], ['POST', '/notes', { title: 'x' }], ['GET', `/notes/${note.id}`], ['PUT', `/notes/${note.id}`, { title: 'y' }],
      ['DELETE', `/notes/${note.id}`], ['GET', `/notes/${note.id}/revisions`], ['POST', `/notes/${note.id}/undo`, { version: 2 }],
      ['GET', `/chats/${chats.aliceChat}/notes`], ['POST', `/chats/${chats.aliceChat}/notes`, { noteId: note.id }], ['DELETE', `/chats/${chats.aliceChat}/notes/${note.id}`],
    ];
    for (const [m, p, b] of routes) {
      const r = await call(m, p, KID, b);
      expect([m, p, r.status, r.json?.code]).toEqual([m, p, 403, 'CHILD_ACCOUNT_FORBIDDEN']);
    }
    await expect(listNotes({ id: KID, isChild: true })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('401 without a session', async () => {
    expect((await call('GET', '/notes', null)).status).toBe(401);
  });
});

describe('revisions, conflicts, restore and undo', () => {
  it('autosaves coalesce into ONE user revision; the version holds, so the next autosave still matches', async () => {
    const note = await create({ title: 'T', body: 'a' });
    const s1 = await call('PUT', `/notes/${note.id}`, ALICE, { body: 'ab', expectedVersion: 1 });
    expect(s1.json.data.version).toBe(2);
    const s2 = await call('PUT', `/notes/${note.id}`, ALICE, { body: 'abc', expectedVersion: 2 });
    const s3 = await call('PUT', `/notes/${note.id}`, ALICE, { body: 'abcd', expectedVersion: 2 });
    expect([s2.json.data.version, s3.json.data.version]).toEqual([2, 2]);
    expect(mockDb.noteRevision.map((r) => [r.version, r.source, r.body])).toEqual([[1, 'create', 'a'], [2, 'user', 'abcd']]);
  });

  it('a user save after the coalescing window opens a new revision', async () => {
    const note = await create({ title: 'T', body: 'a' });
    await call('PUT', `/notes/${note.id}`, ALICE, { body: 'ab', expectedVersion: 1 });
    mockDb.noteRevision[1].createdAt = new Date(Date.now() - NOTE_LIMITS.coalesceMs - 1000);
    const later = await call('PUT', `/notes/${note.id}`, ALICE, { body: 'abc', expectedVersion: 2 });
    expect(later.json.data.version).toBe(3);
  });

  it('a stale save (the assistant edited meanwhile) is a 409 carrying the current note — nothing is overwritten', async () => {
    const note = await create({ title: 'T', body: 'mine' });
    const row = mockDb.note[0];
    await writeNoteContent(ALICE, { ...row } as any, { title: 'T', body: 'assistant text' }, { source: 'assistant', chatId: chats.aliceChat, summary: '1 change, +1 −1' }, 1);
    const stale = await call('PUT', `/notes/${note.id}`, ALICE, { body: 'mine, edited', expectedVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ code: 'note_conflict', current: { body: 'assistant text', version: 2 } });
    expect(mockDb.note[0].body).toBe('assistant text');
  });

  it('lists revisions newest first and returns one with the version before it (for the diff)', async () => {
    const note = await create({ title: 'T', body: 'v1' });
    await call('PUT', `/notes/${note.id}`, ALICE, { body: 'v2', expectedVersion: 1 });
    const list = await call('GET', `/notes/${note.id}/revisions`, ALICE);
    expect(list.json.data.current).toBe(2);
    expect(list.json.data.revisions.map((r: any) => [r.version, r.source])).toEqual([[2, 'user'], [1, 'create']]);
    const one = await call('GET', `/notes/${note.id}/revisions/${list.json.data.revisions[0].id}`, ALICE);
    expect(one.json.data).toMatchObject({ version: 2, body: 'v2', previous: { version: 1, body: 'v1' } });
  });

  it('restore writes a NEW revision (so the restore itself can be undone)', async () => {
    const note = await create({ title: 'T', body: 'v1' });
    await call('PUT', `/notes/${note.id}`, ALICE, { body: 'v2', title: 'T2', expectedVersion: 1 });
    const v1 = mockDb.noteRevision.find((r) => r.version === 1)!;
    const r = await call('POST', `/notes/${note.id}/revisions/${v1.id}/restore`, ALICE, { expectedVersion: 2 });
    expect(r.json.data).toMatchObject({ title: 'T', body: 'v1', version: 3 });
    expect(mockDb.noteRevision.find((x) => x.version === 3)).toMatchObject({ source: 'restore', summary: 'Restored version 1' });
    const stale = await call('POST', `/notes/${note.id}/revisions/${v1.id}/restore`, ALICE, { expectedVersion: 2 });
    expect(stale.status).toBe(200); // already reads that way — a no-op, not a conflict
  });

  it('keeps only the newest revisions', async () => {
    const note = await create({ title: 'T', body: '0' });
    let row = mockDb.note[0];
    for (let i = 1; i <= NOTE_LIMITS.revisionsKept + 5; i += 1) {
      row = await writeNoteContent(ALICE, { ...mockDb.note[0] } as any, { title: 'T', body: String(i) }, { source: 'assistant', chatId: null, summary: 'edit' }) as any;
    }
    expect(row.version).toBe(NOTE_LIMITS.revisionsKept + 6);
    const versions = mockDb.noteRevision.filter((r) => r.noteId === note.id).map((r) => r.version);
    expect(versions).toHaveLength(NOTE_LIMITS.revisionsKept);
    expect(Math.min(...versions)).toBe(7);
  });

  it('undo puts back the version before an assistant edit — only while it is still the latest change', async () => {
    const note = await create({ title: 'T', body: 'before' });
    await writeNoteContent(ALICE, { ...mockDb.note[0] } as any, { title: 'T', body: 'after' }, { source: 'assistant', chatId: chats.aliceChat, summary: '1 change, +1 −1' }, 1);
    const undone = await call('POST', `/notes/${note.id}/undo`, ALICE, { version: 2 });
    expect(undone.json.data).toMatchObject({ body: 'before', version: 3 });
    expect(mockDb.noteRevision.find((r) => r.version === 3)).toMatchObject({ source: 'restore' });
    // a second undo of the same edit: the note moved on
    expect((await call('POST', `/notes/${note.id}/undo`, ALICE, { version: 2 })).status).toBe(409);
    // undo of a revision that was not the assistant's
    expect((await call('POST', `/notes/${note.id}/undo`, ALICE, { version: 3 })).status).toBe(404);
  });
});

describe('shared chats (CHAT-14) — attached notes are read-only for members', () => {
  it('an active member lists and reads the chat\'s attached notes, without the owner\'s other chats', async () => {
    const n = await create({ title: 'Agenda', body: '1. Budget' });
    await call('POST', `/chats/${chats.aliceChat}/notes`, ALICE, { noteId: n.id });
    await call('POST', `/chats/${chats.ghostChat}/notes`, ALICE, { noteId: n.id });
    mockMembers.set(`${chats.aliceChat}:${BOB}`, 'participant');
    const list = await call('GET', `/chats/${chats.aliceChat}/notes`, BOB);
    expect(list.status).toBe(200);
    expect(list.json.data).toMatchObject({ role: 'reader', notes: [expect.objectContaining({ id: n.id, title: 'Agenda' })] });
    const one = await call('GET', `/chats/${chats.aliceChat}/notes/${n.id}`, BOB);
    expect(one.status).toBe(200);
    expect(one.json.data).toMatchObject({ title: 'Agenda', body: '1. Budget', attachedChats: [] });
    // the owner's view of the same note names its chats
    expect((await call('GET', `/chats/${chats.aliceChat}/notes/${n.id}`, ALICE)).json.data.attachedChats).toHaveLength(2);
  });

  it('a member can neither attach, detach nor reach the note itself', async () => {
    const n = await create({ title: 'Agenda', body: 'x' });
    await call('POST', `/chats/${chats.aliceChat}/notes`, ALICE, { noteId: n.id });
    mockMembers.set(`${chats.aliceChat}:${BOB}`, 'viewer');
    expect((await call('DELETE', `/chats/${chats.aliceChat}/notes/${n.id}`, BOB)).status).toBe(403);
    const bobNote = await create({ title: 'Bob', body: 'y' }, BOB);
    expect((await call('POST', `/chats/${chats.aliceChat}/notes`, BOB, { noteId: bobNote.id })).status).toBe(403);
    for (const [m, p, b] of [['GET', `/notes/${n.id}`], ['PUT', `/notes/${n.id}`, { body: 'mine' }], ['GET', `/notes/${n.id}/revisions`], ['POST', `/notes/${n.id}/undo`, { version: 2 }]] as Array<[string, string, unknown?]>) {
      expect([m, p, (await call(m, p, BOB, b)).status]).toEqual([m, p, 404]);
    }
    expect(mockDb.noteChatAttachment).toHaveLength(1);
    expect(mockDb.note.find((x) => x.id === n.id)?.body).toBe('x');
  });

  it('a stranger, or a note not attached to that chat, is a 404', async () => {
    const attached = await create({ title: 'A', body: 'a' });
    const other = await create({ title: 'B', body: 'b' });
    await call('POST', `/chats/${chats.aliceChat}/notes`, ALICE, { noteId: attached.id });
    expect((await call('GET', `/chats/${chats.aliceChat}/notes`, BOB)).status).toBe(404);
    expect((await call('GET', `/chats/${chats.aliceChat}/notes/${attached.id}`, BOB)).status).toBe(404);
    mockMembers.set(`${chats.aliceChat}:${BOB}`, 'viewer');
    expect((await call('GET', `/chats/${chats.aliceChat}/notes/${other.id}`, BOB)).status).toBe(404);
  });
});

describe('attach to chats', () => {
  it('attaches, lists and detaches on the owner\'s chat; the note itself stays', async () => {
    const n1 = await create({ title: 'One', body: '1' });
    const att = await call('POST', `/chats/${chats.aliceChat}/notes`, ALICE, { noteId: n1.id });
    expect(att.status).toBe(200);
    expect(att.json.data).toMatchObject({ role: 'owner', max: 5, notes: [expect.objectContaining({ id: n1.id, title: 'One' })] });
    // attaching twice is idempotent
    await call('POST', `/chats/${chats.aliceChat}/notes`, ALICE, { noteId: n1.id });
    expect(mockDb.noteChatAttachment).toHaveLength(1);
    expect((await call('GET', `/notes/${n1.id}`, ALICE)).json.data.attachedChats).toEqual([{ chatId: chats.aliceChat, title: 'Trip planning' }]);
    const det = await call('DELETE', `/chats/${chats.aliceChat}/notes/${n1.id}`, ALICE);
    expect(det.json.data.notes).toEqual([]);
    expect(mockDb.note).toHaveLength(1);
  });

  it('at most 5 notes per chat', async () => {
    for (let i = 0; i < 5; i += 1) {
      const n = await create({ title: `n${i}`, body: 'x' });
      expect((await call('POST', `/chats/${chats.aliceChat}/notes`, ALICE, { noteId: n.id })).status).toBe(200);
    }
    const sixth = await create({ title: 'six', body: 'x' });
    const r = await call('POST', `/chats/${chats.aliceChat}/notes`, ALICE, { noteId: sixth.id });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/at most 5 notes/);
  });

  it('an archived note cannot be attached, and archiving one takes it out of the chat\'s list', async () => {
    const n = await create({ title: 'A', body: 'x' });
    await call('POST', `/chats/${chats.aliceChat}/notes`, ALICE, { noteId: n.id });
    await call('PUT', `/notes/${n.id}`, ALICE, { archived: true });
    expect((await call('GET', `/chats/${chats.aliceChat}/notes`, ALICE)).json.data.notes).toEqual([]);
    const other = await create({ title: 'B', body: 'y' });
    await call('PUT', `/notes/${other.id}`, ALICE, { archived: true });
    expect((await call('POST', `/chats/${chats.ghostChat}/notes`, ALICE, { noteId: other.id })).status).toBe(409);
  });
});
