'use client';

/**
 * G10 — State-Only User Task Board Drawer.
 *
 * Slide-over drawer presenting the user's own work organized strictly by
 * live state — never by internal agent/fleet architecture:
 *
 *   1. Running       — active chats and workspace runs (click to open chat)
 *   2. Waiting on you — pending approval confirmations (Phase 1E preview) and
 *                       open commitments / proactive findings (1-tap actions)
 *   3. Scheduled     — enabled jobs with humanized cron + 1-tap Run Now / Pause
 *   4. Done          — completed runs and resolved findings from the last 48h
 *
 * Exports both the pure `TaskBoardView` (for SSR & DOM unit testing) and the
 * slide-over `TaskBoardDrawer` mounted in `app/digby/page.tsx`.
 */

import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  Clock,
  ListTodo,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  X,
} from 'lucide-react';
import type {
  TaskBoardConfirmationItem,
  TaskBoardData,
  TaskBoardDoneItem,
  TaskBoardFindingActionName,
  TaskBoardFindingItem,
  TaskBoardRunningItem,
  TaskBoardScheduledItem,
} from '@/lib/api/task-board';
import { useFormat, useT } from '@/lib/i18n/client';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { WaitingItemCard } from './HomeActionFeed';

export type TaskBoardTab = 'running' | 'waitingOnYou' | 'scheduled' | 'done';

type HomeTranslator = ReturnType<typeof useT<'home'>>;

export function defaultTaskBoardTab(data: TaskBoardData | null): TaskBoardTab {
  if (!data) return 'waitingOnYou';
  if (data.waitingOnYou.length > 0) return 'waitingOnYou';
  if (data.running.length > 0) return 'running';
  if (data.scheduled.length > 0) return 'scheduled';
  if (data.done.length > 0) return 'done';
  return 'waitingOnYou';
}

function formatScheduleCadence(item: TaskBoardScheduledItem, t: HomeTranslator): string {
  if (item.cronHuman) return item.cronHuman;
  if (item.kind === 'once') return t('taskBoardOnce');
  const sec = item.intervalSec;
  if (!sec || sec <= 0) return t('taskBoardRecurring');
  if (sec % 86_400 === 0) return t('taskBoardEveryDays', { count: sec / 86_400 });
  if (sec % 3_600 === 0) return t('taskBoardEveryHours', { count: sec / 3_600 });
  return t('taskBoardEveryMinutes', { count: Math.max(1, Math.round(sec / 60)) });
}

export interface TaskBoardViewProps {
  data: TaskBoardData | null;
  loading?: boolean;
  error?: boolean;
  activeTab: TaskBoardTab;
  onTabChange: (tab: TaskBoardTab) => void;
  busyId?: string | null;
  onRefresh: () => void;
  onClose: () => void;
  onOpenChat: (chatId: string) => void;
  onOpenFindingChat?: (item: TaskBoardFindingItem) => void;
  onConfirm: (item: TaskBoardConfirmationItem) => void;
  onReject: (item: TaskBoardConfirmationItem) => void;
  onFindingAction: (findingId: string, action: TaskBoardFindingActionName, snoozeHours?: number) => void;
  onRunJobNow: (jobId: string) => void;
  onToggleJobEnabled: (jobId: string, enabled: boolean) => void;
  showOnHome?: boolean;
  onToggleShowOnHome?: (visible: boolean) => void;
}

