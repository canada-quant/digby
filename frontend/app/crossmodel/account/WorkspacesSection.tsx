'use client';

/**
 * Admin → Settings → "Workspaces" (ENG-11 + SEC-9). Where coding runs execute:
 * the built-in Docker target (a per-session container on this server) plus
 * the targets an admin adds — another Docker posture, the local host, an SSH
 * host, a Kubernetes cluster, or a remote Digby runner (a Spark / B300 box).
 *
 *  - list, add, edit, delete targets; test a connection;
 *  - SSH host keys are pinned: Scan (or paste a known_hosts line) shows the
 *    key's SHA256 fingerprint, and the admin confirms it after comparing it
 *    with the server — nothing connects before that;
 *  - credentials are write-only: the form shows whether one is set, never
 *    its value; leaving a field empty keeps it, "Clear" removes it;
 *  - defaults: the default target, network off for imported repositories, the
 *    Docker sandbox runtime (gVisor / Kata, detected from the daemon).
 *
 * Self-loading; hides itself for a non-admin or a backend without the route.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Boxes, KeyRound, Loader2, Plus, RefreshCw, ShieldAlert, ShieldCheck, WifiOff } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  workspacesApi, KIND_LABEL, SECRET_FIELDS,
  type NetworkMode, type WorkspaceAdminView, type WorkspaceKind, type WorkspaceTarget, type WorkspaceTargetInput,
} from '@/lib/api/workspaces';

const errorText = (err: any, fallback: string): string =>
  err?.response?.data?.error || err?.response?.data?.message || err?.message || fallback;

const SELECT_CLS = 'h-8 w-full rounded-md border border-input bg-background px-2 text-xs';
const KINDS: WorkspaceKind[] = ['docker', 'ssh', 'kubernetes', 'remote', 'local'];

/** The per-type connection fields (non-secret). */
const CONFIG_FIELDS: Record<WorkspaceKind, Array<{ key: string; label: string; kind: 'text' | 'number' | 'bool' | 'textarea' | 'select'; options?: string[]; placeholder?: string }>> = {
  docker: [],
  local: [],
  ssh: [
    { key: 'host', label: 'Host', kind: 'text', placeholder: 'spark.lan' },
    { key: 'port', label: 'Port', kind: 'number', placeholder: '22' },
    { key: 'user', label: 'User', kind: 'text', placeholder: 'digby' },
    { key: 'remoteRoot', label: 'Remote root (each session gets <root>/<session>)', kind: 'text', placeholder: '/srv/digby-workspaces' },
    { key: 'useDocker', label: 'Run commands in Docker on the host (enforces network-off and the runtime)', kind: 'bool' },
    { key: 'image', label: 'Image (with Docker)', kind: 'text', placeholder: 'node:20' },
    { key: 'dockerGpus', label: 'GPUs (with Docker): all, a count, or device=0,1', kind: 'text' },
    { key: 'forwardCredentials', label: 'Forward the user’s connected-account tokens to commands', kind: 'bool' },
    { key: 'maxFileMb', label: 'Largest file synced (MB)', kind: 'number', placeholder: '100' },
  ],
  kubernetes: [
    { key: 'auth', label: 'Credentials', kind: 'select', options: ['in-cluster', 'token', 'kubeconfig'] },
    { key: 'apiServer', label: 'API server (token auth)', kind: 'text', placeholder: 'https://k8s.example:6443' },
    { key: 'namespace', label: 'Namespace', kind: 'text', placeholder: 'digby-workspaces' },
    { key: 'image', label: 'Image', kind: 'text', placeholder: 'node:20' },
    { key: 'storageClass', label: 'Storage class', kind: 'text' },
    { key: 'storageSize', label: 'Volume size', kind: 'text', placeholder: '20Gi' },
    { key: 'cpu', label: 'CPU', kind: 'text', placeholder: '1' },
    { key: 'memory', label: 'Memory', kind: 'text', placeholder: '4Gi' },
    { key: 'gpus', label: 'GPUs (nvidia.com/gpu)', kind: 'number' },
    { key: 'networkPolicyEnforced', label: 'The cluster’s network plugin enforces NetworkPolicy (needed for network-off)', kind: 'bool' },
    { key: 'forwardCredentials', label: 'Forward the user’s connected-account tokens to commands', kind: 'bool' },
  ],
  remote: [
    { key: 'url', label: 'Runner URL', kind: 'text', placeholder: 'https://b300.corp:8443' },
    { key: 'caCert', label: 'Private CA certificate (PEM, optional)', kind: 'textarea' },
    { key: 'forwardCredentials', label: 'Forward the user’s connected-account tokens to commands', kind: 'bool' },
  ],
};

