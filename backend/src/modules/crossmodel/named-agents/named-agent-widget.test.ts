/**
 * SUP-8 — GET /named-agents/widget-summary over real HTTP (the routes-test
 * idiom: the real router, controller, service and summary run over the
 * in-memory fake prisma of named-agents.testkit.ts).
 *
 * Pins:
 *  - COUNTS ONLY: per agent its status, open findings (a snooze whose time
 *    came counts), pending approvals and open questions in its chats, and the
 *    last activity — never a finding title, an approval summary or a question;
 *  - OWNER-ONLY: another user's agents, findings and approvals never count; an
 *    archived agent is absent; a child account is refused (403);
 *  - CACHEABLE: `Cache-Control: private, no-cache` and an ETag (a repeat
 *    with If-None-Match is a 304);
 *  - the route is not swallowed by GET /named-agents/:id;
 *  - SUP-6 ROLE-SCOPED: a collaborator / manager sees a team agent with ONLY
 *    their own threads' approvals and questions and never the owner's
 *    findings; the owner never sees a member's approvals; an org admin with no
 *    grant (see-only) and a member with no grant do not get the agent.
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
jest.mock('../view/view-mode', () => ({ isAdminViewer: () => false }));
jest.mock('../org/audit-log', () => ({ recordAuthzRefusal: jest.fn(async () => undefined) }));
const mockBusy = jest.fn(async (_ids: string[]) => new Set<string>());
jest.mock('./named-agent-ops', () => ({ ...jest.requireActual('./named-agent-ops'), busyChatIds: (ids: string[]) => mockBusy(ids) }));

import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import router from './named-agents.routes';
import { AppError } from '../../../middleware/app-error';
import { emptyDb } from './named-agents.testkit';
import { AGENT, ADA, CARL, DEE, HOME, MIA, OLIVIA, seedTeamWorld, threadFor } from './team/team.fixture';

const ALICE = 'a11ce000-0000-4000-8000-000000000001';
const BOB = 'b0b00000-0000-4000-8000-000000000002';
const KID = 'c1d00000-0000-4000-8000-000000000006';
const A1 = 'a9e00000-0000-4000-8000-000000000001';
const A2 = 'a9e00000-0000-4000-8000-000000000002';
const ARCHIVED = 'a9e00000-0000-4000-8000-000000000003';
const BOBS = 'a9e00000-0000-4000-8000-000000000004';
const C1 = 'c4a70000-0000-4000-8000-000000000001';
const C2 = 'c4a70000-0000-4000-8000-000000000002';
const CB = 'c4a70000-0000-4000-8000-000000000004';

const agentRow = (id: string, ownerId: string, extra: Record<string, unknown> = {}) => ({
  id, ownerId, name: `Agent ${id.slice(-1)}`, description: '', emoji: '📬', color: 'blue', instructions: 'secret responsibilities',
  toolGroups: null, model: null, modelSetById: null, approvalRules: [], readsUserMemory: false, status: 'active',
  statusChangedAt: new Date('2026-11-01T10:00:00Z'), homeChatId: null, lastHandoffAt: null, archivedAt: null,
  createdAt: new Date('2026-11-01T00:00:00Z'), updatedAt: new Date('2026-11-01T00:00:00Z'), ...extra,
});

const NOW = Date.now();
function seed(): FakeDb {
  const db = emptyDb();
  for (const [id, isChild] of [[ALICE, false], [BOB, false], [KID, true]] as const) {
    db.user.push({ id, email: `${id.slice(0, 4)}@x.test`, role: 'USER', isChild, isActive: true, deletedAt: null });
  }
  db.namedAgent.push(
    agentRow(A1, ALICE, { homeChatId: C1, lastHandoffAt: new Date('2026-11-10T09:00:00Z') }),
    agentRow(A2, ALICE, { homeChatId: C2, status: 'paused', name: 'Calendar' }),
    agentRow(ARCHIVED, ALICE, { archivedAt: new Date() }),
    agentRow(BOBS, BOB, { homeChatId: CB }),
  );
  db.crossModelChat.push(
    { id: C1, userId: ALICE, title: 'Agent 1', namedAgentId: A1, archivedAt: null, updatedAt: new Date('2026-11-12T12:00:00Z') },
    { id: C2, userId: ALICE, title: 'Calendar', namedAgentId: A2, archivedAt: null, updatedAt: new Date('2026-11-02T08:00:00Z') },
    { id: CB, userId: BOB, title: 'Bob', namedAgentId: BOBS, archivedAt: null, updatedAt: new Date() },
  );
  const finding = (agentId: string, ownerId: string, status: string, extra: Record<string, unknown> = {}) => ({
    id: `f-${db.namedAgentFinding.length}`, agentId, ownerId, key: `k${db.namedAgentFinding.length}`, kind: 'deadline', status,
    source: 'gmail', sourceId: 's', title: 'Reply to Sam about the Q3 contract', summary: 'private', snoozedUntil: null, createdAt: new Date(), ...extra,
  });
  db.namedAgentFinding.push(
    finding(A1, ALICE, 'open'),
    finding(A1, ALICE, 'open'),
    finding(A1, ALICE, 'snoozed', { snoozedUntil: new Date(NOW - 60_000) }), // woke up → counts
    finding(A1, ALICE, 'snoozed', { snoozedUntil: new Date(NOW + 3_600_000) }), // still snoozed
    finding(A1, ALICE, 'done'),
    finding(BOBS, BOB, 'open'),
  );
  const future = new Date(NOW + 3_600_000);
  db.pendingConfirmation.push(
    { id: 'pc1', userId: ALICE, chatId: C1, status: 'pending', expiresAt: future, summary: 'Send the contract to sam@example.com' },
    { id: 'pc2', userId: ALICE, chatId: C1, status: 'pending', expiresAt: new Date(NOW - 1000), summary: 'expired' },
    { id: 'pc3', userId: ALICE, chatId: C2, status: 'approved', expiresAt: future, summary: 'done' },
    { id: 'pc4', userId: BOB, chatId: CB, status: 'pending', expiresAt: future, summary: 'bob' },
  );
  db.ownerQuestion.push(
    { id: 'oq1', userId: ALICE, chatId: C2, status: 'open', question: 'Which venue should I book?' },
    { id: 'oq2', userId: ALICE, chatId: C2, status: 'answered', question: 'old' },
  );
  return db;
}

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req: any, res, next) => {
    const id = req.header('x-test-user');
    if (!id) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { id, userId: id, email: `${id}@x.test`, role: 'USER', isChild: id === KID || mockDb.user.find((u) => u.id === id)?.isChild === true };
    next();
  });
  app.use('/api/crossmodel', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    return res.status(500).json({ error: String(err?.message ?? err) });
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  mockDb = seed();
  mockBusy.mockClear();
  mockBusy.mockResolvedValue(new Set([C2]));
});

const get = (user: string, headers: Record<string, string> = {}) => fetch(`${base}/named-agents/widget-summary`, { headers: { 'x-test-user': user, ...headers } });

describe('GET /named-agents/widget-summary', () => {
  it('counts per agent, owner-only, archived agents absent', async () => {
    const res = await get(ALICE);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as any;
    expect(data.v).toBe(1);
    const byId = Object.fromEntries(data.agents.map((a: any) => [a.id, a]));
    expect(Object.keys(byId).sort()).toEqual([A1, A2]);
    expect(byId[A1]).toMatchObject({ name: 'Agent 1', emoji: '📬', status: 'active', running: false, openFindings: 3, pendingApprovals: 1, openQuestions: 0 });
    expect(byId[A1].lastActivityAt).toBe('2026-11-12T12:00:00.000Z');
    expect(byId[A2]).toMatchObject({ name: 'Calendar', status: 'paused', running: true, openFindings: 0, pendingApprovals: 0, openQuestions: 1 });
    expect(data.totals).toEqual({ openFindings: 3, pendingApprovals: 1, openQuestions: 1 });
  });

  it('carries no content: no finding title, approval summary, question or responsibilities', async () => {
    const text = await (await get(ALICE)).text();
    for (const secret of ['Q3 contract', 'sam@example.com', 'Which venue', 'secret responsibilities', 'private']) {
      expect(text).not.toContain(secret);
    }
  });

  it('another user sees only their own agent', async () => {
    const { data } = (await (await get(BOB)).json()) as any;
    expect(data.agents.map((a: any) => a.id)).toEqual([BOBS]);
    expect(data.agents[0]).toMatchObject({ openFindings: 1, pendingApprovals: 1 });
  });

  it('a child account is refused', async () => {
    expect((await get(KID)).status).toBe(403);
  });

  it('is privately cacheable with an ETag (repeat → 304)', async () => {
    const first = await get(ALICE);
    expect(first.headers.get('cache-control')).toBe('private, no-cache');
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    // generatedAt moves with the clock, so pin it for the repeat.
    jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
    try {
      const a = await get(ALICE);
      // An explicit Cache-Control: fetch otherwise adds `no-cache` to a conditional request, which Express treats as "not fresh".
      const b = await get(ALICE, { 'if-none-match': a.headers.get('etag')!, 'cache-control': 'max-age=0' });
      expect(b.status).toBe(304);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('GET /named-agents/widget-summary — SUP-6 team agents (role-scoped)', () => {
  let carlThread: string;
  let miaThread: string;
  beforeEach(() => {
    mockDb = seedTeamWorld();
    mockBusy.mockResolvedValue(new Set());
    carlThread = threadFor(mockDb, CARL);
    miaThread = threadFor(mockDb, MIA);
    const future = new Date(Date.now() + 3_600_000);
    mockDb.pendingConfirmation.push(
      { id: 'pc-carl', userId: CARL, chatId: carlThread, status: 'pending', expiresAt: future, summary: 'Send Carl\'s draft' },
      { id: 'pc-olivia', userId: OLIVIA, chatId: HOME, status: 'pending', expiresAt: future, summary: 'Send the owner draft' },
    );
    mockDb.ownerQuestion.push({ id: 'oq-mia', userId: MIA, chatId: miaThread, status: 'open', question: 'Which tracker?' });
    mockDb.namedAgentFinding.push({ id: 'f-own', agentId: AGENT, ownerId: OLIVIA, key: 'k', kind: 'deadline', status: 'open', source: 'gmail', sourceId: 's', title: 'Owner private finding', summary: '', snoozedUntil: null, createdAt: new Date() });
  });

  const agentFor = async (user: string) => {
    const res = await get(user);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as any;
    return data.agents.find((a: any) => a.id === AGENT);
  };

  it('a collaborator counts only their own thread, and never the owner findings', async () => {
    expect(await agentFor(CARL)).toMatchObject({ role: 'collaborator', openFindings: 0, pendingApprovals: 1, openQuestions: 0 });
  });

  it('a manager counts only their own thread too', async () => {
    expect(await agentFor(MIA)).toMatchObject({ role: 'manager', openFindings: 0, pendingApprovals: 0, openQuestions: 1 });
  });

  it('the owner sees their findings and their own approvals, never a member one', async () => {
    expect(await agentFor(OLIVIA)).toMatchObject({ role: 'owner', openFindings: 1, pendingApprovals: 1, openQuestions: 0 });
  });

  it('an org admin with no grant and a member with no grant do not get the agent', async () => {
    expect(await agentFor(ADA)).toBeUndefined();
    expect(await agentFor(DEE)).toBeUndefined();
  });
});
