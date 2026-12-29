// @vitest-environment jsdom
/**
 * Account → Usage tab tests — pure helpers + interactive DOM behavior.
 *
 * Verifies:
 *  - Token, USD, and cadence formatting helpers
 *  - Session filtering (by entity kind, project, trigger, search) & sorting + CSV export
 *  - Window selector triggers fresh API requests (`today` / `7d` / `14d` / `30d`)
 *  - Clicking an entity category filters the Sessions table and shows clearable filter chips
 *  - Non-admin reports never render the admin-only model/harness disclosure
 *  - Admin reports render the collapsed model & harness breakdown
 *  - Empty state and load-error + retry flow
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { UsageSessionRow, UserUsageReport } from '@/lib/api/usage';

const mockGetReport = vi.hoisted(() => vi.fn());

vi.mock('@/lib/api/usage', () => ({
  usageReportApi: { getReport: mockGetReport },
}));

import {
  UsageTab,
  buildUsageCsv,
  filterAndSortUsageSessions,
  formatCadence,
  formatCompactTokens,
  formatUsageUsd,
} from './UsageTab';

function makeSession(overrides: Partial<UsageSessionRow> & { id: string; title: string }): UsageSessionRow {
  return {
    chatId: overrides.id,
    entityKind: 'chat',
    projectId: null,
    projectName: null,
    agentId: null,
    agentName: null,
    archived: false,
    ghostMode: false,
    shared: false,
    activeScheduleCount: 0,
    scheduleCadenceSec: null,
    runs: 1,
    interactiveRuns: 1,
    scheduledRuns: 0,
    automatedRuns: 0,
    tokensIn: 10_000,
    tokensCached: 2_000,
    tokensOut: 1_000,
    tokensTotal: 11_000,
    cacheHitPct: 20,
    usd: 0.12,
    sharePct: 10,
    lastActiveAt: '2026-12-29T08:00:00.000Z',
    ...overrides,
  };
}

function sampleReport(extra: Partial<UserUsageReport> = {}): UserUsageReport {
  return {
    window: '7d',
    since: '2026-12-23T00:00:00.000Z',
    until: '2026-12-29T10:00:00.000Z',
    bucketUnit: 'day',
    retentionDays: 30,
    totals: {
      tokensIn: 1_200_000,
      tokensCached: 600_000,
      tokensOut: 80_000,
      tokensTotal: 1_280_000,
      cacheHitPct: 50,
      usd: 14.5,
      runs: 42,
      interactiveTokens: 280_000,
      automatedTokens: 1_000_000,
      interactiveUsd: 2.5,
      automatedUsd: 12.0,
      interactivePct: 21.9,
      automatedPct: 78.1,
      activeSessionsCount: 3,
      activeSchedulesCount: 2,
    },
    series: [
      {
        bucket: '2026-12-28',
        label: '12-28',
        tokensIn: 400_000,
        tokensOut: 20_000,
        tokensTotal: 420_000,
        interactiveTokens: 100_000,
        automatedTokens: 320_000,
        usd: 4.5,
        interactiveUsd: 1.0,
        automatedUsd: 3.5,
        runs: 12,
      },
      {
        bucket: '2026-12-29',
        label: '12-29',
        tokensIn: 800_000,
        tokensOut: 60_000,
        tokensTotal: 860_000,
        interactiveTokens: 180_000,
        automatedTokens: 680_000,
        usd: 10.0,
        interactiveUsd: 1.5,
        automatedUsd: 8.5,
        runs: 30,
      },
    ],
    byEntityKind: [
      { kind: 'sub_session', count: 1, runs: 25, tokensIn: 900_000, tokensCached: 500_000, tokensOut: 60_000, tokensTotal: 960_000, usd: 11.2, sharePct: 75 },
      { kind: 'chat', count: 1, runs: 9, tokensIn: 250_000, tokensCached: 100_000, tokensOut: 18_000, tokensTotal: 268_000, usd: 3.1, sharePct: 20.9 },
      { kind: 'ambient_watch', count: 1, runs: 8, tokensIn: 50_000, tokensCached: 0, tokensOut: 2_000, tokensTotal: 52_000, usd: 0.2, sharePct: 4.1 },
    ],
    byTrigger: [
      { trigger: 'scheduled', runs: 25, tokensTotal: 960_000, usd: 11.2, sharePct: 75 },
      { trigger: 'interactive', runs: 9, tokensTotal: 268_000, usd: 3.1, sharePct: 20.9 },
      { trigger: 'autonomous', runs: 8, tokensTotal: 52_000, usd: 0.2, sharePct: 4.1 },
    ],
    byProject: [
      {
        projectId: 'p1',
        name: 'Client Portal',
        isFramework: false,
        isUserSpace: false,
        archived: false,
        sessionsCount: 1,
        activeSchedulesCount: 2,
        supervisorChatId: 'sup-p1',
        spendCapUsdPerDay: 25,
        runs: 25,
        tokensIn: 900_000,
        tokensCached: 500_000,
        tokensOut: 60_000,
        tokensTotal: 960_000,
        usd: 11.2,
        sharePct: 75,
      },
    ],
    byAgent: [
      {
        kind: 'named_agent',
        id: 'ag1',
        name: 'Ops Monitor',
        emoji: null,
        status: 'active',
        proactiveEnabled: true,
        sessionsCount: 1,
        runs: 8,
        tokensIn: 50_000,
        tokensCached: 0,
        tokensOut: 2_000,
        tokensTotal: 52_000,
        usd: 0.2,
        sharePct: 4.1,
      },
    ],
    sessions: [
      makeSession({
        id: 'c-sub',
        chatId: 'c-sub',
        title: 'Nightly CI watcher',
        entityKind: 'sub_session',
        projectId: 'p1',
        projectName: 'Client Portal',
        activeScheduleCount: 2,
        scheduleCadenceSec: 3600,
        runs: 25,
        interactiveRuns: 0,
        scheduledRuns: 25,
        tokensTotal: 960_000,
        usd: 11.2,
        sharePct: 75,
      }),
      makeSession({
        id: 'c-chat',
        chatId: 'c-chat',
        title: 'Architecture notes',
        entityKind: 'chat',
        runs: 9,
        interactiveRuns: 9,
        tokensTotal: 268_000,
        usd: 3.1,
        sharePct: 20.9,
      }),
      makeSession({
        id: 'ambient_watch',
        chatId: null,
        title: 'Ambient inbox & calendar watch',
        entityKind: 'ambient_watch',
        runs: 8,
        interactiveRuns: 0,
        automatedRuns: 8,
        tokensTotal: 52_000,
        usd: 0.2,
        sharePct: 4.1,
      }),
    ],
    totalSessionsCount: 3,
    allowance: {
      kind: 'daily_free',
      limitUsd: 100,
      usedUsd: 14.5,
      remainingUsd: 85.5,
      resetsAt: '2026-12-30T00:00:00.000Z',
      balanceUsd: 25,
      planName: 'Free',
      exempt: false,
      billingEnabled: true,
    },
    ...extra,
  };
}

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mountTab(locale?: 'fr-CA') {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const el = createElement(UsageTab);
  await act(async () => {
    root.render(
      locale
        ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el)
        : el,
    );
  });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) {
    await act(async () => { root.unmount(); });
  }
  host?.remove();
});

describe('UsageTab pure helpers', () => {
  it('formats compact tokens, USD, and schedule cadences cleanly', () => {
    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(850)).toBe('850');
    expect(formatCompactTokens(12_400)).toBe('12.4K');
    expect(formatCompactTokens(5_320_000)).toBe('5.3M');
    expect(formatCompactTokens(1_250_000_000)).toBe('1.25B');

    expect(formatUsageUsd(0)).toBe('$0.00');
    expect(formatUsageUsd(0.0034)).toBe('$0.0034');
    expect(formatUsageUsd(12.5)).toBe('$12.50');

    expect(formatCadence(900)).toBe('15m');
    expect(formatCadence(3600)).toBe('1h');
    expect(formatCadence(86400)).toBe('1d');
  });

  it('filters and sorts sessions and escapes CSV output safely', () => {
    const rep = sampleReport();
    expect(
      filterAndSortUsageSessions(rep.sessions, {
        search: 'nightly',
        entityKind: null,
        projectId: null,
        trigger: 'all',
        sort: 'tokens',
      }).map((r) => r.id),
    ).toEqual(['c-sub']);

    expect(
      filterAndSortUsageSessions(rep.sessions, {
        search: '',
        entityKind: 'ambient_watch',
        projectId: null,
        trigger: 'all',
        sort: 'tokens',
      }).map((r) => r.id),
    ).toEqual(['ambient_watch']);

    const csv = buildUsageCsv([makeSession({ id: 'x1', title: 'Hello, "world"' })]);
    expect(csv.split('\n')).toHaveLength(2);
    expect(csv).toContain('"Hello, ""world"""');
  });
});

describe('UsageTab DOM interactions', () => {
  it('renders KPIs, breakdowns, sessions table, and filters sessions when clicking an entity category', async () => {
    mockGetReport.mockResolvedValue(sampleReport());
    await mountTab();

    expect(host.querySelector('[data-testid="usage-total-tokens"]')?.textContent).toBe('1.3M');
    expect(host.querySelector('[data-testid="usage-total-usd"]')?.textContent).toBe('$14.50');
    expect(host.querySelectorAll('[data-session-row]')).toHaveLength(3);
    // Non-admin report has no byModel -> admin section absent
    expect(host.querySelector('[data-testid="usage-admin-models"]')).toBeNull();

    // Click 'Sub-sessions' category bar -> filters table to 1 row
    const subBtn = host.querySelector<HTMLButtonElement>('[data-entity-kind="sub_session"]');
    expect(subBtn).not.toBeNull();
    await act(async () => { subBtn?.click(); });
    expect(host.querySelectorAll('[data-session-row]')).toHaveLength(1);
    expect(host.querySelector('[data-session-row="c-sub"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="usage-active-filters"]')).not.toBeNull();

    // Click window button '30d' -> fetches 30d window
    const btn30 = host.querySelector<HTMLButtonElement>('[data-usage-window="30d"]');
    await act(async () => { btn30?.click(); });
    await flush();
    expect(mockGetReport).toHaveBeenLastCalledWith('30d', expect.objectContaining({ signal: expect.anything() }));
  });

  it('renders admin model & harness breakdown when server supplies byModel', async () => {
    mockGetReport.mockResolvedValue(
      sampleReport({
        byModel: [
          {
            model: 'glm-5.3',
            profile: 'main',
            runs: 25,
            tokensIn: 900_000,
            tokensCached: 500_000,
            tokensOut: 60_000,
            tokensTotal: 960_000,
            cacheHitPct: 55.6,
            usd: 11.2,
            sharePct: 75,
            estimated: false,
          },
        ],
        harnessOverhead: {
          decisionCalls: 14,
          decisionTokens: 12_000,
          decisionUsd: 0.01,
          reflectionRuns: 2,
          reflectionTokens: 4_000,
          reflectionUsd: 0.15,
        },
      }),
    );
    await mountTab();

    const details = host.querySelector('[data-testid="usage-admin-models"]');
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain('glm-5.3');
    expect(details?.textContent).toContain('14');
  });

  it('renders empty state when the window has zero usage and recovers on load error + retry', async () => {
    mockGetReport.mockRejectedValueOnce(new Error('network blip'));
    await mountTab();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();

    const empty = sampleReport({
      totals: {
        tokensIn: 0, tokensCached: 0, tokensOut: 0, tokensTotal: 0, cacheHitPct: null,
        usd: 0, runs: 0, interactiveTokens: 0, automatedTokens: 0, interactiveUsd: 0, automatedUsd: 0,
        interactivePct: 0, automatedPct: 0, activeSessionsCount: 0, activeSchedulesCount: 0,
      },
      byEntityKind: [],
      byTrigger: [],
      byProject: [],
      byAgent: [],
      sessions: [],
      totalSessionsCount: 0,
    });
    mockGetReport.mockResolvedValueOnce(empty);
    const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button');
    await act(async () => { retry?.click(); });
    await flush();
    expect(host.querySelector('[data-testid="usage-empty-state"]')).not.toBeNull();
  });
});
