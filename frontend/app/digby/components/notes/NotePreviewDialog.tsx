'use client';

/**
 * Notes (CHAT-15) — a read-only look at a note attached to a shared chat, for
 * the chat's members (the note belongs to the chat's owner: members read it
 * here, rendered with the chat's markdown renderer, and never edit it).
 */

import { useEffect, useState } from 'react';
import { useT } from '@/lib/i18n/client';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { MarkdownContent } from '@/components/ui/custom/prompt/markdown-content';
import { notesApi, type NoteDetail } from '@/lib/api/notes';

export function NotePreviewDialog({ chatId, noteId, title, onClose }: { chatId: string; noteId: string | null; title: string; onClose: () => void }) {
  const t = useT('notes');
  const [note, setNote] = useState<NoteDetail | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!noteId) return;
    let live = true;
    setNote(null);
    setFailed(false);
    notesApi.chatNote(chatId, noteId).then((n) => { if (live) setNote(n); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [chatId, noteId]);

  return (
    <Dialog open={!!noteId} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85dvh] max-w-2xl overflow-hidden">
        <DialogHeader>
          <DialogTitle className="truncate">{note?.title ?? title}</DialogTitle>
          <DialogDescription>{t('readOnlyNote')}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[60dvh] overflow-y-auto" data-note-preview-dialog>
          {failed && <p className="py-6 text-center text-[13px] text-destructive" role="alert">{t('notFound')}</p>}
          {!failed && !note && <div className="flex justify-center py-8"><Spinner className="size-5 text-ink-3" /></div>}
          {note && (note.body.trim()
            ? <MarkdownContent textSizeCls="text-[15px] leading-7">{note.body}</MarkdownContent>
            : <p className="text-[13px] text-ink-3">{t('previewEmpty')}</p>)}
        </div>
      </DialogContent>
    </Dialog>
  );
}
