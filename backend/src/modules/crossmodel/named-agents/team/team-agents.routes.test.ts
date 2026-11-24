/**
 * SUP-6 — team agents over real HTTP (the named-agents.routes.test.ts idiom:
 * app.listen(0) + fetch; the real router, zod schemas, validate, controllers,
 * services, team-access and org-access run; prisma is the in-memory fake that
 * evaluates the real WHERE clauses; cross-module ops are mocked).
 *
 * Pins:
 *  - THE ACCESS MATRIX: owner, manager, collaborator, org member without a
 *    grant, an org-default collaborator, an org admin, a non-member, another
 *    org's user, a Digby Kids account and a removed member — on EVERY route.
 *    No access is a 404 (never a 403), so an id in a URL never leaks; access
 *    without the capability is a 403; kids get 403 from rejectChild.
 *  - cross-tenant: org B's people never see or use org A's agent, and the
 *    list never carries it;
 *  - publish / unpublish (owner; an org admin may unpublish), never to a
 *    personal org or an org the owner is not in, never with a ghost home;
 *  - access is evaluated at READ time: removing someone from the org, a role
 *    change, unpublishing, archiving and the owner leaving all cut access at
 *    once; the owner leaving auto-unpublishes and the managers get a notice;
 *  - manager bounds: tools only narrow, rules only tighten, never the owner's
 *    memory switch; only the owner grants managers (with the acknowledgement)
 *    and lends their own account (with the warning);
 *  - members can only be people of the agent's org (no roster oracle);
 *  - the learnings lifecycle via the API (proposed → approve / edit-approve /
 *    reject; collaborators see the approved ones and their own);
 *  - analytics scoping (a collaborator sees only their own numbers);
 *  - a member's hand-off lands in THEIR own thread, as their message.
 */

import type { FakeDb } from '../named-agents.testkit';

let mockDb: FakeDb;
jest.mock('../../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('../named-agents.testkit');
  const { Prisma } = jest.requireActual('@prisma/client');
  return { __esModule: true, default: makeFakePrisma(() => mockDb, { dbNull: Prisma.DbNull }) };
});
jest.mock('../../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('../../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));
jest.mock('../../org/audit-log', () => ({ recordAuthzRefusal: jest.fn(async () => undefined), recordAuditEvent: jest.fn(async () => undefined) }));
// The REAL SCIM router runs against the same in-memory store (org lifecycle
// block below); only the bearer check is stubbed — a live token for TEAM.
jest.mock('../../org/scim-auth', () => {
  const actual = jest.requireActual('../../org/scim-auth');
  const { TEAM: org } = jest.requireActual('./team.fixture');
  return {
    ...actual,
    authenticateScim: (req: any, _res: any, next: any) => {
      req.scim = { tokenId: 'scim-test-token', organizationId: org, scopes: ['users:read', 'users:write', 'groups:read', 'groups:write'] };
      next();
    },
    requireScimScope: () => (_req: any, _res: any, next: any) => next(),
  };
});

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
};
jest.mock('../named-agent-ops', () => {
  const actual = jest.requireActual('../named-agent-ops');
  const pass = (k: keyof typeof mockOps) => (...a: unknown[]) => (mockOps[k] as jest.Mock)(...a);
  return {
    ...actual,
    createAgentHomeChat: pass('createAgentHomeChat'), deliverHandoff: pass('deliverHandoff'), stopAgentChatRun: pass('stopAgentChatRun'),
    dropQueuedMessages: pass('dropQueuedMessages'), nudgeAgentQueue: pass('nudgeAgentQueue'), busyChatIds: pass('busyChatIds'),
    listAgentSchedules: pass('listAgentSchedules'), createAgentSchedule: pass('createAgentSchedule'), setAgentScheduleEnabled: pass('setAgentScheduleEnabled'),
    cancelAgentSchedule: pass('cancelAgentSchedule'), cancelAllAgentSchedules: pass('cancelAllAgentSchedules'), setAgentChatArchived: pass('setAgentChatArchived'),
    // retitleAgentChats is the real one: it runs against the fake DB.
  };
});
// The SUP-3 / SUP-5 owner-only surfaces: their services are real (owner gate first); their deep reads are stubbed.
jest.mock('../proactive/proactive-sources', () => ({ ...jest.requireActual('../proactive/proactive-sources'), sourceAvailability: jest.fn(async () => ({ mail: [], calendar: [], documents: [] })) }));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from '../named-agents.routes';
import { scimRoutes } from '../../org/scim.routes';
import { AppError } from '../../../../middleware/app-error';
import { loadNamedAgentForRun } from '../named-agent-runtime';
import { homeChatTitle } from '../named-agent-ops';
import {
  ADA, AGENT, CARL, DEE, HOME, KIM, MIA, NATE, OLIVIA, OTHER, OTTO, PERSONAL, REX, TEAM, USER_ROWS, ZAGENT, ZARA, ZHOME, seedTeamWorld, threadFor,
} from './team.fixture';

let server: Server;
let base: string;

