/**
 * CHAT-5 — the export / import ROUTES over real HTTP (app.listen(0) + fetch,
 * the route-posture.test.ts idiom; supertest is not a dependency). The real
 * router, validate middleware, multer, controller and service run; prisma, the
 * chat-access primitive, user-space filing and the sidebar push are mocked.
 *
 * Pins:
 *  - export is OWNER-only: a stranger's chat and a missing chat are 404, a
 *    project member's (read access, not owner) is 403 — the getChatById split —
 *    and in every refusal no transcript is read;
 *  - export serves Markdown / Digby JSON as an attachment download;
 *  - import creates NEW chats for the CALLER only (fresh ids; ids and owners in
 *    the file are ignored), filed in the caller's user space, in ONE transaction;
 *  - import refusals: no file / non-JSON 400, oversized 413, child account 403,
 *    a parallel import of the same user 409.
 */

const mockChatFindUnique = jest.fn();
const mockChatCreateMany = jest.fn();
const mockMessageFindMany = jest.fn();
const mockMessageCreateMany = jest.fn();
const mockActivityCreate = jest.fn();
const mockTransaction = jest.fn();
const mockPrisma: any = {
  crossModelChat: {
    findUnique: (...a: any[]) => mockChatFindUnique(...a),
    createMany: (...a: any[]) => mockChatCreateMany(...a),
  },
  crossModelMessage: {
    findMany: (...a: any[]) => mockMessageFindMany(...a),
    createMany: (...a: any[]) => mockMessageCreateMany(...a),
  },
  activity: { create: (...a: any[]) => mockActivityCreate(...a) },
  $transaction: (...a: any[]) => mockTransaction(...a),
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
const mockGetChatAccess = jest.fn();
jest.mock('../crossmodel.service', () => ({
  __esModule: true,
  default: { getChatAccess: (...a: any[]) => mockGetChatAccess(...a) },
}));
const mockEnsureUserSpace = jest.fn();
jest.mock('../../digby/platform/user-space.service', () => ({ ensureUserSpace: (...a: any[]) => mockEnsureUserSpace(...a) }));
const mockPublish = jest.fn();
jest.mock('../../digby/platform/chat-events', () => ({ publishChatListEvent: (...a: any[]) => mockPublish(...a) }));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './chat-transfer.routes';
import { importChatsForUser } from './chat-transfer.service';
import { CHAT_IMPORT_MAX_BYTES } from './chat-transfer.format';
import { AppError } from '../../../middleware/app-error';

const OWNER = 'aaaaaaaa-0000-4000-8000-000000000001';
const STRANGER = 'bbbbbbbb-0000-4000-8000-000000000002';
const CHAT_ID = 'cccccccc-0000-4000-8000-000000000003';
const SPACE_ID = 'dddddddd-0000-4000-8000-000000000004';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let server: Server;
let base: string;

function buildApp(): Express {
  const app = express();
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
  mockGetChatAccess.mockResolvedValue({ access: 'owner', exists: true });
  mockChatFindUnique.mockResolvedValue({
    title: 'Lisbon trip',
    createdAt: new Date('2026-11-01T09:00:00.000Z'),
    updatedAt: new Date('2026-11-02T09:00:00.000Z'),
  });
  mockMessageFindMany.mockResolvedValue([
    { role: 'user', content: 'Plan a trip', createdAt: new Date('2026-11-01T09:00:01.000Z'), metadata: null },
    { role: 'assistant', content: 'Day 1:\n\n```\nAlfama\n```', createdAt: new Date('2026-11-01T09:00:02.000Z'), metadata: { models: {} } },
  ]);
  mockChatCreateMany.mockImplementation(async (args: any) => ({ count: args.data.length }));
  mockMessageCreateMany.mockImplementation(async (args: any) => ({ count: args.data.length }));
  mockTransaction.mockImplementation(async (ops: Promise<unknown>[]) => Promise.all(ops));
  mockActivityCreate.mockResolvedValue({});
  mockEnsureUserSpace.mockResolvedValue({ id: SPACE_ID, repoProvider: null });
});

const get = (path: string, user: string | null = OWNER) =>
  fetch(`${base}${path}`, { headers: user ? { 'x-test-user': user } : {} });

/** fetch's Response.json() is typed unknown; the assertions read fields off it. */
const json = (res: { json(): Promise<unknown> }): Promise<any> => res.json();

