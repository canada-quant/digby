'use client';

/**
 * Notes (CHAT-15) — the workspace: the list (search, All / Pinned / Archived,
 * folder and tag filters) beside the editor. Two panes from md up; on a phone
 * the list OR the open note fills the screen (the editor has an "All notes"
 * back button). The open note rides the URL (?note=<id>) so a chat card's
 * "Open note" link lands on it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NotebookPen, Pin, Plus, Search } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useFormat, useT } from '@/lib/i18n/client';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { notesApi, noteErrorMessage, type NoteDetail, type NoteSummary, type NotesList } from '@/lib/api/notes';
import { NoteEditor } from './NoteEditor';

type Filter = 'all' | 'pinned' | 'archived';

function readParam(name: string): string | null {
  if (typeof window === 'undefined') return null;
  try { return new URLSearchParams(window.location.search).get(name); } catch { return null; }
}

function writeNoteParam(id: string | null): void {
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('new');
    if (id) url.searchParams.set('note', id);
    else url.searchParams.delete('note');
    window.history.replaceState(null, '', url.toString());
  } catch { /* the selection still changes */ }
}

const summaryOf = (n: NoteDetail): NoteSummary => {
  const { body: _b, attachedChats, ...rest } = n;
  return { ...rest, attachedChatCount: attachedChats.length };
};

