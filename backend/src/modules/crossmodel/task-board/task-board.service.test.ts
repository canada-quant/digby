/**
 * Unit tests for G10 State-Only User Task Board service.
 */

const mockPrisma: any = {
  agentRun: { findMany: jest.fn() },
  crossModelChat: { findMany: jest.fn() },
  namedAgentFinding: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  },
  chatSchedule: { findMany: jest.fn() },
  runJournalEntry: { findMany: jest.fn() },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import { AppError } from '../../../middleware/app-error';
import {
  TASK_BOARD_LIMITS,
  actOnTaskBoardFinding,
  cleanHumanText,
  extractRunSummary,
  getTaskBoard,
  normalizeFindingAction,
  sanitizeSafeHttpsUrl,
} from './task-board.service';

const NOW = new Date('2026-12-02T15:00:00.000Z');
const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';

function resetEmptyDb() {
  mockPrisma.namedAgentFinding.updateMany.mockResolvedValue({ count: 0 });
  mockPrisma.agentRun.findMany.mockResolvedValue([]);
  mockPrisma.crossModelChat.findMany.mockResolvedValue([]);
  mockPrisma.namedAgentFinding.findMany.mockResolvedValue([]);
  mockPrisma.chatSchedule.findMany.mockResolvedValue([]);
  mockPrisma.runJournalEntry.findMany.mockResolvedValue([]);
  mockPrisma.namedAgentFinding.findFirst.mockResolvedValue(null);
}

beforeEach(() => {
  jest.clearAllMocks();
  resetEmptyDb();
});

describe('pure sanitizers', () => {
  it('strips harness prefixes, raw UUIDs, internal ids, and markdown clutter', () => {
    expect(
      cleanHumanText(
        '[PROACTIVE PASS] Follow up on invoice 123e4567-e89b-12d3-a456-426614174000 cf_abc12345 — **Q4**',
        120,
      ),
    ).toBe('Follow up on invoice — Q4');
  });

  it('rejects non-https, credentialed, and loopback URLs', () => {
    expect(sanitizeSafeHttpsUrl('https://mail.google.com/mail/u/0/#drafts')).toBe(
      'https://mail.google.com/mail/u/0/#drafts',
    );
    expect(sanitizeSafeHttpsUrl('http://example.com/a')).toBeNull();
    expect(sanitizeSafeHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeSafeHttpsUrl('https://user:pass@example.com/a')).toBeNull();
    expect(sanitizeSafeHttpsUrl('https://localhost:3000/a')).toBeNull();
    expect(sanitizeSafeHttpsUrl('https://127.0.0.1/a')).toBeNull();
  });

  it('normalizes finding action with safe draft, checklist, prep, and top-level link', () => {
    const normalized = normalizeFindingAction({
      draft: {
        state: 'saved',
        provider: 'google',
        to: ['alex@example.com'],
        subject: 'Re: Proposal',
        body: 'Following up on our Q4 timeline.',
        link: 'https://mail.google.com/mail/u/0/#drafts/123',
        links: {
          gmail: 'https://mail.google.com/mail/u/0/#drafts/123',
          bad: 'javascript:void(0)',
        },
      },
      checklist: ['- Confirm scope 123e4567-e89b-12d3-a456-426614174000', 'Send agenda'],
      prep: '[SYSTEM] Review budget deck before 2pm.',
    });
    expect(normalized).toEqual({
      draft: {
        state: 'saved',
        provider: 'google',
        to: ['alex@example.com'],
        subject: 'Re: Proposal',
        body: 'Following up on our Q4 timeline.',
        link: 'https://mail.google.com/mail/u/0/#drafts/123',
        links: { gmail: 'https://mail.google.com/mail/u/0/#drafts/123' },
      },
      checklist: ['Confirm scope', 'Send agenda'],
      prep: 'Review budget deck before 2pm.',
      link: 'https://mail.google.com/mail/u/0/#drafts/123',
    });
  });

  it('extractRunSummary prefers titleStep and falls back to cleaned input prompt', () => {
    expect(extractRunSummary({ prompt: 'ignored' }, 'Drafting Q4 budget')).toBe('Drafting Q4 budget');
    expect(extractRunSummary({ prompt: '[SCHEDULED RUN] Check daily sales' }, null)).toBe('Check daily sales');
  });
});

