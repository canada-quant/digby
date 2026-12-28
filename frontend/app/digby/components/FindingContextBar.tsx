'use client';

/**
 * Sticky Finding Context Bar (Phase 1 Card-to-Chat UX).
 *
 * Rendered at the top of a focused chat that was opened from a `Waiting on you`
 * finding card (`metadata.kind === 'finding_context'`). Gives the user 1-tap
 * closure (Mark done · Snooze 24h · Dismiss · Open draft/source) directly inside
 * the conversation without jumping back to Home or the Task Board.
 */

import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import {
  AlarmClock,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Mail,
  Sparkles,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type { PlainMessageMeta } from '@/lib/api/coding';
import { taskBoardApi, type TaskBoardFindingActionName, type TaskBoardFindingKind } from '@/lib/api/task-board';
import { openExternalUrl, resolveExternalLinkProtocol } from '@/lib/external-links';
import { useFormat, useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';
import { isSafeReceiptUrl } from './ApprovalPreviewDetails';

export type FindingContextMeta = NonNullable<PlainMessageMeta['findingContext']>;

type HomeTranslator = ReturnType<typeof useT<'home'>>;

function kindLabel(kind: TaskBoardFindingKind, t: HomeTranslator): string {
  switch (kind) {
    case 'deadline':
      return t('findingKindDeadline');
    case 'meeting':
      return t('findingKindMeeting');
    case 'decision':
      return t('findingKindDecision');
    case 'open_loop':
    default:
      return t('findingKindOpenLoop');
  }
}

function sourceLabel(source: string, t: HomeTranslator): string | null {
  switch (source) {
    case 'gmail':
      return t('sourceGmail');
    case 'outlook':
      return t('sourceOutlook');
    case 'google_calendar':
      return t('sourceGoogleCalendar');
    case 'outlook_calendar':
      return t('sourceOutlookCalendar');
    case 'google_drive':
      return t('sourceGoogleDrive');
    case 'onedrive':
      return t('sourceOneDrive');
    default:
      return null;
  }
}

function kindTone(kind: TaskBoardFindingKind): string {
  switch (kind) {
    case 'deadline':
      return 'bg-warn/15 text-warn-ink';
    case 'decision':
      return 'bg-brand-soft text-brand';
    case 'meeting':
      return 'bg-success-muted text-success-strong';
    case 'open_loop':
    default:
      return 'bg-bg-2 text-ink-2';
  }
}

export interface FindingContextBarProps {
  meta: FindingContextMeta;
  /** Monotonic signal (e.g. turn-completion count) that triggers a fresh status check. */
  refreshKey?: number | string;
}

export default function FindingContextBar({ meta, refreshKey }: FindingContextBarProps) {
  const t = useT('home');
  const fmt = useFormat();
  const [status, setStatus] = useState<string>(meta.status || 'open');
  const statusRef = useRef<string>(meta.status || 'open');
  const [busy, setBusy] = useState(false);

  const syncStatusFromServer = useCallback((cancelledRef?: { current: boolean }) => {
    taskBoardApi
      .getFindingStatus(meta.findingId)
      .then((res) => {
        if (cancelledRef?.current || !res?.status) return;
        const prev = statusRef.current;
        if (res.status !== prev) {
          statusRef.current = res.status;
          setStatus(res.status);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent('digby:task-board-changed', {
                detail: { findingId: meta.findingId, status: res.status },
              }),
            );
          }
        }
      })
      .catch(() => { /* fail-open: keep seeded status */ });
  }, [meta.findingId]);

  useEffect(() => {
    const seeded = meta.status || 'open';
    statusRef.current = seeded;
    setStatus(seeded);
  }, [meta.findingId, meta.status]);

  useEffect(() => {
    const cancelled = { current: false };
    syncStatusFromServer(cancelled);
    return () => { cancelled.current = true; };
  }, [meta.findingId, meta.status, refreshKey, syncStatusFromServer]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const cancelled = { current: false };
    const onTaskBoardChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ findingId?: string; status?: string }>).detail;
      if (detail?.findingId === meta.findingId && detail.status) {
        if (detail.status !== statusRef.current) {
          statusRef.current = detail.status;
          setStatus(detail.status);
        }
        return;
      }
      syncStatusFromServer(cancelled);
    };
    const onFocusOrVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      syncStatusFromServer(cancelled);
    };
    window.addEventListener('digby:task-board-changed', onTaskBoardChanged);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      cancelled.current = true;
      window.removeEventListener('digby:task-board-changed', onTaskBoardChanged);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [meta.findingId, syncStatusFromServer]);

  const act = async (action: TaskBoardFindingActionName, snoozeHours?: number) => {
    setBusy(true);
    try {
      const res = await taskBoardApi.actOnFinding(meta.findingId, { action, snoozeHours });
      statusRef.current = res.status;
      setStatus(res.status);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('digby:task-board-changed', {
            detail: { findingId: meta.findingId, status: res.status },
          }),
        );
      }
      toast.success(
        action === 'done'
          ? t('taskBoardToastMarkedDone')
          : action === 'snooze'
            ? t('taskBoardToastSnoozed')
            : t('taskBoardToastDismissed'),
      );
    } catch {
      toast.error(t('taskBoardToastActionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const safeLink = isSafeReceiptUrl(meta.link) ? meta.link : null;
  const handleLinkClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!safeLink) return;
    const { protocol } = resolveExternalLinkProtocol(safeLink);
    if (protocol === 'desktop-sidebar') {
      e.preventDefault();
      openExternalUrl(safeLink);
    }
  };

  const srcText = sourceLabel(meta.source, t);
  const dueText = meta.dueAt ? fmt.relative(meta.dueAt) : null;
  const isOpen = status === 'open';

  return (
    <div
      data-testid="finding-context-bar"
      data-finding-id={meta.findingId}
      data-finding-status={status}
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-raised px-3.5 py-2.5 text-left"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span
          className={cn(
            'inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium',
            kindTone(meta.kind),
          )}
        >
          {kindLabel(meta.kind, t)}
        </span>
        {srcText && (
          <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-3">
            {meta.source === 'gmail' || meta.source === 'outlook' ? (
              <Mail className="size-3 shrink-0" aria-hidden="true" />
            ) : (
              <CalendarClock className="size-3 shrink-0" aria-hidden="true" />
            )}
            {srcText}
          </span>
        )}
        {dueText && (
          <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-warn-ink">
            <Clock className="size-3 shrink-0" aria-hidden="true" />
            {t('actionFeedDue', { when: dueText })}
          </span>
        )}
        {meta.hydrated && (
          <span className="inline-flex items-center gap-1 rounded-full bg-bg-2 px-2 py-0.5 text-[10.5px] text-ink-3">
            <Sparkles className="size-2.5 shrink-0" aria-hidden="true" />
            {t('findingBarContextLoaded')}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {safeLink && (
          <a
            href={safeLink}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleLinkClick}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-bg-2 px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:border-line-2 hover:bg-hover"
          >
            <ExternalLink className="size-3" aria-hidden="true" />
            {meta.isDraft ? t('actionFeedOpenDraft') : t('findingBarOpenSource')}
          </a>
        )}
        {isOpen ? (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => void act('done')}
              data-action="finding-bar-done"
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-ok/40 bg-success-muted px-2.5 text-[11.5px] font-medium text-success-strong transition-colors hover:bg-success-soft disabled:opacity-50"
            >
              <Check className="size-3" aria-hidden="true" />
              {t('actionFeedMarkDone')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void act('snooze', 24)}
              data-action="finding-bar-snooze"
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-line px-2.5 text-[11.5px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
            >
              <AlarmClock className="size-3" aria-hidden="true" />
              {t('actionFeedSnooze')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void act('dismiss')}
              data-action="finding-bar-dismiss"
              className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] text-ink-3 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
            >
              <X className="size-3" aria-hidden="true" />
              {t('actionFeedDismiss')}
            </button>
          </>
        ) : (
          <span className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-bg-2 px-2.5 text-[11.5px] font-medium text-ink-2">
            <CheckCircle2 className="size-3 text-success-accent" aria-hidden="true" />
            {status === 'done'
              ? t('findingBarDone')
              : status === 'snoozed'
                ? t('findingBarSnoozed')
                : t('findingBarDismissed')}
          </span>
        )}
      </div>
    </div>
  );
}
