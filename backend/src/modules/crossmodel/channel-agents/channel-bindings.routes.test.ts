/**
 * SUP-3 — channel bindings over real HTTP (the named-agents router: real zod
 * schemas, controller, service; prisma = the SUP-2 in-memory fake that
 * evaluates the service's WHERE clauses, JSONB containment included).
 *
 * Pins: the binding SHAPE (400s with the reason), PROVIDER CONFIGURED (an
 * unconfigured provider cannot bind), WATCH EXCLUSIVITY (one agent per
 * channel in watch mode, across owners — another owner's agent is never
 * named), OWNER-ONLY (404 for anyone else), CHILD accounts refused (403), the
 * access switches persisted, Teams capturing the owner's Entra id, removal,
 * and marking a memory fact shareable in channels.
 */

import type { FakeDb } from '../named-agents/named-agents.testkit';

let mockDb: FakeDb;
jest.mock('../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('../named-agents/named-agents.testkit');
  const { Prisma } = jest.requireActual('@prisma/client');
  return { __esModule: true, default: makeFakePrisma(() => mockDb, { dbNull: Prisma.DbNull }) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));
const mockTeamsMe: jest.Mock = jest.fn();
jest.mock('../microsoft/token-manager', () => ({ getValidMicrosoftToken: jest.fn(async () => ({ ok: true, token: 'graph-token', row: {} })) }));
jest.mock('../microsoft/graph-client', () => ({ graphRequest: (...a: unknown[]) => mockTeamsMe(...a) }));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from '../named-agents/named-agents.routes';
import { AppError } from '../../../middleware/app-error';
import { emptyDb } from '../named-agents/named-agents.testkit';

const ALICE = 'a11ce000-0000-4000-8000-000000000001';
const BOB = 'b0b00000-0000-4000-8000-000000000002';
const KID = 'c1d00000-0000-4000-8000-000000000006';
const ADMIN = 'ad300000-0000-4000-8000-000000000008';
const A1 = 'a9e00000-0000-4000-8000-000000000001';
const A2 = 'a9e00000-0000-4000-8000-000000000002';
const B1 = 'a9e00000-0000-4000-8000-000000000003';
const TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const OWNER_OID = '0d0d0d0d-1111-4222-8333-444444444444';

const ROLES: Record<string, { role: string; isChild?: boolean }> = {
  [ALICE]: { role: 'USER' }, [BOB]: { role: 'USER' }, [KID]: { role: 'USER', isChild: true }, [ADMIN]: { role: 'ADMIN' },
};

function seed(): FakeDb {
  const db = emptyDb();
  for (const [id, r] of Object.entries(ROLES)) db.user.push({ id, email: `${id.slice(0, 4)}@x.test`, role: r.role, isChild: !!r.isChild, isActive: true, deletedAt: null });
  const agent = (id: string, ownerId: string, name: string) => ({
    id, ownerId, name, description: '', emoji: null, color: null, instructions: '', toolGroups: null, model: null, modelSetById: null,
    approvalRules: null, readsUserMemory: false, status: 'active', statusChangedAt: null, homeChatId: null, lastHandoffAt: null,
    channelBindings: null, organizationId: null, archivedAt: null, createdAt: new Date(), updatedAt: new Date(),
  });
  db.namedAgent.push(agent(A1, ALICE, 'Ana'), agent(A2, ALICE, 'Max'), agent(B1, BOB, 'Bob’s bot'));
  db.namedAgentMemory.push({ id: 'aaaa0000-0000-4000-8000-000000000001', agentId: A1, ownerId: ALICE, key: 'office', value: 'Berlin', source: 'user', chatId: null, sharedAt: null, channelShareable: false, createdAt: new Date(), updatedAt: new Date() });
  return db;
}

let server: Server;
let base: string;
const ENV = { ...process.env };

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
  process.env = ENV;
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  mockDb = seed();
  process.env = { ...ENV, SLACK_BOT_TOKEN: 'xoxb-test', SLACK_SIGNING_SECRET: 'test-signing', TEAMS_BOT_APP_ID: '', TEAMS_BOT_APP_SECRET: '' };
  mockTeamsMe.mockReset();
  mockTeamsMe.mockResolvedValue({ id: OWNER_OID.toUpperCase() });
});

