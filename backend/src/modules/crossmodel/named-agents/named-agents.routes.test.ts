/**
 * SUP-2 — the named-agents ROUTES over real HTTP (app.listen(0) + fetch, the
 * assistants.routes.test.ts idiom). The real router, zod schemas, validate
 * middleware, controller, service, rule validation and memory store run;
 * prisma is an in-memory fake (named-agents.testkit.ts) that evaluates the
 * service's WHERE clauses; the cross-module operations (home chat, hand-off
 * delivery, run stop, schedule rows) are mocked at named-agent-ops.
 *
 * Pins:
 *  - the MODEL + CRUD VALIDATION: name / one-line description / emoji /
 *    colour / responsibilities / known tool groups; the 10-agent CAP (archived
 *    agents stop counting);
 *  - OWNER-ONLY: another user gets 404 on every agent route; a CHILD account
 *    gets 403 on every route (and from the service itself);
 *  - the ADMIN-ONLY MODEL (non-admin refused, field hidden, sovereign policy
 *    refusal surfaces);
 *  - TIGHTEN-ONLY RULES at write (allow / loosening text / duplicates / cap);
 *  - the HOME conversation (created with the agent, re-created when gone);
 *  - HAND-OFF into the home conversation (refused when paused / stopped);
 *  - PAUSE / RESUME / STOP (status, the run stop, the queue drop / nudge);
 *  - DELETE = ARCHIVE (history and memory kept, schedules cancelled);
 *  - SCHEDULES on the home conversation (cap, floor, scoping) and MEMORY
 *    (list / add / delete / share, secrets refused).
 */

import type { FakeDb } from './named-agents.testkit';

let mockDb: FakeDb;
jest.mock('../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('./named-agents.testkit');
  const { Prisma } = jest.requireActual('@prisma/client');
  return { __esModule: true, default: makeFakePrisma(() => mockDb, { dbNull: Prisma.DbNull }) };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));
const mockValidateLead: jest.Mock = jest.fn();
jest.mock('../../digby/chat-agent/chat-lead-model', () => ({
  validateChatLeadPick: (...a: unknown[]) => mockValidateLead(...a),
  listChatLeadOptions: jest.fn(async () => [{ spec: 'kimi-k3', name: 'Kimi K3', source: 'builtin', vision: false }]),
}));

const mockOps = {
  createAgentHomeChat: jest.fn(),
  deliverHandoff: jest.fn(),
  stopAgentChatRun: jest.fn(),
  dropQueuedMessages: jest.fn(),
  nudgeAgentQueue: jest.fn(),
  busyChatIds: jest.fn(),
  listAgentSchedules: jest.fn(),
  createAgentSchedule: jest.fn(),
  setAgentScheduleEnabled: jest.fn(),
  cancelAgentSchedule: jest.fn(),
  cancelAllAgentSchedules: jest.fn(),
  setAgentChatArchived: jest.fn(),
  shareFactToUserMemory: jest.fn(),
};
jest.mock('./named-agent-ops', () => {
  const actual = jest.requireActual('./named-agent-ops');
  return {
    ...actual,
    createAgentHomeChat: (...a: unknown[]) => mockOps.createAgentHomeChat(...a),
    deliverHandoff: (...a: unknown[]) => mockOps.deliverHandoff(...a),
    stopAgentChatRun: (...a: unknown[]) => mockOps.stopAgentChatRun(...a),
    dropQueuedMessages: (...a: unknown[]) => mockOps.dropQueuedMessages(...a),
    nudgeAgentQueue: (...a: unknown[]) => mockOps.nudgeAgentQueue(...a),
    busyChatIds: (...a: unknown[]) => mockOps.busyChatIds(...a),
    listAgentSchedules: (...a: unknown[]) => mockOps.listAgentSchedules(...a),
    createAgentSchedule: (...a: unknown[]) => mockOps.createAgentSchedule(...a),
    setAgentScheduleEnabled: (...a: unknown[]) => mockOps.setAgentScheduleEnabled(...a),
    cancelAgentSchedule: (...a: unknown[]) => mockOps.cancelAgentSchedule(...a),
    cancelAllAgentSchedules: (...a: unknown[]) => mockOps.cancelAllAgentSchedules(...a),
    setAgentChatArchived: (...a: unknown[]) => mockOps.setAgentChatArchived(...a),
    shareFactToUserMemory: (...a: unknown[]) => mockOps.shareFactToUserMemory(...a),
  };
});

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './named-agents.routes';
import { AppError } from '../../../middleware/app-error';
import { emptyDb } from './named-agents.testkit';
import { NAMED_AGENT_LIMITS } from './named-agent-limits';
import { getNamedAgent } from './named-agents.service';
import { homeChatTitle } from './named-agent-ops';

