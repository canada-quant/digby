'use client';

/**
 * Account → Admin → Work sources (roadmap AGT-8, docs/WORK_SYNC.md).
 *
 * The instance admin connects ORG sources — a SharePoint document library or a
 * Google shared drive — synced with the admin's own delegated account. Every
 * member can then search them, limited to the files THEIR OWN Microsoft /
 * Google account can open (Digby stores each file's sharing and checks it on
 * every search).
 *
 *   - your connections: which account syncs, the read scopes still missing
 *     (with why — "Grant read permissions" asks the provider for exactly those)
 *     and, for Google, the optional group lookups;
 *   - connect a source: pick a site → library, or a shared drive; the name;
 *     include / exclude folders; the permission-check mode; the audience;
 *   - per source: sync health (status, last sync, counts, unresolved grants,
 *     the error), pause / resume, full re-crawl, edit rules / mode, disconnect
 *     (deletes everything synced from it, confirmed first).
 *
 * Air-gapped instances show a notice instead (cloud sync is off). Every string
 * comes from the `workSync` catalog (useT). Presentational pieces are exported
 * for the tests.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { AlertCircle, CloudOff, FolderSync, Loader2, PauseCircle, PlayCircle, Plus, RefreshCw, Search, ShieldCheck, Trash2, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';
import {
  megabytes, rulesFromText, workSyncApi, workSyncConsentUrl,
  type AdminOverview, type EnterpriseTokenProvider, type PermissionMode, type ScopeNeed, type WorkSource, type WorkSyncProvider, type WorkTarget,
} from '@/lib/api/work-sync';
import { ConsentDialog, SourceCounts, errorKey, sourceStateKey } from './WorkSyncPanel';

const ENTERPRISE_PROVIDERS: ReadonlyArray<{ id: EnterpriseTokenProvider; label: string; needsBaseUrl: boolean; baseUrlPlaceholder?: string; tokenPlaceholder: string }> = [
  { id: 'jira', label: 'Jira Cloud', needsBaseUrl: true, baseUrlPlaceholder: 'https://your-org.atlassian.net', tokenPlaceholder: 'email@company.com:api-token' },
  { id: 'confluence', label: 'Confluence Cloud', needsBaseUrl: true, baseUrlPlaceholder: 'https://your-org.atlassian.net', tokenPlaceholder: 'email@company.com:api-token' },
  { id: 'notion', label: 'Notion', needsBaseUrl: false, tokenPlaceholder: 'ntn_...' },
  { id: 'linear', label: 'Linear', needsBaseUrl: false, tokenPlaceholder: 'lin_api_...' },
];

type Key = MessageKey<'workSync'>;
const MODES: PermissionMode[] = ['standard', 'exclude_links', 'direct_only'];
const FIELD = 'w-full rounded-md border border-line bg-background px-2 py-1.5 text-xs text-foreground';
/** The admin's ceilings (backend work-sync-config WORK_SYNC_LIMITS.maxFileBytesMax / maxItemsMax). */
const MAX_FILE_MB = 50;
const MAX_ITEMS = 50_000;
const clampInt = (v: string, min: number, max: number, dflt: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, n)) : dflt;
};

function accessToken(): string | null {
  try { return typeof window !== 'undefined' ? window.localStorage.getItem('accessToken') : null; } catch { return null; }
}

// ── Presentational pieces (exported for tests) ──────────────────────────────

export function StatusBadge({ source }: { source: WorkSource }) {
  const t = useT('workSync');
  return (
    <Badge
      variant="outline"
      data-source-status={source.status}
      className={cn('text-[10px] h-5 px-1.5 whitespace-nowrap',
        source.status === 'active' && 'bg-success-muted text-success-strong border-ok/40',
        source.status === 'error' && 'border-destructive/40 text-destructive',
        source.status === 'needs_consent' && 'border-warn/40 text-warn-ink',
        source.status === 'paused' && 'text-muted-foreground')}
    >
      {t(sourceStateKey(source))}
    </Badge>
  );
}

export interface SourceCardProps {
  source: WorkSource;
  orgName?: string | null;
  busy?: boolean;
  onPause?: (paused: boolean) => void;
  onRecrawl?: () => void;
  onRemove?: () => void;
  onSave?: (patch: { includePaths: string[]; excludePaths: string[]; permissionMode: PermissionMode; maxFileBytes: number; maxItems: number }) => void;
}

