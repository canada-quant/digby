'use client';

/**
 * Notes (CHAT-15) — one note: title, markdown body (Write / Preview / Split —
 * the preview is the chat's own MarkdownContent renderer), AUTOSAVE, folder
 * and tags, pin / archive / delete, the revision history, and the chats it is
 * attached to (attach / detach / open).
 *
 * AUTOSAVE: a change saves AUTOSAVE_MS after the last keystroke, naming the
 * version it edited. If Digby (or another tab) saved a newer version first,
 * the server answers 409 with the current note and a banner offers "Load the
 * newer version" or "Keep mine" — nothing is overwritten silently. A pending
 * change is flushed when the note closes.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Archive, ArchiveRestore, ArrowLeft, History, Link2, Loader2, MessageSquare, Pin, PinOff, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useFormat, useT } from '@/lib/i18n/client';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { LoadErrorState } from '@/components/ui/load-error-state';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { MarkdownContent } from '@/components/ui/custom/prompt/markdown-content';
import { notesApi, noteConflictOf, noteErrorMessage, type NoteDetail, type NoteUpdate } from '@/lib/api/notes';
import { NoteHistory } from './NoteHistory';
import { AttachToChatDialog } from './AttachToChatDialog';

/** Quiet time after the last keystroke before a save. */
export const AUTOSAVE_MS = 1_000;

type Mode = 'write' | 'preview' | 'split';
type SaveState = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict' | 'too_long';

const ICON_BTN = 'flex size-8 flex-shrink-0 items-center justify-center rounded-lg text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink disabled:opacity-50';

