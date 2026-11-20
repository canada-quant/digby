'use client';

/**
 * The run-target pickers (ENG-11) with the network-off badge (SEC-9).
 *
 *   SessionWorkspaceTargetGroup  the session settings pane: which workspace
 *                                target this session runs on and its network
 *                                (inherit / on / off), with the EFFECTIVE result
 *                                — target, "Network off" badge and why, the
 *                                sandbox runtime, and a warning when the target
 *                                cannot enforce network-off (runs refuse there)
 *   ProjectWorkspaceTargetPicker the folder row in the Overview panel: the
 *                                folder's target + network, inherited by its
 *                                sessions
 *
 * Owner-only on the server; both self-load and hide on 403/404 (a viewer, or a
 * backend without the route). A change applies from the next command.
 */

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, ShieldAlert, WifiOff } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  workspacesApi, KIND_LABEL, NETWORK_SOURCE_LABEL,
  type NetworkMode, type ProjectWorkspaceView, type SessionWorkspaceView, type WorkspaceTargetOption,
} from '@/lib/api/workspaces';

const errorText = (err: any, fallback: string): string => err?.response?.data?.error || err?.message || fallback;
const SELECT_CLS = 'w-full h-7 rounded border border-border bg-transparent px-1 text-xs';

/** The "Network off" badge — shown wherever a target or session is network-off. */
export function NetworkOffBadge({ title }: { title?: string }) {
  return (
    <Badge variant="warning" className="text-[10px] px-1 py-0" title={title} data-testid="network-off-badge">
      <WifiOff aria-hidden /> Network off
    </Badge>
  );
}

function optionLabel(o: WorkspaceTargetOption): string {
  const bits = [KIND_LABEL[o.type]];
  if (o.networkMode === 'off') bits.push('network always off');
  else if (o.networkOff === 'unsupported') bits.push('cannot enforce network-off');
  if (o.sandboxRuntime) bits.push(o.sandboxRuntime);
  return `${o.name} (${bits.join(' · ')})`;
}

export function SessionWorkspaceTargetGroup({ sessionId }: { sessionId: string }) {
  const [view, setView] = useState<SessionWorkspaceView | null>(null);
  const [hidden, setHidden] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    setView(null); setHidden(false);
    workspacesApi.session(sessionId)
      .then((v) => { if (alive) setView(v); })
      .catch(() => { if (alive) setHidden(true); });
    return () => { alive = false; };
  }, [sessionId]);
  if (hidden) return null;
  const save = async (patch: { targetId?: string | null; networkMode?: NetworkMode | null }) => {
    setSaving(true);
    try {
      setView(await workspacesApi.setSession(sessionId, patch));
      toast.success('Run target updated — applies from the next command');
    } catch (err) {
      toast.error(errorText(err, 'Could not change the run target'));
    } finally { setSaving(false); }
  };
  const e = view?.effective;
  return (
    <section className="px-3 py-3 border-b border-border last:border-b-0" data-testid="session-workspace-target">
      <h3 className="text-[12px] font-medium text-ink-3 mb-2">Run target</h3>
      {!view || !e ? (
        <div className="px-2 text-xs text-muted-foreground inline-flex items-center gap-1.5"><Loader2 className="size-3.5 animate-spin" /> Loading…</div>
      ) : (
        <div className="space-y-2 px-2">
          <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="session-workspace-effective">
            <span className="text-muted-foreground">Runs on</span>
            <span className="font-medium">{e.name}</span>
            <Badge variant="outline" className="text-[10px] px-1 py-0">{KIND_LABEL[e.type]}</Badge>
            {e.network === 'off' && <NetworkOffBadge title={NETWORK_SOURCE_LABEL[e.networkSource] ?? e.networkSource} />}
            {e.runtime && <Badge variant="info" className="text-[10px] px-1 py-0">{e.runtimeLabel ?? e.runtime}</Badge>}
          </div>
          {e.network === 'off' && (
            <p className="text-[11px] text-muted-foreground">Network off: {NETWORK_SOURCE_LABEL[e.networkSource] ?? e.networkSource}{e.networkLocked ? ' (an admin set it — it cannot be turned on here)' : ''}. Package installs fail fast; only localhost works.</p>
          )}
          {e.networkOffUnenforceable && (
            <p className="text-[11px] text-destructive inline-flex items-start gap-1" role="alert"><ShieldAlert className="size-3.5 shrink-0 mt-px" aria-hidden /> {e.name} cannot enforce network-off, so runs here will refuse to start. Pick another target or turn network on.</p>
          )}
          {e.problem && <p className="text-[11px] text-destructive" role="alert">{e.problem}</p>}
          <label className="block space-y-1 text-[11px]" htmlFor={`session-target-${sessionId}`}>
            <span className="text-muted-foreground">Target</span>
            <select id={`session-target-${sessionId}`} className={SELECT_CLS} value={view.targetId ?? ''} disabled={saving}
              onChange={(ev) => void save({ targetId: ev.target.value || null })}>
              <option value="">Inherit ({view.project?.targetId ? 'the folder’s target' : 'the default'})</option>
              {view.options.filter((o) => o.id !== null).map((o) => <option key={o.id!} value={o.id!}>{optionLabel(o)}</option>)}
            </select>
          </label>
          <label className="block space-y-1 text-[11px]" htmlFor={`session-network-${sessionId}`}>
            <span className="text-muted-foreground">Network</span>
            <select id={`session-network-${sessionId}`} className={SELECT_CLS} value={view.networkMode ?? ''} disabled={saving}
              onChange={(ev) => void save({ networkMode: (ev.target.value || null) as NetworkMode | null })}>
              <option value="">Inherit{view.admin.untrustedNetworkOff ? ' (imported repositories: off)' : ''}</option>
              <option value="on">On</option>
              <option value="off">Off — for untrusted code</option>
            </select>
          </label>
        </div>
      )}
      <p className="mt-2 text-[11px] leading-snug text-muted-foreground/80">Where this session&apos;s commands run. Network off cuts the internet for its commands; the change applies from the next command.</p>
    </section>
  );
}

