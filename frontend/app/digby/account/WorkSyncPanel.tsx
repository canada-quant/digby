'use client';

/**
 * Account → Integrations → "Sync my files" (roadmap AGT-8, docs/WORK_SYNC.md),
 * one per provider: under the Microsoft 365 card and under the Google
 * accounts.
 *
 * A switch turns the personal source on or off; with it on, the status line
 * (syncing / up to date / paused / waiting for permission / stopped and why),
 * the last sync, the counts, and Pause · Sync again · Turn off. Turning it on
 * when the connection lacks a read scope opens a dialog that lists EXACTLY the
 * scopes and why, and only "Continue" sends the browser to the provider —
 * incremental consent, never silent. Turning it off deletes Digby's copy
 * (confirmed first). Hidden entirely in air-gap mode and when the provider is
 * not connected.
 *
 * WorkSyncView is presentational (props in, callbacks out — the tests render
 * it to static markup); WorkSyncPanel owns the fetch and the round-trips.
 * Every string comes from the `workSync` catalog (useT).
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { AlertCircle, CheckCircle2, FolderSync, Loader2, PauseCircle, PlayCircle, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { cn } from '@/lib/utils';
import { useFormat, useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';
import { workSyncApi, workSyncConsentUrl, type PersonalStatus, type ScopeNeed, type WorkSource, type WorkSyncProvider } from '@/lib/api/work-sync';

type Key = MessageKey<'workSync'>;
const PROVIDER_NAME: Record<WorkSyncProvider, string> = {
  microsoft: 'Microsoft',
  google: 'Google',
  jira: 'Jira',
  confluence: 'Confluence',
  notion: 'Notion',
  linear: 'Linear',
};

/** The status line's key for a source. */
export function sourceStateKey(s: WorkSource): Key {
  if (s.status === 'paused') return 'state_paused';
  if (s.status === 'needs_consent') return 'state_needsConsent';
  if (s.status === 'error') return 'state_error';
  if (s.phase === 'crawl') return 'state_syncing';
  return 'state_upToDate';
}

/** The error copy key for a source's last error code (null = no error line). */
export function errorKey(s: WorkSource): Key | null {
  if (!s.lastError || s.status === 'needs_consent') return null;
  return `error_${s.lastError}` as Key;
}

export interface WorkSyncViewProps {
  provider: WorkSyncProvider;
  source: WorkSource | null;
  missingScopes: ScopeNeed[];
  /** Google: the connected accounts' labels (a picker shows when there are several). */
  accounts?: Array<{ label: string; email: string | null }>;
  selectedLabel?: string | null;
  onSelectLabel?: (label: string) => void;
  pending?: boolean;
  onToggle?: (on: boolean) => void;
  onPause?: (paused: boolean) => void;
  onResync?: () => void;
  onGrant?: () => void;
}

export function SourceCounts({ source }: { source: WorkSource }) {
  const t = useT('workSync');
  const fmt = useFormat();
  return (
    <p className="text-[10.5px] text-muted-foreground" data-work-sync-counts>
      {t('countIndexed', { count: source.itemCount })}
      {source.pendingCount > 0 && <> · {t('countPending', { count: source.pendingCount })}</>}
      {source.skippedCount > 0 && <> · {t('countSkipped', { count: source.skippedCount })}</>}
      {' · '}
      {source.lastSuccessAt ? t('lastSync', { when: fmt.relative(source.lastSuccessAt) }) : t('neverSynced')}
    </p>
  );
}

