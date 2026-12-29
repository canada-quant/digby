/**
 * Self-operation (lane F2, 2026-11-22) — the platform API's account / notes /
 * chat-transfer routes (platform-account.routes.ts), driven over real HTTP with
 * the REAL agent-token middleware (authenticatePlatform + requireScope), the
 * code-cli.routes.eng12 pattern. Pins, per route family:
 *   - auth: no token → 401; a token without the scope → 403 insufficient_scope;
 *   - scope split: account:read never writes, account:write / notes:write do;
 *   - gating: TIGHTEN-ONLY approval rules ('allow' is a 400, no PATCH/DELETE route),
 *     no note DELETE, no memory write, kids refused on every route (JWT and token);
 *   - provenance: an agent token's note is 'assistant' (create + content edit),
 *     a JWT's is 'user'; every mutation writes an Activity row naming the caller type;
 *   - owner-only + view: export runs the owner check in the service and the
 *     viewer's own (minimal) view; branch / people pass the service's denial through.
 */

import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/jwt', () => ({
  verifyAccessToken: jest.fn((t: string) => {
    if (t === 'jwt-owner') return { userId: 'u1', email: 'owner@example.com', role: 'USER' };
    if (t === 'jwt-admin') return { userId: 'adm', email: 'admin@example.com', role: 'ADMIN' };
    if (t === 'jwt-kid') return { userId: 'kid', email: 'kid@example.com', role: 'USER', isChild: true };
    const e = new Error('bad'); e.name = 'JsonWebTokenError'; throw e;
  }),
}));
jest.mock('../../auth/password-change-cutoff', () => ({ isRevokedByPasswordChange: jest.fn(async () => false) }));
jest.mock('../../../middleware/auth-signal', () => ({ buildInvalidTokenSample: jest.fn(), recordInvalidTokenSignal: jest.fn(), isDeadTokenShape: jest.fn(() => false) }));

const TOKENS: Record<string, { userId: string; scopes: string[] }> = {};
const USERS: Record<string, { id: string; email: string; role: string; isChild: boolean; parentId: string | null; isActive: boolean }> = {
  u1: { id: 'u1', email: 'owner@example.com', role: 'USER', isChild: false, parentId: null, isActive: true },
  kid: { id: 'kid', email: 'kid@example.com', role: 'USER', isChild: true, parentId: 'u1', isActive: true },
};
const mockActivity = jest.fn(async (_a: any) => ({}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    agentToken: {
      findUnique: jest.fn(async ({ where }: any) => {
        const hit = Object.entries(TOKENS).find(([raw]) => require('crypto').createHash('sha256').update(raw).digest('hex') === where.tokenHash);
        return hit ? { id: `tok-${hit[0]}`, userId: hit[1].userId, scopes: hit[1].scopes, revokedAt: null, expiresAt: null, lastUsedAt: new Date() } : null;
      }),
      update: jest.fn(async () => ({})),
    },
    user: { findUnique: jest.fn(async ({ where }: any) => USERS[where.id] ?? null) },
    activity: { create: (a: any) => mockActivity(a) },
  },
}));

// ── Service doubles (the routes load every service by dynamic import) ────────
const mockAccountTool = jest.fn();
jest.mock('./account-tools', () => ({ __esModule: true, executeAccountTool: (...a: any[]) => mockAccountTool(...a) }));
const mockSetupView = jest.fn();
jest.mock('./instance-setup.controller', () => ({ __esModule: true, buildInstanceSetupView: (...a: any[]) => mockSetupView(...a) }));
jest.mock('../../../utils/telemetry/telemetry', () => ({ __esModule: true, observabilityStatus: () => ({ otlp: { configured: false } }) }));

const prompts = { listPromptTemplates: jest.fn(), getPromptTemplate: jest.fn(), createPromptTemplate: jest.fn(), updatePromptTemplate: jest.fn(), deletePromptTemplate: jest.fn() };
jest.mock('../prompts/prompt-templates.service', () => ({ __esModule: true, ...jest.requireActual('../prompts/prompt-templates.service'), ...prompts }));