const ALICE = 'a11ce000-0000-4000-8000-000000000001';
const BOB = 'b0b00000-0000-4000-8000-000000000002';
const KID = 'c1d00000-0000-4000-8000-000000000006';
const ADMIN = 'ad300000-0000-4000-8000-000000000008';
const MISSING = 'ffffffff-0000-4000-8000-00000000ffff';

const ROLES: Record<string, { role: string; isChild?: boolean }> = {
  [ALICE]: { role: 'USER' }, [BOB]: { role: 'USER' }, [KID]: { role: 'USER', isChild: true }, [ADMIN]: { role: 'ADMIN' },
};

function seed(): FakeDb {
  const db = emptyDb();
  for (const [id, r] of Object.entries(ROLES)) {
    db.user.push({ id, email: `${id.slice(0, 4)}@x.test`, role: r.role, isChild: !!r.isChild, isActive: true, deletedAt: null });
  }
  return db;
}

let server: Server;
let base: string;

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: any, res, next) => {
    const id = req.header('x-test-user');
    if (!id) return res.status(401).json({ error: 'Unauthorized' });
    const r = ROLES[id] ?? { role: 'USER' };
    req.user = { id, userId: id, email: `${id}@x.test`, role: r.role, isChild: !!r.isChild };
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
  mockOps.createAgentHomeChat.mockImplementation(async (ownerId: string, agent: { id: string; name: string; emoji?: string | null }) => {
    const id = `cha70000-0000-4000-8000-${String(mockDb.crossModelChat.length + 1).padStart(12, '0')}`;
    // Titled like the real op: the derived title, pinned.
    mockDb.crossModelChat.push({ id, userId: ownerId, title: homeChatTitle(agent), titlePinned: true, namedAgentId: agent.id, archivedAt: null, ghostMode: false });
    return id;
  });
  mockOps.deliverHandoff.mockResolvedValue({ delivery: 'started' });
  mockOps.stopAgentChatRun.mockResolvedValue(true);
  mockOps.dropQueuedMessages.mockResolvedValue(2);
  mockOps.busyChatIds.mockResolvedValue(new Set());
  mockOps.listAgentSchedules.mockImplementation(async (chatId: string) =>
    mockDb.chatSchedule.filter((s) => s.sessionId === chatId).map((s) => ({ id: s.id, prompt: s.prompt, kind: s.kind, intervalSec: s.intervalSec, nextRunAt: s.nextRunAt, enabled: s.enabled, lastFiredAt: null, lastStatus: null, runsCount: 0 })));
  mockOps.createAgentSchedule.mockImplementation(async (o: any) => {
    const row = { id: `5c4e0000-0000-4000-8000-${String(mockDb.chatSchedule.length + 1).padStart(12, '0')}`, sessionId: o.chatId, userId: o.ownerId, prompt: o.prompt, kind: o.kind, intervalSec: o.intervalSec, enabled: true, nextRunAt: new Date(Date.now() + o.intervalSec * 1000) };
    mockDb.chatSchedule.push(row);
    return { ...row, lastFiredAt: null, lastStatus: null, runsCount: 0 };
  });
  mockOps.setAgentScheduleEnabled.mockImplementation(async (o: any) => {
    const s = mockDb.chatSchedule.find((x) => x.id === o.scheduleId)!;
    s.enabled = o.enabled;
    return { ...s, lastFiredAt: null, lastStatus: null, runsCount: 0 };
  });
  mockOps.cancelAgentSchedule.mockImplementation(async (o: any) => { mockDb.chatSchedule.find((x) => x.id === o.scheduleId)!.enabled = false; });
  mockOps.cancelAllAgentSchedules.mockImplementation(async (_o: string, chatId: string) => {
    const rows = mockDb.chatSchedule.filter((s) => s.sessionId === chatId && s.enabled);
    for (const s of rows) s.enabled = false;
    return rows.length;
  });
  mockOps.setAgentChatArchived.mockImplementation(async (_o: string, chatId: string, archived: boolean) => {
    mockDb.crossModelChat.find((c) => c.id === chatId)!.archivedAt = archived ? new Date() : null;
  });
  mockOps.shareFactToUserMemory.mockResolvedValue({ ok: true });
});