function NetworkOffBadge({ t }: { t: Pick<WorkspaceTarget, 'networkOff'> }) {
  if (t.networkOff === 'enforced') return <Badge variant="success" className="text-[10px] px-1 py-0"><ShieldCheck /> Network-off enforced</Badge>;
  if (t.networkOff === 'unsupported') return <Badge variant="warning" className="text-[10px] px-1 py-0"><ShieldAlert /> Cannot enforce network-off</Badge>;
  return <Badge variant="info" className="text-[10px] px-1 py-0">Network-off: checked at connect</Badge>;
}

interface FormState {
  id: string | null;
  name: string;
  type: WorkspaceKind;
  description: string;
  enabled: boolean;
  networkMode: '' | NetworkMode;
  sandboxRuntime: string;
  config: Record<string, string | boolean>;
  secrets: Record<string, string>;
  clear: Record<string, boolean>;
  setSecrets: Record<string, boolean>;
}

function blankForm(type: WorkspaceKind = 'ssh'): FormState {
  return {
    id: null, name: '', type, description: '', enabled: true, networkMode: '', sandboxRuntime: '',
    config: type === 'kubernetes' ? { auth: 'token', networkPolicyEnforced: true } : {}, secrets: {}, clear: {}, setSecrets: {},
  };
}

function formFrom(t: WorkspaceTarget): FormState {
  const config: Record<string, string | boolean> = {};
  for (const [k, v] of Object.entries(t.config)) config[k] = typeof v === 'boolean' ? v : v === null || v === undefined ? '' : String(v);
  return {
    id: t.id, name: t.name, type: t.type, description: t.description ?? '', enabled: t.enabled,
    networkMode: t.networkMode ?? '', sandboxRuntime: t.sandboxRuntime ?? '', config, secrets: {}, clear: {}, setSecrets: { ...t.secrets },
  };
}

/** The request body for a form (empty connection fields dropped, numbers parsed, secrets write-only). */
export function formToInput(f: FormState, creating: boolean): WorkspaceTargetInput {
  const config: Record<string, unknown> = {};
  for (const field of CONFIG_FIELDS[f.type]) {
    const v = f.config[field.key];
    if (field.kind === 'bool') { if (v !== undefined) config[field.key] = v === true; continue; }
    if (v === undefined || v === '') continue;
    config[field.key] = field.kind === 'number' ? Number(v) : String(v).trim();
  }
  const secrets: Record<string, string | null> = {};
  for (const s of SECRET_FIELDS[f.type]) {
    if (f.clear[s.key]) secrets[s.key] = null;
    else if (f.secrets[s.key]?.trim()) secrets[s.key] = f.secrets[s.key];
  }
  return {
    name: f.name.trim(),
    ...(creating ? { type: f.type } : {}),
    description: f.description.trim() || null,
    enabled: f.enabled,
    config,
    ...(Object.keys(secrets).length ? { secrets } : {}),
    networkMode: f.networkMode || null,
    sandboxRuntime: f.sandboxRuntime.trim() || null,
  };
}