const notes = { listNotes: jest.fn(), getNote: jest.fn(), createNote: jest.fn(), updateNote: jest.fn(), ownNoteRow: jest.fn(), writeNoteContent: jest.fn(), defaultNoteTitle: (b: string) => b.slice(0, 10) || 'Untitled note' };
jest.mock('../notes/notes.service', () => ({ __esModule: true, ...notes }));

const rules = { listActionRules: jest.fn(), loadInstancePolicy: jest.fn(async () => ({})), categoryViews: jest.fn(() => [{ id: 'email_send' }]), createActionRule: jest.fn() };
jest.mock('../action-rules/action-rules.service', () => ({ __esModule: true, ...rules }));

const mockSkillsOff = { value: false };
jest.mock('../skills/skill-tool-names', () => ({ __esModule: true, skillsDisabled: () => mockSkillsOff.value, skillLibraryDisabled: () => false }));
const skills = { listUserSkills: jest.fn(async () => [{ id: 's1', name: 'release-notes' }]), getUserSkill: jest.fn(), createUserSkill: jest.fn(), updateUserSkill: jest.fn() };
jest.mock('../skills/user-skills.service', () => ({ __esModule: true, ...skills }));
jest.mock('../skills/skill-suggestions.service', () => ({ __esModule: true, countPendingSuggestions: jest.fn(async () => 2) }));
jest.mock('../skills/skill-library.service', () => ({ __esModule: true, listLibraryForUser: jest.fn(async () => ({ skills: [{ name: 'brainstorm' }] })) }));

const mockCatalog = jest.fn();
jest.mock('../connectors/connector-catalog', () => ({ __esModule: true, catalogForUser: (...a: any[]) => mockCatalog(...a) }));
const mockViewMode = jest.fn(async (_u: any) => 'minimal');
jest.mock('../view/view-mode', () => ({ __esModule: true, isAdminViewer: (u: any) => u?.role === 'ADMIN', resolveViewMode: (u: any) => mockViewMode(u) }));

const transfer = { loadChatForExport: jest.fn(), auditChatExport: jest.fn(async () => undefined), importChatsForUser: jest.fn() };
jest.mock('../chat-transfer/chat-transfer.service', () => ({ __esModule: true, ...transfer }));
const mockBranch = jest.fn();
jest.mock('../message-actions/message-actions.service', () => ({ __esModule: true, branchChatFromMessage: (...a: any[]) => mockBranch(...a) }));
const mockPeople = jest.fn();
jest.mock('../shared-chats/chat-members.service', () => ({ __esModule: true, listChatPeople: (...a: any[]) => mockPeople(...a) }));

import { authenticatePlatform } from '../../../middleware/agent-auth';
import platformAccountRoutes from './platform-account.routes';
import { AppError } from '../../../middleware/app-error';
import { ChatImportError } from '../chat-transfer/chat-transfer.format';

const CHAT = '11111111-1111-4111-8111-111111111111';
const MSG = '22222222-2222-4222-8222-222222222222';
const NOTE = '33333333-3333-4333-8333-333333333333';
const PROMPT = '44444444-4444-4444-8444-444444444444';

