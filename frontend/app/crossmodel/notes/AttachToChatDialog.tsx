'use client';

/**
 * Notes (CHAT-15) — attach a note to one of your chats, from the note. Lists
 * your recent chats (search by title); a tap attaches (or detaches) the note.
 * An attached note rides that chat's context, and Digby can edit it there.
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, Loader2, Search } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { crossModelApi } from '@/lib/api/crossmodel';
import { notesApi, noteErrorMessage } from '@/lib/api/notes';

interface ChatRow { id: string; title: string; isSupervisor?: boolean; isProjectSupervisor?: boolean }

export function AttachToChatDialog({ open, onOpenChange, noteId, attachedChatIds, onChanged }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  noteId: string;
  attachedChatIds: string[];
  onChanged: () => void;
}) {
  const t = useT('notes');
  const [chats, setChats] = useState<ChatRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const attached = useMemo(() => new Set(attachedChatIds), [attachedChatIds]);

  useEffect(() => {
    if (!open || chats) return;
    let live = true;
    crossModelApi.listChats({ page: 1, limit: 50 })
      .then((r: any) => {
        if (!live) return;
        const rows: ChatRow[] = Array.isArray(r?.chats) ? r.chats : Array.isArray(r) ? r : [];
        setChats(rows.filter((c) => !c.isSupervisor && !c.isProjectSupervisor));
      })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [open, chats]);

  const shown = (chats ?? []).filter((c) => !q.trim() || String(c.title ?? '').toLowerCase().includes(q.trim().toLowerCase()));

  const toggle = async (c: ChatRow) => {
    setBusy(c.id);
    try {
      if (attached.has(c.id)) {
        await notesApi.detach(c.id, noteId);
        toast.success(t('detachedToast', { chat: c.title }));
      } else {
        await notesApi.attach(c.id, noteId);
        toast.success(t('attachedToast', { chat: c.title }));
      }
      onChanged();
    } catch (err) {
      toast.error(noteErrorMessage(err) ?? t('actionFailed'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('attachToChat')}</DialogTitle>
          <DialogDescription>{t('attachDialogBody')}</DialogDescription>
        </DialogHeader>
        <label className="flex items-center gap-2 rounded-full border border-line bg-raised px-3 py-1.5">
          <Search className="size-3.5 text-ink-3" aria-hidden />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('chatSearchPlaceholder')} aria-label={t('chatSearchPlaceholder')} className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-3" />
        </label>
        <ul className="max-h-72 overflow-y-auto" data-attach-chat-list>
          {chats === null && !failed && <li className="flex items-center gap-2 py-3 text-[12.5px] text-ink-3"><Loader2 className="size-3.5 animate-spin" aria-hidden />{t('loadingChats')}</li>}
          {failed && <li className="py-3 text-[12.5px] text-destructive" role="alert">{t('actionFailed')}</li>}
          {chats !== null && shown.length === 0 && <li className="py-3 text-[12.5px] text-ink-3">{t('noChats')}</li>}
          {shown.map((c) => {
            const on = attached.has(c.id);
            return (
              <li key={c.id}>
                <button type="button" onClick={() => void toggle(c)} disabled={busy !== null} aria-pressed={on} className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-hover disabled:opacity-60" data-attach-chat={c.id}>
                  <span className={cn('flex size-4 flex-shrink-0 items-center justify-center rounded border', on ? 'border-ink bg-ink text-background' : 'border-line-2')}>
                    {busy === c.id ? <Loader2 className="size-3 animate-spin" aria-hidden /> : on ? <Check className="size-3" strokeWidth={3} aria-hidden /> : null}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{c.title}</span>
                  {on && <span className="text-[11.5px] text-ink-3">{t('attachedLabel')}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
