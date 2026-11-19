'use client';

/**
 * Admin → Settings → "Plugins" (ENG-9). Lists the instance plugins found in the
 * server's plugin directory (DIGBY_PLUGINS_DIR): name, version, status, the
 * hooks each one runs and the tools it offers, with a switch to enable or
 * disable it. Plugins are installed by the admin on the server — there is no
 * upload here.
 *
 * Enabling asks first (a plugin's hooks run inside the backend) and pins the
 * plugin's current files; disabling is immediate. A plugin whose files changed
 * since it was enabled shows "Changed since enabled" and can be enabled again.
 * States: loading, error (with retry), plugins off on the server, no plugins,
 * the list. Self-loading; hides itself for a non-admin or a backend that
 * predates the route.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Puzzle, Loader2, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  pluginsApi, PLUGIN_STATUS_LABEL, HOOK_POINT_LABEL,
  type PluginEntry, type PluginStatus, type PluginsView,
} from '@/lib/api/plugins';

const STATUS_VARIANT: Record<PluginStatus, 'success' | 'outline' | 'warning' | 'destructive'> = {
  enabled: 'success',
  disabled: 'outline',
  changed: 'warning',
  invalid: 'destructive',
  missing: 'warning',
};

const errorText = (err: any, fallback: string): string =>
  err?.response?.data?.error || err?.response?.data?.message || err?.message || fallback;

export function PluginsSection() {
  const [view, setView] = useState<PluginsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmEnable, setConfirmEnable] = useState<PluginEntry | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setView(await pluginsApi.get());
      setLoadError(null);
      setHidden(false);
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 403 || status === 404) setHidden(true); // not an admin, or a backend without the route
      else setLoadError(errorText(err, 'Could not load the plugins.'));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (hidden) return null;

  const setEnabled = async (p: PluginEntry, enabled: boolean) => {
    setBusy(p.name);
    try {
      setView(await pluginsApi.setEnabled(p.name, enabled));
      toast.success(enabled ? `Plugin "${p.name}" enabled — new runs use it within 30 s.` : `Plugin "${p.name}" disabled.`);
    } catch (err) {
      toast.error(errorText(err, `Could not ${enabled ? 'enable' : 'disable'} "${p.name}"`));
    } finally {
      setBusy(null);
    }
  };

  const onToggle = (p: PluginEntry, next: boolean) => {
    if (next) setConfirmEnable(p); // enabling asks first: the hooks run inside the backend
    else void setEnabled(p, false);
  };

  const row = (p: PluginEntry) => {
    const canToggle = p.status !== 'invalid' && p.status !== 'missing';
    const staleEntry = p.status === 'changed' || p.status === 'missing';
    return (
      <li key={p.name} data-plugin-row={p.name} className="space-y-2 rounded-md bg-muted/40 px-3 py-3">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <code className="text-xs font-mono">{p.name}</code>
              {p.version && <span className="text-xs text-muted-foreground">v{p.version}</span>}
              <Badge variant={STATUS_VARIANT[p.status]} className="text-[10px] px-1 py-0" data-testid={`plugin-status-${p.name}`}>
                {PLUGIN_STATUS_LABEL[p.status]}
              </Badge>
            </div>
            {p.description && <p className="text-[11px] text-muted-foreground break-words">{p.description}</p>}
          </div>
          <span className="inline-flex shrink-0 items-center gap-2">
            {staleEntry && (
              <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void setEnabled(p, false)} disabled={busy !== null} aria-label={`Disable ${p.name}`}>
                Disable
              </Button>
            )}
            {canToggle && (
              <Switch
                aria-label={`Enable plugin ${p.name}`}
                checked={p.status === 'enabled'}
                disabled={busy !== null}
                onCheckedChange={(v) => onToggle(p, v)}
              />
            )}
            {busy === p.name && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-label="Saving" />}
          </span>
        </div>
        {p.errors.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-destructive break-words" data-testid={`plugin-errors-${p.name}`}>
            {p.errors.map((e) => <li key={e}>{e}</li>)}
          </ul>
        )}
        {p.hooks.length > 0 && (
          <div className="space-y-0.5">
            <p className="text-[11px] font-medium">Hooks</p>
            <ul className="space-y-0.5 text-[11px] text-muted-foreground" data-testid={`plugin-hooks-${p.name}`}>
              {p.hooks.map((h) => (
                <li key={`${h.point}:${h.module}:${h.export}`} className="break-words">
                  <span className="text-foreground">{HOOK_POINT_LABEL[h.point]}</span>
                  {' — '}<code className="font-mono">{h.module}#{h.export}</code>
                  {' · '}{h.timeoutMs} ms timeout
                  {h.required && <> · <span className="text-warn-ink">required (fails closed)</span></>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {p.tools.length > 0 && (
          <div className="space-y-0.5">
            <p className="text-[11px] font-medium">Tools</p>
            <ul className="space-y-0.5 text-[11px] text-muted-foreground" data-testid={`plugin-tools-${p.name}`}>
              {p.tools.map((t) => (
                <li key={t.exposedName} className="break-words">
                  <code className="font-mono text-foreground">{t.exposedName}</code>
                  {' · '}{t.kind === 'prompt' ? 'prompt' : 'endpoint'}
                  {' · '}{t.readOnly ? 'read-only' : 'changes data'}
                  {t.endpoint && <> · {t.endpoint}</>}
                  {' — '}{t.description}
                </li>
              ))}
            </ul>
          </div>
        )}
      </li>
    );
  };

  return (
    <section className="rounded-lg border bg-card p-5 space-y-4" data-testid="plugins-section" aria-labelledby="plugins-section-title" aria-busy={loading}>
      <div className="flex flex-wrap items-center gap-2">
        <Puzzle className="size-4 text-muted-foreground" aria-hidden />
        <h3 id="plugins-section-title" className="text-sm font-semibold">Plugins</h3>
        <button type="button" onClick={() => void load()} disabled={loading}
          className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted" aria-label="Refresh plugins">
          {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          Refresh
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        Plugins add hooks around the agent&apos;s tool and model calls, and extra tools. You install them on the server
        (the plugin directory); each one stays off until you enable it here, and enabling pins its current files.
        A hook can deny or adjust a call but never approve one: the permission mode and approvals still apply.
      </p>

      {loading && !view && !loadError ? (
        <div className="flex justify-center py-3" role="status" aria-label="Loading plugins">
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        </div>
      ) : loadError && !view ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-xs" data-testid="plugins-error">
          <span className="text-destructive">{loadError}</span>
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void load()}>Retry</Button>
        </div>
      ) : view && !view.configured ? (
        <p className="rounded-md bg-muted/40 px-3 py-3 text-xs text-muted-foreground" data-testid="plugins-off">
          Plugins are off on this server. To turn them on, set <code className="font-mono">DIGBY_PLUGINS_DIR</code> (in
          the self-host stack: <code className="font-mono">DIGBY_PLUGINS_DIR=/app/plugins</code>, which reads{' '}
          <code className="font-mono">./plugins</code> next to the compose file) and restart. See the Plugins guide in Help.
        </p>
      ) : view ? (
        <>
          {view.rootError && <p className="text-[11px] text-warn-ink break-words" role="alert">{view.rootError}</p>}
          {view.problems.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-warn-ink break-words" data-testid="plugins-problems" role="alert">
              {view.problems.map((x) => <li key={x}>Not running — {x}</li>)}
            </ul>
          )}
          {view.plugins.length === 0 ? (
            <p className="rounded-md bg-muted/40 px-3 py-3 text-xs text-muted-foreground" data-testid="plugins-empty">
              No plugins installed. Copy a plugin folder (with its <code className="font-mono">digby-plugin.json</code>) into{' '}
              <code className="font-mono">{view.dir}</code>, then refresh.
            </p>
          ) : (
            <ul className="space-y-1.5" aria-label="Installed plugins">{view.plugins.map(row)}</ul>
          )}
        </>
      ) : null}

      <AlertDialog open={confirmEnable !== null} onOpenChange={(open) => { if (!open) setConfirmEnable(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Enable the plugin &quot;{confirmEnable?.name}&quot;?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmEnable && confirmEnable.hooks.length > 0
                ? `Its ${confirmEnable.hooks.length} hook${confirmEnable.hooks.length === 1 ? '' : 's'} run inside the Digby backend with the server's permissions, on every run. Enable only code you have read. `
                : 'It adds tools only — no code runs inside the backend. '}
              {confirmEnable && confirmEnable.tools.length > 0 ? `It offers ${confirmEnable.tools.length} tool${confirmEnable.tools.length === 1 ? '' : 's'} to the agent. ` : ''}
              The plugin&apos;s current files are pinned: if they change, it stops until you enable it again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { const p = confirmEnable; setConfirmEnable(null); if (p) void setEnabled(p, true); }}>Enable</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

export default PluginsSection;