describe('getTaskBoard', () => {
  it('aggregates running, waitingOnYou (confirmations with approvalPreview + findings), scheduled (with cronHuman), and done', async () => {
    // 1st agentRun.findMany = active coding runs; 2nd = recently completed runs
    mockPrisma.agentRun.findMany
      .mockResolvedValueOnce([
        {
          id: 'run-active-1',
          sessionId: 'chat-code-1',
          status: 'running',
          startedAt: new Date('2026-12-02T14:55:00.000Z'),
          createdAt: new Date('2026-12-02T14:54:00.000Z'),
          input: { prompt: 'Refactor invoices module' },
          state: { chat: { id: 'chat-code-1', title: 'Invoices cleanup', titleStep: 'Running tests' } },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'run-done-1',
          sessionId: 'chat-done-1',
          finishedAt: new Date('2026-12-02T13:00:00.000Z'),
          input: { prompt: 'Summarize weekly metrics' },
          state: { chat: { id: 'chat-done-1', title: 'Weekly metrics', titleStep: null } },
        },
      ]);

    // 1st crossModelChat.findMany = recent active candidates; 2nd = confirmation chats
    mockPrisma.crossModelChat.findMany
      .mockResolvedValueOnce([
        {
          id: 'chat-code-1', // already in activeAgentRuns -> deduped
          title: 'Invoices cleanup',
          titleStep: 'Running tests',
          updatedAt: new Date('2026-12-02T14:56:00.000Z'),
        },
        {
          id: 'chat-plain-live',
          title: 'Board deck outline',
          titleStep: null,
          updatedAt: new Date('2026-12-02T14:58:00.000Z'),
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'chat-email',
          title: 'Client follow-up',
          archivedAt: null,
          isSupervisor: false,
          isProjectSupervisor: false,
          codingState: null,
        },
      ]);

    // 1st namedAgentFinding.findMany = open findings; 2nd = recently resolved findings
    mockPrisma.namedAgentFinding.findMany
      .mockResolvedValueOnce([
        {
          id: 'finding-late',
          agentId: 'agent-1',
          kind: 'open_loop',
          source: 'gmail',
          title: 'Waiting on vendor quote',
          summary: 'Sent 4 days ago with no reply.',
          dueAt: new Date('2026-12-04T17:00:00.000Z'),
          action: {
            draft: {
              state: 'saved',
              provider: 'google',
              to: ['vendor@example.com'],
              subject: 'Re: Quote',
              body: 'Quick bump on this.',
              link: 'https://mail.google.com/mail/u/0/#drafts',
            },
          },
          createdAt: new Date('2026-12-02T12:00:00.000Z'),
          agent: { name: 'Executive Assistant', emoji: '📬', homeChatId: 'chat-agent-1' },
        },
        {
          id: 'finding-soon',
          agentId: 'agent-1',
          kind: 'deadline',
          source: 'google_calendar',
          title: 'Submit Q4 budget',
          summary: 'Due tomorrow afternoon.',
          dueAt: new Date('2026-12-03T16:00:00.000Z'),
          action: { checklist: ['Verify headcount', 'Approve travel line'] },
          createdAt: new Date('2026-12-02T10:00:00.000Z'),
          agent: { name: 'Executive Assistant', emoji: '📬', homeChatId: 'chat-agent-1' },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'finding-done-1',
          agentId: 'agent-1',
          kind: 'meeting',
          source: 'google_calendar',
          title: 'Prep design review',
          summary: 'Agenda shared with team.',
          resolvedAt: new Date('2026-12-02T14:00:00.000Z'),
          agent: { homeChatId: 'chat-agent-1' },
        },
      ]);

    mockPrisma.chatSchedule.findMany.mockResolvedValueOnce([
      {
        id: 'sched-1',
        sessionId: 'chat-briefing',
        name: 'Morning briefing',
        prompt: 'Summarize unread mail and today’s meetings',
        kind: 'recurring',
        intervalSec: null,
        cronExpr: '0 8 * * 1-5',
        timezone: 'America/Edmonton',
        nextRunAt: new Date('2026-12-03T15:00:00.000Z'),
        lastFiredAt: new Date('2026-12-02T15:00:00.000Z'),
        lastStatus: 'started',
        consecFailures: 0,
        enabled: true,
        promptSetBy: 'user',
        ownerSubscribed: true,
        chat: { title: 'Daily assistant', isSupervisor: false, isProjectSupervisor: false },
      },
    ]);

    mockPrisma.runJournalEntry.findMany.mockResolvedValueOnce([
      {
        runId: 'run-done-1',
        goal: 'Weekly metrics',
        outcome: 'Compiled MRR and churn tables for 123e4567-e89b-12d3-a456-426614174000.',
      },
    ]);

    const board = await getTaskBoard(
      { userId: USER_ID, isAdmin: false },
      {
        now: NOW,
        getBusyChatIds: async () => new Set(['chat-plain-live']),
        listPendingConfirmations: async () => [
          {
            id: 'cf_fresh1',
            userId: USER_ID,
            chatId: 'chat-email',
            tool: 'gmail_send_email',
            args: { to: 'sam@acme.test', subject: 'Invoice #42', body: 'Attached is invoice #42.' },
            summary: 'Send email to sam@acme.test',
            createdAt: new Date('2026-12-02T14:50:00.000Z'),
            expiresAt: new Date('2026-12-09T14:50:00.000Z'),
            triggeredBy: 'Your rule: always ask before sending email',
          },
          {
            id: 'cf_stale1',
            userId: USER_ID,
            chatId: 'chat-email',
            tool: 'slack_post_message',
            args: { channel: '#general', text: 'Old update' },
            summary: 'Post update to #general',
            createdAt: new Date('2026-11-20T10:00:00.000Z'),
            expiresAt: new Date('2026-11-27T10:00:00.000Z'),
          },
        ],
      },
    );

    // Woke snoozed findings scoped to USER_ID
    expect(mockPrisma.namedAgentFinding.updateMany).toHaveBeenCalledWith({
      where: { ownerId: USER_ID, status: 'snoozed', snoozedUntil: { lte: NOW } },
      data: { status: 'open', snoozedUntil: null },
    });

    // Running: deduped coding run + live plain chat, newest first
    expect(board.running).toHaveLength(2);
    expect(board.running[0]).toMatchObject({
      chatId: 'chat-plain-live',
      title: 'Board deck outline',
      source: 'chat',
    });
    expect(board.running[1]).toMatchObject({
      id: 'run-active-1',
      chatId: 'chat-code-1',
      title: 'Invoices cleanup',
      summary: 'Running tests',
      source: 'coding',
    });

    // Waiting on you: fresh confirmation first, then findings sorted by dueAt asc, then stale confirmation last
    expect(board.waitingOnYou.map((x) => x.id)).toEqual([
      'cf_fresh1',
      'finding-soon',
      'finding-late',
      'cf_stale1',
    ]);
    const freshConfirm = board.waitingOnYou[0];
    expect(freshConfirm.itemType).toBe('confirmation');
    if (freshConfirm.itemType === 'confirmation') {
      expect(freshConfirm.stale).toBe(false);
      expect(freshConfirm.approvalPreview).toMatchObject({
        who: 'sam@acme.test',
        where: 'Gmail',
        reversible: false,
      });
      expect(freshConfirm.approvalPreview.whatChanges).toContain('Invoice #42');
    }
    const staleConfirm = board.waitingOnYou[3];
    expect(staleConfirm.itemType === 'confirmation' && staleConfirm.stale).toBe(true);

    // Scheduled: humanized cron
    expect(board.scheduled).toHaveLength(1);
    expect(board.scheduled[0]).toMatchObject({
      id: 'sched-1',
      name: 'Morning briefing',
      cronExpr: '0 8 * * 1-5',
      cronHuman: 'Every weekday at 8:00 AM (America/Edmonton)',
      timezone: 'America/Edmonton',
      consecFailures: 0,
      sessionId: 'chat-briefing',
    });

    // Done: merged resolved finding + completed run (UUID stripped from journal outcome), newest first
    expect(board.done).toHaveLength(2);
    expect(board.done[0]).toMatchObject({ id: 'finding-done-1', itemType: 'finding' });
    expect(board.done[1]).toMatchObject({
      id: 'run-done-1',
      itemType: 'run',
      summary: 'Compiled MRR and churn tables for .',
    });
    expect(board.done[1].summary).not.toContain('123e4567-e89b-12d3-a456-426614174000');

    expect(board.counts).toEqual({ running: 2, waitingOnYou: 4, scheduled: 1, done: 2 });
    expect(board.generatedAt).toBe(NOW.toISOString());
  });

  it('excludes internal fleet/supervisor chats, system sweeps, archived chats, and other users rows for non-admins', async () => {
    mockPrisma.crossModelChat.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'chat-sup',
          title: 'Fleet Supervisor',
          archivedAt: null,
          isSupervisor: true,
          isProjectSupervisor: false,
          codingState: null,
        },
        {
          id: 'chat-archived',
          title: 'Old chat',
          archivedAt: new Date('2026-12-01T00:00:00.000Z'),
          isSupervisor: false,
          isProjectSupervisor: false,
          codingState: null,
        },
      ]);

    mockPrisma.chatSchedule.findMany.mockResolvedValueOnce([
      {
        id: 'sched-sys',
        sessionId: 'chat-1',
        name: null,
        prompt: 'Internal system watch',
        kind: 'recurring',
        intervalSec: 3600,
        cronExpr: null,
        timezone: null,
        nextRunAt: new Date('2026-12-02T16:00:00.000Z'),
        lastFiredAt: null,
        lastStatus: null,
        consecFailures: 0,
        enabled: true,
        promptSetBy: 'system',
        ownerSubscribed: false,
        chat: { title: 'Lane', isSupervisor: false, isProjectSupervisor: false },
      },
      {
        id: 'sched-sup',
        sessionId: 'chat-sup',
        name: 'Fleet sweep',
        prompt: 'Sweep fleet',
        kind: 'recurring',
        intervalSec: 3600,
        cronExpr: null,
        timezone: null,
        nextRunAt: new Date('2026-12-02T16:00:00.000Z'),
        lastFiredAt: null,
        lastStatus: null,
        consecFailures: 0,
        enabled: true,
        promptSetBy: 'user',
        ownerSubscribed: true,
        chat: { title: 'Fleet Supervisor', isSupervisor: true, isProjectSupervisor: false },
      },
    ]);

    const board = await getTaskBoard(
      { userId: USER_ID, isAdmin: false },
      {
        now: NOW,
        listPendingConfirmations: async () => [
          {
            id: 'cf_sup',
            userId: USER_ID,
            chatId: 'chat-sup',
            tool: 'send_chat_message',
            args: { chatId: 'x', content: 'hello' },
            summary: 'Supervisor message',
            createdAt: NOW,
            expiresAt: new Date(NOW.getTime() + 60_000),
          },
          {
            id: 'cf_archived',
            userId: USER_ID,
            chatId: 'chat-archived',
            tool: 'send_chat_message',
            args: { chatId: 'x', content: 'hello' },
            summary: 'Archived chat message',
            createdAt: NOW,
            expiresAt: new Date(NOW.getTime() + 60_000),
          },
          {
            id: 'cf_other',
            userId: OTHER_USER_ID,
            chatId: 'chat-other',
            tool: 'gmail_send_email',
            args: { to: 'a@b.c' },
            summary: 'Other user confirmation',
            createdAt: NOW,
            expiresAt: new Date(NOW.getTime() + 60_000),
          },
        ],
      },
    );

    // Non-admin DB filter explicitly sets isSupervisor: false, isProjectSupervisor: false
    const runWhere = mockPrisma.agentRun.findMany.mock.calls[0][0].where;
    expect(runWhere.state.chat).toMatchObject({
      userId: USER_ID,
      archivedAt: null,
      isSupervisor: false,
      isProjectSupervisor: false,
    });

    expect(board.waitingOnYou).toEqual([]);
    expect(board.scheduled).toEqual([]);
  });

  it('caps done items to <= 15 newest items from the 48h window', async () => {
    const manyRuns = Array.from({ length: 12 }, (_, i) => ({
      id: `run-${i}`,
      sessionId: `chat-${i}`,
      finishedAt: new Date(NOW.getTime() - i * 60_000),
      input: { prompt: `Task ${i}` },
      state: { chat: { id: `chat-${i}`, title: `Chat ${i}`, titleStep: null } },
    }));
    const manyFindings = Array.from({ length: 10 }, (_, i) => ({
      id: `finding-${i}`,
      agentId: 'agent-1',
      kind: 'open_loop',
      source: 'gmail',
      title: `Finding ${i}`,
      summary: `Summary ${i}`,
      resolvedAt: new Date(NOW.getTime() - i * 90_000),
      agent: { homeChatId: 'chat-a' },
    }));
    mockPrisma.agentRun.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(manyRuns);
    mockPrisma.namedAgentFinding.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(manyFindings);

    const board = await getTaskBoard({ userId: USER_ID }, { now: NOW, listPendingConfirmations: async () => [] });
    expect(board.done).toHaveLength(TASK_BOARD_LIMITS.doneMax);
    expect(board.done.length).toBeLessThanOrEqual(15);
    for (let i = 1; i < board.done.length; i++) {
      expect(Date.parse(board.done[i - 1].completedAt)).toBeGreaterThanOrEqual(
        Date.parse(board.done[i].completedAt),
      );
    }
  });
});

