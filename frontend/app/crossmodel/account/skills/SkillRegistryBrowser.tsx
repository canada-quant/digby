'use client';

/**
 * Account → Skills → Registry (ENG-20). The skills this Digby's admins
 * published to the signed registry: browse, install (pinned to a version),
 * update when a newer signed version exists, uninstall.
 *
 * Each item shows its signature status and scan badge. An install whose
 * version no longer verifies (tampered, an untrusted key), was revoked or is
 * blocked shows that state plainly — the agent refuses to load it. The
 * instructions preview is React text, never HTML. States: loading, error with
 * retry, empty, the list.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { ArrowUpCircle, BadgeCheck, Loader2, ShieldX, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';
import {
  skillApiErrorMessage, skillRegistryApi,
  type RegistrySkillDetail, type RegistrySkillItem, type VersionState,
} from '@/lib/api/skills';
import { ScanBadge, ScanFindings } from './SkillScan';

const BTN_PRIMARY = 'inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs text-brand-foreground disabled:opacity-40';
const BTN_GHOST = 'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-40';

type RefusedState = Exclude<VersionState, 'ok'>;
const STATE_LABEL: Record<RefusedState, MessageKey<'skills'>> = {
  tampered: 'state_tampered', untrusted_key: 'state_untrusted_key', malformed: 'state_malformed', revoked: 'state_revoked', blocked: 'state_blocked',
};
const STATE_MSG: Record<RefusedState, MessageKey<'skills'>> = {
  tampered: 'stateMsg_tampered', untrusted_key: 'stateMsg_untrusted_key', malformed: 'stateMsg_malformed', revoked: 'stateMsg_revoked', blocked: 'stateMsg_blocked',
};

/** Signature / load state of a version, as a badge. */
export function SignatureBadge({ state }: { state: VersionState }) {
  const t = useT('skills');
  if (state === 'ok') return <Badge variant="success" data-signature="verified"><BadgeCheck aria-hidden="true" /> {t('sigVerified')}</Badge>;
  return <Badge variant="destructive" data-signature={state}><ShieldX aria-hidden="true" /> {t(STATE_LABEL[state])}</Badge>;
}

