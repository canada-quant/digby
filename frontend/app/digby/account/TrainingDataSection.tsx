'use client';

/**
 * Admin → Settings → "Training data" (roadmap ENG-17). Every finished run can
 * be exported as a training trajectory (docs/TRAINING_TRAJECTORIES.md,
 * mirrored at /help/training-trajectories) — to this instance's own disk,
 * never anywhere else. The card holds:
 *   - the instance switch, the default for people who have not chosen, PII
 *     redaction, the system-prompt opt-in, continuous capture;
 *   - the export form (dates, run kinds, filters) with a dry-run Preview;
 *   - the stats of the preview / latest export, and the export list.
 * Each person's own opt-in lives on Account → Profile (TrainingDataPrivacySection).
 */

import { useCallback, useEffect, useState } from 'react';
import NextLink from 'next/link';
import { toast } from 'sonner';
import { Database, Download, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { relativeTime } from '@/lib/relative-time';
import {
  RUN_KINDS, TRAINING_DATA_HELP, coverageRows, defaultLine, exclusionRows, formatBytes, trainingDataApi,
  type ConfigPatch, type ExportRecord, type ExportRequest, type ExportStats, type RunKind, type TrainingDataOverview, type UserDefault,
} from '@/lib/api/training-data';

const INPUT = 'rounded-md border bg-background px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-brand-accent';
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

export interface ExportForm {
  since: string;
  until: string;
  kinds: RunKind[];
  minReward: string;
  hasChecks: boolean;
  model: string;
  role: string;
}

export function defaultForm(): ExportForm {
  return { since: daysAgo(30), until: daysAgo(-1), kinds: [...RUN_KINDS], minReward: '', hasChecks: false, model: '', role: '' };
}

/** The form → the API body (empty fields dropped). Pure. */
export function exportRequestOf(f: ExportForm): ExportRequest {
  const min = f.minReward.trim() === '' ? null : Number(f.minReward);
  return {
    since: f.since,
    ...(f.until ? { until: f.until } : {}),
    kinds: f.kinds,
    ...(min !== null && Number.isFinite(min) ? { minReward: Math.max(-1, Math.min(1, min)) } : {}),
    ...(f.hasChecks ? { hasChecks: true } : {}),
    ...(f.model.trim() ? { model: f.model.trim() } : {}),
    ...(f.role.trim() ? { role: f.role.trim() } : {}),
  };
}

export function TrainingDataSection() {
  const [overview, setOverview] = useState<TrainingDataOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<ExportForm>(defaultForm);
  const [preview, setPreview] = useState<ExportStats | null>(null);
  const [busy, setBusy] = useState<'preview' | 'export' | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      setOverview(await trainingDataApi.overview());
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // While an export runs, refresh its record every 2 s.
  const running = overview?.exports.some((e) => e.status === 'running') ?? false;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { void trainingDataApi.listExports().then((exports) => setOverview((o) => (o ? { ...o, exports } : o))).catch(() => {}); }, 2_000);
    return () => clearInterval(t);
  }, [running]);

  const save = useCallback(async (patch: ConfigPatch) => {
    setSaving(true);
    try {
      const config = await trainingDataApi.saveConfig(patch);
      setOverview((o) => (o ? { ...o, config } : o));
    } catch {
      toast.error('Could not save the training data settings.');
    } finally {
      setSaving(false);
    }
  }, []);

  const onPreview = useCallback(async () => {
    setBusy('preview');
    try {
      setPreview((await trainingDataApi.preview(exportRequestOf(form))).stats);
    } catch (e) {
      toast.error((e as { response?: { data?: { error?: string } } })?.response?.data?.error ?? 'Preview failed.');
    } finally {
      setBusy(null);
    }
  }, [form]);

  const onExport = useCallback(async () => {
    setBusy('export');
    try {
      const rec = await trainingDataApi.startExport(exportRequestOf(form));
      setOverview((o) => (o ? { ...o, exports: [rec, ...o.exports] } : o));
      toast.success('Export started — it is written to this server’s disk.');
    } catch (e) {
      toast.error((e as { response?: { data?: { error?: string } } })?.response?.data?.error ?? 'Could not start the export.');
    } finally {
      setBusy(null);
    }
  }, [form]);

  const onDownload = useCallback(async (id: string) => {
    try { await trainingDataApi.download(id); } catch (e) { toast.error((e as Error).message || 'Download failed.'); }
  }, []);

  const onDelete = useCallback(async (id: string) => {
    try {
      await trainingDataApi.deleteExport(id);
      setOverview((o) => (o ? { ...o, exports: o.exports.filter((e) => e.id !== id) } : o));
    } catch {
      toast.error('Could not delete the export.');
    }
  }, []);

  return (
    <TrainingDataView
      overview={overview} loading={loading} error={error} saving={saving} busy={busy} form={form} preview={preview}
      onRefresh={() => void load()} onSave={(p) => void save(p)} onForm={setForm} onPreview={() => void onPreview()} onExport={() => void onExport()}
      onDownload={(id) => void onDownload(id)} onDelete={(id) => void onDelete(id)}
    />
  );
}

