/**
 * Phase 1D (G08) — Meeting Follow-Through Pipeline unit tests:
 *  - deterministic finding key + idempotent NamedAgentFinding upsert across
 *    repeated finalizations (never duplicates rows, preserves done/dismissed);
 *  - safe due-date parsing (ISO YYYY-MM-DD, ISO timestamps, explicit-year human
 *    dates; rejects calendar overflows, relative words, and bare numbers);
 *  - real-recipient extraction (never hallucinates addresses, falls back to
 *    owner email only when external emails are unavailable);
 *  - strictly draft-only email staging (never calls send tools; respects ask /
 *    handoff approval rules; Microsoft 365 hands off with compose link; Gmail
 *    calls gmail_create_draft capped at 1 per meeting; ready-to-paste fallback
 *    when no mail provider connected; scrubs outbound secrets);
 *  - failure isolation so draft or finding-upsert errors NEVER block meeting
 *    summary posting;
 *  - zero findings when a meeting has no action items.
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

let mockConfirmSeq = 0;
const mockRegister = jest.fn(async (input: any) => ({
  confirmationId: `cf_${++mockConfirmSeq}`,
  summary: input.summary,
  expiresInMinutes: 10_080,
  expiresAt: 0,
}));
jest.mock('../../digby/platform/pending-confirmations', () => ({
  registerPendingConfirmation: (...a: unknown[]) => mockRegister(...(a as [any])),
  consumePendingConfirmation: jest.fn(),
  CONFIRMATION_TTL_MS: 7 * 86_400_000,
}));

import { __setActionGateDepsForTests } from '../action-rules/action-gate';
import type { PolicyRule } from '../action-rules/action-policy';
import { finalizeMeeting } from './meeting-finalize';
import {
  buildMeetingAsanaTaskPayload,
  buildMeetingFollowUpDraft,
  extractMeetingRecipients,
  formatFollowThroughMarkdown,
  meetingActionFindingKey,
  meetingAsanaIdempotencyKey,
  parseFirstAsanaGid,
  parseMeetingDueDate,
  stageMeetingAsanaTasks,
  stageMeetingFollowThrough,
  stageMeetingFollowUpDraft,
  upsertMeetingActionFindings,
  type MeetingFollowThroughDeps,
} from './meeting-followthrough';
import { ALICE, seedMeetingsDb } from './meetings.testkit';

const MEETING_ID = 'e1000000-0000-4000-8000-0000000000e1';
const MEETING_CHAT = 'c4a70000-0000-4000-8000-0000000000c2';
const SEND_TOOLS = ['gmail_send_email', 'outlook_send_mail', 'outlook_reply', 'send_email_as_digby'];

let agentId: string;
let homeChatId: string;
let mockRules: PolicyRule[] = [];

function seedEndedMeeting(over: Record<string, unknown> = {}) {
  const s = seedMeetingsDb();
  mockDb = s.db;
  agentId = s.agentId;
  homeChatId = s.homeChatId;
  mockDb.crossModelChat.push({
    id: MEETING_CHAT,
    userId: ALICE,
    namedAgentId: agentId,
    ghostMode: false,
    archivedAt: null,
    title: 'meeting',
  });
  const now = new Date('2026-12-01T18:00:00Z');
  mockDb.meeting.push({
    id: MEETING_ID,
    ownerId: ALICE,
    agentId,
    chatId: MEETING_CHAT,
    platform: 'meet',
    url: 'https://meet.google.com/abc-defg-hij',
    urlRedacted: 'https://meet.google.com/abc-…-hij',
    title: 'Q4 Renewal Review',
    source: 'manual',
    calendarEventKey: null,
    state: 'ended',
    endReason: 'ended',
    error: null,
    participants: [
      { name: 'Alice Moreau', email: 'alice@acme.test', firstSeenAt: now.toISOString() },
      { name: 'Dana Lee', email: 'dana@vendor.test', firstSeenAt: now.toISOString() },
      { name: 'Bo Patel', firstSeenAt: now.toISOString() },
    ],
    actionItems: [
      { text: 'Send the revised Q4 renewal deck to Dana', owner: 'Alice', due: '2026-12-05' },
      { text: 'Confirm enterprise seat pricing with finance', owner: 'Bo', due: '2026-12-08T17:00:00Z' },
    ],
    decisions: [{ text: 'Proceed with annual billing option' }],
    segmentNotes: [{ note: 'Reviewed renewal terms and seat counts.', through: 2, openQuestions: ['Does legal need redlines?'] }],
    summary: null,
    summaryPostedAt: null,
    transcriptLineCount: 2,
    extractedThrough: 2,
    checkpointThrough: 2,
    eventCursor: 2,
    answersCount: 0,
    captionsSource: 'captions',
    announcedAt: new Date('2026-12-01T17:30:00Z'),
    serviceInstance: 'svc-a',
    leaveRequestedAt: null,
    leaveReason: null,
    leaveMessage: null,
    leaveSentAt: null,
    pumpOwner: null,
    pumpLeaseUntil: null,
    joinedAt: new Date('2026-12-01T17:30:00Z'),
    endedAt: now,
    createdAt: new Date('2026-12-01T17:29:00Z'),
    updatedAt: now,
    ...over,
  });
}

const summaryChat = (payload: Record<string, unknown>) =>
  jest.fn(async () => JSON.stringify(payload));

beforeEach(() => {
  mockRules = [];
  mockConfirmSeq = 0;
  jest.clearAllMocks();
  seedEndedMeeting();
  __setActionGateDepsForTests({
    loadRules: async () => ({ isChild: false, rules: mockRules }),
    loadAgentRules: async () => null,
    loadPolicy: async () => ({}),
    isGhost: async () => false,
  });
});

afterAll(() => __setActionGateDepsForTests(null));

describe('pure helpers: deterministic keys, due-date parsing, recipients', () => {
  it('computes stable deterministic meeting action keys normalized on owner|text', () => {
    const k1 = meetingActionFindingKey(MEETING_ID, 'Bo', 'Send the revised deck');
    const k2 = meetingActionFindingKey(MEETING_ID, '  bo ', 'send   the revised deck');
    const k3 = meetingActionFindingKey(MEETING_ID, 'Dana', 'Send the revised deck');
    expect(k1).toMatch(new RegExp(`^meeting:${MEETING_ID}:action:[a-f0-9]{12}$`));
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it('parses valid ISO and explicit-year due dates safely and rejects bogus inputs', () => {
    const ymd = parseMeetingDueDate('2026-12-05');
    expect(ymd).toBeInstanceOf(Date);
    expect(ymd!.toISOString().startsWith('2026-12-05')).toBe(true);

    const iso = parseMeetingDueDate('2026-12-08T17:00:00Z');
    expect(iso!.toISOString()).toBe('2026-12-08T17:00:00.000Z');

    const human = parseMeetingDueDate('Dec 12, 2026');
    expect(human).toBeInstanceOf(Date);
    expect(human!.getUTCFullYear()).toBe(2026);

    const slash = parseMeetingDueDate('12/15/2026');
    expect(slash!.toISOString().startsWith('2026-12-15')).toBe(true);

    // Reject impossible calendar dates, relative prose, and V8 bare-number traps.
    expect(parseMeetingDueDate('2026-02-31')).toBeNull();
    expect(parseMeetingDueDate('2026-13-01')).toBeNull();
    expect(parseMeetingDueDate('Friday')).toBeNull();
    expect(parseMeetingDueDate('next week')).toBeNull();
    expect(parseMeetingDueDate('1')).toBeNull();
    expect(parseMeetingDueDate('task 2')).toBeNull();
    expect(parseMeetingDueDate('')).toBeNull();
    expect(parseMeetingDueDate(null)).toBeNull();
  });

  it('extracts only real participant emails (never hallucinates) and falls back to owner email', () => {
    const ext = extractMeetingRecipients(
      [
        { name: 'Alice Moreau', email: 'alice@acme.test' },
        { name: 'Dana Lee <dana@vendor.test>' },
        { name: 'Sam', email: 'sam@partner.test' },
        { name: 'Bo Patel' },
      ],
      'alice@acme.test',
    );
    expect(ext).toEqual({
      to: ['dana@vendor.test', 'sam@partner.test'],
      externalEmails: ['dana@vendor.test', 'sam@partner.test'],
      source: 'participants',
    });

    const fallback = extractMeetingRecipients([{ name: 'Bo Patel' }, { name: 'Dana Lee' }], 'alice@acme.test');
    expect(fallback).toEqual({
      to: ['alice@acme.test'],
      externalEmails: [],
      source: 'owner_fallback',
    });

    const none = extractMeetingRecipients([{ name: 'Bo Patel' }], null);
    expect(none).toEqual({ to: [], externalEmails: [], source: 'none' });
  });

  it('scrubs outbound secrets from generated follow-up email drafts', () => {
    const draft = buildMeetingFollowUpDraft({
      title: 'Key handoff',
      platform: 'meet',
      owner: { firstName: 'Alice' },
      recipientSource: 'participants',
      summary: {
        tldr: 'Discussed token sk-proj-1234567890abcdefghijklmnop1234567890.',
        decisions: ['Rotate the key'],
        actionItems: [{ text: 'Update staging secret', owner: 'Bo' }],
        openQuestions: [],
        generated: 'extracted',
      },
    });
    expect(draft.body).not.toContain('sk-proj-1234567890abcdefghijklmnop1234567890');
  });
});

describe('idempotent commitment upsert on finalize', () => {
  it('upserts one open_loop finding per action item with parsed dueAt and never duplicates on repeat', async () => {
    const execCalls: Array<{ tool: string; args: any }> = [];
    const ftDeps: MeetingFollowThroughDeps = {
      resolveMailProviders: async () => ['google'],
      ownerAddresses: async () => ['alice@acme.test'],
      executeTool: jest.fn(async (_u, tool, args) => {
        execCalls.push({ tool, args });
        return JSON.stringify({ ok: true, ids: { draftId: 'draft-1', link: 'https://mail.google.com/mail/u/0/#drafts/draft-1' } });
      }),
    };
    const model = summaryChat({
      tldr: 'Aligned on annual renewal terms and seat counts.',
      decisions: ['Proceed with annual billing option'],
      actionItems: [
        { text: 'Send the revised Q4 renewal deck to Dana', owner: 'Alice', due: '2026-12-05' },
        { text: 'Confirm enterprise seat pricing with finance', owner: 'Bo', due: '2026-12-08T17:00:00Z' },
      ],
      openQuestions: ['Does legal need redlines?'],
    });

    const r1 = await finalizeMeeting(MEETING_ID, { utilityChat: model, followThrough: ftDeps });
    expect(r1).toBe('delivered');
    expect(mockDb.namedAgentFinding).toHaveLength(2);

    const first = mockDb.namedAgentFinding.find((f) => f.title.includes('revised Q4 renewal deck'))!;
    expect(first).toMatchObject({
      agentId,
      ownerId: ALICE,
      kind: 'open_loop',
      status: 'open',
      source: 'meeting',
      sourceId: MEETING_ID,
      key: meetingActionFindingKey(MEETING_ID, 'Alice', 'Send the revised Q4 renewal deck to Dana'),
    });
    expect(first.dueAt).toBeInstanceOf(Date);
    expect(first.dueAt.toISOString().startsWith('2026-12-05')).toBe(true);
    expect(first.action).toMatchObject({
      meetingId: MEETING_ID,
      meetingTitle: 'Q4 Renewal Review',
      owner: 'Alice',
      participantEmails: ['dana@vendor.test'],
      checklist: expect.arrayContaining(['Send the revised Q4 renewal deck to Dana']),
      draft: expect.objectContaining({ state: 'saved', provider: 'google', to: ['dana@vendor.test'] }),
    });

    // Mark the first finding done as the owner, then simulate a repeated finalize run.
    first.status = 'done';
    first.resolvedAt = new Date('2026-12-02T10:00:00Z');
    mockDb.meeting[0].summaryPostedAt = null;

    const r2 = await finalizeMeeting(MEETING_ID, { utilityChat: model, followThrough: ftDeps });
    expect(r2).toBe('delivered');
    // Still exactly 2 rows — zero duplicates, and owner's 'done' status was preserved!
    expect(mockDb.namedAgentFinding).toHaveLength(2);
    expect(first.status).toBe('done');
    expect(first.seenCount).toBe(2);
  });

  it('creates zero findings when there are no action items (even if decisions exist)', async () => {
    seedEndedMeeting({ actionItems: [], decisions: [{ text: 'Launch on Tuesday' }] });
    const model = summaryChat({
      tldr: 'Decided to launch on Tuesday.',
      decisions: ['Launch on Tuesday'],
      actionItems: [],
      openQuestions: [],
    });
    const ftDeps: MeetingFollowThroughDeps = {
      resolveMailProviders: async () => [],
      ownerAddresses: async () => ['alice@acme.test'],
    };

    const r = await finalizeMeeting(MEETING_ID, { utilityChat: model, followThrough: ftDeps });
    expect(r).toBe('delivered');
    expect(mockDb.namedAgentFinding).toHaveLength(0);

    const homeNotes = mockDb.crossModelMessage.filter((m) => m.chatId === homeChatId && m.metadata?.kind === 'meeting_summary');
    expect(homeNotes).toHaveLength(1);
    expect(homeNotes[0].content).toContain('**Follow-through staged**');
    expect(homeNotes[0].content).toContain('No action items to track');
  });

  it('skips follow-through section and creates zero findings when neither action items nor decisions exist', async () => {
    seedEndedMeeting({ actionItems: [], decisions: [], segmentNotes: [{ note: 'Brief check-in.', through: 2 }] });
    const model = summaryChat({
      tldr: 'Brief check-in with no action items.',
      decisions: [],
      actionItems: [],
      openQuestions: [],
    });
    const execTool = jest.fn();

    const r = await finalizeMeeting(MEETING_ID, {
      utilityChat: model,
      followThrough: { resolveMailProviders: async () => ['google'], executeTool: execTool },
    });
    expect(r).toBe('delivered');
    expect(mockDb.namedAgentFinding).toHaveLength(0);
    expect(execTool).not.toHaveBeenCalled();

    const homeNotes = mockDb.crossModelMessage.filter((m) => m.chatId === homeChatId && m.metadata?.kind === 'meeting_summary');
    expect(homeNotes).toHaveLength(1);
    expect(homeNotes[0].content).not.toContain('**Follow-through staged**');
  });
});

describe('bounded draft-only email staging (NEVER sends automatically)', () => {
  it('Gmail: stages exactly 1 draft via gmail_create_draft and never invokes any send tool', async () => {
    const execCalls: Array<{ tool: string; args: any }> = [];
    const ftDeps: MeetingFollowThroughDeps = {
      resolveMailProviders: async () => ['google'],
      ownerAddresses: async () => ['alice@acme.test'],
      executeTool: jest.fn(async (_u, tool, args) => {
        execCalls.push({ tool, args });
        return JSON.stringify({ ok: true, ids: { draftId: 'r-99887766', link: 'https://mail.google.com/mail/u/0/#drafts' } });
      }),
    };
    const model = summaryChat({
      tldr: 'Aligned on Q4 renewal.',
      decisions: ['Proceed with annual billing option'],
      actionItems: [
        { text: 'Send revised deck', owner: 'Alice', due: '2026-12-05' },
        { text: 'Share pricing sheet', owner: 'Bo' },
        { text: 'Confirm legal review', owner: 'Dana' },
      ],
      openQuestions: [],
    });

    await finalizeMeeting(MEETING_ID, { utilityChat: model, followThrough: ftDeps });

    // Strictly 1 draft for the entire meeting, and NEVER a send tool.
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0].tool).toBe('gmail_create_draft');
    expect(execCalls[0].args.to).toBe('dana@vendor.test');
    expect(execCalls[0].args.subject).toBe('Follow-up: Q4 Renewal Review');
    expect(execCalls.some((c) => SEND_TOOLS.includes(c.tool))).toBe(false);

    // Home chat gets clean Follow-through staged section without raw UUIDs or tool names.
    const home = mockDb.crossModelMessage.find((m) => m.chatId === homeChatId && m.metadata?.kind === 'meeting_summary')!;
    expect(home.content).toContain('**Follow-through staged**');
    expect(home.content).toContain('3 open-loop commitments');
    expect(home.content).toContain('Saved in Gmail drafts for dana@vendor.test');
    expect(home.content).toContain('[Open Drafts](https://mail.google.com/mail/u/0/#drafts)');
    expect(home.content).toContain('Nothing was sent.');
    expect(home.content).toContain('Asana');
    expect(home.content).not.toContain(MEETING_ID);
    expect(home.content).not.toContain('gmail_create_draft');
    expect(home.content).not.toContain('r-99887766');
  });

  it('Outlook: hands off with Outlook compose deep link and never executes any write/send tool', async () => {
    const execTool = jest.fn();
    const out = await stageMeetingFollowUpDraft(
      {
        ownerId: ALICE,
        sessionId: homeChatId,
        meetingTitle: 'Q4 Renewal Review',
        platform: 'teams',
        participants: [{ name: 'Dana Lee', email: 'dana@vendor.test' }],
        owner: { email: 'alice@acme.test', firstName: 'Alice' },
        summary: {
          tldr: 'Reviewed contract.',
          decisions: ['Sign by Friday'],
          actionItems: [{ text: 'Send contract', owner: 'Alice' }],
          openQuestions: [],
          generated: 'model',
        },
      },
      {
        resolveMailProviders: async () => ['microsoft'],
        ownerAddresses: async () => ['alice@acme.test'],
        executeTool: execTool,
      },
    );

    expect(out.state).toBe('handoff');
    expect(out.reason).toBe('machine_run');
    expect(out.provider).toBe('microsoft');
    expect(out.links?.outlook).toMatch(/^https:\/\/outlook\.office\.com\/mail\/deeplink\/compose\?to=dana%40vendor\.test/);
    expect(execTool).not.toHaveBeenCalled();
  });

  it('respects email_send ask and handoff rules without executing any tool', async () => {
    const execTool = jest.fn();
    mockRules = [{ id: 'r-ask', scope: 'category', match: 'email_send', decision: 'ask' }];
    const asked = await stageMeetingFollowUpDraft(
      {
        ownerId: ALICE,
        sessionId: homeChatId,
        meetingTitle: 'Q4 Renewal Review',
        platform: 'meet',
        participants: [{ name: 'Dana Lee', email: 'dana@vendor.test' }],
        owner: { email: 'alice@acme.test', firstName: 'Alice' },
        summary: { tldr: 'Summary.', decisions: [], actionItems: [{ text: 'Send deck', owner: 'Alice' }], openQuestions: [], generated: 'model' },
      },
      { resolveMailProviders: async () => ['google'], ownerAddresses: async () => ['alice@acme.test'], executeTool: execTool },
    );
    expect(asked.state).toBe('approval');
    expect(asked.confirmationId).toBe('cf_1');
    expect(execTool).not.toHaveBeenCalled();
    expect(mockRegister).toHaveBeenCalledTimes(1);

    mockRules = [{ id: 'r-handoff', scope: 'category', match: 'email_send', decision: 'handoff' }];
    const handed = await stageMeetingFollowUpDraft(
      {
        ownerId: ALICE,
        sessionId: homeChatId,
        meetingTitle: 'Q4 Renewal Review',
        platform: 'meet',
        participants: [{ name: 'Dana Lee', email: 'dana@vendor.test' }],
        owner: { email: 'alice@acme.test', firstName: 'Alice' },
        summary: { tldr: 'Summary.', decisions: [], actionItems: [{ text: 'Send deck', owner: 'Alice' }], openQuestions: [], generated: 'model' },
      },
      { resolveMailProviders: async () => ['google'], ownerAddresses: async () => ['alice@acme.test'], executeTool: execTool },
    );
    expect(handed.state).toBe('handoff');
    expect(handed.links?.mailto).toMatch(/^mailto:dana%40vendor\.test\?/);
    expect(execTool).not.toHaveBeenCalled();
  });

  it('falls back to ready-to-paste draft when no mail connector is available', async () => {
    const ft = await stageMeetingFollowThrough(
      {
        meeting: {
          id: MEETING_ID,
          ownerId: ALICE,
          agentId,
          chatId: MEETING_CHAT,
          platform: 'meet',
          title: 'Q4 Renewal Review',
          participants: [{ name: 'Bo Patel' }],
        },
        agent: { name: 'Note taker', homeChatId },
        owner: { email: 'alice@acme.test', firstName: 'Alice' },
        summary: {
          tldr: 'Discussed Q4 renewal.',
          decisions: ['Annual billing'],
          actionItems: [{ text: 'Share proposal', owner: 'Bo' }],
          openQuestions: [],
          generated: 'model',
        },
      },
      { resolveMailProviders: async () => [], ownerAddresses: async () => ['alice@acme.test'] },
    );
    expect(ft.trackedCount).toBe(1);
    expect(ft.draft?.state).toBe('ready_to_paste');
    expect(ft.draft?.to).toEqual(['alice@acme.test']);
    expect(ft.draft?.recipientSource).toBe('owner_fallback');

    const md = formatFollowThroughMarkdown(ft, { agentName: 'Note taker' });
    expect(md).toContain('Ready to paste');
    expect(md).toContain('addressed to you so you can add attendees');
    expect(md).toContain('Subject: Follow-up: Q4 Renewal Review');
  });
});

describe('failure isolation', () => {
  it('still posts meeting summary and tracks findings when draft staging throws', async () => {
    const model = summaryChat({
      tldr: 'Aligned on Q4 renewal.',
      decisions: ['Proceed with annual billing option'],
      actionItems: [{ text: 'Send the revised Q4 renewal deck to Dana', owner: 'Alice', due: '2026-12-05' }],
      openQuestions: [],
    });

    const r = await finalizeMeeting(MEETING_ID, {
      utilityChat: model,
      followThrough: {
        resolveMailProviders: async () => ['google'],
        ownerAddresses: async () => ['alice@acme.test'],
        executeTool: jest.fn(async () => { throw new Error('gmail 503'); }),
      },
    });

    expect(r).toBe('delivered');
    expect(mockDb.namedAgentFinding).toHaveLength(1);
    const home = mockDb.crossModelMessage.filter((m) => m.chatId === homeChatId && m.metadata?.kind === 'meeting_summary');
    const meetingNotes = mockDb.crossModelMessage.filter((m) => m.chatId === MEETING_CHAT && m.metadata?.kind === 'meeting_summary');
    expect(home).toHaveLength(1);
    expect(meetingNotes).toHaveLength(1);
    expect(home[0].content).toContain('**Meeting notes — Q4 Renewal Review**');
    expect(home[0].content).toContain('**Follow-through staged**');
  });

  it('still posts meeting summary even if finding upsert throws', async () => {
    const prismaMod = (await import('../../../config/database')).default as any;
    const origUpsert = prismaMod.namedAgentFinding.upsert;
    prismaMod.namedAgentFinding.upsert = jest.fn(async () => { throw new Error('db write error'); });
    try {
      const model = summaryChat({
        tldr: 'Aligned on Q4 renewal.',
        decisions: ['Proceed with annual billing option'],
        actionItems: [{ text: 'Send deck', owner: 'Alice' }],
        openQuestions: [],
      });
      const r = await finalizeMeeting(MEETING_ID, {
        utilityChat: model,
        followThrough: { resolveMailProviders: async () => [], ownerAddresses: async () => ['alice@acme.test'] },
      });
      expect(r).toBe('delivered');
      expect(mockDb.crossModelMessage.filter((m) => m.chatId === homeChatId && m.metadata?.kind === 'meeting_summary')).toHaveLength(1);
      expect(mockDb.crossModelMessage.filter((m) => m.chatId === MEETING_CHAT && m.metadata?.kind === 'meeting_summary')).toHaveLength(1);
    } finally {
      prismaMod.namedAgentFinding.upsert = origUpsert;
    }
  });

  it('upsertMeetingActionFindings returns empty array immediately when no action items exist', async () => {
    const rows = await upsertMeetingActionFindings({
      meetingId: MEETING_ID,
      agentId,
      ownerId: ALICE,
      meetingTitle: 'Empty',
      platform: 'meet',
      actionItems: [],
    });
    expect(rows).toEqual([]);
    expect(mockDb.namedAgentFinding).toHaveLength(0);
  });
});

describe('B7a — Asana task auto-staging (idempotent, disconnected no-op, unattended draft-only)', () => {
  it('computes stable Asana idempotency keys, parses GIDs safely, and scrubs secrets from task notes', () => {
    const k1 = meetingAsanaIdempotencyKey(MEETING_ID, 'Alice', 'Send the revised deck');
    const k2 = meetingAsanaIdempotencyKey(MEETING_ID, '  alice ', 'send   the revised deck');
    const k3 = meetingAsanaIdempotencyKey(MEETING_ID, 'Bo', 'Send the revised deck');
    expect(k1).toMatch(/^digby-meeting:[a-f0-9]{16}$/);
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);

    expect(parseFirstAsanaGid('[Asana — Workspaces]\n• Acme Corp (1200445566778899)')).toBe('1200445566778899');
    expect(parseFirstAsanaGid('{"gid":"12009988776655","name":"Q4 Projects"}')).toBe('12009988776655');
    expect(parseFirstAsanaGid('gid: 120011223344')).toBe('120011223344');
    expect(parseFirstAsanaGid('Asana connection needs re-authorizing (120011223344)')).toBeUndefined();
    expect(parseFirstAsanaGid('Error asana_list_projects: 401')).toBeUndefined();
    expect(parseFirstAsanaGid('')).toBeUndefined();

    const built = buildMeetingAsanaTaskPayload({
      meetingId: MEETING_ID,
      meetingTitle: 'Secret Handoff',
      platform: 'meet',
      item: { text: 'Rotate key sk-proj-1234567890abcdefghijklmnop1234567890', owner: 'Alice', due: '2026-12-05' },
      target: { workspace: '1200111111', project: '1200222222' },
    });
    expect(built.payload.name).not.toContain('sk-proj-1234567890abcdefghijklmnop1234567890');
    expect(built.payload.notes).toContain(`[digby-ref: ${built.idempotencyKey}]`);
    expect(built.payload.dueOn).toBe('2026-12-05');
    expect(built.payload.workspace).toBe('1200111111');
    expect(built.payload.project).toBe('1200222222');
  });

  it('gracefully no-ops when Asana is disconnected (never crashes, never stages approval cards)', async () => {
    const resolveTarget = jest.fn();
    const execTool = jest.fn();

    const ft = await stageMeetingFollowThrough(
      {
        meeting: {
          id: MEETING_ID,
          ownerId: ALICE,
          agentId,
          chatId: MEETING_CHAT,
          platform: 'meet',
          title: 'Q4 Renewal Review',
          participants: [{ name: 'Dana Lee', email: 'dana@vendor.test' }],
        },
        agent: { name: 'Note taker', homeChatId },
        owner: { email: 'alice@acme.test', firstName: 'Alice' },
        summary: {
          tldr: 'Aligned on renewal.',
          decisions: ['Proceed'],
          actionItems: [{ text: 'Send deck', owner: 'Alice', due: '2026-12-05' }],
          openQuestions: [],
          generated: 'model',
        },
      },
      {
        resolveMailProviders: async () => [],
        ownerAddresses: async () => ['alice@acme.test'],
        isAsanaConnected: async () => false,
        resolveAsanaTarget: resolveTarget,
        executeTool: execTool,
      },
    );

    expect(ft.asana).toMatchObject({ connected: false, tasks: [], createdCount: 0, stagedCount: 0 });
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(execTool).not.toHaveBeenCalled();
    expect(mockRegister).not.toHaveBeenCalled();
    expect(ft.errors).toEqual([]);
  });

  it('unattended finalize stages 1-tap Asana approval cards (NEVER creates tasks unattended) and is idempotent on repeat', async () => {
    const execTool = jest.fn(async (_u, tool) => {
      if (tool === 'gmail_create_draft') {
        return JSON.stringify({ ok: true, ids: { draftId: 'draft-1', link: 'https://mail.google.com/mail/u/0/#drafts' } });
      }
      throw new Error(`unexpected unattended execution of ${tool}`);
    });
    const ftDeps: MeetingFollowThroughDeps = {
      resolveMailProviders: async () => ['google'],
      ownerAddresses: async () => ['alice@acme.test'],
      isAsanaConnected: async () => true,
      resolveAsanaTarget: async () => ({ workspace: '1200440011', project: '1200440022' }),
      executeTool: execTool,
    };
    const model = summaryChat({
      tldr: 'Aligned on Q4 renewal.',
      decisions: ['Proceed with annual billing option'],
      actionItems: [
        { text: 'Send the revised Q4 renewal deck to Dana', owner: 'Alice', due: '2026-12-05' },
        { text: 'Confirm enterprise seat pricing with finance', owner: 'Bo', due: '2026-12-08' },
      ],
      openQuestions: [],
    });

    // First unattended finalize: stages 2 Asana 1-tap approval cards; NEVER executes asana_create_task.
    const r1 = await finalizeMeeting(MEETING_ID, { utilityChat: model, followThrough: ftDeps });
    expect(r1).toBe('delivered');
    expect(execTool).toHaveBeenCalledTimes(1);
    expect(execTool.mock.calls[0][1]).toBe('gmail_create_draft');
    expect(mockRegister).toHaveBeenCalledTimes(2);
    expect(mockRegister.mock.calls[0][0]).toMatchObject({
      tool: 'asana_create_task',
      origin: 'machine',
      args: expect.objectContaining({
        name: 'Send the revised Q4 renewal deck to Dana',
        workspace: '1200440011',
        project: '1200440022',
        dueOn: '2026-12-05',
      }),
    });

    // Persisted finding carries idempotent 1-tap Asana payload + confirmationId.
    const f1 = mockDb.namedAgentFinding.find((f) => f.title.includes('revised Q4 renewal deck'))!;
    expect(f1.action?.asana).toMatchObject({
      state: 'approval',
      confirmationId: 'cf_1',
      idempotencyKey: meetingAsanaIdempotencyKey(MEETING_ID, 'Alice', 'Send the revised Q4 renewal deck to Dana'),
      payload: expect.objectContaining({ workspace: '1200440011', project: '1200440022', dueOn: '2026-12-05' }),
    });

    // Home chat shows clean Asana staged copy without raw UUIDs or tool names.
    const home = mockDb.crossModelMessage.find((m) => m.chatId === homeChatId && m.metadata?.kind === 'meeting_summary')!;
    expect(home.content).toContain('**Asana tasks:** Staged 2 Asana tasks in your approvals inbox');
    expect(home.content).toContain('Nothing was created yet.');
    expect(home.content).not.toContain('asana_create_task');
    expect(home.content).not.toContain(MEETING_ID);

    // Repeat finalize: 100% idempotent — zero additional confirmation cards or duplicate findings.
    mockDb.meeting[0].summaryPostedAt = null;
    const r2 = await finalizeMeeting(MEETING_ID, { utilityChat: model, followThrough: ftDeps });
    expect(r2).toBe('delivered');
    expect(mockRegister).toHaveBeenCalledTimes(2); // still 2, NOT 4!
    expect(mockDb.namedAgentFinding).toHaveLength(2);
  });

  it('attended + permitted creates deduped Asana tasks with deterministic idempotency key and respects action rules', async () => {
    const createdPayloads: any[] = [];
    const execTool = jest.fn(async (_u, tool, args) => {
      if (tool === 'asana_create_task') {
        createdPayloads.push(args);
        return JSON.stringify({
          ok: true,
          tool,
          ids: { taskId: `120099${createdPayloads.length}`, link: `https://app.asana.com/0/1/120099${createdPayloads.length}` },
        });
      }
      return JSON.stringify({ ok: false, reason: 'unexpected' });
    });

    const baseInput = {
      meeting: {
        id: MEETING_ID,
        ownerId: ALICE,
        agentId,
        chatId: MEETING_CHAT,
        platform: 'meet' as const,
        title: 'Q4 Renewal Review',
        participants: [{ name: 'Dana Lee', email: 'dana@vendor.test' }],
      },
      agent: { name: 'Note taker', homeChatId },
      owner: { email: 'alice@acme.test', firstName: 'Alice' },
      summary: {
        tldr: 'Reviewed pricing.',
        decisions: [],
        actionItems: [
          { text: 'Send revised Q4 deck', owner: 'Alice', due: '2026-12-05' },
          { text: 'Share seat count with finance', owner: 'Bo' },
        ],
        openQuestions: [],
        generated: 'model' as const,
      },
      attended: true,
      userTurnAt: new Date('2026-12-01T18:05:00Z'),
    };

    const deps: MeetingFollowThroughDeps = {
      resolveMailProviders: async () => [],
      ownerAddresses: async () => ['alice@acme.test'],
      isAsanaConnected: async () => true,
      resolveAsanaTarget: async () => ({ workspace: '1200550011' }),
      findExistingAsanaTask: async (_u, key) =>
        key === meetingAsanaIdempotencyKey(MEETING_ID, 'Bo', 'Share seat count with finance')
          ? { taskId: '1200777777', link: 'https://app.asana.com/0/1/1200777777' }
          : null,
      executeTool: execTool,
    };

    // 1st attended run: creates task #1, dedupes task #2 via remote search!
    const ft1 = await stageMeetingFollowThrough(baseInput, deps);
    expect(ft1.asana).toMatchObject({ connected: true, createdCount: 1, dedupedCount: 1, stagedCount: 0 });
    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0].notes).toContain(`[digby-ref: ${meetingAsanaIdempotencyKey(MEETING_ID, 'Alice', 'Send revised Q4 deck')}]`);
    expect(createdPayloads[0].dueOn).toBe('2026-12-05');

    // 2nd attended run: both deduped from persisted findings — ZERO new Asana creates!
    const ft2 = await stageMeetingFollowThrough(baseInput, deps);
    expect(ft2.asana).toMatchObject({ connected: true, createdCount: 0, dedupedCount: 2, stagedCount: 0 });
    expect(createdPayloads).toHaveLength(1);

    // Attended run with `tasks` rule set to 'ask' stages approval instead of executing.
    mockDb.namedAgentFinding = [];
    mockRules = [{ id: 'r-tasks-ask', scope: 'category', match: 'tasks', decision: 'ask' }];
    const asked = await stageMeetingAsanaTasks(
      {
        meetingId: MEETING_ID,
        agentId,
        ownerId: ALICE,
        sessionId: homeChatId,
        meetingTitle: 'Q4 Renewal Review',
        platform: 'meet',
        actionItems: [{ text: 'Send revised Q4 deck', owner: 'Alice' }],
        attended: true,
        userTurnAt: new Date('2026-12-01T18:06:00Z'),
      },
      { isAsanaConnected: async () => true, resolveAsanaTarget: async () => null, executeTool: execTool },
    );
    expect(asked.stagedCount).toBe(1);
    expect(asked.createdCount).toBe(0);
    expect(asked.tasks[0].state).toBe('approval');
    expect(createdPayloads).toHaveLength(1);

    // Attended run with `tasks` rule set to 'handoff' hands off without executing or staging confirmation.
    mockRules = [{ id: 'r-tasks-handoff', scope: 'category', match: 'tasks', decision: 'handoff' }];
    const handed = await stageMeetingAsanaTasks(
      {
        meetingId: MEETING_ID,
        agentId,
        ownerId: ALICE,
        sessionId: homeChatId,
        meetingTitle: 'Q4 Renewal Review',
        platform: 'meet',
        actionItems: [{ text: 'Send revised Q4 deck', owner: 'Alice' }],
        attended: true,
        userTurnAt: new Date('2026-12-01T18:07:00Z'),
      },
      { isAsanaConnected: async () => true, resolveAsanaTarget: async () => null, executeTool: execTool },
    );
    expect(handed.handoffCount).toBe(1);
    expect(handed.createdCount).toBe(0);
    expect(handed.tasks[0].state).toBe('handoff');
    expect(createdPayloads).toHaveLength(1);
  });

  it('isolates Asana resolution errors so meeting summary and findings still succeed', async () => {
    const model = summaryChat({
      tldr: 'Aligned on renewal.',
      decisions: ['Proceed'],
      actionItems: [{ text: 'Send deck', owner: 'Alice' }],
      openQuestions: [],
    });
    const r = await finalizeMeeting(MEETING_ID, {
      utilityChat: model,
      followThrough: {
        resolveMailProviders: async () => [],
        ownerAddresses: async () => ['alice@acme.test'],
        isAsanaConnected: async () => true,
        resolveAsanaTarget: async () => { throw new Error('asana mcp 503'); },
      },
    });
    expect(r).toBe('delivered');
    expect(mockDb.namedAgentFinding).toHaveLength(1);
    expect(mockDb.crossModelMessage.filter((m) => m.chatId === homeChatId && m.metadata?.kind === 'meeting_summary')).toHaveLength(1);
  });
});
