'use client';

/**
 * Account → Skills → Built-in. Digby's BUILT-IN skill library (backend/
 * skills-library): ~30 skills every adult account has without installing
 * anything. Digby loads one only when a request matches it.
 *
 * Per skill: its kind, its one-line description, View (the instructions as
 * React text — never HTML), Hide / Show (a hidden skill is left out of this
 * owner's chats and coding sessions), and "Make it mine" (copies it into My
 * skills; the owner's copy then REPLACES the built-in one in every run, so
 * they can edit it freely). "Coding sessions only" marks a skill that needs a
 * workspace. States: loading, error with retry, switched off on this server,
 * the grouped list.
 *
 * Private addition (the built-in library ships with the ENG-20 port of the
 * public repo's 3a57e9c / PR #132). Every string comes from the `skills`
 * catalog (the `library*` keys); the category headings are the server's.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Copy, Eye, EyeOff, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useT } from '@/lib/i18n/client';
import {
  skillApiErrorMessage, skillLibraryApi, skillsApi,
  type LibrarySkill, type LibrarySkillSummary, type UserSkill,
} from '@/lib/api/skills';

const BTN_GHOST = 'inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-[11.5px] hover:bg-muted disabled:opacity-40';

function LibraryRow({ s, onChange, onCustomized }: {
  s: LibrarySkillSummary;
  onChange: (next: LibrarySkillSummary) => void;
  onCustomized?: (skill: UserSkill) => void;
}) {
  const t = useT('skills');
  const [busy, setBusy] = useState<'hide' | 'copy' | 'view' | null>(null);
  const [detail, setDetail] = useState<LibrarySkill | null>(null);
  const [showing, setShowing] = useState(false);

  const toggleHidden = async () => {
    setBusy('hide');
    try {
      const next = await skillLibraryApi.setHidden(s.name, !s.hidden);
      onChange(next);
      toast.message(next.hidden ? t('libraryHiddenToast', { name: s.name }) : t('libraryShownToast', { name: s.name }));
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('actionFailed')));
    } finally { setBusy(null); }
  };

  const loadDetail = async (): Promise<LibrarySkill | null> => {
    if (detail) return detail;
    try {
      const d = await skillLibraryApi.get(s.name);
      setDetail(d);
      return d;
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('libraryLoadSkillFailed')));
      return null;
    }
  };

  const toggleView = async () => {
    if (showing) { setShowing(false); return; }
    setBusy('view');
    const d = await loadDetail();
    setBusy(null);
    if (d) setShowing(true);
  };

  const makeMine = async () => {
    setBusy('copy');
    try {
      const d = await loadDetail();
      if (!d) return;
      const created = await skillsApi.create({ name: d.name, description: d.description, body: d.body });
      onChange({ ...s, customized: true });
      onCustomized?.(created);
      toast.success(t('libraryCopiedToast', { name: d.name }));
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('libraryCopyFailed')));
    } finally { setBusy(null); }
  };

  return (
    <li data-library-row={s.name} className={cn('rounded-lg border border-border px-3 py-2.5', s.hidden && 'opacity-60')}>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 truncate font-mono text-xs font-medium">{s.name}</code>
        {s.surface === 'coding' && <Badge variant="info" data-surface="coding">{t('libraryCodingOnly')}</Badge>}
        {s.hidden && <Badge variant="outline" data-hidden>{t('libraryHidden')}</Badge>}
        {s.customized && <Badge variant="success" data-customized>{t('libraryReplaced')}</Badge>}
        <span className="flex-1" />
        <button type="button" onClick={() => void toggleView()} disabled={busy === 'view'} className={BTN_GHOST} aria-expanded={showing} aria-label={showing ? t('libraryCloseAria', { name: s.name }) : t('libraryViewAria', { name: s.name })}>
          {busy === 'view' && <Loader2 className="size-3 animate-spin" aria-hidden="true" />} {showing ? t('libraryClose') : t('libraryView')}
        </button>
        {!s.customized && (
          <button type="button" onClick={() => void makeMine()} disabled={!!busy} className={BTN_GHOST} data-action="make-mine" aria-label={t('libraryMakeMineAria', { name: s.name })}>
            {busy === 'copy' ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />} {t('libraryMakeMine')}
          </button>
        )}
        <button type="button" onClick={() => void toggleHidden()} disabled={!!busy} className={BTN_GHOST} data-action={s.hidden ? 'show' : 'hide'} aria-label={s.hidden ? t('libraryShowAria', { name: s.name }) : t('libraryHideAria', { name: s.name })}>
          {busy === 'hide' ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : s.hidden ? <Eye className="size-3" aria-hidden="true" /> : <EyeOff className="size-3" aria-hidden="true" />}
          {s.hidden ? t('libraryShow') : t('libraryHide')}
        </button>
      </div>
      <p className="mt-1 break-words text-[11.5px] text-muted-foreground">{s.description}</p>
      {showing && detail && (
        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2.5 font-mono text-[12px] leading-relaxed" data-library-body>{detail.body}</pre>
      )}
    </li>
  );
}

export interface SkillLibraryBrowserProps {
  /** A built-in skill was copied into My skills (the parent refreshes that list). */
  onCustomized?: (skill: UserSkill) => void;
}

