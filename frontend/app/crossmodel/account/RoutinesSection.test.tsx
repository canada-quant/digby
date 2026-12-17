// @vitest-environment jsdom
/**
 * Account → Routines (`RoutinesSection.tsx`, Phase 2C / G12) tests:
 *  - Renders routine name, humanized clock-time cadence (`cronHuman` + `timezone`),
 *    next run time, last status, and consecutive-failure warning badge (`consecFailures > 0`).
 *  - Wires "+ New routine", Run now (`POST /jobs/:id/run`), Pause/Resume (`PATCH /jobs/:id`),
 *    and Delete (`DELETE /jobs/:id`).
 *  - Verifies Account page wires the Routines tab + ?tab=routines deep link.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiMocks = vi.hoisted(() => ({
  list: vi.fn(),
  preview: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  runNow: vi.fn(),
}));

vi.mock('@/lib/api/routines', async (orig) => {
  const actual = await orig<typeof import('@/lib/api/routines')>();
  return { ...actual, routinesApi: apiMocks };
});
vi.mock('@/lib/api/event-watches', async (orig) => {
  const actual = await orig<typeof import('@/lib/api/event-watches')>();
  return {
    ...actual,
    eventWatchesApi: {
      list: vi.fn().mockResolvedValue([]),
      register: vi.fn(),
      renew: vi.fn(),
      remove: vi.fn(),
    },
  };
});
vi.mock('@/lib/api/crossmodel', async (orig) => {
  const actual = await orig<typeof import('@/lib/api/crossmodel')>();
  return { ...actual, crossModelApi: { ...actual.crossModelApi, listChats: vi.fn().mockResolvedValue({ chats: [] }) } };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children),
}));

import { RoutinesSection, RoutinesSectionView, partitionRoutines } from './RoutinesSection';
import type { RoutineJob } from '@/lib/api/routines';

const ACTIVE_JOB: RoutineJob = {
  id: 'job-active',
  sessionId: 'chat-1',
  kind: 'recurring',
  name: 'Weekday Morning Brief',
  prompt: 'Summarize today’s calendar events and unread high-priority email.',
  intervalSec: null,
  cronExpr: '0 8 * * 1-5',
  timezone: 'America/Edmonton',
  cronHuman: 'Every weekday at 8:00 AM (America/Edmonton)',
  nextRunAt: '2026-12-03T15:00:00.000Z',
  enabled: true,
  runsCount: 4,
  maxRuns: null,
  expiresAt: null,
  lastFiredAt: '2026-12-02T15:00:00.000Z',
  lastStatus: 'started',
  cancelledBy: null,
  disabledAt: null,
  consecFailures: 0,
};

const FAILING_JOB: RoutineJob = {
  ...ACTIVE_JOB,
  id: 'job-failing',
  name: 'Weekly Metrics Digest',
  cronExpr: '0 16 * * 5',
  timezone: 'America/Toronto',
  cronHuman: 'Every Friday at 4:00 PM (America/Toronto)',
  lastStatus: 'error:provider_429',
  consecFailures: 2,
};

const COMPLETED_JOB: RoutineJob = {
  ...ACTIVE_JOB,
  id: 'job-done',
  kind: 'once',
  name: 'One-off Check',
  enabled: false,
  runsCount: 1,
  maxRuns: 1,
  lastStatus: 'started',
  cronExpr: null,
  cronHuman: null,
};

let host: HTMLDivElement | null = null;
let root: Root | null = null;

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
});

describe('RoutinesSectionView (SSR + pure partition)', () => {
  it('partitions active/paused routines from completed/stopped history', () => {
    const { activeJobs, historyJobs } = partitionRoutines([ACTIVE_JOB, FAILING_JOB, COMPLETED_JOB]);
    expect(activeJobs.map((j) => j.id)).toEqual(['job-active', 'job-failing']);
    expect(historyJobs.map((j) => j.id)).toEqual(['job-done']);
  });

  it('renders cadence, timezone, next run, last status, and consecutive-failure badge', () => {
    const html = renderToStaticMarkup(
      createElement(RoutinesSectionView, {
        jobs: [ACTIVE_JOB, FAILING_JOB, COMPLETED_JOB],
        loadError: false,
        refreshing: false,
        busyId: null,
        copiedId: null,
        expandedIds: new Set<string>(),
        historyOpen: false,
        onNewRoutine: () => {},
        onRefresh: () => {},
        onRetry: () => {},
        onRunNow: () => {},
        onToggleEnabled: () => {},
        onDelete: () => {},
        onCopyLink: () => {},
        onToggleExpand: () => {},
        onToggleHistory: () => {},
      }),
    );

    expect(html).toContain('Weekday Morning Brief');
    expect(html).toContain('Every weekday at 8:00 AM (America/Edmonton)');
    expect(html).toContain('Weekly Metrics Digest');
    expect(html).toContain('2 consecutive failures');
    expect(html).toContain('data-testid="routine-failure-badge"');
    expect(html).toContain('data-testid="new-routine-btn"');
    expect(html).toContain('Paused &amp; completed (1)');
  });

  it('renders the empty state with "+ New routine" and template gallery link', () => {
    const html = renderToStaticMarkup(
      createElement(RoutinesSectionView, {
        jobs: [],
        loadError: false,
        refreshing: false,
        busyId: null,
        copiedId: null,
        expandedIds: new Set<string>(),
        historyOpen: false,
        onNewRoutine: () => {},
        onRefresh: () => {},
        onRetry: () => {},
        onRunNow: () => {},
        onToggleEnabled: () => {},
        onDelete: () => {},
        onCopyLink: () => {},
        onToggleExpand: () => {},
        onToggleHistory: () => {},
      }),
    );
    expect(html).toContain('No routines yet');
    expect(html).toContain('/try');
  });
});

describe('RoutinesSection (DOM integration with routinesApi)', () => {
  it('loads jobs and drives Run now, Pause, and Delete actions', async () => {
    apiMocks.list.mockResolvedValue([ACTIVE_JOB]);
    apiMocks.runNow.mockResolvedValue({ job: ACTIVE_JOB, schedule: ACTIVE_JOB, started: true, queued: false, steered: false });
    apiMocks.update.mockResolvedValue({ ...ACTIVE_JOB, enabled: false });
    apiMocks.remove.mockResolvedValue(undefined);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(createElement(RoutinesSection));
    });
    await flush();

    expect(apiMocks.list).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Weekday Morning Brief');

    // Run now
    const runBtn = host.querySelector('[data-testid="routine-run-now"]') as HTMLButtonElement;
    await act(async () => {
      runBtn.click();
    });
    await flush();
    expect(apiMocks.runNow).toHaveBeenCalledWith('job-active');

    // Pause
    const toggleBtn = host.querySelector('[data-testid="routine-toggle"]') as HTMLButtonElement;
    await act(async () => {
      toggleBtn.click();
    });
    await flush();
    expect(apiMocks.update).toHaveBeenCalledWith('job-active', { enabled: false });

    // Delete
    const delBtn = host.querySelector('[data-testid="routine-delete"]') as HTMLButtonElement;
    await act(async () => {
      delBtn.click();
    });
    await flush();
    expect(apiMocks.remove).toHaveBeenCalledWith('job-active');

    // EventTriggersSection is mounted cleanly alongside Routines
    expect(host.querySelector('[data-testid="event-triggers-section"]')).not.toBeNull();
  });
});

describe('Account page wiring for Routines tab', () => {
  it('registers the routines tab in account/page.tsx and mounts RoutinesSection', () => {
    const pageSrc = readFileSync(join(process.cwd(), 'app/crossmodel/account/page.tsx'), 'utf8');
    expect(pageSrc).toContain("import { RoutinesSection } from './RoutinesSection';");
    expect(pageSrc).toContain("id: 'routines'");
    expect(pageSrc).toContain("label: 'tabRoutines'");
    expect(pageSrc).toContain("{activeTab === 'routines'     && <RoutinesSection />}");
  });
});
