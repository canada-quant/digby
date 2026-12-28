/**
 * Phase 3C (G16) — Bot-Free Local Meeting Capture Service & HTTP Route tests:
 *  - start: creates platform='local', state='in_meeting' with zero hosted browser
 *    service, resolves agent/chat cleanly, enforces per-agent & per-owner live
 *    concurrency caps, refuses child accounts (403) and another user's resources (404);
 *  - Commitment Whispers: read-only lookup of active `open_loop` NamedAgentFinding
 *    rows matching meeting participants/title on /start and /lines, strictly
 *    owner-scoped (never leaks another user's or closed findings);
 *  - lines: bounded batch ingestion (max 100/request, max 2,000 chars/line) via
 *    meeting-transcript.ts, sanitizes control chars, updates transcriptLineCount,
 *    merges new speakers into participants, runs runIncrementalPass when threshold
 *    reached;
 *  - ownership enforcement: another user gets 404 on /lines and /finish;
 *  - finish: marks state='ended', endedAt, endReason='owner_stopped' and triggers
 *    Phase 1D finalizeMeeting (full summary + idempotent NamedAgentFinding open-loop
 *    commitments + bounded draft-only follow-up email, zero send tools, zero bot).
 */

import type { MeetingsDb } from './meetings.testkit';

let mockDb: MeetingsDb;
jest.mock('../../../config/database', () => {
  const { makeMeetingsPrisma } = jest.requireActual('./meetings.testkit');
  return { __esModule: true, default: makeMeetingsPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild
      ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' })
      : next(),
}));
jest.mock('../view/view-mode', () => ({
  isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN',
}));

const mockCreateChat = jest.fn();
jest.mock('./meeting-ops', () => {
  const actual = jest.requireActual('./meeting-ops');
  return {
    ...actual,
    createMeetingChat: (...a: unknown[]) => mockCreateChat(...a),
  };
});

let mockConfirmSeq = 0;
jest.mock('../platform/pending-confirmations', () => ({
  registerPendingConfirmation: jest.fn(async (input: any) => ({
    confirmationId: `cf_${++mockConfirmSeq}`,
    summary: input.summary,
    expiresInMinutes: 10_080,
    expiresAt: 0,
  })),
  consumePendingConfirmation: jest.fn(),
  CONFIRMATION_TTL_MS: 7 * 86_400_000,
}));

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import { AppError } from '../../../middleware/app-error';
import { __setActionGateDepsForTests } from '../action-rules/action-gate';
import { MEETING_LIMITS } from './meeting-limits';
import {
  appendLocalMeetingLines,
  findCommitmentWhispers,
  finishLocalMeeting,
  startLocalMeeting,
} from './local-meeting.service';
import router from './meetings.routes';
import { ADMIN, ALICE, BOB, KID, seedMeetingsDb } from './meetings.testkit';

const ROLES: Record<string, { role: string; isChild?: boolean }> = {
  [ALICE]: { role: 'USER' },
  [BOB]: { role: 'USER' },
  [KID]: { role: 'USER', isChild: true },
  [ADMIN]: { role: 'ADMIN' },
};

let server: Server;
let base: string;
let agentId: string;
let homeChatId: string;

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
  app.use('/api/digby', router);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error', details: err.issues });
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
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