const json = (res: { json(): Promise<unknown> }): Promise<any> => res.json();
const req = (method: string, path: string, user: string | null, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

async function createAgent(user = ALICE, body: Record<string, unknown> = {}): Promise<any> {
  const res = await req('POST', '/named-agents', user, { name: 'Inbox triage', description: 'Sorts my inbox every morning', instructions: 'Label and summarise new email.', ...body });
  expect(res.status).toBe(201);
  return (await json(res)).data;
}

// ── The model, CRUD and validation ───────────────────────────────────────────

describe('named agents — model, CRUD and validation', () => {
  it('creates an agent with its home conversation, then reads, lists and edits it', async () => {
    const a = await createAgent(ALICE, { emoji: '📬', color: 'teal', toolGroups: ['web', 'connector_google'], readsUserMemory: false });
    expect(a).toMatchObject({ name: 'Inbox triage', description: 'Sorts my inbox every morning', emoji: '📬', color: 'teal', status: 'active', toolGroups: ['web', 'connector_google'], readsUserMemory: false, instructions: 'Label and summarise new email.', approvalRules: [], schedules: [], memoryCount: 0 });
    expect(a.model).toBeUndefined(); // admin-only field: absent for a non-admin
    expect(mockOps.createAgentHomeChat).toHaveBeenCalledWith(ALICE, expect.objectContaining({ id: a.id, name: 'Inbox triage' }));
    expect(a.homeChatId).toBe(mockDb.crossModelChat[0].id);
    expect(mockDb.crossModelChat[0].namedAgentId).toBe(a.id);

    const list = (await json(await req('GET', '/named-agents', ALICE))).data;
    expect(list.limit).toBe(NAMED_AGENT_LIMITS.maxPerUser);
    expect(list.agents.map((x: any) => x.id)).toEqual([a.id]);

    const edited = (await json(await req('PATCH', `/named-agents/${a.id}`, ALICE, { name: 'Inbox sorter', toolGroups: null, instructions: 'New duties.' }))).data;
    expect(edited).toMatchObject({ name: 'Inbox sorter', toolGroups: null, instructions: 'New duties.' });
    expect(mockDb.crossModelChat[0].title).toBe('📬 Inbox sorter'); // the home conversation follows the rename
    expect(mockDb.activity.map((r) => r.action)).toEqual(['agent.created', 'agent.updated']);
  });

  it('a rename retitles the home conversation only while it carries the derived title; a title set by hand stays', async () => {
    const a = await createAgent(ALICE, { emoji: '📬' });
    const home = mockDb.crossModelChat.find((c) => c.id === a.homeChatId)!;
    expect(home.title).toBe('📬 Inbox triage');
    // A new emoji is a rename too.
    await req('PATCH', `/named-agents/${a.id}`, ALICE, { emoji: '📨' });
    expect(home.title).toBe('📨 Inbox triage');
    // An edit that is not a rename leaves titles alone.
    await req('PATCH', `/named-agents/${a.id}`, ALICE, { instructions: 'Only label.' });
    expect(home.title).toBe('📨 Inbox triage');
    // The owner renames the conversation by hand: later agent renames never overwrite it.
    home.title = 'My mail desk';
    await req('PATCH', `/named-agents/${a.id}`, ALICE, { name: 'Inbox sorter' });
    expect(home.title).toBe('My mail desk');
    expect(home.titlePinned).toBe(true);
    // Another agent's chat with the same derived title is never touched.
    const other = await createAgent(ALICE, { name: 'Inbox sorter', emoji: '📨' });
    const otherHome = mockDb.crossModelChat.find((c) => c.id === other.homeChatId)!;
    await req('PATCH', `/named-agents/${a.id}`, ALICE, { name: 'Inbox triage' });
    expect(otherHome.title).toBe('📨 Inbox sorter');
    expect(home.title).toBe('My mail desk');
  });

  it('gives a fresh agent a colour when none is picked', async () => {
    const a = await createAgent();
    expect(['blue', 'green', 'coral', 'violet', 'amber', 'teal', 'pink', 'olive']).toContain(a.color);
  });

  it('refuses bad fields with the field-level reason (400)', async () => {
    const bad = [
      { name: '' },
      { name: 'x'.repeat(NAMED_AGENT_LIMITS.nameMax + 1) },
      { name: 'Two\nlines' },
      { name: 'Ok', description: 'x'.repeat(NAMED_AGENT_LIMITS.descriptionMax + 1) },
      { name: 'Ok', description: 'one\ntwo' },
      { name: 'Ok', instructions: 'x'.repeat(NAMED_AGENT_LIMITS.instructionsMax + 1) },
      { name: 'Ok', toolGroups: ['teleport'] },
      { name: 'Ok', color: 'chartreuse' },
      { name: 'Ok', emoji: 'x'.repeat(30) },
    ];
    for (const body of bad) {
      const res = await req('POST', '/named-agents', ALICE, body);
      expect(res.status).toBe(400);
    }
    expect(mockDb.namedAgent).toHaveLength(0);
    expect((await req('PATCH', `/named-agents/${MISSING}`, ALICE, {})).status).toBe(400); // nothing to update
  });

  it('caps live agents per user at NAMED_AGENT_LIMITS.maxPerUser — archived agents stop counting', async () => {
    for (let i = 0; i < NAMED_AGENT_LIMITS.maxPerUser; i += 1) await createAgent(ALICE, { name: `Agent ${i}` });
    const over = await req('POST', '/named-agents', ALICE, { name: 'One too many' });
    expect(over.status).toBe(400);
    expect((await json(over)).error).toMatch(/up to 10 agents/);
    // Another user is unaffected.
    await createAgent(BOB, { name: 'Bob agent' });
    // Deleting (archiving) one frees a slot.
    const first = mockDb.namedAgent.find((a) => a.ownerId === ALICE)!;
    expect((await req('DELETE', `/named-agents/${first.id}`, ALICE)).status).toBe(200);
    await createAgent(ALICE, { name: 'Replacement' });
  });

  it('the model is ADMIN-only: a non-admin is refused, an admin pick must pass the instance policy (sovereign)', async () => {
    const refused = await req('POST', '/named-agents', ALICE, { name: 'Picky', model: 'kimi-k3' });
    expect(refused.status).toBe(403);
    const sovereign = await req('POST', '/named-agents', ADMIN, { name: 'Picky', model: 'gpt-6' });
    expect(sovereign.status).toBe(400);
    expect((await json(sovereign)).error).toMatch(/sovereign/);
    const ok = (await json(await req('POST', '/named-agents', ADMIN, { name: 'Picky', model: 'lab:llama-70b' }))).data;
    expect(ok.model).toBe('lab:llama-70b');
    expect(mockDb.namedAgent.find((a) => a.id === ok.id)).toMatchObject({ model: 'lab:llama-70b', modelSetById: ADMIN });
    // A non-admin edit can neither see nor clear it.
    const mine = await createAgent(ALICE);
    expect((await req('PATCH', `/named-agents/${mine.id}`, ALICE, { model: 'kimi-k3' })).status).toBe(403);
  });
});

// ── Tenancy: owner-only, kids refused ────────────────────────────────────────

describe('named agents — owner-only and child accounts', () => {
  it('another user gets 404 on every agent route (no existence leak)', async () => {
    const a = await createAgent(ALICE);
    const s = (await json(await req('POST', `/named-agents/${a.id}/schedules`, ALICE, { prompt: 'Check mail', kind: 'recurring', intervalMinutes: 60 }))).data;
    const m = (await json(await req('POST', `/named-agents/${a.id}/memories`, ALICE, { key: 'tone', value: 'brief' }))).data.memories[0];
    const routes: Array<[string, string, unknown?]> = [
      ['GET', `/named-agents/${a.id}`],
      ['PATCH', `/named-agents/${a.id}`, { name: 'Mine now' }],
      ['DELETE', `/named-agents/${a.id}`],
      ['POST', `/named-agents/${a.id}/handoff`, { task: 'Do my bidding' }],
      ['POST', `/named-agents/${a.id}/pause`],
      ['POST', `/named-agents/${a.id}/resume`],
      ['POST', `/named-agents/${a.id}/stop`],
      ['POST', `/named-agents/${a.id}/schedules`, { prompt: 'x', kind: 'once', intervalMinutes: 20 }],
      ['PATCH', `/named-agents/${a.id}/schedules/${s.id}`, { enabled: false }],
      ['DELETE', `/named-agents/${a.id}/schedules/${s.id}`],
      ['GET', `/named-agents/${a.id}/memories`],
      ['POST', `/named-agents/${a.id}/memories`, { key: 'k', value: 'v' }],
      ['DELETE', `/named-agents/${a.id}/memories/${m.id}`],
      ['POST', `/named-agents/${a.id}/memories/${m.id}/share`],
      ['GET', `/named-agents/activity?agentId=${a.id}`],
    ];
    for (const [method, path, body] of routes) {
      const res = await req(method, path, BOB, body);
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
    expect((await json(await req('GET', '/named-agents', BOB))).data.agents).toEqual([]);
    expect(mockDb.namedAgent[0]).toMatchObject({ name: 'Inbox triage', status: 'active', archivedAt: null });
    expect(mockOps.deliverHandoff).not.toHaveBeenCalled();
  });

  it('a Digby Kids account is refused on every route, and the service refuses a child row even without the route fence', async () => {
    const a = await createAgent(ALICE);
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/named-agents'], ['GET', '/named-agents/meta'], ['GET', '/named-agents/activity'],
      ['POST', '/named-agents', { name: 'Kid agent' }], ['GET', `/named-agents/${a.id}`], ['PATCH', `/named-agents/${a.id}`, { name: 'x' }],
      ['DELETE', `/named-agents/${a.id}`], ['POST', `/named-agents/${a.id}/handoff`, { task: 'x' }], ['POST', `/named-agents/${a.id}/pause`],
      ['POST', `/named-agents/${a.id}/resume`], ['POST', `/named-agents/${a.id}/stop`], ['GET', `/named-agents/${a.id}/memories`],
    ];
    for (const [method, path, body] of routes) {
      const res = await req(method, path, KID, body);
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
    await expect(getNamedAgent({ id: KID }, a.id)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('a guest (no token) never reaches a handler', async () => {
    expect((await req('GET', '/named-agents', null)).status).toBe(401);
  });
});

// ── Rules: tighten-only at write ─────────────────────────────────────────────

describe('named agents — approval rules are tighten-only', () => {
  it('stores ask / hand-off rules and refuses allow, loosening text, duplicates and the cap', async () => {
    const a = await createAgent(ALICE, { approvalRules: [
      { scope: 'category', match: 'email_send', decision: 'ask' },
      { scope: 'tool', match: 'slack_post_message', decision: 'handoff', note: 'I post myself' },
      { scope: 'custom', match: 'ask before emailing anyone outside acme.com', decision: 'ask' },
    ] });
    expect(a.approvalRules.map((r: any) => [r.scope, r.match, r.decision])).toEqual([
      ['category', 'email_send', 'ask'], ['tool', 'slack_post_message', 'handoff'], ['custom', 'ask before emailing anyone outside acme.com', 'ask'],
    ]);
    expect(a.approvalRules.every((r: any) => typeof r.id === 'string' && r.id)).toBe(true);
    const cases: Array<[unknown, RegExp]> = [
      [[{ scope: 'category', match: 'email_send', decision: 'allow' }], /only make this agent more careful/],
      [[{ scope: 'custom', match: "don't ask me before sending email", decision: 'ask' }], /ask less/],
      [[{ scope: 'category', match: 'teleport', decision: 'ask' }], /Unknown action category/],
      [[{ scope: 'tool', match: 'not_a_tool', decision: 'ask' }], /not an action Digby asks about/],
      [[{ scope: 'category', match: 'email_send', decision: 'ask' }, { scope: 'category', match: 'email_send', decision: 'handoff' }], /two rules/],
      [Array.from({ length: NAMED_AGENT_LIMITS.rulesMax + 1 }, (_, i) => ({ scope: 'custom', match: `ask before posting to #c${i}`, decision: 'ask' })), /.+/],
    ];
    for (const [approvalRules, why] of cases) {
      const res = await req('PATCH', `/named-agents/${a.id}`, ALICE, { approvalRules });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await json(res))).toMatch(why);
    }
    expect(mockDb.namedAgent[0].approvalRules).toHaveLength(3);
  });
});

// ── Running work ─────────────────────────────────────────────────────────────

describe('named agents — hand-off, pause, resume, stop, delete', () => {
  it('a hand-off is delivered into the home conversation as the owner\'s message (202)', async () => {
    const a = await createAgent();
    const res = await req('POST', `/named-agents/${a.id}/handoff`, ALICE, { task: '  Summarise yesterday\'s invoices  ' });
    expect(res.status).toBe(202);
    expect((await json(res)).data).toEqual({ chatId: a.homeChatId, delivery: 'started' });
    expect(mockOps.deliverHandoff).toHaveBeenCalledWith({ ownerId: ALICE, chatId: a.homeChatId, task: 'Summarise yesterday\'s invoices' });
    expect(mockDb.namedAgent[0].lastHandoffAt).toBeInstanceOf(Date);
    expect(mockDb.activity.some((r) => r.action === 'agent.handoff' && r.metadata.agentId === a.id && r.metadata.delivery === 'started')).toBe(true);
    // No task text in the audit row (content stays in the transcript only).
    expect(JSON.stringify(mockDb.activity)).not.toContain('invoices');
  });

  it('re-creates the home conversation when it was deleted', async () => {
    const a = await createAgent();
    mockDb.crossModelChat = [];
    mockDb.namedAgent[0].homeChatId = null; // the FK SET NULL
    const res = await req('POST', `/named-agents/${a.id}/handoff`, ALICE, { task: 'Hello again' });
    expect(res.status).toBe(202);
    const { chatId } = (await json(res)).data;
    expect(chatId).toBe(mockDb.crossModelChat[0].id);
    expect(mockDb.namedAgent[0].homeChatId).toBe(chatId);
  });

  it('pause: hand-offs are refused (409) and the run gate holds; resume nudges the queue; stop cancels the run and drops the queue', async () => {
    const a = await createAgent();
    const paused = (await json(await req('POST', `/named-agents/${a.id}/pause`, ALICE))).data;
    expect(paused).toMatchObject({ status: 'paused' });
    expect(paused.statusNote).toMatch(/finishes/);
    expect(mockOps.stopAgentChatRun).not.toHaveBeenCalled(); // in-flight runs finish
    const refused = await req('POST', `/named-agents/${a.id}/handoff`, ALICE, { task: 'Do it anyway' });
    expect(refused.status).toBe(409);
    expect((await json(refused)).error).toMatch(/paused\. Resume it/);
    expect(mockOps.deliverHandoff).not.toHaveBeenCalled();

    const resumed = (await json(await req('POST', `/named-agents/${a.id}/resume`, ALICE))).data;
    expect(resumed.status).toBe('active');
    expect(mockOps.nudgeAgentQueue).toHaveBeenCalledWith(a.homeChatId, ALICE);

    const stopped = (await json(await req('POST', `/named-agents/${a.id}/stop`, ALICE))).data;
    expect(stopped).toMatchObject({ status: 'stopped', stopped: { runsCancelled: 1, queuedDropped: 2 } });
    expect(mockOps.stopAgentChatRun).toHaveBeenCalledWith(a.homeChatId);
    expect(mockOps.dropQueuedMessages).toHaveBeenCalledWith(a.homeChatId, ALICE);
    expect((await req('POST', `/named-agents/${a.id}/handoff`, ALICE, { task: 'x' })).status).toBe(409);
    expect(mockDb.activity.map((r) => r.action)).toEqual(['agent.created', 'agent.paused', 'agent.resumed', 'agent.stopped']);
  });

  it('delete archives: the agent leaves the list, its schedules are cancelled, its conversation archived, its memory kept', async () => {
    const a = await createAgent();
    await req('POST', `/named-agents/${a.id}/schedules`, ALICE, { prompt: 'Morning sweep', kind: 'recurring', intervalMinutes: 1440 });
    await req('POST', `/named-agents/${a.id}/memories`, ALICE, { key: 'boss', value: 'Dana' });
    const res = await req('DELETE', `/named-agents/${a.id}`, ALICE);
    expect(res.status).toBe(200);
    expect((await json(res)).data).toEqual({ archived: true });
    expect(mockDb.namedAgent[0]).toMatchObject({ status: 'stopped' });
    expect(mockDb.namedAgent[0].archivedAt).toBeInstanceOf(Date);
    expect(mockDb.chatSchedule.every((s) => s.enabled === false)).toBe(true);
    expect(mockDb.crossModelChat[0].archivedAt).toBeInstanceOf(Date);
    expect(mockDb.crossModelChat).toHaveLength(1); // history kept
    expect(mockDb.namedAgentMemory).toHaveLength(1); // memory kept
    expect(mockOps.stopAgentChatRun).toHaveBeenCalledWith(a.homeChatId);
    expect((await json(await req('GET', '/named-agents', ALICE))).data.agents).toEqual([]);
    expect((await req('GET', `/named-agents/${a.id}`, ALICE)).status).toBe(404);
  });

  it('the list carries live signals: schedules, the next run, a run in progress, approvals waiting', async () => {
    const a = await createAgent();
    await req('POST', `/named-agents/${a.id}/schedules`, ALICE, { prompt: 'Sweep', kind: 'recurring', intervalMinutes: 60 });
    mockDb.pendingConfirmation.push({ id: 'cf_1', chatId: a.homeChatId, userId: ALICE, tool: 'gmail_send_email', summary: 'Send', status: 'pending', createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) });
    mockDb.ownerQuestion.push({ id: 'oq_1', chatId: a.homeChatId, userId: ALICE, question: 'Which folder?', status: 'open', createdAt: new Date() });
    mockOps.busyChatIds.mockResolvedValue(new Set([a.homeChatId]));
    const card = (await json(await req('GET', '/named-agents', ALICE))).data.agents[0];
    expect(card).toMatchObject({ scheduleCount: 1, running: true, waitingCount: 2 });
    expect(card.nextRunAt).toEqual(expect.any(String));
  });
});

// ── Schedules ────────────────────────────────────────────────────────────────

describe('named agents — schedules on the home conversation', () => {
  it('adds, pauses and removes schedules on the agent\'s own chat; caps and floors apply', async () => {
    const a = await createAgent();
    const s = (await json(await req('POST', `/named-agents/${a.id}/schedules`, ALICE, { prompt: 'Triage the inbox', kind: 'recurring', intervalMinutes: 60 }))).data;
    expect(mockOps.createAgentSchedule).toHaveBeenCalledWith({ ownerId: ALICE, chatId: a.homeChatId, prompt: 'Triage the inbox', kind: 'recurring', intervalSec: 3600 });
    expect((await req('POST', `/named-agents/${a.id}/schedules`, ALICE, { prompt: 'x', kind: 'recurring', intervalMinutes: 5 })).status).toBe(400); // 15-minute floor
    const detail = (await json(await req('GET', `/named-agents/${a.id}`, ALICE))).data;
    expect(detail.schedules.map((x: any) => x.id)).toEqual([s.id]);
    expect((await json(await req('PATCH', `/named-agents/${a.id}/schedules/${s.id}`, ALICE, { enabled: false }))).data.enabled).toBe(false);
    expect((await json(await req('DELETE', `/named-agents/${a.id}/schedules/${s.id}`, ALICE))).data).toEqual({ removed: true });
    for (let i = 0; i < NAMED_AGENT_LIMITS.schedulesMax; i += 1) {
      expect((await req('POST', `/named-agents/${a.id}/schedules`, ALICE, { prompt: `Job ${i}`, kind: 'recurring', intervalMinutes: 60 + i })).status).toBe(201);
    }
    expect((await req('POST', `/named-agents/${a.id}/schedules`, ALICE, { prompt: 'One more', kind: 'recurring', intervalMinutes: 90 })).status).toBe(400);
  });

  it('a schedule of ANOTHER agent (or a plain chat) is a 404 through this agent', async () => {
    const a = await createAgent(ALICE, { name: 'A' });
    const b = await createAgent(ALICE, { name: 'B' });
    const sb = (await json(await req('POST', `/named-agents/${b.id}/schedules`, ALICE, { prompt: 'B job', kind: 'once', intervalMinutes: 30 }))).data;
    expect((await req('PATCH', `/named-agents/${a.id}/schedules/${sb.id}`, ALICE, { enabled: false })).status).toBe(404);
    expect((await req('DELETE', `/named-agents/${a.id}/schedules/${sb.id}`, ALICE)).status).toBe(404);
  });
});

// ── Memory ───────────────────────────────────────────────────────────────────

describe('named agents — memory (its own scope)', () => {
  it('lists, adds, overwrites, deletes and shares facts; refuses secrets', async () => {
    const a = await createAgent();
    let list = (await json(await req('POST', `/named-agents/${a.id}/memories`, ALICE, { key: 'tone', value: 'brief' }))).data;
    expect(list.memories).toEqual([expect.objectContaining({ key: 'tone', value: 'brief', source: 'user', sharedAt: null })]);
    list = (await json(await req('POST', `/named-agents/${a.id}/memories`, ALICE, { key: 'tone', value: 'very brief' }))).data;
    expect(list.memories).toHaveLength(1);
    expect(list.memories[0].value).toBe('very brief');
    const secret = await req('POST', `/named-agents/${a.id}/memories`, ALICE, { key: 'gh', value: 'ghp_' + 'a'.repeat(36) });
    expect(secret.status).toBe(400);
    expect((await json(secret)).error).toMatch(/password, key or token/);
    const memId = list.memories[0].id;
    expect((await json(await req('POST', `/named-agents/${a.id}/memories/${memId}/share`, ALICE))).data).toEqual({ shared: true });
    expect(mockOps.shareFactToUserMemory).toHaveBeenCalledWith(ALICE, 'tone', 'very brief');
    expect(mockDb.namedAgentMemory[0].sharedAt).toBeInstanceOf(Date);
    expect((await json(await req('DELETE', `/named-agents/${a.id}/memories/${memId}`, ALICE))).data).toEqual({ deleted: true });
    expect((await json(await req('GET', `/named-agents/${a.id}/memories`, ALICE))).data).toEqual({ memories: [], limit: NAMED_AGENT_LIMITS.memoryMax });
    expect((await req('DELETE', `/named-agents/${a.id}/memories/${memId}`, ALICE)).status).toBe(404);
  });

  it('one agent\'s memory is not another agent\'s', async () => {
    const a = await createAgent(ALICE, { name: 'A' });
    const b = await createAgent(ALICE, { name: 'B' });
    await req('POST', `/named-agents/${a.id}/memories`, ALICE, { key: 'client', value: 'Acme' });
    expect((await json(await req('GET', `/named-agents/${b.id}/memories`, ALICE))).data.memories).toEqual([]);
    const aMem = mockDb.namedAgentMemory[0].id;
    expect((await req('DELETE', `/named-agents/${b.id}/memories/${aMem}`, ALICE)).status).toBe(404);
  });
});

// ── Meta ─────────────────────────────────────────────────────────────────────

describe('named agents — form metadata', () => {
  it('carries the bounds, tool groups, colours and tighten-only rule vocabulary; models only for an admin', async () => {
    const m = (await json(await req('GET', '/named-agents/meta', ALICE))).data;
    expect(m.limits.maxPerUser).toBe(10);
    expect(m.toolGroups.map((g: any) => g.id)).toContain('web');
    expect(m.colors).toHaveLength(8);
    expect(m.ruleCategories.every((c: any) => !c.decisions.includes('allow'))).toBe(true);
    expect(m.isAdmin).toBe(false);
    expect(m.models).toBeUndefined();
    const am = (await json(await req('GET', '/named-agents/meta', ADMIN))).data;
    expect(am.models).toEqual([expect.objectContaining({ spec: 'kimi-k3' })]);
  });
});
