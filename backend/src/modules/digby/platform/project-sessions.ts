/**
 * Sessions view rows (SESSION_TITLES_TOPOLOGY design §A "Sessions view"):
 * ONE read — `GET /projects/:id/sessions` — returning, per chat in the
 * project, the title halves, the pin, a status (running | scheduled | idle |
 * archived), the last mutating receipt age, today's spend and the charter, all
 * computed from the same goal→lane index the topology pre-check reads
 * (platform/session-topology buildLaneIndex) plus the day's `run_spend` rows.
 * Archived rows are hidden unless asked for. Fail-open: a leg that times out
 * leaves its column null and `partial:true` on the envelope.
 */

import prisma from '../../../config/database';
import { LOOP_METRIC_KINDS } from './loop-metrics.service';
import { buildLaneIndex, type LaneIndexRow } from './session-topology';
import { splitSessionTitle } from './session-titles';

export type SessionRowStatus = 'running' | 'scheduled' | 'idle' | 'archived';

/** Optional hygiene hint surfaced on project/framework session lists (2026-11-25 wave). */
export type SessionHealthHint = 'goal_closed' | 'all_todos_blocked' | 'stale_scheduled';

/** Stale threshold for a scheduled non-supervisor lane with no mutating receipt (48h). */
export const SESSION_STALE_RECEIPT_SEC = 48 * 3600;

export interface SessionRow {
  chatId: string;
  title: string;
  goalHalf: string;
  stepHalf: string | null;
  pinned: boolean;
  status: SessionRowStatus;
  lastReceiptAgeSec: number | null;
  spendTodayUsd: number | null;
  goalId: string | null;
  goalTitle: string | null;
  /** Optional additive field: DB status of the lane's charter goal ('active' | 'blocked' | 'done' | 'archived'). */
  goalStatus?: string | null;
  todoCounts: { open: number; blocked?: number };
  runs14d: number;
  enabledSchedules: number;
  isSupervisor: boolean;
  hasWorkspaceState: boolean;
  /** Optional additive field: worktree git branch when the lane has workspace state. */
  worktreeBranch?: string | null;
  /** Optional additive hygiene badge for stale/orphan/all-blocked scheduled lanes. */
  healthHint?: SessionHealthHint | null;
  updatedAt: string;
  archivedAt: string | null;
}

export const SESSIONS_MAX_ARCHIVED = 200;

/** Pure: derive an optional lane hygiene hint for management UIs. */
export function deriveSessionHealthHint(input: {
  status: SessionRowStatus;
  isSupervisor: boolean;
  goalStatus?: string | null;
  goalTitle?: string | null;
  openTodos: number;
  blockedTodos: number;
  lastReceiptAgeSec: number | null;
  runs14d: number;
}): SessionHealthHint | null {
  if (input.isSupervisor || input.status === 'archived' || input.status === 'running') return null;
  if (input.goalStatus === 'done' || input.goalStatus === 'archived') return 'goal_closed';
  if (input.openTodos > 0 && input.blockedTodos >= input.openTodos) return 'all_todos_blocked';
  const isMonitor = !!input.goalTitle && /^\s*(?:MONITOR|PAUSED)\b/i.test(input.goalTitle);
  if (
    !isMonitor &&
    input.status === 'scheduled' &&
    input.runs14d >= 3 &&
    (input.lastReceiptAgeSec == null || input.lastReceiptAgeSec >= SESSION_STALE_RECEIPT_SEC)
  ) {
    return 'stale_scheduled';
  }
  return null;
}

/** Pure: the status of a lane row. */
export function sessionStatusFor(l: Pick<LaneIndexRow, 'running' | 'enabledSchedules'>, archived: boolean): SessionRowStatus {
  if (archived) return 'archived';
  if (l.running) return 'running';
  if (l.enabledSchedules > 0) return 'scheduled';
  return 'idle';
}

