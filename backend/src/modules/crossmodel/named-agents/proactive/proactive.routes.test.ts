/**
 * SUP-5 — the PROACTIVE routes over real HTTP (app.listen(0) + fetch, the
 * named-agents.routes.test.ts idiom): the real router, zod schemas, validate
 * middleware, controller, services and schedule manager run against the
 * in-memory fake database; the cross-module operations (home chat, schedule
 * rows) are mocked at named-agent-ops, the connector probe at
 * sourceAvailability, and the pass itself at runProactivePass.
 *
 * Pins:
 *  - SETTING VALIDATION: a source can only be switched on when it is connected;
 *    turning on needs a connected source; the cadence is 2 / 4 / 8 hours;
 *    working hours end after they start; unknown fields are refused;
 *  - KIDS: every route 403 (rejectChild) and the service refuses a child
 *    account again from the database;
 *  - OWNER-ONLY: another user gets 404 on every route; a finding of another
 *    agent is a 404;
 *  - THE MANAGED SCHEDULE: one schedule on the home conversation, created on
 *    enable at the next slot (owner's timezone), re-paced on a cadence change,
 *    paused with the agent (pause / stop), re-enabled on resume, cancelled on
 *    disable and on delete; the Schedules routes cannot change it;
 *  - RUN NOW: 202 and a leased background pass; 409 while paused, off or
 *    already running;
 *  - FINDINGS: list by status (newest first, cursor), counts, mark done,
 *    dismiss, snooze (bounded), reopen; an elapsed snooze reads as open;
 *  - THE FIRING: the dispatch runs the pass when due, skips (re-paced) when
 *    not, retires an orphaned schedule, and ignores every other schedule.
 */

import type { FakeDb } from '../named-agents.testkit';

