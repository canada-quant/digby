'use client';

/**
 * Account → Usage tab (`?tab=usage`).
 *
 * Gives every signed-in adult user transparent, actionable token & usage
 * reporting across:
 *   - Time windows: Today (UTC hourly), 7d, 14d, 30d (UTC daily)
 *   - Allowance / budget progress bar (links to Plan & Billing when enabled)
 *   - 4 KPI cards: Total tokens (+ cache hit %), Estimated usage ($ + runs),
 *     Interactive vs. Automated split, Active consumers (+ live schedule count)
 *   - Stacked activity chart (Interactive vs. Automated, toggle Tokens vs. $)
 *   - Click-to-filter Entity Type & Trigger Source breakdowns
 *   - Project / Folder and Named Agent / Assistant breakdowns
 *   - Searchable, filterable, sortable Sessions & Entities table with direct
 *     links into each chat/session and CSV export
 *   - Admin-only collapsible Model & Harness breakdown (server-gated; never
 *     present for non-admin viewers)
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  Activity,
  AlertCircle,
  ArrowUpRight,
  BarChart3,
  Bot,
  CalendarClock,
  ChevronDown,
  Code2,
  Cpu,
  Database,
  Download,
  Folder,
  GitBranch,
  Globe,
  Inbox,
  Layers,
  MessageSquare,
  RefreshCw,
  Search,
  Sparkles,
  User2,
  Webhook,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useFormat, useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';
import { CHAT_DEEP_LINK } from '@/lib/session-links';
import {
  usageReportApi,
  type UsageEntityKind,
  type UsageReportWindow,
  type UsageSessionRow,
  type UsageTriggerBucket,
  type UserUsageReport,
} from '@/lib/api/usage';

const WINDOWS: ReadonlyArray<{ id: UsageReportWindow; labelKey: MessageKey<'account'> }> = [
  { id: 'today', labelKey: 'usageWindowToday' },
  { id: '7d', labelKey: 'usageWindow7d' },
  { id: '14d', labelKey: 'usageWindow14d' },
  { id: '30d', labelKey: 'usageWindow30d' },
];

type SortField = 'tokens' | 'usd' | 'runs' | 'recent';
type TriggerFilter = 'all' | 'interactive' | 'scheduled' | 'automated';
type ChartMetric = 'tokens' | 'usd';

const ENTITY_LABEL_KEY: Record<UsageEntityKind, MessageKey<'account'>> = {
  chat: 'usageEntityChat',
  coding_session: 'usageEntityCodingSession',
  sub_session: 'usageEntitySubSession',
  project_supervisor: 'usageEntityProjectSupervisor',
  fleet_supervisor: 'usageEntityFleetSupervisor',
  framework: 'usageEntityFramework',
  named_agent: 'usageEntityNamedAgent',
  assistant: 'usageEntityAssistant',
  ambient_watch: 'usageEntityAmbientWatch',
  memory_indexing: 'usageEntityMemoryIndexing',
  tools_media: 'usageEntityToolsMedia',
};

const ENTITY_BAR_COLOR: Record<UsageEntityKind, string> = {
  chat: 'bg-brand-accent',
  coding_session: 'bg-ink',
  sub_session: 'bg-ink-2',
  project_supervisor: 'bg-warn',
  fleet_supervisor: 'bg-warn',
  framework: 'bg-success',
  named_agent: 'bg-brand-accent/80',
  assistant: 'bg-brand-accent/65',
  ambient_watch: 'bg-ink-3',
  memory_indexing: 'bg-ink-3',
  tools_media: 'bg-ink-3',
};

const TRIGGER_LABEL_KEY: Record<UsageTriggerBucket, MessageKey<'account'>> = {
  interactive: 'usageTriggerInteractive',
  scheduled: 'usageTriggerScheduled',
  hook: 'usageTriggerHook',
  autonomous: 'usageTriggerAutonomous',
};

function EntityIcon({ kind, className = 'size-3.5 shrink-0' }: { kind: UsageEntityKind; className?: string }) {
  switch (kind) {
    case 'coding_session': return <Code2 className={className} aria-hidden />;
    case 'sub_session': return <GitBranch className={className} aria-hidden />;
    case 'project_supervisor':
    case 'fleet_supervisor': return <Layers className={className} aria-hidden />;
    case 'framework': return <Cpu className={className} aria-hidden />;
    case 'named_agent': return <Bot className={className} aria-hidden />;
    case 'assistant': return <Sparkles className={className} aria-hidden />;
    case 'ambient_watch': return <Inbox className={className} aria-hidden />;
    case 'memory_indexing': return <Database className={className} aria-hidden />;
    case 'tools_media': return <Globe className={className} aria-hidden />;
    default: return <MessageSquare className={className} aria-hidden />;
  }
}

function TriggerIcon({ trigger, className = 'size-3.5 shrink-0' }: { trigger: UsageTriggerBucket; className?: string }) {
  switch (trigger) {
    case 'interactive': return <User2 className={className} aria-hidden />;
    case 'scheduled': return <CalendarClock className={className} aria-hidden />;
    case 'hook': return <Webhook className={className} aria-hidden />;
    default: return <Activity className={className} aria-hidden />;
  }
}

/** Compact human token count (e.g. 1.4B, 12.3M, 420K, 850). Exported for unit tests. */
export function formatCompactTokens(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 100_000_000 ? 0 : 1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}K`;
  return Math.round(v).toLocaleString();
}

/** Compact USD display for usage reporting. Exported for unit tests. */
export function formatUsageUsd(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v) || v <= 0) return '$0.00';
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(4)}`;
}