function buildApp(): Express {
  const app = express();
  // Mounted before the signed-in-user stand-in, like the open SCIM section in app.ts.
  app.use('/scim/v2', scimRoutes);
  app.use(express.json({ limit: '1mb' }));
  app.use((req: any, res, next) => {
    const id = req.header('x-test-user');
    if (!id) return res.status(401).json({ error: 'Unauthorized' });
    const r = USER_ROWS[id] ?? { role: 'USER' };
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
  mockDb = seedTeamWorld();
  mockOps.createAgentHomeChat.mockImplementation(async (userId: string, agent: { id: string; name: string; emoji?: string | null }) => {
    const id = `c4a7e000-0000-4000-8000-${String(mockDb.crossModelChat.length + 500).padStart(12, '0')}`;
    // Titled like the real op: the derived title, pinned.
    mockDb.crossModelChat.push({ id, userId, title: homeChatTitle(agent), titlePinned: true, namedAgentId: agent.id, archivedAt: null, ghostMode: false });
    return id;
  });
  mockOps.deliverHandoff.mockResolvedValue({ delivery: 'started' });
  mockOps.stopAgentChatRun.mockResolvedValue(false);
  mockOps.dropQueuedMessages.mockResolvedValue(0);
  mockOps.busyChatIds.mockResolvedValue(new Set());
  mockOps.listAgentSchedules.mockImplementation(async (chatId: string) =>
    mockDb.chatSchedule.filter((s) => s.sessionId === chatId).map((s) => ({ id: s.id, prompt: s.prompt, kind: s.kind, intervalSec: s.intervalSec, nextRunAt: s.nextRunAt, enabled: s.enabled, lastFiredAt: null, lastStatus: null, runsCount: 0 })));
  mockOps.createAgentSchedule.mockImplementation(async (o: any) => {
    const row = { id: `5c4e0000-0000-4000-8000-${String(mockDb.chatSchedule.length + 1).padStart(12, '0')}`, sessionId: o.chatId, userId: o.ownerId, prompt: o.prompt, kind: o.kind, intervalSec: o.intervalSec, enabled: true, nextRunAt: new Date(Date.now() + o.intervalSec * 1000) };
    mockDb.chatSchedule.push(row);
    return { ...row, lastFiredAt: null, lastStatus: null, runsCount: 0 };
  });
  mockOps.setAgentChatArchived.mockImplementation(async (_o: string, chatId: string, archived: boolean) => {
    const c = mockDb.crossModelChat.find((x) => x.id === chatId);
    if (c) c.archivedAt = archived ? new Date() : null;
  });
  mockOps.cancelAllAgentSchedules.mockResolvedValue(0);
  // REX was removed from the team: his grant is still there, his membership is not.
  mockDb.membership = mockDb.membership.filter((m) => m.userId !== REX);
});

const json = (res: { json(): Promise<unknown> }): Promise<any> => res.json();
const req = (method: string, path: string, user: string | null, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

// ── The access matrix ────────────────────────────────────────────────────────

type Who = 'owner' | 'manager' | 'collab' | 'nogrant' | 'admin' | 'outsider' | 'otherorg' | 'kid' | 'removed';
const WHO: Record<Who, string> = { owner: OLIVIA, manager: MIA, collab: CARL, nogrant: NATE, admin: ADA, outsider: OTTO, otherorg: ZARA, kid: KIM, removed: REX };
const NONE = { nogrant: 404, outsider: 404, otherorg: 404, kid: 403, removed: 404 } as const;
const SID = '5c4e0000-0000-4000-8000-0000000000aa';
const LID = '1ea70000-0000-4000-8000-0000000000aa';

/** [method, path, body, expected status by persona] — the non-destructive routes (state is re-seeded per persona). */
const MATRIX: Array<[string, string, unknown, Record<Who, number>]> = [
  ['GET', `/named-agents/${AGENT}`, undefined, { owner: 200, manager: 200, collab: 200, admin: 200, ...NONE }],
  ['PATCH', `/named-agents/${AGENT}`, { description: 'Keeps Acme on track' }, { owner: 200, manager: 200, collab: 403, admin: 403, ...NONE }],
  ['POST', `/named-agents/${AGENT}/handoff`, { task: 'Summarise the tracker' }, { owner: 202, manager: 202, collab: 202, admin: 403, ...NONE }],
  ['POST', `/named-agents/${AGENT}/thread`, undefined, { owner: 200, manager: 200, collab: 200, admin: 403, ...NONE }],
  ['POST', `/named-agents/${AGENT}/pause`, undefined, { owner: 200, manager: 200, collab: 403, admin: 403, ...NONE }],
  ['POST', `/named-agents/${AGENT}/resume`, undefined, { owner: 200, manager: 200, collab: 403, admin: 403, ...NONE }],
  ['POST', `/named-agents/${AGENT}/stop`, undefined, { owner: 200, manager: 200, collab: 403, admin: 403, ...NONE }],
  ['POST', `/named-agents/${AGENT}/schedules`, { prompt: 'Weekly digest', kind: 'recurring', intervalMinutes: 1440 }, { owner: 201, manager: 201, collab: 403, admin: 403, ...NONE }],
  ['PATCH', `/named-agents/${AGENT}/schedules/${SID}`, { enabled: false }, { owner: 404, manager: 404, collab: 403, admin: 403, ...NONE }],
  ['GET', `/named-agents/${AGENT}/memories`, undefined, { owner: 200, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['POST', `/named-agents/${AGENT}/memories`, { key: 'k', value: 'v' }, { owner: 201, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['DELETE', `/named-agents/${AGENT}/schedules/${SID}`, undefined, { owner: 404, manager: 404, collab: 403, admin: 403, ...NONE }],
  ['DELETE', `/named-agents/${AGENT}/memories/0e300000-0000-4000-8000-000000000001`, undefined, { owner: 404, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['POST', `/named-agents/${AGENT}/memories/0e300000-0000-4000-8000-000000000001/share`, undefined, { owner: 404, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['PATCH', `/named-agents/${AGENT}/memories/0e300000-0000-4000-8000-000000000001`, { channelShareable: true }, { owner: 404, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['GET', `/named-agents/${AGENT}/channels`, undefined, { owner: 200, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['POST', `/named-agents/${AGENT}/channels`, { provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L' }, { owner: 400, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['PATCH', `/named-agents/${AGENT}/channels/b1`, { mode: 'mentions' }, { owner: 200, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['DELETE', `/named-agents/${AGENT}/channels/b1`, undefined, { owner: 200, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['GET', `/named-agents/${AGENT}/proactive`, undefined, { owner: 200, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['PUT', `/named-agents/${AGENT}/proactive`, { cadenceHours: 4 }, { owner: 200, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['POST', `/named-agents/${AGENT}/proactive/run`, undefined, { owner: 409, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['GET', `/named-agents/${AGENT}/findings`, undefined, { owner: 200, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['PATCH', `/named-agents/${AGENT}/findings/0f100000-0000-4000-8000-000000000001`, { status: 'done' }, { owner: 404, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['DELETE', `/named-agents/${AGENT}/team/members/${CARL}`, undefined, { owner: 200, manager: 200, collab: 403, admin: 403, ...NONE }],
  ['DELETE', `/named-agents/${AGENT}/learnings/${LID}`, undefined, { owner: 404, manager: 404, collab: 403, admin: 403, ...NONE }],
  ['GET', `/named-agents/activity?agentId=${AGENT}`, undefined, { owner: 200, manager: 404, collab: 404, admin: 404, ...NONE }],
  ['GET', `/named-agents/${AGENT}/team`, undefined, { owner: 200, manager: 200, collab: 403, admin: 403, ...NONE }],
  ['PATCH', `/named-agents/${AGENT}/team`, { defaultRole: 'collaborator' }, { owner: 200, manager: 200, collab: 403, admin: 403, ...NONE }],
  ['POST', `/named-agents/${AGENT}/team/members`, { identifier: 'nate@acme.test', role: 'collaborator' }, { owner: 201, manager: 201, collab: 403, admin: 403, ...NONE }],
  ['PATCH', `/named-agents/${AGENT}/team/members/${CARL}`, { role: 'collaborator' }, { owner: 200, manager: 200, collab: 403, admin: 403, ...NONE }],
  ['GET', `/named-agents/${AGENT}/learnings`, undefined, { owner: 200, manager: 200, collab: 200, admin: 403, ...NONE }],
  ['POST', `/named-agents/${AGENT}/learnings`, { key: 'tracker', value: 'The tracker lives in the Ops sheet.' }, { owner: 201, manager: 201, collab: 403, admin: 403, ...NONE }],
  ['PATCH', `/named-agents/${AGENT}/learnings/${LID}`, { action: 'approve' }, { owner: 404, manager: 404, collab: 403, admin: 403, ...NONE }],
  ['GET', `/named-agents/${AGENT}/analytics?days=7`, undefined, { owner: 200, manager: 200, collab: 200, admin: 403, ...NONE }],
  ['POST', `/named-agents/${AGENT}/publish`, { organizationId: TEAM }, { owner: 200, manager: 403, collab: 403, admin: 403, ...NONE }],
];

describe('SUP-6 access matrix — every route, every kind of person', () => {
  for (const [method, path, body, expected] of MATRIX) {
    it(`${method} ${path.replace(AGENT, ':id')}`, async () => {
      const got: Record<string, number> = {};
      for (const who of Object.keys(WHO) as Who[]) {
        mockDb = seedTeamWorld();
        mockDb.membership = mockDb.membership.filter((m) => m.userId !== REX);
        got[who] = (await req(method, path, WHO[who], body)).status;
      }
      expect(got).toEqual(expected);
    });
  }

  it('the destructive routes: DELETE and unpublish', async () => {
    for (const who of ['manager', 'collab', 'admin', 'nogrant', 'outsider', 'otherorg', 'removed'] as Who[]) {
      expect([who, (await req('DELETE', `/named-agents/${AGENT}`, WHO[who])).status]).toEqual([who, 404]);
      expect(mockDb.namedAgent.find((a) => a.id === AGENT)!.archivedAt).toBeNull();
    }
    for (const who of ['manager', 'collab'] as Who[]) {
      expect([who, (await req('POST', `/named-agents/${AGENT}/unpublish`, WHO[who])).status]).toEqual([who, 403]);
    }
    for (const who of ['nogrant', 'outsider', 'otherorg', 'removed'] as Who[]) {
      expect([who, (await req('POST', `/named-agents/${AGENT}/unpublish`, WHO[who])).status]).toEqual([who, 404]);
    }
    expect((await req('POST', `/named-agents/${AGENT}/unpublish`, KIM)).status).toBe(403);
    expect(mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId).toBe(TEAM);
  });

  it('an unknown id and another org\'s agent are the same 404 (no existence oracle)', async () => {
    const missing = await req('GET', '/named-agents/ffffffff-0000-4000-8000-00000000ffff', CARL);
    const foreign = await req('GET', `/named-agents/${ZAGENT}`, CARL);
    expect(missing.status).toBe(404);
    expect(foreign.status).toBe(404);
    expect(await json(foreign)).toEqual(await json(missing));
  });

  it('the run loader admits exactly the people the routes admit (a member\'s own thread)', async () => {
    const expected: Record<Who, boolean> = { owner: true, manager: true, collab: true, admin: false, nogrant: false, outsider: false, otherorg: false, kid: false, removed: false };
    const got: Record<string, boolean> = {};
    for (const who of Object.keys(WHO) as Who[]) {
      const chat = who === 'owner' ? HOME : threadFor(mockDb, WHO[who]);
      got[who] = !!(await loadNamedAgentForRun(chat, WHO[who]));
    }
    expect(got).toEqual(expected);
  });

  it('a chat someone else owns never loads as their team thread', async () => {
    const carlThread = threadFor(mockDb, CARL);
    expect(await loadNamedAgentForRun(carlThread, MIA)).toBeNull();
    expect(await loadNamedAgentForRun(HOME, MIA)).toBeNull();
  });
});

// ── What each person sees ────────────────────────────────────────────────────

describe('views: the list, the detail and role-aware fields', () => {
  it('the list carries "team agents" with roles, never another org\'s agent', async () => {
    const carl = (await json(await req('GET', '/named-agents', CARL))).data;
    expect(carl.agents).toEqual([]);
    expect(carl.teamAgents.map((a: any) => [a.id, a.team.role])).toEqual([[AGENT, 'collaborator']]);
    const mia = (await json(await req('GET', '/named-agents', MIA))).data;
    expect(mia.teamAgents.map((a: any) => [a.id, a.team.role])).toEqual([[AGENT, 'manager']]);
    const ada = (await json(await req('GET', '/named-agents', ADA))).data;
    expect(ada.teamAgents.map((a: any) => [a.id, a.team.role, a.team.orgAdmin])).toEqual([[AGENT, null, true]]);
    for (const who of [NATE, OTTO, REX]) expect((await json(await req('GET', '/named-agents', who))).data.teamAgents).toEqual([]);
    const zara = (await json(await req('GET', '/named-agents', ZARA))).data;
    expect(zara.teamAgents).toEqual([]);
    expect(zara.agents.map((a: any) => a.id)).toEqual([ZAGENT]);
    const olivia = (await json(await req('GET', '/named-agents', OLIVIA))).data;
    expect(olivia.agents[0].team).toMatchObject({ role: 'owner', published: true, organization: { id: TEAM, name: 'Acme' } });
  });

  it('an unpublished agent\'s owner card keeps the SUP-2 shape (no team block)', async () => {
    mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId = null;
    const olivia = (await json(await req('GET', `/named-agents/${AGENT}`, OLIVIA))).data;
    expect(olivia.team).toBeUndefined();
    expect(olivia.readsUserMemory).toBe(true);
    expect(olivia.memoryCount).toBe(1);
  });

  it('a collaborator\'s detail: their own thread, no schedules, no memory count, no owner memory switch', async () => {
    mockDb.chatSchedule.push({ id: SID, sessionId: HOME, userId: OLIVIA, prompt: 'Weekly', kind: 'recurring', intervalSec: 86400, enabled: true, nextRunAt: new Date(Date.now() + 3_600_000) });
    const before = (await json(await req('GET', `/named-agents/${AGENT}`, CARL))).data;
    expect(before.homeChatId).toBeNull();
    expect(before.schedules).toEqual([]);
    expect(before.memoryCount).toBe(0);
    expect(before.readsUserMemory).toBe(false);
    expect(before.team).toMatchObject({ role: 'collaborator', published: true, ownerName: 'Olivia Owner', capabilities: ['view', 'handoff'] });
    const thread = (await json(await req('POST', `/named-agents/${AGENT}/thread`, CARL))).data.chatId;
    expect(mockDb.crossModelChat.find((c) => c.id === thread)).toMatchObject({ userId: CARL, namedAgentId: AGENT, ghostMode: false });
    expect((await json(await req('GET', `/named-agents/${AGENT}`, CARL))).data.homeChatId).toBe(thread);
    const mia = (await json(await req('GET', `/named-agents/${AGENT}`, MIA))).data;
    expect(mia.schedules.map((s: any) => s.id)).toEqual([SID]);
    expect(mia.scheduleCount).toBe(1);
  });

  it('a member\'s hand-off lands in THEIR own thread, as their own message', async () => {
    const r = (await json(await req('POST', `/named-agents/${AGENT}/handoff`, CARL, { task: 'Draft the weekly update' }))).data;
    expect(mockDb.crossModelChat.find((c) => c.id === r.chatId)).toMatchObject({ userId: CARL, namedAgentId: AGENT });
    expect(mockOps.deliverHandoff).toHaveBeenCalledWith({ ownerId: CARL, chatId: r.chatId, task: 'Draft the weekly update' });
    expect(r.chatId).not.toBe(HOME);
    // A second hand-off reuses the thread.
    const again = (await json(await req('POST', `/named-agents/${AGENT}/handoff`, CARL, { task: 'And the next one' }))).data;
    expect(again.chatId).toBe(r.chatId);
    expect(mockDb.activity.filter((a) => a.action === 'agent.handoff').map((a) => a.userId)).toEqual([CARL, CARL]);
  });

  it('a rename retitles the auto-titled threads of the people who can use it — never a title set by hand or a former member\'s thread', async () => {
    const title = (id: string) => mockDb.crossModelChat.find((c) => c.id === id)!.title;
    const mia = (await json(await req('POST', `/named-agents/${AGENT}/thread`, MIA))).data.chatId;
    const carl = (await json(await req('POST', `/named-agents/${AGENT}/thread`, CARL))).data.chatId;
    expect([title(HOME), title(mia), title(carl)]).toEqual(['🛠️ Ops buddy', '🛠️ Ops buddy', '🛠️ Ops buddy']);
    // Carl named his own thread; Rex (removed from the team) still has his old thread; Olivia has an agent chat with its own title.
    mockDb.crossModelChat.find((c) => c.id === carl)!.title = 'Carl’s ops desk';
    const rex = threadFor(mockDb, REX);
    mockDb.crossModelChat.find((c) => c.id === rex)!.title = '🛠️ Ops buddy';
    mockDb.crossModelChat.push({ id: 'c4a70000-0000-4000-8000-0000000000c1', userId: OLIVIA, title: '#ops — release thread', namedAgentId: AGENT, archivedAt: null, ghostMode: false });

    // A manager renames it: the owner's home and Mia's thread follow, Carl's own title stays, Rex's thread never hears of it.
    expect((await req('PATCH', `/named-agents/${AGENT}`, MIA, { name: 'Ops pal' })).status).toBe(200);
    expect(title(HOME)).toBe('🛠️ Ops pal');
    expect(title(mia)).toBe('🛠️ Ops pal');
    expect(title(carl)).toBe('Carl’s ops desk');
    expect(title(rex)).toBe('🛠️ Ops buddy');
    expect(title('c4a70000-0000-4000-8000-0000000000c1')).toBe('#ops — release thread');
    expect(title(ZHOME)).toBe('Globex helper');

    // Unpublished: only the owner's own conversation follows (the members no longer use the agent).
    mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId = null;
    expect((await req('PATCH', `/named-agents/${AGENT}`, OLIVIA, { emoji: '🧰' })).status).toBe(200);
    expect(title(HOME)).toBe('🧰 Ops pal');
    expect(title(mia)).toBe('🛠️ Ops pal');
  });

  it('a paused team agent refuses hand-offs from everyone', async () => {
    mockDb.namedAgent.find((a) => a.id === AGENT)!.status = 'paused';
    expect((await req('POST', `/named-agents/${AGENT}/handoff`, CARL, { task: 'x' })).status).toBe(409);
  });
});

// ── Publish / unpublish / read-time access ──────────────────────────────────

describe('publishing and read-time access', () => {
  it('the owner publishes to a team org they belong to — never a personal org, an org they are not in, or with a ghost home', async () => {
    mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId = null;
    expect((await req('POST', `/named-agents/${AGENT}/publish`, OLIVIA, { organizationId: PERSONAL })).status).toBe(400);
    expect((await req('POST', `/named-agents/${AGENT}/publish`, OLIVIA, { organizationId: OTHER })).status).toBe(404);
    mockDb.crossModelChat.find((c) => c.id === HOME)!.ghostMode = true;
    expect((await req('POST', `/named-agents/${AGENT}/publish`, OLIVIA, { organizationId: TEAM })).status).toBe(409);
    mockDb.crossModelChat.find((c) => c.id === HOME)!.ghostMode = false;
    const res = await req('POST', `/named-agents/${AGENT}/publish`, OLIVIA, { organizationId: TEAM });
    expect(res.status).toBe(200);
    expect((await json(res)).data).toMatchObject({ published: true, organization: { id: TEAM, name: 'Acme' }, viewerRole: 'owner' });
  });

  it('a Digby Kids account cannot publish or join', async () => {
    const kidAgent = { ...mockDb.namedAgent[0], id: 'a6e70000-0000-4000-8000-0000000000c1', ownerId: KIM, homeChatId: null, organizationId: null };
    mockDb.namedAgent.push(kidAgent);
    expect((await req('POST', `/named-agents/${kidAgent.id}/publish`, KIM, { organizationId: TEAM })).status).toBe(403);
    expect((await req('POST', `/named-agents/${AGENT}/team/members`, OLIVIA, { identifier: 'kim@acme.test', role: 'collaborator' })).status).toBe(404);
    expect(await loadNamedAgentForRun(threadFor(mockDb, KIM), KIM)).toBeNull();
  });

  it('unpublishing cuts access at once (an org admin may unpublish); re-publishing to the same team restores the grants', async () => {
    const thread = threadFor(mockDb, CARL);
    expect(await loadNamedAgentForRun(thread, CARL)).not.toBeNull();
    expect((await json(await req('POST', `/named-agents/${AGENT}/unpublish`, ADA))).data).toEqual({ unpublished: true });
    expect((await req('GET', `/named-agents/${AGENT}`, CARL)).status).toBe(404);
    expect(await loadNamedAgentForRun(thread, CARL)).toBeNull();
    expect(mockDb.namedAgentTeam.find((t) => t.agentId === AGENT)).toMatchObject({ unpublishReason: 'org_admin', lastOrganizationId: TEAM });
    expect((await req('GET', `/named-agents/${AGENT}`, OLIVIA)).status).toBe(200);
    await req('POST', `/named-agents/${AGENT}/publish`, OLIVIA, { organizationId: TEAM });
    expect((await req('GET', `/named-agents/${AGENT}`, CARL)).status).toBe(200);
  });

  it('publishing to a DIFFERENT team clears the old grants', async () => {
    mockDb.membership.push({ id: 'm-o-other', userId: OLIVIA, organizationId: OTHER, role: 'MEMBER', deactivatedAt: null });
    await req('POST', `/named-agents/${AGENT}/publish`, OLIVIA, { organizationId: OTHER });
    expect(mockDb.namedAgentMember.filter((m) => m.agentId === AGENT)).toEqual([]);
    expect((await req('GET', `/named-agents/${AGENT}`, CARL)).status).toBe(404);
  });

  it('removing someone from the org cuts their access at the next read; a deprovisioned membership too', async () => {
    const thread = threadFor(mockDb, CARL);
    mockDb.membership = mockDb.membership.filter((m) => !(m.userId === CARL && m.organizationId === TEAM));
    expect((await req('GET', `/named-agents/${AGENT}`, CARL)).status).toBe(404);
    expect(await loadNamedAgentForRun(thread, CARL)).toBeNull();
    mockDb.membership.find((m) => m.userId === MIA)!.deactivatedAt = new Date();
    expect((await req('GET', `/named-agents/${AGENT}`, MIA)).status).toBe(404);
  });

  it('a role change cuts access: an org admin demoted to member loses the admin view; a manager demoted to collaborator loses edits', async () => {
    expect((await req('GET', `/named-agents/${AGENT}`, ADA)).status).toBe(200);
    mockDb.membership.find((m) => m.userId === ADA)!.role = 'MEMBER';
    expect((await req('GET', `/named-agents/${AGENT}`, ADA)).status).toBe(404);
    expect((await req('PATCH', `/named-agents/${AGENT}/team/members/${MIA}`, OLIVIA, { role: 'collaborator' })).status).toBe(200);
    expect((await req('PATCH', `/named-agents/${AGENT}`, MIA, { description: 'x' })).status).toBe(403);
    expect((await req('DELETE', `/named-agents/${AGENT}/team/members/${MIA}`, OLIVIA)).status).toBe(200);
    expect((await req('GET', `/named-agents/${AGENT}`, MIA)).status).toBe(404);
  });

  it('the org-wide default opens it to every member as a collaborator — and closes again', async () => {
    expect((await req('GET', `/named-agents/${AGENT}`, DEE)).status).toBe(404);
    await req('PATCH', `/named-agents/${AGENT}/team`, MIA, { defaultRole: 'collaborator' });
    const dee = (await json(await req('GET', `/named-agents/${AGENT}`, DEE))).data;
    expect(dee.team).toMatchObject({ role: 'collaborator' });
    expect((await req('GET', `/named-agents/${AGENT}`, OTTO)).status).toBe(404);
    await req('PATCH', `/named-agents/${AGENT}/team`, OLIVIA, { defaultRole: 'none' });
    expect((await req('GET', `/named-agents/${AGENT}`, DEE)).status).toBe(404);
  });

  it('archiving cuts access at once', async () => {
    expect((await req('DELETE', `/named-agents/${AGENT}`, OLIVIA)).status).toBe(200);
    expect((await req('GET', `/named-agents/${AGENT}`, MIA)).status).toBe(404);
    expect(mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId).toBeNull();
    expect(mockDb.namedAgentTeam.find((t) => t.agentId === AGENT)!.unpublishReason).toBe('archived');
  });

  it('the OWNER leaving the org voids the publish for everyone, auto-unpublishes, and the managers get a notice', async () => {
    mockDb.membership = mockDb.membership.filter((m) => !(m.userId === OLIVIA && m.organizationId === TEAM));
    expect((await req('GET', `/named-agents/${AGENT}`, CARL)).status).toBe(404);
    await flush();
    expect(mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId).toBeNull();
    expect(mockDb.namedAgentTeam.find((t) => t.agentId === AGENT)).toMatchObject({ unpublishReason: 'owner_left', lastOrganizationId: TEAM });
    const mia = (await json(await req('GET', '/named-agents', MIA))).data;
    expect(mia.teamAgents).toEqual([]);
    expect(mia.teamNotices).toEqual([expect.objectContaining({ agentId: AGENT, agentName: 'Ops buddy', reason: 'owner_left', organizationId: TEAM })]);
    expect((await json(await req('GET', '/named-agents', CARL))).data.teamNotices).toEqual([]);
    // The owner keeps their agent (private again).
    const own = (await json(await req('GET', `/named-agents/${AGENT}`, OLIVIA))).data;
    expect(own.team).toBeUndefined();
  });

  it('the org-members removal hook unpublishes what the removed person owns', async () => {
    const { onOrgMembershipChanged } = await import('./team-access');
    mockDb.membership = mockDb.membership.filter((m) => !(m.userId === OLIVIA && m.organizationId === TEAM));
    expect(await onOrgMembershipChanged(TEAM, OLIVIA)).toBe(1);
    expect(mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId).toBeNull();
    expect(await onOrgMembershipChanged(TEAM, CARL)).toBe(0);
  });
});

// ── Org lifecycle: SCIM deprovisioning and a suspended org ──────────────────

describe('org lifecycle: SCIM deprovisioning and a suspended org', () => {
  const scimDelete = (userId: string) => fetch(`${base.replace(/\/api\/crossmodel$/, '')}/scim/v2/Users/${userId}`, { method: 'DELETE' });

  it('a SCIM deprovision of the OWNER unpublishes their team agent at once — before anyone reads it — and the managers get the notice', async () => {
    const thread = threadFor(mockDb, CARL);
    expect((await scimDelete(OLIVIA)).status).toBe(204);
    // The membership survives, deactivated (SCIM removes access, never people).
    expect(mockDb.membership.find((m) => m.userId === OLIVIA && m.organizationId === TEAM)!.deactivatedAt).toBeInstanceOf(Date);
    // Unpublished by the SCIM call itself, not by a later read-time check.
    expect(mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId).toBeNull();
    expect(mockDb.namedAgentTeam.find((t) => t.agentId === AGENT)).toMatchObject({ unpublishReason: 'owner_left', lastOrganizationId: TEAM });
    expect((await req('GET', `/named-agents/${AGENT}`, CARL)).status).toBe(404);
    expect(await loadNamedAgentForRun(thread, CARL)).toBeNull();
    const mia = (await json(await req('GET', '/named-agents', MIA))).data;
    expect(mia.teamAgents).toEqual([]);
    expect(mia.teamNotices).toEqual([expect.objectContaining({ agentId: AGENT, reason: 'owner_left', organizationId: TEAM })]);
    // Another org's agent is untouched.
    expect(mockDb.namedAgent.find((a) => a.id === ZAGENT)!.organizationId).toBe(OTHER);
  });

  it('a SCIM-deprovisioned MEMBER loses their team-agent access; the agent stays published for everyone else', async () => {
    const thread = threadFor(mockDb, CARL);
    expect(await loadNamedAgentForRun(thread, CARL)).not.toBeNull();
    expect((await scimDelete(CARL)).status).toBe(204);
    expect((await req('GET', `/named-agents/${AGENT}`, CARL)).status).toBe(404);
    expect(await loadNamedAgentForRun(thread, CARL)).toBeNull();
    expect((await json(await req('GET', '/named-agents', CARL))).data.teamAgents).toEqual([]);
    expect(mockDb.namedAgent.find((a) => a.id === AGENT)!.organizationId).toBe(TEAM);
    expect((await req('GET', `/named-agents/${AGENT}`, MIA)).status).toBe(200);
  });

  it('a SUSPENDED org holds its team agents (owner only) without unpublishing them, takes no new publish, and reinstating restores access', async () => {
    const org = mockDb.organization.find((o) => o.id === TEAM)!;
    const agent = mockDb.namedAgent.find((a) => a.id === AGENT)!;
    org.suspended = true;
    expect((await req('GET', `/named-agents/${AGENT}`, CARL)).status).toBe(404);
    expect((await req('GET', `/named-agents/${AGENT}`, MIA)).status).toBe(404);
    expect((await req('GET', `/named-agents/${AGENT}`, ADA)).status).toBe(404);
    expect(await loadNamedAgentForRun(threadFor(mockDb, CARL), CARL)).toBeNull();
    expect((await json(await req('GET', '/named-agents', MIA))).data.teamAgents).toEqual([]);
    // The owner keeps their own agent.
    expect((await req('GET', `/named-agents/${AGENT}`, OLIVIA)).status).toBe(200);
    // Held, not unpublished: the publish and the grants are intact.
    await flush();
    expect(agent.organizationId).toBe(TEAM);
    expect(mockDb.namedAgentTeam.find((t) => t.agentId === AGENT)!.unpublishedAt).toBeNull();
    expect(mockDb.namedAgentMember.filter((m) => m.agentId === AGENT).length).toBe(4);
    // No new publish to a suspended team, and it is not offered as a target.
    agent.organizationId = null;
    expect((await req('POST', `/named-agents/${AGENT}/publish`, OLIVIA, { organizationId: TEAM })).status).toBe(409);
    expect(agent.organizationId).toBeNull();
    const view = (await json(await req('GET', `/named-agents/${AGENT}/team`, OLIVIA))).data;
    expect(view.publishTargets.map((t: { id: string }) => t.id)).not.toContain(TEAM);
    // Reinstated: access comes back exactly as it was.
    agent.organizationId = TEAM;
    org.suspended = false;
    expect((await req('GET', `/named-agents/${AGENT}`, CARL)).status).toBe(200);
    expect((await req('GET', `/named-agents/${AGENT}`, MIA)).status).toBe(200);
  });
});

// ── Manager bounds and the owner's warned opt-ins ───────────────────────────

describe('manager bounds', () => {
  it('a manager edits responsibilities, narrows tools and tightens rules — never widens, loosens or touches the owner\'s memory switch', async () => {
    expect((await req('PATCH', `/named-agents/${AGENT}`, MIA, { instructions: 'Triage and tag.' })).status).toBe(200);
    expect((await req('PATCH', `/named-agents/${AGENT}`, MIA, { readsUserMemory: false })).status).toBe(403);
    expect((await req('PATCH', `/named-agents/${AGENT}`, MIA, { toolGroups: ['web', 'connector_google'] })).status).toBe(200);
    expect((await req('PATCH', `/named-agents/${AGENT}`, MIA, { toolGroups: ['web', 'connector_google', 'browser'] })).status).toBe(403);
    expect((await req('PATCH', `/named-agents/${AGENT}`, MIA, { toolGroups: null })).status).toBe(403);
    expect((await req('PATCH', `/named-agents/${AGENT}`, MIA, { approvalRules: [] })).status).toBe(403);
    expect((await req('PATCH', `/named-agents/${AGENT}`, MIA, { approvalRules: [{ scope: 'category', match: 'email_send', decision: 'handoff' }, { scope: 'custom', match: 'ask before posting anywhere', decision: 'ask' }] })).status).toBe(200);
    const row = mockDb.namedAgent.find((a) => a.id === AGENT)!;
    expect(row.readsUserMemory).toBe(true);
    expect(row.toolGroups).toEqual(['web', 'connector_google']);
    expect(mockDb.activity.filter((a) => a.action === 'agent.updated').every((a) => a.userId === OLIVIA && a.metadata.byUserId === MIA)).toBe(true);
    // The owner can still widen.
    expect((await req('PATCH', `/named-agents/${AGENT}`, OLIVIA, { toolGroups: null })).status).toBe(200);
  });

  it('only the owner grants managers, and only with the acknowledgement; a manager manages collaborators', async () => {
    expect((await req('POST', `/named-agents/${AGENT}/team/members`, MIA, { identifier: 'nate@acme.test', role: 'manager', acknowledgeManager: true })).status).toBe(403);
    expect((await req('POST', `/named-agents/${AGENT}/team/members`, OLIVIA, { identifier: 'nate@acme.test', role: 'manager' })).status).toBe(400);
    expect((await req('POST', `/named-agents/${AGENT}/team/members`, OLIVIA, { identifier: 'nate@acme.test', role: 'manager', acknowledgeManager: true })).status).toBe(201);
    expect((await req('DELETE', `/named-agents/${AGENT}/team/members/${NATE}`, MIA)).status).toBe(403);
    expect((await req('POST', `/named-agents/${AGENT}/team/members`, MIA, { identifier: 'dee', role: 'collaborator' })).status).toBe(201);
    expect((await req('DELETE', `/named-agents/${AGENT}/team/members/${DEE}`, MIA)).status).toBe(200);
    expect((await req('PATCH', `/named-agents/${AGENT}/team/members/${CARL}`, MIA, { role: 'manager', acknowledgeManager: true })).status).toBe(403);
  });

  it('only members of the agent\'s org can be added — one answer for "no account" and "not in this team"', async () => {
    const outsider = await req('POST', `/named-agents/${AGENT}/team/members`, OLIVIA, { identifier: 'otto@acme.test', role: 'collaborator' });
    const nobody = await req('POST', `/named-agents/${AGENT}/team/members`, OLIVIA, { identifier: 'ghost@nowhere.test', role: 'collaborator' });
    expect(outsider.status).toBe(404);
    expect(nobody.status).toBe(404);
    expect(await json(outsider)).toEqual(await json(nobody));
    expect((await req('POST', `/named-agents/${AGENT}/team/members`, OLIVIA, { identifier: 'zara@acme.test', role: 'collaborator' })).status).toBe(404);
  });

  it('per-app identity: only the owner lends their own account, behind the acknowledgement; a manager may turn it off and pick the bot', async () => {
    process.env.SLACK_BOT_TOKEN = 'xoxb-test';
    process.env.SLACK_SIGNING_SECRET = 'sig';
    try {
      expect((await req('PATCH', `/named-agents/${AGENT}/team`, MIA, { identities: { connector_google: 'owner' }, acknowledgeOwnerAccounts: true })).status).toBe(403);
      expect((await req('PATCH', `/named-agents/${AGENT}/team`, OLIVIA, { identities: { connector_google: 'owner' } })).status).toBe(400);
      const on = await req('PATCH', `/named-agents/${AGENT}/team`, OLIVIA, { identities: { connector_google: 'owner' }, acknowledgeOwnerAccounts: true });
      expect(on.status).toBe(200);
      const view = (await json(on)).data;
      expect(view.identities.find((i: any) => i.app === 'connector_google').mode).toBe('owner');
      expect(view.identities.find((i: any) => i.app === 'connector_plaid').modes.find((m: any) => m.mode === 'owner')).toEqual({ mode: 'owner', available: false, reason: 'personal_app' });
      expect(view.identities.find((i: any) => i.app === 'connector_microsoft').modes.find((m: any) => m.mode === 'bot')).toEqual({ mode: 'bot', available: false, reason: 'no_bot' });
      // Bot mode where none exists is refused; Slack's bot is offered.
      expect((await req('PATCH', `/named-agents/${AGENT}/team`, MIA, { identities: { connector_microsoft: 'bot' } })).status).toBe(400);
      expect((await req('PATCH', `/named-agents/${AGENT}/team`, MIA, { identities: { connector_slack: 'bot', connector_google: 'user' } })).status).toBe(200);
      expect(mockDb.namedAgentTeam.find((t) => t.agentId === AGENT)!.appIdentities).toEqual({ connector_slack: 'bot' });
      // No owner mode for the owner's bank, paired Mac or MCP servers, ever.
      for (const app of ['connector_plaid', 'connector_imessage', 'connector_mcp']) {
        expect((await req('PATCH', `/named-agents/${AGENT}/team`, OLIVIA, { identities: { [app]: 'owner' }, acknowledgeOwnerAccounts: true })).status).toBe(400);
      }
      // Memory / files / coding / computer use are not apps: the schema refuses them.
      expect((await req('PATCH', `/named-agents/${AGENT}/team`, OLIVIA, { identities: { memory: 'owner' }, acknowledgeOwnerAccounts: true })).status).toBe(400);
    } finally {
      delete process.env.SLACK_BOT_TOKEN;
      delete process.env.SLACK_SIGNING_SECRET;
    }
  });
});

// ── Learnings via the API ────────────────────────────────────────────────────

describe('team learnings — the review queue', () => {
  const propose = (userId: string, key: string, value: string) => {
    const row = { id: `1ea7${userId.slice(4, 8)}-0000-4000-8000-${String(mockDb.namedAgentLearning.length + 1).padStart(12, '0')}`, agentId: AGENT, key, value, status: 'proposed', proposedById: userId, chatId: 'c4a7e000-0000-4000-8000-000000000999', reviewedById: null, reviewedAt: null, createdAt: new Date(), updatedAt: new Date() };
    mockDb.namedAgentLearning.push(row);
    return row.id;
  };

  it('managers see the queue; approve, edit-then-approve and reject record who did it; collaborators see approved + their own', async () => {
    const a = propose(CARL, 'tracker', 'The tracker is the Ops sheet.');
    const b = propose(CARL, 'standup', 'Standup is at 9:15.');
    const c = propose(DEE, 'gossip', 'Someone is leaving.');
    const queue = (await json(await req('GET', `/named-agents/${AGENT}/learnings?status=proposed`, MIA))).data;
    expect(queue.reviewer).toBe(true);
    expect(queue.learnings.map((l: any) => l.key).sort()).toEqual(['gossip', 'standup', 'tracker']);
    expect((await json(await req('PATCH', `/named-agents/${AGENT}/learnings/${a}`, MIA, { action: 'approve' }))).data).toMatchObject({ status: 'approved', proposedBy: { id: CARL }, reviewedBy: { id: MIA, name: 'Mia Manager' } });
    expect((await json(await req('PATCH', `/named-agents/${AGENT}/learnings/${b}`, OLIVIA, { action: 'approve', value: 'Standup is at 9:15 on weekdays.' }))).data).toMatchObject({ status: 'approved', value: 'Standup is at 9:15 on weekdays.', reviewedBy: { id: OLIVIA } });
    expect((await json(await req('PATCH', `/named-agents/${AGENT}/learnings/${c}`, MIA, { action: 'reject' }))).data).toMatchObject({ status: 'rejected', reviewedBy: { id: MIA } });
    expect((await req('PATCH', `/named-agents/${AGENT}/learnings/${c}`, MIA, { action: 'reject' })).status).toBe(409);
    const carl = (await json(await req('GET', `/named-agents/${AGENT}/learnings`, CARL))).data;
    expect(carl.reviewer).toBe(false);
    expect(carl.learnings.map((l: any) => [l.key, l.status, l.mine]).sort()).toEqual([['standup', 'approved', true], ['tracker', 'approved', true]]);
    expect((await req('PATCH', `/named-agents/${AGENT}/learnings/${a}`, CARL, { action: 'reject' })).status).toBe(403);
  });

  it('a credential-shaped edit is refused; a learning id of another agent is a 404', async () => {
    const a = propose(CARL, 'k', 'v');
    expect((await req('PATCH', `/named-agents/${AGENT}/learnings/${a}`, MIA, { action: 'approve', value: 'password: hunter2hunter2 AKIAIOSFODNN7EXAMPLE' })).status).toBe(400);
    mockDb.namedAgentLearning.find((l) => l.id === a)!.agentId = ZAGENT;
    expect((await req('PATCH', `/named-agents/${AGENT}/learnings/${a}`, MIA, { action: 'approve' })).status).toBe(404);
  });

  it('approving a key supersedes the older approval of that key', async () => {
    const first = (await json(await req('POST', `/named-agents/${AGENT}/learnings`, MIA, { key: 'tracker', value: 'Old sheet.' }))).data;
    const p = propose(CARL, 'tracker', 'New sheet.');
    await req('PATCH', `/named-agents/${AGENT}/learnings/${p}`, MIA, { action: 'approve' });
    expect(mockDb.namedAgentLearning.find((l) => l.id === first.id)!.status).toBe('superseded');
    expect(mockDb.namedAgentLearning.filter((l) => l.status === 'approved').map((l) => l.value)).toEqual(['New sheet.']);
  });
});

// ── Analytics scoping ────────────────────────────────────────────────────────

describe('analytics', () => {
  function spend(chatId: string, usd: number, tokensIn: number, tokensOut: number, billUserId?: string) {
    const meta = billUserId ? { billUserId } : {};
    const at = new Date(Date.now() - 3_600_000);
    mockDb.loopMetric.push(
      { id: `lm${mockDb.loopMetric.length}a`, kind: 'run_spend', sessionId: chatId, value: usd, unit: 'usd', meta, createdAt: at },
      { id: `lm${mockDb.loopMetric.length}b`, kind: 'run_tokens_in', sessionId: chatId, value: tokensIn, unit: 'tokens', meta, createdAt: at },
      { id: `lm${mockDb.loopMetric.length}c`, kind: 'run_tokens_out', sessionId: chatId, value: tokensOut, unit: 'tokens', meta, createdAt: at },
    );
  }

  it('managers see every member; a collaborator sees only their own numbers; no content anywhere', async () => {
    const carl = threadFor(mockDb, CARL);
    const mia = threadFor(mockDb, MIA);
    spend(HOME, 0.5, 1000, 200);
    spend(carl, 0.25, 400, 100, CARL);
    spend(carl, 0.25, 400, 100, CARL);
    spend(mia, 0.1, 100, 50);
    mockDb.pendingConfirmation.push(
      { id: 'cf1', chatId: carl, userId: CARL, status: 'consumed', triggeredBy: null, createdAt: new Date() },
      { id: 'cf2', chatId: HOME, userId: OLIVIA, status: 'pending', triggeredBy: 'Team agent “Ops buddy”: Carl Collab asked for this on your Google Workspace account', createdAt: new Date() },
    );
    mockDb.namedAgentLearning.push({ id: 'l1', agentId: AGENT, key: 'k', value: 'secret text', status: 'approved', proposedById: CARL, chatId: carl, reviewedById: MIA, reviewedAt: new Date(), createdAt: new Date(), updatedAt: new Date() });
    mockDb.activity.push({ id: 'h1', userId: CARL, action: 'agent.handoff', resource: 'named_agents', metadata: { agentId: AGENT, chatId: carl }, createdAt: new Date() });

    const team = (await json(await req('GET', `/named-agents/${AGENT}/analytics?days=7`, MIA))).data;
    expect(team.scope).toBe('team');
    expect(team.totals).toMatchObject({ runs: 4, activeMembers: 3, tokensIn: 1900, tokensOut: 450, costKnown: true, handoffs: 1, approvalsAsked: 2, approvalsApproved: 1, ownerAccountApprovals: { asked: 1, approved: 0 }, learningsProposed: 1, learningsApproved: 1 });
    const byUser = Object.fromEntries(team.members.map((m: any) => [m.userId, m]));
    expect(byUser[CARL]).toMatchObject({ role: 'collaborator', runs: 2, tokensIn: 800, costUsd: 0.5, handoffs: 1, approvalsAsked: 1, approvalsApproved: 1, learningsProposed: 1, learningsApproved: 1 });
    expect(byUser[OLIVIA]).toMatchObject({ role: 'owner', runs: 1 });
    expect(JSON.stringify(team)).not.toContain('secret text');

    const own = (await json(await req('GET', `/named-agents/${AGENT}/analytics?days=30`, CARL))).data;
    expect(own.scope).toBe('self');
    expect(own.members.map((m: any) => m.userId)).toEqual([CARL]);
    expect(own.totals).toMatchObject({ runs: 2, tokensIn: 800, approvalsAsked: 1 });
    expect(own.totals.ownerAccountApprovals).toBeUndefined();
    expect(own.totals.findingsHandled).toBeUndefined();
    expect((await req('GET', `/named-agents/${AGENT}/analytics?days=9`, MIA)).status).toBe(400);
  });
});