const postFile = (bytes: string | Buffer, opts: { user?: string; child?: boolean; field?: string; filename?: string } = {}) => {
  const form = new FormData();
  form.append(opts.field ?? 'file', new Blob([bytes]), opts.filename ?? 'conversations.json');
  return fetch(`${base}/chats/import`, {
    method: 'POST',
    body: form,
    headers: { 'x-test-user': opts.user ?? OWNER, ...(opts.child ? { 'x-test-child': '1' } : {}) },
  });
};

// ── Export ────────────────────────────────────────────────────────────────────

describe('GET /chats/:id/export', () => {
  it('serves the owner a Markdown download (the default format)', async () => {
    const res = await get(`/chats/${CHAT_ID}/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/markdown; charset=utf-8/);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="lisbon-trip-\d{4}-\d{2}-\d{2}\.md"/);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const md = await res.text();
    expect(md).toContain('# Lisbon trip');
    expect(md).toContain('## User');
    expect(md).toContain('## Assistant');
    expect(md).toContain('```\nAlfama\n```');
    expect(mockGetChatAccess).toHaveBeenCalledWith(CHAT_ID, OWNER);
    expect(mockMessageFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { chatId: CHAT_ID } }));
    expect(mockActivityCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: OWNER, action: 'chat.export', metadata: { chatId: CHAT_ID, format: 'markdown' } }),
    });
  });

  it('serves the Digby JSON document with ?format=json', async () => {
    const res = await get(`/chats/${CHAT_ID}/export?format=json`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(res.headers.get('content-disposition')).toMatch(/\.json"/);
    const doc = await json(res);
    expect(doc).toMatchObject({ format: 'digby-chat', version: 1, chat: { title: 'Lisbon trip' } });
    expect(doc.chat.messages).toHaveLength(2);
    expect(JSON.stringify(doc)).not.toContain(CHAT_ID);
  });

  it("404s another user's chat without reading its transcript", async () => {
    mockGetChatAccess.mockResolvedValue({ access: 'none', exists: true });
    const res = await get(`/chats/${CHAT_ID}/export`, STRANGER);
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: 'Chat not found' });
    expect(mockGetChatAccess).toHaveBeenCalledWith(CHAT_ID, STRANGER);
    expect(mockChatFindUnique).not.toHaveBeenCalled();
    expect(mockMessageFindMany).not.toHaveBeenCalled();
  });

  it('404s a chat that does not exist', async () => {
    mockGetChatAccess.mockResolvedValue({ access: 'none', exists: false });
    const res = await get(`/chats/${CHAT_ID}/export`);
    expect(res.status).toBe(404);
    expect(mockMessageFindMany).not.toHaveBeenCalled();
  });

  it('403s a project member who can read but does not own the chat', async () => {
    for (const access of ['read', 'write'] as const) {
      mockGetChatAccess.mockResolvedValue({ access, exists: true });
      const res = await get(`/chats/${CHAT_ID}/export`, STRANGER);
      expect(res.status).toBe(403);
    }
    expect(mockMessageFindMany).not.toHaveBeenCalled();
  });

  it('400s a malformed chat id or an unknown format before any lookup', async () => {
    expect((await get('/chats/not-a-uuid/export')).status).toBe(400);
    expect((await get(`/chats/${CHAT_ID}/export?format=pdf`)).status).toBe(400);
    expect(mockGetChatAccess).not.toHaveBeenCalled();
  });
});

// ── Import ────────────────────────────────────────────────────────────────────

const chatGptFile = () => JSON.stringify([
  {
    id: CHAT_ID, // a real chat id in the file must never be reused
    conversation_id: CHAT_ID,
    title: 'From ChatGPT',
    create_time: 1_700_000_000,
    current_node: 'a',
    mapping: {
      u: { id: 'u', parent: null, children: ['a'], message: { id: 'u', author: { role: 'user' }, content: { content_type: 'text', parts: ['hi'] }, create_time: 1_700_000_001 } },
      a: { id: 'a', parent: 'u', children: [], message: { id: 'a', author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'text', parts: ['hello'] }, create_time: 1_700_000_002 } },
    },
  },
  { title: 'broken', mapping: 'nope' },
]);

describe('POST /chats/import', () => {
  it('creates new chats owned by the caller, with fresh ids, in one transaction', async () => {
    const res = await postFile(chatGptFile());
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ format: 'chatgpt', imported: 1, skipped: 1, messageCount: 2 });

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockEnsureUserSpace).toHaveBeenCalledWith(OWNER);
    const chatRows = mockChatCreateMany.mock.calls[0][0].data;
    expect(chatRows).toHaveLength(1);
    expect(chatRows[0]).toMatchObject({ userId: OWNER, title: 'From ChatGPT', mode: 'auto', projectId: SPACE_ID });
    expect(chatRows[0].id).toMatch(UUID_RE);
    expect(chatRows[0].id).not.toBe(CHAT_ID);
    expect(body.data.chats).toEqual([{ id: chatRows[0].id, title: 'From ChatGPT', messageCount: 2, truncatedMessages: 0 }]);

    const msgRows = mockMessageCreateMany.mock.calls[0][0].data;
    expect(msgRows.map((m: any) => [m.chatId, m.role, m.content])).toEqual([
      [chatRows[0].id, 'user', 'hi'],
      [chatRows[0].id, 'assistant', 'hello'],
    ]);
    // No id from the file reaches a message row either.
    for (const m of msgRows) expect(m).not.toHaveProperty('id');
    expect(msgRows[0].metadata).toEqual({ importedFrom: 'chatgpt' });
    expect(msgRows[0].createdAt.toISOString()).toBe('2023-11-14T22:13:21.000Z');

    expect(mockActivityCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: OWNER, action: 'chat.import', metadata: expect.objectContaining({ format: 'chatgpt', imported: 1 }) }),
    });
    expect(mockPublish).toHaveBeenCalledWith(OWNER, { kind: 'chat.created', chatId: chatRows[0].id });
  });

  it('ignores owner / id fields a Digby file smuggles in — the chat is the caller\'s', async () => {
    const hostile = JSON.stringify({
      format: 'digby-chat',
      version: 1,
      id: CHAT_ID,
      userId: STRANGER,
      chat: { id: CHAT_ID, userId: STRANGER, projectId: 'eeeeeeee-0000-4000-8000-000000000005', title: 'Round trip', messages: [{ id: 'm1', chatId: CHAT_ID, role: 'user', content: 'x' }] },
    });
    const res = await postFile(hostile, { user: OWNER });
    expect(res.status).toBe(201);
    const row = mockChatCreateMany.mock.calls[0][0].data[0];
    expect(row.userId).toBe(OWNER);
    expect(row.id).not.toBe(CHAT_ID);
    expect(row.projectId).toBe(SPACE_ID);
    expect(mockMessageCreateMany.mock.calls[0][0].data[0].chatId).toBe(row.id);
  });

  it('400s a non-JSON file with a clear message and writes nothing', async () => {
    const res = await postFile('this is not json', { filename: 'notes.txt' });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/not valid JSON/);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('400s an unrecognized JSON shape', async () => {
    const res = await postFile('{"hello":"world"}');
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/Unrecognized file/);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('400s a request without a file', async () => {
    const res = await fetch(`${base}/chats/import`, { method: 'POST', headers: { 'x-test-user': OWNER } });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/Attach a chat export file/);
  });

  it('400s a file sent under the wrong field name', async () => {
    const res = await postFile(chatGptFile(), { field: 'upload' });
    expect(res.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it(`413s a file over ${CHAT_IMPORT_MAX_BYTES / (1024 * 1024)} MB`, async () => {
    const res = await postFile(Buffer.alloc(CHAT_IMPORT_MAX_BYTES + 1, 0x20));
    expect(res.status).toBe(413);
    expect((await json(res)).error).toMatch(/too large.*25 MB/);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('403s a child account', async () => {
    const res = await postFile(chatGptFile(), { child: true });
    expect(res.status).toBe(403);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('refuses a parallel import of the same user (409) and frees the slot afterwards', async () => {
    let release!: () => void;
    mockTransaction.mockImplementationOnce((ops: Promise<unknown>[]) => new Promise((r) => { release = () => r(Promise.all(ops)); }));
    const first = importChatsForUser(OWNER, chatGptFile());
    await new Promise((r) => setImmediate(r));
    await expect(importChatsForUser(OWNER, chatGptFile())).rejects.toMatchObject({ statusCode: 409 });
    // Another user is not blocked.
    await expect(importChatsForUser(STRANGER, chatGptFile())).resolves.toMatchObject({ imported: 1 });
    release();
    await expect(first).resolves.toMatchObject({ imported: 1 });
    await expect(importChatsForUser(OWNER, chatGptFile())).resolves.toMatchObject({ imported: 1 });
  });
});