describe('actOnTaskBoardFinding', () => {
  const FINDING_ID = '33333333-3333-4333-8333-333333333333';

  it('marks an owned finding done', async () => {
    mockPrisma.namedAgentFinding.findFirst.mockResolvedValueOnce({ id: FINDING_ID, agentId: 'agent-1' });
    mockPrisma.namedAgentFinding.updateMany.mockResolvedValueOnce({ count: 1 });

    const res = await actOnTaskBoardFinding(USER_ID, FINDING_ID, { action: 'done' }, { now: NOW });
    expect(res).toEqual({
      id: FINDING_ID,
      agentId: 'agent-1',
      status: 'done',
      snoozedUntil: null,
      resolvedAt: NOW.toISOString(),
    });
    expect(mockPrisma.namedAgentFinding.updateMany).toHaveBeenCalledWith({
      where: { id: FINDING_ID, ownerId: USER_ID },
      data: { status: 'done', resolvedAt: NOW, snoozedUntil: null },
    });
  });

  it('dismisses an owned finding', async () => {
    mockPrisma.namedAgentFinding.findFirst.mockResolvedValueOnce({ id: FINDING_ID, agentId: 'agent-1' });
    mockPrisma.namedAgentFinding.updateMany.mockResolvedValueOnce({ count: 1 });

    const res = await actOnTaskBoardFinding(USER_ID, FINDING_ID, { action: 'dismiss' }, { now: NOW });
    expect(res.status).toBe('dismissed');
    expect(res.resolvedAt).toBe(NOW.toISOString());
  });

  it('snoozes an owned finding for requested hours (default 24h)', async () => {
    mockPrisma.namedAgentFinding.findFirst.mockResolvedValueOnce({ id: FINDING_ID, agentId: 'agent-1' });
    mockPrisma.namedAgentFinding.updateMany.mockResolvedValueOnce({ count: 1 });

    const res = await actOnTaskBoardFinding(
      USER_ID,
      FINDING_ID,
      { action: 'snooze', snoozeHours: 48 },
      { now: NOW },
    );
    expect(res.status).toBe('snoozed');
    expect(res.snoozedUntil).toBe(new Date(NOW.getTime() + 48 * 3_600_000).toISOString());
    expect(res.resolvedAt).toBeNull();
  });

  it('throws 404 when finding does not exist or belongs to another user', async () => {
    mockPrisma.namedAgentFinding.findFirst.mockResolvedValueOnce(null);
    await expect(
      actOnTaskBoardFinding(OTHER_USER_ID, FINDING_ID, { action: 'done' }, { now: NOW }),
    ).rejects.toMatchObject({ statusCode: 404, message: 'Finding not found' });
  });

  it('throws 400 on out-of-range snoozeHours', async () => {
    mockPrisma.namedAgentFinding.findFirst.mockResolvedValueOnce({ id: FINDING_ID, agentId: 'agent-1' });
    await expect(
      actOnTaskBoardFinding(USER_ID, FINDING_ID, { action: 'snooze', snoozeHours: 0 }, { now: NOW }),
    ).rejects.toBeInstanceOf(AppError);
  });
});