let mockDb: FakeDb;
jest.mock('../../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('../named-agents.testkit');
  const { Prisma } = jest.requireActual('@prisma/client');
  return { __esModule: true, default: makeFakePrisma(() => mockDb, { dbNull: Prisma.DbNull }) };
});
jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('../../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));

const mockOps = {
  createAgentHomeChat: jest.fn(), stopAgentChatRun: jest.fn(), dropQueuedMessages: jest.fn(), nudgeAgentQueue: jest.fn(), busyChatIds: jest.fn(),
  listAgentSchedules: jest.fn(), createAgentSchedule: jest.fn(), setAgentScheduleEnabled: jest.fn(), cancelAgentSchedule: jest.fn(),
  cancelAllAgentSchedules: jest.fn(), setAgentChatArchived: jest.fn(),
};
jest.mock('../named-agent-ops', () => {
  const actual = jest.requireActual('../named-agent-ops');
  const wrap: Record<string, unknown> = {};
  for (const k of ['createAgentHomeChat', 'stopAgentChatRun', 'dropQueuedMessages', 'nudgeAgentQueue', 'busyChatIds', 'listAgentSchedules', 'createAgentSchedule', 'setAgentScheduleEnabled', 'cancelAgentSchedule', 'cancelAllAgentSchedules', 'setAgentChatArchived']) {
    wrap[k] = (...a: unknown[]) => (mockOps as any)[k](...a);
  }
  return { ...actual, ...wrap };
});
const mockAvailability = jest.fn();
jest.mock('./proactive-sources', () => ({ ...jest.requireActual('./proactive-sources'), sourceAvailability: (...a: unknown[]) => mockAvailability(...a) }));
const mockRunPass = jest.fn();
jest.mock('./proactive-pass', () => ({ ...jest.requireActual('./proactive-pass'), runProactivePass: (...a: unknown[]) => mockRunPass(...a) }));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from '../named-agents.routes';
import { AppError } from '../../../../middleware/app-error';
import { emptyDb } from '../named-agents.testkit';
import { PROACTIVE_PASS_PROMPT, normalizeProactiveSettings } from './proactive-limits';
import { nextPassAt } from './proactive-clock';
import { getProactive } from './proactive.service';
import { proactiveScheduleDispatch } from './proactive-schedule';

const ALICE = 'a11ce000-0000-4000-8000-000000000001';
const BOB = 'b0b00000-0000-4000-8000-000000000002';
const KID = 'c1d00000-0000-4000-8000-000000000006';
const AGENT = 'a6e00000-0000-4000-8000-000000000001';
const OTHER_AGENT = 'a6e00000-0000-4000-8000-000000000002';
const CHAT = 'c4a70000-0000-4000-8000-000000000001';
const TZ = 'America/Toronto';
const ROLES: Record<string, { role: string; isChild?: boolean }> = { [ALICE]: { role: 'USER' }, [BOB]: { role: 'USER' }, [KID]: { role: 'USER', isChild: true } };

function seed(): FakeDb {
  const db = emptyDb();
  for (const [id, r] of Object.entries(ROLES)) db.user.push({ id, email: `${id.slice(0, 4)}@x.test`, role: r.role, isChild: !!r.isChild, isActive: true, deletedAt: null });
  const agent = (id: string, homeChatId: string | null) => ({
    id, ownerId: ALICE, name: id === AGENT ? 'Ops buddy' : 'Other', description: '', emoji: null, color: 'teal', instructions: 'Watch my vendor deadlines.',
    toolGroups: null, model: null, modelSetById: null, approvalRules: null, readsUserMemory: false, status: 'active', statusChangedAt: null,
    homeChatId, lastHandoffAt: null, channelBindings: null, organizationId: null, archivedAt: null, createdAt: new Date(), updatedAt: new Date(),
  });
  db.namedAgent.push(agent(AGENT, CHAT), agent(OTHER_AGENT, null));
  db.crossModelChat.push({ id: CHAT, userId: ALICE, namedAgentId: AGENT, archivedAt: null, ghostMode: false });
  db.userMemory.push({ id: 'um', userId: ALICE, facts: { timezone: TZ } });
  return db;
}

let server: Server;
let base: string;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: any, res, next) => {
    const id = req.header('x-test-user');
    if (!id) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { id, userId: id, email: `${id}@x.test`, role: ROLES[id]?.role ?? 'USER', isChild: !!ROLES[id]?.isChild };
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
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

const schedule = () => mockDb.chatSchedule.find((s) => s.prompt === PROACTIVE_PASS_PROMPT);

beforeEach(() => {
  jest.clearAllMocks();
  mockDb = seed();
  mockAvailability.mockResolvedValue({ mail: ['google'], calendar: ['google', 'microsoft'], documents: [] });
  mockRunPass.mockResolvedValue({ status: 'ok', created: [] });
  mockOps.busyChatIds.mockResolvedValue(new Set());
  mockOps.listAgentSchedules.mockImplementation(async (chatId: string) => mockDb.chatSchedule.filter((s) => s.sessionId === chatId).map((s) => ({ ...s, lastFiredAt: null, lastStatus: null, runsCount: 0 })));
  mockOps.createAgentSchedule.mockImplementation(async (o: any) => {
    const live = mockDb.chatSchedule.filter((s) => s.sessionId === o.chatId && s.enabled).length;
    if (live >= 5) throw new Error('This chat already has 5 active schedules');
    const row = { id: `5c4e0000-0000-4000-8000-${String(mockDb.chatSchedule.length + 1).padStart(12, '0')}`, sessionId: o.chatId, userId: o.ownerId, prompt: o.prompt, kind: o.kind, intervalSec: o.intervalSec, enabled: true, nextRunAt: new Date(Date.now() + o.intervalSec * 1000), cancelledBy: null };
    mockDb.chatSchedule.push(row);
    return { ...row };
  });
  mockOps.setAgentScheduleEnabled.mockImplementation(async (o: any) => { const s = mockDb.chatSchedule.find((x) => x.id === o.scheduleId)!; s.enabled = o.enabled; return { ...s }; });
  mockOps.cancelAgentSchedule.mockImplementation(async (o: any) => { const s = mockDb.chatSchedule.find((x) => x.id === o.scheduleId)!; s.enabled = false; s.cancelledBy = 'owner'; });
  mockOps.cancelAllAgentSchedules.mockImplementation(async (_o: string, chatId: string) => { for (const s of mockDb.chatSchedule.filter((x) => x.sessionId === chatId)) s.enabled = false; return 0; });
  mockOps.stopAgentChatRun.mockResolvedValue(false);
  mockOps.dropQueuedMessages.mockResolvedValue(0);
  mockOps.setAgentChatArchived.mockResolvedValue(undefined);
});

const req = (method: string, path: string, user: string | null, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
const data = async (res: Response | globalThis.Response) => ((await (res as any).json()) as any).data;
const P = `/named-agents/${AGENT}`;
const enable = (body: Record<string, unknown> = {}) => req('PUT', `${P}/proactive`, ALICE, { enabled: true, ...body });

describe('the setting', () => {
  it('starts off, with the defaults and what can be read', async () => {
    const res = await req('GET', `${P}/proactive`, ALICE);
    expect(res.status).toBe(200);
    const v = await data(res);
    expect(v).toMatchObject({
      enabled: false, nextPassAt: null, running: false, lastPass: null, timezone: TZ, timezoneKnown: true, agentStatus: 'active',
      available: { mail: ['google'], calendar: ['google', 'microsoft'], documents: [] },
      counts: { open: 0, done: 0, dismissed: 0, snoozed: 0 },
      settings: { cadenceHours: 4, morningPass: true, workStartHour: 8, workEndHour: 18, autoDraftFollowUps: false },
      limits: { cadenceHours: [2, 4, 8] },
    });
    expect(mockAvailability).toHaveBeenCalledWith(ALICE, null);
  });

  it('autoDraftFollowUps defaults to false and accepts explicit boolean opt-in/opt-out (rejects non-booleans)', async () => {
    await enable();
    const bad = await req('PUT', `${P}/proactive`, ALICE, { autoDraftFollowUps: 'yes' });
    expect(bad.status).toBe(400);
    const optIn = await req('PUT', `${P}/proactive`, ALICE, { autoDraftFollowUps: true });
    expect(optIn.status).toBe(200);
    expect((await data(optIn)).settings.autoDraftFollowUps).toBe(true);
    const optOut = await req('PUT', `${P}/proactive`, ALICE, { autoDraftFollowUps: false });
    expect(optOut.status).toBe(200);
    expect((await data(optOut)).settings.autoDraftFollowUps).toBe(false);
  });

  it('turns on with connected sources: one managed schedule on the home chat, paced on the next slot', async () => {
    const before = new Date();
    const res = await enable({ sources: { mail: true, calendar: true, documents: false } });
    expect(res.status).toBe(200);
    const v = await data(res);
    expect(v.enabled).toBe(true);
    expect(mockOps.createAgentSchedule).toHaveBeenCalledTimes(1);
    expect(mockOps.createAgentSchedule).toHaveBeenCalledWith({ ownerId: ALICE, chatId: CHAT, prompt: PROACTIVE_PASS_PROMPT, kind: 'recurring', intervalSec: 4 * 3600 });
    const s = schedule()!;
    expect(s).toMatchObject({ sessionId: CHAT, enabled: true, intervalSec: 4 * 3600 });
    const expected = nextPassAt(before, normalizeProactiveSettings({ sources: { mail: true, calendar: true, documents: false } }), TZ)!;
    expect(Math.abs(new Date(s.nextRunAt).getTime() - expected.getTime())).toBeLessThan(5 * 60_000);
    expect(new Date(v.nextPassAt).getTime()).toBe(new Date(s.nextRunAt).getTime());
    expect(s.maxRuns).toBeNull(); // no run cap: an owner row is never auto-renewed
    expect(mockDb.namedAgentProactive[0]).toMatchObject({ agentId: AGENT, ownerId: ALICE, enabled: true, scheduleId: s.id });
    expect(mockDb.activity.find((a) => a.action === 'agent.proactive_enabled')!.metadata).toEqual({ agentId: AGENT, sources: ['mail', 'calendar'], cadenceHours: 4 });
    // Saving again does not add a second schedule.
    await enable();
    expect(mockOps.createAgentSchedule).toHaveBeenCalledTimes(1);
  });

  it('a source can only be switched on when it is connected', async () => {
    const res = await enable({ sources: { documents: true } });
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toMatch(/Connect documents/);
    expect(mockDb.namedAgentProactive).toHaveLength(0);
    expect(mockOps.createAgentSchedule).not.toHaveBeenCalled();
  });

  it('turning on needs at least one connected source', async () => {
    mockAvailability.mockResolvedValue({ mail: [], calendar: [], documents: [] });
    const res = await enable();
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toMatch(/at least one connected source/);
  });

  it('cadence 2 / 4 / 8 only; hours in range and in order; nothing unknown', async () => {
    for (const body of [{ cadenceHours: 3 }, { workStartHour: 25 }, { quietEndHour: 24 }, { sources: { slack: true } }, { send: true }, {}]) {
      expect((await req('PUT', `${P}/proactive`, ALICE, body)).status).toBe(400);
    }
    const backwards = await req('PUT', `${P}/proactive`, ALICE, { workStartHour: 18, workEndHour: 9 });
    expect(backwards.status).toBe(400);
    expect((await backwards.json() as any).error).toMatch(/end after they start/);
  });

  it('a cadence change re-paces the managed schedule', async () => {
    await enable();
    const res = await req('PUT', `${P}/proactive`, ALICE, { cadenceHours: 2, workStartHour: 7 });
    expect(res.status).toBe(200);
    expect(schedule()).toMatchObject({ intervalSec: 2 * 3600, enabled: true });
    expect(mockOps.createAgentSchedule).toHaveBeenCalledTimes(1);
    expect(mockDb.activity.some((a) => a.action === 'agent.proactive_changed')).toBe(true);
  });

  it('the schedule cap: turning on fails cleanly (still off) when the agent has 5 schedules', async () => {
    for (let i = 0; i < 5; i += 1) mockDb.chatSchedule.push({ id: `5c4e0000-0000-4000-8000-0000000009${i}0`, sessionId: CHAT, userId: ALICE, prompt: `job ${i}`, kind: 'recurring', intervalSec: 3600, enabled: true, nextRunAt: new Date() });
    const res = await enable();
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toMatch(/5 active schedules/);
    expect(mockDb.namedAgentProactive[0].enabled).toBe(false);
  });
});

describe('kids and other owners', () => {
  const routes: Array<[string, string, unknown?]> = [
    ['GET', `${P}/proactive`],
    ['PUT', `${P}/proactive`, { enabled: true }],
    ['POST', `${P}/proactive/run`],
    ['GET', `${P}/findings?status=open`],
    ['PATCH', `${P}/findings/f1d00000-0000-4000-8000-000000000001`, { status: 'done' }],
  ];

  it('a Digby Kids account is refused on every route', async () => {
    for (const [m, path, body] of routes) {
      const res = await req(m, path, KID, body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('…and by the service itself, from the database (not the token)', async () => {
    await expect(getProactive({ id: KID }, AGENT)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('another user gets 404 on every route (no existence leak)', async () => {
    for (const [m, path, body] of routes) expect((await req(m, path, BOB, body)).status).toBe(404);
  });
});

describe('the managed schedule follows the agent', () => {
  it('pause and stop pause it; resume re-enables it at the next slot', async () => {
    await enable();
    const id = schedule()!.id;
    expect((await req('POST', `${P}/pause`, ALICE)).status).toBe(200);
    expect(mockOps.setAgentScheduleEnabled).toHaveBeenLastCalledWith({ ownerId: ALICE, chatId: CHAT, scheduleId: id, enabled: false });
    expect(schedule()!.enabled).toBe(false);
    expect((await data(await req('GET', `${P}/proactive`, ALICE))).nextPassAt).toBeNull();

    schedule()!.nextRunAt = new Date(Date.now() - 86_400_000); // a stale slot from before the pause
    expect((await req('POST', `${P}/resume`, ALICE)).status).toBe(200);
    expect(mockOps.setAgentScheduleEnabled).toHaveBeenLastCalledWith({ ownerId: ALICE, chatId: CHAT, scheduleId: id, enabled: true });
    expect(schedule()!.enabled).toBe(true);
    expect(new Date(schedule()!.nextRunAt).getTime()).toBeGreaterThan(Date.now()); // the next slot, never a catch-up

    expect((await req('POST', `${P}/stop`, ALICE)).status).toBe(200);
    expect(schedule()!.enabled).toBe(false);
    expect(mockOps.createAgentSchedule).toHaveBeenCalledTimes(1);
  });

  it('turning it off cancels the schedule; deleting the agent cancels it too', async () => {
    await enable();
    const id = schedule()!.id;
    const off = await req('PUT', `${P}/proactive`, ALICE, { enabled: false });
    expect(off.status).toBe(200);
    expect(mockOps.cancelAgentSchedule).toHaveBeenCalledWith({ ownerId: ALICE, chatId: CHAT, scheduleId: id });
    expect(mockDb.namedAgentProactive[0]).toMatchObject({ enabled: false, scheduleId: null });
    expect(mockDb.activity.some((a) => a.action === 'agent.proactive_disabled')).toBe(true);

    await enable();
    const id2 = schedule() && mockDb.namedAgentProactive[0].scheduleId;
    expect(id2).toBeTruthy();
    expect((await req('DELETE', P, ALICE)).status).toBe(200);
    expect(mockOps.cancelAgentSchedule).toHaveBeenLastCalledWith({ ownerId: ALICE, chatId: CHAT, scheduleId: id2 });
  });

  it('opening the tab re-arms a schedule that went away while proactive work is on', async () => {
    await enable();
    schedule()!.enabled = false; // e.g. expired after a long stretch with no slot
    const v = await data(await req('GET', `${P}/proactive`, ALICE));
    expect(schedule()!.enabled).toBe(true);
    expect(v.nextPassAt).not.toBeNull();
  });

  it('the Schedules routes cannot change or remove it', async () => {
    await enable();
    const id = schedule()!.id;
    const toggle = await req('PATCH', `${P}/schedules/${id}`, ALICE, { enabled: false });
    expect(toggle.status).toBe(409);
    expect((await toggle.json() as any).error).toMatch(/Proactive tab/);
    expect((await req('DELETE', `${P}/schedules/${id}`, ALICE)).status).toBe(409);
    expect(schedule()!.enabled).toBe(true);
  });
});

describe('run a pass now', () => {
  it('202: a leased pass starts in the background', async () => {
    await enable();
    const res = await req('POST', `${P}/proactive/run`, ALICE);
    expect(res.status).toBe(202);
    expect(await data(res)).toMatchObject({ started: true });
    expect(mockRunPass).toHaveBeenCalledWith(AGENT, ALICE, { trigger: 'manual', leased: true });
    expect(mockDb.namedAgentProactive[0].passStartedAt).toBeInstanceOf(Date);
    expect((await data(await req('GET', `${P}/proactive`, ALICE))).running).toBe(true);
    // A second click while it runs: 409.
    const again = await req('POST', `${P}/proactive/run`, ALICE);
    expect(again.status).toBe(409);
    expect((await again.json() as any).error).toMatch(/already running/);
  });

  it('409 when off, and when the agent is paused or stopped', async () => {
    expect((await req('POST', `${P}/proactive/run`, ALICE)).status).toBe(409);
    await enable();
    await req('POST', `${P}/pause`, ALICE);
    const paused = await req('POST', `${P}/proactive/run`, ALICE);
    expect(paused.status).toBe(409);
    expect((await paused.json() as any).error).toMatch(/paused/);
    expect(mockRunPass).not.toHaveBeenCalled();
  });
});

describe('findings: list and act', () => {
  const T = (min: number) => new Date(Date.UTC(2026, 10, 20, 12, min));
  const finding = (id: string, over: Record<string, unknown> = {}) => ({
    id, agentId: AGENT, ownerId: ALICE, key: `gmail:${id}:deadline`, kind: 'deadline', status: 'open', snoozedUntil: null, source: 'gmail', sourceId: id,
    title: `Finding ${id}`, summary: 'Short summary', dueAt: null, action: { checklist: ['One'] }, escalatedAt: null, seenCount: 1, lastSeenAt: T(0), resolvedAt: null,
    createdAt: T(Number(id.slice(-2))), updatedAt: T(0), ...over,
  });
  const F = (n: number) => `f1d00000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

  beforeEach(() => {
    mockDb.namedAgentFinding.push(
      finding(F(1)), finding(F(2)), finding(F(3), { status: 'done' }), finding(F(4), { status: 'dismissed' }),
      finding(F(5), { status: 'snoozed', snoozedUntil: new Date(Date.now() + 3_600_000) }),
      finding(F(6), { status: 'snoozed', snoozedUntil: new Date(Date.now() - 60_000) }), // its snooze ran out
      finding(F(7), { agentId: OTHER_AGENT }),
    );
  });

  it('by status, newest first, with counts (an elapsed snooze reads as open); paginated by cursor', async () => {
    const page = await data(await req('GET', `${P}/findings?status=open`, ALICE));
    expect(page.findings.map((f: any) => f.id)).toEqual([F(6), F(2), F(1)]);
    expect(page.counts).toEqual({ open: 3, done: 1, dismissed: 1, snoozed: 1 });
    expect(page.findings[0]).toMatchObject({ status: 'open', snoozedUntil: null, kind: 'deadline', source: 'gmail', action: { checklist: ['One'] } });
    expect(page.findings[0]).not.toHaveProperty('key');
    const first = await data(await req('GET', `${P}/findings?status=all&limit=2`, ALICE));
    expect(first.findings.map((f: any) => f.id)).toEqual([F(6), F(5)]);
    const second = await data(await req('GET', `${P}/findings?status=all&limit=2&before=${encodeURIComponent(first.nextCursor)}`, ALICE));
    expect(second.findings.map((f: any) => f.id)).toEqual([F(4), F(3)]);
    expect((await data(await req('GET', `${P}/findings?status=dismissed`, ALICE))).findings.map((f: any) => f.id)).toEqual([F(4)]);
    expect((await req('GET', `${P}/findings?status=everything`, ALICE)).status).toBe(400);
  });

  it('mark done, dismiss, snooze (bounded) and reopen', async () => {
    const done = await data(await req('PATCH', `${P}/findings/${F(1)}`, ALICE, { status: 'done' }));
    expect(done).toMatchObject({ id: F(1), status: 'done' });
    expect(done.resolvedAt).toBeTruthy();
    expect((await data(await req('PATCH', `${P}/findings/${F(2)}`, ALICE, { status: 'dismissed' }))).status).toBe('dismissed');
    const snoozed = await data(await req('PATCH', `${P}/findings/${F(6)}`, ALICE, { status: 'snoozed', snoozeHours: 4 }));
    expect(snoozed.status).toBe('snoozed');
    expect(Math.abs(new Date(snoozed.snoozedUntil).getTime() - (Date.now() + 4 * 3_600_000))).toBeLessThan(60_000);
    expect((await req('PATCH', `${P}/findings/${F(6)}`, ALICE, { status: 'snoozed', snoozeHours: 24 * 30 })).status).toBe(400);
    const reopened = await data(await req('PATCH', `${P}/findings/${F(2)}`, ALICE, { status: 'open' }));
    expect(reopened).toMatchObject({ status: 'open', resolvedAt: null });
    expect((await req('PATCH', `${P}/findings/${F(1)}`, ALICE, { status: 'sent' })).status).toBe(400);
  });

  it('a finding of another agent (or another owner) is a 404', async () => {
    expect((await req('PATCH', `${P}/findings/${F(7)}`, ALICE, { status: 'done' })).status).toBe(404);
    expect((await req('PATCH', `${P}/findings/${F(1)}`, BOB, { status: 'done' })).status).toBe(404);
    expect(mockDb.namedAgentFinding.find((f) => f.id === F(7))!.status).toBe('open');
  });
});

describe('the managed schedule firing (coding/schedule.service.ts → proactiveScheduleDispatch)', () => {
  /** Friday 2026-11-20 12:05 in Toronto: the 12:00 slot. */
  const AT_SLOT = new Date('2026-11-20T17:05:00Z');

  it('ignores every other schedule (the caller carries on as before)', async () => {
    expect(await proactiveScheduleDispatch({ id: 'x', sessionId: CHAT, prompt: 'Summarise my inbox' })).toBeNull();
  });

  it('due → the pass runs (not a free-form turn) and the schedule moves to the next slot', async () => {
    await enable();
    const s = schedule()!;
    const out = await proactiveScheduleDispatch({ id: s.id, sessionId: CHAT, prompt: s.prompt }, { now: AT_SLOT });
    expect(out).toEqual({ started: true });
    expect(mockRunPass).toHaveBeenCalledWith(AGENT, ALICE, { trigger: 'schedule' });
    expect(new Date(schedule()!.nextRunAt).toISOString()).toBe('2026-11-20T21:00:00.000Z'); // 16:00 Toronto
  });

  it('not due (just ran / quiet hours) → skipped, re-paced, no pass', async () => {
    await enable();
    const s = schedule()!;
    mockDb.namedAgentProactive[0].lastPassAt = new Date('2026-11-20T17:01:00Z');
    expect(await proactiveScheduleDispatch({ id: s.id, sessionId: CHAT, prompt: s.prompt }, { now: AT_SLOT })).toEqual({ started: false, reason: 'proactive_not_due' });
    const night = new Date('2026-11-21T03:30:00Z');
    expect(await proactiveScheduleDispatch({ id: s.id, sessionId: CHAT, prompt: s.prompt }, { now: night })).toEqual({ started: false, reason: 'proactive_not_due' });
    expect(new Date(schedule()!.nextRunAt).toISOString()).toBe('2026-11-23T13:00:00.000Z'); // Monday 08:00, the morning pass
    expect(mockRunPass).not.toHaveBeenCalled();
  });

  it('a paused agent does not scan; an orphaned managed schedule is retired', async () => {
    await enable();
    const s = schedule()!;
    mockDb.namedAgent.find((a) => a.id === AGENT)!.status = 'paused';
    expect(await proactiveScheduleDispatch({ id: s.id, sessionId: CHAT, prompt: s.prompt }, { now: AT_SLOT })).toEqual({ started: false, reason: 'agent_paused' });
    mockDb.namedAgentProactive[0].enabled = false;
    expect(await proactiveScheduleDispatch({ id: s.id, sessionId: CHAT, prompt: s.prompt }, { now: AT_SLOT })).toEqual({ started: false, reason: 'proactive_off' });
    expect(schedule()).toMatchObject({ enabled: false, cancelledBy: 'machine' });
    expect(mockRunPass).not.toHaveBeenCalled();
  });
});