export function SourceCard(p: SourceCardProps) {
  const t = useT('workSync');
  const s = p.source;
  const [editing, setEditing] = useState(false);
  const [inc, setInc] = useState(s.includePaths.join('\n'));
  const [exc, setExc] = useState(s.excludePaths.join('\n'));
  const [mode, setMode] = useState<PermissionMode>(s.permissionMode);
  const [sizeMb, setSizeMb] = useState(String(megabytes(s.maxFileBytes)));
  const [maxItems, setMaxItems] = useState(String(s.maxItems));
  const err = errorKey(s);
  const paused = s.status === 'paused';
  return (
    <div className="rounded-xl border border-line p-3 space-y-2" data-work-source={s.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-semibold truncate">{s.name}</p>
            <StatusBadge source={s} />
          </div>
          <p className="text-[11px] text-muted-foreground">
            {t(`provider_${s.provider}` as Key)} · {t(`mode_${s.permissionMode}_short` as Key)} · {p.orgName ? t('audienceOrg', { org: p.orgName }) : t('audienceAllShort')}
          </p>
        </div>
        {p.busy && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label={t('loading')} />}
      </div>
      <SourceCounts source={s} />
      <p className="text-[10.5px] text-muted-foreground" data-work-source-caps>{t('capsLine', { size: megabytes(s.maxFileBytes), count: s.maxItems })}</p>
      {s.unresolvedGrants > 0 && (
        <p className="text-[10.5px] text-warn-ink flex items-start gap-1" data-work-source-unresolved>
          <AlertCircle className="size-3 mt-0.5 flex-shrink-0" aria-hidden="true" /> {t('unresolved', { count: s.unresolvedGrants })}
        </p>
      )}
      {err && <p className="text-[10.5px] text-warn-ink" data-work-source-error>{t(err)}</p>}
      {(s.includePaths.length > 0 || s.excludePaths.length > 0) && !editing && (
        <p className="text-[10.5px] text-muted-foreground break-words">
          {s.includePaths.length > 0 && <>{t('rulesOnly')} <code className="font-mono">{s.includePaths.join(', ')}</code> </>}
          {s.excludePaths.length > 0 && <>{t('rulesNever')} <code className="font-mono">{s.excludePaths.join(', ')}</code></>}
        </p>
      )}
      {editing && (
        <div className="space-y-2 rounded-lg bg-hover/40 dark:bg-hover/20 p-2" data-work-source-editor>
          <label className="block text-[11px] font-medium">{t('includeLabel')}
            <textarea className={cn(FIELD, 'mt-1 font-mono')} rows={2} value={inc} onChange={(e) => setInc(e.target.value)} />
          </label>
          <label className="block text-[11px] font-medium">{t('excludeLabel')}
            <textarea className={cn(FIELD, 'mt-1 font-mono')} rows={2} value={exc} onChange={(e) => setExc(e.target.value)} />
          </label>
          <ModePicker value={mode} onChange={setMode} name={`mode-${s.id}`} />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="block text-[11px] font-medium">{t('capFileSize')}
              <Input type="number" min={1} max={MAX_FILE_MB} className="mt-1 h-8 text-xs" value={sizeMb} onChange={(e) => setSizeMb(e.target.value)} data-cap-size />
            </label>
            <label className="block text-[11px] font-medium">{t('capItems')}
              <Input type="number" min={1} max={MAX_ITEMS} className="mt-1 h-8 text-xs" value={maxItems} onChange={(e) => setMaxItems(e.target.value)} data-cap-items />
            </label>
          </div>
          <div className="flex gap-1.5">
            <Button size="sm" className="h-7 text-xs" onClick={() => {
              p.onSave?.({
                includePaths: rulesFromText(inc), excludePaths: rulesFromText(exc), permissionMode: mode,
                maxFileBytes: clampInt(sizeMb, 1, MAX_FILE_MB, megabytes(s.maxFileBytes)) * 1024 * 1024,
                maxItems: clampInt(maxItems, 1, MAX_ITEMS, s.maxItems),
              });
              setEditing(false);
            }} data-work-source-save>{t('save')}</Button>
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setEditing(false)}>{t('cancel')}</Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        <Button variant="outline" size="sm" className="h-7 text-[11px] gap-1" disabled={p.busy} onClick={() => p.onPause?.(!paused)} data-work-source-pause>
          {paused ? <PlayCircle className="size-3" aria-hidden="true" /> : <PauseCircle className="size-3" aria-hidden="true" />} {t(paused ? 'resume' : 'pause')}
        </Button>
        <Button variant="outline" size="sm" className="h-7 text-[11px] gap-1" disabled={p.busy || s.status !== 'active'} onClick={p.onRecrawl} data-work-source-recrawl>
          <RefreshCw className="size-3" aria-hidden="true" /> {t('recrawl')}
        </Button>
        <Button variant="outline" size="sm" className="h-7 text-[11px]" disabled={p.busy} onClick={() => setEditing((v) => !v)} data-work-source-edit>{t('editRules')}</Button>
        <Button variant="outline" size="sm" className="h-7 text-[11px] gap-1 text-destructive hover:text-destructive border-destructive/40" disabled={p.busy} onClick={p.onRemove} data-work-source-remove>
          <Trash2 className="size-3" aria-hidden="true" /> {t('disconnect')}
        </Button>
      </div>
    </div>
  );
}

export function ModePicker({ value, onChange, name }: { value: PermissionMode; onChange: (m: PermissionMode) => void; name: string }) {
  const t = useT('workSync');
  return (
    <fieldset className="space-y-1" data-mode-picker>
      <legend className="text-[11px] font-medium">{t('modeLabel')}</legend>
      {MODES.map((m) => (
        <label key={m} className="flex items-start gap-2 text-[11px]">
          <input type="radio" name={name} value={m} checked={value === m} onChange={() => onChange(m)} className="mt-0.5" data-mode={m} />
          <span>{t(`mode_${m}` as Key)}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** The admin's connections: the account that syncs, missing read scopes, Google group lookups, and enterprise API connectors. */
export function ConnectionsPanel({
  overview,
  onGrant,
  onRefresh,
}: {
  overview: AdminOverview;
  onGrant: (provider: WorkSyncProvider, scopes: ScopeNeed[], opts?: { label?: string; directory?: boolean }) => void;
  onRefresh?: () => void;
}) {
  const t = useT('workSync');
  const ms = overview.connections.microsoft;
  const gw = overview.connections.google;
  const enterprise = overview.connections.enterprise;
  const [credProvider, setCredProvider] = useState<EnterpriseTokenProvider>('jira');
  const [credBaseUrl, setCredBaseUrl] = useState('');
  const [credToken, setCredToken] = useState('');
  const [credBusy, setCredBusy] = useState(false);

  const selectedSpec = ENTERPRISE_PROVIDERS.find((p) => p.id === credProvider) ?? ENTERPRISE_PROVIDERS[0];
  const connectedEnterpriseCount = enterprise
    ? ENTERPRISE_PROVIDERS.filter((p) => enterprise[p.id]?.connected).length
    : 0;

  const saveEnterprise = async () => {
    if (!credToken.trim()) return;
    setCredBusy(true);
    try {
      const saved = await workSyncApi.saveEnterpriseCredential({
        provider: credProvider,
        token: credToken.trim(),
        ...(selectedSpec.needsBaseUrl ? { baseUrl: credBaseUrl.trim() } : {}),
      });
      toast.success(`${selectedSpec.label} connected${saved.account ? ` as ${saved.account}` : ''}.`);
      setCredToken('');
      onRefresh?.();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || `Could not connect ${selectedSpec.label}.`);
    } finally {
      setCredBusy(false);
    }
  };

  const removeEnterprise = async (p: EnterpriseTokenProvider) => {
    setCredBusy(true);
    try {
      await workSyncApi.deleteEnterpriseCredential(p);
      toast.success(`Disconnected ${p}.`);
      onRefresh?.();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || `Could not disconnect ${p}.`);
    } finally {
      setCredBusy(false);
    }
  };
  return (
    <div className="rounded-xl border border-line p-3 space-y-2" data-work-connections>
      <p className="text-xs font-semibold">{t('connectionsTitle')}</p>
      {ms.configured && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]" data-connection="microsoft">
          <span className="text-muted-foreground">{ms.connected ? t('msConnectedAs', { account: ms.account ?? '—' }) : t('msNotConnected')}</span>
          {ms.connected && ms.missingScopes.length > 0 && (
            <Button size="sm" variant="outline" className="h-7 text-[11px] gap-1" onClick={() => onGrant('microsoft', ms.missingScopes)} data-grant="microsoft">
              <ShieldCheck className="size-3" aria-hidden="true" /> {t('grantOrgScopes')}
            </Button>
          )}
        </div>
      )}
      {gw.configured && gw.accounts.length === 0 && <p className="text-[11px] text-muted-foreground" data-connection="google">{t('googleNotConnected')}</p>}
      {gw.accounts.map((a) => (
        <div key={a.label} className="flex flex-wrap items-center justify-between gap-2 text-[11px]" data-connection="google">
          <span className="text-muted-foreground">{t('googleConnectedAs', { account: a.email ?? a.label })}</span>
          <div className="flex flex-wrap gap-1.5">
            {a.missingScopes.length > 0 && (
              <Button size="sm" variant="outline" className="h-7 text-[11px] gap-1" onClick={() => onGrant('google', a.missingScopes, { label: a.label })}>
                <ShieldCheck className="size-3" aria-hidden="true" /> {t('grantOrgScopes')}
              </Button>
            )}
            {a.directory ? (
              <Badge variant="outline" className="text-[10px] h-6 gap-1"><Users className="size-3" aria-hidden="true" /> {t('directoryOn')}</Badge>
            ) : (
              <Button size="sm" variant="outline" className="h-7 text-[11px] gap-1" onClick={() => onGrant('google', overview.requiredScopes.google.filter((n) => n.optional), { label: a.label, directory: true })} data-grant="google-directory">
                <Users className="size-3" aria-hidden="true" /> {t('directoryEnable')}
              </Button>
            )}
          </div>
        </div>
      ))}
      {gw.accounts.some((a) => !a.directory) && <p className="text-[10.5px] text-muted-foreground">{t('directoryOff')}</p>}
      {enterprise && (
        <details className="rounded-lg border border-line/80 px-2.5 py-2" data-enterprise-connectors>
          <summary className="cursor-pointer select-none text-[11px] font-medium flex items-center justify-between gap-2">
            <span>{t('enterpriseConnectorsTitle')}</span>
            <span className="text-[10px] font-normal text-muted-foreground">{t('enterpriseConnectedCount', { count: connectedEnterpriseCount })}</span>
          </summary>
          <div className="mt-2.5 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {ENTERPRISE_PROVIDERS.map((spec) => {
                const st = enterprise[spec.id];
                return (
                  <div key={spec.id} className="flex items-center justify-between gap-2 rounded-md border border-line px-2 py-1.5 text-[11px]" data-enterprise-status={spec.id}>
                    <div className="min-w-0">
                      <p className="font-medium truncate">{spec.label}</p>
                      <p className="text-[10px] text-muted-foreground truncate">
                        {st?.connected ? `${st.account ?? t('enterpriseConnectedFallback')}${st.preview ? ` (${st.preview})` : ''}` : t('enterpriseNotConnected')}
                      </p>
                    </div>
                    {st?.connected && (
                      <Button size="sm" variant="ghost" className="h-6 px-1.5 text-[10px] text-destructive" disabled={credBusy} onClick={() => void removeEnterprise(spec.id)}>
                        {t('enterpriseRemove')}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="rounded-md bg-hover/40 dark:bg-hover/20 p-2 space-y-2">
              <div className="flex flex-wrap gap-1">
                {ENTERPRISE_PROVIDERS.map((spec) => (
                  <button
                    key={spec.id}
                    type="button"
                    className={cn('h-6 px-2 rounded-full border text-[10.5px]', credProvider === spec.id ? 'border-brand-accent bg-brand-accent/10 text-foreground' : 'border-line text-muted-foreground')}
                    onClick={() => { setCredProvider(spec.id); setCredBaseUrl(enterprise[spec.id]?.baseUrl ?? ''); setCredToken(''); }}
                  >
                    {spec.label}
                  </button>
                ))}
              </div>
              {selectedSpec.needsBaseUrl && (
                <Input
                  className="h-8 text-xs font-mono"
                  value={credBaseUrl}
                  onChange={(e) => setCredBaseUrl(e.target.value)}
                  placeholder={selectedSpec.baseUrlPlaceholder}
                  aria-label={`${selectedSpec.label} site URL`}
                />
              )}
              <div className="flex gap-1.5">
                <Input
                  className="h-8 text-xs font-mono flex-1"
                  type="password"
                  autoComplete="off"
                  value={credToken}
                  onChange={(e) => setCredToken(e.target.value)}
                  placeholder={selectedSpec.tokenPlaceholder}
                  aria-label={`${selectedSpec.label} API token`}
                />
                <Button size="sm" className="h-8 text-xs" disabled={credBusy || !credToken.trim() || (selectedSpec.needsBaseUrl && !credBaseUrl.trim())} onClick={() => void saveEnterprise()}>
                  {credBusy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : t('enterpriseVerifySave')}
                </Button>
              </div>
            </div>
          </div>
        </details>
      )}
    </div>
  );
}

// ── Connect form ────────────────────────────────────────────────────────────

export function ConnectSourceForm({ overview, onCreated }: { overview: AdminOverview; onCreated: (needsConsent: boolean) => void }) {
  const t = useT('workSync');
  const msOk = overview.connections.microsoft.configured && overview.connections.microsoft.connected;
  const gwOk = overview.connections.google.accounts.length > 0;
  const ent = overview.connections.enterprise;
  const connectedEnterprise = ENTERPRISE_PROVIDERS.map((p) => p.id).filter((id) => Boolean(ent?.[id]?.connected));
  const availableProviders: WorkSyncProvider[] = [
    ...(msOk ? (['microsoft'] as const) : []),
    ...(gwOk ? (['google'] as const) : []),
    ...connectedEnterprise,
  ];
  const [provider, setProvider] = useState<WorkSyncProvider>(availableProviders[0] ?? 'microsoft');
  const [query, setQuery] = useState('');
  const [targets, setTargets] = useState<WorkTarget[] | null>(null);
  const [site, setSite] = useState<WorkTarget | null>(null);
  const [target, setTarget] = useState<WorkTarget | null>(null);
  const [name, setName] = useState('');
  const [inc, setInc] = useState('');
  const [exc, setExc] = useState('');
  const [mode, setMode] = useState<PermissionMode>('standard');
  const [orgId, setOrgId] = useState('');
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const label = overview.connections.google.accounts[0]?.label;

  const search = async (siteId?: string) => {
    setSearching(true);
    try {
      setTargets(await workSyncApi.adminTargets({ provider, ...(query ? { q: query } : {}), ...(siteId ? { siteId } : {}), ...(provider === 'google' && label ? { label } : {}) }));
    } catch (err: any) {
      toast.error(err?.response?.data?.error || t('targetsFailed'));
      setTargets([]);
    } finally {
      setSearching(false);
    }
  };

  const pick = (x: WorkTarget) => {
    if (x.kind === 'site') { setSite(x); setTarget(null); void search(x.id); return; }
    setTarget(x);
    if (!name) setName(site ? `${site.name} — ${x.name}` : x.name);
  };

  const submit = async () => {
    if (!target) return;
    setSaving(true);
    try {
      const targetPayload = provider === 'microsoft'
        ? { driveId: target.id, ...(target.siteId ? { siteId: target.siteId } : {}), ...(target.webUrl ? { webUrl: target.webUrl } : {}) }
        : provider === 'google'
          ? { sharedDriveId: target.id }
          : { ...(target.target ?? {}), ...(target.webUrl ? { webUrl: target.webUrl } : {}) };
      const r = await workSyncApi.adminCreate({
        provider,
        name: name.trim() || target.name,
        target: targetPayload,
        ...(provider === 'google' && label ? { googleLabel: label } : {}),
        includePaths: rulesFromText(inc),
        excludePaths: rulesFromText(exc),
        permissionMode: mode,
        organizationId: orgId || null,
      });
      onCreated(r.needsConsent);
      setTarget(null); setSite(null); setTargets(null); setName(''); setInc(''); setExc(''); setQuery('');
    } catch (err: any) {
      toast.error(err?.response?.data?.error || t('createFailed'));
    } finally {
      setSaving(false);
    }
  };

  if (availableProviders.length === 0) return <p className="text-[11px] text-muted-foreground" data-connect-unavailable>{t('connectNeedsAccount')}</p>;
  return (
    <div className="rounded-xl border border-dashed border-line p-3 space-y-3" data-connect-source>
      <p className="text-xs font-semibold flex items-center gap-1.5"><Plus className="size-3.5" aria-hidden="true" /> {t('connectTitle')}</p>
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('providerLabel')}>
        {availableProviders.map((x) => (
          <button key={x} type="button" role="radio" aria-checked={provider === x}
            className={cn('h-7 px-2.5 rounded-full border text-[11px]', provider === x ? 'border-brand-accent bg-brand-accent/10 text-foreground' : 'border-line text-muted-foreground')}
            onClick={() => { setProvider(x); setTargets(null); setSite(null); setTarget(null); }} data-provider={x}>
            {t(`provider_${x}` as Key)}
          </button>
        ))}
      </div>
      <div className="flex gap-1.5">
        <div className="relative flex-1">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" aria-hidden="true" />
          <Input className="h-8 pl-7 text-xs" value={query} onChange={(e) => setQuery(e.target.value)} aria-label={t(provider === 'microsoft' ? 'siteSearchLabel' : 'driveSearchLabel')} placeholder={t(provider === 'microsoft' ? 'siteSearchPlaceholder' : 'driveSearchPlaceholder')} data-target-search />
        </div>
        <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => { setSite(null); void search(); }} disabled={searching} data-target-search-go>
          {searching ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : t('search')}
        </Button>
      </div>
      {site && <p className="text-[11px] text-muted-foreground">{t('pickedSite', { site: site.name })}</p>}
      {targets && (
        targets.length === 0
          ? <p className="text-[11px] text-muted-foreground" data-no-targets>{t('noTargets')}</p>
          : (
            <ul className="max-h-48 overflow-y-auto space-y-1" data-targets>
              {targets.map((x) => (
                <li key={`${x.kind}:${x.id}`}>
                  <button type="button" onClick={() => pick(x)} data-target={x.id}
                    className={cn('w-full text-left rounded-md border px-2 py-1.5 text-[11px] hover:bg-hover', target?.id === x.id ? 'border-brand-accent bg-brand-accent/10' : 'border-line')}>
                    <span className="font-medium">{x.name}</span>
                    <span className="ml-2 text-muted-foreground">{t(`targetKind_${x.kind}` as Key)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )
      )}
      {target && (
        <div className="space-y-2" data-connect-details>
          <label className="block text-[11px] font-medium">{t('nameLabel')}
            <Input className="mt-1 h-8 text-xs" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
          </label>
          <label className="block text-[11px] font-medium">{t('includeLabel')}
            <textarea className={cn(FIELD, 'mt-1 font-mono')} rows={2} value={inc} onChange={(e) => setInc(e.target.value)} placeholder={t('includePlaceholder')} />
          </label>
          <label className="block text-[11px] font-medium">{t('excludeLabel')}
            <textarea className={cn(FIELD, 'mt-1 font-mono')} rows={2} value={exc} onChange={(e) => setExc(e.target.value)} placeholder={t('excludePlaceholder')} />
          </label>
          <ModePicker value={mode} onChange={setMode} name="mode-new" />
          <label className="block text-[11px] font-medium">{t('audienceLabel')}
            <select className={cn(FIELD, 'mt-1')} value={orgId} onChange={(e) => setOrgId(e.target.value)} data-audience>
              <option value="">{t('audienceAll')}</option>
              {overview.orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </label>
          <Button size="sm" className="h-8 text-xs gap-1.5" onClick={() => void submit()} disabled={saving} data-connect-submit>
            {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <FolderSync className="size-3.5" aria-hidden="true" />}
            {t(saving ? 'connecting' : 'connect')}
          </Button>
        </div>
      )}
    </div>
  );
}

// ── The section ─────────────────────────────────────────────────────────────

export function WorkSourcesSection() {
  const t = useT('workSync');
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<WorkSource | null>(null);
  const [consent, setConsent] = useState<{ provider: WorkSyncProvider; scopes: ScopeNeed[]; label?: string; directory?: boolean } | null>(null);

  const load = useCallback(async () => {
    try { setOverview(await workSyncApi.adminOverview()); setFailed(false); } catch { setFailed(true); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (id: string, fn: () => Promise<unknown>, okKey?: Key) => {
    setBusy(id);
    try { await fn(); if (okKey) toast.success(t(okKey)); await load(); } catch (err: any) { toast.error(err?.response?.data?.error || t('actionFailed')); } finally { setBusy(null); }
  };

  if (failed && !overview) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2.5" data-work-sources-error>
        <p className="text-[11px]">{t('adminLoadError')}</p>
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => void load()}>{t('retry')}</Button>
      </div>
    );
  }
  if (!overview) {
    return <div className="flex items-center gap-2 text-xs text-muted-foreground" data-work-sources-loading><Loader2 className="size-4 animate-spin" aria-hidden="true" /> {t('loading')}</div>;
  }

  const orgName = (id: string | null) => (id ? overview.orgs.find((o) => o.id === id)?.name ?? null : null);
  return (
    <div className="space-y-4" data-work-sources>
      <div className="space-y-1">
        <h3 className="text-sm font-semibold flex items-center gap-2"><FolderSync className="size-4 text-brand-accent" aria-hidden="true" /> {t('adminTitle')}</h3>
        <p className="text-[11px] text-muted-foreground">{t('adminIntro')}</p>
      </div>
      {overview.airgap ? (
        <div className="rounded-xl border border-line bg-hover/40 dark:bg-hover/20 px-3 py-2.5 flex items-start gap-2" data-work-sources-airgap>
          <CloudOff className="size-4 text-muted-foreground mt-0.5 flex-shrink-0" aria-hidden="true" />
          <p className="text-[11px]">{t('adminAirgap')}</p>
        </div>
      ) : (
        <>
          <ConnectionsPanel overview={overview} onGrant={(provider, scopes, opts) => setConsent({ provider, scopes, ...opts })} onRefresh={() => void load()} />
          <ConnectSourceForm overview={overview} onCreated={(needsConsent) => { toast.success(t(needsConsent ? 'toastNeedsConsent' : 'toastCreated')); void load(); }} />
          <div className="space-y-2">
            <p className="text-xs font-semibold">{t('sourcesTitle')}</p>
            {overview.sources.length === 0 ? (
              <p className="text-[11px] text-muted-foreground rounded-xl border border-dashed border-line px-3 py-4 text-center" data-work-sources-empty>{t('noSources')}</p>
            ) : overview.sources.map((s) => (
              <SourceCard
                key={s.id}
                source={s}
                orgName={orgName(s.organizationId)}
                busy={busy === s.id}
                onPause={(paused) => void act(s.id, () => workSyncApi.adminUpdate(s.id, { paused }))}
                onRecrawl={() => void act(s.id, () => workSyncApi.adminRecrawl(s.id), 'toastRecrawl')}
                onSave={(patch) => void act(s.id, () => workSyncApi.adminUpdate(s.id, patch), 'saved')}
                onRemove={() => setRemoving(s)}
              />
            ))}
          </div>
        </>
      )}
      <ConsentDialog
        provider={consent?.provider ?? 'microsoft'}
        scopes={consent?.scopes ?? []}
        open={!!consent}
        onCancel={() => setConsent(null)}
        onContinue={() => {
          if (!consent) return;
          window.location.href = workSyncConsentUrl(consent.provider, 'org', {
            token: accessToken(),
            features: consent.provider === 'microsoft' ? overview.connections.microsoft.enabledFeatures : undefined,
            label: consent.label ?? null,
            directory: consent.directory,
          });
        }}
      />
      <AlertDialog open={!!removing} onOpenChange={(v) => { if (!v) setRemoving(null); }}>
        <AlertDialogContent data-work-source-confirm-remove>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('disconnectTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('disconnectBody', { name: removing?.name ?? '' })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive hover:bg-destructive/90" data-work-source-confirm
              onClick={() => { const s = removing; setRemoving(null); if (s) void act(s.id, () => workSyncApi.adminRemove(s.id), 'toastRemoved'); }}>
              {t('confirmDisconnect')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export default WorkSourcesSection;
