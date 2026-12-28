/**
 * F1 chat capabilities (owner 2026-11-22: "everything is a chat") — the ROUTES
 * over real HTTP (app.listen(0) + fetch, the named-agents.routes.test.ts
 * idiom). The real router, zod schemas, controller, capability service and
 * named-agents.service (the lazy identity) run; prisma is the in-memory fake
 * of named-agents.testkit.ts, which evaluates the real WHERE clauses; the
 * other delegates (templates, channels, meetings, inbox watch, team, the
 * platform schedule switch, the context store) are mocked at their modules,
 * so this suite pins what the capability layer decides and hands over.
 *
 * Pins:
 *  - ELIGIBILITY per chat kind: plain yes; supervisor / project supervisor /
 *    coding session / archived / another chat's linked chat no; ghost and a
 *    live shared conversation keep templates but get no identity;
 *  - OWNER-ONLY (another user's chat and a missing one are the same 404) and
 *    KIDS refused (route + service); an inactive account is 401;
 *  - AVAILABILITY from the instance setup table: no Slack bot ⇒ no Slack row
 *    (an admin gets the "how"), meetings need the hosted browser, inbox watch
 *    needs Google or Microsoft 365, the ops lever stands identities down;
 *  - LAZY IDENTITY: the first reach / inbox-watch / team turn-on creates ONE
 *    protected identity whose home is THIS chat (no second chat, title kept,
 *    own memory scope), the template's instructions and tool limits carried;
 *    later turn-ons reuse it; an existing agent shows up as its home chat;
 *  - BACKGROUND pause / resume (plain chat: exactly the schedules it paused;
 *    identity: the identity's own pause);
 *  - TEMPLATES: save (instructions = template + chat), share, list, start;
 *  - every refusal in CHAT words.
 */

import type { FakeDb } from '../named-agents/named-agents.testkit';

