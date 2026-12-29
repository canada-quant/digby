'use client';

/**
 * Management → Framework tab (ticket 9471d338).
 *
 * The Digby Framework project (the platform's own repo-backed project) left
 * the user-facing sidebar — this tab is its only home. It surfaces the SAME
 * live surface the project pages render (sessions/lanes, goal board via the
 * hourly digest, workspace status, backlog pointer) but hardened: it is a
 * VIEW — no rename/move/delete/share affordances (the API refuses them
 * anyway), and the "open in chat" links deep-link to /crossmodel?chatId=…
 * for every chat, so the owner keeps full access. Loading / empty / error
 * states throughout; nothing here moves or deletes data.
 *
 * `FrameworkSurface` is the presentational core (statically testable, the
 * repo's node-environment vitest idiom); `FrameworkTab` is the fetching
 * container.
 *
 * The Goals & board panel renders in THREE sections — Active delivery ·
 * Paused · Monitoring — not one flat list (owner ticket 2026-11-04): a
 * parked program and a standing monitor probe are not delivery rows, and
 * printing their raw DB status ("blocked" / "active") misreads both. See
 * `boardSectionOf` / `boardStatusLabel` for the classification rules.
 */

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { toast } from 'sonner';
import { AlertTriangle, Bot, CheckCircle2, CircleDot, Copy, ExternalLink, FileCode2, GitBranch, GitMerge, GitPullRequest, RefreshCw, Sparkles, Target } from 'lucide-react';
import {
  projectsApi,
  deployApi,
  type DeployStatus,
  type Project,
  type ProjectSessionRow,
  type RunningBuild,
  type SmartSyncPhase,
  type UpstreamImpactArea,
  type UpstreamSyncStatus,
} from '@/lib/api/digby';
import { fleetApi, type FleetDigest, type FleetGoalEta } from '@/lib/api/fleet';
import { fleetApi as platformFleetApi, type FleetGoal } from '@/lib/api/platform';
import { isAnySupervisorChat } from '@/lib/ghost-composer';

/**
 * ONE goal row on the Framework tab's board, whichever source produced it.
 *
 * Deliberately NOT `FleetDigestGoalProgress`: the goals fallback (below) reads
 * the platform goals API, which carries no completion history, so `eta` is
 * absent there and the board must not invent a pace projection it cannot know.
 * `eta` stays optional so the digest source can still supply the real one.
 */
export interface FrameworkBoardGoal {
  goalId: string;
  title: string;
  status: string;
  todosDone: number;
  todosTotal: number;
  /** Blocked todos under this goal (gates the amber styling). */
  blockedCount: number;
  /** Project-Pulse pace/ETA — the digest source only (ticket 2162c692). */
  eta?: FleetGoalEta;
}

/**
 * Where the board's rows came from — and, when it is 'unavailable', the honest
 * admission that we read NOTHING (ticket 2162c692).
 *
 * 'digest'      the hourly project-digest row's Project Pulse;
 * 'goals'       a direct goals read (no digest row was read for this project);
 * 'unavailable' neither source answered → the tab must say so, never render
 *               "No active or blocked goals" over data it never loaded.
 */
export type FrameworkBoardSource = 'digest' | 'goals' | 'unavailable';

/** The two server-filtered goal lists the fallback read asks for. */
export interface FrameworkGoalsRead {
  active: FleetGoal[];
  blocked: FleetGoal[];
}

/** The framework project as the sessions/workspace endpoints see it. */
export interface FrameworkSnapshot {
  project: Project | null;
  sessions: ProjectSessionRow[];
  goals: FrameworkBoardGoal[];
  /** Provenance of `goals` — drives the empty/unavailable branches. */
  boardSource: FrameworkBoardSource;
  workspace: Awaited<ReturnType<typeof projectsApi.getWorkspace>>;
  digestGeneratedAt: string | null;
}

/** Map the digest's Project Pulse rows onto the board row type. */
export function boardGoalsFromDigest(rows: FleetDigestGoals | undefined): FrameworkBoardGoal[] {
  return (rows ?? []).map((g) => ({
    goalId: g.goalId,
    title: g.title,
    status: g.status,
    todosDone: g.todosDone,
    todosTotal: g.todosTotal,
    blockedCount: g.blockedCount,
    eta: g.eta,
  }));
}

/** Digest rows as the API declares them (kept structural so a deploy-skewed
 *  backend that omits `goalProgress` still types cleanly). */
type FleetDigestGoals = NonNullable<FleetDigest['goalProgress']>;

/** Map a platform goal (+ its embedded todo summaries) onto a board row. */
export function boardGoalFromGoal(g: FleetGoal): FrameworkBoardGoal {
  const all = Array.isArray(g.todos) ? g.todos : [];
  // DROPPED work leaves the bar (review finding 1; same rule the digest sweep
  // applies at project-digest.service.ts — `status !== 'dropped'`): counting a
  // dropped todo as open would show a phantom open-todo + inflate the
  // aggregate `todosOpen`, and disagree with the digest for the same goal.
  const todos = all.filter((t) => (t.status as string) !== 'dropped');
  return {
    goalId: g.id,
    title: g.title,
    status: g.status,
    todosDone: todos.filter((t) => t.status === 'done').length,
    todosTotal: todos.length,
    blockedCount: todos.filter((t) => t.status === 'blocked').length,
  };
}

/**
 * Resolve the Goals & board panel (ticket 2162c692).
 *
 * THE BUG THIS CLOSES: the panel used to collapse the digest's goal list with
 * an empty-array default, so a MISSING digest row and a genuinely empty board
 * rendered the SAME empty-goals sentence. That row is not a transient miss:
 * the hourly sweep excludes hidden fleet artifacts from every bucket, and the
 * framework project (and every chat filed in it) is one by definition, so it
 * can never have a digest row.
 *
 * So: prefer the digest (it carries the real pace/ETA), fall back to a direct
 * goals read when no digest row was read, and answer 'unavailable' when
 * neither did — the caller renders that as its own state, never as "no goals".
 * PURE, so the three-way split is unit-testable without a DOM.
 */
export function resolveFrameworkBoard(input: {
  digest: FleetDigest | null;
  /** null = the fallback read did not happen or failed. */
  fallback: FrameworkGoalsRead | null;
}): { boardSource: FrameworkBoardSource; goals: FrameworkBoardGoal[]; digestGeneratedAt: string | null } {
  // `goalProgress` undefined (not []) means the row predates the Project Pulse
  // — no goal data was read, so it must NOT be treated as "zero goals".
  const digestGoals = input.digest?.goalProgress;
  if (digestGoals) {
    return {
      boardSource: 'digest',
      goals: boardGoalsFromDigest(digestGoals),
      digestGeneratedAt: input.digest?.generatedAt ?? null,
    };
  }
  if (input.fallback) {
    return {
      boardSource: 'goals',
      goals: [...input.fallback.active, ...input.fallback.blocked].map(boardGoalFromGoal),
      digestGeneratedAt: null,
    };
  }
  return { boardSource: 'unavailable', goals: [], digestGeneratedAt: null };
}