const savedEnv = { ...process.env };

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/digby`;
});

afterAll(async () => {
  __setActionGateDepsForTests(null);
  process.env = savedEnv;
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  // Explicitly leave BROWSER_SERVICE_ENABLED unset — bot-free local capture needs NO browser service!
  delete process.env.BROWSER_SERVICE_ENABLED;
  delete process.env.BROWSER_SERVICE_SECRET;
  delete process.env.MEETINGS_DISABLED;
  delete process.env.NAMED_AGENTS_DISABLED;

  // Turn off per-agent remote-bot meeting settings to verify local capture works without remote bot opt-in.
  const s = seedMeetingsDb({ meetingsOff: true });
  mockDb = s.db;
  agentId = s.agentId;
  homeChatId = s.homeChatId;

  __setActionGateDepsForTests({
    loadRules: async () => ({ isChild: false, rules: [] }),
    loadAgentRules: async () => null,
    loadPolicy: async () => ({}),
    isGhost: async () => false,
  });

  mockCreateChat.mockReset().mockImplementation(async (ownerId: string, agent: { id: string }, title: string) => {
    const id = `c4a70000-0000-4000-8000-${String(mockDb.crossModelChat.length + 10).padStart(12, '0')}`;
    mockDb.crossModelChat.push({ id, userId: ownerId, namedAgentId: agent.id, title, ghostMode: false, archivedAt: null });
    return id;
  });
});

describe('Phase 3C (G16) — local meeting start, caps & whispers', () => {
  it('starts a bot-free local meeting without browser service, returns Commitment Whispers matching participants/title', async () => {
    const dueSoon = new Date('2026-12-05T17:00:00Z');
    const dueLater = new Date('2026-12-10T17:00:00Z');
    mockDb.namedAgentFinding.push(
      {
        id: 'f-dana-open',
        agentId,
        ownerId: ALICE,
        key: 'meeting:prev:action:1',
        kind: 'open_loop',
        status: 'open',
        source: 'meeting',
        sourceId: 'prev-1',
        title: 'Send revised SLA pricing to Dana Lee',
        summary: 'Owner: Alice · Due: 2026-12-05',
        dueAt: dueSoon,
        action: { owner: 'Dana Lee', participantEmails: ['dana@vendor.test'] },
        updatedAt: new Date('2026-12-01T10:00:00Z'),
      },
      {
        id: 'f-title-open',
        agentId,
        ownerId: ALICE,
        key: 'meeting:prev:action:2',
        kind: 'open_loop',
        status: 'open',
        source: 'gmail',
        sourceId: 'msg-2',
        title: 'Confirm Q4 Renewal discount tier',
        summary: 'Pending reply on renewal',
        dueAt: dueLater,
        action: null,
        updatedAt: new Date('2026-12-01T12:00:00Z'),
      },
      // Should be excluded: done status, wrong kind, unrelated topic, and Bob's finding
      {
        id: 'f-done',
        agentId,
        ownerId: ALICE,
        key: 'meeting:prev:action:3',
        kind: 'open_loop',
        status: 'done',
        source: 'meeting',
        sourceId: 'prev-1',
        title: 'Send NDA to Dana Lee',
        summary: '',
        dueAt: dueSoon,
        action: null,
        updatedAt: new Date('2026-12-01T09:00:00Z'),
      },
      {
        id: 'f-deadline',
        agentId,
        ownerId: ALICE,
        key: 'cal:1:deadline',
        kind: 'deadline',
        status: 'open',
        source: 'google_calendar',
        sourceId: 'e1',
        title: 'Dana Lee deadline',
        summary: '',
        dueAt: dueSoon,
        action: null,
        updatedAt: new Date('2026-12-01T09:00:00Z'),
      },
      {
        id: 'f-unrelated',
        agentId,
        ownerId: ALICE,
        key: 'gmail:9:open_loop',
        kind: 'open_loop',
        status: 'open',
        source: 'gmail',
        sourceId: 'm9',
        title: 'Book flights to Montreal',
        summary: '',
        dueAt: dueSoon,
        action: null,
        updatedAt: new Date('2026-12-01T09:00:00Z'),
      },
      {
        id: 'f-bob',
        agentId: 'b0b0a9e0-0000-4000-8000-0000000000b1',
        ownerId: BOB,
        key: 'meeting:bob:action:1',
        kind: 'open_loop',
        status: 'open',
        source: 'meeting',
        sourceId: 'bob-m1',
        title: 'Send pricing to Dana Lee for Q4 Renewal',
        summary: '',
        dueAt: dueSoon,
        action: { participantEmails: ['dana@vendor.test'] },
        updatedAt: new Date('2026-12-01T15:00:00Z'),
      },
    );

    const res = await call('POST', '/meetings/local/start', ALICE, {
      title: 'Q4 Renewal with Dana',
      participants: [{ name: 'Dana Lee', email: 'dana@vendor.test' }],
    });

    expect(res.status).toBe(201);
    expect(res.json.success).toBe(true);
    expect(res.json.data).toMatchObject({
      agentId,
      title: 'Q4 Renewal with Dana',
      state: 'in_meeting',
      platform: 'local',
      platformLabel: 'Local audio',
    });
    expect(typeof res.json.data.id).toBe('string');
    expect(typeof res.json.data.chatId).toBe('string');

    // Commitment whispers: Dana match ranked ahead of title match; done/deadline/unrelated/Bob excluded
    expect(res.json.data.whispers).toEqual([
      { id: 'f-dana-open', title: 'Send revised SLA pricing to Dana Lee', dueAt: dueSoon.toISOString() },
      { id: 'f-title-open', title: 'Confirm Q4 Renewal discount tier', dueAt: dueLater.toISOString() },
    ]);

    // DB row verification
    const row = mockDb.meeting.find((m) => m.id === res.json.data.id)!;
    expect(row).toMatchObject({
      ownerId: ALICE,
      agentId,
      platform: 'local',
      state: 'in_meeting',
      captionsSource: 'audio',
      urlRedacted: 'local://audio',
    });
    expect(row.joinedAt).toBeInstanceOf(Date);
    expect(mockDb.activity.map((a) => a.action)).toEqual(['agent.meeting_started']);
    // Read-only guarantee: findings count and statuses untouched
    expect(mockDb.namedAgentFinding).toHaveLength(6);
    expect(mockDb.namedAgentFinding.find((f) => f.id === 'f-dana-open')!.seenCount).toBeUndefined();
  });

  it('enforces per-agent and per-owner live concurrency caps', async () => {
    const first = await call('POST', '/meetings/local/start', ALICE, { title: 'Call 1', agentId });
    expect(first.status).toBe(201);

    // Same agent cannot start a second live meeting
    const dupAgent = await call('POST', '/meetings/local/start', ALICE, { title: 'Call 2', agentId });
    expect(dupAgent.status).toBe(409);
    expect(dupAgent.json.error).toMatch(/already in a meeting/);

    // Add 2 more agents to reach the per-owner cap (3)
    const a2 = 'a9e00000-0000-4000-8000-0000000000a2';
    const a3 = 'a9e00000-0000-4000-8000-0000000000a3';
    const a4 = 'a9e00000-0000-4000-8000-0000000000a4';
    mockDb.namedAgent.push(
      { id: a2, ownerId: ALICE, name: 'Agent 2', emoji: null, status: 'active', archivedAt: null, homeChatId: null },
      { id: a3, ownerId: ALICE, name: 'Agent 3', emoji: null, status: 'active', archivedAt: null, homeChatId: null },
      { id: a4, ownerId: ALICE, name: 'Agent 4', emoji: null, status: 'active', archivedAt: null, homeChatId: null },
    );

    expect((await call('POST', '/meetings/local/start', ALICE, { title: 'Call 2', agentId: a2 })).status).toBe(201);
    expect((await call('POST', '/meetings/local/start', ALICE, { title: 'Call 3', agentId: a3 })).status).toBe(201);

    const fourth = await call('POST', '/meetings/local/start', ALICE, { title: 'Call 4', agentId: a4 });
    expect(fourth.status).toBe(409);
    expect(fourth.json.error).toMatch(new RegExp(`up to ${MEETING_LIMITS.liveMeetingsPerOwner} meetings`));
  });

  it('refuses child accounts (403), ghost chats (409), MEETINGS_DISABLED (503), and another user\'s agent/chat (404)', async () => {
    expect((await call('POST', '/meetings/local/start', KID, { title: 'Kid call' })).status).toBe(403);
    await expect(startLocalMeeting({ id: KID }, { title: 'Kid call' })).rejects.toMatchObject({ statusCode: 403 });

    // Bob cannot attach to Alice's agent or home chat
    expect((await call('POST', '/meetings/local/start', BOB, { agentId })).status).toBe(404);
    expect((await call('POST', '/meetings/local/start', BOB, { chatId: homeChatId })).status).toBe(404);

    // Ghost chat refused
    const ghostId = 'c4a70000-0000-4000-8000-000000000099';
    mockDb.crossModelChat.push({ id: ghostId, userId: ALICE, namedAgentId: null, title: 'Ghost', ghostMode: true, archivedAt: null });
    expect((await call('POST', '/meetings/local/start', ALICE, { chatId: ghostId })).status).toBe(409);

    process.env.MEETINGS_DISABLED = '1';
    expect((await call('POST', '/meetings/local/start', ALICE, { title: 'Disabled' })).status).toBe(503);
  });

  it('auto-creates a Meeting Notes agent when owner has no agents yet', async () => {
    mockDb.namedAgent = [];
    const res = await call('POST', '/meetings/local/start', ALICE, { title: 'Ad-hoc call' });
    expect(res.status).toBe(201);
    expect(mockDb.namedAgent).toHaveLength(1);
    expect(mockDb.namedAgent[0]).toMatchObject({ ownerId: ALICE, name: 'Meeting Notes', status: 'active' });
    expect(res.json.data.agentId).toBe(mockDb.namedAgent[0].id);
  });
});

describe('Phase 3C (G16) — bounded batch lines ingestion & incremental extraction', () => {
  it('ingests sanitized lines, strips control chars, enforces bounds, and triggers runIncrementalPass at threshold', async () => {
    const started = await startLocalMeeting({ id: ALICE }, { title: 'Design review', agentId });

    // Seed an open-loop finding for Marcus (not initially in participants — will whisper once Marcus speaks!)
    mockDb.namedAgentFinding.push({
      id: 'f-marcus',
      agentId,
      ownerId: ALICE,
      key: 'meeting:old:marcus',
      kind: 'open_loop',
      status: 'open',
      source: 'meeting',
      sourceId: 'old-1',
      title: 'Share API migration timeline with Marcus Chen',
      summary: '',
      dueAt: null,
      action: { owner: 'Marcus Chen' },
      updatedAt: new Date(),
    });

    // Rejects > 100 lines per request (400) and > 2,000 chars per line (400)
    const tooMany = Array.from({ length: 101 }, (_, i) => ({ speaker: 'You', text: `line ${i}` }));
    expect((await call('POST', `/meetings/local/${started.id}/lines`, ALICE, { lines: tooMany })).status).toBe(400);
    expect(
      (await call('POST', `/meetings/local/${started.id}/lines`, ALICE, { lines: [{ speaker: 'You', text: 'a'.repeat(2001) }] })).status,
    ).toBe(400);
    expect((await call('POST', `/meetings/local/${started.id}/lines`, ALICE, { lines: [] })).status).toBe(400);

    // Control characters are sanitized cleanly on ingest
    const utilityChat = jest.fn(async () =>
      JSON.stringify({
        actionItems: [{ text: 'Send API migration timeline to Marcus', owner: 'Alice', due: '2026-12-10', line: 1 }],
        decisions: [{ text: 'Use local capture for all Mac calls', line: 2 }],
        openQuestions: ['Should we record system audio by default?'],
        note: 'Reviewed API migration and local capture rollout.',
      }),
    );

    const r1 = await appendLocalMeetingLines(
      { id: ALICE },
      started.id,
      {
        lines: [
          { speaker: 'Marcus\u0007 Chen\u0000', text: 'Hey\u0000 team,\r\nlet us review\u001b the timeline.\u2028', spokenAt: '2026-12-02T16:00:00Z' },
          { speaker: 'You', text: 'Sounds good, we will use local capture.' },
        ],
      },
      { finalizeDeps: { utilityChat } },
    );

    expect(r1.inserted).toBe(2);
    expect(r1.transcriptLineCount).toBe(2);
    expect(r1.incrementalPassRan).toBe(false); // below extractEveryLines (40)
    expect(utilityChat).not.toHaveBeenCalled();

    // Marcus Chen was merged into participants and triggered the whisper!
    expect(r1.whispers).toEqual([{ id: 'f-marcus', title: 'Share API migration timeline with Marcus Chen', dueAt: null }]);
    expect(mockDb.meetingTranscriptLine[0]).toMatchObject({
      meetingId: started.id,
      seq: 1,
      speaker: 'Marcus Chen',
      text: 'Hey team, let us review the timeline.',
      source: 'audio',
    });

    // Push 38 more lines to cross MEETING_LIMITS.extractEveryLines (40)
    const batch38 = Array.from({ length: 38 }, (_, i) => ({
      speaker: i % 2 === 0 ? 'You' : 'Marcus Chen',
      text: `Discussion point ${i + 3}`,
    }));
    const r2 = await appendLocalMeetingLines(
      { id: ALICE },
      started.id,
      { lines: batch38 },
      { finalizeDeps: { utilityChat } },
    );

    expect(r2.inserted).toBe(38);
    expect(r2.transcriptLineCount).toBe(40);
    expect(r2.incrementalPassRan).toBe(true);
    expect(utilityChat).toHaveBeenCalledTimes(1);

    const row = mockDb.meeting.find((m) => m.id === started.id)!;
    expect(row.extractedThrough).toBe(40);
    expect(row.actionItems).toEqual([
      expect.objectContaining({ text: 'Send API migration timeline to Marcus', owner: 'Alice' }),
    ]);
    // Transcript checkpoint posted to meeting chat once >= checkpointLines (30)
    expect(mockDb.crossModelMessage.some((m) => m.metadata?.kind === 'meeting_transcript')).toBe(true);
  });

  it('strictly enforces ownership on /lines and /finish (Bob gets 404 on Alice\'s meeting)', async () => {
    const started = await startLocalMeeting({ id: ALICE }, { title: 'Private sync', agentId });

    const bobLines = await call('POST', `/meetings/local/${started.id}/lines`, BOB, {
      lines: [{ speaker: 'Bob', text: 'Injected line' }],
    });
    expect(bobLines.status).toBe(404);
    expect(mockDb.meetingTranscriptLine).toHaveLength(0);

    const bobFinish = await call('POST', `/meetings/local/${started.id}/finish`, BOB);
    expect(bobFinish.status).toBe(404);
    expect(mockDb.meeting.find((m) => m.id === started.id)!.state).toBe('in_meeting');

    // Child account also blocked with 403
    expect(
      (await call('POST', `/meetings/local/${started.id}/lines`, KID, { lines: [{ speaker: 'Kit', text: 'Hi' }] })).status,
    ).toBe(403);
    expect((await call('POST', `/meetings/local/${started.id}/finish`, KID)).status).toBe(403);
  });
});

describe('Phase 3C (G16) — finish triggers Phase 1D finalizeMeeting & follow-through', () => {
  it('ends the local meeting, composes summary, upserts idempotent NamedAgentFinding open loops, and stages a single draft-only email', async () => {
    const started = await startLocalMeeting({ id: ALICE }, {
      title: 'Vendor Renewal Call',
      agentId,
      participants: [
        { name: 'Dana Lee', email: 'dana@vendor.test' },
        { name: 'Alice Moreau', email: 'alice@acme.test' },
      ],
    });

    await appendLocalMeetingLines({ id: ALICE }, started.id, {
      lines: [
        { speaker: 'Dana Lee', text: 'Can you send the updated order form by 2026-12-12?' },
        { speaker: 'You', text: 'Yes, I will send the updated order form by 2026-12-12 and we agreed on the annual tier.' },
      ],
    });

    const executeTool = jest.fn(async (_userId: string, tool: string, args: any) => {
      expect(tool).toBe('gmail_create_draft');
      return JSON.stringify({
        ok: true,
        ids: { draftId: 'draft-local-1', link: 'https://mail.google.com/mail/u/0/#drafts?compose=draft-local-1' },
        args,
      });
    });

    const utilityChat = jest.fn(async (messages: Array<{ content: string }>) => {
      if (messages[0].content.includes('notes a meeting assistant sends')) {
        return JSON.stringify({
          tldr: 'Agreed on the annual tier for the vendor renewal.',
          decisions: ['Move forward with the annual tier'],
          actionItems: [{ text: 'Send updated order form to Dana', owner: 'Alice', due: '2026-12-12' }],
          openQuestions: [],
        });
      }
      return JSON.stringify({
        actionItems: [{ text: 'Send updated order form to Dana', owner: 'Alice', due: '2026-12-12', line: 2 }],
        decisions: [{ text: 'Move forward with the annual tier', line: 2 }],
        openQuestions: [],
        note: 'Agreed on annual tier and order form date.',
      });
    });

    const finished = await finishLocalMeeting({ id: ALICE }, started.id, {
      finalizeDeps: {
        utilityChat,
        followThrough: {
          resolveMailProviders: async () => ['google'],
          ownerAddresses: async () => ['alice@acme.test'],
          executeTool,
        },
      },
    });

    expect(finished).toMatchObject({
      id: started.id,
      state: 'ended',
      endReason: 'owner_stopped',
      transcriptLineCount: 2,
      finalized: 'delivered',
    });
    expect(finished.summary).toContain('Vendor Renewal Call');
    expect(finished.summary).toContain('Local audio');
    expect(finished.summary).toContain('You stopped local recording.');

    // Phase 1D follow-through verified:
    // 1. Draft-only Gmail draft created for external attendee Dana (never send!)
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executeTool.mock.calls[0][1]).toBe('gmail_create_draft');
    expect(executeTool.mock.calls[0][2]).toMatchObject({ to: 'dana@vendor.test' });

    // 2. Idempotent NamedAgentFinding open_loop upserted
    const findings = mockDb.namedAgentFinding.filter((f) => f.source === 'meeting' && f.sourceId === started.id);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ownerId: ALICE,
      agentId,
      kind: 'open_loop',
      status: 'open',
      title: 'Send updated order form to Dana',
    });
    expect(findings[0].dueAt).toEqual(new Date('2026-12-12T17:00:00.000Z'));

    // 3. Summary + Follow-through staged posted to home chat
    const homeSummary = mockDb.crossModelMessage.find(
      (m) => m.chatId === homeChatId && m.metadata?.kind === 'meeting_summary',
    );
    expect(homeSummary).toBeDefined();
    expect(homeSummary!.content).toContain('**Follow-through staged**');
    expect(homeSummary!.content).toContain('Nothing was sent.');

    // 4. Subsequent /lines rejected with 409, repeated /finish is idempotent (no duplicate drafts/findings)
    await expect(
      appendLocalMeetingLines({ id: ALICE }, started.id, { lines: [{ speaker: 'You', text: 'Late line' }] }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const secondFinish = await finishLocalMeeting({ id: ALICE }, started.id, {
      finalizeDeps: { utilityChat, followThrough: { resolveMailProviders: async () => ['google'], executeTool } },
    });
    expect(secondFinish.finalized).toBe('skipped');
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(mockDb.namedAgentFinding.filter((f) => f.sourceId === started.id)).toHaveLength(1);

    // 5. Commitment whispers now discover this newly tracked open loop on a follow-up call with Dana!
    const whispers = await findCommitmentWhispers(ALICE, {
      title: 'Check-in',
      participants: [{ name: 'Dana Lee', email: 'dana@vendor.test' }],
    });
    expect(whispers).toHaveLength(1);
    expect(whispers[0].title).toBe('Send updated order form to Dana');
  });
});