function TargetForm({ initial, runtimes, onCancel, onSaved }: {
  initial: FormState; runtimes: string[]; onCancel: () => void; onSaved: (t: WorkspaceTarget) => void;
}) {
  const [f, setF] = useState<FormState>(initial);
  const [saving, setSaving] = useState(false);
  const creating = f.id === null;
  const set = (patch: Partial<FormState>) => setF((p) => ({ ...p, ...patch }));
  const setCfg = (k: string, v: string | boolean) => setF((p) => ({ ...p, config: { ...p.config, [k]: v } }));
  const save = async () => {
    setSaving(true);
    try {
      const input = formToInput(f, creating);
      const t = creating ? await workspacesApi.create(input) : await workspacesApi.update(f.id!, input);
      toast.success(creating ? `Workspace target "${t.name}" added` : `Workspace target "${t.name}" saved`);
      onSaved(t);
    } catch (err) {
      toast.error(errorText(err, 'Could not save the workspace target'));
    } finally {
      setSaving(false);
    }
  };
  const fieldId = (k: string) => `ws-${f.id ?? 'new'}-${k}`;
  return (
    <div className="space-y-3 rounded-md border border-border bg-muted/30 p-3" data-testid="workspace-target-form">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="space-y-1 text-[11px]" htmlFor={fieldId('name')}>
          <span className="font-medium">Name</span>
          <Input id={fieldId('name')} value={f.name} onChange={(e) => set({ name: e.target.value })} className="h-8 text-xs" placeholder="B300 cluster" />
        </label>
        <label className="space-y-1 text-[11px]" htmlFor={fieldId('type')}>
          <span className="font-medium">Type</span>
          <select id={fieldId('type')} className={SELECT_CLS} value={f.type} disabled={!creating}
            onChange={(e) => setF({ ...blankForm(e.target.value as WorkspaceKind), name: f.name, description: f.description })}>
            {KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
          </select>
        </label>
      </div>
      <label className="block space-y-1 text-[11px]" htmlFor={fieldId('description')}>
        <span className="font-medium">Description</span>
        <Input id={fieldId('description')} value={f.description} onChange={(e) => set({ description: e.target.value })} className="h-8 text-xs" />
      </label>

      {CONFIG_FIELDS[f.type].length > 0 && (
        <div className="grid gap-2 sm:grid-cols-2">
          {CONFIG_FIELDS[f.type].map((field) => field.kind === 'bool' ? (
            <label key={field.key} className="flex items-center justify-between gap-2 text-[11px] sm:col-span-2">
              <span>{field.label}</span>
              <Switch aria-label={field.label} checked={f.config[field.key] === true} onCheckedChange={(v) => setCfg(field.key, v)} />
            </label>
          ) : field.kind === 'select' ? (
            <label key={field.key} className="space-y-1 text-[11px]" htmlFor={fieldId(field.key)}>
              <span className="font-medium">{field.label}</span>
              <select id={fieldId(field.key)} className={SELECT_CLS} value={String(f.config[field.key] ?? field.options?.[0] ?? '')} onChange={(e) => setCfg(field.key, e.target.value)}>
                {field.options?.map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
            </label>
          ) : field.kind === 'textarea' ? (
            <label key={field.key} className="space-y-1 text-[11px] sm:col-span-2" htmlFor={fieldId(field.key)}>
              <span className="font-medium">{field.label}</span>
              <Textarea id={fieldId(field.key)} rows={3} className="text-xs font-mono" value={String(f.config[field.key] ?? '')} onChange={(e) => setCfg(field.key, e.target.value)} />
            </label>
          ) : (
            <label key={field.key} className="space-y-1 text-[11px]" htmlFor={fieldId(field.key)}>
              <span className="font-medium">{field.label}</span>
              <Input id={fieldId(field.key)} type={field.kind === 'number' ? 'number' : 'text'} className="h-8 text-xs" placeholder={field.placeholder}
                value={String(f.config[field.key] ?? '')} onChange={(e) => setCfg(field.key, e.target.value)} />
            </label>
          ))}
        </div>
      )}

      {SECRET_FIELDS[f.type].length > 0 && (
        <div className="space-y-2" data-testid="workspace-target-secrets">
          <p className="text-[11px] font-medium inline-flex items-center gap-1"><KeyRound className="size-3.5" aria-hidden /> Credentials (stored encrypted, never shown again)</p>
          {SECRET_FIELDS[f.type].map((s) => (
            <div key={s.key} className="space-y-1">
              <label className="flex flex-wrap items-center gap-2 text-[11px]" htmlFor={fieldId(`secret-${s.key}`)}>
                <span>{s.label}</span>
                {f.setSecrets[s.key] && !f.clear[s.key] && <Badge variant="success" className="text-[10px] px-1 py-0">Set</Badge>}
                {f.setSecrets[s.key] && (
                  <button type="button" className="text-[11px] text-muted-foreground underline" onClick={() => setF((p) => ({ ...p, clear: { ...p.clear, [s.key]: !p.clear[s.key] } }))}>
                    {f.clear[s.key] ? 'Keep' : 'Clear'}
                  </button>
                )}
              </label>
              {s.multiline ? (
                <Textarea id={fieldId(`secret-${s.key}`)} rows={3} className="text-xs font-mono" autoComplete="off" spellCheck={false} disabled={!!f.clear[s.key]}
                  placeholder={f.setSecrets[s.key] ? 'Set — leave empty to keep it' : ''} value={f.secrets[s.key] ?? ''}
                  onChange={(e) => setF((p) => ({ ...p, secrets: { ...p.secrets, [s.key]: e.target.value } }))} />
              ) : (
                <Input id={fieldId(`secret-${s.key}`)} type="password" className="h-8 text-xs" autoComplete="new-password" disabled={!!f.clear[s.key]}
                  placeholder={f.setSecrets[s.key] ? 'Set — leave empty to keep it' : ''} value={f.secrets[s.key] ?? ''}
                  onChange={(e) => setF((p) => ({ ...p, secrets: { ...p.secrets, [s.key]: e.target.value } }))} />
              )}
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="space-y-1 text-[11px]" htmlFor={fieldId('network')}>
          <span className="font-medium">Network for sessions here</span>
          <select id={fieldId('network')} className={SELECT_CLS} value={f.networkMode} onChange={(e) => set({ networkMode: e.target.value as FormState['networkMode'] })}>
            <option value="">Inherit (session, folder, admin default)</option>
            <option value="on">On by default (sessions may turn it off)</option>
            <option value="off">Always off (no session can turn it on)</option>
          </select>
        </label>
        {f.type !== 'local' && (
          <label className="space-y-1 text-[11px]" htmlFor={fieldId('runtime')}>
            <span className="font-medium">{f.type === 'kubernetes' ? 'RuntimeClass (gVisor / Kata)' : 'Sandbox runtime (runsc = gVisor, kata-runtime)'}</span>
            <Input id={fieldId('runtime')} list={fieldId('runtimes')} className="h-8 text-xs" placeholder={f.type === 'docker' ? 'admin default' : 'none'}
              value={f.sandboxRuntime} onChange={(e) => set({ sandboxRuntime: e.target.value })} />
            <datalist id={fieldId('runtimes')}>{runtimes.map((r) => <option key={r} value={r} />)}</datalist>
          </label>
        )}
      </div>
      <label className="flex items-center justify-between gap-2 text-[11px]">
        <span>Enabled (sessions and folders can pick it)</span>
        <Switch aria-label="Target enabled" checked={f.enabled} onCheckedChange={(v) => set({ enabled: v })} />
      </label>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button size="sm" className="h-7 px-2 text-xs" onClick={() => void save()} disabled={saving || !f.name.trim()}>
          {saving && <Loader2 className="size-3.5 animate-spin" />} {creating ? 'Add target' : 'Save'}
        </Button>
      </div>
    </div>
  );
}

function HostKeyBlock({ t, onChange }: { t: WorkspaceTarget; onChange: (t: WorkspaceTarget) => void }) {
  const [busy, setBusy] = useState(false);
  const [paste, setPaste] = useState('');
  const [showPaste, setShowPaste] = useState(false);
  const [compared, setCompared] = useState<string | null>(null);
  const hk = t.hostKey!;
  const run = async (fn: () => Promise<WorkspaceTarget>, ok: string) => {
    setBusy(true);
    try { onChange(await fn()); toast.success(ok); } catch (err) { toast.error(errorText(err, 'The host key step failed')); } finally { setBusy(false); }
  };
  return (
    <div className="space-y-1.5 rounded-md border border-border px-2 py-2" data-testid={`workspace-hostkey-${t.id}`}>
      <p className="text-[11px] font-medium inline-flex items-center gap-1"><KeyRound className="size-3.5" aria-hidden /> SSH host key</p>
      {hk.fingerprint ? (
        <p className="text-[11px] text-muted-foreground break-all">Pinned: <code className="font-mono text-foreground">{hk.fingerprint}</code></p>
      ) : (
        <p className="text-[11px] text-warn-ink">Not confirmed — Digby will not connect until you confirm the host key.</p>
      )}
      {hk.pending.length > 0 && (
        <ul className="space-y-1.5" aria-label="Scanned host keys awaiting confirmation">
          {hk.pending.map((k) => (
            <li key={k.fingerprint} className="space-y-1 rounded bg-muted/40 px-2 py-1.5 text-[11px]">
              <div className="break-all"><span className="text-muted-foreground">{k.type}</span> <code className="font-mono">{k.fingerprint}</code></div>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={compared === k.fingerprint} onChange={(e) => setCompared(e.target.checked ? k.fingerprint : null)} />
                <span>I compared this fingerprint with the server (<code className="font-mono">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>)</span>
              </label>
              <Button size="sm" className="h-7 px-2 text-xs" disabled={busy || compared !== k.fingerprint}
                onClick={() => void run(() => workspacesApi.confirmHostKey(t.id, k.fingerprint), 'Host key pinned')}>
                Confirm this fingerprint
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busy} onClick={() => void run(() => workspacesApi.scanHostKey(t.id), 'Host key scanned — compare the fingerprint, then confirm it')}>
          {busy && <Loader2 className="size-3.5 animate-spin" />} Scan host key
        </Button>
        <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setShowPaste((v) => !v)}>Paste a known_hosts line</Button>
      </div>
      {showPaste && (
        <div className="space-y-1">
          <Textarea aria-label="Pasted host key" rows={2} className="text-xs font-mono" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="spark.lan ssh-ed25519 AAAA…" />
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busy || !paste.trim()}
            onClick={() => void run(() => workspacesApi.scanHostKey(t.id, paste), 'Key read — compare the fingerprint, then confirm it')}>Read key</Button>
        </div>
      )}
    </div>
  );
}

export function WorkspacesSection() {
  const [view, setView] = useState<WorkspaceAdminView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [editing, setEditing] = useState<FormState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<WorkspaceTarget | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setView(await workspacesApi.adminList());
      setLoadError(null);
      setHidden(false);
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 403 || status === 404) setHidden(true);
      else setLoadError(errorText(err, 'Could not load the workspace targets.'));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const runtimes = useMemo(() => view?.docker.runtimes ?? [], [view]);
  if (hidden) return null;

  const replace = (t: WorkspaceTarget) => setView((v) => v ? { ...v, targets: v.targets.some((x) => x.id === t.id) ? v.targets.map((x) => (x.id === t.id ? t : x)) : [...v.targets, t].sort((a, b) => a.name.localeCompare(b.name)) } : v);

  const test = async (t: WorkspaceTarget) => {
    setBusy(t.id);
    try {
      const r = await workspacesApi.test(t.id);
      replace(r.target);
      if (r.ok) toast.success(`${t.name}: ${r.message}`); else toast.error(`${t.name}: ${r.message}`);
    } catch (err) { toast.error(errorText(err, 'The connection test failed')); } finally { setBusy(null); }
  };
  const remove = async (t: WorkspaceTarget) => {
    setBusy(t.id);
    try {
      await workspacesApi.remove(t.id);
      setView((v) => v ? { ...v, targets: v.targets.filter((x) => x.id !== t.id), settings: v.settings.defaultTargetId === t.id ? { ...v.settings, defaultTargetId: null } : v.settings } : v);
      toast.success(`Workspace target "${t.name}" deleted`);
    } catch (err) { toast.error(errorText(err, 'Could not delete the target')); } finally { setBusy(null); }
  };
  const saveSettings = async (patch: Partial<WorkspaceAdminView['settings']>) => {
    setBusy('settings');
    try {
      const settings = await workspacesApi.saveSettings(patch);
      setView((v) => (v ? { ...v, settings } : v));
      toast.success('Workspace defaults saved');
    } catch (err) { toast.error(errorText(err, 'Could not save the defaults')); } finally { setBusy(null); }
  };

  const row = (t: WorkspaceTarget) => (
    <li key={t.id} data-workspace-row={t.name} className="space-y-2 rounded-md bg-muted/40 px-3 py-3">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium">{t.name}</span>
            <Badge variant="outline" className="text-[10px] px-1 py-0">{KIND_LABEL[t.type]}</Badge>
            {!t.enabled && <Badge variant="outline" className="text-[10px] px-1 py-0">Disabled</Badge>}
            <NetworkOffBadge t={t} />
            {t.networkMode === 'off' && <Badge variant="warning" className="text-[10px] px-1 py-0"><WifiOff /> Network always off</Badge>}
            {t.sandboxRuntime && <Badge variant="info" className="text-[10px] px-1 py-0">{t.sandboxRuntimeLabel ?? t.sandboxRuntime}</Badge>}
          </div>
          {t.description && <p className="text-[11px] text-muted-foreground break-words">{t.description}</p>}
          <p className="text-[11px] text-muted-foreground">
            Used by {t.usage.sessions} session{t.usage.sessions === 1 ? '' : 's'} and {t.usage.projects} folder{t.usage.projects === 1 ? '' : 's'}
            {t.lastTest.at && <> · last test {t.lastTest.ok ? 'passed' : 'failed'}{t.lastTest.message ? `: ${t.lastTest.message}` : ''}</>}
          </p>
        </div>
        <span className="inline-flex shrink-0 flex-wrap items-center gap-1.5">
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busy !== null} onClick={() => void test(t)} aria-label={`Test ${t.name}`}>
            {busy === t.id && <Loader2 className="size-3.5 animate-spin" />} Test
          </Button>
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setEditing(formFrom(t))} aria-label={`Edit ${t.name}`}>Edit</Button>
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs text-destructive" onClick={() => setConfirmDelete(t)} aria-label={`Delete ${t.name}`}>Delete</Button>
        </span>
      </div>
      {t.type === 'ssh' && t.hostKey && <HostKeyBlock t={t} onChange={replace} />}
      {editing?.id === t.id && <TargetForm initial={editing} runtimes={runtimes} onCancel={() => setEditing(null)} onSaved={(n) => { replace(n); setEditing(null); }} />}
    </li>
  );

  return (
    <section className="rounded-lg border bg-card p-5 space-y-4" data-testid="workspaces-section" aria-labelledby="workspaces-section-title" aria-busy={loading}>
      <div className="flex flex-wrap items-center gap-2">
        <Boxes className="size-4 text-muted-foreground" aria-hidden />
        <h3 id="workspaces-section-title" className="text-sm font-semibold">Workspaces</h3>
        <button type="button" onClick={() => void load()} disabled={loading}
          className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted" aria-label="Refresh workspaces">
          {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          Refresh
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        Where coding runs execute. Docker (a container per session on this server) is the default; add an SSH host, a
        Kubernetes cluster or a remote Digby runner to run sessions on other machines. A folder or session picks its target.
        Network-off cuts a session&apos;s network (for untrusted repositories); a sandbox runtime adds gVisor or Kata isolation.
      </p>

      {loading && !view && !loadError ? (
        <div className="flex justify-center py-3" role="status" aria-label="Loading workspaces"><Loader2 className="size-4 animate-spin text-muted-foreground" /></div>
      ) : loadError && !view ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-xs" data-testid="workspaces-error">
          <span className="text-destructive">{loadError}</span>
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void load()}>Retry</Button>
        </div>
      ) : view ? (
        <>
          <div className="space-y-2 rounded-md border border-border px-3 py-3" data-testid="workspaces-defaults">
            <p className="text-[12px] font-medium">Defaults</p>
            <label className="block space-y-1 text-[11px]" htmlFor="ws-default-target">
              <span>Default target (sessions and folders that pick none)</span>
              <select id="ws-default-target" className={SELECT_CLS} value={view.settings.defaultTargetId ?? ''} disabled={busy === 'settings'}
                onChange={(e) => void saveSettings({ defaultTargetId: e.target.value || null })}>
                <option value="">Docker (default)</option>
                {view.targets.filter((t) => t.enabled).map((t) => <option key={t.id} value={t.id}>{t.name} ({KIND_LABEL[t.type]})</option>)}
              </select>
            </label>
            <label className="flex items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1"><WifiOff className="size-3.5" aria-hidden /> Network off for imported repositories (a folder or session can still turn it on)</span>
              <Switch aria-label="Network off for imported repositories" checked={view.settings.untrustedNetworkOff} disabled={busy === 'settings'}
                onCheckedChange={(v) => void saveSettings({ untrustedNetworkOff: v })} />
            </label>
            <label className="block space-y-1 text-[11px]" htmlFor="ws-docker-runtime">
              <span>Docker sandbox runtime (for Docker targets without their own)</span>
              <select id="ws-docker-runtime" className={SELECT_CLS} value={view.settings.dockerRuntime ?? ''} disabled={busy === 'settings'}
                onChange={(e) => void saveSettings({ dockerRuntime: e.target.value || null })}>
                <option value="">Default (runc)</option>
                {[...new Set([...runtimes.filter((r) => r !== 'runc' && !r.startsWith('io.containerd.runc')), ...(view.settings.dockerRuntime ? [view.settings.dockerRuntime] : [])])].map((r) => (
                  <option key={r} value={r}>{r}{runtimes.includes(r) ? '' : ' (not detected)'}</option>
                ))}
              </select>
            </label>
            <p className="text-[11px] text-muted-foreground" data-testid="workspaces-runtimes">
              {view.docker.runtimes
                ? `Runtimes this Docker daemon offers: ${view.docker.runtimes.join(', ') || 'none reported'}. A configured runtime that is missing stops the session with a clear error — it never falls back to runc.`
                : view.docker.containerMode
                  ? 'This server process cannot reach the Docker daemon to list its runtimes.'
                  : 'Container mode is off on this server (CODING_CONTAINER_MODE): commands run on the host, and network-off needs an unprivileged network namespace there.'}
            </p>
          </div>

          {view.targets.length === 0 ? (
            <p className="rounded-md bg-muted/40 px-3 py-3 text-xs text-muted-foreground" data-testid="workspaces-empty">
              No extra targets yet — every session runs in its Docker container on this server.
            </p>
          ) : (
            <ul className="space-y-1.5" aria-label="Workspace targets">{view.targets.map(row)}</ul>
          )}

          {editing && editing.id === null ? (
            <TargetForm initial={editing} runtimes={runtimes} onCancel={() => setEditing(null)} onSaved={(n) => { replace(n); setEditing(null); }} />
          ) : (
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setEditing(blankForm())}><Plus className="size-3.5" /> Add target</Button>
          )}
        </>
      ) : null}

      <AlertDialog open={confirmDelete !== null} onOpenChange={(open) => { if (!open) setConfirmDelete(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete the workspace target &quot;{confirmDelete?.name}&quot;?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmDelete && (confirmDelete.usage.sessions || confirmDelete.usage.projects)
                ? `${confirmDelete.usage.sessions} session(s) and ${confirmDelete.usage.projects} folder(s) use it; they fall back to their folder's target or the default. `
                : ''}
              Its stored credentials are deleted with it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { const t = confirmDelete; setConfirmDelete(null); if (t) void remove(t); }}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

export default WorkspacesSection;
