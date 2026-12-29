'use client';

/**
 * Account → Skills → Discover (Public Skills Hub & URL Import).
 *
 * Lets users browse and 1-click install vetted open-standard SKILL.md entries
 * (offline-ready curated catalog + optional live public GitHub search) OR paste
 * any allowlisted HTTPS SKILL.md URL (`agentskills.io`, `github.com`,
 * `raw.githubusercontent.com`) to inspect its security scan (`scanSkill`) BEFORE
 * installing into My skills.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Check, Download, ExternalLink, Globe, Loader2, Search, ShieldCheck } from 'lucide-react';
import { cn } from '@/lib/utils';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useT } from '@/lib/i18n/client';
import {
  scanErrorOf,
  skillApiErrorMessage,
  skillHubApi,
  skillsApi,
  type SkillHubCategory,
  type SkillHubEntry,
  type SkillUrlPreviewResult,
  type UserSkill,
} from '@/lib/api/skills';
import { ScanBadge, ScanFindings } from './SkillScan';

const INPUT =
  'w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-brand-ring';
const BTN_PRIMARY =
  'inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs text-brand-foreground disabled:opacity-40';
const BTN_GHOST =
  'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-40';

export function SkillHubBrowser({
  ownedNames,
  atCap,
  onInstalled,
}: {
  ownedNames: ReadonlySet<string>;
  atCap: boolean;
  onInstalled: (skill: UserSkill) => void;
}) {
  const t = useT('skills');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string>('all');
  const [liveGitHub, setLiveGitHub] = useState(false);
  const [items, setItems] = useState<SkillHubEntry[]>([]);
  const [categories, setCategories] = useState<readonly SkillHubCategory[]>([]);
  const [liveStatus, setLiveStatus] = useState<'skipped' | 'ok' | 'unavailable'>('skipped');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);

  // Direct URL preview + install state
  const [urlInput, setUrlInput] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<SkillUrlPreviewResult | null>(null);
  const [installingPreview, setInstallingPreview] = useState(false);

  const loadHub = useCallback((q: string, cat: string, live: boolean) => {
    setLoading(true);
    setLoadError(false);
    skillHubApi
      .search({ q: q.trim() || undefined, category: cat === 'all' ? undefined : cat, live })
      .then((res) => {
        setItems(Array.isArray(res?.items) ? res.items : []);
        setCategories(Array.isArray(res?.categories) ? res.categories : []);
        setLiveStatus(res?.liveStatus ?? 'skipped');
      })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    loadHub('', 'all', false);
  }, [loadHub]);

  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    loadHub(query, category, liveGitHub);
  };

  const selectCategory = (next: string) => {
    setCategory(next);
    loadHub(query, next, liveGitHub);
  };

  const previewUrl = async (targetUrl: string) => {
    const trimmed = targetUrl.trim();
    if (!trimmed) {
      setPreviewError(t('hubUrlRequired'));
      return;
    }
    setPreviewing(true);
    setPreviewError(null);
    setPreview(null);
    try {
      const res = await skillHubApi.previewUrl(trimmed);
      setPreview(res);
    } catch (err) {
      const blocked = scanErrorOf(err);
      setPreviewError(blocked ? blocked.message : skillApiErrorMessage(err, t('hubPreviewFailed')));
    } finally {
      setPreviewing(false);
    }
  };

  const installPreview = async () => {
    if (!preview) return;
    setInstallingPreview(true);
    setPreviewError(null);
    try {
      const saved = await skillsApi.importFromUrl(preview.sourceUrl);
      onInstalled(saved);
      setPreview(null);
      setUrlInput('');
      toast.success(t('hubInstalledToast', { name: saved.name }));
    } catch (err) {
      const blocked = scanErrorOf(err);
      setPreviewError(blocked ? blocked.message : skillApiErrorMessage(err, t('hubInstallFailed')));
    } finally {
      setInstallingPreview(false);
    }
  };

  const installEntry = async (entry: SkillHubEntry) => {
    if (entry.source === 'github' && entry.url) {
      setUrlInput(entry.url);
      await previewUrl(entry.url);
      return;
    }
    if (!entry.body) return;
    setInstallingId(entry.id);
    try {
      const saved = await skillsApi.create({
        name: entry.name,
        description: entry.description,
        body: entry.body,
      });
      onInstalled(saved);
      toast.success(t('hubInstalledToast', { name: saved.name }));
    } catch (err) {
      const blocked = scanErrorOf(err);
      toast.error(blocked ? blocked.message : skillApiErrorMessage(err, t('hubInstallFailed')));
    } finally {
      setInstallingId(null);
    }
  };

  return (
    <div className="space-y-4" data-skill-hub>
      <p className="text-xs leading-relaxed text-muted-foreground">{t('hubIntro')}</p>

      {/* Direct SKILL.md URL import with pre-install security scan */}
      <form
        data-hub-url-form
        onSubmit={(e) => {
          e.preventDefault();
          void previewUrl(urlInput);
        }}
        className="space-y-2.5 rounded-xl border border-border bg-muted/20 p-3"
      >
        <div className="flex items-center gap-2">
          <Globe className="size-3.5 text-brand-accent" aria-hidden="true" />
          <span className="text-xs font-semibold text-foreground">{t('hubUrlHeading')}</span>
        </div>
        <p className="text-[11.5px] text-muted-foreground">{t('hubUrlHelp')}</p>
        <div className="flex flex-wrap gap-2">
          <input
            type="url"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder={t('hubUrlPlaceholder')}
            aria-label={t('hubUrlAria')}
            className={cn(INPUT, 'min-w-0 flex-1 font-mono text-xs')}
          />
          <button type="submit" disabled={previewing} className={BTN_GHOST}>
            {previewing ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <ShieldCheck className="size-3.5" aria-hidden="true" />
            )}
            {t('hubPreviewBtn')}
          </button>
        </div>
        {previewError && (
          <p role="alert" className="text-xs text-destructive">
            {previewError}
          </p>
        )}
        {preview && (
          <div data-hub-preview className="space-y-2.5 rounded-lg border border-border bg-background p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs font-semibold text-foreground">{preview.name}</span>
              <ScanBadge scan={preview.scan} />
              <span className="flex-1" />
              <button
                type="button"
                data-hub-install-preview
                disabled={installingPreview || preview.scan.verdict === 'block' || atCap || ownedNames.has(preview.name)}
                onClick={() => void installPreview()}
                className={BTN_PRIMARY}
              >
                {installingPreview ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="size-3.5" aria-hidden="true" />
                )}
                {ownedNames.has(preview.name) ? t('hubInstalledBadge') : t('hubInstallBtn')}
              </button>
            </div>
            <p className="text-xs text-muted-foreground">{preview.description}</p>
            {preview.scan.findings.length > 0 && <ScanFindings scan={preview.scan} />}
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/80 bg-muted/20 p-2 font-mono text-[11px] leading-relaxed text-foreground">
              {preview.body.slice(0, 2000)}
            </pre>
          </div>
        )}
      </form>

      {/* Catalog search & category filters */}
      <form onSubmit={submitSearch} className="space-y-2.5" data-hub-search-form>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('hubSearchPlaceholder')}
              aria-label={t('hubSearchAria')}
              className={cn(INPUT, 'pl-8 text-xs')}
            />
          </div>
          <button type="submit" disabled={loading} className={BTN_GHOST}>
            {loading && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
            {t('hubSearchBtn')}
          </button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('hubCategoriesAria')}>
            <button
              type="button"
              onClick={() => selectCategory('all')}
              className={cn(
                'rounded-full border px-2.5 py-0.5 text-[11px] transition-colors',
                category === 'all'
                  ? 'border-brand-ring bg-muted font-medium text-foreground'
                  : 'border-border text-muted-foreground hover:bg-muted/50',
              )}
            >
              {t('hubCategoryAll')}
            </button>
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => selectCategory(cat)}
                className={cn(
                  'rounded-full border px-2.5 py-0.5 text-[11px] transition-colors',
                  category === cat
                    ? 'border-brand-ring bg-muted font-medium text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted/50',
                )}
              >
                {cat}
              </button>
            ))}
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-muted-foreground">
            <input
              type="checkbox"
              checked={liveGitHub}
              onChange={(e) => {
                const next = e.target.checked;
                setLiveGitHub(next);
                if (query.trim().length >= 2) loadHub(query, category, next);
              }}
              className="accent-brand-accent"
            />
            {t('hubLiveGithubToggle')}
          </label>
        </div>
        {liveStatus === 'unavailable' && (
          <p className="text-[11px] text-muted-foreground">{t('hubLiveUnavailable')}</p>
        )}
      </form>

      {/* Results list */}
      {loading && items.length === 0 ? (
        <div className="flex items-center justify-center py-8 text-muted-foreground" role="status" aria-label={t('hubLoading')}>
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        </div>
      ) : loadError && items.length === 0 ? (
        <LoadErrorState message={t('hubLoadError')} onRetry={() => loadHub(query, category, liveGitHub)} retrying={loading} />
      ) : items.length === 0 ? (
        <p data-hub-empty className="text-xs text-muted-foreground">{t('hubEmpty')}</p>
      ) : (
        <ul className="space-y-2" data-hub-list>
          {items.map((item) => {
            const installed = ownedNames.has(item.name);
            const busy = installingId === item.id;
            return (
              <li
                key={item.id}
                data-hub-row={item.name}
                className="rounded-xl border border-border px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-foreground">{item.name}</span>
                  <span className="rounded-full border border-border px-2 py-0.5 text-[10.5px] text-muted-foreground">
                    {item.category}
                  </span>
                  {item.source === 'github' && (
                    <span className="rounded-full border border-border px-2 py-0.5 text-[10.5px] text-muted-foreground">
                      {t('hubSourceGithub')}
                    </span>
                  )}
                  <span className="flex-1" />
                  {installed ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-success-border bg-success-soft px-2 py-0.5 text-[10.5px] font-medium text-success">
                      <Check className="size-3" aria-hidden="true" />
                      {t('hubInstalledBadge')}
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-hub-install={item.name}
                      disabled={busy || (item.source === 'curated' && atCap)}
                      onClick={() => void installEntry(item)}
                      className={item.source === 'github' ? BTN_GHOST : BTN_PRIMARY}
                    >
                      {busy ? (
                        <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                      ) : item.source === 'github' ? (
                        <ExternalLink className="size-3" aria-hidden="true" />
                      ) : (
                        <Download className="size-3" aria-hidden="true" />
                      )}
                      {item.source === 'github' ? t('hubPreviewBtn') : t('hubInstallBtn')}
                    </button>
                  )}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{item.description}</p>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