function Toggle({ label, hint, checked, disabled, onChange, testId }: { label: string; hint: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void; testId: string }) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-md bg-muted/40 px-3 py-2.5" data-testid={testId}>
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-medium">{label}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      <Switch aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}

function StatsView({ stats, title }: { stats: ExportStats; title: string }) {
  const kinds = Object.entries(stats.byKind);
  const exclusions = exclusionRows(stats);
  return (
    <div className="rounded-md border px-3 py-3 space-y-2 text-xs" data-testid="training-data-stats">
      <p className="font-medium">{title}</p>
      <p>
        <span className="tabular-nums font-semibold">{stats.exported}</span> of {stats.candidates} run(s)
        {kinds.length ? ` — ${kinds.map(([k, n]) => `${n} ${k}`).join(', ')}` : ''}
        {stats.rewardMean !== null ? ` · mean reward ${stats.rewardMean.toFixed(2)}` : ''}
        {stats.bytes ? ` · ${formatBytes(stats.bytes)}` : ''}
      </p>
      {exclusions.length > 0 && (
        <p className="text-muted-foreground" data-testid="training-data-exclusions">
          Left out: {exclusions.map((e) => `${e.count} ${e.label}`).join(' · ')}
        </p>
      )}
      <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 sm:grid-cols-4" data-testid="training-data-coverage">
        {coverageRows(stats).map((r) => (
          <span key={r.source} className="flex justify-between gap-2"><span className="text-muted-foreground">{r.source}</span><span className="tabular-nums">{r.percent}%</span></span>
        ))}
      </div>
      <p className="text-muted-foreground">Removed: {stats.redaction.secrets} secret(s), {stats.redaction.pii} e-mail / phone, {stats.redaction.truncated} cut at the size cap.</p>
    </div>
  );
}

const STATUS_BADGE: Record<ExportRecord['status'], 'success' | 'warning' | 'destructive'> = { done: 'success', running: 'warning', failed: 'destructive' };

