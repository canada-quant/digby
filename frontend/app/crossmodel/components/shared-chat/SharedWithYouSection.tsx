'use client';

/**
 * CHAT-14 — the sidebar's "Shared with you" group: invitations waiting for an
 * answer (Accept / Decline) and the conversations other people shared with the
 * viewer (open, or leave).
 *
 * Fresh without a reload: the page forwards the per-user chat-events push
 * (`chat.shared` — an invite arrived, was accepted, or the viewer was removed)
 * as the `digby:shared-chats-changed` window event; the list also re-reads on
 * window focus and on a slow poll as the backstop. Hidden while empty.
 */
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Check, Eye, Loader2, LogOut, X } from 'lucide-react';
import { useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';
import { sharedChatsApi, sharedChatsErrorMessage, type SharedChatItem } from '@/lib/api/shared-chats';
import { markChatShared, SHARED_CHATS_CHANGED_EVENT } from '@/lib/chat-room';
import { RailSectionLabel, railRowClass } from '../rail-parts';
import { MemberAvatar } from './MemberAvatar';

export { SHARED_CHATS_CHANGED_EVENT };
const POLL_MS = 60_000;

export function SharedWithYouSection({ activeChatId, onOpenChat, onLeftChat }: {
  activeChatId?: string | null;
  onOpenChat: (chatId: string) => void;
  /** The viewer left (or lost) a shared chat that may be open. */
  onLeftChat?: (chatId: string) => void;
}) {
  const t = useT('sharing');
  const [invites, setInvites] = useState<SharedChatItem[]>([]);
  const [chats, setChats] = useState<SharedChatItem[]>([]);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await sharedChatsApi.sharedWithMe();
      setInvites(r.invites);
      setChats((prev) => {
        // A chat that disappeared from the list (removed / unshared) closes if it is open.
        const gone = prev.filter((p) => !r.chats.some((c) => c.chatId === p.chatId));
        for (const g of gone) onLeftChat?.(g.chatId);
        return r.chats;
      });
      for (const c of r.chats) markChatShared(c.chatId);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [onLeftChat]);

  useEffect(() => {
    void load();
    const onChange = () => { void load(); };
    window.addEventListener(SHARED_CHATS_CHANGED_EVENT, onChange);
    window.addEventListener('focus', onChange);
    const timer = setInterval(onChange, POLL_MS);
    return () => {
      window.removeEventListener(SHARED_CHATS_CHANGED_EVENT, onChange);
      window.removeEventListener('focus', onChange);
      clearInterval(timer);
    };
  }, [load]);

  const accept = async (item: SharedChatItem) => {
    setBusy(item.chatId);
    try {
      await sharedChatsApi.accept(item.chatId);
      toast.success(t('joined', { title: item.title }));
      markChatShared(item.chatId);
      await load();
      onOpenChat(item.chatId);
    } catch (err) {
      toast.error(sharedChatsErrorMessage(err) ?? t('acceptFailed'));
      void load();
    } finally {
      setBusy(null);
    }
  };

  const decline = async (item: SharedChatItem) => {
    setBusy(item.chatId);
    try {
      await sharedChatsApi.decline(item.chatId);
      toast.success(t('declined'));
      await load();
    } catch {
      toast.error(t('declineFailed'));
    } finally {
      setBusy(null);
    }
  };

  const leave = async (item: SharedChatItem) => {
    setBusy(item.chatId);
    try {
      await sharedChatsApi.leave(item.chatId);
      toast.success(t('left'));
      markChatShared(item.chatId, false);
      onLeftChat?.(item.chatId);
      await load();
    } catch {
      toast.error(t('leaveFailed'));
    } finally {
      setBusy(null);
    }
  };

  // Empty — the group stays out of the way (most people never get a shared chat).
  if (!invites.length && !chats.length) return null;

  return (
    <div data-shared-with-you>
      {failed && <p className="sr-only" role="status">{t('sharedLoadFailed')}</p>}
      <RailSectionLabel>{t('sharedWithYou')}</RailSectionLabel>
      {invites.map((item) => (
        <div key={`invite-${item.chatId}`} className="mx-0.5 mb-1 rounded-[9px] border border-line bg-bg-2 px-2.5 py-2" data-shared-invite={item.chatId}>
          <div className="flex items-start gap-2">
            <MemberAvatar userId={item.owner.userId} name={item.owner.name} avatar={item.owner.avatar} size="xs" className="mt-0.5" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px] font-medium text-ink">{item.title}</p>
              <p className="text-[11.5px] leading-snug text-ink-3">
                {item.role === 'participant' ? t('inviteAsParticipant', { name: item.owner.name }) : t('inviteAsViewer', { name: item.owner.name })}
              </p>
            </div>
          </div>
          <div className="mt-2 flex gap-1.5">
            <button
              type="button"
              disabled={busy === item.chatId}
              onClick={() => void accept(item)}
              className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md bg-send px-2 text-[12px] font-medium text-send-ink transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              {busy === item.chatId ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : <Check className="size-3" aria-hidden="true" />}
              {t('accept')}
            </button>
            <button
              type="button"
              disabled={busy === item.chatId}
              onClick={() => void decline(item)}
              className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-line px-2 text-[12px] text-ink-2 transition-colors hover:bg-hover disabled:opacity-60"
            >
              <X className="size-3" aria-hidden="true" />
              {t('decline')}
            </button>
          </div>
        </div>
      ))}
      {chats.map((item) => (
        <div key={item.chatId} className={cn('group relative', railRowClass(activeChatId === item.chatId))} data-shared-chat={item.chatId}>
          <button
            type="button"
            onClick={() => onOpenChat(item.chatId)}
            className="flex min-w-0 flex-1 items-center gap-2.5 py-1.5 text-left"
            title={t('sharedBy', { name: item.owner.name })}
          >
            <MemberAvatar userId={item.owner.userId} name={item.owner.name} avatar={item.owner.avatar} size="xs" />
            <span className="min-w-0 flex-1 truncate">{item.title}</span>
            {item.role === 'viewer' && (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] text-ink-3" title={t('viewOnly')}>
                <Eye className="size-3" aria-hidden="true" />
                <span className="sr-only">{t('viewOnly')}</span>
              </span>
            )}
          </button>
          <button
            type="button"
            disabled={busy === item.chatId}
            onClick={() => void leave(item)}
            title={t('leaveTitle', { title: item.title })}
            aria-label={t('leaveTitle', { title: item.title })}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-3 opacity-100 transition-opacity hover:bg-hover hover:text-destructive md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
          >
            <LogOut className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