export function SkillLibraryBrowser({ onCustomized }: SkillLibraryBrowserProps) {
  const t = useT('skills');
  const [skills, setSkills] = useState<LibrarySkillSummary[] | null>(null);
  const [categories, setCategories] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    skillLibraryApi.list()
      .then((r) => { setSkills(r.skills); setCategories(r.categories); setEnabled(r.enabled); })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);

  if (loading && !skills) {
    return (
      <div className="flex items-center justify-center py-12 text-muted-foreground" role="status" aria-label={t('libraryLoading')}>
        <Loader2 className="size-5 animate-spin" aria-hidden="true" />
      </div>
    );
  }
  if (loadError && !skills) return <LoadErrorState message={t('libraryLoadError')} onRetry={load} retrying={loading} className="py-6" />;

  const list = skills ?? [];
  const change = (next: LibrarySkillSummary) => setSkills((cur) => (cur ?? []).map((x) => (x.name === next.name ? { ...x, ...next } : x)));
  const kinds = [...categories, ...[...new Set(list.map((s) => s.category))].filter((c) => !categories.includes(c))];
  const hiddenCount = list.filter((s) => s.hidden).length;

  return (
    <div className="space-y-4" data-skill-library>
      <p className="text-xs text-muted-foreground">
        {t.rich('libraryIntro', { makeItMine: <span className="font-medium text-foreground">{t('libraryMakeMine')}</span> })}
      </p>
      {!enabled && (
        <p role="status" className="rounded-md bg-warn/10 px-2.5 py-1.5 text-[11.5px] text-warn-ink" data-library-off>
          {t('libraryOff')}
        </p>
      )}
      {list.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-library-empty>{t('libraryEmpty')}</p>
      ) : (
        <>
          <p className="text-[11.5px] tabular-nums text-muted-foreground">
            {t('libraryCount', { count: list.length })}{hiddenCount ? ` · ${t('libraryHiddenCount', { count: hiddenCount })}` : ''}
          </p>
          {kinds.map((kind) => {
            const rows = list.filter((s) => s.category === kind);
            if (!rows.length) return null;
            return (
              <section key={kind} aria-label={kind} data-library-kind={kind}>
                <p className="mb-1.5 text-xs font-medium">{kind}</p>
                <ul className="space-y-1.5">
                  {rows.map((s) => <LibraryRow key={s.name} s={s} onChange={change} onCustomized={onCustomized} />)}
                </ul>
              </section>
            );
          })}
        </>
      )}
    </div>
  );
}
