// @vitest-environment jsdom
/**
 * G10 — HomeActionFeed component tests.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import type { TaskBoardWaitingItem } from '@/lib/api/task-board';
import { __setViewModeForTests } from '@/lib/view-mode';
import HomeActionFeed from './HomeActionFeed';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  __setViewModeForTests({ viewMode: 'minimal', isAdmin: false, debugMode: null });
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const SAMPLE_CONFIRMATION: TaskBoardWaitingItem = {
  itemType: 'confirmation',
  id: 'cf_101',
  chatId: 'chat-email-1',
  chatTitle: 'Q4 Vendor Renewal',
  tool: 'gmail_send_email',
  summary: 'Send renewal email to vendor',
  createdAt: '2026-12-02T14:50:00.000Z',
  expiresAt: '2026-12-09T14:50:00.000Z',
  stale: false,
  approvalPreview: {
    who: 'billing@vendor.test',
    where: 'Gmail',
    whatChanges: 'Send email "Q4 Renewal"',
    amount: '1200 USD',
    reversible: false,
  },
};

const SAMPLE_FINDING: TaskBoardWaitingItem = {
  itemType: 'finding',
  id: 'f-1',
  agentId: 'a-1',
  agentName: 'Executive Assistant',
  chatId: 'chat-agent-1',
  kind: 'open_loop',
  source: 'gmail',
  title: 'Follow up with Sarah on contract redlines',
  summary: 'Waiting 4 days since your last email.',
  dueAt: '2026-12-03T18:00:00.000Z',
  createdAt: '2026-12-02T12:00:00.000Z',
  action: {
    draft: {
      state: 'saved',
      provider: 'google',
      subject: 'Re: Contract redlines',
      link: 'https://mail.google.com/mail/u/0/#drafts/d1',
    },
    checklist: ['Confirm liability cap', 'Attach signed NDA'],
    link: 'https://mail.google.com/mail/u/0/#drafts/d1',
  },
};

describe('HomeActionFeed', () => {
  it('renders nothing (zero clutter) when waitingOnYou is empty', async () => {
    await act(async () => {
      root.render(
        createElement(HomeActionFeed, {
          items: [],
          onConfirm: vi.fn(),
          onReject: vi.fn(),
          onFindingAction: vi.fn(),
          onOpenTaskBoard: vi.fn(),
        }),
      );
    });
    expect(host.innerHTML).toBe('');
  });

  it('renders confirmations with ApprovalPreviewDetails and fires 1-tap Approve / Reject', async () => {
    const onConfirm = vi.fn();
    const onReject = vi.fn();
    const onOpenTaskBoard = vi.fn();
    const onOpenChat = vi.fn();

    await act(async () => {
      root.render(
        createElement(HomeActionFeed, {
          items: [SAMPLE_CONFIRMATION],
          onConfirm,
          onReject,
          onFindingAction: vi.fn(),
          onOpenTaskBoard,
          onOpenChat,
        }),
      );
    });

    expect(host.querySelector('[data-testid="home-action-feed"]')).toBeTruthy();
    expect(host.querySelector('[data-approval-preview]')).toBeTruthy();
    expect(host.querySelector('[data-approval-who]')?.textContent).toBe('billing@vendor.test');
    expect(host.querySelector('[data-approval-where]')?.textContent).toBe('Gmail');
    expect(host.querySelector('[data-approval-amount]')?.textContent).toBe('1200 USD');
    expect(host.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

    const approveBtn = host.querySelector<HTMLButtonElement>('[data-action="approve-confirmation"]');
    const rejectBtn = host.querySelector<HTMLButtonElement>('[data-action="reject-confirmation"]');
    const openBoardBtn = host.querySelector<HTMLButtonElement>('[data-testid="home-action-feed-open-board"]');

    await act(async () => { approveBtn?.click(); });
    expect(onConfirm).toHaveBeenCalledWith(SAMPLE_CONFIRMATION);

    await act(async () => { rejectBtn?.click(); });
    expect(onReject).toHaveBeenCalledWith(SAMPLE_CONFIRMATION);

    await act(async () => { openBoardBtn?.click(); });
    expect(onOpenTaskBoard).toHaveBeenCalledTimes(1);
  });

  it('renders stale confirmations with Dismiss only (never Approve)', async () => {
    const onReject = vi.fn();
    const staleItem: TaskBoardWaitingItem = { ...SAMPLE_CONFIRMATION, stale: true };

    await act(async () => {
      root.render(
        createElement(HomeActionFeed, {
          items: [staleItem],
          onConfirm: vi.fn(),
          onReject,
          onFindingAction: vi.fn(),
          onOpenTaskBoard: vi.fn(),
        }),
      );
    });

    expect(host.querySelector('[data-action="approve-confirmation"]')).toBeNull();
    const dismissBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Dismiss'));
    expect(dismissBtn).toBeTruthy();
    await act(async () => { dismissBtn?.click(); });
    expect(onReject).toHaveBeenCalledWith(staleItem);
  });

  it('renders open findings with safe external draft link and 1-tap Mark done / Snooze / Dismiss', async () => {
    const onFindingAction = vi.fn();

    await act(async () => {
      root.render(
        createElement(HomeActionFeed, {
          items: [SAMPLE_FINDING],
          onConfirm: vi.fn(),
          onReject: vi.fn(),
          onFindingAction,
          onOpenTaskBoard: vi.fn(),
        }),
      );
    });

    const draftAnchor = host.querySelector<HTMLAnchorElement>('[data-action="open-finding-draft"]');
    expect(draftAnchor).toBeTruthy();
    expect(draftAnchor?.getAttribute('href')).toBe('https://mail.google.com/mail/u/0/#drafts/d1');
    expect(draftAnchor?.getAttribute('target')).toBe('_blank');
    expect(draftAnchor?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(host.textContent).toContain('Confirm liability cap');
    expect(host.textContent).toContain('Re: Contract redlines');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="mark-finding-done"]')?.click();
    });
    expect(onFindingAction).toHaveBeenCalledWith('f-1', 'done');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="snooze-finding"]')?.click();
    });
    expect(onFindingAction).toHaveBeenCalledWith('f-1', 'snooze', 24);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="dismiss-finding"]')?.click();
    });
    expect(onFindingAction).toHaveBeenCalledWith('f-1', 'dismiss');
  });

  it('drops unsafe non-HTTPS draft URLs from finding cards', async () => {
    const unsafeFinding: TaskBoardWaitingItem = {
      ...SAMPLE_FINDING,
      action: { link: 'javascript:alert(1)', draft: { subject: 'Oops', link: 'http://insecure.test' } },
    };

    await act(async () => {
      root.render(
        createElement(HomeActionFeed, {
          items: [unsafeFinding],
          onConfirm: vi.fn(),
          onReject: vi.fn(),
          onFindingAction: vi.fn(),
          onOpenTaskBoard: vi.fn(),
        }),
      );
    });

    expect(host.querySelector('[data-action="open-finding-draft"]')).toBeNull();
  });

  it('renders a Hide button when onHideFromHome is passed and invokes it on click', async () => {
    const onHideFromHome = vi.fn();

    await act(async () => {
      root.render(
        createElement(HomeActionFeed, {
          items: [SAMPLE_FINDING],
          onConfirm: vi.fn(),
          onReject: vi.fn(),
          onFindingAction: vi.fn(),
          onOpenTaskBoard: vi.fn(),
          onHideFromHome,
        }),
      );
    });

    const hideBtn = host.querySelector<HTMLButtonElement>('[data-testid="home-action-feed-hide"]');
    expect(hideBtn).toBeTruthy();
    expect(hideBtn?.textContent).toContain('Hide');
    await act(async () => { hideBtn?.click(); });
    expect(onHideFromHome).toHaveBeenCalledTimes(1);
  });
});
