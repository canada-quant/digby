// @vitest-environment jsdom
/**
 * G10 — TaskBoardDrawer & TaskBoardView component tests.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import type { TaskBoardData } from '@/lib/api/task-board';
import TaskBoardDrawer, { TaskBoardView, defaultTaskBoardTab } from './TaskBoardDrawer';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const SAMPLE_DATA: TaskBoardData = {
  running: [
    {
      id: 'run-1',
      chatId: 'chat-run-1',
      title: 'Invoices cleanup',
      startedAt: '2026-12-02T14:55:00.000Z',
      summary: 'Running verification suite',
      source: 'coding',
    },
  ],
  waitingOnYou: [
    {
      itemType: 'confirmation',
      id: 'cf_1',
      chatId: 'chat-wait-1',
      chatTitle: 'Board update',
      tool: 'gmail_send_email',
      summary: 'Send board update email',
      createdAt: '2026-12-02T14:40:00.000Z',
      expiresAt: '2026-12-09T14:40:00.000Z',
      stale: false,
      approvalPreview: {
        who: 'board@acme.test',
        where: 'Gmail',
        whatChanges: 'Send email "Monthly Update"',
        reversible: false,
      },
    },
    {
      itemType: 'finding',
      id: 'finding-1',
      agentId: 'agent-1',
      kind: 'deadline',
      source: 'google_calendar',
      title: 'Submit Q4 budget',
      summary: 'Due tomorrow at 4 PM.',
      dueAt: '2026-12-03T23:00:00.000Z',
      createdAt: '2026-12-02T11:00:00.000Z',
      action: null,
    },
  ],
  scheduled: [
    {
      id: 'job-1',
      name: 'Morning briefing',
      prompt: 'Summarize unread mail and meetings',
      kind: 'recurring',
      intervalSec: null,
      cronExpr: '0 8 * * 1-5',
      cronHuman: 'Every weekday at 8:00 AM (America/Edmonton)',
      timezone: 'America/Edmonton',
      nextRunAt: '2026-12-03T15:00:00.000Z',
      lastFiredAt: '2026-12-02T15:00:00.000Z',
      lastStatus: 'started',
      consecFailures: 1,
      sessionId: 'chat-sched-1',
      chatTitle: 'Daily assistant',
      enabled: true,
    },
  ],
  done: [
    {
      id: 'done-1',
      itemType: 'run',
      title: 'Weekly metrics',
      summary: 'Compiled MRR and churn tables.',
      completedAt: '2026-12-02T13:00:00.000Z',
      chatId: 'chat-done-1',
    },
  ],
  counts: { running: 1, waitingOnYou: 2, scheduled: 1, done: 1 },
  generatedAt: '2026-12-02T15:00:00.000Z',
};

describe('defaultTaskBoardTab', () => {
  it('picks waitingOnYou when non-empty, otherwise falls through running -> scheduled -> done', () => {
    expect(defaultTaskBoardTab(SAMPLE_DATA)).toBe('waitingOnYou');
    expect(defaultTaskBoardTab({ ...SAMPLE_DATA, waitingOnYou: [] })).toBe('running');
    expect(defaultTaskBoardTab({ ...SAMPLE_DATA, waitingOnYou: [], running: [] })).toBe('scheduled');
    expect(defaultTaskBoardTab({ ...SAMPLE_DATA, waitingOnYou: [], running: [], scheduled: [] })).toBe('done');
  });
});

describe('TaskBoardDrawer & TaskBoardView', () => {
  it('switches across all 4 state-only tabs and triggers 1-tap actions', async () => {
    const onOpenChange = vi.fn();
    const onRefresh = vi.fn();
    const onOpenChat = vi.fn();
    const onConfirm = vi.fn();
    const onReject = vi.fn();
    const onFindingAction = vi.fn();
    const onRunJobNow = vi.fn();
    const onToggleJobEnabled = vi.fn();

    await act(async () => {
      root.render(
        createElement(TaskBoardDrawer, {
          open: true,
          onOpenChange,
          data: SAMPLE_DATA,
          onRefresh,
          onOpenChat,
          onConfirm,
          onReject,
          onFindingAction,
          onRunJobNow,
          onToggleJobEnabled,
        }),
      );
    });

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="task-board-drawer"]')).toBeTruthy();

    // Default tab is Waiting on You — confirm & finding action work
    expect(host.querySelector('[data-approval-who]')?.textContent).toBe('board@acme.test');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="approve-confirmation"]')?.click();
    });
    expect(onConfirm).toHaveBeenCalledWith(SAMPLE_DATA.waitingOnYou[0]);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="mark-finding-done"]')?.click();
    });
    expect(onFindingAction).toHaveBeenCalledWith('finding-1', 'done');

    // Switch to Running tab — clicking opens chat and closes drawer
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-task-board-tab="running"]')?.click();
    });
    expect(host.textContent).toContain('Invoices cleanup');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-running-item="chat-run-1"]')?.click();
    });
    expect(onOpenChat).toHaveBeenCalledWith('chat-run-1');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Switch to Scheduled tab — humanized cron, failure badge, 1-tap Run Now & Pause
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-task-board-tab="scheduled"]')?.click();
    });
    expect(host.textContent).toContain('Morning briefing');
    expect(host.textContent).toContain('Every weekday at 8:00 AM (America/Edmonton)');
    expect(host.textContent).toContain('1 recent failure');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="run-job-now"]')?.click();
    });
    expect(onRunJobNow).toHaveBeenCalledWith('job-1');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="toggle-job-enabled"]')?.click();
    });
    expect(onToggleJobEnabled).toHaveBeenCalledWith('job-1', false);

    // Switch to Done tab — clicking completed run opens chat
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-task-board-tab="done"]')?.click();
    });
    expect(host.textContent).toContain('Weekly metrics');
    expect(host.textContent).toContain('Compiled MRR and churn tables.');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-done-item="done-1"]')?.click();
    });
    expect(onOpenChat).toHaveBeenCalledWith('chat-done-1');

    // Escape closes drawer
    onOpenChange.mockClear();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('renders clean empty states on each tab when no items exist', async () => {
    const emptyData: TaskBoardData = {
      running: [],
      waitingOnYou: [],
      scheduled: [],
      done: [],
      counts: { running: 0, waitingOnYou: 0, scheduled: 0, done: 0 },
      generatedAt: '2026-12-02T15:00:00.000Z',
    };

    for (const [tab, testId] of [
      ['running', 'task-board-empty-running'],
      ['waitingOnYou', 'task-board-empty-waiting'],
      ['scheduled', 'task-board-empty-scheduled'],
      ['done', 'task-board-empty-done'],
    ] as const) {
      await act(async () => {
        root.render(
          createElement(TaskBoardView, {
            data: emptyData,
            activeTab: tab,
            onTabChange: vi.fn(),
            onRefresh: vi.fn(),
            onClose: vi.fn(),
            onOpenChat: vi.fn(),
            onConfirm: vi.fn(),
            onReject: vi.fn(),
            onFindingAction: vi.fn(),
            onRunJobNow: vi.fn(),
            onToggleJobEnabled: vi.fn(),
          }),
        );
      });
      expect(host.querySelector(`[data-testid="${testId}"]`)).toBeTruthy();
    }
  });

  it('renders the Show on Home switch when onToggleShowOnHome is provided and toggles visibility', async () => {
    const onToggleShowOnHome = vi.fn();

    await act(async () => {
      root.render(
        createElement(TaskBoardView, {
          data: SAMPLE_DATA,
          activeTab: 'waitingOnYou',
          onTabChange: vi.fn(),
          onRefresh: vi.fn(),
          onClose: vi.fn(),
          onOpenChat: vi.fn(),
          onConfirm: vi.fn(),
          onReject: vi.fn(),
          onFindingAction: vi.fn(),
          onRunJobNow: vi.fn(),
          onToggleJobEnabled: vi.fn(),
          showOnHome: false,
          onToggleShowOnHome,
        }),
      );
    });

    const sw = host.querySelector<HTMLButtonElement>('[data-testid="task-board-show-on-home-switch"]');
    expect(sw).toBeTruthy();
    expect(sw?.getAttribute('aria-checked')).toBe('false');
    await act(async () => { sw?.click(); });
    expect(onToggleShowOnHome).toHaveBeenCalledWith(true);
  });
});
