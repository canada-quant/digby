// @vitest-environment jsdom
/**
 * Wave B63 — FindingContextBar real-time sync tests.
 *
 * Ensures that when the assistant closes/dismisses/snoozes a Waiting-on-You
 * finding mid-turn (without the user clicking the sticky bar buttons), the bar
 * re-checks server status on turn completion (`refreshKey`), window focus, or
 * generic `digby:task-board-changed` broadcasts, updates its own badge, and
 * emits a targeted `digby:task-board-changed` event so Home's feed & Task Board
 * drop the resolved card immediately without waiting for the 30s poll.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import type { FindingContextMeta } from './FindingContextBar';

const getFindingStatusMock = vi.fn();
const actOnFindingMock = vi.fn();

vi.mock('@/lib/api/task-board', () => ({
  taskBoardApi: {
    getFindingStatus: (...args: unknown[]) => getFindingStatusMock(...args),
    actOnFinding: (...args: unknown[]) => actOnFindingMock(...args),
  },
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

import FindingContextBar from './FindingContextBar';

let host: HTMLDivElement;
let root: Root;

const META: FindingContextMeta = {
  findingId: 'finding-rachel-1',
  kind: 'open_loop',
  source: 'gmail',
  title: 'Ornament shipping reply',
  status: 'open',
  dueAt: null,
  link: 'https://mail.google.com/mail/u/0/#drafts/d1',
  isDraft: true,
  draftSubject: 'Re: Ornament shipping',
  hydrated: true,
};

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

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('FindingContextBar live synchronization', () => {
  it('re-fetches when refreshKey increments after an assistant turn closes the finding, updates to Done, and broadcasts digby:task-board-changed once', async () => {
    getFindingStatusMock
      .mockResolvedValueOnce({ id: META.findingId, status: 'open' })
      .mockResolvedValueOnce({ id: META.findingId, status: 'done' });

    const events: Array<CustomEvent<{ findingId?: string; status?: string }>> = [];
    const onChanged = (ev: Event) => events.push(ev as CustomEvent<{ findingId?: string; status?: string }>);
    window.addEventListener('digby:task-board-changed', onChanged);

    try {
      await act(async () => {
        root.render(createElement(FindingContextBar, { meta: META, refreshKey: '0:1' }));
      });
      await flushMicrotasks();

      const bar = host.querySelector('[data-testid="finding-context-bar"]');
      expect(bar?.getAttribute('data-finding-status')).toBe('open');
      expect(host.querySelector('[data-action="finding-bar-done"]')).not.toBeNull();
      expect(events).toHaveLength(0);

      // Simulate assistant turn finishing after resolving the finding server-side.
      await act(async () => {
        root.render(createElement(FindingContextBar, { meta: META, refreshKey: '1:2' }));
      });
      await flushMicrotasks();

      expect(getFindingStatusMock).toHaveBeenCalledTimes(2);
      expect(bar?.getAttribute('data-finding-status')).toBe('done');
      expect(host.querySelector('[data-action="finding-bar-done"]')).toBeNull();
      // Emitted exactly once (no re-entrant event loop).
      expect(events).toHaveLength(1);
      expect(events[0]?.detail).toEqual({ findingId: META.findingId, status: 'done' });
    } finally {
      window.removeEventListener('digby:task-board-changed', onChanged);
    }
  });

  it('re-fetches on generic digby:task-board-changed and applies targeted status updates without extra round-trips', async () => {
    getFindingStatusMock
      .mockResolvedValueOnce({ id: META.findingId, status: 'open' })
      .mockResolvedValueOnce({ id: META.findingId, status: 'snoozed' });

    await act(async () => {
      root.render(createElement(FindingContextBar, { meta: META, refreshKey: '0:0' }));
    });
    await flushMicrotasks();

    const bar = host.querySelector('[data-testid="finding-context-bar"]');
    expect(bar?.getAttribute('data-finding-status')).toBe('open');

    // Generic broadcast (no findingId) triggers server re-check.
    await act(async () => {
      window.dispatchEvent(new CustomEvent('digby:task-board-changed'));
    });
    await flushMicrotasks();

    expect(getFindingStatusMock).toHaveBeenCalledTimes(2);
    expect(bar?.getAttribute('data-finding-status')).toBe('snoozed');

    // Targeted broadcast with matching findingId + status updates directly without another fetch.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('digby:task-board-changed', {
          detail: { findingId: META.findingId, status: 'dismissed' },
        }),
      );
    });
    await flushMicrotasks();

    expect(getFindingStatusMock).toHaveBeenCalledTimes(2);
    expect(bar?.getAttribute('data-finding-status')).toBe('dismissed');
  });

  it('re-fetches when window regains focus', async () => {
    getFindingStatusMock
      .mockResolvedValueOnce({ id: META.findingId, status: 'open' })
      .mockResolvedValueOnce({ id: META.findingId, status: 'done' });

    await act(async () => {
      root.render(createElement(FindingContextBar, { meta: META }));
    });
    await flushMicrotasks();

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flushMicrotasks();

    expect(getFindingStatusMock).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="finding-context-bar"]')?.getAttribute('data-finding-status')).toBe('done');
  });

  it('keeps CodeSessionView and Digby page wired to refresh findings on turn completion, Home return, and Task Board open', () => {
    const codeView = readFileSync(path.join(__dirname, 'CodeSessionView.tsx'), 'utf8');
    expect(codeView).toContain("new CustomEvent('digby:task-board-changed')");
    expect(codeView).toContain('<FindingContextBar');
    expect(codeView).toContain('refreshKey={`${plainTurnCompletedCount}:${assistantMessageCount}`}');

    const page = readFileSync(path.join(__dirname, '../page.tsx'), 'utf8');
    expect(page).toContain('void refreshTaskBoard();');
    expect(page).toContain("(!detail.status || detail.status !== 'open')");
  });
});
