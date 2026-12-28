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
jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: jest.fn(async () => JSON.stringify({ tldr: 'Auto summary.', decisions: [], actionItems: [], openQuestions: [] })),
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
const mockPostChatNote = jest.fn();
jest.mock('./meeting-ops', () => {
  const actual = jest.requireActual('./meeting-ops');
  return {
    ...actual,
    createMeetingChat: (...a: unknown[]) => mockCreateChat(...a),
    postChatNote: (...a: unknown[]) => mockPostChatNote(...a),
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
import { finalizeMeeting } from './meeting-finalize';
import { MEETING_LIMITS } from './meeting-limits';
import {
  appendLocalMeetingLines,
  findCommitmentWhispers,
  finishLocalMeeting,
  matchCommitmentWhispers,
  normalizeLocalParticipants,
  parseSpokenAt,
  startLocalMeeting,
  sweepStaleLocalMeetings,
  waitForLocalMeetingBackground,
} from './local-meeting.service';
import { runMeetingsCronOnce } from './meetings.cron';
import { appendTranscriptLines, mergeMeetingParticipants } from './meeting-transcript';
import router from './meetings.routes';
import prisma from '../../../config/database';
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

  // Turn off per-agent remote-bot meeting auto-join to verify local capture works without remote bot opt-in.
  const s = seedMeetingsDb();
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

  const realOps = jest.requireActual('./meeting-ops');
  mockPostChatNote.mockReset().mockImplementation((...a: unknown[]) => realOps.postChatNote(...a));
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

    // Push 38 more lines to cross MEETING_LIMITS.extractEveryLines (40) — non-blocking by default!
    let resolveExtract!: (val: string) => void;
    const deferredExtract = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveExtract = resolve;
        }),
    );
    const batch38 = Array.from({ length: 38 }, (_, i) => ({
      speaker: i % 2 === 0 ? 'You' : 'Marcus Chen',
      text: `Discussion point ${i + 3}`,
    }));
    const r2 = await appendLocalMeetingLines(
      { id: ALICE },
      started.id,
      { lines: batch38 },
      { finalizeDeps: { utilityChat: deferredExtract } },
    );

    // /lines returned immediately without waiting on the deferred LLM promise!
    expect(r2.inserted).toBe(38);
    expect(r2.transcriptLineCount).toBe(40);
    expect(r2.incrementalPassRan).toBe(false);
    expect(r2.incrementalPassScheduled).toBe(true);
    // Let background DB lookups reach the LLM call
    await new Promise((r) => setImmediate(r));
    expect(deferredExtract).toHaveBeenCalledTimes(1);

    resolveExtract(
      JSON.stringify({
        actionItems: [{ text: 'Send API migration timeline to Marcus', owner: 'Alice', due: '2026-12-10', line: 1 }],
        decisions: [{ text: 'Use local capture for all Mac calls', line: 2 }],
        openQuestions: ['Should we record system audio by default?'],
        note: 'Reviewed API migration and local capture rollout.',
      }),
    );
    await waitForLocalMeetingBackground(started.id);

    const row = mockDb.meeting.find((m) => m.id === started.id)!;
    expect(row.extractedThrough).toBe(40);
    expect(row.actionItems).toEqual([
      expect.objectContaining({ text: 'Send API migration timeline to Marcus', owner: 'Alice' }),
    ]);
    // Transcript checkpoint posted to meeting chat once >= checkpointLines (30)
    expect(mockDb.crossModelMessage.some((m) => m.metadata?.kind === 'meeting_transcript')).toBe(true);
  });

  it('returns 401 when unauthenticated on all three local meeting routes', async () => {
    const id = '123e4567-e89b-12d3-a456-426614174099';
    expect((await call('POST', '/meetings/local/start', null, { title: 'Anon' })).status).toBe(401);
    expect((await call('POST', `/meetings/local/${id}/lines`, null, { lines: [{ speaker: 'You', text: 'Hi' }] })).status).toBe(401);
    expect((await call('POST', `/meetings/local/${id}/finish`, null)).status).toBe(401);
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
      awaitBackground: true,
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
      awaitBackground: true,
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

  it('queues finalization asynchronously by default on /finish and recovers after a transient compose failure', async () => {
    const started = await startLocalMeeting({ id: ALICE }, { title: 'Async finalize test', agentId });
    await appendLocalMeetingLines({ id: ALICE }, started.id, {
      lines: [{ speaker: 'You', text: 'We will ship the patch tomorrow.' }],
    });

    let resolveSummary!: (val: string) => void;
    const slowSummary = jest.fn(async (messages: Array<{ content: string }>) => {
      if (messages[0].content.includes('notes a meeting assistant sends')) {
        return new Promise<string>((resolve) => {
          resolveSummary = resolve;
        });
      }
      return JSON.stringify({ actionItems: [], decisions: [], openQuestions: [], note: 'Patch planned.' });
    });

    // Default /finish returns immediately with finalized: 'queued' without blocking on LLM
    const queued = await finishLocalMeeting({ id: ALICE }, started.id, {
      finalizeDeps: { utilityChat: slowSummary },
    });
    expect(queued.state).toBe('ended');
    expect(queued.finalized).toBe('queued');
    // Second concurrent call while in flight is skipped cleanly
    const dup = await finishLocalMeeting({ id: ALICE }, started.id, {
      finalizeDeps: { utilityChat: slowSummary },
    });
    expect(dup.finalized).toBe('skipped');

    // Let background finalizeMeeting reach composeSummary
    for (let i = 0; i < 10 && !resolveSummary; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    expect(typeof resolveSummary).toBe('function');
    resolveSummary(JSON.stringify({ tldr: 'Ship patch tomorrow.', decisions: [], actionItems: [], openQuestions: [] }));
    await waitForLocalMeetingBackground(started.id);
    expect(mockDb.meeting.find((m) => m.id === started.id)!.summary).toContain('Ship patch tomorrow.');

    // Transient failure in finalizeMeeting releases summaryPostedAt and returns 'failed' so retries succeed
    const failedRow = await startLocalMeeting({ id: ALICE }, { title: 'Retryable meeting', agentId });
    mockDb.meeting.find((m) => m.id === failedRow.id)!.state = 'ended';
    mockDb.meeting.find((m) => m.id === failedRow.id)!.endedAt = new Date();
    mockPostChatNote.mockRejectedValueOnce(new Error('transient db timeout'));
    const failStatus = await finalizeMeeting(failedRow.id, {
      utilityChat: async () => JSON.stringify({ tldr: 'Recovered summary.', decisions: [], actionItems: [], openQuestions: [] }),
    });
    expect(failStatus).toBe('failed');
    expect(mockDb.meeting.find((m) => m.id === failedRow.id)!.summaryPostedAt).toBeNull();

    const retryStatus = await finalizeMeeting(failedRow.id, {
      utilityChat: async () => JSON.stringify({ tldr: 'Recovered summary.', decisions: [], actionItems: [], openQuestions: [] }),
    });
    expect(retryStatus).toBe('delivered');
    expect(mockDb.meeting.find((m) => m.id === failedRow.id)!.summaryPostedAt).toBeInstanceOf(Date);
  });
});

describe('Phase 3C (G16) — lifecycle sweep, web /leave escape hatch & edge bounds', () => {
  it('sweepStaleLocalMeetings ends idle (>15m) and over-max-duration (>4h) local sessions, leaves active/remote alone, and runs in meetings cron', async () => {
    const baseNow = new Date('2026-12-10T18:00:00Z');
    const a2 = 'a9e00000-0000-4000-8000-0000000000b2';
    const a3 = 'a9e00000-0000-4000-8000-0000000000b3';
    mockDb.namedAgent.push(
      { id: a2, ownerId: ALICE, name: 'Agent 2', emoji: null, status: 'active', archivedAt: null, homeChatId: null },
      { id: a3, ownerId: ALICE, name: 'Agent 3', emoji: null, status: 'active', archivedAt: null, homeChatId: null },
    );

    const idleMeeting = await startLocalMeeting({ id: ALICE }, { title: 'Crashed Mac call', agentId }, { now: () => new Date(baseNow.getTime() - 30 * 60_000) });
    mockDb.meeting.find((m) => m.id === idleMeeting.id)!.updatedAt = new Date(baseNow.getTime() - 20 * 60_000);

    const overMaxMeeting = await startLocalMeeting({ id: ALICE }, { title: '5h marathon', agentId: a2 }, { now: () => new Date(baseNow.getTime() - 5 * 60 * 60_000) });
    mockDb.meeting.find((m) => m.id === overMaxMeeting.id)!.updatedAt = new Date(baseNow.getTime() - 60_000);

    const freshMeeting = await startLocalMeeting({ id: ALICE }, { title: 'Active call', agentId: a3 }, { now: () => new Date(baseNow.getTime() - 5 * 60_000) });
    mockDb.meeting.find((m) => m.id === freshMeeting.id)!.updatedAt = new Date(baseNow.getTime() - 2 * 60_000);

    // Remote meeting should never be touched by the local sweep
    mockDb.meeting.push({
      id: 'remote-1', ownerId: ALICE, agentId: 'a9e00000-0000-4000-8000-0000000000b4', chatId: null,
      platform: 'meet', url: 'https://meet.google.com/abc-defg-hij', urlRedacted: 'https://meet.google.com/abc-…-hij',
      title: 'Remote Meet', source: 'manual', state: 'joined', captionsSource: 'captions',
      joinedAt: new Date(baseNow.getTime() - 5 * 60 * 60_000), updatedAt: new Date(baseNow.getTime() - 30 * 60_000),
      endedAt: null, transcriptLineCount: 0, extractedThrough: 0, checkpointThrough: 0, summaryPostedAt: null,
    });

    const swept = await sweepStaleLocalMeetings(baseNow, {
      finalizeDeps: { utilityChat: async () => JSON.stringify({ tldr: 'Swept.', decisions: [], actionItems: [], openQuestions: [] }) },
    });
    expect(swept).toBe(2);

    expect(mockDb.meeting.find((m) => m.id === idleMeeting.id)).toMatchObject({
      state: 'ended',
      endReason: 'local_idle_timeout',
    });
    expect(mockDb.meeting.find((m) => m.id === idleMeeting.id)!.endedAt).toEqual(baseNow);
    expect(mockDb.meeting.find((m) => m.id === overMaxMeeting.id)).toMatchObject({
      state: 'ended',
      endReason: 'max_duration',
    });
    expect(mockDb.meeting.find((m) => m.id === freshMeeting.id)!.state).toBe('in_meeting');
    expect(mockDb.meeting.find((m) => m.id === 'remote-1')!.state).toBe('joined');

    // Freed agent can immediately start a new local meeting!
    const reopened = await startLocalMeeting({ id: ALICE }, { title: 'New call after sweep', agentId }, { now: () => baseNow });
    expect(reopened.state).toBe('in_meeting');

    // Cron sweeps stale local meetings even when MEETINGS_DISABLED=1
    process.env.MEETINGS_DISABLED = '1';
    mockDb.meeting.find((m) => m.id === reopened.id)!.updatedAt = new Date(baseNow.getTime() - 20 * 60_000);
    const cronSummary = await runMeetingsCronOnce(baseNow);
    expect(cronSummary).toContain('swept 1 local meeting(s)');
    expect(mockDb.meeting.find((m) => m.id === reopened.id)!.state).toBe('ended');
  });

  it('POST /meetings/:id/leave ends a local meeting locally without requiring the hosted browser service', async () => {
    const started = await startLocalMeeting({ id: ALICE }, { title: 'Web escape hatch', agentId });
    const res = await call('POST', `/meetings/${started.id}/leave`, ALICE, { postSummary: false });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({
      id: started.id,
      platform: 'local',
      state: 'ended',
      live: false,
      endReason: 'owner_stopped',
    });
    await waitForLocalMeetingBackground(started.id);
  });

  it('matches accented fr-CA participant names, caps whispers at 10, parses spokenAt safely, enforces 100-participant and 20,000-line caps, rolls back failed checkpoints, and retries TranscriptSeqConflict', async () => {
    // 1. Accented fr-CA participant matching ("Josée")
    const accented = matchCommitmentWhispers(
      [{ id: 'f-josee', title: 'Envoyer le contrat révisé à Josée', summary: '', dueAt: null, updatedAt: new Date() }],
      { title: 'Suivi client', participants: [{ name: 'Josée Tremblay' }] },
    );
    expect(accented.map((w) => w.id)).toEqual(['f-josee']);

    // 2. Whisper cap of 10
    const fifteen = Array.from({ length: 15 }, (_, i) => ({
      id: `f-${i}`,
      title: `Follow up with Dana Lee item ${i}`,
      summary: '',
      dueAt: null,
      updatedAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
    }));
    expect(matchCommitmentWhispers(fifteen, { participants: [{ name: 'Dana Lee' }] })).toHaveLength(MEETING_LIMITS.localWhispersMax);

    // 3. parseSpokenAt valid & fallback cases
    const fb = new Date('2026-12-01T12:00:00Z');
    expect(parseSpokenAt('2026-12-01T15:30:00Z', fb).toISOString()).toBe('2026-12-01T15:30:00.000Z');
    expect(parseSpokenAt(Date.UTC(2026, 11, 1, 16, 0), fb).toISOString()).toBe('2026-12-01T16:00:00.000Z');
    expect(parseSpokenAt(12345, fb)).toBe(fb); // before year 2000
    expect(parseSpokenAt('not-a-date', fb)).toBe(fb);
    expect(parseSpokenAt(null, fb)).toBe(fb);

    // 4. 100-participant cap
    const manyNames = Array.from({ length: 120 }, (_, i) => `Person ${i + 1}`);
    const normalized = normalizeLocalParticipants(manyNames, fb);
    expect(normalized).toHaveLength(MEETING_LIMITS.localParticipantsMax);
    expect(mergeMeetingParticipants(normalized, ['Extra One', 'Extra Two'], fb)).toHaveLength(MEETING_LIMITS.localParticipantsMax);

    // 5. 20,000-line cap
    const capped = await startLocalMeeting({ id: ALICE }, { title: 'Long call', agentId });
    mockDb.meeting.find((m) => m.id === capped.id)!.transcriptLineCount = MEETING_LIMITS.localMaxLinesPerMeeting - 1;
    const partial = await appendLocalMeetingLines({ id: ALICE }, capped.id, {
      lines: [
        { speaker: 'You', text: 'Fits under cap' },
        { speaker: 'You', text: 'Over cap' },
      ],
    });
    expect(partial.inserted).toBe(1);
    expect(partial.transcriptLineCount).toBe(MEETING_LIMITS.localMaxLinesPerMeeting);
    await expect(
      appendLocalMeetingLines({ id: ALICE }, capped.id, { lines: [{ speaker: 'You', text: 'Overflow' }] }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // 6. flushTranscriptCheckpoint rolls back checkpointThrough if postChatNote throws
    await finishLocalMeeting({ id: ALICE }, capped.id, { awaitBackground: true });
    const cpMeeting = await startLocalMeeting({ id: ALICE }, { title: 'Checkpoint rollback', agentId });
    mockPostChatNote.mockRejectedValueOnce(new Error('chat write failed'));
    const thirty = Array.from({ length: MEETING_LIMITS.checkpointLines }, (_, i) => ({ speaker: 'You', text: `Line ${i + 1}` }));
    await appendLocalMeetingLines({ id: ALICE }, cpMeeting.id, { lines: thirty });
    expect(mockDb.meeting.find((m) => m.id === cpMeeting.id)!.checkpointThrough).toBe(0);
    // Next batch retries and advances checkpointThrough cleanly!
    await appendLocalMeetingLines({ id: ALICE }, cpMeeting.id, { lines: [{ speaker: 'You', text: 'Line 31' }] });
    expect(mockDb.meeting.find((m) => m.id === cpMeeting.id)!.checkpointThrough).toBe(31);

    // 7. TranscriptSeqConflict retry (succeeds on attempt 2; throws 409 after 3 consecutive conflicts)
    const origUpdateMany = prisma.meeting.updateMany;
    let conflictsLeft = 1;
    (prisma.meeting as any).updateMany = jest.fn(async (args: any) => {
      if (conflictsLeft > 0) {
        conflictsLeft -= 1;
        return { count: 0 };
      }
      return origUpdateMany(args);
    });
    try {
      const retried = await appendTranscriptLines(cpMeeting.id, [{ speaker: 'You', text: 'After conflict', spokenAt: fb }], {
        ownerId: ALICE,
        expectedState: 'in_meeting',
      });
      expect(retried.inserted).toBe(1);

      conflictsLeft = 5;
      await expect(
        appendTranscriptLines(cpMeeting.id, [{ speaker: 'You', text: 'Always conflicting', spokenAt: fb }], {
          ownerId: ALICE,
          expectedState: 'in_meeting',
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      (prisma.meeting as any).updateMany = origUpdateMany;
    }
  });
});