/** The card itself — pure (props in, markup out), so every state renders in a node test. */
export function TrainingDataView(p: {
  overview: TrainingDataOverview | null;
  loading: boolean;
  error: boolean;
  saving?: boolean;
  busy?: 'preview' | 'export' | null;
  form: ExportForm;
  preview?: ExportStats | null;
  onRefresh?: () => void;
  onSave?: (patch: ConfigPatch) => void;
  onForm?: (f: ExportForm) => void;
  onPreview?: () => void;
  onExport?: () => void;
  onDownload?: (id: string) => void;
  onDelete?: (id: string) => void;
}) {
  const o = p.overview;
  const cfg = o?.config;
  const set = (patch: Partial<ExportForm>) => p.onForm?.({ ...p.form, ...patch });
  const latest = o?.exports.find((e) => e.status === 'done' && e.stats);
  const stats = p.preview ?? latest?.stats ?? null;
  return (
    <div className="rounded-lg border bg-card p-5 space-y-4" data-testid="training-data-section">
      <div className="flex items-center gap-2">
        <Database className="size-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold">Training data</h3>
        {cfg && <Badge variant={cfg.enabled ? 'success' : 'outline'} data-testid="training-data-state">{cfg.enabled ? 'On' : 'Off'}</Badge>}
        <button type="button" onClick={p.onRefresh} disabled={p.loading}
          className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted">
          {p.loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />} Refresh
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        Export finished runs as training trajectories — the steps, tool calls and results, with checks, guards, feedback and approvals as
        reward labels — for fine-tuning this instance&apos;s own models. Files are written to this server only; nothing leaves the instance.
        Secrets are always removed. See the <NextLink href={TRAINING_DATA_HELP} className="underline underline-offset-2">training data guide</NextLink>.
      </p>

      {p.loading && !o ? (
        <div className="flex justify-center py-3" data-testid="training-data-loading"><Loader2 className="size-4 animate-spin text-muted-foreground" /></div>
      ) : p.error && !o ? (
        <p className="text-xs text-destructive" data-testid="training-data-error">Could not load the training data settings.</p>
      ) : o && cfg ? (
        <>
          <div className="space-y-2">
            <Toggle testId="training-data-enabled" label="Export training data" checked={cfg.enabled} disabled={p.saving}
              hint="Off by default. While off, nothing is exported or captured." onChange={(v) => p.onSave?.({ enabled: v })} />
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-muted/40 px-3 py-2.5" data-testid="training-data-default">
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium">People who have not chosen</p>
                <p className="text-xs text-muted-foreground">
                  {defaultLine(cfg, o.consent)} {o.consent.adultUsers} account(s) · {o.consent.optedIn} opted in · {o.consent.optedOut} opted out.
                  Digby Kids accounts and ghost chats are never exported.
                </p>
              </div>
              <select aria-label="Default for people who have not chosen" className={INPUT} value={cfg.userDefault} disabled={p.saving}
                onChange={(e) => p.onSave?.({ userDefault: e.target.value as UserDefault })}>
                <option value="auto">Automatic</option>
                <option value="include">Include</option>
                <option value="exclude">Leave out</option>
              </select>
            </div>
            <Toggle testId="training-data-pii" label="Redact e-mails and phone numbers" checked={cfg.piiRedaction} disabled={p.saving}
              hint="On by default. Secrets are removed either way." onChange={(v) => p.onSave?.({ piiRedaction: v })} />
            <Toggle testId="training-data-system-prompt" label="Include custom instructions" checked={cfg.includeSystemPrompt} disabled={p.saving}
              hint="Off: only a hash of the chat and project instructions is exported." onChange={(v) => p.onSave?.({ includeSystemPrompt: v })} />
            <Toggle testId="training-data-capture" label="Continuous capture" checked={cfg.capture.enabled} disabled={p.saving || !cfg.enabled}
              hint={`Hourly, append finished runs to a rolling dataset on this server — kept ${cfg.capture.retentionDays} days, at most ${formatBytes(cfg.capture.maxMb * 1024 * 1024)}.${o.capture.lastRunAt ? ` Last pass ${relativeTime(o.capture.lastRunAt)}: ${o.capture.lastLines} run(s); ${o.capture.totalLines} in total.` : ''}`}
              onChange={(v) => p.onSave?.({ capture: { enabled: v } })} />
          </div>

          {cfg.enabled && (
            <div className="space-y-2 rounded-md border px-3 py-3" data-testid="training-data-export-form">
              <p className="text-sm font-medium">Export</p>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <label className="flex items-center gap-1">From <input type="date" className={INPUT} value={p.form.since} onChange={(e) => set({ since: e.target.value })} /></label>
                <label className="flex items-center gap-1">to <input type="date" className={INPUT} value={p.form.until} onChange={(e) => set({ until: e.target.value })} /></label>
                {RUN_KINDS.map((k) => (
                  <label key={k} className="flex items-center gap-1">
                    <input type="checkbox" checked={p.form.kinds.includes(k)}
                      onChange={(e) => set({ kinds: e.target.checked ? [...p.form.kinds, k] : p.form.kinds.filter((x) => x !== k) })} /> {k}
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <label className="flex items-center gap-1">Min reward <input type="number" min={-1} max={1} step={0.1} className={`${INPUT} w-20`} value={p.form.minReward} onChange={(e) => set({ minReward: e.target.value })} /></label>
                <label className="flex items-center gap-1"><input type="checkbox" checked={p.form.hasChecks} onChange={(e) => set({ hasChecks: e.target.checked })} /> only runs with checks</label>
                <input aria-label="Model contains" placeholder="model contains" className={`${INPUT} w-32`} value={p.form.model} onChange={(e) => set({ model: e.target.value })} />
                <input aria-label="Role" placeholder="role" className={`${INPUT} w-28`} value={p.form.role} onChange={(e) => set({ role: e.target.value })} />
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={p.onPreview} disabled={!!p.busy || !p.form.since || !p.form.kinds.length}
                  className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50" data-testid="training-data-preview">
                  {p.busy === 'preview' ? <Loader2 className="inline size-3.5 animate-spin" /> : 'Preview'}
                </button>
                <button type="button" onClick={p.onExport} disabled={!!p.busy || !p.form.since || !p.form.kinds.length}
                  className="rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground hover:bg-brand-hover disabled:opacity-50" data-testid="training-data-export">
                  {p.busy === 'export' ? <Loader2 className="inline size-3.5 animate-spin" /> : 'Export'}
                </button>
              </div>
            </div>
          )}

          {stats && <StatsView stats={stats} title={p.preview ? 'Preview' : 'Latest export'} />}

          {o.exports.length > 0 && (
            <div className="space-y-1" data-testid="training-data-exports">
              {o.exports.map((e) => (
                <div key={e.id} className="flex flex-wrap items-center gap-2 rounded-md bg-muted/40 px-3 py-2 text-xs">
                  <Badge variant={STATUS_BADGE[e.status]}>{e.status}</Badge>
                  <span>{e.filters.since.slice(0, 10)} → {e.filters.until.slice(0, 10)}</span>
                  <span className="text-muted-foreground">{e.stats ? `${e.stats.exported} run(s)` : ''}{e.fileBytes ? ` · ${formatBytes(e.fileBytes)}` : ''} · {relativeTime(e.createdAt)}</span>
                  {e.error && <span className="text-destructive">{e.error}</span>}
                  <span className="ml-auto flex gap-1">
                    {e.status === 'done' && (
                      <button type="button" aria-label="Download export" onClick={() => p.onDownload?.(e.id)} className="rounded p-1 hover:bg-muted"><Download className="size-3.5" /></button>
                    )}
                    {e.status !== 'running' && (
                      <button type="button" aria-label="Delete export" onClick={() => p.onDelete?.(e.id)} className="rounded p-1 hover:bg-muted"><Trash2 className="size-3.5" /></button>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">Stored on {o.storage.host} in <code className="font-mono">{o.storage.dir}</code>.</p>
        </>
      ) : null}
    </div>
  );
}

export default TrainingDataSection;