/** Compact cadence formatter (e.g. 3600 → "1h", 900 → "15m", 86400 → "1d"). Exported for unit tests. */
export function formatCadence(seconds: number | null | undefined): string {
  const s = Number(seconds ?? 0);
  if (!Number.isFinite(s) || s <= 0) return '';
  if (s >= 86_400 && s % 86_400 === 0) return `${s / 86_400}d`;
  if (s >= 3_600) {
    const h = s / 3_600;
    return Number.isInteger(h) ? `${h}h` : `${h.toFixed(1)}h`;
  }
  if (s >= 60) return `${Math.round(s / 60)}m`;
  return `${Math.round(s)}s`;
}

/** Pure filter + sort over session rows. Exported for unit tests. */
export function filterAndSortUsageSessions(
  rows: readonly UsageSessionRow[],
  opts: {
    search: string;
    entityKind: UsageEntityKind | null;
    projectId: string | null;
    trigger: TriggerFilter;
    sort: SortField;
  },
): UsageSessionRow[] {
  const q = opts.search.trim().toLowerCase();
  const filtered = rows.filter((row) => {
    if (opts.entityKind && row.entityKind !== opts.entityKind) return false;
    if (opts.projectId) {
      if (opts.projectId === '__none__') {
        if (row.projectId !== null) return false;
      } else if (row.projectId !== opts.projectId) {
        return false;
      }
    }
    if (opts.trigger === 'interactive' && row.interactiveRuns <= 0) return false;
    if (opts.trigger === 'scheduled' && row.scheduledRuns <= 0 && row.activeScheduleCount <= 0) return false;
    if (opts.trigger === 'automated' && row.automatedRuns <= 0 && row.scheduledRuns <= 0) return false;
    if (q) {
      const hay = `${row.title} ${row.projectName ?? ''} ${row.agentName ?? ''} ${row.entityKind}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    switch (opts.sort) {
      case 'usd':
        return b.usd - a.usd || b.tokensTotal - a.tokensTotal;
      case 'runs':
        return b.runs - a.runs || b.tokensTotal - a.tokensTotal;
      case 'recent': {
        const am = a.lastActiveAt ? new Date(a.lastActiveAt).getTime() : 0;
        const bm = b.lastActiveAt ? new Date(b.lastActiveAt).getTime() : 0;
        return bm - am || b.tokensTotal - a.tokensTotal;
      }
      case 'tokens':
      default:
        return b.tokensTotal - a.tokensTotal || b.usd - a.usd;
    }
  });
  return sorted;
}

/** Pure CSV builder for the filtered sessions table. Exported for unit tests. */
export function buildUsageCsv(rows: readonly UsageSessionRow[]): string {
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    'id',
    'title',
    'entity_kind',
    'project',
    'agent',
    'runs',
    'interactive_runs',
    'scheduled_runs',
    'automated_runs',
    'active_schedules',
    'tokens_in',
    'tokens_cached',
    'tokens_out',
    'tokens_total',
    'usd',
    'share_pct',
    'last_active_at',
  ];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.id,
        r.title,
        r.entityKind,
        r.projectName ?? '',
        r.agentName ?? '',
        r.runs,
        r.interactiveRuns,
        r.scheduledRuns,
        r.automatedRuns,
        r.activeScheduleCount,
        r.tokensIn,
        r.tokensCached,
        r.tokensOut,
        r.tokensTotal,
        r.usd.toFixed(4),
        r.sharePct.toFixed(1),
        r.lastActiveAt ?? '',
      ]
        .map(esc)
        .join(','),
    );
  }
  return lines.join('\n');
}

function sessionHref(row: UsageSessionRow): string | null {
  if (row.chatId) return `${CHAT_DEEP_LINK}${encodeURIComponent(row.chatId)}`;
  if (row.entityKind === 'ambient_watch') return '/account?tab=integrations';
  if (row.entityKind === 'memory_indexing') return '/account?tab=memory';
  return null;
}

export function UsageTab({ onOpenBilling }: { onOpenBilling?: () => void }) {
  const t = useT('account');
  const fmt = useFormat();

  const [windowId, setWindowId] = useState<UsageReportWindow>('7d');
  const [report, setReport] = useState<UserUsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [chartMetric, setChartMetric] = useState<ChartMetric>('tokens');
  const [search, setSearch] = useState('');
  const [entityFilter, setEntityFilter] = useState<UsageEntityKind | null>(null);
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [triggerFilter, setTriggerFilter] = useState<TriggerFilter>('all');
  const [sortField, setSortField] = useState<SortField>('tokens');

  const load = useCallback(
    async (win: UsageReportWindow, signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const data = await usageReportApi.getReport(win, { signal });
        setReport(data);
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError' || (err as { code?: string })?.code === 'ERR_CANCELED') {
          return;
        }
        setError(t('usageLoadFailed'));
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    const ctl = new AbortController();
    void load(windowId, ctl.signal);
    return () => ctl.abort();
  }, [windowId, load]);

  const filteredSessions = useMemo(
    () =>
      filterAndSortUsageSessions(report?.sessions ?? [], {
        search,
        entityKind: entityFilter,
        projectId: projectFilter,
        trigger: triggerFilter,
        sort: sortField,
      }),
    [report?.sessions, search, entityFilter, projectFilter, triggerFilter, sortField],
  );

  const hasActiveFilters = Boolean(search.trim() || entityFilter || projectFilter || triggerFilter !== 'all');

  const clearFilters = useCallback(() => {
    setSearch('');
    setEntityFilter(null);
    setProjectFilter(null);
    setTriggerFilter('all');
  }, []);

  const exportCsv = useCallback(() => {
    if (!filteredSessions.length || typeof window === 'undefined') return;
    const csv = buildUsageCsv(filteredSessions);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `digby-usage-${windowId}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, [filteredSessions, windowId]);

  const toggleEntityFilter = useCallback((kind: UsageEntityKind) => {
    setEntityFilter((prev) => (prev === kind ? null : kind));
  }, []);

  const toggleProjectFilter = useCallback((pid: string | null) => {
    const key = pid ?? '__none__';
    setProjectFilter((prev) => (prev === key ? null : key));
  }, []);

  const toggleTriggerFilter = useCallback((trigger: UsageTriggerBucket) => {
    const mapped: TriggerFilter =
      trigger === 'interactive' ? 'interactive' : trigger === 'scheduled' ? 'scheduled' : 'automated';
    setTriggerFilter((prev) => (prev === mapped ? 'all' : mapped));
  }, []);

  const allowance = report?.allowance ?? null;
  const allowancePct =
    allowance && allowance.limitUsd && allowance.limitUsd > 0
      ? Math.min(100, Math.max(0, (allowance.usedUsd / allowance.limitUsd) * 100))
      : 0;

  const seriesMax = useMemo(() => {
    const pts = report?.series ?? [];
    let max = 0;
    for (const p of pts) {
      const val = chartMetric === 'tokens' ? p.tokensTotal : p.usd;
      if (val > max) max = val;
    }
    return max;
  }, [report?.series, chartMetric]);

  const isEmpty = !!report && report.totals.tokensTotal === 0 && report.totals.usd === 0 && report.totals.runs === 0;

  return (
    <div className="space-y-6" data-testid="usage-tab">
      {/* ── Top controls bar ──────────────────────────────────────────────── */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs leading-relaxed text-ink-3">{t('usageSubtitle')}</p>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div
            role="group"
            aria-label={t('usageChartTitle')}
            className="inline-flex rounded-lg border border-line/75 bg-surface-1/50 p-0.5"
          >
            {WINDOWS.map((w) => (
              <button
                key={w.id}
                type="button"
                data-usage-window={w.id}
                aria-pressed={windowId === w.id}
                onClick={() => setWindowId(w.id)}
                className={cn(
                  'h-7 rounded-md px-2.5 text-xs font-medium transition-colors',
                  windowId === w.id
                    ? 'bg-background text-ink shadow-xs'
                    : 'text-ink-3 hover:text-ink',
                )}
              >
                {t(w.labelKey)}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void load(windowId)}
            disabled={loading}
            aria-label={t('usageRefresh')}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line/75 bg-background px-2.5 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden />
            <span className="hidden sm:inline">{t('usageRefresh')}</span>
          </button>

          {filteredSessions.length > 0 && (
            <button
              type="button"
              onClick={exportCsv}
              data-testid="usage-export-csv"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line/75 bg-background px-2.5 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
            >
              <Download className="size-3.5" aria-hidden />
              <span className="hidden sm:inline">{t('usageExportCsv')}</span>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/40 bg-danger/10 px-4 py-3 text-xs text-danger"
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="size-4 shrink-0" aria-hidden />
            {error}
          </span>
          <button
            type="button"
            onClick={() => void load(windowId)}
            className="rounded-md border border-danger/40 px-2.5 py-1 text-xs font-medium hover:bg-danger/10"
          >
            {t('usageRetry')}
          </button>
        </div>
      )}

      {loading && !report ? (
        <div className="py-10 text-center text-sm text-ink-3" data-testid="usage-tab-loading">
          {t('usageLoading')}
        </div>
      ) : null}

      {report && (
        <>
          {/* ── Allowance / Plan context strip ────────────────────────────── */}
          {allowance && (
            <section
              className="rounded-xl border border-line/70 bg-surface-1/60 px-4 py-3.5"
              data-testid="usage-allowance-strip"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-ink">
                    {allowance.kind === 'monthly_included'
                      ? t('usageAllowanceMonthly')
                      : allowance.kind === 'daily_free'
                        ? t('usageAllowanceDailyFree')
                        : t('usageAllowanceDailyCap')}
                  </span>
                  {allowance.planName && (
                    <span className="rounded-full border border-line/70 bg-background px-2 py-0.5 text-[11px] text-ink-2">
                      {allowance.planName}
                    </span>
                  )}
                  {allowance.exempt && (
                    <span className="rounded-full border border-ok/35 bg-success-muted px-2 py-0.5 text-[11px] text-success-strong">
                      {t('usageAllowanceUnlimited')}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-3 tabular-nums">
                  {allowance.limitUsd != null && allowance.remainingUsd != null ? (
                    <span className="text-ink-2">
                      {t('usageAllowanceUsedOf', {
                        used: formatUsageUsd(allowance.usedUsd),
                        limit: formatUsageUsd(allowance.limitUsd),
                        remaining: formatUsageUsd(allowance.remainingUsd),
                      })}
                    </span>
                  ) : (
                    <span className="text-ink-2">{formatUsageUsd(allowance.usedUsd)}</span>
                  )}
                  {allowance.balanceUsd != null && (
                    <span className="text-ink-3">
                      {t('usageAllowanceBalance', { balance: formatUsageUsd(allowance.balanceUsd) })}
                    </span>
                  )}
                  {allowance.billingEnabled && (
                    onOpenBilling ? (
                      <button
                        type="button"
                        onClick={onOpenBilling}
                        className="inline-flex items-center gap-1 font-medium text-brand-accent hover:underline"
                      >
                        {t('usageAllowanceManageBilling')}
                        <ArrowUpRight className="size-3" aria-hidden />
                      </button>
                    ) : (
                      <Link
                        href="/account?tab=billing"
                        className="inline-flex items-center gap-1 font-medium text-brand-accent hover:underline"
                      >
                        {t('usageAllowanceManageBilling')}
                        <ArrowUpRight className="size-3" aria-hidden />
                      </Link>
                    )
                  )}
                </div>
              </div>

              {allowance.limitUsd != null && allowance.limitUsd > 0 && (
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-hover" aria-hidden>
                  <div
                    className={cn(
                      'h-full rounded-full transition-all',
                      allowancePct >= 95 ? 'bg-danger' : allowancePct >= 75 ? 'bg-warn' : 'bg-brand-accent',
                    )}
                    style={{ width: `${allowancePct}%` }}
                  />
                </div>
              )}
            </section>
          )}

          {/* ── Empty state ───────────────────────────────────────────────── */}
          {isEmpty ? (
            <div
              className="rounded-2xl border border-dashed border-line/80 bg-surface-1/40 px-6 py-10 text-center"
              data-testid="usage-empty-state"
            >
              <BarChart3 className="mx-auto size-7 text-ink-3" aria-hidden />
              <h3 className="mt-3 text-sm font-semibold text-ink">{t('usageEmptyTitle')}</h3>
              <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-ink-3">
                {t('usageEmptyBody')}
              </p>
            </div>
          ) : (
            <>
              {/* ── 4 KPI Summary Cards ───────────────────────────────────── */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="usage-kpi-grid">
                <div className="rounded-xl border border-line/70 bg-surface-1/60 p-4">
                  <div className="text-[11px] font-medium text-ink-3">{t('usageKpiTokens')}</div>
                  <div className="mt-1 text-2xl font-semibold tracking-tight tabular-nums text-ink" data-testid="usage-total-tokens">
                    {formatCompactTokens(report.totals.tokensTotal)}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-ink-3">
                    <span>
                      {t('usageKpiTokensSub', {
                        in: formatCompactTokens(report.totals.tokensIn),
                        out: formatCompactTokens(report.totals.tokensOut),
                      })}
                    </span>
                    {report.totals.cacheHitPct != null && report.totals.cacheHitPct > 0 && (
                      <span className="rounded bg-success-muted px-1.5 py-0.5 text-[10px] font-medium text-success-strong">
                        {t('usageKpiCacheHit', { pct: report.totals.cacheHitPct.toFixed(0) })}
                      </span>
                    )}
                  </div>
                </div>

                <div className="rounded-xl border border-line/70 bg-surface-1/60 p-4">
                  <div className="text-[11px] font-medium text-ink-3">{t('usageKpiSpend')}</div>
                  <div className="mt-1 text-2xl font-semibold tracking-tight tabular-nums text-ink" data-testid="usage-total-usd">
                    {formatUsageUsd(report.totals.usd)}
                  </div>
                  <div className="mt-1 text-[11px] tabular-nums text-ink-3">
                    {t('usageKpiRuns', { count: report.totals.runs.toLocaleString() })}
                  </div>
                </div>

                <div className="rounded-xl border border-line/70 bg-surface-1/60 p-4">
                  <div className="text-[11px] font-medium text-ink-3">{t('usageKpiAutomation')}</div>
                  <div className="mt-1 text-lg font-semibold tracking-tight tabular-nums text-ink">
                    {t('usageKpiAutomationSplit', {
                      interactive: Math.round(report.totals.interactivePct),
                      automated: Math.round(report.totals.automatedPct),
                    })}
                  </div>
                  <div className="mt-2 flex h-1.5 w-full overflow-hidden rounded-full bg-hover" aria-hidden>
                    <div
                      className="h-full bg-brand-accent"
                      style={{ width: `${Math.min(100, Math.max(0, report.totals.interactivePct))}%` }}
                    />
                    <div
                      className="h-full bg-warn"
                      style={{ width: `${Math.min(100, Math.max(0, report.totals.automatedPct))}%` }}
                    />
                  </div>
                </div>

                <div className="rounded-xl border border-line/70 bg-surface-1/60 p-4">
                  <div className="text-[11px] font-medium text-ink-3">{t('usageKpiConsumers')}</div>
                  <div className="mt-1 text-2xl font-semibold tracking-tight tabular-nums text-ink">
                    {report.totals.activeSessionsCount.toLocaleString()}
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-ink-3">
                    <span className="tabular-nums">
                      {report.totals.activeSchedulesCount > 0
                        ? t('usageKpiSchedulesActive', { count: report.totals.activeSchedulesCount })
                        : t('usageKpiNoSchedules')}
                    </span>
                    {report.totals.activeSchedulesCount > 0 && (
                      <Link href="/account?tab=routines" className="font-medium text-brand-accent hover:underline">
                        {t('usageManageRoutines')}
                      </Link>
                    )}
                  </div>
                </div>
              </div>

              {/* ── Time-Series Bar Chart ─────────────────────────────────── */}
              <section className="rounded-xl border border-line/70 bg-surface-1/60 p-4" data-testid="usage-series-chart">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-ink">{t('usageChartTitle')}</h3>
                  <div className="flex items-center gap-3">
                    <div className="hidden sm:flex items-center gap-3 text-[11px] text-ink-3">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="size-2 rounded-full bg-brand-accent" aria-hidden />
                        {t('usageLegendInteractive')}
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="size-2 rounded-full bg-warn" aria-hidden />
                        {t('usageLegendAutomated')}
                      </span>
                    </div>
                    <div className="inline-flex rounded-lg border border-line/75 bg-background p-0.5">
                      <button
                        type="button"
                        aria-pressed={chartMetric === 'tokens'}
                        onClick={() => setChartMetric('tokens')}
                        className={cn(
                          'h-6 rounded-md px-2 text-[11px] font-medium transition-colors',
                          chartMetric === 'tokens' ? 'bg-hover text-ink' : 'text-ink-3 hover:text-ink',
                        )}
                      >
                        {t('usageChartMetricTokens')}
                      </button>
                      <button
                        type="button"
                        aria-pressed={chartMetric === 'usd'}
                        onClick={() => setChartMetric('usd')}
                        className={cn(
                          'h-6 rounded-md px-2 text-[11px] font-medium transition-colors',
                          chartMetric === 'usd' ? 'bg-hover text-ink' : 'text-ink-3 hover:text-ink',
                        )}
                      >
                        {t('usageChartMetricUsd')}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="mt-4 flex h-28 items-end gap-1" role="img" aria-label={t('usageChartTitle')}>
                  {report.series.map((pt) => {
                    const totalVal = chartMetric === 'tokens' ? pt.tokensTotal : pt.usd;
                    const interVal = chartMetric === 'tokens' ? pt.interactiveTokens : pt.interactiveUsd;
                    const autoVal = chartMetric === 'tokens' ? pt.automatedTokens : pt.automatedUsd;
                    const pct = seriesMax > 0 ? Math.max(totalVal > 0 ? 4 : 0, (totalVal / seriesMax) * 100) : 0;
                    const interShare = totalVal > 0 ? (interVal / totalVal) * 100 : 0;
                    const autoShare = totalVal > 0 ? (autoVal / totalVal) * 100 : 0;
                    const tip = `${pt.label} · ${formatCompactTokens(pt.tokensTotal)} tok · ${formatUsageUsd(pt.usd)} · ${pt.runs}`;
                    return (
                      <div
                        key={pt.bucket}
                        title={tip}
                        className="group relative flex h-full flex-1 flex-col justify-end"
                      >
                        <div
                          className="flex w-full flex-col justify-end overflow-hidden rounded-t-sm bg-hover/60 transition-opacity group-hover:opacity-90"
                          style={{ height: `${pct}%` }}
                        >
                          {autoShare > 0 && (
                            <div className="w-full bg-warn/85" style={{ height: `${autoShare}%` }} />
                          )}
                          {interShare > 0 && (
                            <div className="w-full bg-brand-accent" style={{ height: `${interShare}%` }} />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {report.series.length > 0 && (
                  <div className="mt-1.5 flex items-center justify-between text-[10px] tabular-nums text-ink-3">
                    <span>{report.series[0]?.label}</span>
                    {report.series.length > 2 && (
                      <span>{report.series[Math.floor(report.series.length / 2)]?.label}</span>
                    )}
                    <span>{report.series[report.series.length - 1]?.label}</span>
                  </div>
                )}
              </section>

              {/* ── Two-Column Entity Type + Trigger Source Breakdowns ────── */}
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {/* By Entity Type */}
                <section className="rounded-xl border border-line/70 bg-surface-1/60 p-4" data-testid="usage-by-entity">
                  <h3 className="text-sm font-semibold text-ink">{t('usageByEntityTitle')}</h3>
                  <p className="mt-0.5 text-[11px] text-ink-3">{t('usageByEntityHint')}</p>
                  <div className="mt-3 space-y-2">
                    {report.byEntityKind.map((row) => {
                      const active = entityFilter === row.kind;
                      return (
                        <button
                          key={row.kind}
                          type="button"
                          data-entity-kind={row.kind}
                          aria-pressed={active}
                          onClick={() => toggleEntityFilter(row.kind)}
                          className={cn(
                            'w-full rounded-lg border px-3 py-2 text-left transition-colors',
                            active
                              ? 'border-brand-accent bg-hover/80'
                              : 'border-transparent hover:border-line/70 hover:bg-hover/40',
                          )}
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="flex items-center gap-2 font-medium text-ink min-w-0">
                              <EntityIcon kind={row.kind} className="size-3.5 shrink-0 text-ink-2" />
                              <span className="truncate">{t(ENTITY_LABEL_KEY[row.kind])}</span>
                              <span className="text-[11px] font-normal tabular-nums text-ink-3">
                                ({row.count})
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-2.5 tabular-nums">
                              <span className="text-ink-2">{formatCompactTokens(row.tokensTotal)}</span>
                              <span className="font-medium text-ink">{formatUsageUsd(row.usd)}</span>
                              <span className="w-10 text-right text-[11px] text-ink-3">{row.sharePct.toFixed(0)}%</span>
                            </span>
                          </div>
                          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-hover" aria-hidden>
                            <div
                              className={cn('h-full rounded-full', ENTITY_BAR_COLOR[row.kind])}
                              style={{ width: `${Math.min(100, Math.max(row.sharePct > 0 ? 2 : 0, row.sharePct))}%` }}
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* By Trigger Source */}
                <section className="rounded-xl border border-line/70 bg-surface-1/60 p-4 flex flex-col justify-between" data-testid="usage-by-trigger">
                  <div>
                    <h3 className="text-sm font-semibold text-ink">{t('usageByTriggerTitle')}</h3>
                    <p className="mt-0.5 text-[11px] text-ink-3">{t('usageByTriggerHint')}</p>
                    <div className="mt-3 space-y-2">
                      {report.byTrigger.map((row) => {
                        const mapped: TriggerFilter =
                          row.trigger === 'interactive'
                            ? 'interactive'
                            : row.trigger === 'scheduled'
                              ? 'scheduled'
                              : 'automated';
                        const active = triggerFilter === mapped;
                        return (
                          <button
                            key={row.trigger}
                            type="button"
                            data-trigger-kind={row.trigger}
                            aria-pressed={active}
                            onClick={() => toggleTriggerFilter(row.trigger)}
                            className={cn(
                              'w-full rounded-lg border px-3 py-2 text-left transition-colors',
                              active
                                ? 'border-brand-accent bg-hover/80'
                                : 'border-transparent hover:border-line/70 hover:bg-hover/40',
                            )}
                          >
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="flex items-center gap-2 font-medium text-ink min-w-0">
                                <TriggerIcon trigger={row.trigger} className="size-3.5 shrink-0 text-ink-2" />
                                <span className="truncate">{t(TRIGGER_LABEL_KEY[row.trigger])}</span>
                                <span className="text-[11px] font-normal tabular-nums text-ink-3">
                                  · {row.runs.toLocaleString()}
                                </span>
                              </span>
                              <span className="flex shrink-0 items-center gap-2.5 tabular-nums">
                                <span className="text-ink-2">{formatCompactTokens(row.tokensTotal)}</span>
                                <span className="font-medium text-ink">{formatUsageUsd(row.usd)}</span>
                                <span className="w-10 text-right text-[11px] text-ink-3">{row.sharePct.toFixed(0)}%</span>
                              </span>
                            </div>
                            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-hover" aria-hidden>
                              <div
                                className={cn(
                                  'h-full rounded-full',
                                  row.trigger === 'interactive' ? 'bg-brand-accent' : 'bg-warn',
                                )}
                                style={{ width: `${Math.min(100, Math.max(row.sharePct > 0 ? 2 : 0, row.sharePct))}%` }}
                              />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {report.totals.automatedPct >= 50 && (
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[11.5px] text-warn-ink">
                      <span>{t('usageAutoHighNotice', { pct: Math.round(report.totals.automatedPct) })}</span>
                      <Link
                        href="/account?tab=routines"
                        className="inline-flex items-center gap-1 font-medium underline underline-offset-2"
                      >
                        {t('usageManageSchedules')}
                        <ArrowUpRight className="size-3" aria-hidden />
                      </Link>
                    </div>
                  )}
                </section>
              </div>

              {/* ── Projects / Folders & Named Agents / Assistants ────────── */}
              {(report.byProject.length > 0 || report.byAgent.length > 0) && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {report.byProject.length > 0 && (
                    <section className="rounded-xl border border-line/70 bg-surface-1/60 p-4" data-testid="usage-by-project">
                      <h3 className="text-sm font-semibold text-ink">{t('usageByProjectTitle')}</h3>
                      <div className="mt-3 divide-y divide-line/40">
                        {report.byProject.slice(0, 10).map((p) => {
                          const key = p.projectId ?? '__none__';
                          const active = projectFilter === key;
                          const href = p.isFramework
                            ? '/admin?tab=framework'
                            : p.projectId
                              ? `/projects/${encodeURIComponent(p.projectId)}`
                              : null;
                          return (
                            <div
                              key={key}
                              className={cn(
                                'flex items-center justify-between gap-2 py-2.5 text-xs',
                                active && 'rounded-lg bg-hover/60 px-2 -mx-2',
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => toggleProjectFilter(p.projectId)}
                                className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-ink"
                              >
                                <Folder className="size-3.5 shrink-0 text-ink-3" aria-hidden />
                                <span className="truncate font-medium text-ink">{p.name}</span>
                                <span className="shrink-0 text-[11px] tabular-nums text-ink-3">
                                  ({p.sessionsCount})
                                </span>
                                {p.activeSchedulesCount > 0 && (
                                  <span className="shrink-0 rounded-full border border-warn/40 bg-warn/10 px-1.5 py-0.2 text-[10px] tabular-nums text-warn-ink">
                                    {t('usageProjectSchedules', { count: p.activeSchedulesCount })}
                                  </span>
                                )}
                                {p.spendCapUsdPerDay != null && (
                                  <span className="hidden sm:inline shrink-0 rounded-full border border-line/70 px-1.5 text-[10px] tabular-nums text-ink-3">
                                    {t('usageProjectCap', { cap: formatUsageUsd(p.spendCapUsdPerDay) })}
                                  </span>
                                )}
                              </button>
                              <div className="flex shrink-0 items-center gap-2.5 tabular-nums">
                                <span className="text-ink-2">{formatCompactTokens(p.tokensTotal)}</span>
                                <span className="font-medium text-ink">{formatUsageUsd(p.usd)}</span>
                                {href && (
                                  <Link
                                    href={href}
                                    aria-label={t('usageProjectOpen')}
                                    className="text-ink-3 hover:text-ink"
                                  >
                                    <ArrowUpRight className="size-3.5" aria-hidden />
                                  </Link>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {report.byAgent.length > 0 && (
                    <section className="rounded-xl border border-line/70 bg-surface-1/60 p-4" data-testid="usage-by-agent">
                      <h3 className="text-sm font-semibold text-ink">{t('usageByAgentTitle')}</h3>
                      <div className="mt-3 divide-y divide-line/40">
                        {report.byAgent.slice(0, 10).map((a) => {
                          const href =
                            a.kind === 'named_agent'
                              ? `/agents/${encodeURIComponent(a.id)}`
                              : '/assistants';
                          return (
                            <div key={`${a.kind}:${a.id}`} className="flex items-center justify-between gap-2 py-2.5 text-xs">
                              <div className="flex min-w-0 flex-1 items-center gap-2">
                                {a.kind === 'named_agent' ? (
                                  <Bot className="size-3.5 shrink-0 text-ink-3" aria-hidden />
                                ) : (
                                  <Sparkles className="size-3.5 shrink-0 text-ink-3" aria-hidden />
                                )}
                                <span className="truncate font-medium text-ink">{a.name}</span>
                                {a.proactiveEnabled && (
                                  <span className="shrink-0 rounded-full border border-ok/35 bg-success-muted px-1.5 text-[10px] text-success-strong">
                                    {t('usageAgentProactive')}
                                  </span>
                                )}
                              </div>
                              <div className="flex shrink-0 items-center gap-2.5 tabular-nums">
                                <span className="text-ink-2">{formatCompactTokens(a.tokensTotal)}</span>
                                <span className="font-medium text-ink">{formatUsageUsd(a.usd)}</span>
                                <Link
                                  href={href}
                                  aria-label={t('usageProjectOpen')}
                                  className="text-ink-3 hover:text-ink"
                                >
                                  <ArrowUpRight className="size-3.5" aria-hidden />
                                </Link>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}
                </div>
              )}

              {/* ── Sessions & Entities Detail Table ──────────────────────── */}
              <section className="rounded-xl border border-line/70 bg-surface-1/60 p-4" data-testid="usage-sessions-section">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-baseline gap-2">
                    <h3 className="text-sm font-semibold text-ink">{t('usageSessionsTitle')}</h3>
                    <span className="text-[11px] tabular-nums text-ink-3">
                      {t('usageSessionsShowingOf', {
                        shown: filteredSessions.length,
                        total: report.totalSessionsCount,
                      })}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-ink-3" aria-hidden />
                      <input
                        type="search"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder={t('usageSearchPlaceholder')}
                        aria-label={t('usageSearchPlaceholder')}
                        data-testid="usage-session-search"
                        className="h-8 w-48 sm:w-56 rounded-lg border border-line/80 bg-background pl-8 pr-2.5 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-brand-ring/70"
                      />
                    </div>

                    <select
                      aria-label={t('usageByTriggerTitle')}
                      value={triggerFilter}
                      onChange={(e) => setTriggerFilter(e.target.value as TriggerFilter)}
                      data-testid="usage-trigger-select"
                      className="h-8 rounded-lg border border-line/80 bg-background px-2 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-brand-ring/70"
                    >
                      <option value="all">{t('usageFilterAllTriggers')}</option>
                      <option value="interactive">{t('usageFilterInteractive')}</option>
                      <option value="scheduled">{t('usageFilterScheduled')}</option>
                      <option value="automated">{t('usageFilterAutomated')}</option>
                    </select>

                    <select
                      aria-label={t('usageColUsage')}
                      value={sortField}
                      onChange={(e) => setSortField(e.target.value as SortField)}
                      data-testid="usage-sort-select"
                      className="h-8 rounded-lg border border-line/80 bg-background px-2 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-brand-ring/70"
                    >
                      <option value="tokens">{t('usageSortTokens')}</option>
                      <option value="usd">{t('usageSortUsd')}</option>
                      <option value="runs">{t('usageSortRuns')}</option>
                      <option value="recent">{t('usageSortRecent')}</option>
                    </select>
                  </div>
                </div>

                {/* Active filter chips */}
                {hasActiveFilters && (
                  <div className="mt-3 flex flex-wrap items-center gap-1.5" data-testid="usage-active-filters">
                    {entityFilter && (
                      <button
                        type="button"
                        onClick={() => setEntityFilter(null)}
                        className="inline-flex items-center gap-1 rounded-full border border-brand-accent/40 bg-hover px-2.5 py-0.5 text-[11px] font-medium text-ink"
                      >
                        {t(ENTITY_LABEL_KEY[entityFilter])}
                        <X className="size-3 text-ink-3" aria-hidden />
                      </button>
                    )}
                    {projectFilter && (
                      <button
                        type="button"
                        onClick={() => setProjectFilter(null)}
                        className="inline-flex items-center gap-1 rounded-full border border-brand-accent/40 bg-hover px-2.5 py-0.5 text-[11px] font-medium text-ink"
                      >
                        {report.byProject.find((p) => (p.projectId ?? '__none__') === projectFilter)?.name ?? projectFilter}
                        <X className="size-3 text-ink-3" aria-hidden />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="text-[11px] font-medium text-brand-accent hover:underline"
                    >
                      {t('usageClearFilters')}
                    </button>
                  </div>
                )}

                {filteredSessions.length === 0 ? (
                  <p className="mt-4 py-6 text-center text-xs text-ink-3">{t('usageNoMatchingRows')}</p>
                ) : (
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full text-left text-xs" data-testid="usage-sessions-table">
                      <thead className="border-b border-line/60 text-[11px] text-ink-3">
                        <tr>
                          <th className="py-2 pr-3 font-medium">{t('usageColSession')}</th>
                          <th className="py-2 pr-3 font-medium">{t('usageColType')}</th>
                          <th className="py-2 pr-3 text-right font-medium">{t('usageColRuns')}</th>
                          <th className="py-2 pr-3 text-right font-medium">{t('usageColTokens')}</th>
                          <th className="py-2 pr-3 text-right font-medium">{t('usageColUsage')}</th>
                          <th className="py-2 text-right font-medium">{t('usageColShare')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line/40">
                        {filteredSessions.map((row) => {
                          const href = sessionHref(row);
                          const cadence = formatCadence(row.scheduleCadenceSec);
                          return (
                            <tr key={row.id} className="hover:bg-hover/40" data-session-row={row.id}>
                              <td className="py-2.5 pr-3 max-w-[280px]">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  {href ? (
                                    <Link
                                      href={href}
                                      className="truncate font-medium text-ink hover:text-brand-accent hover:underline"
                                    >
                                      {row.title}
                                    </Link>
                                  ) : (
                                    <span className="truncate font-medium text-ink">{row.title}</span>
                                  )}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-ink-3">
                                  {row.projectName && (
                                    <span className="inline-flex items-center gap-1">
                                      <Folder className="size-2.5" aria-hidden />
                                      {row.projectName}
                                    </span>
                                  )}
                                  {row.agentName && <span>· {row.agentName}</span>}
                                  {row.activeScheduleCount > 0 && (
                                    <span className="rounded-full border border-warn/40 bg-warn/10 px-1.5 text-[10px] text-warn-ink">
                                      {cadence
                                        ? t('usageBadgeScheduledCadence', { cadence })
                                        : t('usageBadgeScheduled')}
                                    </span>
                                  )}
                                  {row.archived && (
                                    <span className="rounded-full border border-line/70 px-1.5 text-[10px]">
                                      {t('usageBadgeArchived')}
                                    </span>
                                  )}
                                  {row.shared && (
                                    <span className="rounded-full border border-line/70 px-1.5 text-[10px]">
                                      {t('usageBadgeShared')}
                                    </span>
                                  )}
                                  {row.ghostMode && (
                                    <span className="rounded-full border border-line/70 px-1.5 text-[10px]">
                                      {t('usageBadgeGhost')}
                                    </span>
                                  )}
                                  {row.lastActiveAt && (
                                    <span>· {fmt.relative(row.lastActiveAt)}</span>
                                  )}
                                </div>
                              </td>
                              <td className="py-2.5 pr-3 whitespace-nowrap">
                                <span className="inline-flex items-center gap-1 rounded-md border border-line/70 bg-background px-2 py-0.5 text-[11px] text-ink-2">
                                  <EntityIcon kind={row.entityKind} className="size-3 text-ink-3" />
                                  {t(ENTITY_LABEL_KEY[row.entityKind])}
                                </span>
                              </td>
                              <td className="py-2.5 pr-3 text-right tabular-nums text-ink-2 whitespace-nowrap">
                                {row.runs.toLocaleString()}
                              </td>
                              <td className="py-2.5 pr-3 text-right tabular-nums whitespace-nowrap">
                                <div className="font-medium text-ink">
                                  {row.tokensTotal > 0
                                    ? formatCompactTokens(row.tokensTotal)
                                    : row.units
                                      ? `${row.units.toLocaleString()} ${row.unitKind ?? ''}`.trim()
                                      : '—'}
                                </div>
                                {row.tokensTotal > 0 && (
                                  <div className="text-[10px] text-ink-3">
                                    {t('usageKpiTokensSub', {
                                      in: formatCompactTokens(row.tokensIn),
                                      out: formatCompactTokens(row.tokensOut),
                                    })}
                                    {row.cacheHitPct != null && row.cacheHitPct > 0
                                      ? ` · ${t('usageKpiCacheHit', { pct: row.cacheHitPct.toFixed(0) })}`
                                      : ''}
                                  </div>
                                )}
                              </td>
                              <td className="py-2.5 pr-3 text-right font-medium tabular-nums text-ink whitespace-nowrap">
                                {formatUsageUsd(row.usd)}
                              </td>
                              <td className="py-2.5 text-right tabular-nums text-ink-3 whitespace-nowrap">
                                {row.sharePct.toFixed(1)}%
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* ── Admin-only progressive disclosure: Per-Model & Harness ── */}
              {Array.isArray(report.byModel) && report.byModel.length > 0 && (
                <details
                  className="group rounded-xl border border-line/70 bg-surface-1/60 p-4"
                  data-testid="usage-admin-models"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm font-semibold text-ink">
                    <div>
                      <div>{t('usageAdminModelsTitle')}</div>
                      <p className="mt-0.5 text-[11px] font-normal text-ink-3">
                        {t('usageAdminModelsHint')}
                      </p>
                    </div>
                    <ChevronDown className="size-4 shrink-0 text-ink-3 transition-transform group-open:rotate-180" aria-hidden />
                  </summary>

                  <div className="mt-4 space-y-3 border-t border-line/50 pt-3">
                    {report.harnessOverhead && (report.harnessOverhead.decisionCalls > 0 || report.harnessOverhead.reflectionRuns > 0) && (
                      <div className="flex flex-wrap gap-2 text-[11px] tabular-nums text-ink-2">
                        {report.harnessOverhead.decisionCalls > 0 && (
                          <span className="rounded-md border border-line/70 bg-background px-2.5 py-1">
                            {t('usageAdminHarnessDecision', {
                              calls: report.harnessOverhead.decisionCalls.toLocaleString(),
                              tokens: formatCompactTokens(report.harnessOverhead.decisionTokens),
                              usd: formatUsageUsd(report.harnessOverhead.decisionUsd),
                            })}
                          </span>
                        )}
                        {report.harnessOverhead.reflectionRuns > 0 && (
                          <span className="rounded-md border border-line/70 bg-background px-2.5 py-1">
                            {t('usageAdminHarnessReflection', {
                              runs: report.harnessOverhead.reflectionRuns.toLocaleString(),
                              tokens: formatCompactTokens(report.harnessOverhead.reflectionTokens),
                              usd: formatUsageUsd(report.harnessOverhead.reflectionUsd),
                            })}
                          </span>
                        )}
                      </div>
                    )}

                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-line/60 text-[11px] text-ink-3">
                          <tr>
                            <th className="py-1.5 pr-3 font-medium">{t('usageColType')}</th>
                            <th className="py-1.5 pr-3 text-right font-medium">{t('usageColRuns')}</th>
                            <th className="py-1.5 pr-3 text-right font-medium">{t('usageColTokens')}</th>
                            <th className="py-1.5 pr-3 text-right font-medium">{t('usageColUsage')}</th>
                            <th className="py-1.5 text-right font-medium">{t('usageColShare')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line/40">
                          {report.byModel.map((m) => (
                            <tr key={`${m.profile}:${m.model}`}>
                              <td className="py-2 pr-3 font-mono text-[11.5px] text-ink">
                                {m.model}
                                {m.profile === 'decision' && (
                                  <span className="ml-1.5 font-sans text-[10px] text-ink-3">({t('usageAdminModelDecisionTag')})</span>
                                )}
                              </td>
                              <td className="py-2 pr-3 text-right tabular-nums text-ink-2">{m.runs.toLocaleString()}</td>
                              <td className="py-2 pr-3 text-right tabular-nums text-ink-2">
                                {formatCompactTokens(m.tokensTotal)}
                                {m.cacheHitPct != null && m.cacheHitPct > 0 ? ` · ${m.cacheHitPct.toFixed(0)}%` : ''}
                              </td>
                              <td className="py-2 pr-3 text-right font-medium tabular-nums text-ink">
                                {formatUsageUsd(m.usd)}
                              </td>
                              <td className="py-2 text-right tabular-nums text-ink-3">{m.sharePct.toFixed(1)}%</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </details>
              )}
            </>
          )}

          <p className="text-[11px] text-ink-3">
            {t('usageRetentionNote', { days: report.retentionDays })}
          </p>
        </>
      )}
    </div>
  );
}

export default UsageTab;
