'use client';

/**
 * Notes (CHAT-15) — a note's revision history: every version (who made it —
 * you, Digby, a restore — and when), what changed in it (a line diff against
 * the version before), and Restore. A restore is itself a new version, so it
 * can be undone the same way. A side panel from md up; full screen on a phone.
 */

import { useCallback, useEffect, useState } from 'react';
import { Bot, RotateCcw, X } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useFormat, useT } from '@/lib/i18n/client';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { notesApi, noteErrorMessage, type NoteDetail, type NoteRevisionDetail, type NoteRevisionSummary } from '@/lib/api/notes';
import { collapseDiff, diffStats, lineDiff } from '@/lib/notes/line-diff';

export function NoteHistory({ noteId, currentVersion, onClose, onRestored }: {
  noteId: string;
  currentVersion: number;
  onClose: () => void;
  onRestored: (note: NoteDetail) => void;
}) {
  const t = useT('notes');
  const fmt = useFormat();
  const [revisions, setRevisions] = useState<NoteRevisionSummary[] | null>(null);
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<NoteRevisionDetail | null>(null);
  const [restoring, setRestoring] = useState(false);

  const load = useCallback(async () => {
    setError(false);
    try {
      const r = await notesApi.revisions(noteId);
      setRevisions(r.revisions);
      setSelected((s) => s ?? r.revisions[0]?.id ?? null);
    } catch {
      setError(true);
    }
  }, [noteId]);

  // Re-read when the note moves on (an autosave, a restore).
  useEffect(() => { void load(); }, [load, currentVersion]);

  useEffect(() => {
    if (!selected) { setDetail(null); return; }
    let live = true;
    notesApi.revision(noteId, selected).then((d) => { if (live) setDetail(d); }).catch(() => { if (live) setDetail(null); });
    return () => { live = false; };
  }, [noteId, selected]);

  const restore = async () => {
    if (!detail) return;
    setRestoring(true);
    try {
      const n = await notesApi.restore(noteId, detail.id, currentVersion);
      toast.success(t('restored', { version: detail.version }));
      onRestored(n);
    } catch (err) {
      toast.error(noteErrorMessage(err) ?? t('actionFailed'));
    } finally {
      setRestoring(false);
    }
  };

  const sourceLabel = (s: string) => (s === 'assistant' ? t('sourceAssistant') : s === 'restore' ? t('sourceRestore') : s === 'create' ? t('sourceCreate') : t('sourceUser'));
  const lines = detail ? lineDiff(detail.previous?.body ?? '', detail.body) : [];
  const stats = diffStats(lines);
  const rows = detail?.previous ? collapseDiff(lines) : [];

  return (
    <aside
      aria-label={t('historyAria')}
      className="fixed inset-0 z-40 flex flex-col bg-background md:static md:z-auto md:w-96 md:flex-shrink-0 md:border-l md:border-line"
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
      data-note-history
    >
      <div className="flex h-12 flex-shrink-0 items-center justify-between border-b border-line px-3">
        <h2 className="text-[13.5px] font-semibold text-ink">{t('history')}</h2>
        <button type="button" onClick={onClose} className="flex size-8 items-center justify-center rounded-lg text-ink-3 hover:bg-hover hover:text-ink" aria-label={t('closeHistory')}>
          <X className="size-4" />
        </button>
      </div>
      {error && <LoadErrorState message={t('historyLoadError')} onRetry={() => void load()} />}
      {!error && revisions === null && <div className="flex flex-1 items-center justify-center"><Spinner className="size-5 text-ink-3" /></div>}
      {!error && revisions !== null && revisions.length <= 1 && revisions.every((r) => r.version === currentVersion) && (
        <p className="px-4 py-3 text-[12.5px] text-ink-3">{t('historyEmpty')}</p>
      )}
      {!error && revisions !== null && revisions.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col">
          <ul className="max-h-[40%] flex-shrink-0 overflow-y-auto border-b border-line py-1">
            {revisions.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => setSelected(r.id)}
                  aria-current={selected === r.id ? 'true' : undefined}
                  className={cn('flex w-full items-start gap-2 px-4 py-2 text-left hover:bg-hover', selected === r.id && 'bg-hover')}
                  data-revision={r.version}
                >
                  {r.source === 'assistant' && <Bot className="mt-0.5 size-3.5 flex-shrink-0 text-ink-3" aria-hidden />}
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-[12.5px] text-ink">
                      <span className="font-medium">{sourceLabel(r.source)}</span>
                      <span className="text-ink-3">· {t('versionLabel', { version: r.version })}</span>
                      {r.version === currentVersion && <span className="rounded-full bg-ink px-1.5 text-[10.5px] text-background">{t('currentVersion')}</span>}
                    </span>
                    <span className="block text-[11.5px] text-ink-3">{fmt.relative(r.createdAt)}{r.source === 'assistant' && r.summary ? ` · ${r.summary}` : ''}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {detail && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex flex-wrap items-center gap-2 px-4 py-2 text-[11.5px] text-ink-3">
                {detail.previous ? (
                  <>
                    <span className="text-success">{t('linesAdded', { count: stats.added })}</span>
                    <span className="text-destructive">{t('linesRemoved', { count: stats.removed })}</span>
                  </>
                ) : <span>{t('firstVersion')}</span>}
                <div className="flex-1" />
                <Button size="sm" variant="outline" className="h-7 rounded-full text-[12px]" disabled={restoring || detail.version === currentVersion} onClick={() => void restore()} data-revision-restore>
                  <RotateCcw className="size-3" aria-hidden />{t('restore')}
                </Button>
              </div>
              {detail.previous && detail.previous.title !== detail.title && (
                <p className="px-4 pb-1 text-[12px] text-ink-2">{t('titleChanged', { from: detail.previous.title, to: detail.title })}</p>
              )}
              <pre className="min-h-0 flex-1 overflow-auto border-t border-line bg-bg-2 px-4 py-2 font-mono text-[12px] leading-relaxed" data-revision-diff>
                {!detail.previous && detail.body}
                {detail.previous && stats.added + stats.removed === 0 && <span className="text-ink-3">{t('noTextChange')}</span>}
                {detail.previous && rows.map((row, i) => (
                  row.type === 'gap'
                    ? <div key={i} className="py-0.5 text-ink-3">… {t('unchangedLines', { count: row.count })}</div>
                    : (
                      <div
                        key={i}
                        className={cn('whitespace-pre-wrap break-words', row.type === 'add' && 'bg-success-soft text-success', row.type === 'del' && 'bg-destructive/10 text-destructive line-through decoration-destructive/40', row.type === 'same' && 'text-ink-2')}
                      >
                        {row.type === 'add' ? '+ ' : row.type === 'del' ? '− ' : '  '}{row.text}
                      </div>
                    )
                ))}
              </pre>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