/**
 * Which of the board's three sections a goal belongs to (owner ticket,
 * 2026-11-04). The live ledger mixes three very different kinds of row into
 * ONE flat list, so the panel used to print a PAUSED research program as
 * "blocked" (its real DB status) and a standing MONITOR probe as "active" —
 * both truthful as raw rows, both misleading as a delivery board.
 *
 * 'active'     real delivery work — INCLUDING goals that carry blocked todos,
 *              which is normal delivery state, not a reason to demote them;
 * 'paused'     a program the owner explicitly parked (its row stays 'blocked'
 *              in the DB, but "blocked" reads as a fault — it is not one);
 * 'monitoring' a standing watch/probe, not delivery work (its row stays
 *              'active' in the DB, but it ships nothing).
 */
export type FrameworkBoardSection = 'active' | 'paused' | 'monitoring';

export interface FrameworkBoardGroup {
  key: FrameworkBoardSection;
  heading: string;
  goals: FrameworkBoardGoal[];
}

/** The section headings, in display order. */
const BOARD_SECTIONS: { key: FrameworkBoardSection; heading: string }[] = [
  { key: 'active', heading: 'Active delivery' },
  { key: 'paused', heading: 'Paused' },
  { key: 'monitoring', heading: 'Monitoring' },
];

/**
 * Classify a goal from the ONLY classification metadata the ledger carries
 * (there is no `kind` column): the explicit title prefixes the supervisor
 * stamps. Deliberately prefix-anchored (`PAUSED — …`, `MONITOR — …`) so a
 * title that merely MENTIONS the word ("unpaused delivery…") is not caught,
 * and case/hyphen tolerant because a prefix is typed by hand
 * (`PAUSED -`, `paused:`, `Monitor —` all mean the same thing).
 */
export function boardSectionOf(goal: Pick<FrameworkBoardGoal, 'title'>): FrameworkBoardSection {
  const title = goal.title ?? '';
  if (/^\s*PAUSED\b/i.test(title)) return 'paused';
  if (/^\s*MONITOR\b/i.test(title)) return 'monitoring';
  return 'active';
}

/**
 * Group the board's rows into the three sections, preserving the incoming
 * row order inside each one (the digest pre-sorts blocked-first) and dropping
 * a section that holds no rows — an empty "Paused · 0" heading is clutter.
 */
export function groupBoardGoals(goals: FrameworkBoardGoal[]): FrameworkBoardGroup[] {
  return BOARD_SECTIONS.map(({ key, heading }) => ({
    key,
    heading,
    goals: goals.filter((g) => boardSectionOf(g) === key),
  })).filter((group) => group.goals.length > 0);
}

/**
 * The status text a row may show. Paused / monitoring rows must NOT print the
 * raw DB status: 'blocked' on a program the owner parked himself reads as a
 * fault, and 'active' on a nightly probe reads as delivery work.
 */
export function boardStatusLabel(goal: FrameworkBoardGoal): string {
  const section = boardSectionOf(goal);
  if (section === 'paused') return 'paused';
  if (section === 'monitoring') return 'monitoring';
  return goal.status;
}

/** A row is amber when it is a DELIVERY goal that is blocked or carries
 *  blocked todos — never because a paused/monitoring row's raw status says
 *  'blocked' (there is nothing to act on). */
export function boardGoalNeedsAttention(goal: FrameworkBoardGoal): boolean {
  if (boardSectionOf(goal) !== 'active') return false;
  return goal.status === 'blocked' || goal.blockedCount > 0;
}

const BACKLOG_PATH = 'docs/FRAMEWORK_BACKLOG.md';

