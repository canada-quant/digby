/**
 * Phase 1D (G08) — Silent Commitment Auto-Closure & Overdue/Friday Open-Loop
 * Surfacing unit tests:
 *  - silent auto-closure when a sent email matches recipient + topic tokens,
 *    exact staged draft subject, or meeting title + action keywords (marks
 *    status 'done', sets resolvedAt, records closure evidence in action.closedBy,
 *    posts NO nag note);
 *  - document-update auto-closure for doc-oriented commitments;
 *  - conservative precision: zero false closures on unrelated emails to the
 *    same recipient, pre-meeting emails, inbound-only emails, or deferral
 *    ("still working on it") updates;
 *  - overdue (past dueAt), stale (unclosed >= 3 days), and Friday open-loop
 *    check detection integrated with runProactivePass;
 *  - strictly respects quiet hours, same-day deduplication, and
 *    PROACTIVE_LIMITS per-agent & per-owner daily caps.
 */

import type { FakeDb } from '../named-agents.testkit';

let mockDb: FakeDb;
jest.mock('../../../../config/database', () => {
  const { makeFakePrisma } = jest.requireActual('../named-agents.testkit');
  const { Prisma } = jest.requireActual('@prisma/client');
  return { __esModule: true, default: makeFakePrisma(() => mockDb, { dbNull: Prisma.DbNull }) };
});
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: mockLogger }));
jest.mock('../../view/view-mode', () => ({ isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN' }));
const mockAvailability = jest.fn();
jest.mock('./proactive-sources', () => ({
  ...jest.requireActual('./proactive-sources'),
  sourceAvailability: (...a: unknown[]) => mockAvailability(...a),
}));

import { emptyDb } from '../named-agents.testkit';
import {
  classifyOpenCommitment,
  findClosureEvidence,
  reconcileOpenMeetingCommitments,
  type OpenMeetingFindingRow,
} from './commitment-closure';
import { PROACTIVE_LIMITS } from './proactive-limits';
import { runProactivePass, type PassDeps } from './proactive-pass';
import type { DocItem, MailItem, ScanReaders } from './proactive-sources';

const ALICE = 'a11ce000-0000-4000-8000-000000000001';
const AGENT = 'a6e00000-0000-4000-8000-000000000001';
const OTHER_AGENT = 'a6e00000-0000-4000-8000-000000000009';
const CHAT = 'c4a70000-0000-4000-8000-000000000001';
const TZ = 'America/Toronto';
const H = 3_600_000;
const DAY = 24 * H;

/** Friday 2026-11-20, 12:05 in Toronto. */
const FRIDAY_NOON = new Date('2026-11-20T17:05:00Z');
/** Tuesday 2026-11-24, 12:05 in Toronto. */
const TUESDAY_NOON = new Date('2026-11-24T17:05:00Z');
/** Friday night 22:30 in Toronto (inside default quiet hours 21–7). */
const FRIDAY_QUIET = new Date('2026-11-21T03:30:00Z');

function seedBase(): FakeDb {
  const db = emptyDb();
  db.user.push({
    id: ALICE,
    email: 'ana@corp.test',
    name: 'Ana',
    role: 'USER',
    isChild: false,
    isActive: true,
    deletedAt: null,
  });
  db.namedAgent.push({
    id: AGENT,
    ownerId: ALICE,
    name: 'Ops buddy',
    emoji: '🧭',
    color: 'teal',
    status: 'active',
    archivedAt: null,
    homeChatId: CHAT,
    instructions: 'Track follow-through.',
    toolGroups: null,
    model: null,
    modelSetById: null,
    description: '',
    approvalRules: null,
    readsUserMemory: false,
    statusChangedAt: null,
    lastHandoffAt: null,
    channelBindings: null,
    organizationId: null,
    createdAt: new Date(FRIDAY_NOON.getTime() - 10 * DAY),
    updatedAt: FRIDAY_NOON,
  });
  db.crossModelChat.push({ id: CHAT, userId: ALICE, namedAgentId: AGENT, ghostMode: false, archivedAt: null, titlePinned: true });
  db.userMemory.push({ id: 'um1', userId: ALICE, facts: { timezone: TZ } });
  db.namedAgentProactive.push({
    agentId: AGENT,
    ownerId: ALICE,
    enabled: true,
    settings: { sources: { mail: true, calendar: true, documents: true } },
    scheduleId: null,
    passStartedAt: null,
    lastPassAt: null,
    lastPassStatus: null,
    lastPassStats: null,
  });
  return db;
}

function addMeetingFinding(over: Partial<OpenMeetingFindingRow> & { id: string; status?: string }): any {
  const createdAt = over.createdAt ?? new Date(FRIDAY_NOON.getTime() - 2 * DAY);
  const row = {
    id: over.id,
    agentId: AGENT,
    ownerId: ALICE,
    key: over.key ?? `meeting:m1:action:${over.id}`,
    kind: 'open_loop',
    status: over.status ?? 'open',
    snoozedUntil: null,
    source: 'meeting',
    sourceId: over.sourceId ?? 'm1',
    title: over.title ?? 'Send revised pricing deck to Dana',
    summary: over.summary ?? 'Action item from "Q4 Renewal Review" · Owner: Ana',
    dueAt: over.dueAt ?? null,
    action: over.action ?? {
      checklist: ['Send revised pricing deck to Dana'],
      meetingId: 'm1',
      meetingTitle: 'Q4 Renewal Review',
      owner: 'Ana',
      participantEmails: ['dana@vendor.test'],
    },
    escalatedAt: over.escalatedAt ?? null,
    seenCount: 1,
    lastSeenAt: createdAt,
    resolvedAt: null,
    createdAt,
    updatedAt: createdAt,
  };
  mockDb.namedAgentFinding.push(row);
  return row;
}

function sentMail(over: Partial<MailItem>): MailItem {
  return {
    type: 'mail',
    ref: 'M1',
    provider: 'google',
    source: 'gmail',
    messageId: 'msg-1',
    threadKey: 't_1',
    folder: 'sent',
    subject: 'Q4 Renewal Review — revised pricing deck',
    from: 'ana@corp.test',
    fromAddress: 'ana@corp.test',
    toAddresses: ['dana@vendor.test'],
    date: new Date(FRIDAY_NOON.getTime() - 2 * H),
    snippet: 'Hi Dana, attached is the revised pricing deck we discussed.',
    unread: false,
    ...over,
  };
}

function makeReaders(sent: MailItem[], docs: DocItem[] = []): ScanReaders {
  return {
    mail: jest.fn(async (_o, _p, folder) => (folder === 'sent' ? sent.map(({ ref: _r, ...rest }) => rest) : [])),
    mailBody: jest.fn(async () => ''),
    events: jest.fn(async () => []),
    docs: jest.fn(async () => docs.map(({ ref: _r, ...rest }) => rest)),
    docText: jest.fn(async () => ''),
  };
}

beforeEach(() => {
  mockDb = seedBase();
  jest.clearAllMocks();
  mockAvailability.mockResolvedValue({ mail: ['google'], calendar: ['google'], documents: ['google'] });
});

describe('silent commitment auto-closure precision', () => {
  it('silently closes an open meeting commitment when a sent email matches recipient + action topic', async () => {
    const f = addMeetingFinding({ id: 'f-deck' });
    const mail = sentMail({
      messageId: 'sent-deck-1',
      subject: 'Revised pricing deck',
      toAddresses: ['dana@vendor.test'],
      snippet: 'Attached is the revised pricing deck for Q4.',
    });

    const res = await reconcileOpenMeetingCommitments({
      agentId: AGENT,
      ownerId: ALICE,
      now: FRIDAY_NOON,
      tz: TZ,
      quiet: false,
      items: [mail],
      ownerAddresses: ['ana@corp.test'],
    });

    expect(res.checked).toBe(1);
    expect(res.closed).toHaveLength(1);
    expect(res.closed[0].id).toBe('f-deck');
    expect(res.surfaced).toHaveLength(0);

    const updated = mockDb.namedAgentFinding.find((r) => r.id === f.id)!;
    expect(updated.status).toBe('done');
    expect(updated.resolvedAt).toEqual(FRIDAY_NOON);
    expect(updated.action.closedBy).toMatchObject({
      kind: 'sent_email',
      source: 'gmail',
      refId: 'sent-deck-1',
      confidence: 'high',
      closedAt: FRIDAY_NOON.toISOString(),
    });
    expect(updated.action.closedBy.matchedTokens).toEqual(expect.arrayContaining(['deck']));
  });

  it('closes via meeting title + action keywords even when participantEmails were not captured', () => {
    const finding = addMeetingFinding({
      id: 'f-no-email',
      title: 'Share enterprise contract redlines',
      action: { meetingId: 'm2', meetingTitle: 'Acme Renewal', owner: 'Ana' },
    });
    const mail = sentMail({
      toAddresses: ['legal@acme.test'],
      subject: 'Acme Renewal — enterprise contract redlines',
      snippet: 'Here are the enterprise contract redlines.',
    });
    const ev = findClosureEvidence(finding, [mail], ['ana@corp.test'], FRIDAY_NOON);
    expect(ev).not.toBeNull();
    expect(ev!.kind).toBe('sent_email');
  });

  it('closes when the staged follow-up draft subject itself was sent', () => {
    const finding = addMeetingFinding({
      id: 'f-staged',
      title: 'Send onboarding timeline',
      action: {
        meetingId: 'm3',
        meetingTitle: 'Kickoff',
        owner: 'Ana',
        draft: { state: 'saved', subject: 'Follow-up: Kickoff', to: ['dana@vendor.test'] },
      },
    });
    const mail = sentMail({
      toAddresses: ['dana@vendor.test'],
      subject: 'Re: Follow-up: Kickoff',
      snippet: 'Thanks everyone, sending the recap.',
    });
    const ev = findClosureEvidence(finding, [mail], ['ana@corp.test'], FRIDAY_NOON);
    expect(ev).not.toBeNull();
    expect(ev!.refId).toBe('msg-1');
  });

  it('closes a doc-oriented commitment when a matching document was modified after the meeting', () => {
    const finding = addMeetingFinding({
      id: 'f-doc',
      title: 'Update Q4 roadmap specification',
      action: { meetingId: 'm4', meetingTitle: 'Product Sync', owner: 'Ana' },
    });
    const doc: DocItem = {
      type: 'doc',
      ref: 'D1',
      provider: 'google',
      source: 'google_drive',
      fileId: 'file-q4',
      name: 'Q4 Roadmap Specification',
      kind: 'Doc',
      modified: new Date(FRIDAY_NOON.getTime() - H),
      owner: 'Ana',
      readable: true,
    };
    const ev = findClosureEvidence(finding, [doc], ['ana@corp.test'], FRIDAY_NOON);
    expect(ev).toMatchObject({ kind: 'document_updated', source: 'google_drive', refId: 'file-q4' });
  });

  it('NEVER falsely closes on unrelated email to the same recipient, pre-meeting email, inbound email, or deferral', () => {
    const finding = addMeetingFinding({ id: 'f-precise' });

    // 1. Unrelated email to the exact same recipient mentioning their name.
    const lunch = sentMail({
      subject: 'Lunch tomorrow?',
      toAddresses: ['dana@vendor.test'],
      snippet: 'Hi Dana, want to grab coffee around noon?',
    });
    expect(findClosureEvidence(finding, [lunch], ['ana@corp.test'], FRIDAY_NOON)).toBeNull();

    // 2. Sent email timestamped BEFORE the meeting happened.
    const preMeeting = sentMail({
      subject: 'Q4 Renewal Review — revised pricing deck',
      toAddresses: ['dana@vendor.test'],
      date: new Date(finding.createdAt.getTime() - 3 * H),
    });
    expect(findClosureEvidence(finding, [preMeeting], ['ana@corp.test'], FRIDAY_NOON)).toBeNull();

    // 3. Inbound (received) email — not sent by owner.
    const inbound = sentMail({
      folder: 'inbox',
      fromAddress: 'dana@vendor.test',
      toAddresses: ['ana@corp.test'],
      subject: 'Q4 Renewal Review — revised pricing deck',
    });
    expect(findClosureEvidence(finding, [inbound], ['ana@corp.test'], FRIDAY_NOON)).toBeNull();

    // 4. Deferral / still-working email must NOT close the commitment.
    const deferred = sentMail({
      subject: 'Q4 Renewal Review — revised pricing deck',
      toAddresses: ['dana@vendor.test'],
      snippet: 'Hi Dana, still working on the revised pricing deck — will send it Monday.',
    });
    expect(findClosureEvidence(finding, [deferred], ['ana@corp.test'], FRIDAY_NOON)).toBeNull();

    // 5. Unrelated sent email to someone else sharing only one vague token.
    const other = sentMail({
      subject: 'Revised hiring plan',
      toAddresses: ['bob@other.test'],
      snippet: 'Sharing our hiring plan updates.',
    });
    expect(findClosureEvidence(finding, [other], ['ana@corp.test'], FRIDAY_NOON)).toBeNull();
  });
});

describe('overdue, stale (>= 3 days), and Friday open-loop detection + caps', () => {
  it('classifies overdue, stale (>=3d), and Friday open loops accurately', () => {
    // Past dueAt -> overdue on any weekday.
    expect(classifyOpenCommitment({ dueAt: new Date(TUESDAY_NOON.getTime() - H), createdAt: new Date(TUESDAY_NOON.getTime() - 12 * H) }, TUESDAY_NOON, TZ)).toBe('overdue');
    // Unclosed >= 3 days -> stale on any weekday.
    expect(classifyOpenCommitment({ dueAt: null, createdAt: new Date(TUESDAY_NOON.getTime() - 3 * DAY - H) }, TUESDAY_NOON, TZ)).toBe('stale');
    // 1.5 days old, no dueAt, on a Tuesday -> NOT surfaced.
    expect(classifyOpenCommitment({ dueAt: null, createdAt: new Date(TUESDAY_NOON.getTime() - 36 * H) }, TUESDAY_NOON, TZ)).toBeNull();
    // 1.5 days old, no dueAt, on a Friday -> friday_open_loop!
    expect(classifyOpenCommitment({ dueAt: null, createdAt: new Date(FRIDAY_NOON.getTime() - 36 * H) }, FRIDAY_NOON, TZ)).toBe('friday_open_loop');
    // Brand new (2 hours old, no weekend due date) on a Friday -> NOT surfaced yet.
    expect(classifyOpenCommitment({ dueAt: null, createdAt: new Date(FRIDAY_NOON.getTime() - 2 * H) }, FRIDAY_NOON, TZ)).toBeNull();
  });

  it('respects quiet hours: silent auto-closure runs, but overdue surfacing is held', async () => {
    const closable = addMeetingFinding({ id: 'f-close', title: 'Send revised pricing deck to Dana', createdAt: new Date(FRIDAY_QUIET.getTime() - 4 * DAY) });
    const overdue = addMeetingFinding({
      id: 'f-overdue',
      title: 'Deliver security questionnaire',
      dueAt: new Date(FRIDAY_QUIET.getTime() - DAY),
      createdAt: new Date(FRIDAY_QUIET.getTime() - 4 * DAY),
    });

    const res = await reconcileOpenMeetingCommitments({
      agentId: AGENT,
      ownerId: ALICE,
      now: FRIDAY_QUIET,
      tz: TZ,
      quiet: true,
      items: [sentMail({ date: new Date(FRIDAY_QUIET.getTime() - H) })],
      ownerAddresses: ['ana@corp.test'],
    });

    expect(res.closed.map((c) => c.id)).toEqual([closable.id]);
    expect(res.surfaced).toEqual([]);
    expect(res.heldForQuiet).toBe(1);
    expect(mockDb.namedAgentFinding.find((f) => f.id === overdue.id)!.escalatedAt).toBeNull();
  });

  it('strictly enforces per-agent and owner-wide daily caps and avoids same-day duplicate reminders', async () => {
    // Seed 5 overdue commitments (> escalationsPerDayMax = 3).
    for (let i = 0; i < 5; i += 1) {
      addMeetingFinding({
        id: `f-od-${i}`,
        title: `Overdue commitment ${i}`,
        dueAt: new Date(TUESDAY_NOON.getTime() - (5 - i) * DAY),
        createdAt: new Date(TUESDAY_NOON.getTime() - 6 * DAY),
      });
    }

    const r1 = await reconcileOpenMeetingCommitments({
      agentId: AGENT,
      ownerId: ALICE,
      now: TUESDAY_NOON,
      tz: TZ,
      quiet: false,
      items: [],
      ownerAddresses: ['ana@corp.test'],
    });
    expect(r1.surfaced).toHaveLength(PROACTIVE_LIMITS.escalationsPerDayMax);
    expect(r1.heldForCap).toBe(2);

    // Second pass later the same local day: cap is full -> 0 surfaced.
    const r2 = await reconcileOpenMeetingCommitments({
      agentId: AGENT,
      ownerId: ALICE,
      now: new Date(TUESDAY_NOON.getTime() + 2 * H),
      tz: TZ,
      quiet: false,
      items: [],
      ownerAddresses: ['ana@corp.test'],
    });
    expect(r2.surfaced).toHaveLength(0);
    expect(r2.heldForCap).toBe(2);

    // Owner-wide daily cap shared across agents.
    mockDb = seedBase();
    for (let i = 0; i < PROACTIVE_LIMITS.escalationsPerOwnerDayMax - 1; i += 1) {
      mockDb.namedAgentFinding.push({
        id: `other-${i}`,
        agentId: OTHER_AGENT,
        ownerId: ALICE,
        key: `gmail:o${i}:decision`,
        kind: 'decision',
        status: 'open',
        source: 'gmail',
        sourceId: `o${i}`,
        title: `Other ${i}`,
        summary: '',
        dueAt: null,
        action: null,
        escalatedAt: new Date(TUESDAY_NOON.getTime() - H),
        seenCount: 1,
        lastSeenAt: TUESDAY_NOON,
        resolvedAt: null,
        createdAt: TUESDAY_NOON,
        updatedAt: TUESDAY_NOON,
      });
    }
    addMeetingFinding({ id: 'f-cap-1', title: 'First overdue', dueAt: new Date(TUESDAY_NOON.getTime() - DAY), createdAt: new Date(TUESDAY_NOON.getTime() - 5 * DAY) });
    addMeetingFinding({ id: 'f-cap-2', title: 'Second overdue', dueAt: new Date(TUESDAY_NOON.getTime() - H), createdAt: new Date(TUESDAY_NOON.getTime() - 4 * DAY) });

    const rOwner = await reconcileOpenMeetingCommitments({
      agentId: AGENT,
      ownerId: ALICE,
      now: TUESDAY_NOON,
      tz: TZ,
      quiet: false,
      items: [],
      ownerAddresses: ['ana@corp.test'],
    });
    expect(rOwner.surfaced).toHaveLength(1);
    expect(rOwner.surfaced[0].id).toBe('f-cap-1');
    expect(rOwner.heldForCap).toBe(1);
  });
});

describe('proactive-pass integration', () => {
  const passDeps = (over: Partial<PassDeps> = {}): PassDeps => ({
    now: () => FRIDAY_NOON,
    model: async () => JSON.stringify({ findings: [] }),
    ...over,
  });

  it('silently auto-closes matched commitment during runProactivePass without nagging the owner', async () => {
    const f = addMeetingFinding({ id: 'f-silent' });
    const mail = sentMail({
      subject: 'Q4 Renewal Review — revised pricing deck',
      toAddresses: ['dana@vendor.test'],
      snippet: 'Attached is the revised pricing deck.',
    });

    const r = await runProactivePass(AGENT, ALICE, { trigger: 'schedule' }, passDeps({ readers: makeReaders([mail]) }));
    expect(r.status).toBe('ok');
    expect(r.stats).toMatchObject({ new: 0, commitmentsClosed: 1, commitmentsSurfaced: 0 });
    expect(mockDb.namedAgentFinding.find((x) => x.id === f.id)!.status).toBe('done');
    // Silent auto-closure: zero home-chat nag notes posted!
    expect(mockDb.crossModelMessage.filter((m) => m.chatId === CHAT)).toHaveLength(0);
  });

  it('surfaces overdue and Friday open-loop commitments in the proactive pass home-chat note (without leaking content to logs)', async () => {
    addMeetingFinding({
      id: 'f-fri-overdue',
      title: 'Send finalized vendor SOW',
      dueAt: new Date(FRIDAY_NOON.getTime() - DAY),
      createdAt: new Date(FRIDAY_NOON.getTime() - 4 * DAY),
      action: { meetingId: 'm9', meetingTitle: 'Vendor Kickoff', owner: 'Bo' },
    });
    addMeetingFinding({
      id: 'f-fri-week',
      title: 'Confirm Q4 training dates',
      dueAt: null,
      createdAt: new Date(FRIDAY_NOON.getTime() - 2 * DAY),
      action: { meetingId: 'm9', meetingTitle: 'Vendor Kickoff', owner: 'Ana' },
    });

    const r = await runProactivePass(AGENT, ALICE, { trigger: 'schedule' }, passDeps({ readers: makeReaders([]) }));
    expect(r.status).toBe('ok');
    expect(r.stats).toMatchObject({ commitmentsClosed: 0, commitmentsSurfaced: 2 });

    const notes = mockDb.crossModelMessage.filter((m) => m.chatId === CHAT && m.metadata?.kind === 'proactive_pass');
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain('**Friday open-loop check**');
    expect(notes[0].content).toContain('Send finalized vendor SOW');
    expect(notes[0].content).toContain('Confirm Q4 training dates');
    expect(notes[0].content).toContain('Nothing was sent.');

    // Privacy: finding titles never reach logs.
    const logged = JSON.stringify([mockLogger.info.mock.calls, mockLogger.warn.mock.calls, mockLogger.error.mock.calls]);
    expect(logged).not.toContain('vendor SOW');
    expect(logged).not.toContain('training dates');
  });
});
