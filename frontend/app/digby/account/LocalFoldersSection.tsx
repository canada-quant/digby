'use client';

/**
 * G19 Cowork Mode — "Allowed local folders" card (Account → Developer).
 *
 * Lets an adult account manage the strict per-user allowlist of local folders
 * their paired Mac or Windows desktop agent may read, search, or (with explicit
 * confirmation) write. Default allowlist is empty.
 *
 * Uses only Phase-3 semantic Tailwind tokens and monochrome Folder icons
 * (no folder emojis). All user-visible strings ride `lib/i18n/catalogs/{en-CA,fr-CA}/account.ts`.
 */

import { useCallback, useEffect, useState } from 'react';
import { Folder, Loader2, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { LoadErrorState } from '@/components/ui/load-error-state';
import {
  DEFAULT_LOCAL_FOLDERS_LIMITS,
  localFoldersApi,
  validateLocalFolderPathClient,
  type AllowedLocalFolder,
  type LocalFolderAccessMode,
  type LocalFolderClientValidationCode,
  type LocalFoldersLimits,
} from '@/lib/api/local-folders';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';

const VALIDATION_KEY: Record<LocalFolderClientValidationCode, MessageKey<'account'>> = {
  empty: 'localFoldersErrEmpty',
  relative: 'localFoldersErrRelative',
  traversal: 'localFoldersErrTraversal',
  forbidden_root: 'localFoldersErrForbiddenRoot',
  sensitive_path: 'localFoldersErrSensitive',
};

export function LocalFoldersSection() {
  const t = useT('account');
  const [folders, setFolders] = useState<AllowedLocalFolder[]>([]);
  const [limits, setLimits] = useState<LocalFoldersLimits>(DEFAULT_LOCAL_FOLDERS_LIMITS);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const [folderPath, setFolderPath] = useState('');
  const [label, setLabel] = useState('');
  const [mode, setMode] = useState<LocalFolderAccessMode>('read_only');
  const [submitting, setSubmitting] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const loadFolders = useCallback(() => {
    setLoading(true);
    localFoldersApi
      .list()
      .then((res) => {
        setFolders(res.folders);
        setLimits(res.limits);
        setLoadError(false);
      })
      .catch(() => {
        setLoadError(true);
      })
      .finally(() => {
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    loadFolders();
  }, [loadFolders]);

  const atLimit = folders.length >= limits.maxAllowedFolders;

  const handlePathChange = (next: string) => {
    setFolderPath(next);
    if (!next.trim()) {
      setValidationError(null);
      return;
    }
    const check = validateLocalFolderPathClient(next);
    setValidationError(check.ok ? null : t(VALIDATION_KEY[check.code]));
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (atLimit) {
      setValidationError(t('localFoldersLimitReached', { max: limits.maxAllowedFolders }));
      return;
    }
    const check = validateLocalFolderPathClient(folderPath);
    if (!check.ok) {
      setValidationError(t(VALIDATION_KEY[check.code]));
      return;
    }
    setSubmitting(true);
    setValidationError(null);
    try {
      const added = await localFoldersApi.add({
        path: folderPath.trim(),
        ...(label.trim() ? { label: label.trim() } : {}),
        mode,
      });
      setFolders((prev) => [...prev, added]);
      setFolderPath('');
      setLabel('');
      setMode('read_only');
      toast.success(t('localFoldersAddedToast', { path: added.path }));
    } catch (err: any) {
      const msg = err?.response?.data?.error || t('localFoldersAddFailed');
      setValidationError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemove = async (folder: AllowedLocalFolder) => {
    setRemovingId(folder.id);
    try {
      await localFoldersApi.remove(folder.id);
      setFolders((prev) => prev.filter((f) => f.id !== folder.id));
      toast.message(t('localFoldersRemovedToast', { path: folder.path }));
    } catch (err: any) {
      toast.error(err?.response?.data?.error || t('localFoldersRemoveFailed'));
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <section
      className="rounded-xl border border-border p-3 space-y-3"
      data-testid="local-folders-section"
    >
      <div className="flex items-center gap-2">
        <Folder className="size-4 text-brand-accent shrink-0" />
        <h3 className="text-sm font-semibold">{t('localFoldersTitle')}</h3>
        <span className="flex-1" />
        <Badge variant="outline" className="text-[11px] font-mono text-muted-foreground">
          {t('localFoldersCount', { count: folders.length, max: limits.maxAllowedFolders })}
        </Badge>
      </div>

      <p className="text-xs text-muted-foreground">
        {t('localFoldersDescription')}
      </p>

      {loading ? (
        <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          <span>{t('localFoldersLoading')}</span>
        </div>
      ) : loadError && folders.length === 0 ? (
        <LoadErrorState message={t('localFoldersLoadError')} onRetry={loadFolders} className="py-4" />
      ) : folders.length === 0 ? (
        <p className="text-xs text-muted-foreground rounded-lg border border-dashed border-border px-3 py-2.5">
          {t('localFoldersEmpty')}
        </p>
      ) : (
        <div className="space-y-1.5" data-testid="local-folders-list">
          {folders.map((folder) => (
            <div
              key={folder.id}
              className="flex items-center gap-2 rounded-lg border border-border px-2.5 py-2"
              data-testid="local-folder-row"
            >
              <Folder className="size-3.5 text-muted-foreground shrink-0" />
              <div className="flex-1 min-w-0">
                {folder.label && (
                  <div className="text-xs font-medium truncate">{folder.label}</div>
                )}
                <code className="block text-[11px] font-mono text-muted-foreground truncate">
                  {folder.path}
                </code>
              </div>
              <Badge
                variant={folder.mode === 'read_write' ? 'warning' : 'secondary'}
                className="text-[10px] shrink-0"
              >
                {folder.mode === 'read_write'
                  ? t('localFoldersModeReadWrite')
                  : t('localFoldersModeReadOnly')}
              </Badge>
              <button
                type="button"
                onClick={() => handleRemove(folder)}
                disabled={removingId === folder.id}
                aria-label={t('localFoldersRemoveAria', { path: folder.path })}
                className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-destructive shrink-0 disabled:opacity-40"
              >
                {removingId === folder.id ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Trash2 className="size-3.5" />
                )}
              </button>
            </div>
          ))}
        </div>
      )}

      <form onSubmit={handleAdd} className="space-y-2.5 pt-1">
        <div className="space-y-1.5">
          <label className="block text-[11px] font-medium text-muted-foreground" htmlFor="local-folder-path-input">
            {t('localFoldersPathLabel')}
          </label>
          <input
            id="local-folder-path-input"
            type="text"
            value={folderPath}
            onChange={(e) => handlePathChange(e.target.value)}
            placeholder={t('localFoldersPathPlaceholder')}
            maxLength={4096}
            disabled={submitting || atLimit}
            className="w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 text-xs font-mono outline-none focus:border-brand-ring disabled:opacity-50"
          />
          {validationError && (
            <p className="text-[11px] text-destructive" role="alert" data-testid="local-folder-error">
              {validationError}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={t('localFoldersLabelPlaceholder')}
            maxLength={80}
            disabled={submitting || atLimit}
            aria-label={t('localFoldersLabelPlaceholder')}
            className="flex-1 min-w-[160px] rounded-md border border-border bg-transparent px-2.5 py-1.5 text-xs outline-none focus:border-brand-ring disabled:opacity-50"
          />
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as LocalFolderAccessMode)}
            disabled={submitting || atLimit}
            aria-label={t('localFoldersModeLabel')}
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs outline-none focus:border-brand-ring disabled:opacity-50"
          >
            <option value="read_only">{t('localFoldersModeReadOnly')}</option>
            <option value="read_write">{t('localFoldersModeReadWrite')}</option>
          </select>
          <button
            type="submit"
            disabled={submitting || atLimit || !folderPath.trim() || !!validationError}
            className="flex items-center gap-1.5 text-xs bg-brand text-brand-foreground rounded-md px-3 py-1.5 disabled:opacity-40"
          >
            {submitting ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
            <span>{submitting ? t('localFoldersAdding') : t('localFoldersAddButton')}</span>
          </button>
        </div>
      </form>

      <details className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs">
        <summary className="flex items-center gap-1.5 cursor-pointer font-medium text-muted-foreground select-none">
          <ShieldCheck className="size-3.5 text-brand-accent shrink-0" />
          <span>{t('localFoldersSafetySummary')}</span>
        </summary>
        <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
          {t('localFoldersSafetyDetail')}
        </p>
      </details>
    </section>
  );
}