export function NoteEditor({ noteId, fresh = false, folders, bodyMax, onBack, onSaved, onDeleted }: {
  noteId: string;
  /** A note just created here: the title is focused and selected. */
  fresh?: boolean;
  folders: string[];
  bodyMax: number;
  onBack: () => void;
  onSaved: (note: NoteDetail) => void;
  onDeleted: (id: string) => void;
}) {
  const t = useT('notes');
  const tc = useT('common');
  const fmt = useFormat();
  const [note, setNote] = useState<NoteDetail | null>(null);
  const [loadError, setLoadError] = useState<'none' | 'missing' | 'failed'>('none');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [mode, setMode] = useState<Mode>('write');
  const [save, setSave] = useState<SaveState>('saved');
  const [conflict, setConflict] = useState<NoteDetail | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const [folderDraft, setFolderDraft] = useState('');

  const versionRef = useRef(0);
  const draftRef = useRef({ title: '', body: '' });
  const savedRef = useRef({ title: '', body: '' });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const titleRef = useRef<HTMLInputElement>(null);

  const adopt = useCallback((n: NoteDetail) => {
    setNote(n);
    setTitle(n.title);
    setBody(n.body);
    setFolderDraft(n.folder ?? '');
    versionRef.current = n.version;
    draftRef.current = { title: n.title, body: n.body };
    savedRef.current = { title: n.title, body: n.body };
  }, []);

  const loadNote = useCallback(async () => {
    setLoadError('none');
    try {
      adopt(await notesApi.get(noteId));
    } catch (err) {
      setLoadError((err as { response?: { status?: number } })?.response?.status === 404 ? 'missing' : 'failed');
    }
  }, [adopt, noteId]);

  useEffect(() => {
    mountedRef.current = true;
    void loadNote();
    return () => { mountedRef.current = false; };
  }, [loadNote]);

  useEffect(() => {
    if (fresh && note) requestAnimationFrame(() => { titleRef.current?.focus(); titleRef.current?.select(); });
  }, [fresh, note]);

  const doSave = useCallback(async () => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    const draft = { ...draftRef.current };
    if (draft.title === savedRef.current.title && draft.body === savedRef.current.body) { if (mountedRef.current) setSave('saved'); return; }
    if (draft.body.length > bodyMax) { if (mountedRef.current) setSave('too_long'); return; }
    if (inFlightRef.current) { timerRef.current = setTimeout(() => void doSave(), AUTOSAVE_MS); return; }
    inFlightRef.current = true;
    if (mountedRef.current) setSave('saving');
    const patch: NoteUpdate = { expectedVersion: versionRef.current };
    if (draft.title !== savedRef.current.title) patch.title = draft.title.trim() || t('untitled');
    if (draft.body !== savedRef.current.body) patch.body = draft.body;
    try {
      const n = await notesApi.update(noteId, patch);
      versionRef.current = n.version;
      savedRef.current = draft;
      onSaved(n);
      if (!mountedRef.current) return;
      setNote(n);
      const changedSince = draftRef.current.title !== draft.title || draftRef.current.body !== draft.body;
      setSave(changedSince ? 'dirty' : 'saved');
      if (changedSince) timerRef.current = setTimeout(() => void doSave(), AUTOSAVE_MS);
    } catch (err) {
      const current = noteConflictOf(err);
      if (!mountedRef.current) return;
      if (current) { setConflict(current); setSave('conflict'); }
      else setSave('error');
    } finally {
      inFlightRef.current = false;
    }
  }, [bodyMax, noteId, onSaved, t]);

  // Flush a pending change when the note closes.
  useEffect(() => () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      void doSave();
    }
  }, [doSave]);

  const change = (next: { title?: string; body?: string }) => {
    if (next.title !== undefined) setTitle(next.title);
    if (next.body !== undefined) setBody(next.body);
    draftRef.current = { title: next.title ?? draftRef.current.title, body: next.body ?? draftRef.current.body };
    if (save === 'conflict') return; // the banner decides first
    setSave(draftRef.current.body.length > bodyMax ? 'too_long' : 'dirty');
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void doSave(), AUTOSAVE_MS);
  };

  const resolveConflict = (keepMine: boolean) => {
    if (!conflict) return;
    const current = conflict;
    setConflict(null);
    if (keepMine) {
      versionRef.current = current.version;
      savedRef.current = { title: current.title, body: current.body };
      setNote(current);
      void doSave();
    } else {
      adopt(current);
      onSaved(current);
      setSave('saved');
    }
  };

  // Metadata (not versioned) saves at once.
  const patchMeta = async (patch: NoteUpdate) => {
    try {
      const n = await notesApi.update(noteId, patch);
      setNote(n);
      setFolderDraft(n.folder ?? '');
      onSaved(n);
    } catch (err) {
      toast.error(noteErrorMessage(err) ?? t('actionFailed'));
    }
  };

  const addTag = () => {
    const tag = tagDraft.replace(/^#+/, '').trim().toLowerCase();
    setTagDraft('');
    if (!tag || !note || note.tags.includes(tag)) return;
    void patchMeta({ tags: [...note.tags, tag] });
  };

  const commitFolder = () => {
    if (!note) return;
    const f = folderDraft.trim();
    if ((note.folder ?? '') === f) return;
    void patchMeta({ folder: f || null });
  };

  const remove = async () => {
    try {
      await notesApi.remove(noteId);
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
      toast.success(t('deleted'));
      onDeleted(noteId);
    } catch (err) {
      toast.error(noteErrorMessage(err) ?? t('actionFailed'));
    }
  };

  const detach = async (chatId: string, chatTitle: string) => {
    try {
      await notesApi.detach(chatId, noteId);
      const n = await notesApi.get(noteId);
      setNote(n);
      onSaved(n);
      toast.success(t('detachedToast', { chat: chatTitle }));
    } catch (err) {
      toast.error(noteErrorMessage(err) ?? t('actionFailed'));
    }
  };

  if (loadError !== 'none') {
    return (
      <div className="flex flex-1 flex-col">
        <div className="flex h-12 items-center px-2 md:hidden">
          <button type="button" onClick={onBack} className={ICON_BTN} aria-label={t('backToList')}><ArrowLeft className="size-4" /></button>
        </div>
        {loadError === 'missing'
          ? <p className="py-16 text-center text-[13px] text-ink-3">{t('notFound')}</p>
          : <LoadErrorState message={t('loadError')} onRetry={() => void loadNote()} />}
      </div>
    );
  }
  if (!note) {
    return <div className="flex flex-1 items-center justify-center" aria-busy="true" aria-label={t('loading')}><Spinner className="size-5 text-ink-3" /></div>;
  }

  const status = {
    saved: t('saved'), dirty: t('unsaved'), saving: t('saving'), error: t('saveFailed'), conflict: t('unsaved'), too_long: t('tooLong', { max: fmt.number(bodyMax) }),
  }[save];
  const modes: Array<[Mode, string]> = [['write', t('modeWrite')], ['preview', t('modePreview')], ['split', t('modeSplit')]];

  const editor = (
    <textarea
      value={body}
      onChange={(e) => change({ body: e.target.value })}
      placeholder={t('bodyPlaceholder')}
      aria-label={t('bodyLabel')}
      spellCheck
      className="h-full min-h-[50vh] w-full flex-1 resize-none bg-transparent px-5 py-4 font-mono text-[13.5px] leading-relaxed text-ink outline-none placeholder:text-ink-3 md:min-h-0"
      data-note-body
    />
  );
  const preview = (
    <div className="h-full overflow-y-auto px-5 py-4" data-note-preview>
      {body.trim()
        ? <MarkdownContent textSizeCls="text-[15px] leading-7">{body}</MarkdownContent>
        : <p className="text-[13px] text-ink-3">{t('previewEmpty')}</p>}
    </div>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Header — back (phone), mode switch, save status, actions. */}
        <div className="flex h-12 flex-shrink-0 items-center gap-1.5 border-b border-line px-2">
          <button type="button" onClick={onBack} className={cn(ICON_BTN, 'md:hidden')} aria-label={t('backToList')} title={t('backToList')}>
            <ArrowLeft className="size-4" />
          </button>
          <div role="tablist" aria-label={t('modeAria')} className="flex flex-shrink-0 items-center rounded-full bg-hover p-[3px]">
            {modes.map(([m, label]) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                onClick={() => setMode(m)}
                className={cn(
                  'rounded-full px-2.5 py-1 text-[12px] font-medium transition-[background-color,color] duration-150',
                  mode === m ? 'bg-raised text-ink shadow-(--shadow)' : 'text-ink-3 hover:text-ink',
                  m === 'split' && 'hidden md:block',
                )}
                data-note-mode={m}
              >
                {label}
              </button>
            ))}
          </div>
          <span className={cn('ml-1 min-w-0 truncate text-[11.5px]', save === 'error' || save === 'too_long' ? 'text-destructive' : 'text-ink-3')} aria-live="polite" data-note-save-state={save}>
            {save === 'saving' && <Loader2 className="mr-1 inline size-3 animate-spin" aria-hidden />}
            {status}
          </span>
          {save === 'error' && (
            <button type="button" onClick={() => void doSave()} className="flex-shrink-0 text-[11.5px] text-ink-2 underline underline-offset-2">{t('retrySave')}</button>
          )}
          <div className="flex-1" />
          <button type="button" onClick={() => void patchMeta({ pinned: !note.pinned })} className={ICON_BTN} aria-label={note.pinned ? t('unpin') : t('pin')} title={note.pinned ? t('unpin') : t('pin')} aria-pressed={note.pinned}>
            {note.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
          </button>
          <button type="button" onClick={() => setHistoryOpen((v) => !v)} className={cn(ICON_BTN, historyOpen && 'bg-hover text-ink')} aria-label={t('history')} title={t('history')} aria-pressed={historyOpen} data-note-history-toggle>
            <History className="size-4" />
          </button>
          <button type="button" onClick={() => void patchMeta({ archived: !note.archived })} className={ICON_BTN} aria-label={note.archived ? t('unarchive') : t('archive')} title={note.archived ? t('unarchive') : t('archive')}>
            {note.archived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
          </button>
          <button type="button" onClick={() => setDeleteOpen(true)} className={ICON_BTN} aria-label={t('delete')} title={t('delete')}>
            <Trash2 className="size-4" />
          </button>
        </div>

        {conflict && (
          <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-warn/40 bg-warn/10 px-4 py-2.5 text-[12.5px] dark:bg-warn/15" data-note-conflict>
            <div className="min-w-0 flex-1">
              <p className="font-medium text-ink">{t('conflictTitle')}</p>
              <p className="text-ink-2">{t('conflictBody')}</p>
            </div>
            <Button size="sm" variant="outline" className="h-8 rounded-full text-[12px]" onClick={() => resolveConflict(false)}>{t('conflictReload')}</Button>
            <Button size="sm" className="h-8 rounded-full text-[12px]" onClick={() => resolveConflict(true)}>{t('conflictKeepMine')}</Button>
          </div>
        )}
        {note.archived && <p className="border-b border-line bg-hover px-4 py-2 text-[12px] text-ink-2">{t('archivedBanner')}</p>}

        <div className="min-h-0 flex-1 overflow-y-auto md:flex md:flex-col md:overflow-hidden">
          {/* Title + folder + tags */}
          <div className="space-y-2 px-5 pt-4">
            <input
              ref={titleRef}
              value={title}
              onChange={(e) => change({ title: e.target.value.replace(/[\r\n]+/g, ' ') })}
              placeholder={t('titlePlaceholder')}
              aria-label={t('titleLabel')}
              maxLength={200}
              className="w-full bg-transparent font-serif text-[24px] leading-tight text-ink outline-none placeholder:text-ink-3"
              data-note-title
            />
            <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
              <input
                value={folderDraft}
                onChange={(e) => setFolderDraft(e.target.value)}
                onBlur={commitFolder}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitFolder(); } }}
                list={`note-folders-${noteId}`}
                placeholder={t('folderPlaceholder')}
                aria-label={t('folderLabel')}
                maxLength={80}
                className="w-32 rounded-full border border-line bg-raised px-2.5 py-0.5 text-ink-2 outline-none focus:border-line-2"
              />
              <datalist id={`note-folders-${noteId}`}>{folders.map((f) => <option key={f} value={f} />)}</datalist>
              <ul className="flex flex-wrap items-center gap-1" aria-label={t('tagsLabel')}>
                {note.tags.map((tag) => (
                  <li key={tag} className="flex items-center gap-0.5 rounded-full bg-hover py-0.5 pl-2 pr-0.5 text-ink-2">
                    #{tag}
                    <button type="button" onClick={() => void patchMeta({ tags: note.tags.filter((x) => x !== tag) })} className="flex size-4 items-center justify-center rounded-full hover:bg-raised" aria-label={t('removeTag', { tag })}>
                      <X className="size-2.5" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
              <input
                value={tagDraft}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addTag(); } }}
                onBlur={addTag}
                placeholder={t('tagsPlaceholder')}
                aria-label={t('tagsPlaceholder')}
                maxLength={40}
                className="w-28 bg-transparent px-1 text-ink-2 outline-none placeholder:text-ink-3"
              />
            </div>
          </div>

          {/* Body */}
          <div className={cn('mt-2 flex min-h-0 flex-1 border-t border-line', mode === 'split' && 'md:divide-x md:divide-line')}>
            {mode !== 'preview' && <div className={cn('flex min-h-0 flex-col', mode === 'split' ? 'w-full md:w-1/2' : 'w-full')}>{editor}</div>}
            {mode !== 'write' && <div className={cn('min-h-0', mode === 'split' ? 'hidden md:block md:w-1/2' : 'w-full')}>{preview}</div>}
          </div>

          {/* Footer — attached chats + size */}
          <div className="flex flex-shrink-0 flex-wrap items-center gap-2 border-t border-line px-4 py-2.5 text-[12px]" style={{ paddingBottom: 'calc(0.625rem + env(safe-area-inset-bottom, 0px))' }}>
            <span className="text-ink-3">{note.attachedChats.length ? t('attachedTo') : t('notAttached')}</span>
            {note.attachedChats.map((c) => (
              <span key={c.chatId} className="flex max-w-full items-center gap-1 rounded-full border border-line py-0.5 pl-2 pr-0.5 text-ink-2">
                <MessageSquare className="size-3 flex-shrink-0 text-ink-3" aria-hidden />
                <Link href={`/?chatId=${encodeURIComponent(c.chatId)}`} className="max-w-[12rem] truncate hover:text-ink" aria-label={t('openChat', { chat: c.title })}>{c.title}</Link>
                <button type="button" onClick={() => void detach(c.chatId, c.title)} className="flex size-4 items-center justify-center rounded-full text-ink-3 hover:bg-hover hover:text-ink" aria-label={t('detachFrom', { chat: c.title })} title={t('detachFrom', { chat: c.title })}>
                  <X className="size-2.5" aria-hidden />
                </button>
              </span>
            ))}
            {!note.archived && (
              <button type="button" onClick={() => setAttachOpen(true)} className="flex items-center gap-1 rounded-full px-2 py-0.5 text-ink-2 hover:bg-hover hover:text-ink" data-note-attach>
                <Link2 className="size-3" aria-hidden />{t('attachToChat')}
              </button>
            )}
            <span className={cn('ml-auto tabular-nums', body.length > bodyMax ? 'text-destructive' : 'text-ink-3')}>{t('charCount', { count: fmt.number(body.length), max: fmt.number(bodyMax) })}</span>
          </div>
        </div>
      </div>

      {historyOpen && (
        <NoteHistory
          noteId={noteId}
          currentVersion={note.version}
          onClose={() => setHistoryOpen(false)}
          onRestored={(n) => { adopt(n); onSaved(n); setSave('saved'); }}
        />
      )}

      <AttachToChatDialog
        open={attachOpen}
        onOpenChange={setAttachOpen}
        noteId={noteId}
        attachedChatIds={note.attachedChats.map((c) => c.chatId)}
        onChanged={async () => { try { const n = await notesApi.get(noteId); setNote(n); onSaved(n); } catch { /* the list refreshes next time */ } }}
      />

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('deleteConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('deleteConfirmBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tc('cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void remove()} className="bg-destructive text-white hover:bg-destructive/90">{t('deleteConfirm')}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