export function TaskBoardView({
  data,
  loading = false,
  error = false,
  activeTab,
  onTabChange,
  busyId = null,
  onRefresh,
  onClose,
  onOpenChat,
  onOpenFindingChat,
  onConfirm,
  onReject,
  onFindingAction,
  onRunJobNow,
  onToggleJobEnabled,
  showOnHome = true,
  onToggleShowOnHome,
}: TaskBoardViewProps) {
  const t = useT('home');
  const fmt = useFormat();

  const running: TaskBoardRunningItem[] = data?.running ?? [];
  const waitingOnYou = data?.waitingOnYou ?? [];
  const scheduled: TaskBoardScheduledItem[] = data?.scheduled ?? [];
  const done: TaskBoardDoneItem[] = data?.done ?? [];

  const tabs: Array<{ id: TaskBoardTab; label: string; count: number; highlight?: boolean }> = [
    { id: 'running', label: t('taskBoardTabRunning'), count: running.length },
    { id: 'waitingOnYou', label: t('taskBoardTabWaiting'), count: waitingOnYou.length, highlight: waitingOnYou.length > 0 },
    { id: 'scheduled', label: t('taskBoardTabScheduled'), count: scheduled.length },
    { id: 'done', label: t('taskBoardTabDone'), count: done.length },
  ];

  return (
    <div className="flex h-full flex-col bg-background text-ink" data-testid="task-board-view">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ListTodo className="size-4 shrink-0 text-ink-2" aria-hidden="true" />
            <h2 className="m-0 text-[16px] font-semibold tracking-[-0.01em] text-ink">
              {t('taskBoardTitle')}
            </h2>
          </div>
          <p className="mt-0.5 text-[12.5px] text-ink-3">{t('taskBoardSubtitle')}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            aria-label={t('taskBoardRefresh')}
            title={t('taskBoardRefresh')}
            className="flex size-8 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            <RefreshCw className={cn('size-4', loading && 'animate-spin')} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('taskBoardClose')}
            title={t('taskBoardClose')}
            className="flex size-8 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* State-only tabs */}
      <div
        role="tablist"
        aria-label={t('taskBoardTitle')}
        className="flex items-center gap-1 overflow-x-auto border-b border-line px-4 py-2"
      >
        {tabs.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              data-task-board-tab={tab.id}
              onClick={() => onTabChange(tab.id)}
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-medium transition-colors',
                selected
                  ? 'bg-active text-ink'
                  : 'text-ink-2 hover:bg-hover hover:text-ink',
              )}
            >
              <span>{tab.label}</span>
              <span
                className={cn(
                  'inline-flex min-w-[18px] items-center justify-center rounded-full px-1.5 py-0.5 text-[10.5px] tabular-nums',
                  tab.highlight
                    ? 'bg-warn/15 text-warn-ink'
                    : selected
                      ? 'bg-raised text-ink'
                      : 'bg-bg-2 text-ink-3',
                )}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-5 py-4">
        {loading && !data ? (
          <div className="flex items-center gap-2 py-8 text-[13px] text-ink-3">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            <span>{t('taskBoardLoading')}</span>
          </div>
        ) : error && !data ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-3 text-[13px] text-destructive"
          >
            <span>{t('taskBoardLoadError')}</span>
            <button
              type="button"
              onClick={onRefresh}
              className="shrink-0 rounded-lg border border-destructive/30 px-2.5 py-1 text-[12px] font-medium hover:bg-destructive/10"
            >
              {t('taskBoardRetry')}
            </button>
          </div>
        ) : activeTab === 'running' ? (
          running.length === 0 ? (
            <p className="py-10 text-center text-[13px] text-ink-3" data-testid="task-board-empty-running">
              {t('taskBoardEmptyRunning')}
            </p>
          ) : (
            <div className="space-y-2.5">
              {running.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onOpenChat(item.chatId)}
                  data-running-item={item.chatId}
                  className="group flex w-full items-start justify-between gap-3 rounded-2xl border border-line/85 bg-raised/95 p-3.5 text-left shadow-[0_1px_3px_rgba(0,0,0,0.03),0_4px_14px_rgba(0,0,0,0.025)] transition-all duration-150 hover:border-line-2 hover:bg-hover hover:shadow-[0_4px_18px_rgba(0,0,0,0.06)]"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-success"
                        aria-hidden="true"
                      />
                      <span className="truncate text-[13.5px] font-medium text-ink">{item.title}</span>
                      <span className="rounded-full bg-bg-2 px-2 py-0.5 text-[10.5px] font-medium text-ink-3">
                        {item.source === 'coding' ? t('taskBoardSourceCoding') : t('taskBoardSourceChat')}
                      </span>
                    </div>
                    <p className="m-0 line-clamp-2 text-[12.5px] text-ink-2">
                      {item.summary || t('taskBoardInProgress')}
                    </p>
                    <p className="m-0 text-[11.5px] text-ink-3">
                      {t('taskBoardStartedAt', { when: fmt.relative(item.startedAt) })}
                    </p>
                  </div>
                  <ArrowUpRight
                    className="mt-0.5 size-4 shrink-0 text-ink-3 transition-colors group-hover:text-ink"
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
          )
        ) : activeTab === 'waitingOnYou' ? (
          waitingOnYou.length === 0 ? (
            <p className="py-10 text-center text-[13px] text-ink-3" data-testid="task-board-empty-waiting">
              {t('taskBoardEmptyWaiting')}
            </p>
          ) : (
            <div className="space-y-2.5">
              {waitingOnYou.map((item) => (
                <WaitingItemCard
                  key={`${item.itemType}:${item.id}`}
                  item={item}
                  busy={busyId === item.id}
                  onConfirm={onConfirm}
                  onReject={onReject}
                  onFindingAction={onFindingAction}
                  onOpenChat={onOpenChat}
                  onOpenFindingChat={onOpenFindingChat}
                />
              ))}
            </div>
          )
        ) : activeTab === 'scheduled' ? (
          scheduled.length === 0 ? (
            <p className="py-10 text-center text-[13px] text-ink-3" data-testid="task-board-empty-scheduled">
              {t('taskBoardEmptyScheduled')}
            </p>
          ) : (
            <div className="space-y-2.5">
              {scheduled.map((job) => {
                const isBusy = busyId === job.id;
                const cadence = formatScheduleCadence(job, t);
                return (
                  <article
                    key={job.id}
                    data-scheduled-item={job.id}
                    className="rounded-2xl border border-line/85 bg-raised/95 p-3.5 space-y-2 shadow-[0_1px_3px_rgba(0,0,0,0.03),0_4px_14px_rgba(0,0,0,0.025)] transition-all duration-150 hover:border-line-2 hover:shadow-[0_4px_18px_rgba(0,0,0,0.06)]"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <CalendarClock className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
                          <h3 className="m-0 truncate text-[13.5px] font-medium text-ink">
                            {job.name || job.chatTitle}
                          </h3>
                          {job.consecFailures > 0 && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-warn/15 px-2 py-0.5 text-[10.5px] font-medium text-warn-ink">
                              <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                              {t('taskBoardFailuresBadge', { count: job.consecFailures })}
                            </span>
                          )}
                        </div>
                        {job.prompt && (
                          <p className="m-0 line-clamp-2 text-[12.5px] text-ink-2 break-words">
                            {job.prompt}
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-ink-3">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="size-3 shrink-0" aria-hidden="true" />
                            {cadence}
                          </span>
                          <span>{t('taskBoardNextRun', { when: fmt.relative(job.nextRunAt) })}</span>
                          {job.lastFiredAt && (
                            <span>{t('taskBoardLastRun', { when: fmt.relative(job.lastFiredAt) })}</span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenChat(job.sessionId)}
                        aria-label={t('actionFeedOpenChat')}
                        title={t('actionFeedOpenChat')}
                        className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                      >
                        <ArrowUpRight className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => onRunJobNow(job.id)}
                        data-action="run-job-now"
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-ok/40 bg-success-muted px-2.5 text-[12px] font-medium text-success-strong transition-colors hover:bg-success-soft disabled:opacity-50"
                      >
                        <Play className="size-3" aria-hidden="true" />
                        {t('taskBoardRunNow')}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => onToggleJobEnabled(job.id, !job.enabled)}
                        data-action="toggle-job-enabled"
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-line px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
                      >
                        {job.enabled ? (
                          <Pause className="size-3" aria-hidden="true" />
                        ) : (
                          <Play className="size-3" aria-hidden="true" />
                        )}
                        {job.enabled ? t('taskBoardPause') : t('taskBoardResume')}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )
        ) : done.length === 0 ? (
          <p className="py-10 text-center text-[13px] text-ink-3" data-testid="task-board-empty-done">
            {t('taskBoardEmptyDone')}
          </p>
        ) : (
          <div className="space-y-2.5">
            {done.map((item) => {
              const clickable = Boolean(item.chatId);
              const content = (
                <>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5">
                      <CheckCircle2 className="size-3.5 shrink-0 text-success-accent" aria-hidden="true" />
                      <span className="truncate text-[13.5px] font-medium text-ink">{item.title}</span>
                    </div>
                    {item.summary && (
                      <p className="m-0 line-clamp-2 text-[12.5px] text-ink-2 break-words">
                        {item.summary}
                      </p>
                    )}
                    <p className="m-0 text-[11.5px] text-ink-3">
                      {t('taskBoardCompletedAt', { when: fmt.relative(item.completedAt) })}
                    </p>
                  </div>
                  {clickable && (
                    <ArrowUpRight
                      className="mt-0.5 size-4 shrink-0 text-ink-3 transition-colors group-hover:text-ink"
                      aria-hidden="true"
                    />
                  )}
                </>
              );

              if (clickable && item.chatId) {
                return (
                  <button
                    key={`${item.itemType}:${item.id}`}
                    type="button"
                    onClick={() => onOpenChat(item.chatId!)}
                    data-done-item={item.id}
                    className="group flex w-full items-start justify-between gap-3 rounded-2xl border border-line/85 bg-raised/95 p-3.5 text-left shadow-[0_1px_3px_rgba(0,0,0,0.03),0_4px_14px_rgba(0,0,0,0.025)] transition-all duration-150 hover:border-line-2 hover:bg-hover hover:shadow-[0_4px_18px_rgba(0,0,0,0.06)]"
                  >
                    {content}
                  </button>
                );
              }
              return (
                <div
                  key={`${item.itemType}:${item.id}`}
                  data-done-item={item.id}
                  className="flex w-full items-start justify-between gap-3 rounded-2xl border border-line/85 bg-raised/95 p-3.5 text-left shadow-[0_1px_3px_rgba(0,0,0,0.03),0_4px_14px_rgba(0,0,0,0.025)]"
                >
                  {content}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {onToggleShowOnHome && (
        <div className="flex items-center justify-between gap-3 border-t border-line px-5 py-3">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-ink">
              {t('taskBoardShowOnHomeLabel')}
            </div>
            <div className="text-[11.5px] text-ink-3">
              {t('taskBoardShowOnHomeHint')}
            </div>
          </div>
          <Switch
            aria-label={t('taskBoardShowOnHomeLabel')}
            checked={showOnHome !== false}
            onCheckedChange={onToggleShowOnHome}
            data-testid="task-board-show-on-home-switch"
          />
        </div>
      )}
    </div>
  );
}

export interface TaskBoardDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: TaskBoardData | null;
  loading?: boolean;
  error?: boolean;
  busyId?: string | null;
  onRefresh: () => void;
  onOpenChat: (chatId: string) => void;
  onOpenFindingChat?: (item: TaskBoardFindingItem) => void;
  onConfirm: (item: TaskBoardConfirmationItem) => void;
  onReject: (item: TaskBoardConfirmationItem) => void;
  onFindingAction: (findingId: string, action: TaskBoardFindingActionName, snoozeHours?: number) => void;
  onRunJobNow: (jobId: string) => void;
  onToggleJobEnabled: (jobId: string, enabled: boolean) => void;
  showOnHome?: boolean;
  onToggleShowOnHome?: (visible: boolean) => void;
}

export default function TaskBoardDrawer({
  open,
  onOpenChange,
  data,
  loading = false,
  error = false,
  busyId = null,
  onRefresh,
  onOpenChat,
  onOpenFindingChat,
  onConfirm,
  onReject,
  onFindingAction,
  onRunJobNow,
  onToggleJobEnabled,
  showOnHome = true,
  onToggleShowOnHome,
}: TaskBoardDrawerProps) {
  const t = useT('home');
  const [activeTab, setActiveTab] = useState<TaskBoardTab>(() => defaultTaskBoardTab(data));

  useEffect(() => {
    if (open) {
      setActiveTab(defaultTaskBoardTab(data));
      onRefresh();
    }
    // Only reset default tab when opening the drawer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onOpenChange(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-(--z-overlay)"
      role="dialog"
      aria-modal="true"
      aria-label={t('taskBoardTitle')}
      data-testid="task-board-drawer"
    >
      <div
        aria-hidden="true"
        onClick={() => onOpenChange(false)}
        className="fixed inset-0 z-(--z-overlay-backdrop) bg-background/60 backdrop-blur-[2px]"
      />
      <aside
        className="fixed right-0 top-[var(--app-top,0px)] z-(--z-overlay) flex h-[var(--app-height,100dvh)] w-full max-w-xl flex-col border-l border-line bg-background shadow-2xl"
        style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
      >
        <TaskBoardView
          data={data}
          loading={loading}
          error={error}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          busyId={busyId}
          onRefresh={onRefresh}
          onClose={() => onOpenChange(false)}
          onOpenChat={(chatId) => {
            onOpenChange(false);
            onOpenChat(chatId);
          }}
          onOpenFindingChat={onOpenFindingChat ? (item) => {
            onOpenChange(false);
            onOpenFindingChat(item);
          } : undefined}
          onConfirm={onConfirm}
          onReject={onReject}
          onFindingAction={onFindingAction}
          onRunJobNow={onRunJobNow}
          onToggleJobEnabled={onToggleJobEnabled}
          showOnHome={showOnHome}
          onToggleShowOnHome={onToggleShowOnHome}
        />
      </aside>
    </div>
  );
}
