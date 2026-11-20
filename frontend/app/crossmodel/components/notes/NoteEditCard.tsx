'use client';

/**
 * Notes (CHAT-15) — the chat card for one of Digby's note edits (an
 * edit_note call), in place of the generic one-line tool card: what changed
 * (the diff, red / green), a link to the note, and Undo — which puts back the
 * version before this edit while it is still the note's latest change (after
 * that, the note's history restores any earlier version).
 *
 * The result text is parsed by lib/note-edit.ts (the backend's layout
 * contract); a result that does not parse (a refusal, a confirm card) renders
 * the generic card instead (code-transcript.tsx decides).
 */

import { useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight, NotebookPen, Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import { notesApi } from '@/lib/api/notes';
import { noteHref, type ParsedNoteEdit } from '@/lib/note-edit';

export function NoteEditCard({ edit, readOnly = false }: { edit: ParsedNoteEdit; readOnly?: boolean }) {
  const t = useT('notes');
  const [open, setOpen] = useState(true);
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle');

  const undo = async () => {
    setState('busy');
    try {
      await notesApi.undo(edit.noteId, edit.version);
      setState('done');
      toast.success(t('undoneToast'));
    } catch {
      setState('failed');
    }
  };

  const hunkLabel = (text: string) => {
    const m = /^change (\d+) · line (\d+)$/.exec(text);
    if (m) return t('changeAtLine', { n: m[1], line: m[2] });
    if (/^appended at the end$/.test(text)) return t('appendedAtEnd');
    return text;
  };

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-line bg-raised" role="group" aria-label={t('editCardAria')} data-note-edit-card>
      <div className="flex items-center gap-2 px-3 py-2">
        <button type="button" onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={open}>
          {open ? <ChevronDown className="size-3.5 flex-shrink-0 text-ink-3" aria-hidden /> : <ChevronRight className="size-3.5 flex-shrink-0 text-ink-3" aria-hidden />}
          <NotebookPen className="size-3.5 flex-shrink-0 text-ink-3" aria-hidden />
          <span className="min-w-0 truncate text-[13px] font-medium text-ink">{t('editCardTitle', { title: edit.title })}</span>
          <span className="flex-shrink-0 text-[11.5px] tabular-nums text-ink-3">{edit.summary}</span>
        </button>
        <Link href={noteHref(edit.noteId)} className="flex-shrink-0 text-[12px] text-ink-2 underline decoration-line-2 underline-offset-[3px] hover:text-ink">
          {t('editCardOpen')}
        </Link>
        {!readOnly && (
          <button
            type="button"
            onClick={() => void undo()}
            disabled={state === 'busy' || state === 'done'}
            className="flex flex-shrink-0 items-center gap-1 rounded-full border border-line px-2.5 py-0.5 text-[12px] text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-60"
            data-note-undo
          >
            <Undo2 className="size-3" aria-hidden />
            {state === 'busy' ? t('undoing') : state === 'done' ? t('undone') : t('undo')}
          </button>
        )}
      </div>
      {state === 'failed' && <p className="border-t border-line px-3 py-2 text-[12px] text-destructive" role="alert">{t('undoFailed')}</p>}
      {open && edit.diff.length > 0 && (
        <pre className="max-h-72 overflow-auto border-t border-line bg-bg-2 px-3 py-2 font-mono text-[12px] leading-relaxed">
          {edit.diff.map((d, i) => (
            <div
              key={i}
              className={cn(
                'whitespace-pre-wrap break-words',
                d.type === 'hunk' && 'mt-1 text-ink-3 first:mt-0',
                d.type === 'add' && 'bg-success-soft text-success',
                d.type === 'del' && 'bg-destructive/10 text-destructive line-through decoration-destructive/40',
              )}
            >
              {d.type === 'hunk' ? hunkLabel(d.text) : `${d.type === 'add' ? '+ ' : '− '}${d.text}`}
            </div>
          ))}
        </pre>
      )}
    </div>
  );
}
