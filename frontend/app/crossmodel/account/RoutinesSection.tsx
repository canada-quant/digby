'use client';

/**
 * Account → Routines (`RoutinesSection.tsx`, Phase 2C / G12).
 *
 * User-facing recurring routine & scheduled-job manager backed by
 * `/api/crossmodel/jobs` (`routinesApi`):
 *   - "+ New routine" button → opens `SaveRoutineModal`
 *   - Displays routine name, humanized clock-time cadence (`cronHuman` + `timezone`),
 *     next run time, last status badge, and consecutive-failure warning badge (`consecFailures > 0`)
 *   - Actions: Run now (`POST /jobs/:id/run`), Pause / Resume (`PATCH /jobs/:id`),
 *     Copy shareable link, and Delete (`DELETE /jobs/:id`)
 *
 * Exports both the pure `RoutinesSectionView` (SSR + i18n testable) and the
 * connected `RoutinesSection` (named + default export).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useLocale, useT } from '@/lib/i18n/client';
import { formatInterval } from '../management/utils';
import SaveRoutineModal from './../components/SaveRoutineModal';
import { EventTriggersSection } from './EventTriggersSection';
import {
  buildShareableRoutineUrl,
  formatLocalRunTime,
  humanizeLocalCron,
  routineApiErrorMessage,
  routinesApi,
  type RoutineJob,
} from '@/lib/api/routines';

export function isRoutineCompleted(job: Pick<RoutineJob, 'kind' | 'runsCount' | 'maxRuns'>): boolean {
  if (job.maxRuns != null && job.runsCount >= job.maxRuns) return true;
  return job.kind === 'once' && job.runsCount >= 1;
}

export function partitionRoutines(jobs: readonly RoutineJob[]): {
  activeJobs: RoutineJob[];
  historyJobs: RoutineJob[];
} {
  const activeJobs: RoutineJob[] = [];
  const historyJobs: RoutineJob[] = [];
  for (const job of jobs) {
    if (job.enabled || (job.lastStatus?.startsWith('paused') && !isRoutineCompleted(job))) {
      activeJobs.push(job);
    } else {
      historyJobs.push(job);
    }
  }
  return { activeJobs, historyJobs };
}

export interface RoutineCardProps {
  job: RoutineJob;
  busy: boolean;
  expanded: boolean;
  copiedId: string | null;
  onRunNow: (job: RoutineJob) => void;
  onToggleEnabled: (job: RoutineJob) => void;
  onDelete: (job: RoutineJob) => void;
  onCopyLink: (job: RoutineJob) => void;
  onToggleExpand: (id: string) => void;
}

export function RoutineCard({
  job,
  busy,
  expanded,
  copiedId,
  onRunNow,
  onToggleEnabled,
  onDelete,
  onCopyLink,
  onToggleExpand,
}: RoutineCardProps) {
  const t = useT('routines');
  const { locale } = useLocale();

  const completed = isRoutineCompleted(job);
  const displayName = job.name?.trim() || t('unnamedRoutine');
  const tz = job.timezone?.trim() || 'UTC';
  const cadenceText =
    job.cronHuman ||
    (job.cronExpr ? humanizeLocalCron(job.cronExpr, job.timezone) : null) ||
    (job.kind === 'once'
      ? t('cadenceOnce')
      : t('cadenceEveryInterval', { interval: formatInterval(job.intervalSec) || '' }));
  const expandable = (job.prompt?.length ?? 0) > 160;
  const copied = copiedId === job.id;

  const statusBadge = (() => {
    const st = job.lastStatus;
    if (!st) return <Badge variant="secondary" className="text-[10px]">{t('statusNeverRun')}</Badge>;
    if (st.startsWith('error')) return <Badge variant="destructive" className="text-[10px]">{st}</Badge>;
    if (st.startsWith('skipped')) return <Badge variant="warning" className="text-[10px]">{st}</Badge>;
    if (st === 'started') return <Badge variant="success" className="text-[10px]">{t('statusStarted')}</Badge>;
    if (st.startsWith('paused')) return <Badge variant="outline" className="text-[10px]">{t('statusPaused')}</Badge>;
    return <Badge variant="outline" className="text-[10px]">{st}</Badge>;
  })();

  return (
    <article
      data-testid="routine-row"
      data-routine-id={job.id}
      className={cn(
        'rounded-xl border border-border bg-background p-4 space-y-2.5 transition-colors',
        !job.enabled && 'opacity-75',
      )}
    >
      {/* Top row: name + state/status/failure badges */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground truncate">{displayName}</h3>
            {job.enabled ? (
              <Badge variant="success" className="text-[10px]">{t('statusActive')}</Badge>
            ) : (
              <Badge variant="secondary" className="text-[10px]">
                {completed ? t('statusCompleted') : job.lastStatus?.startsWith('paused') ? t('statusPaused') : t('statusStopped')}
              </Badge>
            )}
            {statusBadge}
            {job.consecFailures > 0 && (
              <Badge
                variant={job.consecFailures >= 3 ? 'destructive' : 'warning'}
                className="gap-1 text-[10px]"
                title={t('failuresAutoPauseHint')}
                data-testid="routine-failure-badge"
              >
                <AlertTriangle className="size-3" aria-hidden="true" />
                {t('failuresBadge', { count: job.consecFailures })}
              </Badge>
            )}
          </div>

          {/* Cadence + timezone metadata */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 font-medium text-foreground/90" data-testid="routine-cadence">
              <CalendarClock className="size-3.5 text-brand-accent" aria-hidden="true" />
              {cadenceText}
            </span>
            {job.timezone && !cadenceText.includes(job.timezone) && (
              <Badge variant="outline" className="text-[10px] font-mono">{job.timezone}</Badge>
            )}
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{t('runsCountLabel', { count: job.runsCount })}</span>
          </div>
        </div>

        {/* Action controls */}
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || completed}
            onClick={() => onRunNow(job)}
            aria-label={t('runNowAria')}
            data-testid="routine-run-now"
            className="h-7 gap-1 px-2.5 text-xs"
          >
            {busy ? <Loader2 className="size-3 animate-spin" /> : <Zap className="size-3 text-brand-accent" />}
            {t('runNow')}
          </Button>

          {!completed && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => onToggleEnabled(job)}
              aria-label={job.enabled ? t('pauseAria') : t('resumeAria')}
              data-testid="routine-toggle"
              className="h-7 gap-1 px-2.5 text-xs"
            >
              {job.enabled ? <Pause className="size-3" /> : <Play className="size-3" />}
              {job.enabled ? t('pause') : t('resume')}
            </Button>
          )}

          <button
            type="button"
            disabled={busy}
            onClick={() => onCopyLink(job)}
            title={t('copyLinkAria')}
            aria-label={t('copyLinkAria')}
            data-testid="routine-copy-link"
            className="inline-flex size-7 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => onDelete(job)}
            title={t('deleteRoutineAria')}
            aria-label={t('deleteRoutineAria')}
            data-testid="routine-delete"
            className="inline-flex size-7 items-center justify-center rounded-md border border-border text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
          >
            <Trash2 className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Prompt preview */}
      <div className="flex items-start gap-1.5 rounded-lg bg-muted/40 px-3 py-2">
        <p className={cn('flex-1 text-xs text-muted-foreground leading-relaxed', expanded ? 'whitespace-pre-wrap break-words' : 'line-clamp-2')}>
          {job.prompt}
        </p>
        {expandable && (
          <button
            type="button"
            onClick={() => onToggleExpand(job.id)}
            aria-label={expanded ? t('collapsePrompt') : t('showFullPrompt')}
            title={expanded ? t('collapsePrompt') : t('showFullPrompt')}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </button>
        )}
      </div>

      {/* Timing footer */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
        {job.enabled && job.nextRunAt && (
          <span data-testid="routine-next-run">
            {t('nextRunLabel', { time: formatLocalRunTime(job.nextRunAt, tz, locale) })}
          </span>
        )}
        {job.lastFiredAt ? (
          <span>{t('lastRunLabel', { time: formatLocalRunTime(job.lastFiredAt, tz, locale) })}</span>
        ) : (
          <span>{t('neverRan')}</span>
        )}
      </div>
    </article>
  );
}