export function WorkSyncView(p: WorkSyncViewProps) {
  const t = useT('workSync');
  const s = p.source;
  const on = !!s && s.status !== 'paused';
  const err = s ? errorKey(s) : null;
  const multi = (p.accounts?.length ?? 0) > 1;
  return (
    <div className="rounded-xl border border-line p-3 space-y-2 bg-background" data-work-sync={p.provider} data-state={s ? s.status : 'off'}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2 min-w-0">
          <FolderSync className="size-4 text-muted-foreground mt-0.5 flex-shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-xs font-semibold">{t('title')}</p>
            <p className="text-[11px] text-muted-foreground">{t(p.provider === 'microsoft' ? 'descMicrosoft' : 'descGoogle')}</p>
          </div>
        </div>
        {p.pending ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground flex-shrink-0" aria-label={t('loading')} />
        ) : (
          <Switch checked={!!s} onCheckedChange={(v) => p.onToggle?.(v)} aria-label={t('toggleAria')} data-work-sync-toggle className="flex-shrink-0" />
        )}
      </div>

      {multi && !s && (
        <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <span>{t('accountLabel')}</span>
          <select
            className="h-7 rounded-md border border-line bg-background px-2 text-[11px] text-foreground"
            value={p.selectedLabel ?? p.accounts![0].label}
            onChange={(e) => p.onSelectLabel?.(e.target.value)}
            data-work-sync-account
          >
            {p.accounts!.map((a) => <option key={a.label} value={a.label}>{a.email ? `${a.label} — ${a.email}` : a.label}</option>)}
          </select>
        </label>
      )}

      {s && (
        <div className="space-y-1.5" data-work-sync-status>
          <div className="flex items-center gap-1.5">
            {s.status === 'error' ? <AlertCircle className="size-3.5 text-destructive" aria-hidden="true" />
              : s.status === 'needs_consent' ? <ShieldCheck className="size-3.5 text-warn-ink" aria-hidden="true" />
              : s.status === 'paused' ? <PauseCircle className="size-3.5 text-muted-foreground" aria-hidden="true" />
              : s.phase === 'crawl' ? <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
              : <CheckCircle2 className="size-3.5 text-success-strong" aria-hidden="true" />}
            <p className={cn('text-[11px] font-medium', s.status === 'error' && 'text-destructive')}>{t(sourceStateKey(s))}</p>
          </div>
          <SourceCounts source={s} />
          {err && <p className="text-[10.5px] text-warn-ink" data-work-sync-error>{t(err)}</p>}
          {s.status === 'needs_consent' && p.missingScopes.length > 0 && (
            <Button size="sm" className="h-7 text-xs" onClick={p.onGrant} data-work-sync-grant>{t('grantPermission')}</Button>
          )}
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            <Button variant="outline" size="sm" className="h-7 text-[11px] gap-1" onClick={() => p.onPause?.(on)} disabled={s.status === 'needs_consent'} data-work-sync-pause>
              {on ? <PauseCircle className="size-3" aria-hidden="true" /> : <PlayCircle className="size-3" aria-hidden="true" />}
              {t(on ? 'pause' : 'resume')}
            </Button>
            <Button variant="outline" size="sm" className="h-7 text-[11px] gap-1" onClick={p.onResync} disabled={s.status !== 'active'} data-work-sync-resync>
              <RefreshCw className="size-3" aria-hidden="true" /> {t('resync')}
            </Button>
            <Button variant="outline" size="sm" className="h-7 text-[11px] gap-1 text-destructive hover:text-destructive border-destructive/40" onClick={() => p.onToggle?.(false)} data-work-sync-off>
              <Trash2 className="size-3" aria-hidden="true" /> {t('turnOff')}
            </Button>
          </div>
          <p className="text-[10.5px] text-muted-foreground">{t('searchHint')}</p>
        </div>
      )}
    </div>
  );
}

