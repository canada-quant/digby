/**
 * SUP-4 — the meetings ROUTES over real HTTP (app.listen(0) + fetch, the
 * SUP-2 idiom). The real router, zod schemas, validate middleware,
 * controller and service run; prisma is the in-memory fake
 * (meetings.testkit.ts) evaluating the service's WHERE clauses; the browser
 * service, the meeting chat creation and the pump are mocked.
 *
 * Pins:
 *  - CHILD accounts get 403 on every route (and from the service itself);
 *  - OWNER-ONLY: another user's agent or meeting is a 404 on every route;
 *  - SEND NOW: link validation (only Meet / Zoom / Teams), the agent must be
 *    active, one live meeting per agent, the instance must have the browser
 *    service; the guest name, the announcement (admin-configurable, default
 *    on), the stored URL vs the redacted one returned; nothing joins without
 *    this explicit call or the calendar opt-in;
 *  - GET with the transcript (paginated), LEAVE (with the summary gated as a
 *    public post), the per-agent SETTINGS (opt-in off by default, bounds, the
 *    audio fallback needs the admin switch), the ADMIN announce switch.
 */

import type { MeetingsDb } from './meetings.testkit';

let mockDb: MeetingsDb;
jest.mock('../../../config/database', () => {
  const { makeMeetingsPrisma } = jest.requireActual('./meetings.testkit');
  return { __esModule: true, default: makeMeetingsPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
jest.mock('../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));
const mockCreateChat = jest.fn();
const mockPublicPost = jest.fn();
jest.mock('./meeting-ops', () => {
  const actual = jest.requireActual('./meeting-ops');
  return {
    ...actual,
    createMeetingChat: (...a: unknown[]) => mockCreateChat(...a),
    publicPostAllowed: (...a: unknown[]) => mockPublicPost(...a),
  };
});
const mockStartPump = jest.fn();
jest.mock('./meeting-pump', () => ({ ...jest.requireActual('./meeting-pump'), startPumpInBackground: (...a: unknown[]) => mockStartPump(...a) }));
const mockSummaryForChat = jest.fn();
jest.mock('./meeting-finalize', () => ({ ...jest.requireActual('./meeting-finalize'), summaryForMeetingChat: (...a: unknown[]) => mockSummaryForChat(...a) }));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import { AppError } from '../../../middleware/app-error';
import { __setMeetingClientForTests, type MeetingClient } from './meeting-client';
import router from './meetings.routes';
import { ADMIN, ALICE, BOB, KID, seedMeetingsDb } from './meetings.testkit';
import { startMeeting } from './meetings.service';

const ROLES: Record<string, { role: string; isChild?: boolean }> = {
  [ALICE]: { role: 'USER' }, [BOB]: { role: 'USER' }, [KID]: { role: 'USER', isChild: true }, [ADMIN]: { role: 'ADMIN' },
};
const MEET = 'https://meet.google.com/abc-defg-hij';
const ZOOM = 'https://zoom.us/j/81234567890?pwd=FAKEpasscode';
const OTHER_MEETING = 'e0000000-0000-4000-8000-0000000000ee';

let server: Server;
let base: string;
let agentId: string;
let homeChatId: string;
const starts: Array<{ id: string; payload: any }> = [];
const leaves: Array<{ id: string; message: string | null | undefined }> = [];
const client: MeetingClient = {
  start: jest.fn(async (id: string, payload: any) => { starts.push({ id, payload }); return { ok: true as const, data: { state: 'starting', existing: false } }; }),
  events: jest.fn(),
  chat: jest.fn(),
  leave: jest.fn(async (id: string, opts?: { message?: string | null }) => { leaves.push({ id, message: opts?.message }); return { ok: true as const, data: { ok: true as const } }; }),
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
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

async function call(method: string, path: string, user: string | null, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const saved = { ...process.env };
beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/crossmodel`;
  __setMeetingClientForTests(client);
});
afterAll(async () => {
  __setMeetingClientForTests(null);
  process.env = saved;
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  process.env.BROWSER_SERVICE_ENABLED = '1';
  process.env.BROWSER_SERVICE_SECRET = 'test-secret';
  delete process.env.MEETINGS_DISABLED;
  delete process.env.MEETINGS_AUDIO_FALLBACK_ENABLED;
  const s = seedMeetingsDb();
  mockDb = s.db;
  agentId = s.agentId;
  homeChatId = s.homeChatId;
  starts.length = 0;
  leaves.length = 0;
  mockCreateChat.mockReset().mockImplementation(async (ownerId: string, agent: { id: string }, title: string) => {
    const id = `c4a70000-0000-4000-8000-${String(mockDb.crossModelChat.length).padStart(12, '0')}`;
    mockDb.crossModelChat.push({ id, userId: ownerId, namedAgentId: agent.id, title, ghostMode: false });
    return id;
  });
  mockPublicPost.mockReset().mockResolvedValue({ allowed: true, why: null });
  mockStartPump.mockReset();
  mockSummaryForChat.mockReset().mockResolvedValue('Notes: Meeting notes\nTL;DR: We planned Q3.');
  // Bob has a meeting of his own (for the 404 checks).
  mockDb.namedAgent.push({ id: 'b0b0a9e0-0000-4000-8000-0000000000b1', ownerId: BOB, name: "Bob's agent", status: 'active', archivedAt: null });
  mockDb.meeting.push({ id: OTHER_MEETING, ownerId: BOB, agentId: 'b0b0a9e0-0000-4000-8000-0000000000b1', platform: 'zoom', url: ZOOM, urlRedacted: 'https://zoom.us/j/812…890?pwd=[redacted]', state: 'joined', title: '', source: 'manual', transcriptLineCount: 0, createdAt: new Date(), participants: null, actionItems: null, decisions: null, segmentNotes: null });
});

const routes = (meetingId: string) => [
  ['GET', '/meetings/meta'],
  ['PUT', '/meetings/admin', { announceOnJoin: false }],
  ['GET', `/named-agents/${agentId}/meetings`],
  ['POST', `/named-agents/${agentId}/meetings`, { url: MEET }],
  ['GET', `/named-agents/${agentId}/meetings/upcoming`],
  ['GET', `/named-agents/${agentId}/meeting-settings`],
  ['PUT', `/named-agents/${agentId}/meeting-settings`, { autoJoin: true }],
  ['GET', `/meetings/${meetingId}`],
  ['POST', `/meetings/${meetingId}/leave`, {}],
] as Array<[string, string, unknown?]>;

describe('access', () => {
  it('a child account is refused on every route', async () => {
    for (const [m, p, b] of routes(OTHER_MEETING)) {
      const r = await call(m, p, KID, b);
      expect([m, p, r.status]).toEqual([m, p, 403]);
      expect(r.json).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
    // …and by the service itself, whatever the route layer did.
    await expect(startMeeting({ id: KID, isChild: true }, agentId, { url: MEET })).rejects.toMatchObject({ statusCode: 403 });
    await expect(startMeeting({ id: KID }, agentId, { url: MEET })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("owner-only: Bob gets 404 on Alice's agent, Alice gets 404 on Bob's meeting", async () => {
    for (const [m, p, b] of routes(OTHER_MEETING).filter(([, p]) => p.includes('/named-agents/'))) {
      expect([m, p, (await call(m, p, BOB, b)).status]).toEqual([m, p, 404]);
    }
    expect((await call('GET', `/meetings/${OTHER_MEETING}`, ALICE)).status).toBe(404);
    expect((await call('POST', `/meetings/${OTHER_MEETING}/leave`, ALICE, {})).status).toBe(404);
    expect(leaves).toEqual([]);
    expect(starts).toEqual([]);
  });

  it('the admin switch is admin-only', async () => {
    expect((await call('PUT', '/meetings/admin', ALICE, { announceOnJoin: false })).status).toBe(403);
    expect((await call('PUT', '/meetings/admin', ADMIN, { announceOnJoin: false })).json.data).toEqual({ announceOnJoin: false });
    expect(mockDb.systemSetting).toEqual([expect.objectContaining({ key: 'meetings.announce_on_join', value: 'off' })]);
  });
});

describe('send to a meeting now', () => {
  it('validates the link and the title', async () => {
    for (const url of ['', 'https://example.test/meeting', 'https://meet.google.com.evil.test/abc-defg-hij', 'not a link']) {
      expect((await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url })).status).toBe(400);
    }
    expect((await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url: MEET, title: 'two\nlines' })).status).toBe(400);
    expect(starts).toEqual([]);
  });

  it('starts: meeting chat owned by the agent, guest name, announcement, redacted link out, full link stored', async () => {
    const r = await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url: ZOOM, title: 'Client sync' });
    expect(r.status).toBe(201);
    expect(r.json.data).toMatchObject({ platform: 'zoom', platformLabel: 'Zoom', title: 'Client sync', state: 'joining', live: true, source: 'manual', urlRedacted: 'https://zoom.us/j/812…890?pwd=[redacted]' });
    expect(JSON.stringify(r.json)).not.toContain('FAKEpasscode');
    const row = mockDb.meeting.find((m) => m.id === r.json.data.id)!;
    expect(row.url).toBe(ZOOM);
    expect(mockCreateChat).toHaveBeenCalledWith(ALICE, expect.objectContaining({ id: agentId }), '📝 Note taker · Client sync');
    expect(row.chatId).toBe(r.json.data.chatId);
    expect(starts).toHaveLength(1);
    expect(starts[0].payload).toMatchObject({
      platform: 'zoom',
      url: ZOOM,
      botName: 'Digby (notes for Alice)',
      announce: 'Hi, I\'m Digby, taking notes for Alice. Say or type "Digby leave" to remove me.',
      wakeWords: ['digby'],
      captions: true,
      audioFallback: false,
    });
    expect(mockStartPump).toHaveBeenCalledWith(row.id);
    expect(mockDb.activity.map((a) => a.action)).toEqual(['agent.meeting_started']);
  });

  it('no announcement when the admin turned it off', async () => {
    mockDb.systemSetting.push({ key: 'meetings.announce_on_join', value: 'off' });
    await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url: MEET });
    expect(starts[0].payload.announce).toBeNull();
  });

  it('refused while paused, while already in a meeting, or without the browser service', async () => {
    mockDb.namedAgent[0].status = 'paused';
    expect((await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url: MEET })).status).toBe(409);
    mockDb.namedAgent[0].status = 'active';
    expect((await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url: MEET })).status).toBe(201);
    const again = await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url: ZOOM });
    expect(again.status).toBe(409);
    expect(again.json.error).toMatch(/already in a meeting/);
    delete process.env.BROWSER_SERVICE_ENABLED;
    mockDb.meeting = mockDb.meeting.filter((m) => m.ownerId !== ALICE);
    const off = await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url: MEET });
    expect(off.status).toBe(503);
    expect(off.json.error).toMatch(/browser service/);
  });

  it('a browser service that cannot start it leaves a failed record and a clear error', async () => {
    (client.start as jest.Mock).mockResolvedValueOnce({ ok: false, status: 503, error: 'at capacity' });
    const r = await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url: MEET });
    expect(r.status).toBe(503);
    const row = mockDb.meeting.find((m) => m.ownerId === ALICE)!;
    expect(row).toMatchObject({ state: 'failed', endReason: 'error' });
    expect(row.summaryPostedAt).toBeInstanceOf(Date); // the owner saw the error; no notice later
  });
});

describe('reading, leaving and settings', () => {
  async function started() {
    const r = await call('POST', `/named-agents/${agentId}/meetings`, ALICE, { url: MEET, title: 'Q3' });
    return r.json.data.id as string;
  }

  it('lists and gets a meeting with its transcript, paginated', async () => {
    const id = await started();
    const m = mockDb.meeting.find((x) => x.id === id)!;
    Object.assign(m, { state: 'joined', joinedAt: new Date(), transcriptLineCount: 3, actionItems: [{ text: 'Bo sends the deck', owner: 'Bo' }], participants: [{ name: 'Bo', firstSeenAt: 'x' }], segmentNotes: [{ note: 'n', openQuestions: ['Who tells marketing?'] }] });
    for (let i = 1; i <= 3; i += 1) mockDb.meetingTranscriptLine.push({ id: `l${i}`, meetingId: id, seq: i, speaker: 'Bo', text: `line ${i}`, source: 'captions', spokenAt: new Date(i * 1000) });
    const list = await call('GET', `/named-agents/${agentId}/meetings`, ALICE);
    expect(list.json.data.meetings).toHaveLength(1);
    expect(list.json.data.meetings[0]).toMatchObject({ id, live: true, transcriptLineCount: 3, actionItemCount: 1, participantCount: 1 });
    const got = await call('GET', `/meetings/${id}?after=1`, ALICE);
    expect(got.json.data.transcript.lines.map((l: any) => l.text)).toEqual(['line 2', 'line 3']);
    expect(got.json.data).toMatchObject({ actionItems: [{ text: 'Bo sends the deck', owner: 'Bo' }], openQuestions: ['Who tells marketing?'] });
    expect(got.json.data.url).toBeUndefined();
  });

  it('leave: tells the browser service, posting the summary first only when it passes the public_post gate', async () => {
    const id = await started();
    mockDb.meeting.find((x) => x.id === id)!.state = 'joined';
    const r = await call('POST', `/meetings/${id}/leave`, ALICE, { postSummary: true });
    expect(r.status).toBe(200);
    expect(r.json.data.state).toBe('leaving');
    expect(leaves).toEqual([{ id, message: 'Notes: Meeting notes\nTL;DR: We planned Q3.' }]);
    expect(mockPublicPost).toHaveBeenCalledWith(expect.objectContaining({ ownerId: ALICE, text: 'Notes: Meeting notes\nTL;DR: We planned Q3.' }));

    const id2 = mockDb.meeting.find((x) => x.id === id)!;
    Object.assign(id2, { state: 'joined' });
    mockPublicPost.mockResolvedValueOnce({ allowed: false, why: 'Content check: a phone number' });
    leaves.length = 0;
    await call('POST', `/meetings/${id}/leave`, ALICE, { postSummary: true });
    expect(leaves).toEqual([{ id, message: null }]);
    expect(mockDb.crossModelMessage.some((m) => /did not post the summary/.test(m.content))).toBe(true);
  });

  it('leave without a summary by default; idempotent once over', async () => {
    const id = await started();
    mockDb.meeting.find((x) => x.id === id)!.state = 'joined';
    await call('POST', `/meetings/${id}/leave`, ALICE, {});
    expect(leaves).toEqual([{ id, message: null }]);
    expect(mockSummaryForChat).not.toHaveBeenCalled();
    mockDb.meeting.find((x) => x.id === id)!.state = 'ended';
    leaves.length = 0;
    expect((await call('POST', `/meetings/${id}/leave`, ALICE, {})).status).toBe(200);
    expect(leaves).toEqual([]);
  });

  it('settings: opt-in OFF by default, bounds enforced, audio fallback needs the admin switch', async () => {
    const d = await call('GET', `/named-agents/${agentId}/meeting-settings`, ALICE);
    expect(d.json.data).toEqual({
      autoJoin: false, leadMinutes: 1, onlyIfOrganizer: false, onlyWithExternal: false, keyword: '', answerQuestions: true,
      postSummaryInMeeting: false, emailSummary: false, allowConnectors: false, allowOwnerMemory: false, audioFallback: false,
    });
    expect((await call('PUT', `/named-agents/${agentId}/meeting-settings`, ALICE, { leadMinutes: 16 })).status).toBe(400);
    expect((await call('PUT', `/named-agents/${agentId}/meeting-settings`, ALICE, { keyword: 'x'.repeat(101) })).status).toBe(400);
    expect((await call('PUT', `/named-agents/${agentId}/meeting-settings`, ALICE, { unknown: true })).status).toBe(400);
    expect((await call('PUT', `/named-agents/${agentId}/meeting-settings`, ALICE, {})).status).toBe(400);
    const up = await call('PUT', `/named-agents/${agentId}/meeting-settings`, ALICE, { autoJoin: true, leadMinutes: 2, onlyWithExternal: true, keyword: 'client' });
    expect(up.json.data).toMatchObject({ autoJoin: true, leadMinutes: 2, onlyWithExternal: true, keyword: 'client' });
    expect(mockDb.namedAgentMeetingSettings[0]).toMatchObject({ agentId, ownerId: ALICE, autoJoin: true });
    expect((await call('PUT', `/named-agents/${agentId}/meeting-settings`, ALICE, { audioFallback: true })).status).toBe(400);
    process.env.MEETINGS_AUDIO_FALLBACK_ENABLED = '1';
    expect((await call('PUT', `/named-agents/${agentId}/meeting-settings`, ALICE, { audioFallback: true })).json.data.audioFallback).toBe(true);
    expect(mockDb.activity.filter((a) => a.action === 'agent.meeting_settings')).toHaveLength(2);
    expect(mockDb.namedAgent[0].channelBindings).toBeUndefined(); // never the SUP-3 field
  });

  it('meta says whether meetings are available and why not', async () => {
    expect((await call('GET', '/meetings/meta', ALICE)).json.data).toMatchObject({ available: true, announceOnJoin: true, isAdmin: false, platforms: [{ id: 'meet' }, { id: 'zoom' }, { id: 'teams' }] });
    delete process.env.BROWSER_SERVICE_SECRET;
    expect((await call('GET', '/meetings/meta', ALICE)).json.data).toMatchObject({ available: false, unavailableReason: expect.stringMatching(/BROWSER_SERVICE_SECRET/) });
  });
});