/** Derive a safe GitHub backlog link from the live Framework workspace repoUrl (never a hardcoded placeholder slug). */
export function resolveFrameworkBacklogUrl(repoUrl: string | null | undefined, defaultBranch?: string | null): string | null {
  const raw = String(repoUrl ?? '').trim();
  if (!raw) return null;
  const m = raw.match(/^(?:https?:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  const branch = String(defaultBranch || 'main').trim() || 'main';
  return `https://github.com/${m[1]}/blob/${encodeURIComponent(branch)}/${BACKLOG_PATH}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function sessionStatusBadge(s: ProjectSessionRow) {
  if (isAnySupervisorChat(s) && s.status === 'idle') {
    return <span className="inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">Supervisor</span>;
  }
  const map: Record<ProjectSessionRow['status'], { label: string; cls: string }> = {
    running: { label: 'Running', cls: 'bg-success-soft text-success border border-success-border' },
    scheduled: { label: 'Scheduled', cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30' },
    idle: { label: 'Idle', cls: 'bg-muted text-muted-foreground border-border' },
    archived: { label: 'Archived', cls: 'bg-muted text-muted-foreground border-border' },
  };
  const v = map[s.status] ?? map.idle;
  return <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${v.cls}`}>{v.label}</span>;
}

interface SurfaceProps {
  snapshot: FrameworkSnapshot | null;
  loading: boolean;
  error: string | null;
  configuredRepo?: string | null;
  busyProvision?: boolean;
  onProvisionFrameworkProject?: () => void;
  onOpenChat: (chatId: string) => void;
  onRetry: () => void;
  onSyncWorkspace: () => void;
  onProvisionWorkspace: () => void;
}

export function FrameworkSurface({
  snapshot,
  loading,
  error,
  configuredRepo,
  busyProvision,
  onProvisionFrameworkProject,
  onOpenChat,
  onRetry,
  onSyncWorkspace,
  onProvisionWorkspace,
}: SurfaceProps) {
  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground" aria-busy="true">
        <Spinner className="mr-2" /> Loading framework surface…
      </div>
    );
  }

  if (error) {
    return (
      <Card>
        <CardContent className="py-10 text-center">
          <p className="text-sm text-destructive">{error}</p>
          <Button variant="outline" size="sm" className="mt-4" onClick={onRetry}>
            <RefreshCw className="mr-2 size-4" /> Retry
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!snapshot?.project) {
    if (!configuredRepo) {
      return (
        <details className="rounded-lg border bg-card px-4 py-3 text-xs text-muted-foreground" data-testid="framework-project-optional">
          <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
            Developer fork workspace (optional)
          </summary>
          <div className="mt-3 flex flex-col items-center py-4 text-center">
            <Bot className="mb-2 size-6 text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">No framework project on this instance</p>
            <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
              The framework surface appears here once this instance runs with its own repository configured via{' '}
              <code className="rounded bg-muted px-1">SELF_REPO</code> (or{' '}
              <code className="rounded bg-muted px-1">GITHUB_REPO_SLUG</code>). User projects are unaffected.
            </p>
            <div className="mt-3">
              <Button variant="outline" size="sm" onClick={onRetry}>
                <RefreshCw className="mr-2 size-4" /> Retry
              </Button>
            </div>
          </div>
        </details>
      );
    }
    return (
      <Card>
        <CardContent className="py-10 text-center">
          <Bot className="mx-auto mb-3 size-8 text-muted-foreground" />
          <p className="text-sm font-medium">No framework project on this instance</p>
          <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
            This instance is configured for <code className="rounded bg-muted px-1">{configuredRepo}</code>, but no
            Framework project row exists yet. Provision it in one click to enable the Framework surface and Smart Sync.
            User projects are unaffected.
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {onProvisionFrameworkProject ? (
              <Button
                size="sm"
                onClick={onProvisionFrameworkProject}
                disabled={busyProvision}
                data-testid="provision-framework-project-button"
              >
                <Sparkles className="mr-2 size-4" />
                {busyProvision ? 'Provisioning…' : 'Provision Framework project'}
              </Button>
            ) : null}
            <Button variant="outline" size="sm" onClick={onRetry}>
              <RefreshCw className="mr-2 size-4" /> Retry
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  const { project, sessions, goals, workspace } = snapshot;
  const backlogUrl = resolveFrameworkBacklogUrl(workspace?.repoUrl, workspace?.defaultBranch);
  const activeSessions = sessions.filter((s) => s.status === 'running' || s.status === 'scheduled');
  const todosOpen = goals.reduce((acc, g) => acc + (g.todosTotal - g.todosDone), 0);
  const goalsBlocked = goals.filter((g) => g.status === 'blocked' || g.blockedCount > 0).length;
  const boardGroups = groupBoardGoals(goals);

  return (
    <div className="space-y-4" data-mac-agent-card="framework-tab">
      {/* Header — read-only surface: no rename/move/delete/share affordances
          (the API refuses them for this project). */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Bot className="size-4 text-brand" />
            {project.name}
            <Badge variant="outline" className="text-[11px] font-normal">Platform surface</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {project.description && <p className="text-sm text-muted-foreground">{project.description}</p>}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {workspace?.repoUrl && (
              <span className="inline-flex items-center gap-1">
                <GitBranch className="size-3.5" /> {workspace.repoUrl}
                {workspace.defaultBranch ? <span className="text-border">·</span> : null}
                {workspace.defaultBranch ? <code className="rounded bg-muted px-1">{workspace.defaultBranch}</code> : null}
              </span>
            )}
            {workspace && !workspace.provisioned && (
              <span className="inline-flex items-center gap-1.5">
                <span className="text-amber-600 dark:text-amber-400">workspace not provisioned</span>
                <Button variant="outline" size="sm" className="h-7" onClick={onProvisionWorkspace}>
                  <RefreshCw className="mr-1.5 size-3.5" /> Provision workspace
                </Button>
              </span>
            )}
            {backlogUrl ? (
              <span className="inline-flex items-center gap-1">
                <FileCode2 className="size-3.5" />
                <a href={backlogUrl} target="_blank" rel="noreferrer" className="underline decoration-dotted underline-offset-2 hover:text-foreground">
                  Backlog — {BACKLOG_PATH}
                </a>
                <ExternalLink className="size-3" />
              </span>
            ) : null}
            {workspace?.provisioned && (
              <Button variant="outline" size="sm" className="h-7" onClick={onSyncWorkspace}>
                <RefreshCw className="mr-1.5 size-3.5" /> Sync knowledge
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Hardened: this project is pinned by its repo — it cannot be renamed, moved, deleted, archived, shared, or given members,
            and nothing can be filed into it. Everything below is read-only navigation into the live surface.
          </p>
        </CardContent>
      </Card>

      {/* Goal board — the hourly digest's Project Pulse when a digest row for
          this project was READ, else a direct goals read (ticket 2162c692):
          the hourly sweep excludes hidden fleet artifacts from every bucket,
          and this project is one by definition, so its digest row will never
          exist. A null digest must never be reported as "no goals". */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Target className="size-4" /> Goals &amp; board
            {snapshot.digestGeneratedAt && (
              <span className="text-xs font-normal text-muted-foreground">
                digest {new Date(snapshot.digestGeneratedAt).toLocaleString()}
              </span>
            )}
            {snapshot.boardSource === 'goals' && (
              <span className="text-xs font-normal text-muted-foreground">live goals</span>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {snapshot.boardSource === 'unavailable' ? (
            <div className="space-y-1" data-testid="board-unavailable">
              <p className="text-sm text-muted-foreground">Board data unavailable right now.</p>
              <p className="text-xs text-muted-foreground">
                Neither the project digest nor the goals list could be read — this is NOT an empty board.
              </p>
              <Button variant="outline" size="sm" className="mt-2" onClick={onRetry}>
                <RefreshCw className="mr-2 size-4" /> Retry
              </Button>
            </div>
          ) : goals.length === 0 ? (
            <p className="text-sm text-muted-foreground">No active or blocked goals on the board right now.</p>
          ) : (
            <>
              <div className="mb-3 flex flex-wrap gap-2 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1"><CircleDot className="size-3.5" /> {goals.length} tracked</span>
                <span>· {todosOpen} open todos</span>
                {goalsBlocked > 0 && <span className="text-amber-600 dark:text-amber-400">· {goalsBlocked} blocked</span>}
              </div>
              {/* Three sections, not one flat list (owner ticket 2026-11-04):
                  a paused program and a standing monitor probe are not
                  delivery rows, and printing their raw DB status ("blocked" /
                  "active") misreads both. Sections with no rows are dropped. */}
              <div className="space-y-4" data-testid="board-sections">
                {boardGroups.map((group) => (
                  <section key={group.key} data-testid={`board-section-${group.key}`}>
                    <h4 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {group.heading}
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-normal normal-case tracking-normal">
                        {group.goals.length}
                      </span>
                    </h4>
                    <ul className="space-y-2">
                      {group.goals.map((g) => (
                        <li key={g.goalId} data-goal-id={g.goalId} className="rounded-md border p-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-medium">{g.title}</span>
                            <span className={`text-xs ${boardGoalNeedsAttention(g) ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
                              {boardStatusLabel(g)}{g.blockedCount > 0 ? ` · ${g.blockedCount} blocked` : ''}
                            </span>
                          </div>
                          <div className="mt-1 text-xs text-muted-foreground">
                            {g.todosDone}/{g.todosTotal} todos done{g.eta?.etaDays != null ? ` · ETA ~${g.eta.etaDays}d` : ''}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Lanes / chats — the same sessions view the project page renders */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Chats &amp; lanes</CardTitle>
        </CardHeader>
        <CardContent>
          {sessions.length === 0 ? (
            <p className="text-sm text-muted-foreground">No chats filed in the framework project yet.</p>
          ) : (
            <ul className="divide-y">
              {sessions.map((s) => (
                <li key={s.chatId} className="flex items-center justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <div className="truncate text-sm">{s.title || '(untitled lane)'}</div>
                    <div className="text-xs text-muted-foreground">
                      {s.goalTitle ? `goal: ${s.goalTitle} · ` : ''}
                      {s.todoCounts.open > 0 ? `${s.todoCounts.open} open todos · ` : ''}
                      updated {new Date(s.updatedAt).toLocaleString()}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {sessionStatusBadge(s)}
                    <Button variant="ghost" size="sm" className="h-7" onClick={() => onOpenChat(s.chatId)}>
                      Open <ExternalLink className="ml-1 size-3" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {activeSessions.length > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">{activeSessions.length} lane(s) running or scheduled.</p>
          )}
        </CardContent>
      </Card>

      {/* Recency hint — the digest is an hourly artifact; an old row says so. */}
      {snapshot.digestGeneratedAt && Date.now() - new Date(snapshot.digestGeneratedAt).getTime() > 2 * DAY_MS && (
        <p className="text-xs text-muted-foreground">
          ⚠ Board data is stale (last digest {new Date(snapshot.digestGeneratedAt).toLocaleString()}) — the hourly sweep may be behind.
        </p>
      )}
    </div>
  );
}

const IMPACT_AREA_LABEL: Record<UpstreamImpactArea, string> = {
  'env-config': '.env config',
  compose: 'docker-compose',
  migrations: 'DB migrations',
  'deploy-scripts': 'deploy scripts',
  dependencies: 'dependencies',
};

function syncPhaseBadge(phase: SmartSyncPhase) {
  switch (phase) {
    case 'syncing':
      return <Badge variant="default" className="text-[11px]">Syncing with model…</Badge>;
    case 'pr_open':
      return <Badge variant="secondary" className="text-[11px]">PR ready</Badge>;
    case 'merged':
      return <Badge variant="secondary" className="text-[11px]">Merged</Badge>;
    case 'deploying':
      return <Badge variant="default" className="text-[11px]">Deploying…</Badge>;
    case 'deployed':
      return <Badge variant="outline" className="border-success/40 text-[11px] text-success">Deployed</Badge>;
    case 'failed':
      return <Badge variant="destructive" className="text-[11px]">Sync failed</Badge>;
    default:
      return null;
  }
}

export interface DeployCardViewProps {
  deployState: { enabled: boolean; pending: boolean; status: DeployStatus | null; running?: RunningBuild } | null;
  upstream: UpstreamSyncStatus | null;
  upstreamLoading: boolean;
  busyDeploy: boolean;
  busySmartSync: boolean;
  busyMerge: boolean;
  busyProvision?: boolean;
  confirmingDeploy: boolean;
  confirmingMerge: boolean;
  autoMerge: boolean;
  message: string | null;
  startedSyncSessionId?: string | null;
  onSetConfirmingDeploy: (next: boolean) => void;
  onSetConfirmingMerge: (next: boolean) => void;
  onSetAutoMerge: (next: boolean) => void;
  onDeployNow: () => void;
  onRefreshUpstream: () => void;
  onSmartSync: () => void;
  onMergeAndDeploy: () => void;
  onProvisionFrameworkProject?: () => void;
  onOpenChat: (chatId: string) => void;
  /** True when hosted inside the Digby macOS desktop app with native local-server controls. */
  canManageSelfHost?: boolean;
  onOpenSelfHostManager?: () => void;
}

const STOCK_ONE_TIME_SETUP_CMD = 'curl -fsSL https://raw.githubusercontent.com/canada-quant/digby/main/scripts/selfhost/update.sh -o update.sh && chmod +x update.sh && ./update.sh --refresh-compose && ./update.sh --enable-deploy-button && ./update.sh --enable-auto';
const STOCK_UPDATE_NOW_CMD = 'curl -fsSL https://raw.githubusercontent.com/canada-quant/digby/main/scripts/selfhost/update.sh -o update.sh && chmod +x update.sh && ./update.sh';
const STOCK_AUTO_UPDATE_CMD = './update.sh --enable-auto';
const STOCK_DEPLOY_BUTTON_CMD = './update.sh --enable-deploy-button';

function CopyableCommandRow({ label, command }: { label: string; command: string }) {
  const handleCopy = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(command).then(() => toast.success(`Copied ${label} command`));
    }
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-foreground">{label}</span>
        <Button type="button" size="sm" variant="ghost" className="h-6 px-1.5 text-[11px]" onClick={handleCopy}>
          <Copy className="mr-1 size-3" /> Copy
        </Button>
      </div>
      <pre className="overflow-x-auto rounded bg-muted px-2 py-1.5 text-[11px] text-foreground select-all">{command}</pre>
    </div>
  );
}

export function DeployCardView({
  deployState,
  upstream,
  upstreamLoading,
  busyDeploy,
  busySmartSync,
  busyMerge,
  busyProvision,
  confirmingDeploy,
  confirmingMerge,
  autoMerge,
  message,
  startedSyncSessionId,
  onSetConfirmingDeploy,
  onSetConfirmingMerge,
  onSetAutoMerge,
  onDeployNow,
  onRefreshUpstream,
  onSmartSync,
  onMergeAndDeploy,
  onProvisionFrameworkProject,
  onOpenChat,
  canManageSelfHost = false,
  onOpenSelfHostManager,
}: DeployCardViewProps) {
  const st = deployState?.status;
  const running = deployState?.running;
  const runningShort = running?.revision ? running.revision.slice(0, 8) : null;
  const statusShort = st?.revision ? st.revision.slice(0, 8) : null;
  const externallyUpdated = Boolean(
    runningShort && statusShort && runningShort.toLowerCase() !== statusShort.toLowerCase(),
  );
  const isForkMode = running?.mode === 'fork' || upstream?.deployDefaultMode === 'fork' || upstream?.targets.isFork === true;
  const deploying = busyDeploy || !!deployState?.pending;
  const sync = upstream?.sync;
  const syncRecord = sync?.record ?? null;
  const syncActive = sync?.phase === 'syncing' || sync?.phase === 'deploying';
  const comp = upstream?.comparison;
  const commitsAhead = comp?.commitsAhead ?? 0;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <RefreshCw className="size-4 text-brand" /> Deployment
          <Badge variant="outline" className="text-[11px] font-normal">
            {deployState?.enabled ? 'enabled' : 'read-only'}
          </Badge>
          {isForkMode ? (
            <Badge variant="secondary" className="text-[11px] font-normal">fork mode</Badge>
          ) : null}
          {deploying ? <Badge variant="outline" className="text-[11px]">deploying…</Badge> : null}
          {sync && sync.phase !== 'idle' && !(sync.phase === 'deployed' && commitsAhead > 0) ? syncPhaseBadge(sync.phase) : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-xs text-muted-foreground">
          {isForkMode ? (
            <>
              <strong>Fork mode:</strong> <code className="rounded bg-muted px-1">Deploy now</code> fast-forwards this instance&apos;s fork checkout and rebuilds the stack via{' '}
              <code className="rounded bg-muted px-1">auto-update.sh</code>. Use <strong>Smart sync</strong> below to merge the latest upstream{' '}
              <code className="rounded bg-muted px-1">canada-quant/digby</code> releases with model-assisted conflict &amp; config compatibility checks before deploying.
              <span className="sr-only"> Fork-only changes that are not merged and released upstream are not included in published-image pull mode.</span>
            </>
          ) : (
            <>
              Pulls the published release of Digby from the registry your <code className="rounded bg-muted px-1">.env</code> pins (default{' '}
              <code className="rounded bg-muted px-1">canada-quant/digby</code>; a fork install pulls its own) at the release your{' '}
              <code className="rounded bg-muted px-1">.env</code> pins (or <code className="rounded bg-muted px-1">latest</code> if unpinned) and recreates this stack.
              Your data, <code className="rounded bg-muted px-1">.env</code>, release pin and branding are untouched. Expect ~30–90 s of downtime.
              A deploy is only reported successful after the stack comes back <strong>healthy</strong>; a failed deploy is reported with its log.
              Fork-only changes that are not merged and released upstream are <strong>not</strong> included.
            </>
          )}
        </p>

        {/* Running build + last host deploy */}
        <div className="space-y-1 text-xs">
          {running ? (
            <p className="text-foreground">
              Running now:{' '}
              <code className="rounded bg-muted px-1">
                {running.revision ? running.revision.slice(0, 8) : 'unknown'}
              </code>{' '}
              <span className="text-muted-foreground">
                ({running.mode === 'fork' ? 'fork build' : 'published release'})
              </span>
            </p>
          ) : null}
          <p className="text-muted-foreground">
            {st
              ? externallyUpdated
                ? `Last in-app deploy: ${new Date(st.at).toLocaleString()} — ${st.result}${st.reason ? `: ${st.reason}` : ''} (mode ${st.mode}, tag ${st.tag}, revision ${statusShort}; newer build ${runningShort} deployed externally)`
                : `Last deploy: ${new Date(st.at).toLocaleString()} — ${st.result}${st.reason ? `: ${st.reason}` : ''} (mode ${st.mode}, tag ${st.tag}${statusShort ? `, revision ${statusShort}` : ''})`
              : 'No deploy recorded yet.'}
            {deployState?.pending ? ' A deploy request is queued and will start shortly.' : ''}
          </p>
        </div>

        {/* Upstream status & Smart Merge panel */}
        {upstream ? (
          <div className="rounded-md border bg-muted/20 p-3 space-y-2.5" data-testid="upstream-sync-panel">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Sparkles className="size-3.5 text-brand" />
                <span className="font-medium">
                  Upstream:{' '}
                  <code className="rounded bg-muted px-1">
                    {!isForkMode && !upstream.targets.isFork && comp?.latestRelease?.tagName
                      ? upstream.targets.upstreamRepo
                      : `${upstream.targets.upstreamRepo}@${upstream.targets.upstreamBranch}`}
                  </code>
                </span>
                {comp?.latestRelease ? (
                  <a
                    href={comp.latestRelease.htmlUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] hover:underline"
                  >
                    {comp.latestRelease.tagName} <ExternalLink className="size-2.5" />
                  </a>
                ) : null}
                {comp?.error ? (
                  <Badge variant="outline" className="text-[11px] text-amber-600 dark:text-amber-400">
                    check failed
                  </Badge>
                ) : commitsAhead > 0 ? (
                  <Badge variant="default" className="text-[11px]">
                    {commitsAhead}{comp?.truncated ? '+' : ''} update{commitsAhead === 1 ? '' : 's'} available
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-[11px] text-success">
                    <CheckCircle2 className="mr-1 size-3" /> Up to date
                  </Badge>
                )}
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                onClick={onRefreshUpstream}
                disabled={upstreamLoading}
              >
                <RefreshCw className={`mr-1 size-3 ${upstreamLoading ? 'animate-spin' : ''}`} />
                Check
              </Button>
            </div>

            {comp?.error ? (
              <p className="text-xs text-amber-700 dark:text-amber-400">{comp.error}</p>
            ) : null}

            {/* Config / compose / migration risk badges */}
            {commitsAhead > 0 && comp && comp.impact.impactAreas.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <AlertTriangle className="size-3 text-amber-500" />
                  Touches:
                </span>
                {comp.impact.impactAreas.map((area) => (
                  <Badge key={area} variant="outline" className="text-[11px] font-normal">
                    {IMPACT_AREA_LABEL[area]}
                  </Badge>
                ))}
              </div>
            ) : null}

            {/* Collapsible incoming upstream commit list */}
            {commitsAhead > 0 && comp && comp.aheadCommits.length > 0 ? (
              <details className="text-xs">
                <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
                  View {comp.aheadCommits.length} incoming upstream commit{comp.aheadCommits.length === 1 ? '' : 's'}
                </summary>
                <ul className="mt-1.5 space-y-1 pl-1">
                  {comp.aheadCommits.map((c) => (
                    <li key={c.sha} className="flex items-baseline gap-2 text-[11px]">
                      <code className="shrink-0 rounded bg-muted px-1">{c.shortSha}</code>
                      <span className="truncate text-foreground">{c.message}</span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}

            {/* Active / recent Smart Sync status */}
            {sync && sync.phase !== 'idle' && syncRecord ? (
              <div className="rounded border bg-background/80 p-2.5 space-y-2 text-xs" data-testid="smart-sync-status">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={sync.phase === 'deployed' && commitsAhead > 0 ? 'text-muted-foreground' : 'font-medium'}>
                    {sync.phase === 'deployed' && commitsAhead > 0 ? `Last sync: ${sync.phaseLabel}` : sync.phaseLabel}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => onOpenChat(syncRecord.sessionId)}
                    >
                      Open sync session <ExternalLink className="ml-1 size-3" />
                    </Button>
                    {syncRecord.prUrl && syncRecord.prNumber ? (
                      <a
                        href={syncRecord.prUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs hover:bg-muted"
                      >
                        <GitPullRequest className="size-3" /> PR #{syncRecord.prNumber}
                        <ExternalLink className="size-2.5" />
                      </a>
                    ) : null}
                  </div>
                </div>

                {/* One-click Merge & Deploy when PR is open for review */}
                {sync.phase === 'pr_open' && syncRecord.prNumber ? (
                  confirmingMerge ? (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <span className="text-xs">
                        Squash-merge PR #{syncRecord.prNumber} into <code className="rounded bg-muted px-1">{syncRecord.forkBranch}</code>
                        {deployState?.enabled ? ' and rebuild the stack now?' : '?'}
                      </span>
                      <Button size="sm" className="h-7 text-xs" onClick={onMergeAndDeploy} disabled={busyMerge || !syncRecord.prHeadSha}>
                        <GitMerge className="mr-1 size-3" />
                        {deployState?.enabled ? 'Yes, merge & deploy' : 'Yes, merge PR'}
                      </Button>
                      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => onSetConfirmingMerge(false)} disabled={busyMerge}>
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <div className="pt-0.5">
                      <Button
                        size="sm"
                        className="h-7 text-xs"
                        onClick={() => onSetConfirmingMerge(true)}
                        disabled={busyMerge || !syncRecord.prHeadSha}
                        title={syncRecord.prHeadSha ? undefined : 'Refresh PR state to load exact head SHA before merging'}
                      >
                        <GitMerge className="mr-1.5 size-3.5" />
                        {deployState?.enabled ? 'Merge & deploy' : 'Merge PR'}
                      </Button>
                    </div>
                  )
                ) : null}
              </div>
            ) : null}

            {/* Smart Sync trigger controls */}
            {upstream.canSmartSync ? (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground select-none">
                  <input
                    type="checkbox"
                    className="rounded border-muted-foreground/40"
                    checked={autoMerge}
                    onChange={(e) => onSetAutoMerge(e.target.checked)}
                    disabled={busySmartSync || syncActive}
                  />
                  Auto-merge &amp; deploy when checks pass (falls back to PR if manual .env secrets needed)
                </label>
                <Button
                  size="sm"
                  onClick={onSmartSync}
                  disabled={busySmartSync || syncActive}
                  data-testid="smart-sync-button"
                >
                  {busySmartSync || syncActive ? (
                    <RefreshCw className="mr-1.5 size-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="mr-1.5 size-3.5" />
                  )}
                  {busySmartSync || syncActive
                    ? 'Smart sync running…'
                    : deployState?.enabled && autoMerge
                      ? 'Smart sync & deploy'
                      : 'Smart sync upstream'}
                </Button>
              </div>
            ) : upstream.smartSyncUnavailableReason ? (
              !isForkMode && upstream.smartSyncUnavailableReason.includes('SELF_REPO') ? (
                <p className="text-[11px] text-muted-foreground">
                  Running published images directly from <code className="rounded bg-muted px-1">{upstream.targets.upstreamRepo}</code>. (Fork Smart Sync is optional — only needed if you maintain a custom fork.)
                </p>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <p className="text-[11px] text-muted-foreground">{upstream.smartSyncUnavailableReason}</p>
                  {!upstream.frameworkProjectId &&
                  upstream.targets.isFork &&
                  upstream.targets.forkRepo &&
                  onProvisionFrameworkProject ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={onProvisionFrameworkProject}
                      disabled={busyProvision}
                      data-testid="deploy-provision-framework-button"
                    >
                      <Sparkles className="mr-1.5 size-3.5" />
                      {busyProvision ? 'Provisioning…' : 'Provision Framework project'}
                    </Button>
                  ) : null}
                </div>
              )
            ) : null}
          </div>
        ) : null}

        {message ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-foreground" data-testid="deploy-action-message">
            <span>{message}</span>
            {startedSyncSessionId ? (
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-xs"
                onClick={() => onOpenChat(startedSyncSessionId)}
              >
                Open sync session <ExternalLink className="ml-1 size-3" />
              </Button>
            ) : null}
          </div>
        ) : null}

        {/* Standard host Deploy / Update now controls */}
        <div className="flex flex-wrap items-center gap-2">
          {!deployState?.enabled ? (
            canManageSelfHost && onOpenSelfHostManager && !isForkMode ? (
              <Button size="sm" onClick={onOpenSelfHostManager} data-testid="mac-enable-updates-button">
                <RefreshCw className="mr-1.5 size-3.5" /> Enable 1-click updates on this Mac
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled>Deploy disabled (set DEPLOY_ENABLED=1)</Button>
            )
          ) : confirmingDeploy ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs">
                {isForkMode
                  ? 'Fast-forward your fork checkout and rebuild the stack now?'
                  : 'Pull the latest published release and restart cleanly? Your .env, models, and chats stay untouched (~30–60 s).'}
              </span>
              <Button size="sm" onClick={onDeployNow} disabled={busyDeploy}>
                {isForkMode ? 'Yes, deploy' : 'Yes, update now'}
              </Button>
              <Button size="sm" variant="outline" onClick={() => onSetConfirmingDeploy(false)} disabled={busyDeploy}>Cancel</Button>
            </div>
          ) : (
            <>
              <Button
                size="sm"
                variant={upstream?.canSmartSync || (!isForkMode && commitsAhead === 0) ? 'outline' : 'default'}
                onClick={() => onSetConfirmingDeploy(true)}
                disabled={deploying}
                data-testid="deploy-now-button"
              >
                <RefreshCw className={`mr-1.5 size-3.5 ${deploying ? 'animate-spin' : ''}`} />{' '}
                {deploying
                  ? 'Deploying…'
                  : isForkMode
                    ? 'Deploy now'
                    : commitsAhead > 0 && comp?.latestRelease?.tagName
                      ? `Update to ${comp.latestRelease.tagName}`
                      : 'Update now'}
              </Button>
              {canManageSelfHost && onOpenSelfHostManager && !isForkMode ? (
                <Button size="sm" variant="outline" onClick={onOpenSelfHostManager} data-testid="mac-manage-server-button">
                  Manage local server…
                </Button>
              ) : null}
            </>
          )}
        </div>

        {/* Stock published-image update & auto-update helper (macOS + Linux, no sudo) */}
        {!isForkMode && !deployState?.enabled ? (
          <div className="rounded-md border bg-muted/20 p-3 space-y-2.5" data-testid="stock-update-guide">
            <div className="text-xs">
              <p className="font-medium text-foreground">Update &amp; auto-update (published images — macOS &amp; Linux)</p>
              <p className="mt-0.5 text-muted-foreground">
                Run once inside your Digby install folder to update now and permanently unlock the 1-click Update button above plus automatic nightly updates. No git clone or sudo needed — your <code className="rounded bg-muted px-1">.env</code> and data stay untouched.
              </p>
            </div>
            <CopyableCommandRow label="1-time setup: update now + enable 1-click UI updates & nightly auto-updates" command={STOCK_ONE_TIME_SETUP_CMD} />
            <details className="text-xs">
              <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
                Or run individual update commands
              </summary>
              <div className="mt-2 space-y-2.5">
                <CopyableCommandRow label="Update now only (restarts only if a newer image exists)" command={STOCK_UPDATE_NOW_CMD} />
                <CopyableCommandRow label="Enable automatic daily updates (macOS launchd / Linux systemd or cron)" command={STOCK_AUTO_UPDATE_CMD} />
                <CopyableCommandRow label="Unlock the in-app Update button on this machine" command={STOCK_DEPLOY_BUTTON_CMD} />
              </div>
            </details>
          </div>
        ) : null}

        {st?.logTail ? (
          <details>
            <summary className="cursor-pointer text-xs text-muted-foreground">Last deploy log</summary>
            <pre className="mt-2 max-h-48 overflow-auto rounded bg-muted p-2 text-[11px] whitespace-pre-wrap">{st.logTail}</pre>
          </details>
        ) : null}
      </CardContent>
    </Card>
  );
}

function DeployCard({
  onOpenChat,
  onConfiguredRepo,
  busyProvision,
  onProvisionFrameworkProject,
  refreshSignal,
}: {
  onOpenChat: (chatId: string) => void;
  onConfiguredRepo?: (repo: string | null) => void;
  busyProvision?: boolean;
  onProvisionFrameworkProject?: () => void;
  refreshSignal?: number;
}) {
  const [state, setState] = useState<{ enabled: boolean; pending: boolean; status: DeployStatus | null; running?: RunningBuild } | null>(null);
  const [upstream, setUpstream] = useState<UpstreamSyncStatus | null>(null);
  const [upstreamLoading, setUpstreamLoading] = useState(false);
  const [busyDeploy, setBusyDeploy] = useState(false);
  const [busySmartSync, setBusySmartSync] = useState(false);
  const [busyMerge, setBusyMerge] = useState(false);
  const [confirmingDeploy, setConfirmingDeploy] = useState(false);
  const [confirmingMerge, setConfirmingMerge] = useState(false);
  const [autoMerge, setAutoMerge] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [startedSyncSessionId, setStartedSyncSessionId] = useState<string | null>(null);
  const [deployRequestedAt, setDeployRequestedAt] = useState<string | null>(null);

  const loadDeploy = useCallback(async () => {
    try {
      setState(await deployApi.status());
    } catch {
      /* read-only card when the endpoint is unavailable */
    }
  }, []);

  const loadUpstream = useCallback(async (refresh = false) => {
    if (typeof deployApi.upstreamStatus !== 'function') return;
    setUpstreamLoading(true);
    try {
      const next = await deployApi.upstreamStatus(refresh);
      if (next) {
        setUpstream(next);
        onConfiguredRepo?.(next.targets.forkRepo ?? null);
      }
    } catch {
      /* optional upstream panel degrades quietly when offline/older backend */
    } finally {
      setUpstreamLoading(false);
    }
  }, [onConfiguredRepo]);

  useEffect(() => {
    void loadDeploy();
    void loadUpstream(false);
  }, [loadDeploy, loadUpstream]);

  useEffect(() => {
    if (refreshSignal && refreshSignal > 0) {
      void loadUpstream(true);
    }
  }, [refreshSignal, loadUpstream]);

  const activeSyncPhase = upstream?.sync?.phase;
  useEffect(() => {
    const polling =
      !!state?.pending ||
      busyDeploy ||
      !!deployRequestedAt ||
      activeSyncPhase === 'syncing' ||
      activeSyncPhase === 'deploying';
    if (!polling) return;
    const timer = setInterval(() => {
      void loadDeploy();
      void loadUpstream(false);
    }, deployRequestedAt ? 2000 : 5000);
    return () => clearInterval(timer);
  }, [state?.pending, busyDeploy, deployRequestedAt, activeSyncPhase, loadDeploy, loadUpstream]);

  // Surface a truthful terminal outcome when a user-triggered deploy finishes
  // (especially when fork-mode auto-update finishes in <1s with "up to date").
  useEffect(() => {
    if (!deployRequestedAt || state?.pending) return;
    const st = state?.status;
    if (!st?.at || st.at < deployRequestedAt) return;
    setDeployRequestedAt(null);
    const revShort = (st.revision || state?.running?.revision || '').slice(0, 8);
    if (st.result === 'failed') {
      const errText = `Deploy failed${st.reason ? `: ${st.reason}` : ''} — expand Last deploy log below.`;
      setMessage(errText);
      toast.error(errText);
    } else if (/\bup to date\b/i.test(st.logTail || '')) {
      const upRepo = upstream?.targets.upstreamRepo || 'upstream';
      const ahead = upstream?.comparison?.commitsAhead ?? 0;
      const isForkHost = (state?.running?.mode ?? upstream?.deployDefaultMode) === 'fork';
      const upText = isForkHost && ahead > 0
        ? `Fork is already up to date${revShort ? ` (${revShort})` : ''} — nothing to rebuild. Use Smart sync upstream above to pull the ${ahead} newer commit${ahead === 1 ? '' : 's'} from ${upRepo}.`
        : isForkHost
          ? `Fork is already up to date${revShort ? ` (${revShort})` : ''} — nothing to rebuild.`
          : `Already running the latest published release${revShort ? ` (${revShort})` : ''} — no restart needed.`;
      setMessage(upText);
      toast.success(upText);
    } else {
      const okText = `Deploy succeeded${revShort ? ` — running ${revShort}` : ''}.`;
      setMessage(okText);
      toast.success(okText);
    }
  }, [deployRequestedAt, state?.pending, state?.status, state?.running?.revision, upstream?.targets.upstreamRepo, upstream?.comparison?.commitsAhead]);

  const deploy = useCallback(async () => {
    setBusyDeploy(true);
    setMessage(null);
    setStartedSyncSessionId(null);
    const reqAt = new Date().toISOString();
    try {
      // No mode in the request: the host applies its own default
      // (DEPLOY_DEFAULT_MODE — 'fork' on fork-first boxes, 'pull' upstream),
      // and no tag either: the host keeps the operator's .env DIGBY_IMAGE_TAG
      // pin (a one-click deploy never un-pins to latest).
      await deployApi.deployNow({});
      setDeployRequestedAt(reqAt);
      setMessage('Deploy queued — checking your stack and updating if behind…');
      await loadDeploy();
    } catch (e: any) {
      setDeployRequestedAt(null);
      const errMsg = e?.response?.data?.error || 'Deploy request failed';
      setMessage(errMsg);
      toast.error(errMsg);
    } finally {
      setBusyDeploy(false);
      setConfirmingDeploy(false);
    }
  }, [loadDeploy]);

  const startSmartSync = useCallback(async () => {
    if (typeof deployApi.smartSync !== 'function') return;
    setBusySmartSync(true);
    setMessage(null);
    setStartedSyncSessionId(null);
    try {
      const r = await deployApi.smartSync({
        autoMerge,
        autoDeploy: !!state?.enabled,
      });
      setStartedSyncSessionId(r?.sessionId ?? null);
      setMessage('Smart upstream sync started — the coding model is merging upstream, auditing config compatibility, and running checks.');
      toast.success('Smart upstream sync session started');
      await loadUpstream(false);
    } catch (e: any) {
      const errMsg = e?.response?.data?.error || e?.message || 'Failed to start Smart Sync';
      setStartedSyncSessionId(e?.response?.data?.sessionId ?? null);
      setMessage(errMsg);
      toast.error(errMsg);
      await loadUpstream(false);
    } finally {
      setBusySmartSync(false);
    }
  }, [autoMerge, state?.enabled, loadUpstream]);

  const mergeAndDeploy = useCallback(async () => {
    const rec = upstream?.sync?.record;
    if (!rec?.prNumber || !rec.prHeadSha || typeof deployApi.mergeSmartSync !== 'function') return;
    setBusyMerge(true);
    setMessage(null);
    try {
      const r = await deployApi.mergeSmartSync({
        prNumber: rec.prNumber,
        expectedHeadSha: rec.prHeadSha,
        deploy: !!state?.enabled,
      });
      const msg = r.deployQueued
        ? `PR #${r.prNumber} merged and fork deploy queued — rebuilding the stack now.`
        : `PR #${r.prNumber} merged into ${rec.forkBranch}.`;
      setMessage(msg);
      toast.success(msg);
      await Promise.all([loadDeploy(), loadUpstream(true)]);
    } catch (e: any) {
      const errMsg = e?.response?.data?.error || 'Failed to merge PR';
      setMessage(errMsg);
      toast.error(errMsg);
    } finally {
      setBusyMerge(false);
      setConfirmingMerge(false);
    }
  }, [upstream?.sync?.record, state?.enabled, loadDeploy, loadUpstream]);

  const canManageSelfHost =
    typeof window !== 'undefined' && Boolean((window as any).__digbyDesktop?.canManageSelfHost);
  const openSelfHostManager = useCallback(() => {
    try {
      (window as any).webkit?.messageHandlers?.digby?.postMessage({ type: 'openSelfHostManager' });
    } catch {
      /* ignore when outside desktop shell */
    }
  }, []);

  return (
    <DeployCardView
      deployState={state}
      upstream={upstream}
      upstreamLoading={upstreamLoading}
      busyDeploy={busyDeploy}
      busySmartSync={busySmartSync}
      busyMerge={busyMerge}
      busyProvision={busyProvision}
      confirmingDeploy={confirmingDeploy}
      confirmingMerge={confirmingMerge}
      autoMerge={autoMerge}
      message={message}
      startedSyncSessionId={startedSyncSessionId}
      onSetConfirmingDeploy={setConfirmingDeploy}
      onSetConfirmingMerge={setConfirmingMerge}
      onSetAutoMerge={setAutoMerge}
      onDeployNow={() => void deploy()}
      onRefreshUpstream={() => void loadUpstream(true)}
      onSmartSync={() => void startSmartSync()}
      onMergeAndDeploy={() => void mergeAndDeploy()}
      onProvisionFrameworkProject={onProvisionFrameworkProject}
      onOpenChat={onOpenChat}
      canManageSelfHost={canManageSelfHost}
      onOpenSelfHostManager={openSelfHostManager}
    />
  );
}

export function FrameworkTab() {
  const router = useRouter();
  const [snap, setSnap] = useState<FrameworkSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [configuredRepo, setConfiguredRepo] = useState<string | null>(null);
  const [busyProvision, setBusyProvision] = useState(false);
  const [deployRefreshSignal, setDeployRefreshSignal] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // list() is the folder tree — the framework row rides isFrameworkProject
      // (stamped server-side from the repoUrl); sessions/workspace/digests are
      // the same reads the project pages and the Dashboard use.
      const tree = await projectsApi.list();
      const project = tree.owned.find((p) => p.isFrameworkProject) ?? null;
      if (!project) {
        setSnap({ project: null, sessions: [], goals: [], boardSource: 'unavailable', workspace: null, digestGeneratedAt: null });
        return;
      }
      const [sessionsRes, workspace, digests] = await Promise.all([
        projectsApi.sessions(project.id),
        projectsApi.getWorkspace(project.id).catch(() => null),
        fleetApi.getDigests().catch(() => null),
      ]);
      const digest = digests?.digests?.find((d) => d.projectId === project.id) ?? null;
      // Ticket 2162c692: the digest row for THIS project is structurally
      // absent (the hourly sweep excludes hidden fleet artifacts from every
      // bucket, and this project is one by definition). Read the goals
      // directly so the board reflects the real goals instead of an empty
      // array that renders the false "No active or blocked goals" sentence.
      //
      // Each leg settles ALONE (review finding 2): Promise.all would discard a
      // successful 'active' read whenever the 'blocked' leg 400s (an older
      // backend rejects the status param), turning a half-read board into the
      // 'unavailable' card. A leg that fails contributes [] — and 'unavailable'
      // is reserved for both legs failing, so a real goal is never hidden.
      const settled = digest?.goalProgress
        ? null
        : await Promise.all([
            platformFleetApi.listGoals(project.id, { status: 'active' }).catch(() => null),
            platformFleetApi.listGoals(project.id, { status: 'blocked' }).catch(() => null),
          ]).then(([active, blocked]) =>
            active === null && blocked === null ? null : { active: active ?? [], blocked: blocked ?? [] },
          );
      const board = resolveFrameworkBoard({ digest, fallback: settled });
      setSnap({
        project,
        sessions: sessionsRes?.sessions ?? [],
        goals: board.goals,
        boardSource: board.boardSource,
        workspace,
        digestGeneratedAt: board.digestGeneratedAt,
      });
    } catch (e: any) {
      setError(e?.response?.data?.error || e?.message || 'Failed to load the framework surface');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const openChat = useCallback((chatId: string) => {
    router.push(`/digby?chatId=${encodeURIComponent(chatId)}`);
  }, [router]);

  const provisionWorkspace = useCallback(async () => {
    if (!snap?.project || !snap.workspace) return;
    try {
      await projectsApi.configureWorkspace(snap.project.id, {
        repoUrl: snap.workspace.repoUrl ?? undefined,
        provider: (snap.workspace.provider as 'github' | 'git' | 'local' | null) ?? undefined,
        defaultBranch: snap.workspace.defaultBranch || undefined,
      });
      toast.success('Workspace provisioned');
      void load();
    } catch (e: any) {
      toast.error(e?.response?.data?.error || 'Workspace provisioning failed');
    }
  }, [snap?.project, snap?.workspace, load]);

  const syncWorkspace = useCallback(async () => {
    if (!snap?.project) return;
    try {
      const r = await projectsApi.syncWorkspace(snap.project.id);
      toast.success(`Workspace synced — ${r.committed} committed, ${r.skipped} skipped`);
      void load();
    } catch (e: any) {
      toast.error(e?.response?.data?.error || 'Workspace sync failed');
    }
  }, [snap?.project, load]);

  const provisionFrameworkProject = useCallback(async () => {
    if (typeof deployApi.provisionFrameworkProject !== 'function') return;
    setBusyProvision(true);
    try {
      const r = await deployApi.provisionFrameworkProject();
      toast.success(r?.created ? 'Framework project provisioned' : 'Framework project ready');
      setDeployRefreshSignal((n) => n + 1);
      await load();
    } catch (e: any) {
      toast.error(e?.response?.data?.error || 'Failed to provision Framework project');
    } finally {
      setBusyProvision(false);
    }
  }, [load]);

  return (
    <div className="space-y-4">
      <DeployCard
        onOpenChat={openChat}
        onConfiguredRepo={setConfiguredRepo}
        busyProvision={busyProvision}
        onProvisionFrameworkProject={() => void provisionFrameworkProject()}
        refreshSignal={deployRefreshSignal}
      />
      <FrameworkSurface
        snapshot={snap}
        loading={loading}
        error={error}
        configuredRepo={configuredRepo}
        busyProvision={busyProvision}
        onProvisionFrameworkProject={() => void provisionFrameworkProject()}
        onOpenChat={openChat}
        onRetry={() => void load()}
        onSyncWorkspace={() => void syncWorkspace()}
        onProvisionWorkspace={() => void provisionWorkspace()}
      />
    </div>
  );
}