let server: Server;
let base: string;
beforeAll(async () => {
  const platform = express.Router();
  platform.use(authenticatePlatform as any);
  platform.use(platformAccountRoutes);
  const app = express();
  app.use(express.json({ limit: '75mb' }));
  app.use('/api/digby/platform', platform);
  // The global errorHandler's ZodError branch (middleware/error-handler.ts) — validate() hands it the error.
  app.use((err: any, _req: any, res: any, _next: any) => {
    if (err?.name === 'ZodError') { res.status(400).json({ error: 'Validation error' }); return; }
    res.status(500).json({ error: 'unhandled' });
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/digby/platform`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => {
  jest.clearAllMocks();
  mockSkillsOff.value = false;
  for (const k of Object.keys(TOKENS)) delete TOKENS[k];
  TOKENS.dgt_acct_read = { userId: 'u1', scopes: ['account:read'] };
  TOKENS.dgt_acct_write = { userId: 'u1', scopes: ['account:read', 'account:write'] };
  TOKENS.dgt_chats_only = { userId: 'u1', scopes: ['chats:read'] };
  TOKENS.dgt_chats_rw = { userId: 'u1', scopes: ['chats:read', 'chats:write'] };
  TOKENS.dgt_notes_read = { userId: 'u1', scopes: ['notes:read'] };
  TOKENS.dgt_notes_rw = { userId: 'u1', scopes: ['notes:read', 'notes:write'] };
  TOKENS.dgt_kid = { userId: 'kid', scopes: ['account:read', 'notes:read', 'chats:read'] };
});

const call = async (method: string, path: string, token?: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json: any = await res.json().catch(() => null);
  return { status: res.status, body: json };
};
const lastAudit = () => mockActivity.mock.calls.at(-1)?.[0]?.data;

describe('auth + scope (real agent-token middleware)', () => {
  it('401 with no token, 403 insufficient_scope with the wrong scope', async () => {
    expect((await call('GET', '/account')).status).toBe(401);
    const r = await call('GET', '/account', 'dgt_chats_only');
    expect(r).toEqual({ status: 403, body: { error: 'insufficient_scope', required: ['account:read'] } });
    expect(mockAccountTool).not.toHaveBeenCalled();
  });

  it('account:read never writes: POST /prompts and POST /approval-rules need account:write', async () => {
    expect((await call('POST', '/prompts', 'dgt_acct_read', { name: 'S', command: 'standup', body: 'x' })).body).toEqual({ error: 'insufficient_scope', required: ['account:write'] });
    expect((await call('POST', '/approval-rules', 'dgt_acct_read', { scope: 'category', match: 'email_send', decision: 'ask' })).status).toBe(403);
    expect(prompts.createPromptTemplate).not.toHaveBeenCalled();
    expect(rules.createActionRule).not.toHaveBeenCalled();
  });

  it('notes:read never writes; notes:* does not open account:* routes', async () => {
    expect((await call('POST', '/notes', 'dgt_notes_read', { body: 'x' })).status).toBe(403);
    expect((await call('GET', '/memory', 'dgt_notes_rw')).status).toBe(403);
  });

  it('a JWT passes every scope check (full access to its own account)', async () => {
    mockAccountTool.mockResolvedValueOnce(JSON.stringify({ facts: { city: 'Ottawa' }, count: 1 }));
    expect((await call('GET', '/memory', 'jwt-owner')).body).toEqual({ facts: { city: 'Ottawa' }, count: 1 });
  });

  it('kids are refused on every route — by token AND by JWT', async () => {
    for (const [m, p] of [['GET', '/account'], ['GET', '/notes'], ['GET', `/chats/${CHAT}/people`], ['GET', '/prompts']] as const) {
      const r = await call(m, p, 'dgt_kid');
      expect({ p, status: r.status, code: r.body?.code }).toEqual({ p, status: 403, code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
    // (the kid JWT row is not in USERS' agent-token path; the JWT carries isChild itself)
    expect((await call('GET', '/setup', 'jwt-kid')).status).toBe(403);
  });
});

describe('account reads (account:read)', () => {
  it('GET /account is the get_account_overview snapshot without the "this chat" section', async () => {
    mockAccountTool.mockResolvedValueOnce(JSON.stringify({ integrations: {}, notes: { count: 3 }, thisChat: { id: '' } }));
    const r = await call('GET', '/account', 'dgt_acct_read');
    expect(r).toEqual({ status: 200, body: { integrations: {}, notes: { count: 3 } } });
    expect(mockAccountTool.mock.calls[0][0]).toMatchObject({ userId: 'u1', sessionId: '' });
    expect(mockAccountTool.mock.calls[0][1]).toBe('get_account_overview');
  });

  it('GET /setup: the viewer projection; the observability status rides only for an admin', async () => {
    mockSetupView.mockResolvedValueOnce({ features: [], viewer: { admin: false } });
    expect((await call('GET', '/setup', 'dgt_acct_read')).body).toEqual({ features: [], viewer: { admin: false } });
    mockSetupView.mockResolvedValueOnce({ features: [], viewer: { admin: true } });
    expect((await call('GET', '/setup', 'jwt-admin')).body).toEqual({ features: [], viewer: { admin: true }, observability: { otlp: { configured: false } } });
  });

  it('GET /skills lists yours + the library + pending suggestions; 503 when skills are off', async () => {
    const r = await call('GET', '/skills', 'dgt_acct_read');
    expect(r.body).toEqual({ skills: [{ id: 's1', name: 'release-notes' }], library: { skills: [{ name: 'brainstorm' }] }, pendingSuggestions: 2 });
    skills.updateUserSkill.mockResolvedValueOnce({ id: PROMPT, name: 'release-notes', description: 'Updated', body: 'Run checks.' });
    const upd = await call('PATCH', `/skills/${PROMPT}`, 'dgt_acct_write', { description: 'Updated', body: 'Run checks.' });
    expect(upd.status).toBe(200);
    expect(skills.updateUserSkill).toHaveBeenCalledWith('u1', PROMPT, { name: undefined, description: 'Updated', body: 'Run checks.' });
    expect(lastAudit()).toMatchObject({ action: 'skill.update', metadata: { skillId: PROMPT, name: 'release-notes', via: 'agent_token' } });
    expect((await call('PATCH', `/skills/${PROMPT}`, 'dgt_acct_write', {})).status).toBe(400);
    expect((await call('PATCH', `/skills/${PROMPT}`, 'dgt_acct_read', { description: 'No write scope' })).status).toBe(403);
    mockSkillsOff.value = true;
    expect((await call('GET', '/skills', 'dgt_acct_read')).status).toBe(503);
    expect((await call('PATCH', `/skills/${PROMPT}`, 'dgt_acct_write', { description: 'Off' })).status).toBe(503);
  });

  it('GET /approval-rules returns rules + categories; GET /connectors passes the admin flag', async () => {
    rules.listActionRules.mockResolvedValueOnce([{ id: 'r1', scope: 'category', match: 'email_send', decision: 'ask' }]);
    expect((await call('GET', '/approval-rules', 'dgt_acct_read')).body).toEqual({ rules: [{ id: 'r1', scope: 'category', match: 'email_send', decision: 'ask' }], categories: [{ id: 'email_send' }] });
    mockCatalog.mockResolvedValueOnce({ entries: [] });
    expect((await call('GET', '/connectors', 'dgt_acct_read')).body).toEqual({ entries: [] });
    expect(mockCatalog).toHaveBeenCalledWith('u1', { admin: false });
  });
});

describe('saved prompts (account:write)', () => {
  it('create normalises the /command, audits the caller type, and 400s a bad command', async () => {
    prompts.createPromptTemplate.mockResolvedValueOnce({ id: PROMPT, name: 'Standup', command: 'standup', body: 'x' });
    const r = await call('POST', '/prompts', 'dgt_acct_write', { name: 'Standup', command: '/Standup', body: 'What did I do yesterday?' });
    expect(r.status).toBe(201);
    expect(prompts.createPromptTemplate).toHaveBeenCalledWith('u1', { name: 'Standup', command: 'standup', body: 'What did I do yesterday?' });
    expect(lastAudit()).toMatchObject({ userId: 'u1', action: 'prompt.create', resource: 'platform', metadata: { promptId: PROMPT, via: 'agent_token' } });
    expect((await call('POST', '/prompts', 'dgt_acct_write', { name: 'S', command: 'has space', body: 'x' })).status).toBe(400);
  });

  it('a duplicate command is the service 409, passed through', async () => {
    prompts.createPromptTemplate.mockRejectedValueOnce(new AppError(409, 'You already have a prompt with the command /standup. Pick another command.'));
    expect(await call('POST', '/prompts', 'dgt_acct_write', { name: 'S', command: 'standup', body: 'x' })).toEqual({ status: 409, body: { error: 'You already have a prompt with the command /standup. Pick another command.' } });
  });

  it('update / delete are owner-scoped in the service (a stranger id is its 404)', async () => {
    prompts.updatePromptTemplate.mockResolvedValueOnce({ id: PROMPT, name: 'S', command: 'standup', body: 'y' });
    expect((await call('PATCH', `/prompts/${PROMPT}`, 'dgt_acct_write', { body: 'y' })).status).toBe(200);
    expect(prompts.updatePromptTemplate).toHaveBeenCalledWith('u1', PROMPT, { body: 'y' });
    prompts.deletePromptTemplate.mockRejectedValueOnce(new AppError(404, 'Prompt not found'));
    expect((await call('DELETE', `/prompts/${PROMPT}`, 'dgt_acct_write')).status).toBe(404);
  });
});

describe('approval rules — TIGHTEN ONLY', () => {
  it("'ask' / 'handoff' create a rule; 'allow' is refused before the service", async () => {
    rules.createActionRule.mockResolvedValueOnce({ id: 'r9', scope: 'category', match: 'email_send', decision: 'ask' });
    expect((await call('POST', '/approval-rules', 'dgt_acct_write', { scope: 'category', match: 'email_send', decision: 'ask' })).status).toBe(201);
    expect(rules.createActionRule).toHaveBeenCalledWith('u1', { scope: 'category', match: 'email_send', decision: 'ask', note: null });
    expect(lastAudit()).toMatchObject({ action: 'approval_rule.create', metadata: { ruleId: 'r9', decision: 'ask', via: 'agent_token' } });
    const allow = await call('POST', '/approval-rules', 'dgt_acct_write', { scope: 'category', match: 'email_send', decision: 'allow' });
    expect(allow.status).toBe(400);
    expect(rules.createActionRule).toHaveBeenCalledTimes(1);
  });

  it('there is NO update or delete route (an agent never loosens its own guardrails)', async () => {
    expect((await call('PATCH', '/approval-rules/r9', 'dgt_acct_write', { decision: 'allow' })).status).toBe(404);
    expect((await call('DELETE', '/approval-rules/r9', 'dgt_acct_write')).status).toBe(404);
  });

  it('a memory WRITE is not a route either (read-only for every caller type)', async () => {
    expect((await call('PUT', '/memory', 'jwt-owner', { key: 'x', value: 'y' })).status).toBe(404);
    expect((await call('POST', '/memory', 'dgt_acct_write', { key: 'x', value: 'y' })).status).toBe(404);
  });
});

describe('notes (notes:read / notes:write)', () => {
  it("a token's note is created as 'assistant'; a JWT's as 'user'", async () => {
    notes.createNote.mockResolvedValue({ id: NOTE, title: 'T' });
    expect((await call('POST', '/notes', 'dgt_notes_rw', { title: 'T', body: 'hello' })).status).toBe(201);
    expect(notes.createNote.mock.calls[0][2]).toEqual({ createdVia: 'assistant' });
    expect(notes.createNote.mock.calls[0][0]).toEqual({ id: 'u1', isChild: false });
    expect((await call('POST', '/notes', 'jwt-owner', { body: 'hello' })).status).toBe(201);
    expect(notes.createNote.mock.calls[1][2]).toEqual({ createdVia: 'user' });
    expect(lastAudit()).toMatchObject({ action: 'note.create', metadata: { noteId: NOTE, via: 'jwt' } });
  });

  it("a token's CONTENT edit is an undoable 'assistant' revision; metadata rides updateNote", async () => {
    notes.ownNoteRow.mockResolvedValueOnce({ id: NOTE, title: 'Old', body: 'old', version: 3, archivedAt: null });
    notes.updateNote.mockResolvedValueOnce({ id: NOTE, pinned: true });
    const r = await call('PATCH', `/notes/${NOTE}`, 'dgt_notes_rw', { body: 'new', pinned: true, expectedVersion: 3 });
    expect(r.status).toBe(200);
    expect(notes.writeNoteContent).toHaveBeenCalledWith('u1', expect.objectContaining({ id: NOTE }), { title: 'Old', body: 'new' }, { source: 'assistant', summary: 'Edited via the platform API' }, 3);
    expect(notes.updateNote).toHaveBeenCalledWith({ id: 'u1', isChild: false }, NOTE, { pinned: true });
  });

  it('an archived note is not edited by a token (409); a JWT edit is the page path', async () => {
    notes.ownNoteRow.mockResolvedValueOnce({ id: NOTE, title: 'Old', body: 'old', version: 3, archivedAt: new Date() });
    expect((await call('PATCH', `/notes/${NOTE}`, 'dgt_notes_rw', { body: 'new' })).status).toBe(409);
    expect(notes.writeNoteContent).not.toHaveBeenCalled();
    notes.updateNote.mockResolvedValueOnce({ id: NOTE });
    await call('PATCH', `/notes/${NOTE}`, 'jwt-owner', { body: 'new' });
    expect(notes.updateNote).toHaveBeenCalledWith({ id: 'u1', isChild: false }, NOTE, { body: 'new' });
  });

  it('a lost content race is a 409 carrying the current note', async () => {
    notes.ownNoteRow.mockResolvedValueOnce({ id: NOTE, title: 'Old', body: 'old', version: 4, archivedAt: null });
    const conflict: any = new AppError(409, 'This note changed since you opened it.');
    conflict.current = { id: NOTE, version: 5 };
    notes.writeNoteContent.mockRejectedValueOnce(conflict);
    expect(await call('PATCH', `/notes/${NOTE}`, 'dgt_notes_rw', { body: 'x', expectedVersion: 4 })).toEqual({
      status: 409, body: { error: 'This note changed since you opened it.', code: 'note_conflict', current: { id: NOTE, version: 5 } },
    });
  });

  it('there is no DELETE /notes/:id (archive via PATCH is the reversible path)', async () => {
    expect((await call('DELETE', `/notes/${NOTE}`, 'dgt_notes_rw')).status).toBe(404);
  });
});

describe('chats: export / people / branch / import', () => {
  it("export runs the owner check in the service, in the VIEWER's own view, and answers JSON", async () => {
    transfer.loadChatForExport.mockResolvedValueOnce({ title: 'Trip', createdAt: new Date('2026-11-01T00:00:00Z'), updatedAt: new Date('2026-11-02T00:00:00Z'), messages: [{ role: 'user', content: 'hi', createdAt: new Date('2026-11-01T00:00:00Z'), metadata: null }] });
    const r = await call('GET', `/chats/${CHAT}/export?format=md`, 'dgt_chats_only');
    expect(r.status).toBe(200);
    expect(transfer.loadChatForExport).toHaveBeenCalledWith('u1', CHAT, { minimal: true });
    expect(r.body).toMatchObject({ chatId: CHAT, format: 'markdown', messageCount: 1 });
    expect(String(r.body.filename)).toMatch(/\.md$/);
    expect(String(r.body.content)).toContain('hi');
    expect(transfer.auditChatExport).toHaveBeenCalledWith('u1', CHAT, 'markdown');
    transfer.loadChatForExport.mockRejectedValueOnce(new AppError(403, 'Only the chat owner can export it'));
    expect((await call('GET', `/chats/${CHAT}/export`, 'dgt_chats_only')).status).toBe(403);
  });

  it('people is a read (chats:read); branch needs chats:write', async () => {
    mockPeople.mockResolvedValueOnce({ owner: { id: 'u1' }, members: [] });
    expect((await call('GET', `/chats/${CHAT}/people`, 'dgt_chats_only')).status).toBe(200);
    expect((await call('POST', `/chats/${CHAT}/branch`, 'dgt_chats_only', { messageId: MSG })).status).toBe(403);
    mockBranch.mockResolvedValueOnce({ id: 'new-chat', title: 'Trip (branch)', messageCount: 4, sourceChatId: CHAT, branchedFromMessageId: MSG });
    const r = await call('POST', `/chats/${CHAT}/branch`, 'dgt_chats_rw', { messageId: MSG });
    expect(r.status).toBe(201);
    expect(mockBranch).toHaveBeenCalledWith({ userId: 'u1', chatId: CHAT, messageId: MSG });
    expect(lastAudit()).toMatchObject({ action: 'chat.branch', metadata: { sourceChatId: CHAT, chatId: 'new-chat', via: 'agent_token' } });
  });

  it('import takes the export TEXT; a bad export is the service 400', async () => {
    transfer.importChatsForUser.mockResolvedValueOnce({ imported: 1, chats: [] });
    expect((await call('POST', '/chats/import', 'dgt_chats_rw', { content: '{"format":"digby.chat"}' })).status).toBe(201);
    expect(transfer.importChatsForUser).toHaveBeenCalledWith('u1', '{"format":"digby.chat"}');
    transfer.importChatsForUser.mockRejectedValueOnce(new ChatImportError('That file is not a chat export Digby can read.'));
    expect(await call('POST', '/chats/import', 'dgt_chats_rw', { content: 'nope' })).toEqual({ status: 400, body: { error: 'That file is not a chat export Digby can read.' } });
    expect((await call('POST', '/chats/import', 'dgt_chats_rw', { content: '   ' })).status).toBe(400);
  });
});
