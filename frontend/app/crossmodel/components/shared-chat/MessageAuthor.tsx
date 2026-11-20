'use client';

/**
 * CHAT-14 — the author line under a user message in a shared conversation:
 * the author's avatar (or initials) and name, "You" for the viewer's own.
 * Unstamped rows (written before attribution existed) belong to the owner.
 */
import { useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';
import { MemberAvatar } from './MemberAvatar';

export function MessageAuthor({ authorId, authorName, viewerId, align = 'end', className }: {
  authorId: string;
  authorName: string;
  viewerId?: string | null;
  align?: 'start' | 'end';
  className?: string;
}) {
  const t = useT('sharing');
  const mine = !!viewerId && authorId === viewerId;
  const name = mine ? t('authorYou') : authorName;
  return (
    <span
      className={cn('inline-flex max-w-full items-center gap-1.5 text-[11.5px] text-ink-3', align === 'end' ? 'flex-row-reverse self-end' : 'self-start', className)}
      data-message-author={authorId}
      aria-label={t('messageFrom', { name })}
    >
      <MemberAvatar userId={authorId} name={authorName} size="xs" />
      <span className="truncate" aria-hidden="true">{name}</span>
    </span>
  );
}