let mockDb: FakeDb;
let mockMembers: Array<{ chatId: string }> = [];
jest.mock('../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('../named-agents/named-agents.testkit');
  const { Prisma } = jest.requireActual('@prisma/client');
  const client = makeFakePrisma(() => mockDb, { dbNull: Prisma.DbNull });
  client.chatMember = { count: async ({ where }: any) => mockMembers.filter((m) => m.chatId === where.chatId).length };
  client.inboundChannelSetting = { findMany: async () => [] };
  client.iMessageAgent = { count: async () => 0 };
  return { __esModule: true, default: client };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('../view/view-mode', () => ({
  isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN',
  resolveViewMode: async (u: any) => (String(u?.role || '').toUpperCase() === 'ADMIN' ? 'full' : 'minimal'),
}));
jest.mock('../named-agents/named-agent-ops', () => {
  const actual = jest.requireActual('../named-agents/named-agent-ops');
  return {
    ...actual,
    busyChatIds: async () => new Set(),
    listAgentSchedules: async (chatId: string) => mockSchedules.filter((s) => s.sessionId === chatId),
    stopAgentChatRun: async () => false,
    dropQueuedMessages: async () => 0,
    nudgeAgentQueue: async () => undefined,
    createAgentHomeChat: async () => { throw new Error('an adopted chat must never create a second home chat'); },
  };
});
const mockStore = new Map<string, any>();
jest.mock('../memory/context-store', () => ({
  CHAT_CAPABILITIES_STORE_KIND: 'chat-capabilities',
  storeGet: async (ns: string[], key: string) => mockStore.get(`${ns.join(':')}/${key}`) ?? null,
  storePut: async (ns: string[], key: string, value: any) => { mockStore.set(`${ns.join(':')}/${key}`, JSON.parse(JSON.stringify(value))); },
}));
const mockAssistants = {
  getAssistant: jest.fn(),
  createAssistant: jest.fn(),
  addShare: jest.fn(async () => ({ shares: [], visibility: 'shared' })),
  updateAssistant: jest.fn(async () => ({})),
  listAssistants: jest.fn(),
  listGallery: jest.fn(async () => ({ items: [] })),
  startAssistantChat: jest.fn(),
};
jest.mock('../assistants/assistants.service', () => mockAssistants);
const mockBindings = {
  listChannelBindings: jest.fn(async () => ({ bindings: [] })),
  addChannelBinding: jest.fn(async () => ({ bindings: [] })),
  removeChannelBinding: jest.fn(async () => ({ bindings: [] })),
};
jest.mock('../channel-agents/channel-bindings.service', () => mockBindings);
const mockMeetings = {
  getMeetingSettings: jest.fn(async () => ({ enabled: false, autoJoin: false })),
  updateMeetingSettings: jest.fn(async () => ({ enabled: true })),
  startMeeting: jest.fn(async () => ({ id: 'mtg-1' })),
};
jest.mock('../meetings/meetings.service', () => mockMeetings);
const mockProactive = {
  getProactive: jest.fn(),
  updateProactive: jest.fn(async () => ({})),
};
jest.mock('../named-agents/proactive/proactive.service', () => mockProactive);
const mockSourceAvailability = jest.fn();
jest.mock('../named-agents/proactive/proactive-sources', () => ({ sourceAvailability: (...a: unknown[]) => mockSourceAvailability(...a) }));
const mockTeam = {
  publishTargets: jest.fn(async () => [] as Array<{ id: string; name: string }>),
  getTeam: jest.fn(),
  publishAgent: jest.fn(async () => ({})),
  updateTeamSettings: jest.fn(async () => ({})),
  unpublishTeamAgent: jest.fn(async () => ({ unpublished: true })),
};
jest.mock('../named-agents/team/team.service', () => mockTeam);
const mockSetScheduleEnabled = jest.fn();
jest.mock('../platform/platform.service', () => ({ setChatScheduleEnabled: (...a: unknown[]) => mockSetScheduleEnabled(...a) }));
let mockSchedules: Array<{ id: string; sessionId: string; prompt: string; kind: 'once' | 'recurring'; enabled: boolean; nextRunAt: Date | null }> = [];

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './chat-capabilities.routes';
import { AppError } from '../../../middleware/app-error';
import { emptyDb } from '../named-agents/named-agents.testkit';
import { chatBlockFor, identityNameFor } from './chat-capabilities.service';
import { mentionsRetiredNouns } from './chat-words';

const ALICE = 'a11ce000-0000-4000-8000-000000000001';
const BOB = 'b0b00000-0000-4000-8000-000000000002';
const KID = 'c1d00000-0000-4000-8000-000000000006';
const ADMIN = 'ad300000-0000-4000-8000-000000000008';
const GONE = 'de1e7ed0-0000-4000-8000-000000000009';
const CHAT = '11111111-0000-4000-8000-000000000001';
const OTHER = '11111111-0000-4000-8000-000000000002';
const TEMPLATE = '22222222-0000-4000-8000-000000000001';
const TEAM_ORG = '33333333-0000-4000-8000-000000000001';
const MISSING = 'ffffffff-0000-4000-8000-00000000ffff';

const ROLES: Record<string, { role: string; isChild?: boolean }> = {
  [ALICE]: { role: 'USER' }, [BOB]: { role: 'USER' }, [KID]: { role: 'USER', isChild: true }, [ADMIN]: { role: 'ADMIN' }, [GONE]: { role: 'USER' },
};

const ENV_KEYS = [
  'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'TEAMS_BOT_APP_ID', 'TEAMS_BOT_APP_SECRET', 'BROWSER_SERVICE_ENABLED', 'BROWSER_SERVICE_SECRET',
  'MEETINGS_DISABLED', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_TOKEN_ENCRYPTION_KEY', 'MS_GRAPH_CLIENT_ID',
  'NAMED_AGENTS_DISABLED', 'INBOUND_EMAIL_SECRET', 'DIGBY_SMTP_USER', 'DIGBY_SMTP_PASS', 'DIGBY_INSTANCE',
];
const savedEnv: Record<string, string | undefined> = {};

function chatRow(over: Record<string, unknown> = {}) {
  return { id: CHAT, userId: ALICE, title: 'Billing questions', isSupervisor: false, isProjectSupervisor: false, ghostMode: false, assistantId: null, namedAgentId: null, archivedAt: null, systemPrompt: 'Answer billing questions briefly.', titlePinned: false, ...over };
}

function seed(): FakeDb {
  const db = emptyDb();
  for (const [id, r] of Object.entries(ROLES)) {
    db.user.push({ id, email: `${id.slice(0, 4)}@x.test`, role: r.role, isChild: !!r.isChild, isActive: id !== GONE, deletedAt: null });
  }
  db.crossModelChat.push(chatRow());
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
  app.use('/api/digby', router);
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
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/digby`;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  mockDb = seed();
  mockMembers = [];
  mockSchedules = [];
  mockStore.clear();
  jest.clearAllMocks();
  mockAssistants.getAssistant.mockRejectedValue(new AppError(404, 'Assistant not found'));
  mockProactive.getProactive.mockResolvedValue({ enabled: false, settings: { sources: { mail: false, calendar: false, documents: false } }, available: { mail: [], calendar: [], documents: [] }, counts: { open: 0 } });
  mockSourceAvailability.mockResolvedValue({ mail: [], calendar: [], documents: [] });
  mockTeam.publishTargets.mockResolvedValue([]);
  mockSetScheduleEnabled.mockResolvedValue({ schedule: {}, changed: true });
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

async function call(user: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const caps = (user: string, chatId = CHAT) => call(user, 'GET', `/chats/${chatId}/capabilities`);
const change = (user: string, body: unknown, chatId = CHAT) => call(user, 'POST', `/chats/${chatId}/capabilities`, body);

function slackOn() { process.env.SLACK_BOT_TOKEN = 'xoxb-test'; process.env.SLACK_SIGNING_SECRET = 'sig'; }
function googleOn() { process.env.GOOGLE_OAUTH_CLIENT_ID = 'id'; process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'secret'; process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'k'.repeat(64); }
function meetingsOn() { process.env.BROWSER_SERVICE_ENABLED = '1'; process.env.BROWSER_SERVICE_SECRET = 'shh'; }

describe('eligibility per chat kind', () => {
  it('a plain chat of mine is eligible', async () => {
    const r = await caps(ALICE);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ chatId: CHAT, eligible: true, template: { available: true, startedFrom: null, saved: null } });
    expect(r.body.data.reasonIfNot).toBeUndefined();
    expect(r.body.data.identity).toBeUndefined();
    expect(r.body.data.background).toEqual({ status: 'active', schedules: [] });
  });

  it.each([
    ['supervisor', { isSupervisor: true }],
    ['supervisor', { isProjectSupervisor: true }],
    ['coding', { codingState: { id: 'cs1' } }],
    ['archived', { archivedAt: new Date() }],
  ])('a %s chat is not eligible', async (reason, over) => {
    mockDb.crossModelChat[0] = chatRow(over);
    slackOn();
    const r = await caps(ALICE);
    expect(r.body.data).toMatchObject({ eligible: false, reasonIfNot: reason, template: { available: false } });
    expect(r.body.data.reach.slack).toMatchObject({ available: false, unavailableReason: reason });
    // …and every write refuses it in chat words.
    const w = await change(ALICE, { kind: 'reach.connect', provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L' });
    expect(w.status).toBe(409);
    expect(mentionsRetiredNouns(w.body.error)).toBe(false);
  });

  it("a chat that belongs to ANOTHER chat's identity (a channel thread) is not eligible", async () => {
    mockDb.namedAgent.push({ id: 'ag-home', ownerId: ALICE, name: 'Elsewhere', homeChatId: OTHER, status: 'active' });
    mockDb.crossModelChat.push(chatRow({ id: OTHER, namedAgentId: 'ag-home' }));
    mockDb.crossModelChat[0].namedAgentId = 'ag-home';
    const r = await caps(ALICE);
    expect(r.body.data).toMatchObject({ eligible: false, reasonIfNot: 'linked_chat' });
  });

  it('a ghost chat keeps templates and background but nobody can reach it', async () => {
    mockDb.crossModelChat[0].ghostMode = true;
    slackOn(); googleOn();
    mockTeam.publishTargets.mockResolvedValue([{ id: TEAM_ORG, name: 'Acme' }]);
    const r = await caps(ALICE);
    expect(r.body.data).toMatchObject({ eligible: true, template: { available: true } });
    expect(r.body.data.reach.slack).toMatchObject({ available: false, unavailableReason: 'ghost' });
    expect(r.body.data.inboxWatch).toMatchObject({ available: false, unavailableReason: 'ghost' });
    expect(r.body.data.team).toMatchObject({ available: false, unavailableReason: 'ghost' });
    const w = await change(ALICE, { kind: 'reach.connect', provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L' });
    expect(w.status).toBe(409);
    expect(mockDb.namedAgent).toHaveLength(0);
  });

  it('a live shared conversation gets no identity (shared chats stay owner-only)', async () => {
    mockMembers = [{ chatId: CHAT }];
    googleOn();
    const r = await caps(ALICE);
    expect(r.body.data.inboxWatch).toMatchObject({ available: false, unavailableReason: 'shared' });
    expect((await change(ALICE, { kind: 'inbox_watch.enable' })).status).toBe(409);
    expect(mockDb.namedAgent).toHaveLength(0);
  });

  it('pure pins: chatBlockFor and the identity name', () => {
    expect(chatBlockFor({ isSupervisor: false, isProjectSupervisor: false, archivedAt: null, namedAgentId: null, codingState: null }, false)).toBeNull();
    expect(chatBlockFor({ isSupervisor: false, isProjectSupervisor: false, archivedAt: null, namedAgentId: 'x', codingState: null }, true)).toBeNull();
    expect(identityNameFor('  Line one\nline two  ')).toBe('Line one line two');
    expect(identityNameFor('')).toBe('Chat');
    expect(identityNameFor('x'.repeat(200))).toHaveLength(80);
  });
});

describe('owner-only, kids, guests', () => {
  it("another user's chat and a missing chat are the same 404", async () => {
    const a = await caps(BOB);
    const b = await caps(ALICE, MISSING);
    expect([a.status, b.status]).toEqual([404, 404]);
    expect(a.body.error).toBe(b.body.error);
    expect((await change(BOB, { kind: 'background.pause' })).status).toBe(404);
  });

  it('a child account is refused on the capability routes (route fence) and a guest has no token', async () => {
    expect((await caps(KID)).status).toBe(403);
    expect((await change(KID, { kind: 'template.save' })).status).toBe(403);
    expect((await call(null, 'GET', `/chats/${CHAT}/capabilities`)).status).toBe(401);
  });

  it('an inactive account is 401', async () => {
    mockDb.crossModelChat[0].userId = GONE;
    expect((await caps(GONE)).status).toBe(401);
  });

  it('validation: an unknown kind or a bad id is a 400', async () => {
    expect((await change(ALICE, { kind: 'agent.create' })).status).toBe(400);
    expect((await call(ALICE, 'GET', '/chats/not-a-uuid/capabilities')).status).toBe(400);
  });
});

describe('availability from the instance setup table', () => {
  it('no Slack bot, no Teams bot, no hosted browser, no Google / Microsoft: nothing is offered — an admin gets the "how"', async () => {
    const user = await caps(ALICE);
    expect(user.body.data.reach.slack).toMatchObject({ available: false, enabled: false, unavailableReason: 'not_set_up' });
    expect(user.body.data.reach.slack.details.howToSetUp).toBeUndefined();
    expect(user.body.data.reach.teams.unavailableReason).toBe('not_set_up');
    expect(user.body.data.reach.meetings.unavailableReason).toBe('not_set_up');
    expect(user.body.data.inboxWatch).toMatchObject({ available: false, unavailableReason: 'not_set_up' });
    mockDb.crossModelChat[0].userId = ADMIN;
    const admin = await caps(ADMIN);
    expect(admin.body.data.reach.slack.details.howToSetUp).toEqual(expect.stringContaining('SLACK_BOT_TOKEN'));
    expect(admin.body.data.reach.slack.details.setupHref).toBe('/account?tab=admin');
    // Admin in Debug mode sees the ids behind the chat; a user never does.
    expect(admin.body.data.debug).toEqual({ identityId: null, templateId: null });
    expect(user.body.data.debug).toBeUndefined();
  });

  it('what the instance has set up is offered', async () => {
    slackOn(); meetingsOn(); googleOn();
    mockTeam.publishTargets.mockResolvedValue([{ id: TEAM_ORG, name: 'Acme' }]);
    const r = await caps(ALICE);
    expect(r.body.data.reach.slack).toMatchObject({ available: true, enabled: false, details: { channels: [] } });
    expect(r.body.data.reach.meetings).toMatchObject({ available: true, enabled: false });
    expect(r.body.data.inboxWatch).toMatchObject({ available: true, enabled: false });
    expect(r.body.data.team).toMatchObject({ available: true, published: false, targets: [{ id: TEAM_ORG, name: 'Acme' }] });
    // Email / WhatsApp / iMessage are account channels: reported, managed in Integrations.
    expect(r.body.data.reach.email.details).toEqual({ scope: 'account', manageHref: '/account?tab=integrations' });
  });

  it('no team to share to ⇒ the team section says so', async () => {
    const r = await caps(ALICE);
    expect(r.body.data.team).toMatchObject({ available: false, unavailableReason: 'no_team', targets: [] });
  });

  it('the ops lever (NAMED_AGENTS_DISABLED) stands identities down — in chat words', async () => {
    slackOn();
    process.env.NAMED_AGENTS_DISABLED = '1';
    const r = await caps(ALICE);
    expect(r.body.data.reach.slack).toMatchObject({ available: false, unavailableReason: 'switched_off' });
    const w = await change(ALICE, { kind: 'reach.connect', provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L' });
    expect(w.status).toBe(403);
    expect(mentionsRetiredNouns(w.body.error)).toBe(false);
    expect(mockDb.namedAgent).toHaveLength(0);
  });
});

describe('the protected identity is created lazily, underneath THIS chat', () => {
  it('the first reach.connect creates ONE identity homed on this chat; the next reuses it', async () => {
    slackOn(); meetingsOn();
    const w = await change(ALICE, { kind: 'reach.connect', provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L', channelName: 'billing' });
    expect(w.status).toBe(200);
    expect(mockDb.namedAgent).toHaveLength(1);
    const agent = mockDb.namedAgent[0];
    expect(agent).toMatchObject({ ownerId: ALICE, name: 'Billing questions', homeChatId: CHAT, readsUserMemory: false, status: 'active' });
    const chat = mockDb.crossModelChat.find((c) => c.id === CHAT)!;
    expect(chat).toMatchObject({ namedAgentId: agent.id, title: 'Billing questions', titlePinned: false });
    expect(mockDb.crossModelChat).toHaveLength(1); // no second "home" chat
    expect(mockBindings.addChannelBinding).toHaveBeenCalledWith(expect.objectContaining({ id: ALICE }), agent.id, expect.objectContaining({ provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L', channelName: 'billing' }));
    expect(w.body.data.identity).toEqual({ name: 'Billing questions' });
    expect(mockDb.activity.find((a) => a.action === 'agent.created')?.metadata).toEqual({ agentId: agent.id, adoptedChatId: CHAT });

    const m = await change(ALICE, { kind: 'reach.connect', provider: 'meetings' });
    expect(m.status).toBe(200);
    expect(mockDb.namedAgent).toHaveLength(1);
    expect(mockMeetings.updateMeetingSettings).toHaveBeenCalledWith(expect.anything(), agent.id, { autoJoin: true });
  });

  it('a chat started from a template carries the template instructions and tool limits into its identity', async () => {
    mockDb.crossModelChat[0].assistantId = TEMPLATE;
    googleOn();
    mockAssistants.getAssistant.mockResolvedValue({ id: TEMPLATE, name: 'Writer', emoji: '✍️', instructions: 'Write in our voice.', toolGroups: ['web', 'connector_google'], isOwner: true, starters: [], description: '', visibility: 'private', knowledge: [] });
    mockSourceAvailability.mockResolvedValue({ mail: ['google'], calendar: ['google'], documents: [] });
    const w = await change(ALICE, { kind: 'inbox_watch.enable' });
    expect(w.status).toBe(200);
    expect(mockDb.namedAgent[0]).toMatchObject({ instructions: 'Write in our voice.', toolGroups: ['web', 'connector_google'] });
    expect(mockProactive.updateProactive).toHaveBeenCalledWith(expect.anything(), mockDb.namedAgent[0].id, { enabled: true, sources: { mail: true, calendar: true } });
  });

  it('inbox watch with nothing connected is refused and creates nothing', async () => {
    googleOn();
    const w = await change(ALICE, { kind: 'inbox_watch.enable' });
    expect(w.status).toBe(400);
    expect(w.body.error).toMatch(/Connect your mail or calendar/);
    expect(mockProactive.updateProactive).not.toHaveBeenCalled();
    expect(mockDb.namedAgent).toHaveLength(0);
  });

  it('team.publish creates the identity, publishes it and opens it to everyone in the team', async () => {
    mockTeam.publishTargets.mockResolvedValue([{ id: TEAM_ORG, name: 'Acme' }]);
    const w = await change(ALICE, { kind: 'team.publish', organizationId: TEAM_ORG });
    expect(w.status).toBe(200);
    const id = mockDb.namedAgent[0].id;
    expect(mockTeam.publishAgent).toHaveBeenCalledWith(expect.anything(), id, { organizationId: TEAM_ORG });
    expect(mockTeam.updateTeamSettings).toHaveBeenCalledWith(expect.anything(), id, { defaultRole: 'collaborator' });
    await change(ALICE, { kind: 'team.publish', organizationId: TEAM_ORG, everyone: false });
    expect(mockTeam.updateTeamSettings).toHaveBeenLastCalledWith(expect.anything(), id, { defaultRole: 'none' });
  });

  it('a team the caller cannot share to is refused and creates nothing', async () => {
    mockTeam.publishTargets.mockResolvedValue([{ id: TEAM_ORG, name: 'Acme' }]);
    const w = await change(ALICE, { kind: 'team.publish', organizationId: MISSING });
    expect(w.status).toBe(404);
    expect(mockDb.namedAgent).toHaveLength(0);
    expect(mockTeam.publishAgent).not.toHaveBeenCalled();
  });

  it('an EXISTING agent shows up as its home chat with its settings on', async () => {
    slackOn(); googleOn();
    mockDb.namedAgent.push({ id: 'ag1', ownerId: ALICE, name: 'Inbox triage', homeChatId: CHAT, status: 'paused', organizationId: TEAM_ORG, toolGroups: null });
    mockDb.crossModelChat[0].namedAgentId = 'ag1';
    mockBindings.listChannelBindings.mockResolvedValue({ bindings: [{ id: 'b1', provider: 'slack', mode: 'mentions', channelId: 'C024BE91L', channelName: 'billing' }] } as any);
    mockProactive.getProactive.mockResolvedValue({ enabled: true, settings: { sources: { mail: true, calendar: false, documents: false } }, available: { mail: ['google'], calendar: ['google'], documents: [] }, counts: { open: 3 } });
    mockTeam.getTeam.mockResolvedValue({ published: true, organization: { id: TEAM_ORG, name: 'Acme' }, defaultRole: 'collaborator' });
    mockSchedules = [
      { id: 's1', sessionId: CHAT, prompt: 'Summarise the inbox', kind: 'recurring', enabled: true, nextRunAt: new Date('2026-11-23T08:00:00Z') },
      { id: 's2', sessionId: CHAT, prompt: '[PROACTIVE PASS] look around', kind: 'recurring', enabled: true, nextRunAt: null },
    ];
    const r = await caps(ALICE);
    expect(r.body.data).toMatchObject({
      eligible: true,
      identity: { name: 'Inbox triage' },
      reach: { slack: { available: true, enabled: true, details: { channels: [{ id: 'b1', name: 'billing', mode: 'mentions' }] } } },
      inboxWatch: { enabled: true, openItems: 3, connected: true, sources: { mail: { on: true, providers: ['google'] } } },
      team: { published: true, orgId: TEAM_ORG, role: 'owner', everyone: true },
      background: { status: 'paused' },
    });
    // The managed inbox-watch pacing schedule is not listed as background work.
    expect(r.body.data.background.schedules.map((s: any) => s.id)).toEqual(['s1']);
  });

  it('identity.rename changes the name others see, never the chat title', async () => {
    mockDb.namedAgent.push({ id: 'ag1', ownerId: ALICE, name: 'Old', homeChatId: CHAT, status: 'active' });
    mockDb.crossModelChat[0].namedAgentId = 'ag1';
    const w = await change(ALICE, { kind: 'identity.rename', name: 'Billing desk' });
    expect(w.status).toBe(200);
    expect(mockDb.namedAgent[0].name).toBe('Billing desk');
    expect(mockDb.crossModelChat[0].title).toBe('Billing questions');
  });

  it('reach.disconnect removes the connections of that provider; email is an account channel', async () => {
    mockDb.namedAgent.push({ id: 'ag1', ownerId: ALICE, name: 'x', homeChatId: CHAT, status: 'active' });
    mockDb.crossModelChat[0].namedAgentId = 'ag1';
    mockBindings.listChannelBindings.mockResolvedValue({ bindings: [{ id: 'b1', provider: 'slack' }, { id: 'b2', provider: 'teams' }, { id: 'b3', provider: 'slack' }] } as any);
    expect((await change(ALICE, { kind: 'reach.disconnect', provider: 'slack' })).status).toBe(200);
    expect(mockBindings.removeChannelBinding.mock.calls.map((c: any[]) => c[2])).toEqual(['b1', 'b3']);
    const e = await change(ALICE, { kind: 'reach.connect', provider: 'email' });
    expect(e.status).toBe(400);
    expect(e.body.error).toMatch(/Account → Integrations/);
  });

  it('a channel that cannot be bound is refused before any identity is created', async () => {
    slackOn();
    const w = await change(ALICE, { kind: 'reach.connect', provider: 'slack', workspaceId: 'not-a-team', channelId: 'nope' });
    expect(w.status).toBe(400);
    expect(mentionsRetiredNouns(w.body.error)).toBe(false);
    expect(mockDb.namedAgent).toHaveLength(0);
    expect(mockBindings.addChannelBinding).not.toHaveBeenCalled();
  });

  it("a delegated refusal is rewritten in chat words", async () => {
    slackOn();
    mockBindings.addChannelBinding.mockRejectedValueOnce(new AppError(400, 'An agent can be in up to 10 channels. Remove one to add another.'));
    const w = await change(ALICE, { kind: 'reach.connect', provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L' });
    expect(w.status).toBe(400);
    expect(w.body.error).toBe('A chat can be in up to 10 channels. Remove one to add another.');
  });
});

describe('background work', () => {
  it('a plain chat pauses exactly its enabled schedules and resume re-enables exactly those', async () => {
    mockDb.chatSchedule.push(
      { id: 's1', sessionId: CHAT, userId: ALICE, enabled: true },
      { id: 's2', sessionId: CHAT, userId: ALICE, enabled: false },
    );
    const p = await change(ALICE, { kind: 'background.pause' });
    expect(p.status).toBe(200);
    expect(mockSetScheduleEnabled).toHaveBeenCalledTimes(1);
    expect(mockSetScheduleEnabled).toHaveBeenCalledWith({ userId: ALICE, chatId: CHAT, scheduleId: 's1', enabled: false });
    expect(p.body.data.background.status).toBe('paused');
    mockSetScheduleEnabled.mockClear();
    const r = await change(ALICE, { kind: 'background.resume' });
    expect(r.body.data.background.status).toBe('active');
    expect(mockSetScheduleEnabled.mock.calls).toEqual([[{ userId: ALICE, chatId: CHAT, scheduleId: 's1', enabled: true }]]);
  });

  it('nothing scheduled ⇒ nothing to pause', async () => {
    const p = await change(ALICE, { kind: 'background.pause' });
    expect(p.status).toBe(409);
  });

  it('a chat with an identity pauses and resumes the identity itself', async () => {
    mockDb.namedAgent.push({ id: 'ag1', ownerId: ALICE, name: 'x', homeChatId: CHAT, status: 'active' });
    mockDb.crossModelChat[0].namedAgentId = 'ag1';
    expect((await change(ALICE, { kind: 'background.pause' })).body.data.background.status).toBe('paused');
    expect(mockDb.namedAgent[0].status).toBe('paused');
    expect((await change(ALICE, { kind: 'background.resume' })).body.data.background.status).toBe('active');
    expect(mockDb.namedAgent[0].status).toBe('active');
  });
});

describe('templates', () => {
  it('template.save makes a template from the chat (template + chat instructions, starters) and remembers it', async () => {
    mockDb.crossModelChat[0].assistantId = TEMPLATE;
    mockAssistants.getAssistant.mockImplementation(async (_v: any, id: string) => {
      if (id === TEMPLATE) return { id: TEMPLATE, name: 'Writer', emoji: '✍️', instructions: 'Write in our voice.', toolGroups: ['web'], isOwner: true, starters: ['Draft a post'], description: 'Brand voice', visibility: 'private', knowledge: [{ id: 'doc1' }] };
      return { id, name: 'Billing desk', emoji: null, isOwner: true, visibility: 'private' };
    });
    mockAssistants.createAssistant.mockResolvedValue({ id: 'tpl-new' });
    const w = await change(ALICE, { kind: 'template.save', name: 'Billing desk' });
    expect(w.status).toBe(200);
    expect(mockAssistants.createAssistant).toHaveBeenCalledWith(expect.objectContaining({ id: ALICE }), {
      name: 'Billing desk', description: 'Brand voice', emoji: '✍️',
      instructions: 'Write in our voice.\n\nAnswer billing questions briefly.',
      starters: ['Draft a post'], knowledgeDocumentIds: ['doc1'], toolGroups: ['web'],
    });
    expect(w.body.data.template).toMatchObject({ startedFrom: { id: TEMPLATE, name: 'Writer' }, saved: { id: 'tpl-new', name: 'Billing desk', visibility: 'private' } });
  });

  it('template.share shares the saved template by email, or to the gallery', async () => {
    mockStore.set(`${CHAT}:chat-capabilities/state`, { savedTemplateId: TEMPLATE });
    expect((await change(ALICE, { kind: 'template.share', email: 'friend@example.com' })).status).toBe(200);
    expect(mockAssistants.addShare).toHaveBeenCalledWith(expect.anything(), TEMPLATE, { email: 'friend@example.com', groupId: undefined });
    expect((await change(ALICE, { kind: 'template.share', gallery: true })).status).toBe(200);
    expect(mockAssistants.updateAssistant).toHaveBeenCalledWith(expect.anything(), TEMPLATE, { visibility: 'org', organizationId: null });
  });

  it('template.share without a saved template asks to save first', async () => {
    const w = await change(ALICE, { kind: 'template.share', email: 'friend@example.com' });
    expect(w.status).toBe(400);
  });

  it('GET /templates lists mine, shared, the gallery (deduped) — and a kid only gets what was shared', async () => {
    const t = (id: string, isOwner: boolean, visibility = 'private') => ({ id, name: id, emoji: null, description: '', starters: [], owner: { id: 'o', name: isOwner ? 'You' : 'Pat' }, isOwner, visibility });
    mockAssistants.listAssistants.mockResolvedValue({ mine: [t('m1', true)], shared: [t('s1', false, 'shared')], limit: 50 });
    mockAssistants.listGallery.mockResolvedValue({ items: [t('s1', false, 'org'), t('g1', false, 'org')] } as any);
    const r = await call(ALICE, 'GET', '/templates');
    expect(r.status).toBe(200);
    expect(r.body.data.mine.map((x: any) => x.id)).toEqual(['m1']);
    expect(r.body.data.gallery.map((x: any) => x.id)).toEqual(['g1']);
    expect(r.body.data.mine[0]).toMatchObject({ kind: 'template', ownerName: 'You', isOwner: true });
    mockAssistants.listGallery.mockClear();
    const kid = await call(KID, 'GET', '/templates');
    expect(kid.status).toBe(200);
    expect(mockAssistants.listGallery).not.toHaveBeenCalled();
    expect(kid.body.data.team).toEqual([]);
  });

  it('POST /chats/from-template/:id starts a chat from a template; an unknown id is a 404 in chat words', async () => {
    mockAssistants.startAssistantChat.mockResolvedValue({ chat: { id: OTHER }, assistant: { id: TEMPLATE, name: 'Writer', emoji: null, description: '', starters: ['Hi'] } });
    const r = await call(ALICE, 'POST', `/chats/from-template/${TEMPLATE}`);
    expect(r.status).toBe(201);
    expect(r.body.data).toEqual({ chatId: OTHER, kind: 'template', template: { name: 'Writer', emoji: null, description: '', starters: ['Hi'] } });
    mockAssistants.startAssistantChat.mockRejectedValueOnce(new AppError(404, 'Assistant not found'));
    const miss = await call(ALICE, 'POST', `/chats/from-template/${MISSING}`);
    expect(miss.status).toBe(404);
    expect(miss.body.error).toBe('Template not found');
  });

  it('meeting.join rejects missing link before creating an identity and delegates valid links to meetings.startMeeting', async () => {
    const prevEnabled = process.env.BROWSER_SERVICE_ENABLED;
    const prevSecret = process.env.BROWSER_SERVICE_SECRET;
    process.env.BROWSER_SERVICE_ENABLED = '1';
    process.env.BROWSER_SERVICE_SECRET = 'placeholder-value-for-meeting-test';
    try {
      const noUrl = await change(ALICE, { kind: 'meeting.join' });
      expect(noUrl.status).toBe(400);
      expect(mockDb.namedAgent).toHaveLength(0);
      expect(mockMeetings.startMeeting).not.toHaveBeenCalled();

      const ok = await change(ALICE, {
        kind: 'meeting.join',
        url: 'https://meet.google.com/abc-defg-hij',
        title: 'Sprint standup',
      });
      expect(ok.status).toBe(200);
      expect(mockMeetings.startMeeting).toHaveBeenCalledWith(
        expect.objectContaining({ id: ALICE }),
        expect.any(String),
        { url: 'https://meet.google.com/abc-defg-hij', title: 'Sprint standup' },
      );
    } finally {
      if (prevEnabled === undefined) delete process.env.BROWSER_SERVICE_ENABLED;
      else process.env.BROWSER_SERVICE_ENABLED = prevEnabled;
      if (prevSecret === undefined) delete process.env.BROWSER_SERVICE_SECRET;
      else process.env.BROWSER_SERVICE_SECRET = prevSecret;
    }
  });
});
