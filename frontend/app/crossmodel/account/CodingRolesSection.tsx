'use client';

/**
 * Admin → Settings → "Worker roles" (ENG-8). The coding agent's worker
 * subagents (planner, explorer, coder, reviewer, …) are DEFINITIONS: a prompt,
 * a tool allow list, a model seat, a permission posture and a step limit. This
 * panel lists the effective roles (built-in / overridden / custom) and edits a
 * definition as JSON — the same format as the shipped builtin-roles.json — so
 * an admin can override a built-in or add a custom role without a deploy.
 *
 * The backend validates every save with the schema that loads the built-ins and
 * refuses anything past the worker ceiling (publish, delegate, device input,
 * connector writes, an orchestrator-only or unknown tool, an unknown model
 * seat); its 400 text is shown in the editor. Restore puts one built-in back;
 * "Restore built-ins" drops every override at once (custom roles stay).
 * Self-loading; hides itself on a backend that predates the route.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Users, Loader2, RefreshCw, Plus, RotateCcw, Pencil, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { codingRolesApi, type CodingRolesView, type CodingRoleView } from '@/lib/api/coding-roles';
import { SOURCE_LABEL, SEAT_LABEL, postureSummary, newRoleTemplate, definitionText, parseRoleJson, hasBuiltinOverrides } from '@/lib/coding-roles';

type Editing = { name: string | null; text: string };
type Confirm = { title: string; body: string; action: string; run: () => Promise<CodingRolesView> };

const errorText = (err: any, fallback: string): string =>
  err?.response?.data?.error || err?.response?.data?.message || err?.message || fallback;

export function CodingRolesSection() {
  const [view, setView] = useState<CodingRolesView | null>(null);
  const [loading, setLoading] = useState(true);
  const [missing, setMissing] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setView(await codingRolesApi.get());
      setMissing(false);
    } catch {
      setMissing(true); // an older backend without the route, or not an admin — the panel hides
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (missing) return null;

  const openEditor = (role: CodingRoleView | null) => {
    setSaveError(null);
    setEditing(role ? { name: role.name, text: definitionText(role) } : { name: null, text: definitionText(newRoleTemplate(view ?? { roles: [] })) });
  };

  const save = async () => {
    if (!editing) return;
    const parsed = parseRoleJson(editing.text, editing.name);
    if (!parsed.ok) { setSaveError(parsed.error); return; }
    setBusy(true);
    try {
      setView(await codingRolesApi.save(parsed.name, parsed.definition));
      setEditing(null);
      setSaveError(null);
      toast.success(`Worker role "${parsed.name}" saved — new runs use it within 30 s.`);
    } catch (err) {
      setSaveError(errorText(err, 'Failed to save the role'));
    } finally {
      setBusy(false);
    }
  };

  const runConfirmed = async () => {
    const c = confirm;
    setConfirm(null);
    if (!c) return;
    setBusy(true);
    try {
      setView(await c.run());
      toast.success(c.action === 'Restore all' ? 'Built-in worker roles restored.' : 'Done.');
    } catch (err) {
      toast.error(errorText(err, 'The change failed'));
    } finally {
      setBusy(false);
    }
  };

  const askRestore = (r: CodingRoleView) => setConfirm({
    title: `Restore the built-in "${r.name}"?`,
    body: 'The override is deleted and the shipped definition (prompt, tools, model seat, permissions) applies again to workers dispatched from now on.',
    action: 'Restore',
    run: () => codingRolesApi.remove(r.name),
  });
  const askDelete = (r: CodingRoleView) => setConfirm({
    title: `Delete the custom role "${r.name}"?`,
    body: 'The orchestrator can no longer delegate to it. A worker already running keeps going.',
    action: 'Delete',
    run: () => codingRolesApi.remove(r.name),
  });
  const askRestoreAll = () => setConfirm({
    title: 'Restore every built-in role?',
    body: 'Every built-in override is deleted in one step; custom roles are kept.',
    action: 'Restore all',
    run: () => codingRolesApi.restoreBuiltins(),
  });

  const row = (r: CodingRoleView) => (
    <li key={r.name} data-role-row={r.name} className="flex flex-wrap items-start gap-2 rounded-md bg-muted/40 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <code className="text-xs font-mono">{r.name}</code>
          <span className="text-xs text-muted-foreground">{r.label}</span>
          <Badge variant={r.source === 'builtin' ? 'outline' : r.source === 'override' ? 'warning' : 'info'} className="text-[10px] px-1 py-0" data-testid={`role-source-${r.name}`}>
            {SOURCE_LABEL[r.source]}
          </Badge>
        </div>
        <p className="text-[11px] text-muted-foreground break-words">{r.description}</p>
        <p className="text-[11px]">
          {postureSummary(r.permissions)} · {SEAT_LABEL[r.modelRole] ?? r.modelRole} · {r.maxSteps} steps · {r.tools.length} tools
        </p>
      </div>
      <span className="inline-flex gap-1 shrink-0">
        <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => openEditor(r)} disabled={busy} aria-label={`Edit ${r.name}`}>
          <Pencil className="size-3 mr-1" />Edit
        </Button>
        {r.source === 'override' && (
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => askRestore(r)} disabled={busy} aria-label={`Restore ${r.name}`}>
            <RotateCcw className="size-3 mr-1" />Restore
          </Button>
        )}
        {r.source === 'custom' && (
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => askDelete(r)} disabled={busy} aria-label={`Delete ${r.name}`}>
            <Trash2 className="size-3 mr-1" />Delete
          </Button>
        )}
      </span>
    </li>
  );

  const customCount = view?.roles.filter((r) => r.source === 'custom').length ?? 0;
  const atCap = !!view && customCount >= view.catalog.limits.maxCustomRoles;

  return (
    <div className="rounded-lg border bg-card p-5 space-y-4" data-testid="coding-roles-section">
      <div className="flex flex-wrap items-center gap-2">
        <Users className="size-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold">Worker roles</h3>
        <span className="ml-auto inline-flex gap-1">
          {view && hasBuiltinOverrides(view) && (
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={askRestoreAll} disabled={busy}>
              <RotateCcw className="size-3 mr-1" />Restore built-ins
            </Button>
          )}
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => openEditor(null)} disabled={busy || !view || atCap}>
            <Plus className="size-3 mr-1" />Add custom role
          </Button>
          <button type="button" onClick={() => void load()} disabled={loading}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted" aria-label="Refresh worker roles">
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          </button>
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        The workers the coding agent delegates to. Each role is a prompt, a tool list, a model seat, a permission posture and a step limit.
        Override a built-in or add your own; new runs pick a change up within 30 s. A worker can never publish (push / open a PR),
        delegate, drive a paired device or write through a connector, and the session&apos;s permission mode still applies to everything it does.
      </p>

      {loading && !view ? (
        <div className="flex justify-center py-3"><Loader2 className="size-4 animate-spin text-muted-foreground" /></div>
      ) : view ? (
        <>
          <ul className="space-y-1.5">{view.roles.map(row)}</ul>
          {view.rejected.length > 0 && (
            <p className="text-[11px] text-warning break-words" data-testid="coding-roles-rejected">
              Ignored (no longer valid): {view.rejected.map((x) => `${x.name} — ${x.errors[0]}`).join('; ')}
            </p>
          )}
          {atCap && <p className="text-[11px] text-muted-foreground">At most {view.catalog.limits.maxCustomRoles} custom roles — delete one to add another.</p>}
        </>
      ) : null}

      {editing && view && (
        <div className="space-y-2 rounded-md border p-3" data-testid="coding-role-editor">
          <p className="text-xs font-medium">{editing.name ? `Edit "${editing.name}"` : 'New custom role'} — JSON definition</p>
          <textarea
            aria-label="Role definition (JSON)"
            className="w-full min-h-[18rem] rounded-md border bg-background p-2 font-mono text-[11px] leading-snug"
            spellCheck={false}
            value={editing.text}
            onChange={(e) => setEditing({ ...editing, text: e.target.value })}
          />
          <p className="text-[11px] text-muted-foreground break-words">
            tools: tool names or groups — {Object.keys(view.catalog.toolGroups).map((g) => `@${g}`).join(', ')}.
            {' '}modelRole: {view.catalog.modelRoles.join(', ')}. limits.maxSteps ≤ {view.catalog.limits.maxSteps}.
            {' '}permissions: writesWorktree, runCommands, web (none | read | full), connectors (none | read), editPlan, chatLane; publish / delegate stay false and deviceInput stays &quot;observe&quot;.
          </p>
          {saveError && <p className="text-[11px] text-destructive break-words" role="alert" data-testid="coding-role-error">{saveError}</p>}
          <div className="flex gap-1.5">
            <Button size="sm" onClick={() => void save()} disabled={busy} data-testid="coding-role-save">
              {busy && <Loader2 className="size-3.5 animate-spin mr-1" />}Save
            </Button>
            <Button size="sm" variant="outline" onClick={() => { setEditing(null); setSaveError(null); }} disabled={busy}>Cancel</Button>
          </div>
        </div>
      )}

      <AlertDialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirm?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void runConfirmed()}>{confirm?.action}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export default CodingRolesSection;