/** UTC midnight of `now`. Pure. */
export function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export async function listProjectSessions(projectId: string, userId: string, opts: { includeArchived?: boolean; now?: Date } = {}): Promise<{ sessions: SessionRow[]; partial: boolean }> {
  const now = opts.now ?? new Date();
  const index = await buildLaneIndex(projectId, userId, { now });
  const ids = index.lanes.map((l) => l.laneId);
  let partial = index.partial;
  const charterGoalIds = [...new Set(index.lanes.map((l) => l.charterGoalId).filter((g): g is string => !!g))];
  const [chatRows, spendRows, goalStatusRows, blockedTodoRows] = await Promise.all([
    ids.length ? prisma.crossModelChat.findMany({ where: { id: { in: ids } }, select: { id: true, titlePinned: true, updatedAt: true, archivedAt: true } }).catch(() => null) : Promise.resolve([]),
    ids.length ? prisma.loopMetric.groupBy({ by: ['sessionId'], where: { kind: LOOP_METRIC_KINDS.RUN_SPEND, sessionId: { in: ids }, createdAt: { gte: startOfUtcDay(now) } }, _sum: { value: true } } as any).catch(() => null) : Promise.resolve([]),
    charterGoalIds.length && typeof (prisma as any).projectGoal?.findMany === 'function'
      ? prisma.projectGoal.findMany({ where: { id: { in: charterGoalIds } }, select: { id: true, status: true } }).catch(() => null)
      : Promise.resolve([]),
    ids.length && typeof (prisma as any).projectTodo?.groupBy === 'function'
      ? (prisma.projectTodo as any).groupBy({ by: ['assigneeChatId'], where: { projectId, assigneeChatId: { in: ids }, status: 'blocked' }, _count: { _all: true } }).catch(() => null)
      : Promise.resolve([]),
  ]);
  if (chatRows == null || spendRows == null) partial = true;
  const chatBy = new Map<string, any>((chatRows ?? []).map((c: any) => [c.id, c]));
  const spendBy = new Map<string, number>((spendRows ?? []).map((r: any) => [String(r.sessionId), Number(r._sum?.value ?? 0)]));
  const goalStatusBy = new Map<string, string>((goalStatusRows ?? []).map((g: any) => [String(g.id), String(g.status)]));
  const blockedBy = new Map<string, number>((blockedTodoRows ?? []).map((r: any) => [String(r.assigneeChatId), Number(r._count?._all ?? 0)]));
  const sessions: SessionRow[] = index.lanes.map((l) => {
    const c = chatBy.get(l.laneId);
    const halves = splitSessionTitle(l.title);
    const status = sessionStatusFor(l, false);
    const goalTitle = l.charterGoalId ? index.goalTitles[l.charterGoalId] ?? null : null;
    const goalStatus = l.charterGoalId ? goalStatusBy.get(l.charterGoalId) ?? null : null;
    const openCount = l.charterTodoIds.length;
    const blockedCount = blockedBy.get(l.laneId) ?? 0;
    const healthHint = deriveSessionHealthHint({
      status,
      isSupervisor: l.isSupervisor,
      goalStatus,
      goalTitle,
      openTodos: openCount,
      blockedTodos: blockedCount,
      lastReceiptAgeSec: l.lastMutatingReceiptAgeSec,
      runs14d: l.runs14d,
    });
    return {
      chatId: l.laneId, title: l.title, goalHalf: halves.goal, stepHalf: halves.step, pinned: c?.titlePinned === true,
      status, lastReceiptAgeSec: l.lastMutatingReceiptAgeSec,
      spendTodayUsd: spendRows == null ? null : Number((spendBy.get(l.laneId) ?? 0).toFixed(4)),
      goalId: l.charterGoalId, goalTitle,
      ...(goalStatus != null ? { goalStatus } : {}),
      todoCounts: { open: openCount, ...(blockedCount > 0 ? { blocked: blockedCount } : {}) }, runs14d: l.runs14d, enabledSchedules: l.enabledSchedules,
      isSupervisor: l.isSupervisor, hasWorkspaceState: !!l.worktreeBranch,
      ...(l.worktreeBranch ? { worktreeBranch: l.worktreeBranch } : {}),
      ...(healthHint != null ? { healthHint } : {}),
      updatedAt: c?.updatedAt ? new Date(c.updatedAt).toISOString() : now.toISOString(), archivedAt: null,
    };
  });
  if (opts.includeArchived) {
    const archived = await prisma.crossModelChat.findMany({
      where: { projectId, userId, archivedAt: { not: null } },
      select: { id: true, title: true, titlePinned: true, updatedAt: true, archivedAt: true, charterGoalId: true, isSupervisor: true, isProjectSupervisor: true },
      orderBy: { archivedAt: 'desc' }, take: SESSIONS_MAX_ARCHIVED,
    }).catch(() => null);
    if (archived == null) partial = true;
    for (const a of archived ?? []) {
      const halves = splitSessionTitle(a.title);
      sessions.push({
        chatId: a.id, title: a.title, goalHalf: halves.goal, stepHalf: halves.step ?? 'archived', pinned: a.titlePinned === true, status: 'archived',
        lastReceiptAgeSec: null, spendTodayUsd: null, goalId: a.charterGoalId ?? null, goalTitle: null, todoCounts: { open: 0 }, runs14d: 0, enabledSchedules: 0,
        isSupervisor: a.isSupervisor || a.isProjectSupervisor, hasWorkspaceState: false, updatedAt: new Date(a.updatedAt).toISOString(), archivedAt: a.archivedAt ? new Date(a.archivedAt).toISOString() : null,
      });
    }
  }
  const order: Record<SessionRowStatus, number> = { running: 0, scheduled: 1, idle: 2, archived: 3 };
  sessions.sort((a, b) => order[a.status] - order[b.status] || (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));
  return { sessions, partial };
}
