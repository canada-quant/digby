'use client';

/**
 * CHAT-14 — the chat header's presence for a shared conversation: a small
 * stack of the people who have the chat open, and one line saying who is
 * typing or viewing ("Ana is typing…", "Ben is viewing").
 *
 * Reads the live room's module store (lib/chat-room.ts) — the open chat view
 * owns the stream and writes presence there, so the header re-renders on a
 * presence change without the page re-rendering. Renders nothing for an
 * unshared chat or when nobody else is here.
 */
import { useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';
import { presenceOthers, useChatRoomState } from '@/lib/chat-room';
import type { PresenceViewer, SharedChatViewerRole } from '@/lib/api/shared-chats';
import { MemberAvatar } from './MemberAvatar';

const MAX_AVATARS = 3;

/** Pure: the presence line's message key + values (null = nothing to say). Exported for tests. */
export function presenceLine(viewers: PresenceViewer[], viewerId: string | null | undefined):
  | { key: 'typingOne'; values: { name: string } }
  | { key: 'typingMany'; values: { count: number } }
  | { key: 'viewingOne'; values: { name: string } }
  | { key: 'viewingTwo'; values: { first: string; second: string } }
  | { key: 'viewingMany'; values: { name: string; count: number } }
  | null {
  const { typing, viewing } = presenceOthers(viewers, viewerId);
  if (typing.length === 1) return { key: 'typingOne', values: { name: typing[0].name } };
  if (typing.length > 1) return { key: 'typingMany', values: { count: typing.length } };
  if (viewing.length === 1) return { key: 'viewingOne', values: { name: viewing[0].name } };
  if (viewing.length === 2) return { key: 'viewingTwo', values: { first: viewing[0].name, second: viewing[1].name } };
  if (viewing.length > 2) return { key: 'viewingMany', values: { name: viewing[0].name, count: viewing.length - 1 } };
  return null;
}

export function ChatPresence({ chatId, viewerId, onOpenPeople, className }: {
  chatId: string | null | undefined;
  viewerId?: string | null;
  /** Opens the People dialog (with the viewer's role: the owner manages, a member reads). */
  onOpenPeople?: (role: SharedChatViewerRole | null) => void;
  className?: string;
}) {
  const t = useT('sharing');
  const room = useChatRoomState(chatId);
  const others = room.viewers.filter((v) => v.userId !== viewerId);
  if (!chatId || !others.length) return null;
  const line = presenceLine(room.viewers, viewerId);
  const shown = others.slice(0, MAX_AVATARS);
  const extra = others.length - shown.length;
  const label = t('peopleCount', { count: room.viewers.length });
  const text = !line ? ''
    : line.key === 'typingOne' ? t('typingOne', line.values)
    : line.key === 'typingMany' ? t('typingMany', line.values)
    : line.key === 'viewingOne' ? t('viewingOne', line.values)
    : line.key === 'viewingTwo' ? t('viewingTwo', line.values)
    : t('viewingMany', line.values);
  const Wrapper = onOpenPeople ? 'button' : 'div';
  return (
    <Wrapper
      {...(onOpenPeople ? { type: 'button' as const, onClick: () => onOpenPeople(room.role), title: t('managePeople') } : {})}
      className={cn('flex min-w-0 items-center gap-2 rounded-full px-1.5 py-0.5 text-[12px] text-ink-3', onOpenPeople && 'transition-colors hover:bg-hover', className)}
      data-chat-presence
      aria-label={label}
    >
      <span className="flex -space-x-1.5" aria-hidden="true">
        {shown.map((v) => (
          <span key={v.userId} className="relative">
            <MemberAvatar userId={v.userId} name={v.name} size="xs" ring />
            {v.state === 'typing' && <span className="absolute -bottom-0.5 -right-0.5 size-2 rounded-full bg-success ring-2 ring-background" />}
          </span>
        ))}
        {extra > 0 && (
          <span className="inline-flex size-5 items-center justify-center rounded-full bg-hover text-[9px] font-medium text-ink-2 ring-2 ring-background">+{extra}</span>
        )}
      </span>
      {text && (
        <span className={cn('hidden min-w-0 truncate sm:inline', line?.key.startsWith('typing') && 'text-ink-2')} role="status" aria-live="polite">
          {text}
        </span>
      )}
    </Wrapper>
  );
}
