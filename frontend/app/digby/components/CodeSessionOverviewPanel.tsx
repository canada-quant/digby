'use client';

/**
 * The coding session's Overview workspace panel (OverviewPanel) with its badges, the project agent picker and
 * the todo / status vocabulary. Split out of CodeSessionView.tsx (SEC-10, 2026-11-20; a pure move);
 * CodeSessionView.tsx re-exports OverviewPanel.
 */

/**
 * CodeSessionView — the coding experience as a COMPONENT of the main chat page
 * (One-Digby consolidation C3, 2026-07-15). Replaces the standalone
 * /digby/code page: the main sidebar owns navigation; this renders the
 * session header, agent transcript, composer, and the Overview workspace panel
 * for a chat that is code-CAPABLE (P5-B: satellite attached or folder-chain
 * workspace — the retired mode === 'code' marker is gone). Ported from code/page.tsx (now deleted).
 */
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { codingApi, CodingProject, CodingSession, PermissionMode, CodingPlan, PlanStep, TodoStatus, PREVIEW_CROSS_ORIGIN } from '@/lib/api/coding';
import { projectsApi } from '@/lib/api/digby';
import { modelEndpointsApi, isChatCapableModel } from '@/lib/api/model-endpoints';
import { displayModelId } from '@/lib/model-alias';
import { ElapsedTimer } from './LiveRunStatus';
import { ScheduleCountLine } from './SchedulesSection';
import { SessionProjectPulse } from './ProjectPulse';
import { useMinimalView } from '@/lib/view-mode';
import { ProjectWorkspaceTargetPicker } from './WorkspaceTargetPicker';
import {
  Plus, GitBranch, FolderGit2, X, Check, ListChecks, Play, Target, Pencil, Trash2, Circle, CircleDot,
  CheckCircle2, Ban, Lock, Eye, RefreshCw, ExternalLink, Gauge, Users,
} from 'lucide-react';
import type { LiveContext, SessionUsage, ProcRow, LiveLoop } from './code-session-types';

const MODE_LABEL: Record<PermissionMode, string> = { auto: 'Auto', plan: 'Plan', ask: 'Ask' };