function RegistryRow({ item, onChanged }: { item: RegistrySkillItem; onChanged: (next: RegistrySkillItem | null, removedId?: string) => void }) {
  const t = useT('skills');
  const [busy, setBusy] = useState<'install' | 'update' | 'uninstall' | null>(null);
  const [detail, setDetail] = useState<RegistrySkillDetail | null>(null);
  const [showing, setShowing] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const installed = item.installed;
  const refused = installed && installed.state !== 'ok' ? (installed.state as RefusedState) : null;

  const act = async (kind: 'install' | 'update' | 'uninstall') => {
    setBusy(kind);
    try {
      if (kind === 'uninstall') {
        await skillRegistryApi.uninstall(item.id);
        toast.message(t('uninstalledToast', { name: item.name }));
        onChanged(item.latest ? { ...item, installed: null } : null, item.latest ? undefined : item.id);
      } else {
        const next = kind === 'install' ? await skillRegistryApi.install(item.id) : await skillRegistryApi.update(item.id);
        const version = next.installed?.version ?? '';
        toast.success(kind === 'install' ? t('installedToast', { name: item.name, version }) : t('updatedToast', { name: item.name, version }));
        onChanged(next);
      }
    } catch (err) {
      toast.error(skillApiErrorMessage(err, t('actionFailed')));
    } finally {
      setBusy(null);
    }
  };

  const toggleInstructions = async () => {
    if (showing) { setShowing(false); return; }
    if (!detail) {
      setLoadingDetail(true);
      try { setDetail(await skillRegistryApi.get(item.id)); } catch (err) { toast.error(skillApiErrorMessage(err, t('actionFailed'))); setLoadingDetail(false); return; }
      setLoadingDetail(false);
    }
    setShowing(true);
  };

  const latest = item.latest;
  return (
    <li data-registry-row={item.name} className="rounded-lg border border-border px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 truncate font-mono text-xs font-medium">{item.name}</code>
        <SignatureBadge state={refused ?? (latest ? 'ok' : (installed?.state ?? 'ok'))} />
        {latest && <ScanBadge scan={latest.scan} />}
        <span className="flex-1" />
        {!installed && latest && (
          <button type="button" onClick={() => void act('install')} disabled={!!busy} className={BTN_PRIMARY} data-action="install">
            {busy === 'install' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('install')}
          </button>
        )}
        {installed?.updateAvailable && (
          <button type="button" onClick={() => void act('update')} disabled={!!busy} className={BTN_PRIMARY} data-action="update">
            {busy === 'update' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <ArrowUpCircle className="size-3.5" aria-hidden="true" />}
            {t('updateTo', { version: installed.updateAvailable.version })}
          </button>
        )}
        {installed && (
          <button type="button" onClick={() => void act('uninstall')} disabled={!!busy} className={cn(BTN_GHOST, 'hover:text-destructive')} data-action="uninstall">
            {busy === 'uninstall' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Trash2 className="size-3.5" aria-hidden="true" />} {t('uninstall')}
          </button>
        )}
      </div>
      <p className="mt-1 line-clamp-2 break-words text-[11.5px] text-muted-foreground">{item.description}</p>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-muted-foreground">
        {latest && <span>{t('versionBy', { version: latest.version, author: latest.author })}</span>}
        {latest?.importedFrom && <span>{t('importedFrom', { issuer: latest.importedFrom })}</span>}
        {installed && !refused && <span data-installed-version>{t('pinnedNote', { version: installed.version })}</span>}
      </div>
      {refused && (
        <p role="status" data-refused={refused} className="mt-1.5 rounded-md bg-destructive/10 px-2.5 py-1.5 text-[11.5px] text-destructive">
          {t('installedVersion', { version: installed!.version })} — {t(STATE_MSG[refused])}
        </p>
      )}
      {latest && (
        <button type="button" onClick={() => void toggleInstructions()} className="mt-1.5 inline-flex items-center gap-1 text-[11.5px] text-brand-accent hover:underline" aria-expanded={showing}>
          {loadingDetail && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
          {showing ? t('hideInstructions') : t('viewInstructions')}
        </button>
      )}
      {showing && detail && (
        <div className="mt-2 space-y-2">
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2.5 font-mono text-[12px] leading-relaxed">{detail.body}</pre>
          <ScanFindings scan={detail.scan} />
        </div>
      )}
    </li>
  );
}

export function SkillRegistryBrowser() {
  const t = useT('skills');
  const [items, setItems] = useState<RegistrySkillItem[] | null>(null);
  const [limit, setLimit] = useState(50);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    skillRegistryApi.list()
      .then((r) => { setItems(r.skills); setLimit(r.limit); })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);

  if (loading && !items) {
    return (
      <div className="flex items-center justify-center py-12 text-muted-foreground" role="status" aria-label={t('registryLoading')}>
        <Loader2 className="size-5 animate-spin" aria-hidden="true" />
      </div>
    );
  }
  if (loadError && !items) return <LoadErrorState message={t('registryLoadError')} onRetry={load} retrying={loading} className="py-6" />;

  const list = items ?? [];
  const installedCount = list.filter((i) => i.installed).length;
  const changed = (next: RegistrySkillItem | null, removedId?: string) => {
    setItems((cur) => {
      const xs = cur ?? [];
      if (removedId) return xs.filter((x) => x.id !== removedId);
      return next ? xs.map((x) => (x.id === next.id ? next : x)) : xs;
    });
  };

  return (
    <div className="space-y-4" data-skill-registry>
      <p className="text-xs text-muted-foreground">{t('registryIntro')}</p>
      {list.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-registry-empty>{t('registryEmpty')}</p>
      ) : (
        <>
          <p className="text-[11.5px] tabular-nums text-muted-foreground">{t('installedCount', { count: installedCount, limit })}</p>
          <ul className="space-y-1.5" aria-label={t('sectionRegistry')}>
            {list.map((item) => <RegistryRow key={item.id} item={item} onChanged={changed} />)}
          </ul>
        </>
      )}
    </div>
  );
}
