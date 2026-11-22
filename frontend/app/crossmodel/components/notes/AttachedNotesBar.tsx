'use client';

/**
 * Notes (CHAT-15) — the notes attached to this chat, as quiet chips above the
 * composer. The chat's OWNER opens a note on the Notes page and detaches it
 * with ×. A MEMBER of the owner's shared chat (role 'reader', CHAT-14) sees
 * the same chips read-only: a tap opens a read-only preview, and there is no
 * ×. Renders nothing when the chat has no attached notes.
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { NotebookPen, X } from 'lucide-react';
import { toast } from 'sonner';
import { useT } from '@/lib/i18n/client';
import { noteErrorMessage } from '@/lib/api/notes';
import { noteHref } from '@/lib/note-edit';
import { detachChatNote, useChatNotes } from '@/lib/notes/chat-notes-store';
import { NotePreviewDialog } from './NotePreviewDialog';

export function AttachedNotesBar({ chatId, refreshSignal }: {
  chatId: string;
  /** Re-read the chat's notes when this changes (the host passes "a run is live": a run may attach a note it created). */
  refreshSignal?: unknown;
}) {
  const t = useT('notes');
  const { data, reload } = useChatNotes(chatId);
  const [preview, setPreview] = useState<{ id: string; title: string } | null>(null);
  const firstSignal = useRef(true);
  useEffect(() => {
    if (firstSignal.current) { firstSignal.current = false; return; }
    reload();
  }, [refreshSignal, reload]);

  const notes = data?.notes ?? [];
  if (!notes.length) return null;
  const owner = data?.role === 'owner';

  const detach = async (noteId: string) => {
    try {
      await detachChatNote(chatId, noteId);
    } catch (err) {
      toast.error(noteErrorMessage(err) ?? t('actionFailed'));
    }
  };

  return (
    <>
      <ul className="flex flex-wrap gap-1.5 pb-2" aria-label={t('attachedNotesAria')} data-attached-notes>
        {notes.map((n) => {
          const title = n.title || t('untitled');
          return (
            <li key={n.id} className="flex max-w-full items-center gap-1 rounded-full border border-line bg-raised py-0.5 pl-2.5 pr-1 text-[12px] text-ink-2">
              <NotebookPen className="size-3 flex-shrink-0 text-ink-3" aria-hidden />
              {owner ? (
                <Link href={noteHref(n.id)} className="max-w-[14rem] truncate hover:text-ink" title={t('openNote', { title })} aria-label={t('openNote', { title })}>
                  {title}
                </Link>
              ) : (
                <button type="button" onClick={() => setPreview({ id: n.id, title })} className="max-w-[14rem] truncate pr-1 hover:text-ink" title={t('openNote', { title })} aria-label={t('openNote', { title })} data-note-preview-open>
                  {title}
                </button>
              )}
              {owner && (
                <button
                  type="button"
                  onClick={() => void detach(n.id)}
                  className="flex size-5 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                  title={t('detachNote', { title })}
                  aria-label={t('detachNote', { title })}
                >
                  <X className="size-3" aria-hidden />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {!owner && <NotePreviewDialog chatId={chatId} noteId={preview?.id ?? null} title={preview?.title ?? ''} onClose={() => setPreview(null)} />}
    </>
  );
}