export function ProjectWorkspaceTargetPicker({ projectId }: { projectId: string }) {
  const [view, setView] = useState<ProjectWorkspaceView | null>(null);
  const [hidden, setHidden] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    setView(null); setHidden(false);
    workspacesApi.project(projectId).then((v) => { if (alive) setView(v); }).catch(() => { if (alive) setHidden(true); });
    return () => { alive = false; };
  }, [projectId]);
  if (hidden) return null;
  const save = async (patch: { targetId?: string | null; networkMode?: NetworkMode | null }) => {
    setSaving(true);
    try { setView(await workspacesApi.setProject(projectId, patch)); toast.success('Folder run target updated — applies to its sessions from their next command'); }
    catch (err) { toast.error(errorText(err, 'Could not change the folder run target')); }
    finally { setSaving(false); }
  };
  const target = view?.options.find((o) => o.id === view.targetId) ?? null;
  const networkOff = view && (view.networkMode === 'off' || target?.networkMode === 'off' || (view.networkMode === null && view.admin.untrustedNetworkOff && view.imported));
  return (
    <div className="flex justify-between gap-2 items-center" data-testid="project-workspace-target">
      <dt className="inline-flex items-center gap-1">Runs on {networkOff && <NetworkOffBadge />}</dt>
      <dd className="min-w-0 flex gap-1">
        {!view ? <span className="text-xs text-muted-foreground">…</span> : (
          <>
            <select aria-label="Folder run target" className="max-w-[120px] h-6 rounded border border-border bg-transparent px-1 text-xs truncate" value={view.targetId ?? ''} disabled={saving}
              onChange={(e) => void save({ targetId: e.target.value || null })}>
              <option value="">Default</option>
              {view.options.filter((o) => o.id !== null).map((o) => <option key={o.id!} value={o.id!}>{optionLabel(o)}</option>)}
            </select>
            <select aria-label="Folder network" className="max-w-[90px] h-6 rounded border border-border bg-transparent px-1 text-xs" value={view.networkMode ?? ''} disabled={saving}
              onChange={(e) => void save({ networkMode: (e.target.value || null) as NetworkMode | null })}>
              <option value="">Net: inherit</option>
              <option value="on">Net: on</option>
              <option value="off">Net: off</option>
            </select>
          </>
        )}
      </dd>
    </div>
  );
}
