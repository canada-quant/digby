'use client';

/**
 * Notes (CHAT-15) — the composer's "attach a note" picker. A 34px toolbar
 * circle (beside + attach) that opens a panel above the composer: search your
 * notes, tap one to attach it to this chat (tap again to detach). An attached
 * note rides the chat's context — Digby reads it and can edit it in place.
 * The count badge and the attached-notes bar share one store
 * (lib/notes/chat-notes-store.ts).
 *
 * Rendered only for the chat's owner (signed in, adult, not a guest); a
 * member of a shared chat sees the attached notes read-only in the bar.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Check, Loader2, NotebookPen, Search } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import { notesApi, noteErrorMessage, type NoteSummary } from '@/lib/api/notes';
import { attachChatNote, detachChatNote, useChatNotes } from '@/lib/notes/chat-notes-store';
import { COMPOSER_TOOL_BTN } from '../ChatComposer';

export function AttachNoteButton({ chatId, ghost = false }: { chatId: string; ghost?: boolean }) {
  const t = useT('notes');
  const { data } = useChatNotes(chatId);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [notes, setNotes] = useState<NoteSummary[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const attachedIds = useMemo(() => new Set((data?.notes ?? []).map((n) => n.id)), [data]);
  const count = attachedIds.size;
  const max = data?.max ?? 5;
  const readOnly = data?.role === 'reader';

  // Load (and re-search) the user's notes while the panel is open.
  useEffect(() => {
    if (!open) return;
    let live = true;
    const run = () => {
      notesApi.list({ q: q.trim() || undefined, limit: 30 })
        .then((r) => { if (live) { setNotes(r.notes); setLoadFailed(false); } })
        .catch(() => { if (live) setLoadFailed(true); });
    };
    // The first page loads at once; a search waits for a pause in typing.
    const h = q ? setTimeout(run, 200) : null;
    if (!q) run();
    return () => { live = false; if (h) clearTimeout(h); };
  }, [open, q]);

  // Close on Escape or an outside click.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const onDown = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    requestAnimationFrame(() => searchRef.current?.focus());
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
  }, [open]);

  const toggle = async (note: NoteSummary) => {
    setBusyId(note.id);
    try {
      if (attachedIds.has(note.id)) await detachChatNote(chatId, note.id);
      else await attachChatNote(chatId, note.id);
    } catch (err) {
      toast.error(noteErrorMessage(err) ?? t('actionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  if (readOnly) return null;

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        className={cn(COMPOSER_TOOL_BTN, count > 0 && 'text-ink')}
        onClick={() => setOpen((v) => !v)}
        title={t('attachNoteTitle')}
        aria-label={t('attachNote')}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-attach-note
      >
        <NotebookPen className="size-[17px]" strokeWidth={1.75} />
        {count > 0 && (
          <span className="absolute -right-0.5 -top-0.5 flex size-4 items-center justify-center rounded-full bg-ink text-[10px] font-semibold text-background tabular-nums" aria-hidden>
            {count}
          </span>
        )}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t('pickerTitle')}
          className="dg-pop absolute bottom-full left-0 z-30 mb-2 w-[min(20rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-line bg-raised shadow-(--shadow-f)"
        >
          <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
            <span className="text-[12.5px] font-medium text-ink">{t('pickerTitle')}</span>
            <span className="text-[11.5px] tabular-nums text-ink-3">{count} / {max}</span>
          </div>
          <label className="flex items-center gap-2 border-b border-line px-3 py-2">
            <Search className="size-3.5 flex-shrink-0 text-ink-3" aria-hidden />
            <input
              ref={searchRef}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('pickerSearch')}
              aria-label={t('pickerSearch')}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-3"
            />
          </label>
          <ul className="max-h-64 overflow-y-auto py-1" aria-label={t('listAria')}>
            {notes === null && !loadFailed && (
              <li className="flex items-center gap-2 px-3 py-3 text-[12.5px] text-ink-3"><Loader2 className="size-3.5 animate-spin" aria-hidden />{t('loading')}</li>
            )}
            {loadFailed && <li className="px-3 py-3 text-[12.5px] text-destructive" role="alert">{t('loadError')}</li>}
            {notes !== null && !loadFailed && notes.length === 0 && (
              <li className="px-3 py-3 text-[12.5px] text-ink-3">{q.trim() ? t('pickerNoMatch') : t('pickerEmpty')}</li>
            )}
            {(notes ?? []).map((n) => {
              const on = attachedIds.has(n.id);
              const full = !on && count >= max;
              return (
                <li key={n.id}>
                  <button
                    type="button"
                    onClick={() => void toggle(n)}
                    disabled={busyId !== null || full}
                    aria-pressed={on}
                    className="flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-hover disabled:opacity-50"
                    data-note-option={n.id}
                  >
                    <span className={cn('mt-0.5 flex size-4 flex-shrink-0 items-center justify-center rounded border', on ? 'border-ink bg-ink text-background' : 'border-line-2')}>
                      {busyId === n.id ? <Loader2 className="size-3 animate-spin" aria-hidden /> : on ? <Check className="size-3" strokeWidth={3} aria-hidden /> : null}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-ink">{n.title || t('untitled')}</span>
                      {n.excerpt && <span className="block truncate text-[11.5px] text-ink-3">{n.excerpt}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {count >= max && <p className="border-t border-line px-3 py-2 text-[11.5px] text-ink-3">{t('pickerLimit', { max })}</p>}
          {ghost && <p className="border-t border-line px-3 py-2 text-[11.5px] text-ink-3">{t('ghostHint')}</p>}
          <div className="flex items-center justify-between border-t border-line px-3 py-2">
            <Link href="/notes" className="text-[12.5px] text-ink-2 underline decoration-line-2 underline-offset-[3px] hover:text-ink">{t('openNotes')}</Link>
            <Link href="/notes?new=1" className="text-[12.5px] text-ink-2 underline decoration-line-2 underline-offset-[3px] hover:text-ink">{t('newNote')}</Link>
          </div>
        </div>
      )}
    </div>
  );
}