const fmtTok = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n));
const fmtUsd = (n: number) => n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(3)}`;
// ElapsedTimer (the isolated 1 s clock) lives in ./LiveRunStatus with the live
// bubble's status row since 2026-09-27 — imported above.

// ── Overview section (project info · context · goal · todos · preview) ───────
const TODO_ICON: Record<TodoStatus, typeof Circle> = {
  pending: Circle, in_progress: CircleDot, completed: CheckCircle2, blocked: Ban,
};
const TODO_ICON_COLOR: Record<TodoStatus, string> = {
  pending: 'text-muted-foreground', in_progress: 'text-ink-2', completed: 'text-success-accent', blocked: 'text-warn-ink',
};
const NEXT_STATUS: Record<TodoStatus, TodoStatus> = {
  pending: 'in_progress', in_progress: 'completed', completed: 'pending', blocked: 'pending',
};

function ProviderBadge({ provider }: { provider: string }) {
  const label = provider === 'github' ? 'GitHub' : provider === 'local' || provider === 'blank' ? 'Workspace' : provider === 'git' ? 'Git URL' : provider;
  return <span className="text-[12px] border border-border rounded px-1.5 py-0.5 text-ink-3">{label}</span>;
}

/** ENG-12: the session works on the user's local checkout through the Digby CLI (tools run on their machine). */
function ClientBadge({ root }: { root: string }) {
  return (
    <span
      className="text-[12px] font-mono border border-line rounded px-1.5 py-0.5 bg-hover text-ink-2"
      title={`Runs on a local checkout (${root}) through the Digby CLI — start it from that terminal: digby code --local`}
      data-testid="client-badge"
    >
      client
    </span>
  );
}

/** Project-level coding AGENT picker (owner ask 2026-09-04): writes the
 *  folder's codingModel setting via the projects API. The override wins over
 *  the session's stamped model on the NEXT run (run-executor swap), so
 *  changing it here re-points EXISTING sessions in this folder too. Options:
 *  built-ins + [coding]-flagged registry endpoint models (the registry list
 *  is ADMIN-only — a 403 just keeps the built-in list). Editors+; a viewer's
 *  save 404s server-side and toasts. */
const AGENT_PICKER_BUILT_INS = ['glm-5.3', 'deepseek-flash', 'kimi-k3'];
function ProjectAgentPicker({ projectId, sessionModel }: { projectId: string; sessionModel: string }) {
  const [value, setValue] = useState<string | null>(null); // null = loading → static fallback
  const [registry, setRegistry] = useState<Array<{ id: string; name: string }>>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    setValue(null);
    projectsApi.get(projectId)
      // Display-normalize a stored LEGACY pick (glm-5.2, deepseek-v4-pro…) so it
      // selects its current option instead of falling to "Default"; writes are
      // unchanged (the run path aliases the stored id forward itself).
      .then(d => { if (alive) setValue(displayModelId((d as any).codingModel || '')); })
      .catch(() => { if (alive) setValue(''); });
    modelEndpointsApi.list()
      .then(eps => {
        if (!alive) return;
        setRegistry(eps.filter(e => e.enabled).flatMap(e =>
          // 2026-09-27: every CHAT-capable model (kind: chat), not only the legacy [coding] flag.
          e.models.filter(m => isChatCapableModel(m)).map(m => ({ id: `${e.label}:${m.id}`, name: `${e.label} · ${m.displayName || m.id}` }))));
      })
      .catch(() => { /* non-admin (403) or offline — built-ins only */ });
    return () => { alive = false; };
  }, [projectId]);
  const save = async (next: string) => {
    const prev = value;
    setValue(next);
    setSaving(true);
    try {
      await projectsApi.update(projectId, { codingModel: next });
      toast.success(next ? 'Folder coding agent updated — applies from the next run' : 'Folder coding agent reset to the default');
    } catch (err: any) {
      setValue(prev);
      toast.error(err?.response?.data?.error || 'Failed to update the coding agent');
    } finally {
      setSaving(false);
    }
  };
  if (value === null) return <dd className="truncate">{sessionModel}</dd>;
  return (
    <dd className="min-w-0">
      <select
        value={value}
        onChange={e => save(e.target.value)}
        disabled={saving}
        aria-label="Folder coding agent"
        title="The coding agent for this folder — the override applies to every session here from its next run."
        className="w-full max-w-[170px] h-6 rounded border border-border bg-transparent px-1 text-xs truncate"
      >
        <option value="">Default ({sessionModel})</option>
        <optgroup label="Built-in models">
          {AGENT_PICKER_BUILT_INS.map(id => <option key={id} value={id}>{id}</option>)}
        </optgroup>
        {registry.length > 0 && (
          <optgroup label="Custom endpoints">
            {registry.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
          </optgroup>
        )}
      </select>
    </dd>
  );
}

const STATUS_DOT: Record<string, string> = {
  ready: 'bg-success-accent', running: 'bg-send', provisioning: 'bg-warn', error: 'bg-destructive', archived: 'bg-muted-foreground',
};

// ── Schedules (rm9): the rows moved to the workspace panel's Schedules TAB
// (SchedulesSection.tsx — both session kinds, cancel/pause without asking).
// Overview keeps only ScheduleCountLine, a one-line "N schedules → Schedules
// tab" pointer, so there is exactly ONE source of truth for schedule rows.

export function OverviewPanel({
  project, session, plan, running, context, sessionUsage, lastAdded, processes, loop,
  previewHint, previewDefaultPort, showSchedulesLink = true,
  onAddTodo, onCycleTodo, onDeleteTodo, onSaveGoal,
}: {
  project: CodingProject | null;
  session: CodingSession;
  plan: CodingPlan | null;
  running: boolean;
  context?: LiveContext;
  sessionUsage?: SessionUsage | null;
  lastAdded?: number;
  processes?: ProcRow[];
  loop?: LiveLoop;
  /** Live "the agent just brought a dev server up on this port" signal. */
  previewHint?: { port: number; ts: number } | null;
  /** Persisted port from an earlier run (seeds the input; doesn't auto-load). */
  previewDefaultPort?: number | null;
  /** rm9: the "N schedules → Schedules tab" pointer — false when the mount has
      no Schedules tab to point at (kid accounts: the registry withholds it). */
  showSchedulesLink?: boolean;
  onAddTodo: (text: string) => void;
  onCycleTodo: (step: PlanStep) => void;
  onDeleteTodo: (step: PlanStep) => void;
  onSaveGoal: (goal: string) => void;
}) {
  // Minimal view (2026-10-16): no model, context / token / cost figures, loops or background processes.
  const minimal = useMinimalView();
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalDraft, setGoalDraft] = useState('');
  const [newTodo, setNewTodo] = useState('');
  const [previewPort, setPreviewPort] = useState('3000');
  const [loadedPort, setLoadedPort] = useState<number | null>(null); // snapshot at Load — iframe src must not track keystrokes
  const [previewOn, setPreviewOn] = useState(false);
  const [previewNonce, setPreviewNonce] = useState(1);

  // Seed the port from a persisted agent-configured value (no auto-load).
  useEffect(() => {
    if (previewDefaultPort) setPreviewPort(String(previewDefaultPort));
  }, [previewDefaultPort]);
  // A LIVE preview_ready configures AND loads the preview — the user does nothing.
  useEffect(() => {
    if (!previewHint) return;
    setPreviewPort(String(previewHint.port));
    setLoadedPort(previewHint.port);
    setPreviewOn(true);
    setPreviewNonce(n => n + 1);
  }, [previewHint]);
  const steps = plan?.steps ?? [];
  const done = steps.filter(s => s.status === 'completed').length;
  const pct = steps.length ? Math.round((done / steps.length) * 100) : 0;
  const locked = running;

  const startEditGoal = () => { setGoalDraft(plan?.goal || ''); setEditingGoal(true); };
  const saveGoal = () => { onSaveGoal(goalDraft.trim()); setEditingGoal(false); };
  const submitTodo = () => { const t = newTodo.trim(); if (t) { onAddTodo(t); setNewTodo(''); } };

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* No own header/close row — WorkspacePanel's tab strip + X own the
          panel chrome for every section (one close affordance per panel). */}
      <div className="flex-1 overflow-y-auto p-3 space-y-4 text-sm">
        {/* Project pulse (owner scoping principle 2026-09-07): moved here from
            the removed global Fleet tab — the panel pertains to THIS session,
            so the pulse follows the session's OWN project. Dashboard project
            titles + the project page keep their pulse blocks (owner-approved
            global surfaces). */}
        {session.projectId && (
          <section className="space-y-2">
            <h3 className="text-[12px] font-medium text-ink-3">Project pulse</h3>
            <SessionProjectPulse projectId={session.projectId} className="rounded-lg border border-border bg-muted/30 p-2.5" />
          </section>
        )}
        <section className="space-y-2">
          <h3 className="text-[12px] font-medium text-ink-3">Folder</h3>
          <div className="rounded-lg border border-border bg-muted/30 p-2.5 space-y-1.5">
            <div className="flex items-center gap-1.5 font-medium">
              <FolderGit2 className="size-4 text-brand-accent shrink-0" />
              <span className="truncate flex-1">{project?.name || 'Folder'}</span>
              {session.clientWorkspace ? <ClientBadge root={session.clientWorkspace.root} /> : project && <ProviderBadge provider={project.provider} />}
            </div>
            <dl className="text-xs space-y-1 text-muted-foreground">
              <div className="flex items-center gap-1.5"><GitBranch className="size-3 shrink-0" /><span className="font-mono truncate">{session.branch}</span></div>
              {session.clientWorkspace && <div className="flex justify-between gap-2"><dt>Checkout</dt><dd className="font-mono truncate" title={session.clientWorkspace.root}>{session.clientWorkspace.root}</dd></div>}
              <div className="flex justify-between gap-2"><dt>Base</dt><dd className="font-mono truncate">{session.baseBranch}</dd></div>
              {/* displayModelId: sessions stamped before a model cutover store the LEGACY id (e.g. glm-5.2) — show the current one. */}
              {!minimal && <div className="flex justify-between gap-2 items-center"><dt>Agent</dt><ProjectAgentPicker projectId={session.projectId} sessionModel={displayModelId(session.model)} /></div>}
              {/* ENG-11 / SEC-9: the folder's run target + network, with the network-off badge */}
              {!minimal && <ProjectWorkspaceTargetPicker projectId={session.projectId} />}
              <div className="flex justify-between gap-2"><dt>Mode</dt><dd>{MODE_LABEL[session.permissionMode]}</dd></div>
              <div className="flex justify-between gap-2 items-center"><dt>Status</dt>
                <dd className="flex items-center gap-1.5"><span className={cn('size-2 rounded-full', STATUS_DOT[session.status] || 'bg-muted-foreground')} />{session.status}</dd>
              </div>
            </dl>
          </div>
        </section>

        {!minimal && <section className="space-y-2">
          <h3 className="text-[12px] font-medium text-ink-3">Context</h3>
          <div className="rounded-lg border border-border bg-muted/30 p-2.5 space-y-2">
            {context ? (() => {
              const cpct = Math.min(100, Math.round((context.chars / Math.max(1, context.budget)) * 100));
              const barColor = cpct >= 90 ? 'bg-destructive' : cpct >= 70 ? 'bg-warn' : 'bg-success-accent';
              return (
                <>
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 text-muted-foreground"><Gauge className="size-3.5" /> Window used</span>
                    <span className="font-mono">{cpct}%</span>
                  </div>
                  <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                    <div className={cn('h-full rounded-full transition-all', barColor)} style={{ width: `${cpct}%` }} />
                  </div>
                  {context.compactions > 0 && (
                    <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <RefreshCw className="size-3 shrink-0" /> Auto-compacted {context.compactions}× this run
                    </div>
                  )}
                </>
              );
            })() : (
              <p className="text-[11px] text-muted-foreground leading-snug">
                The transcript is auto-compacted to stay within the model’s context window. Live usage shows here while the agent runs.
              </p>
            )}
            {(context?.usage || (sessionUsage && (sessionUsage.inTokens > 0 || sessionUsage.outTokens > 0))) && (() => {
              const u = context?.usage;
              const s = sessionUsage;
              const est = (u?.estimated || s?.estimated) ?? false;
              // Per-agent breakdown: the DURABLE whole-session rows (every
              // subagent, every run) — fall back to the live run's rows before
              // the first commit lands.
              const agents = (s?.agents?.length ? s.agents : u?.agents) || [];
              return (
                <div className="pt-2 border-t border-border/60 space-y-1.5">
                  {u && running && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">This run</span>
                      <span className="font-mono">
                        {fmtTok(u.totalInTokens)} in · {fmtTok(u.totalOutTokens)} out
                        {lastAdded ? <span className="text-success-accent"> +{fmtTok(lastAdded)}</span> : null}
                      </span>
                    </div>
                  )}
                  {s && (s.inTokens > 0 || s.outTokens > 0) && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">Session total{s.runs > 1 ? ` (${s.runs} runs)` : ''}</span>
                      <span className="font-mono">{fmtTok(s.inTokens)} in · {fmtTok(s.outTokens)} out · ~{fmtUsd(s.costUsd)}</span>
                    </div>
                  )}
                  {agents.length > 0 && (
                    <div className="space-y-0.5 pt-1">
                      {agents.map(a => (
                        <div key={`${a.agent}-${a.model}`} className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                          <span className="truncate flex items-center gap-1">
                            <Users className="size-3 shrink-0 opacity-60" />
                            <span className="truncate">{a.agent}</span>
                            <span className="opacity-60 shrink-0">· {a.model}</span>
                          </span>
                          <span className="font-mono shrink-0">{fmtTok(a.inTokens + a.outTokens)} · ~{fmtUsd(a.costUsd)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <p className="text-[10px] text-muted-foreground/70 leading-snug">Rough estimate at published list prices{est ? ' (some turns estimated from length)' : ''}.</p>
                </div>
              );
            })()}
          </div>
        </section>}

        {!minimal && (processes?.length || loop) && (
          <section className="space-y-2">
            <h3 className="text-[12px] font-medium text-ink-3 flex items-center gap-1.5"><Play className="size-3.5 text-brand-accent" /> Running</h3>
            <div className="rounded-lg border border-border bg-muted/30 p-2.5 space-y-1.5">
              {loop && (
                <div className="flex items-center gap-1.5 text-[11px]">
                  <RefreshCw className="size-3 text-ink-2 shrink-0" />
                  <span className="font-medium">{loop.kind === 'goal-continue' ? 'Auto-continue' : 'Auto-verify'} loop</span>
                  <span className="text-muted-foreground">round {loop.round}/{loop.max}{loop.detail ? ` · ${loop.detail}` : ''}</span>
                </div>
              )}
              {(processes || []).map(p => (
                <div key={p.handle} className="flex items-center gap-2 text-xs">
                  <span className={cn('size-2 rounded-full shrink-0', p.status === 'running' ? 'bg-success-accent animate-pulse' : 'bg-muted-foreground')} />
                  <span className="font-mono truncate flex-1" title={p.command}>{p.name}</span>
                  {p.port && <span className="text-[10px] font-mono border border-border rounded px-1 text-muted-foreground shrink-0">:{p.port}</span>}
                  <span className="text-[10px] text-muted-foreground font-mono shrink-0">
                    {p.status === 'running'
                      ? (p.startedAt ? <ElapsedTimer since={p.startedAt} /> : 'running')
                      : `exit ${p.exitCode ?? '?'}`}
                  </span>
                </div>
              ))}
              {!processes?.length && loop && <p className="text-[10px] text-muted-foreground/70 m-0">No background processes.</p>}
            </div>
          </section>
        )}

        {locked && (
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground rounded-md bg-muted/40 border border-border px-2 py-1.5">
            <Lock className="size-3 shrink-0" /> Agent is running — the plan is read-only until it finishes.
          </div>
        )}

        <section className="space-y-2">
          <div className="flex items-center gap-1.5">
            <h3 className="text-[12px] font-medium text-ink-3 flex items-center gap-1.5"><Target className="size-3.5 text-brand-accent" /> Goal</h3>
            {!editingGoal && !locked && (
              <button onClick={startEditGoal} className="ml-auto p-1 rounded hover:bg-muted text-muted-foreground" title="Edit goal"><Pencil className="size-3" /></button>
            )}
          </div>
          {editingGoal ? (
            <div className="space-y-1.5">
              <textarea
                value={goalDraft} onChange={e => setGoalDraft(e.target.value)} autoFocus rows={3}
                placeholder="What should Digby accomplish in this session?"
                className="w-full rounded-lg border border-border bg-transparent px-2.5 py-2 text-xs outline-none resize-none focus:border-brand-ring"
              />
              <div className="flex gap-2">
                <button onClick={saveGoal} className="text-xs bg-brand text-brand-foreground rounded-md px-2.5 py-1 flex items-center gap-1"><Check className="size-3" /> Save</button>
                <button onClick={() => setEditingGoal(false)} className="text-xs rounded-md px-2.5 py-1 hover:bg-muted text-muted-foreground">Cancel</button>
              </div>
            </div>
          ) : plan?.goal ? (
            <p className="text-xs leading-relaxed rounded-lg border border-brand-pale/40 bg-brand-soft/40 dark:bg-brand-dim/10 px-2.5 py-2">{plan.goal}</p>
          ) : (
            <button onClick={locked ? undefined : startEditGoal} disabled={locked}
              className="w-full text-left text-xs text-muted-foreground rounded-lg border border-dashed border-border px-2.5 py-2 hover:bg-muted/40 disabled:opacity-60">
              No goal set. {locked ? '' : 'Click to set one, or let Digby plan it.'}
            </button>
          )}
          {plan?.acceptanceCriteria?.length ? (
            <ul className="space-y-1 mt-1">
              {plan.acceptanceCriteria.map((c, i) => (
                <li key={i} className="flex items-start gap-1.5 text-xs text-muted-foreground">
                  <Check className="size-3 mt-0.5 shrink-0 text-success-accent/70" /><span>{c}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="space-y-2">
          <div className="flex items-center gap-1.5">
            <h3 className="text-[12px] font-medium text-ink-3 flex items-center gap-1.5"><ListChecks className="size-3.5 text-brand-accent" /> Todos</h3>
            {steps.length > 0 && <span className="ml-auto text-[10px] text-muted-foreground">{done}/{steps.length} done</span>}
          </div>
          {steps.length > 0 && (
            <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
              <div className="h-full bg-success-accent transition-all" style={{ width: `${pct}%` }} />
            </div>
          )}
          <ul className="space-y-0.5">
            {steps.map((s) => {
              const Icon = TODO_ICON[s.status];
              return (
                <li key={s.id} className="group flex items-start gap-1.5 rounded-md px-1.5 py-1 hover:bg-muted/50">
                  <button
                    onClick={() => !locked && onCycleTodo(s)} disabled={locked}
                    className="mt-0.5 shrink-0 disabled:cursor-default" title={locked ? s.status : `Mark ${NEXT_STATUS[s.status].replace('_', ' ')}`}>
                    <Icon className={cn('size-3.5', TODO_ICON_COLOR[s.status])} />
                  </button>
                  <span className={cn('flex-1 text-xs leading-snug', s.status === 'completed' && 'line-through text-muted-foreground line-clamp-2')} title={s.status === 'completed' ? `${s.text}${s.note ? ` — ${s.note}` : ''}` : undefined}>
                    {s.text}{s.note ? <span className="text-muted-foreground"> — {s.note}</span> : null}
                  </span>
                  {!locked && (
                    <button onClick={() => onDeleteTodo(s)} className="opacity-100 md:opacity-0 md:group-hover:opacity-100 text-muted-foreground hover:text-destructive shrink-0" title="Delete todo">
                      <Trash2 className="size-3" />
                    </button>
                  )}
                </li>
              );
            })}
            {steps.length === 0 && (
              <li className="text-xs text-muted-foreground px-1.5 py-1">No todos yet. Add one below, or ask Digby to plan the work.</li>
            )}
          </ul>
          {!locked && (
            <div className="flex items-center gap-1.5 rounded-lg border border-border px-2 py-1.5">
              <Plus className="size-3.5 text-muted-foreground shrink-0" />
              <input
                value={newTodo} onChange={e => setNewTodo(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitTodo(); } }}
                placeholder="Add a todo…"
                className="flex-1 bg-transparent outline-none text-xs" />
              {newTodo.trim() && (
                <button onClick={submitTodo} className="text-xs text-brand-text font-medium shrink-0">Add</button>
              )}
            </div>
          )}
        </section>

        {showSchedulesLink && <ScheduleCountLine chatId={session.id} />}

        <section className="space-y-2">
          <h3 className="text-[12px] font-medium text-ink-3 flex items-center gap-1.5"><Eye className="size-3.5 text-brand-accent" /> Preview</h3>
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">localhost:</span>
            <input
              value={previewPort} onChange={e => setPreviewPort(e.target.value.replace(/[^0-9]/g, ''))}
              inputMode="numeric" placeholder="3000"
              className="w-16 rounded border border-border bg-transparent px-1.5 py-0.5 text-xs outline-none focus:border-brand-ring" />
            <button
              onClick={() => { setLoadedPort(Number(previewPort)); setPreviewOn(true); setPreviewNonce(n => n + 1); }}
              disabled={!previewPort}
              className="text-xs bg-brand text-brand-foreground rounded-md px-2 py-0.5 disabled:opacity-40">
              {previewOn ? 'Reload' : 'Load'}
            </button>
            {previewOn && loadedPort != null && (
              <>
                <button onClick={() => setPreviewNonce(n => n + 1)} title="Reload preview" className="p-1 rounded hover:bg-muted text-muted-foreground"><RefreshCw className="size-3" /></button>
                <a href={codingApi.previewUrl(session.id, loadedPort, previewNonce)} target="_blank" rel="noreferrer" title="Open in a new tab" className="p-1 rounded hover:bg-muted text-muted-foreground"><ExternalLink className="size-3" /></a>
                <button onClick={() => setPreviewOn(false)} title="Close preview" className="p-1 rounded hover:bg-muted text-muted-foreground"><X className="size-3" /></button>
              </>
            )}
          </div>
          {/* src derives from the SNAPSHOTTED port — binding it to the live
              input navigated the iframe (white flash) on every keystroke. */}
          {previewOn && loadedPort != null && (
            <iframe
              key={previewNonce}
              src={codingApi.previewUrl(session.id, loadedPort, previewNonce)}
              className="w-full rounded-lg border border-border bg-white"
              style={{ height: '55vh' }}
              sandbox={PREVIEW_CROSS_ORIGIN
                ? 'allow-scripts allow-forms allow-popups allow-same-origin'
                : 'allow-scripts allow-forms allow-popups'}
              title="App preview" />
          )}
          {previewOn && (
            <p className="text-[10px] text-muted-foreground/70 leading-snug">Best-effort: SSR / plain-HTML apps render well; some SPA dev servers may not fully load — open in a new tab for the real thing.</p>
          )}
        </section>
      </div>
    </div>
  );
}