/** The consent explainer: exactly the scopes the provider will ask for, and why. */
export function ConsentDialog({ provider, scopes, open, onCancel, onContinue }: { provider: WorkSyncProvider; scopes: ScopeNeed[]; open: boolean; onCancel: () => void; onContinue: () => void }) {
  const t = useT('workSync');
  return (
    <AlertDialog open={open} onOpenChange={(v) => { if (!v) onCancel(); }}>
      <AlertDialogContent data-work-sync-consent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('consentTitle')}</AlertDialogTitle>
          <AlertDialogDescription>{t('consentBody', { provider: PROVIDER_NAME[provider] })}</AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="space-y-2">
          {scopes.map((n) => (
            <li key={n.scope} className="rounded-lg border border-line px-3 py-2">
              <code className="text-[11px] font-mono text-ink dark:text-ink-2">{n.label}</code>
              {n.optional && <span className="ml-2 text-[10px] text-muted-foreground">{t('optional')}</span>}
              <p className="text-[11px] text-muted-foreground mt-0.5">{n.why}</p>
            </li>
          ))}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={onContinue} data-work-sync-continue>{t('consentContinue', { provider: PROVIDER_NAME[provider] })}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function accessToken(): string | null {
  try { return typeof window !== 'undefined' ? window.localStorage.getItem('accessToken') : null; } catch { return null; }
}

export default function WorkSyncPanel({ provider }: { provider: WorkSyncProvider }) {
  const t = useT('workSync');
  const [status, setStatus] = useState<PersonalStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [label, setLabel] = useState<string | null>(null);
  const [consent, setConsent] = useState<ScopeNeed[] | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await workSyncApi.status());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // The consent bounce (?microsoft=connected&workSync=1 / ?google=connected) lands here: say so once.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (provider === 'microsoft' && params.get('workSync') === '1' && params.get('microsoft') === 'connected') toast.success(t('toastConsentDone'));
  }, [provider, t]);

  if (failed && !status) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2" data-work-sync-load-error>
        <p className="text-[11px]">{t('loadError')}</p>
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => void load()}>{t('retry')}</Button>
      </div>
    );
  }
  if (!status) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-line px-3 py-2 text-[11px] text-muted-foreground" data-work-sync-loading>
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> {t('loading')}
      </div>
    );
  }
  // Air-gapped instance: cloud sync is off and hidden.
  if (status.airgap || !status.available) return null;
  if (provider !== 'microsoft' && provider !== 'google') return null;
  const view = status[provider];
  const connected = provider === 'microsoft' ? status.microsoft.connected : status.google.accounts.length > 0;
  if (!connected) return null;
  const source = view.source;

  const goConsent = () => {
    const url = workSyncConsentUrl(provider, 'personal', {
      token: accessToken(),
      features: provider === 'microsoft' ? status.microsoft.enabledFeatures : undefined,
      label: provider === 'google' ? (source?.googleLabel ?? label ?? status.google.accounts[0]?.label ?? null) : undefined,
    });
    window.location.href = url;
  };

  const onToggle = async (on: boolean) => {
    if (!on) { setConfirmOff(true); return; }
    setPending(true);
    try {
      const r = await workSyncApi.enable(provider, provider === 'google' ? (label ?? status.google.accounts[0]?.label ?? null) : null);
      await load();
      if (r.needsConsent) setConsent(r.missingScopes);
      else toast.success(t('toastOn'));
    } catch (err: any) {
      toast.error(err?.response?.data?.error || t('toastFailed'));
    } finally {
      setPending(false);
    }
  };

  const turnOff = async () => {
    if (!source) return;
    setPending(true);
    try {
      await workSyncApi.disable(source.id);
      toast.success(t('toastOff'));
      await load();
    } catch {
      toast.error(t('toastFailed'));
    } finally {
      setPending(false);
      setConfirmOff(false);
    }
  };

  const onPause = async (paused: boolean) => {
    if (!source) return;
    setPending(true);
    try { await workSyncApi.setPaused(source.id, paused); await load(); } catch { toast.error(t('toastFailed')); } finally { setPending(false); }
  };

  const onResync = async () => {
    if (!source) return;
    setPending(true);
    try { await workSyncApi.resync(source.id); toast.success(t('toastResync')); await load(); } catch { toast.error(t('toastFailed')); } finally { setPending(false); }
  };

  return (
    <>
      <WorkSyncView
        provider={provider}
        source={source}
        missingScopes={view.missingScopes}
        accounts={provider === 'google' ? status.google.accounts : undefined}
        selectedLabel={label}
        onSelectLabel={setLabel}
        pending={pending}
        onToggle={onToggle}
        onPause={onPause}
        onResync={onResync}
        onGrant={() => setConsent(view.missingScopes)}
      />
      <ConsentDialog provider={provider} scopes={consent ?? []} open={!!consent} onCancel={() => setConsent(null)} onContinue={goConsent} />
      <AlertDialog open={confirmOff} onOpenChange={setConfirmOff}>
        <AlertDialogContent data-work-sync-confirm-off>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('turnOffTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('turnOffBody', { provider: PROVIDER_NAME[provider] })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void turnOff()} className="bg-destructive hover:bg-destructive/90" data-work-sync-confirm>{t('confirmTurnOff')}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