export interface RoutinesSectionViewProps {
  jobs: RoutineJob[] | null;
  loadError: boolean;
  refreshing: boolean;
  busyId: string | null;
  copiedId: string | null;
  expandedIds: ReadonlySet<string>;
  historyOpen: boolean;
  onNewRoutine: () => void;
  onRefresh: () => void;
  onRetry: () => void;
  onRunNow: (job: RoutineJob) => void;
  onToggleEnabled: (job: RoutineJob) => void;
  onDelete: (job: RoutineJob) => void;
  onCopyLink: (job: RoutineJob) => void;
  onToggleExpand: (id: string) => void;
  onToggleHistory: () => void;
}

export function RoutinesSectionView({
  jobs,
  loadError,
  refreshing,
  busyId,
  copiedId,
  expandedIds,
  historyOpen,
  onNewRoutine,
  onRefresh,
  onRetry,
  onRunNow,
  onToggleEnabled,
  onDelete,
  onCopyLink,
  onToggleExpand,
  onToggleHistory,
}: RoutinesSectionViewProps) {
  const t = useT('routines');

  return (
    <div className="space-y-5 max-w-3xl" data-testid="routines-section">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 max-w-xl">
          <h2 className="text-base font-semibold text-foreground">{t('managerTitle')}</h2>
          <p className="text-xs text-muted-foreground leading-relaxed">{t('managerSubtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Link
            href="/try"
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium text-foreground hover:bg-muted transition-colors"
          >
            <ExternalLink className="size-3.5 text-muted-foreground" aria-hidden="true" />
            {t('browseTemplates')}
          </Link>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label={t('refreshAria')}
            className="h-8 gap-1.5 text-xs"
          >
            <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} aria-hidden="true" />
            {t('refreshButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={onNewRoutine}
            data-testid="new-routine-btn"
            className="h-8 gap-1.5 text-xs bg-brand text-brand-foreground hover:bg-brand-hover"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {t('newRoutineButton')}
          </Button>
        </div>
      </div>

      {/* Stale error banner when we already have rows */}
      {loadError && jobs && jobs.length > 0 && (
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive flex items-center justify-between gap-2">
          <span>{t('loadErrorStale')}</span>
          <button type="button" onClick={onRetry} className="underline underline-offset-2 font-medium">
            {t('retryButton')}
          </button>
        </div>
      )}

      {/* Body states */}
      {loadError && (!jobs || jobs.length === 0) ? (
        <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 p-6 text-center space-y-2">
          <p className="text-sm text-destructive font-medium">{t('loadError')}</p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t('retryButton')}
          </Button>
        </div>
      ) : jobs === null ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : jobs.length === 0 ? (
        <div data-testid="routines-empty" className="rounded-xl border border-dashed border-border p-8 text-center space-y-3">
          <CalendarClock className="size-7 text-muted-foreground/60 mx-auto" aria-hidden="true" />
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-foreground">{t('emptyTitle')}</h3>
            <p className="text-xs text-muted-foreground max-w-md mx-auto leading-relaxed">
              {t('emptyDescription')}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              onClick={onNewRoutine}
              className="gap-1.5 bg-brand text-brand-foreground hover:bg-brand-hover"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              {t('newRoutineButton')}
            </Button>
            <Link
              href="/try"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium text-foreground hover:bg-muted transition-colors"
            >
              {t('browseTemplates')}
            </Link>
          </div>
        </div>
      ) : (() => {
        const { activeJobs, historyJobs } = partitionRoutines(jobs);
        return (
          <div className="space-y-3">
            {activeJobs.map((job) => (
              <RoutineCard
                key={job.id}
                job={job}
                busy={busyId === job.id}
                expanded={expandedIds.has(job.id)}
                copiedId={copiedId}
                onRunNow={onRunNow}
                onToggleEnabled={onToggleEnabled}
                onDelete={onDelete}
                onCopyLink={onCopyLink}
                onToggleExpand={onToggleExpand}
              />
            ))}

            {historyJobs.length > 0 && (
              <div className="rounded-xl border border-dashed border-border" data-testid="routines-history">
                <button
                  type="button"
                  onClick={onToggleHistory}
                  aria-expanded={historyOpen}
                  className="flex w-full items-center justify-between px-4 py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted/40 transition-colors"
                >
                  <span className="flex items-center gap-1.5">
                    {historyOpen ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                    {t('historyHeading', { count: historyJobs.length })}
                  </span>
                  <span className="text-[11px]">{historyOpen ? t('historyHide') : t('historyShow')}</span>
                </button>
                {historyOpen && (
                  <div className="space-y-2.5 px-3 pb-3 pt-1">
                    {historyJobs.map((job) => (
                      <RoutineCard
                        key={job.id}
                        job={job}
                        busy={busyId === job.id}
                        expanded={expandedIds.has(job.id)}
                        copiedId={copiedId}
                        onRunNow={onRunNow}
                        onToggleEnabled={onToggleEnabled}
                        onDelete={onDelete}
                        onCopyLink={onCopyLink}
                        onToggleExpand={onToggleExpand}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );
}

export function RoutinesSection() {
  const t = useT('routines');
  const [jobs, setJobs] = useState<RoutineJob[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set());
  const [historyOpen, setHistoryOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const mountedRef = useRef(true);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const list = await routinesApi.list();
      if (!mountedRef.current) return;
      setJobs(list);
      setLoadError(false);
    } catch {
      if (!mountedRef.current) return;
      setLoadError(true);
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => { mountedRef.current = false; };
  }, [load]);

  const handleRunNow = useCallback(async (job: RoutineJob) => {
    setBusyId(job.id);
    try {
      const res = await routinesApi.runNow(job.id);
      if (!mountedRef.current) return;
      toast.success(res.queued ? t('runNowQueued') : t('runNowStarted'));
      void load();
    } catch (err) {
      if (mountedRef.current) toast.error(routineApiErrorMessage(err, t('runNowFailed')));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, [load, t]);

  const handleToggleEnabled = useCallback(async (job: RoutineJob) => {
    setBusyId(job.id);
    try {
      await routinesApi.update(job.id, { enabled: !job.enabled });
      if (!mountedRef.current) return;
      toast.success(job.enabled ? t('pausedToast') : t('resumedToast'));
      void load();
    } catch (err) {
      if (mountedRef.current) toast.error(routineApiErrorMessage(err, t('toggleFailed')));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, [load, t]);

  const handleDelete = useCallback(async (job: RoutineJob) => {
    setBusyId(job.id);
    try {
      await routinesApi.remove(job.id);
      if (!mountedRef.current) return;
      toast.success(t('deletedToast'));
      void load();
    } catch (err) {
      if (mountedRef.current) toast.error(routineApiErrorMessage(err, t('deleteFailed')));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, [load, t]);

  const handleCopyLink = useCallback((job: RoutineJob) => {
    const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'https://digby.ai';
    const url = buildShareableRoutineUrl(origin, {
      name: job.name || undefined,
      cronExpr: job.cronExpr || undefined,
      prompt: job.prompt,
    });
    navigator.clipboard.writeText(url).then(() => {
      if (!mountedRef.current) return;
      setCopiedId(job.id);
      toast.success(t('shareLinkCopied'));
      setTimeout(() => { if (mountedRef.current) setCopiedId((prev) => (prev === job.id ? null : prev)); }, 1800);
    }).catch(() => {
      toast.error(t('shareLinkCopyFailed'));
    });
  }, [t]);

  const handleToggleExpand = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  return (
    <>
      <RoutinesSectionView
        jobs={jobs}
        loadError={loadError}
        refreshing={refreshing}
        busyId={busyId}
        copiedId={copiedId}
        expandedIds={expandedIds}
        historyOpen={historyOpen}
        onNewRoutine={() => setModalOpen(true)}
        onRefresh={() => void load()}
        onRetry={() => void load()}
        onRunNow={(job) => void handleRunNow(job)}
        onToggleEnabled={(job) => void handleToggleEnabled(job)}
        onDelete={(job) => void handleDelete(job)}
        onCopyLink={handleCopyLink}
        onToggleExpand={handleToggleExpand}
        onToggleHistory={() => setHistoryOpen((o) => !o)}
      />
      <SaveRoutineModal
        open={modalOpen}
        onOpenChange={setModalOpen}
        mode="new"
        onSaved={() => { void load(); }}
      />
      <EventTriggersSection />
    </>
  );
}

export default RoutinesSection;
