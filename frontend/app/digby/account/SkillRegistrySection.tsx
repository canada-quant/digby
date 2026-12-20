'use client';

/**
 * Admin → Settings → "Skill registry" (ENG-20). Publish signed skills for
 * everyone on this Digby, import a signed bundle from another Digby (no
 * network: verified against the trusted keys), export this registry as a
 * bundle, see the keys (they live in the server configuration — read-only
 * here), and review every version's signature, scan findings and installs,
 * with revoke.
 *
 * Scan outcomes: a blocking finding refuses; warnings need an override reason
 * (kept with the version). States: loading, error with retry, the view.
 * Self-loading; hides itself for a non-admin or a backend without the route.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Download, FileUp, KeyRound, Library, Loader2, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';
import {
  scanErrorOf, skillApiErrorMessage, skillRegistryAdminApi,
  type ImportResult, type RegistryAdminView, type RegistryVersion, type ScanSummary,
} from '@/lib/api/skills';
import { ScanBadge, ScanFindings } from './skills/SkillScan';
import { SignatureBadge } from './skills/SkillRegistryBrowser';

const INPUT = 'w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-brand-ring';
const BTN_PRIMARY = 'inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs text-brand-foreground disabled:opacity-40';
const BTN_GHOST = 'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-40';
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;

const KEY_SOURCE: Record<'signing' | 'env' | 'file', MessageKey<'skills'>> = { signing: 'keySource_signing', env: 'keySource_env', file: 'keySource_file' };
const STATUS_KEY: Record<ImportResult['results'][number]['status'], MessageKey<'skills'>> = {
  imported: 'status_imported', ready: 'status_ready', present: 'status_present', refused: 'status_refused',
};

function PublishForm({ enabled, onPublished }: { enabled: boolean; onPublished: () => void }) {
  const t = useT('skills');
  const ids = useId();
  const [mode, setMode] = useState<'fields' | 'md'>('fields');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [content, setContent] = useState('');
  const [version, setVersion] = useState('');
  const [scan, setScan] = useState<ScanSummary | null>(null);
  const [checked, setChecked] = useState(false);
  const [needsOverride, setNeedsOverride] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'check' | 'publish' | null>(null);

  const text = () => (mode === 'md' ? { content } : { name: name.trim().toLowerCase(), description: description.trim(), body });
  const reset = () => { setScan(null); setChecked(false); setNeedsOverride(false); setReason(''); setError(null); };

  const check = async () => {
    setBusy('check'); setError(null);
    try { setScan(await skillRegistryAdminApi.scan(text() as any)); setChecked(true); } catch (err) { setError(skillApiErrorMessage(err, t('actionFailed'))); } finally { setBusy(null); }
  };
  const publish = async () => {
    setBusy('publish'); setError(null);
    try {
      const v = await skillRegistryAdminApi.publish({ ...text(), ...(version.trim() ? { version: version.trim() } : {}), ...(needsOverride && reason.trim() ? { override: { reason: reason.trim() } } : {}) });
      toast.success(t('publishedToast', { name: v.name, version: v.version }));
      setName(''); setDescription(''); setBody(''); setContent(''); setVersion(''); reset();
      onPublished();
    } catch (err) {
      const blocked = scanErrorOf(err);
      if (blocked) { setScan(blocked.scan); setChecked(true); setNeedsOverride(blocked.needsOverride); setError(blocked.message); }
      else setError(skillApiErrorMessage(err, t('actionFailed')));
    } finally { setBusy(null); }
  };

  return (
    <section aria-label={t('publishTitle')} className="space-y-3 rounded-lg border border-border p-3" data-registry-publish>
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-xs font-semibold">{t('publishTitle')}</h4>
        <span className="flex-1" />
        <button type="button" className="text-[11.5px] text-brand-accent hover:underline" onClick={() => { setMode(mode === 'fields' ? 'md' : 'fields'); reset(); }}>
          {mode === 'fields' ? t('useSkillMd') : t('useFields')}
        </button>
      </div>
      {mode === 'fields' ? (
        <>
          <div>
            <label htmlFor={`${ids}-name`} className="mb-1 block text-xs font-medium">{t('nameLabel')}</label>
            <input id={`${ids}-name`} value={name} spellCheck={false} onChange={(e) => { setName(e.target.value.toLowerCase().replace(/\s+/g, '-')); reset(); }} className={cn(INPUT, 'font-mono')} />
          </div>
          <div>
            <label htmlFor={`${ids}-description`} className="mb-1 block text-xs font-medium">{t('descriptionLabel')}</label>
            <input id={`${ids}-description`} value={description} onChange={(e) => { setDescription(e.target.value); reset(); }} className={INPUT} />
          </div>
          <div>
            <label htmlFor={`${ids}-body`} className="mb-1 block text-xs font-medium">{t('instructionsLabel')}</label>
            <textarea id={`${ids}-body`} value={body} rows={8} onChange={(e) => { setBody(e.target.value); reset(); }} className={cn(INPUT, 'resize-y font-mono text-[12.5px]')} />
          </div>
        </>
      ) : (
        <div>
          <label htmlFor={`${ids}-md`} className="mb-1 block text-xs font-medium">{t('skillMdLabel')}</label>
          <textarea id={`${ids}-md`} value={content} rows={10} onChange={(e) => { setContent(e.target.value); reset(); }} className={cn(INPUT, 'resize-y font-mono text-[12.5px]')} />
        </div>
      )}
      <div>
        <label htmlFor={`${ids}-version`} className="mb-1 block text-xs font-medium">{t('versionLabel')}</label>
        <input id={`${ids}-version`} value={version} placeholder="1.0.0" onChange={(e) => setVersion(e.target.value)} className={cn(INPUT, 'max-w-[10rem] font-mono')} aria-describedby={`${ids}-version-help`} />
        <p id={`${ids}-version-help`} className="mt-1 text-[11.5px] text-muted-foreground">{t('versionHelp')}</p>
      </div>
      {checked && scan && (scan.findings.length ? <ScanFindings scan={scan} /> : <p className="text-[11.5px] text-muted-foreground">{t('scanResultClean')}</p>)}
      {needsOverride && (
        <div>
          <label htmlFor={`${ids}-reason`} className="mb-1 block text-xs font-medium">{t('overrideLabel')}</label>
          <input id={`${ids}-reason`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} className={INPUT} aria-describedby={`${ids}-reason-help`} />
          <p id={`${ids}-reason-help`} className="mt-1 text-[11.5px] text-muted-foreground">{t('overrideHelp')}</p>
        </div>
      )}
      {error && <p role="alert" className="text-[12px] text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void check()} disabled={!!busy} className={BTN_GHOST}>
          {busy === 'check' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('checkScan')}
        </button>
        <button type="button" onClick={() => void publish()} disabled={!enabled || !!busy || (needsOverride && !reason.trim())} className={BTN_PRIMARY} data-action="publish">
          {busy === 'publish' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {needsOverride ? t('publishOverride') : t('publish')}
        </button>
      </div>
    </section>
  );
}

function ImportForm({ enabled, onImported }: { enabled: boolean; onImported: () => void }) {
  const t = useT('skills');
  const ids = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [bundle, setBundle] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'check' | 'import' | null>(null);
  const needsOverride = !!result?.results.some((r) => r.needsOverride);

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_BUNDLE_BYTES) { setError(t('fileTooLarge')); return; }
    setError(null); setResult(null);
    setBundle(await file.text());
  };
  const run = async (dryRun: boolean) => {
    setBusy(dryRun ? 'check' : 'import'); setError(null);
    try {
      const r = await skillRegistryAdminApi.importBundle(bundle, { dryRun, override: needsOverride && reason.trim() ? { reason: reason.trim() } : null });
      setResult(r);
      if (!dryRun && r.counts.imported > 0) { toast.success(t('importSummary', r.counts)); onImported(); }
    } catch (err) { setError(skillApiErrorMessage(err, t('actionFailed'))); } finally { setBusy(null); }
  };

  return (
    <section aria-label={t('importTitle')} className="space-y-3 rounded-lg border border-border p-3" data-registry-import>
      <h4 className="text-xs font-semibold">{t('importTitle')}</h4>
      <p className="text-[11.5px] text-muted-foreground">{t('importIntro')}</p>
      <div>
        <label htmlFor={`${ids}-bundle`} className="mb-1 block text-xs font-medium">{t('bundleLabel')}</label>
        <textarea id={`${ids}-bundle`} value={bundle} rows={6} onChange={(e) => { setBundle(e.target.value); setResult(null); }} className={cn(INPUT, 'resize-y font-mono text-[12px]')} />
      </div>
      {result && (
        <div className="space-y-1.5" data-import-result>
          <p className="text-[11.5px] tabular-nums text-muted-foreground">{result.dryRun ? t('importReadySummary', result.counts) : t('importSummary', result.counts)}</p>
          <ul className="space-y-1">
            {result.results.map((r) => (
              <li key={r.index} data-import-entry={r.name ?? r.index} className="rounded-md border border-border px-2.5 py-1.5 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <code className="font-mono">{r.name ?? '—'} {r.version ?? ''}</code>
                  <Badge variant={r.status === 'refused' ? 'destructive' : r.status === 'present' ? 'outline' : 'success'}>{t(STATUS_KEY[r.status])}</Badge>
                  {r.scan && <ScanBadge scan={r.scan} />}
                </div>
                {r.reason && <p className="mt-0.5 text-[11.5px] text-muted-foreground">{r.reason}</p>}
                <ScanFindings scan={r.scan} className="mt-1.5" />
              </li>
            ))}
          </ul>
        </div>
      )}
      {needsOverride && (
        <div>
          <label htmlFor={`${ids}-reason`} className="mb-1 block text-xs font-medium">{t('overrideLabel')}</label>
          <input id={`${ids}-reason`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} className={INPUT} />
          <p className="mt-1 text-[11.5px] text-muted-foreground">{t('overrideHelp')}</p>
        </div>
      )}
      {error && <p role="alert" className="text-[12px] text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => fileRef.current?.click()} disabled={!!busy} className={BTN_GHOST}>
          <FileUp className="size-3.5" aria-hidden="true" /> {t('chooseFile')}
        </button>
        <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" aria-label={t('bundleLabel')}
          onChange={(e) => { void readFile(e.target.files?.[0]); e.target.value = ''; }} />
        <button type="button" onClick={() => void run(true)} disabled={!enabled || !bundle.trim() || !!busy} className={BTN_GHOST} data-action="check-bundle">
          {busy === 'check' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('checkBundle')}
        </button>
        <button type="button" onClick={() => void run(false)} disabled={!enabled || !bundle.trim() || !!busy || (needsOverride && !reason.trim())} className={BTN_PRIMARY} data-action="import-bundle">
          {busy === 'import' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {needsOverride ? t('importOverride') : t('importBundle')}
        </button>
      </div>
    </section>
  );
}

function VersionRow({ skillName, v, onRevoked }: { skillName: string; v: RegistryVersion; onRevoked: () => void }) {
  const t = useT('skills');
  const ids = useId();
  const [revoking, setRevoking] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const revoke = async () => {
    setBusy(true);
    try {
      await skillRegistryAdminApi.revoke(v.id, reason.trim());
      toast.message(t('revokedToast', { name: skillName, version: v.version }));
      setRevoking(false);
      onRevoked();
    } catch (err) { toast.error(skillApiErrorMessage(err, t('actionFailed'))); } finally { setBusy(false); }
  };
  return (
    <li data-registry-version={`${skillName}@${v.version}`} className="rounded-md border border-border px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <code className="font-mono font-medium">{v.version}</code>
        <SignatureBadge state={v.state} />
        <ScanBadge scan={v.scan} />
        <Badge variant="outline">{v.source === 'imported' ? t('sourceImported') : t('sourcePublished')}</Badge>
        {typeof v.installs === 'number' && <span className="text-muted-foreground tabular-nums">{t('installs', { count: v.installs })}</span>}
        <span className="flex-1" />
        {!v.revoked && (
          <button type="button" onClick={() => setRevoking((x) => !x)} className="text-muted-foreground hover:text-destructive" data-action="revoke">{t('revoke')}</button>
        )}
      </div>
      <p className="mt-0.5 text-[11.5px] text-muted-foreground">{t('versionBy', { version: v.version, author: v.author })}{v.importedFrom ? ` · ${t('importedFrom', { issuer: v.importedFrom })}` : ''} · <span className="font-mono">{v.keyId}</span></p>
      <ScanFindings scan={v.scan} className="mt-1.5" />
      {revoking && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <div className="min-w-[12rem] flex-1">
            <label htmlFor={`${ids}-why`} className="mb-1 block text-[11.5px] font-medium">{t('revokeReasonLabel', { name: skillName, version: v.version })}</label>
            <input id={`${ids}-why`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} className={INPUT} />
          </div>
          <button type="button" onClick={() => void revoke()} disabled={busy || !reason.trim()} className="inline-flex items-center gap-1.5 rounded-md bg-destructive px-2.5 py-1.5 text-xs text-destructive-foreground disabled:opacity-40">
            {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('revoke')}
          </button>
          <button type="button" onClick={() => setRevoking(false)} className={BTN_GHOST}>{t('cancel')}</button>
        </div>
      )}
    </li>
  );
}

export function SkillRegistrySection() {
  const t = useT('skills');
  const [view, setView] = useState<RegistryAdminView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [exporting, setExporting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setView(await skillRegistryAdminApi.get());
      setLoadError(false);
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 403 || status === 404) setHidden(true);
      else setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const exportBundle = async () => {
    setExporting(true);
    try {
      const data = await skillRegistryAdminApi.exportBundle();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `digby-skills-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) { toast.error(skillApiErrorMessage(err, t('actionFailed'))); } finally { setExporting(false); }
  };

  if (hidden) return null;

  return (
    <div className="space-y-4 rounded-lg border bg-card p-5" data-skill-registry-admin>
      <div className="flex flex-wrap items-center gap-2">
        <Library className="size-4 text-brand-accent" aria-hidden="true" />
        <h3 className="text-sm font-semibold">{t('adminTitle')}</h3>
        {view && <Badge variant={view.publishing.enabled ? 'success' : 'warning'} data-publishing={view.publishing.enabled ? 'on' : 'off'}>{view.publishing.enabled ? t('publishingOn') : t('publishingOff')}</Badge>}
        <span className="flex-1" />
        <button type="button" onClick={() => void exportBundle()} disabled={exporting || !view} className={BTN_GHOST}>
          {exporting ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Download className="size-3.5" aria-hidden="true" />} {t('exportBundle')}
        </button>
        <button type="button" onClick={() => void load()} disabled={loading} className={BTN_GHOST} aria-label={t('refresh')} title={t('refresh')}>
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden="true" />
        </button>
      </div>
      <p className="text-xs text-muted-foreground">{t('adminIntro')}</p>

      {loading && !view ? (
        <div className="flex items-center justify-center py-8 text-muted-foreground" role="status" aria-label={t('adminLoading')}>
          <Loader2 className="size-5 animate-spin" aria-hidden="true" />
        </div>
      ) : loadError && !view ? (
        <LoadErrorState message={t('adminLoadError')} onRetry={() => void load()} retrying={loading} className="py-6" />
      ) : view ? (
        <>
          {!view.publishing.enabled && view.publishing.reason && (
            <p role="status" className="rounded-md bg-warn/10 px-3 py-2 text-[12px] text-warn-ink" data-publishing-reason>{view.publishing.reason}</p>
          )}

          <section aria-label={t('keysTitle')} className="space-y-1.5" data-registry-keys>
            <div className="flex items-center gap-1.5">
              <KeyRound className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <h4 className="text-xs font-semibold">{t('keysTitle')}</h4>
            </div>
            <p className="text-[11.5px] text-muted-foreground">{t('keysIntro')}</p>
            {view.keys.trusted.length === 0 ? (
              <p className="text-[11.5px] text-warn-ink">{t('noTrustedKeys')}</p>
            ) : (
              <ul className="space-y-1">
                {view.keys.trusted.map((k) => (
                  <li key={k.keyId} data-trusted-key={k.keyId} className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Badge variant={k.source === 'signing' ? 'success' : 'info'}>{t(KEY_SOURCE[k.source])}</Badge>
                    <span className="font-medium">{k.label}</span>
                    <code className="break-all font-mono text-[11px] text-muted-foreground">{k.keyId}</code>
                  </li>
                ))}
              </ul>
            )}
            {view.keys.problems.length > 0 && (
              <div className="text-[11.5px] text-destructive">
                <p className="font-medium">{t('keyProblems')}</p>
                <ul className="list-disc pl-4">{view.keys.problems.map((p) => <li key={p}>{p}</li>)}</ul>
              </div>
            )}
          </section>

          <PublishForm enabled={view.publishing.enabled} onPublished={() => void load()} />
          <ImportForm enabled={view.keys.importsEnabled} onImported={() => void load()} />

          <section aria-label={t('publishedTitle')} className="space-y-2" data-registry-published>
            <h4 className="text-xs font-semibold">{t('publishedTitle')}</h4>
            {view.skills.length === 0 ? (
              <p className="text-[11.5px] text-muted-foreground">{t('noPublished')}</p>
            ) : (
              <ul className="space-y-3">
                {view.skills.map((s) => (
                  <li key={s.id} data-registry-skill={s.name}>
                    <code className="font-mono text-xs font-medium">{s.name}</code>
                    <ul className="mt-1 space-y-1">
                      {s.versions.map((v) => <VersionRow key={v.id} skillName={s.name} v={v} onRevoked={() => void load()} />)}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