const req = (method: string, path: string, user: string | null, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
const json = async (res: Response | globalThis.Response): Promise<any> => (res as any).json();
const SLACK = { provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L', channelName: 'eng-help' };

describe('binding validation and the provider gate', () => {
  it('adds a Slack binding (mentions, no access by default) and lists it with the provider status', async () => {
    const res = await req('POST', `/named-agents/${A1}/channels`, ALICE, SLACK);
    expect(res.status).toBe(201);
    const data = (await json(res)).data;
    expect(data.bindings).toHaveLength(1);
    expect(data.bindings[0]).toMatchObject({ provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L', channelName: 'eng-help', mode: 'mentions', offerWork: false, allowedRequesters: [], access: { connectors: false, ownerMemory: false, coding: false } });
    expect(data.providers).toEqual([
      { id: 'slack', label: 'Slack', configured: true },
      { id: 'teams', label: 'Microsoft Teams', configured: false },
    ]);
    // Stored as the JSON array on the agent row.
    expect(mockDb.namedAgent.find((a) => a.id === A1)!.channelBindings).toHaveLength(1);
    const list = await json(await req('GET', `/named-agents/${A1}/channels`, ALICE));
    expect(list.data.bindings[0].id).toBe(data.bindings[0].id);
    expect(list.data.owner).toEqual({ slackPaired: false, teamsLinked: false });
  });

  it.each([
    [{ ...SLACK, channelId: 'D024BE91L' }, 400, /direct messages/],
    [{ ...SLACK, workspaceId: 'acme' }, 400, /Slack workspace id/],
    [{ ...SLACK, mode: 'mentions', offerWork: true }, 400, /Watch the channel/],
    [{ ...SLACK, allowedRequesters: ['somebody'] }, 400, /Slack member id/],
    [{ ...SLACK, access: { connectors: true, everything: true } }, 400, /Validation error/],
    [{ ...SLACK, provider: 'discord' }, 400, /Validation error/],
  ])('refuses a malformed binding %#', async (body, status, message) => {
    const res = await req('POST', `/named-agents/${A1}/channels`, ALICE, body);
    expect(res.status).toBe(status);
    expect(JSON.stringify(await json(res))).toMatch(message);
  });

  it('an unconfigured provider cannot be bound (the admin is told which variables are missing)', async () => {
    const body = { provider: 'teams', workspaceId: TENANT, channelId: '19:abc@thread.tacv2' };
    const user = await req('POST', `/named-agents/${A1}/channels`, ALICE, body);
    expect(user.status).toBe(400);
    expect((await json(user)).error).toMatch(/Microsoft Teams is not set up on this Digby yet\. Ask your administrator/);
    mockDb.namedAgent.push({ ...mockDb.namedAgent[0], id: 'a9e00000-0000-4000-8000-0000000000ad', ownerId: ADMIN, name: 'Admin agent' });
    const admin = await req('POST', '/named-agents/a9e00000-0000-4000-8000-0000000000ad/channels', ADMIN, body);
    expect((await json(admin)).error).toMatch(/Set TEAMS_BOT_APP_ID and TEAMS_BOT_APP_SECRET/);
  });

  it('a Teams binding on a configured instance captures the owner’s Entra id from their Microsoft 365 connection', async () => {
    process.env.TEAMS_BOT_APP_ID = 'app-id';
    process.env.TEAMS_BOT_APP_SECRET = 'app-secret';
    const res = await req('POST', `/named-agents/${A1}/channels`, ALICE, { provider: 'teams', workspaceId: TENANT, channelId: '19:abc@thread.tacv2', mode: 'watch', offerWork: true });
    expect(res.status).toBe(201);
    const data = (await json(res)).data;
    expect(data.bindings[0]).toMatchObject({ provider: 'teams', ownerExternalId: OWNER_OID, mode: 'watch', offerWork: true });
    expect(data.owner.teamsLinked).toBe(true);
    expect(mockTeamsMe).toHaveBeenCalledWith('graph-token', '/me', expect.objectContaining({ query: { $select: 'id' } }));
  });

  it('one agent cannot be in the same channel twice, and a binding cannot move channels', async () => {
    const first = (await json(await req('POST', `/named-agents/${A1}/channels`, ALICE, SLACK))).data.bindings[0];
    expect((await req('POST', `/named-agents/${A1}/channels`, ALICE, SLACK)).status).toBe(409);
    const moved = await req('PATCH', `/named-agents/${A1}/channels/${first.id}`, ALICE, { channelId: 'C999' });
    expect(moved.status).toBe(400);
    expect((await json(moved)).error).toMatch(/cannot change/);
  });
});

describe('watch exclusivity', () => {
  it('one agent per channel in watch mode — the owner’s own rival is named, another owner’s never is; mentions stay open', async () => {
    expect((await req('POST', `/named-agents/${A1}/channels`, ALICE, { ...SLACK, mode: 'watch' })).status).toBe(201);
    const own = await req('POST', `/named-agents/${A2}/channels`, ALICE, { ...SLACK, mode: 'watch' });
    expect(own.status).toBe(409);
    expect((await json(own)).error).toMatch(/^Ana already watches Slack #eng-help/);
    const other = await req('POST', `/named-agents/${B1}/channels`, BOB, { ...SLACK, mode: 'watch' });
    expect(other.status).toBe(409);
    const msg = (await json(other)).error;
    expect(msg).toMatch(/^Another agent already watches/);
    expect(msg).not.toMatch(/Ana/);
    // Mentions-only bindings on the same channel are fine.
    expect((await req('POST', `/named-agents/${A2}/channels`, ALICE, SLACK)).status).toBe(201);
    expect((await req('POST', `/named-agents/${B1}/channels`, BOB, SLACK)).status).toBe(201);
    // Switching a mentions binding to watch hits the same rule.
    const b = mockDb.namedAgent.find((a) => a.id === B1)!.channelBindings[0];
    expect((await req('PATCH', `/named-agents/${B1}/channels/${b.id}`, BOB, { mode: 'watch' })).status).toBe(409);
    // Once Ana stops watching, the channel is free.
    const a = mockDb.namedAgent.find((x) => x.id === A1)!.channelBindings[0];
    expect((await req('PATCH', `/named-agents/${A1}/channels/${a.id}`, ALICE, { mode: 'mentions' })).status).toBe(200);
    expect((await req('PATCH', `/named-agents/${B1}/channels/${b.id}`, BOB, { mode: 'watch', offerWork: true })).status).toBe(200);
  });

  it('an archived agent no longer holds the channel', async () => {
    await req('POST', `/named-agents/${A1}/channels`, ALICE, { ...SLACK, mode: 'watch' });
    mockDb.namedAgent.find((a) => a.id === A1)!.archivedAt = new Date();
    expect((await req('POST', `/named-agents/${A2}/channels`, ALICE, { ...SLACK, mode: 'watch' })).status).toBe(201);
  });
});

describe('owner-only and kids', () => {
  it('another user gets 404 on every binding route; a child account gets 403', async () => {
    const added = (await json(await req('POST', `/named-agents/${A1}/channels`, ALICE, SLACK))).data.bindings[0];
    for (const [m, p, b] of [
      ['GET', `/named-agents/${A1}/channels`, undefined],
      ['POST', `/named-agents/${A1}/channels`, SLACK],
      ['PATCH', `/named-agents/${A1}/channels/${added.id}`, { mode: 'watch' }],
      ['DELETE', `/named-agents/${A1}/channels/${added.id}`, undefined],
      ['PATCH', `/named-agents/${A1}/memories/aaaa0000-0000-4000-8000-000000000001`, { channelShareable: true }],
    ] as const) {
      expect({ m, p, status: (await req(m, p, BOB, b)).status }).toEqual({ m, p, status: 404 });
      expect({ m, p, status: (await req(m, p, KID, b)).status }).toEqual({ m, p, status: 403 });
    }
    expect(mockDb.namedAgent.find((a) => a.id === A1)!.channelBindings[0].mode).toBe('mentions');
  });

  it('a child account is refused by the service itself too (no route fence)', async () => {
    const { addChannelBinding } = await import('./channel-bindings.service');
    await expect(addChannelBinding({ id: KID, isChild: true }, A1, SLACK)).rejects.toMatchObject({ statusCode: 403 });
    mockDb.user.find((u) => u.id === KID)!.isChild = true;
    await expect(addChannelBinding({ id: KID }, A1, SLACK)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('access switches, removal and channel-shareable memory', () => {
  it('persists the channel-safe widening per binding, and removes a binding', async () => {
    const added = (await json(await req('POST', `/named-agents/${A1}/channels`, ALICE, { ...SLACK, mode: 'watch', offerWork: true, allowedRequesters: ['U024BE7LH'] }))).data.bindings[0];
    const res = await req('PATCH', `/named-agents/${A1}/channels/${added.id}`, ALICE, { access: { connectors: true } });
    expect(res.status).toBe(200);
    expect((await json(res)).data.bindings[0]).toMatchObject({ access: { connectors: true, ownerMemory: false, coding: false }, mode: 'watch', offerWork: true, allowedRequesters: ['U024BE7LH'] });
    expect(mockDb.activity.some((a) => a.action === 'agent.channel_binding_changed' && (a.metadata as any).widened?.includes('connectors'))).toBe(true);
    const del = await req('DELETE', `/named-agents/${A1}/channels/${added.id}`, ALICE);
    expect((await json(del)).data.bindings).toEqual([]);
    expect((await req('DELETE', `/named-agents/${A1}/channels/${added.id}`, ALICE)).status).toBe(404);
  });

  it('marks a memory fact shareable in channels', async () => {
    const res = await req('PATCH', `/named-agents/${A1}/memories/aaaa0000-0000-4000-8000-000000000001`, ALICE, { channelShareable: true });
    expect(res.status).toBe(200);
    expect((await json(res)).data.memories[0]).toMatchObject({ key: 'office', channelShareable: true });
    expect(mockDb.namedAgentMemory[0].channelShareable).toBe(true);
    expect((await req('PATCH', `/named-agents/${A2}/memories/aaaa0000-0000-4000-8000-000000000001`, ALICE, { channelShareable: true })).status).toBe(404);
  });
});