export function NotesView() {
  const t = useT('notes');
  const fmt = useFormat();
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [folder, setFolder] = useState('');
  const [tag, setTag] = useState('');
  const [list, setList] = useState<NotesList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(() => readParam('note'));
  const [creating, setCreating] = useState(false);
  const [freshId, setFreshId] = useState<string | null>(null);
  const reqSeq = useRef(0);

  useEffect(() => {
    const h = setTimeout(() => setDebouncedQ(q.trim()), 250);
    return () => clearTimeout(h);
  }, [q]);

  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setLoading(true);
    setError(false);
    try {
      const r = await notesApi.list({ q: debouncedQ || undefined, folder: folder || undefined, tag: tag || undefined, pinned: filter === 'pinned', archived: filter === 'archived' });
      if (seq === reqSeq.current) setList(r);
    } catch {
      if (seq === reqSeq.current) setError(true);
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [debouncedQ, folder, tag, filter]);

  useEffect(() => { void load(); }, [load]);

  const select = useCallback((id: string | null) => {
    setSelectedId(id);
    writeNoteParam(id);
  }, []);

  const createNote = useCallback(async () => {
    setCreating(true);
    try {
      const n = await notesApi.create({ title: t('untitled'), body: '' });
      setList((prev) => prev ? { ...prev, notes: [summaryOf(n), ...prev.notes].sort((a, b) => Number(b.pinned) - Number(a.pinned)), total: prev.total + 1 } : prev);
      if (filter !== 'all') setFilter('all');
      setFreshId(n.id);
      select(n.id);
    } catch (err) {
      toast.error(noteErrorMessage(err) ?? t('createFailed'));
    } finally {
      setCreating(false);
    }
  }, [filter, select, t]);

  // ?new=1 (the composer picker's "New note") starts one at once.
  const startedNew = useRef(false);
  useEffect(() => {
    if (startedNew.current || readParam('new') !== '1') return;
    startedNew.current = true;
    void createNote();
  }, [createNote]);

  const onSaved = useCallback((n: NoteDetail) => {
    setList((prev) => {
      if (!prev) return prev;
      const s = summaryOf(n);
      const belongs = filter === 'archived' ? s.archived : !s.archived && (filter !== 'pinned' || s.pinned);
      const others = prev.notes.filter((x) => x.id !== n.id);
      if (!belongs) return { ...prev, notes: others };
      const had = prev.notes.some((x) => x.id === n.id);
      const notes = had ? prev.notes.map((x) => (x.id === n.id ? s : x)) : [s, ...others];
      return { ...prev, notes: [...notes].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt)) };
    });
  }, [filter]);

  const onDeleted = useCallback((id: string) => {
    setList((prev) => prev ? { ...prev, notes: prev.notes.filter((x) => x.id !== id), total: Math.max(0, prev.total - 1) } : prev);
    select(null);
  }, [select]);

  const filters: Array<[Filter, string]> = [['all', t('filterAll')], ['pinned', t('filterPinned')], ['archived', t('filterArchived')]];
  const notes = list?.notes ?? [];
  const emptyAll = !loading && !error && list && notes.length === 0 && !debouncedQ && !folder && !tag && filter === 'all';
  const emptyLine = useMemo(() => {
    if (debouncedQ) return t('noMatches', { q: debouncedQ });
    if (filter === 'archived') return t('noArchived');
    if (filter === 'pinned') return t('noPinned');
    return t('pickerNoMatch');
  }, [debouncedQ, filter, t]);

  return (
    <div className="mx-auto flex h-full w-full max-w-6xl min-h-0">
      {/* ── List pane ── */}
      <section
        aria-label={t('listAria')}
        className={cn('flex min-h-0 w-full flex-col border-line md:w-80 md:flex-shrink-0 md:border-r', selectedId ? 'hidden md:flex' : 'flex')}
      >
        <div className="space-y-2 border-b border-line px-4 py-3">
          <div className="flex items-center gap-2">
            <label className="flex min-w-0 flex-1 items-center gap-2 rounded-full border border-line bg-raised px-3 py-1.5 focus-within:border-line-2">
              <Search className="size-3.5 flex-shrink-0 text-ink-3" aria-hidden />
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={t('searchPlaceholder')}
                aria-label={t('searchPlaceholder')}
                type="search"
                className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-3"
                data-notes-search
              />
            </label>
            <Button size="sm" className="h-8 flex-shrink-0 rounded-full px-3 text-[12.5px]" onClick={() => void createNote()} disabled={creating} data-notes-new>
              <Plus className="size-3.5" aria-hidden />{t('newNote')}
            </Button>
          </div>
          <div role="tablist" aria-label={t('filtersAria')} className="flex items-center gap-1">
            {filters.map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={filter === id}
                onClick={() => setFilter(id)}
                className={cn('rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors', filter === id ? 'bg-ink text-background' : 'text-ink-3 hover:bg-hover hover:text-ink')}
                data-notes-filter={id}
              >
                {label}
              </button>
            ))}
          </div>
          {list && (list.folders.length > 0 || list.tags.length > 0) && (
            <div className="flex gap-2">
              {list.folders.length > 0 && (
                <select value={folder} onChange={(e) => setFolder(e.target.value)} aria-label={t('folderLabel')} className="min-w-0 flex-1 truncate rounded-md border border-line bg-raised px-2 py-1 text-[12px] text-ink-2">
                  <option value="">{t('allFolders')}</option>
                  {list.folders.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
              )}
              {list.tags.length > 0 && (
                <select value={tag} onChange={(e) => setTag(e.target.value)} aria-label={t('tagLabel')} className="min-w-0 flex-1 truncate rounded-md border border-line bg-raised px-2 py-1 text-[12px] text-ink-2">
                  <option value="">{t('allTags')}</option>
                  {list.tags.map((x) => <option key={x} value={x}>#{x}</option>)}
                </select>
              )}
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
          {loading && !list && (
            <div className="space-y-3 p-4" aria-busy="true" aria-label={t('loading')} data-notes-loading>
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="space-y-1.5"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-3 w-full" /></div>
              ))}
            </div>
          )}
          {error && <LoadErrorState message={t('loadError')} onRetry={() => void load()} retrying={loading} />}
          {emptyAll && (
            <Empty className="py-12" data-notes-empty>
              <EmptyHeader>
                <EmptyMedia variant="icon"><NotebookPen /></EmptyMedia>
                <EmptyTitle>{t('emptyTitle')}</EmptyTitle>
                <EmptyDescription>{t('emptyBody')}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" className="rounded-full" onClick={() => void createNote()} disabled={creating}><Plus className="size-3.5" aria-hidden />{t('newNote')}</Button>
              </EmptyContent>
            </Empty>
          )}
          {!error && list && notes.length === 0 && !emptyAll && (
            <p className="px-4 py-10 text-center text-[13px] text-ink-3" data-notes-nomatch>{emptyLine}</p>
          )}
          {!error && notes.length > 0 && (
            <ul className="py-1">
              {notes.map((n) => (
                <li key={n.id}>
                  <button
                    type="button"
                    onClick={() => select(n.id)}
                    aria-current={selectedId === n.id ? 'true' : undefined}
                    className={cn('block w-full px-4 py-2.5 text-left transition-colors hover:bg-hover', selectedId === n.id && 'bg-hover')}
                    data-note-row={n.id}
                  >
                    <span className="flex items-center gap-1.5">
                      {n.pinned && <Pin className="size-3 flex-shrink-0 text-ink-3" aria-label={t('pinnedBadge')} />}
                      <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">{n.title || t('untitled')}</span>
                    </span>
                    {n.excerpt && <span className="mt-0.5 line-clamp-2 block text-[12.5px] leading-snug text-ink-3">{n.excerpt}</span>}
                    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-ink-3">
                      <span>{t('edited', { when: fmt.relative(n.updatedAt) })}</span>
                      {n.createdVia === 'assistant' && <span>· {t('byDigby')}</span>}
                      {n.attachedChatCount > 0 && <span>· {t('inChats', { count: n.attachedChatCount })}</span>}
                      {n.folder && <span className="truncate">· {n.folder}</span>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* ── Editor pane ── */}
      <section className={cn('min-h-0 min-w-0 flex-1', selectedId ? 'flex' : 'hidden md:flex')}>
        {selectedId ? (
          <NoteEditor
            key={selectedId}
            noteId={selectedId}
            fresh={freshId === selectedId}
            folders={list?.folders ?? []}
            bodyMax={list?.limits.bodyMax ?? 100_000}
            onBack={() => select(null)}
            onSaved={onSaved}
            onDeleted={onDeleted}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-8 text-center text-[13px] text-ink-3">{t('selectPrompt')}</div>
        )}
      </section>
    </div>
  );
}
