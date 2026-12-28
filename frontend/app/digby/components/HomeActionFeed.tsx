'use client';

/**
 * G10 — Home 1-Tap Action Feed & shared Waiting-on-You item cards.
 *
 * Shown near the top of the Home screen for signed-in users ONLY when there
 * are open `waitingOnYou` items (pending approval confirmations carrying
 * Phase 1E's `ApprovalPreviewDetails`, or open proactive commitments /
 * findings). Renders nothing (`null`) when empty — zero clutter.
 *
 * Works identically in Minimal View and Full View: human-facing copy only,
 * zero raw 36-char UUIDs or internal ops jargon, semantic Phase 3 tokens
 * only, and device-aware external link routing via `external-links.ts`
 * (native macOS WKWebView sidebar on Digby.app, native blank anchor on
 * iOS/Android PWA & browsers — never a cross-origin iframe).
 */

import type { MouseEvent } from 'react';
import {
  AlarmClock,
  ArrowUpRight,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  EyeOff,
  ListTodo,
  Loader2,
  Mail,
  MessageSquare,
  X,
} from 'lucide-react';
import type {
  TaskBoardConfirmationItem,
  TaskBoardFindingActionName,
  TaskBoardFindingItem,
  TaskBoardFindingKind,
  TaskBoardWaitingItem,
} from '@/lib/api/task-board';
import { openExternalUrl, resolveExternalLinkProtocol } from '@/lib/external-links';
import { useFormat, useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';
import { ApprovalPreviewDetails, isSafeReceiptUrl } from './ApprovalPreviewDetails';

type HomeTranslator = ReturnType<typeof useT<'home'>>;

function findingKindLabel(kind: TaskBoardFindingKind, t: HomeTranslator): string {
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

function findingSourceLabel(source: string, t: HomeTranslator): string | null {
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

function findingKindTone(kind: TaskBoardFindingKind): string {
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

function resolveFindingLink(item: TaskBoardFindingItem): { url: string; isDraft: boolean } | null {
  const draftUrl = item.action?.draft?.link;
  if (isSafeReceiptUrl(draftUrl)) return { url: draftUrl, isDraft: true };
  if (item.action?.draft?.links) {
    for (const candidate of Object.values(item.action.draft.links)) {
      if (isSafeReceiptUrl(candidate)) return { url: candidate, isDraft: true };
    }
  }
  const direct = item.action?.link;
  if (isSafeReceiptUrl(direct)) return { url: direct, isDraft: Boolean(item.action?.draft) };
  return null;
}

export interface WaitingItemCardProps {
  item: TaskBoardWaitingItem;
  busy?: boolean;
  compact?: boolean;
  onConfirm: (item: TaskBoardConfirmationItem) => void;
  onReject: (item: TaskBoardConfirmationItem) => void;
  onFindingAction: (findingId: string, action: TaskBoardFindingActionName, snoozeHours?: number) => void;
  onOpenChat?: (chatId: string) => void;
  onOpenFindingChat?: (item: TaskBoardFindingItem) => void;
}

export function WaitingItemCard({
  item,
  busy = false,
  compact = false,
  onConfirm,
  onReject,
  onFindingAction,
  onOpenChat,
  onOpenFindingChat,
}: WaitingItemCardProps) {
  const t = useT('home');
  const fmt = useFormat();

  if (item.itemType === 'confirmation') {
    return (
      <article
        data-waiting-item="confirmation"
        data-confirmation-id={item.id}
        className={cn(
          'rounded-xl border border-line bg-raised text-left transition-colors',
          compact ? 'p-3 space-y-2' : 'p-3.5 space-y-2.5',
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className="inline-block size-2 shrink-0 rounded-full bg-warn"
                aria-hidden="true"
              />
              {onOpenChat && item.chatId ? (
                <button
                  type="button"
                  onClick={() => onOpenChat(item.chatId)}
                  className="truncate text-[13px] font-medium text-ink underline-offset-2 hover:underline"
                >
                  {item.chatTitle}
                </button>
              ) : (
                <span className="truncate text-[13px] font-medium text-ink">{item.chatTitle}</span>
              )}
            </div>
            <p className="text-[12.5px] leading-snug text-ink-2 break-words">{item.summary}</p>
          </div>
          {onOpenChat && item.chatId && (
            <button
              type="button"
              onClick={() => onOpenChat(item.chatId)}
              aria-label={t('actionFeedOpenChat')}
              title={t('actionFeedOpenChat')}
              className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
            >
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        <ApprovalPreviewDetails preview={item.approvalPreview} compact={compact} />

        {item.stale ? (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <p className="text-[11.5px] text-ink-3">{t('actionFeedStaleHint')}</p>
            <button
              type="button"
              disabled={busy}
              onClick={() => onReject(item)}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-line px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
            >
              <X className="size-3.5" aria-hidden="true" />
              {t('actionFeedDismiss')}
            </button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => onConfirm(item)}
              data-action="approve-confirmation"
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-ok/40 bg-success-muted px-2.5 text-[12px] font-medium text-success-strong transition-colors hover:bg-success-soft disabled:opacity-50"
            >
              <Check className="size-3.5" aria-hidden="true" />
              {t('actionFeedApprove')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => onReject(item)}
              data-action="reject-confirmation"
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-line px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
            >
              <X className="size-3.5" aria-hidden="true" />
              {t('actionFeedReject')}
            </button>
          </div>
        )}
      </article>
    );
  }

  // Open commitment / proactive finding card
  const sourceLabel = findingSourceLabel(item.source, t);
  const linkInfo = resolveFindingLink(item);
  const dueText = item.dueAt ? fmt.relative(item.dueAt) : null;
  const checklistPreview = item.action?.checklist?.slice(0, 2) ?? [];
  const draftSubject = item.action?.draft?.subject;

  const handleLinkClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!linkInfo) return;
    const { protocol } = resolveExternalLinkProtocol(linkInfo.url);
    if (protocol === 'desktop-sidebar') {
      e.preventDefault();
      openExternalUrl(linkInfo.url);
    }
  };

  return (
    <article
      data-waiting-item="finding"
      data-finding-id={item.id}
      className={cn(
        'rounded-xl border border-line bg-raised text-left transition-colors',
        compact ? 'p-3 space-y-2' : 'p-3.5 space-y-2.5',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                'inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                findingKindTone(item.kind),
              )}
            >
              {findingKindLabel(item.kind, t)}
            </span>
            {sourceLabel && (
              <span className="inline-flex items-center gap-1 text-[11px] text-ink-3">
                {item.source === 'gmail' || item.source === 'outlook' ? (
                  <Mail className="size-3 shrink-0" aria-hidden="true" />
                ) : (
                  <CalendarClock className="size-3 shrink-0" aria-hidden="true" />
                )}
                {sourceLabel}
              </span>
            )}
            {dueText && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-warn-ink">
                <Clock className="size-3 shrink-0" aria-hidden="true" />
                {t('actionFeedDue', { when: dueText })}
              </span>
            )}
          </div>
          <h3 className="m-0 text-[13.5px] font-medium leading-snug text-ink break-words">
            {onOpenFindingChat ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => onOpenFindingChat(item)}
                className="text-left underline-offset-2 hover:underline disabled:opacity-50"
              >
                {item.title}
              </button>
            ) : (
              item.title
            )}
          </h3>
          {item.summary && (
            <p className="m-0 line-clamp-2 text-[12.5px] leading-snug text-ink-2 break-words">
              {item.summary}
            </p>
          )}
        </div>

        {onOpenFindingChat ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onOpenFindingChat(item)}
            data-action="open-finding-chat"
            aria-label={item.threadChatId ? t('actionFeedResumeChat') : t('actionFeedDiscussTitle')}
            title={item.threadChatId ? t('actionFeedResumeChat') : t('actionFeedDiscussTitle')}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-line bg-bg-2 px-2 text-[11.5px] font-medium text-ink-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            {busy ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <MessageSquare className="size-3.5" aria-hidden="true" />
            )}
            <span>{item.threadChatId ? t('actionFeedResumeChat') : t('actionFeedDiscuss')}</span>
          </button>
        ) : onOpenChat && item.chatId ? (
          <button
            type="button"
            onClick={() => onOpenChat(item.chatId!)}
            aria-label={t('actionFeedOpenChat')}
            title={t('actionFeedOpenChat')}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          >
            <MessageSquare className="size-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {draftSubject && (
        <div className="rounded-lg border border-line bg-bg-2/70 px-2.5 py-1.5 text-[11.5px] text-ink-2 truncate">
          {t('actionFeedDraftLabel', { subject: draftSubject })}
        </div>
      )}

      {checklistPreview.length > 0 && (
        <ul className="m-0 list-none space-y-1 rounded-lg border border-line bg-bg-2/70 px-2.5 py-2 text-[11.5px] text-ink-2">
          {checklistPreview.map((entry, idx) => (
            <li key={idx} className="flex items-start gap-1.5">
              <CheckCircle2 className="mt-0.5 size-3 shrink-0 text-ink-3" aria-hidden="true" />
              <span className="min-w-0 break-words">{entry}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {linkInfo && (
          <a
            href={linkInfo.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleLinkClick}
            data-action="open-finding-draft"
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-bg-2 px-2.5 text-[12px] font-medium text-ink transition-colors hover:border-line-2 hover:bg-hover"
          >
            <ExternalLink className="size-3" aria-hidden="true" />
            {linkInfo.isDraft ? t('actionFeedOpenDraft') : t('actionFeedOpenLink')}
          </a>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => onFindingAction(item.id, 'done')}
          data-action="mark-finding-done"
          className="inline-flex h-7 items-center gap-1 rounded-lg border border-ok/40 bg-success-muted px-2.5 text-[12px] font-medium text-success-strong transition-colors hover:bg-success-soft disabled:opacity-50"
        >
          <Check className="size-3.5" aria-hidden="true" />
          {t('actionFeedMarkDone')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onFindingAction(item.id, 'snooze', 24)}
          data-action="snooze-finding"
          className="inline-flex h-7 items-center gap-1 rounded-lg border border-line px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
        >
          <AlarmClock className="size-3" aria-hidden="true" />
          {t('actionFeedSnooze')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onFindingAction(item.id, 'dismiss')}
          data-action="dismiss-finding"
          className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
        >
          <X className="size-3.5" aria-hidden="true" />
          {t('actionFeedDismiss')}
        </button>
      </div>
    </article>
  );
}

export interface HomeActionFeedProps {
  items: TaskBoardWaitingItem[];
  busyId?: string | null;
  maxVisible?: number;
  onConfirm: (item: TaskBoardConfirmationItem) => void;
  onReject: (item: TaskBoardConfirmationItem) => void;
  onFindingAction: (findingId: string, action: TaskBoardFindingActionName, snoozeHours?: number) => void;
  onOpenTaskBoard: () => void;
  onHideFromHome?: () => void;
  onOpenChat?: (chatId: string) => void;
  onOpenFindingChat?: (item: TaskBoardFindingItem) => void;
}

export default function HomeActionFeed({
  items,
  busyId = null,
  maxVisible = 5,
  onConfirm,
  onReject,
  onFindingAction,
  onOpenTaskBoard,
  onHideFromHome,
  onOpenChat,
  onOpenFindingChat,
}: HomeActionFeedProps) {
  const t = useT('home');

  if (!items || items.length === 0) return null;

  const visible = items.slice(0, maxVisible);
  const hasMore = items.length > visible.length;

  return (
    <section
      aria-label={t('actionFeedTitle')}
      data-testid="home-action-feed"
      className="dg-rise-late mx-auto w-full max-w-[52rem] px-4 pt-8 text-left sm:px-6"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-2 text-ink">
          <span
            aria-hidden="true"
            className="inline-block size-2 rounded-full bg-warn"
          />
          <h2 className="m-0 text-[13.5px] font-medium text-ink">
            {t('actionFeedTitle')}
          </h2>
          <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-warn/15 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-warn-ink">
            {items.length}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onOpenTaskBoard}
            data-testid="home-action-feed-open-board"
            className="inline-flex items-center gap-1.5 rounded-full border border-line bg-raised px-3 py-1 text-[12px] font-medium text-ink-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-ink"
          >
            <ListTodo className="size-3.5" aria-hidden="true" />
            {t('actionFeedOpenBoard')}
          </button>
          {onHideFromHome && (
            <button
              type="button"
              onClick={onHideFromHome}
              data-testid="home-action-feed-hide"
              aria-label={t('actionFeedHideFromHomeTitle')}
              title={t('actionFeedHideFromHomeTitle')}
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink"
            >
              <EyeOff className="size-3.5" aria-hidden="true" />
              {t('actionFeedHideFromHome')}
            </button>
          )}
        </div>
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2">
        {visible.map((item) => (
          <WaitingItemCard
            key={`${item.itemType}:${item.id}`}
            item={item}
            compact
            busy={busyId === item.id}
            onConfirm={onConfirm}
            onReject={onReject}
            onFindingAction={onFindingAction}
            onOpenChat={onOpenChat}
            onOpenFindingChat={onOpenFindingChat}
          />
        ))}
      </div>

      {hasMore && (
        <div className="mt-2.5 flex justify-center">
          <button
            type="button"
            onClick={onOpenTaskBoard}
            className="rounded-full px-3 py-1 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
          >
            {t('actionFeedViewAll', { count: items.length })}
          </button>
        </div>
      )}
    </section>
  );
}
