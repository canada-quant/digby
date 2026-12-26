/**
 * Deterministic lane-schedule hygiene (2026-11-25 autonomous fleet wave).
 *
 * Closes two persistent zombie-lane leaks where completed work kept firing on
 * recurring schedules (and thus stayed invisible to lane-retire.ts and
 * idle-chat-archiver.ts, which both skip any lane with enabledSchedules > 0):
 *
 *   1. `pauseSchedulesForClosedGoal` — when a ProjectGoal transitions to
 *      'done' or 'archived' (explicit updateGoal or maybeAutoCompleteGoal),
 *      auto-pause MACHINE-authored recurring schedules on non-supervisor lanes
 *      chartered to that goal that hold no other open todos under live goals.
 *   2. `pauseSchedulesForClosedTicket` — when a feedback ticket transitions
 *      to a closed status, auto-pause MACHINE-authored recurring schedules on
 *      its dispatched lane if it is a non-supervisor lane with no other live
 *      tickets and no open todos under live goals.
 *
 * Strict safety invariants:
 *   - NEVER touches owner-authored schedules (`promptSetBy: 'user'` or legacy
 *     NULL) or `ownerSubscribed: true` schedules.
 *   - NEVER touches Fleet or Project Supervisor chats.
 *   - NEVER pauses a lane that still holds open todos under another active or
 *     blocked goal (or, for tickets, another non-closed ticket).
 *   - Reversible pause (`enabled: false`, `lastStatus: 'paused:charter_done'`
 *     or `'paused:ticket_closed'`, `cancelledBy: 'machine'`), emits
 *     `schedule_disabled`, and NEVER throws.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { LOOP_METRIC_KINDS, recordLoopMetric } from './loop-metrics.service';
import { isAnySupervisorChat } from './supervision-scope';

export const PAUSED_CHARTER_DONE_STATUS = 'paused:charter_done';
export const PAUSED_TICKET_CLOSED_STATUS = 'paused:ticket_closed';
export const SKIPPED_ALL_TODOS_BLOCKED_STATUS = 'skipped:all_todos_blocked';

const OPEN_TODO_STATUSES = ['pending', 'in_progress', 'blocked'];
const LIVE_GOAL_STATUSES = ['active', 'blocked'];
const CLOSED_TICKET_STATUSES = [
  'done',
  'deployed_verified',
  'resolved',
  'closed',
  'archived',
  'rejected',
  'duplicate',
  'wontfix',
];

export interface PauseCascadeResult {
  lanesChecked: number;
  schedulesPaused: number;
  pausedScheduleIds: string[];
  pausedChatIds: string[];
}

const EMPTY_RESULT: PauseCascadeResult = {
  lanesChecked: 0,
  schedulesPaused: 0,
  pausedScheduleIds: [],
  pausedChatIds: [],
};

/** Pure predicate: only explicit machine-authored, non-subscribed recurring rows may auto-pause. */
export function isAutoPausableMachineSchedule(row: {
  kind?: string | null;
  enabled?: boolean | null;
  promptSetBy?: string | null;
  ownerSubscribed?: boolean | null;
}): boolean {
  return (
    row.enabled === true &&
    row.kind === 'recurring' &&
    row.promptSetBy === 'machine' &&
    row.ownerSubscribed !== true
  );
}

/**
 * Pause enabled machine-authored recurring schedules on non-supervisor lanes
 * chartered to a goal that just closed ('done' | 'archived').
 * Best-effort, bounded, fail-open: never throws.
 */
export async function pauseSchedulesForClosedGoal(
  goalId: string,
  userId: string,
  opts: { now?: Date; phase?: 'goal_closed_pause' | 'orphan_sweep_pause' } = {},
): Promise<PauseCascadeResult> {
  if (!goalId || !userId) return EMPTY_RESULT;
  const now = opts.now ?? new Date();
  const phase = opts.phase ?? 'goal_closed_pause';
  try {
    if (
      typeof (prisma as any).crossModelChat?.findMany !== 'function' ||
      typeof (prisma as any).chatSchedule?.findMany !== 'function'
    ) {
      return EMPTY_RESULT;
    }

    const chartered = await prisma.crossModelChat.findMany({
      where: {
        userId,
        charterGoalId: goalId,
        archivedAt: null,
        isSupervisor: false,
        isProjectSupervisor: false,
      },
      select: { id: true, projectId: true },
      take: 50,
    });
    if (!Array.isArray(chartered) || chartered.length === 0) return EMPTY_RESULT;

    const candidateIds = chartered.map((c) => c.id);

    // Exclude any lane still holding an open todo under ANOTHER live goal.
    let busyWithOtherGoal = new Set<string>();
    if (typeof (prisma as any).projectTodo?.findMany === 'function') {
      const otherTodos = await prisma.projectTodo.findMany({
        where: {
          assigneeChatId: { in: candidateIds },
          goalId: { not: goalId },
          status: { in: OPEN_TODO_STATUSES },
          goal: { status: { in: LIVE_GOAL_STATUSES } },
        },
        select: { assigneeChatId: true },
        take: 200,
      });
      busyWithOtherGoal = new Set(
        (otherTodos ?? [])
          .map((t: any) => String(t?.assigneeChatId ?? ''))
          .filter(Boolean),
      );
    }

    const eligibleChatIds = candidateIds.filter((id) => !busyWithOtherGoal.has(id));
    if (!eligibleChatIds.length) {
      return { lanesChecked: candidateIds.length, schedulesPaused: 0, pausedScheduleIds: [], pausedChatIds: [] };
    }

    const schedules = await prisma.chatSchedule.findMany({
      where: {
        sessionId: { in: eligibleChatIds },
        enabled: true,
        kind: 'recurring',
        promptSetBy: 'machine',
        // ownerSubscribed is nullable Boolean? (NULL on all machine schedules) —
        // in SQL, `ownerSubscribed = false` never matches NULL rows.
        OR: [{ ownerSubscribed: null }, { ownerSubscribed: false }],
      },
      select: { id: true, sessionId: true, kind: true, enabled: true, promptSetBy: true, ownerSubscribed: true, runsCount: true },
      take: 100,
    });
    const toPause = (schedules ?? []).filter((s) => isAutoPausableMachineSchedule(s));
    if (!toPause.length) {
      return { lanesChecked: candidateIds.length, schedulesPaused: 0, pausedScheduleIds: [], pausedChatIds: [] };
    }

    const pausedScheduleIds: string[] = [];
    const pausedChatSet = new Set<string>();
    const emitMod = await import('../coding/schedule.service').catch(() => null);

    for (const row of toPause) {
      try {
        const res = await prisma.chatSchedule.updateMany({
          where: { id: row.id, enabled: true },
          data: {
            enabled: false,
            lastStatus: PAUSED_CHARTER_DONE_STATUS,
            cancelledBy: 'machine',
            disabledAt: now,
          },
        });
        if (!res || Number((res as any).count ?? 0) === 0) continue;
        pausedScheduleIds.push(row.id);
        pausedChatSet.add(row.sessionId);
        if (emitMod?.emitScheduleDisabled) {
          await emitMod
            .emitScheduleDisabled(
              { id: row.id, sessionId: row.sessionId, kind: row.kind },
              'charter_done',
              row.runsCount ?? 0,
              { detail: `charter goal ${goalId.slice(0, 8)} closed` },
            )
            .catch(() => {});
        }
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.STALE_WORK_HYGIENE,
          sessionId: row.sessionId,
          meta: { phase, scheduleId: row.id, goalId: goalId.slice(0, 8), status: PAUSED_CHARTER_DONE_STATUS },
        });
      } catch (err: any) {
        logger.warn(`lane-schedule-hygiene: failed to pause schedule ${row.id.slice(0, 8)} for closed goal ${goalId.slice(0, 8)}: ${err?.message ?? err}`);
      }
    }

    if (pausedScheduleIds.length > 0) {
      logger.info(
        `lane-schedule-hygiene: paused ${pausedScheduleIds.length} machine recurring schedule(s) across ${pausedChatSet.size} lane(s) for closed goal ${goalId.slice(0, 8)}`,
      );
    }

    return {
      lanesChecked: candidateIds.length,
      schedulesPaused: pausedScheduleIds.length,
      pausedScheduleIds,
      pausedChatIds: [...pausedChatSet],
    };
  } catch (err: any) {
    logger.warn(`lane-schedule-hygiene: closed-goal cascade failed for ${goalId.slice(0, 8)} (non-fatal): ${err?.message ?? err}`);
    return EMPTY_RESULT;
  }
}

/**
 * Pause enabled machine-authored recurring schedules on a closed ticket's
 * dispatched lane when the lane is not a supervisor and owns no other open
 * tickets or open todos under live goals. Best-effort; never throws.
 */
export async function pauseSchedulesForClosedTicket(
  ticketId: string,
  dispatchedTo: string | null | undefined,
  opts: { now?: Date } = {},
): Promise<PauseCascadeResult> {
  const chatId = typeof dispatchedTo === 'string' ? dispatchedTo.trim() : '';
  if (!ticketId || !chatId) return EMPTY_RESULT;
  const now = opts.now ?? new Date();
  try {
    if (
      typeof (prisma as any).crossModelChat?.findUnique !== 'function' ||
      typeof (prisma as any).chatSchedule?.findMany !== 'function'
    ) {
      return EMPTY_RESULT;
    }

    const chat = await prisma.crossModelChat.findUnique({
      where: { id: chatId },
      select: { id: true, archivedAt: true, isSupervisor: true, isProjectSupervisor: true },
    });
    if (!chat || chat.archivedAt || isAnySupervisorChat(chat)) {
      return EMPTY_RESULT;
    }

    // Do not pause if another non-closed ticket is still dispatched to this lane.
    if (typeof (prisma as any).userFeatureRequest?.count === 'function') {
      const otherTickets = await prisma.userFeatureRequest.count({
        where: {
          id: { not: ticketId },
          status: { notIn: CLOSED_TICKET_STATUSES },
          context: { path: ['dispatchedTo'], equals: chatId },
        },
      });
      if (Number(otherTickets) > 0) {
        return { lanesChecked: 1, schedulesPaused: 0, pausedScheduleIds: [], pausedChatIds: [] };
      }
    }

    // Do not pause if this lane holds open todos under a live goal.
    if (typeof (prisma as any).projectTodo?.count === 'function') {
      const openTodos = await prisma.projectTodo.count({
        where: {
          assigneeChatId: chatId,
          status: { in: OPEN_TODO_STATUSES },
          goal: { status: { in: LIVE_GOAL_STATUSES } },
        },
      });
      if (Number(openTodos) > 0) {
        return { lanesChecked: 1, schedulesPaused: 0, pausedScheduleIds: [], pausedChatIds: [] };
      }
    }

    const schedules = await prisma.chatSchedule.findMany({
      where: {
        sessionId: chatId,
        enabled: true,
        kind: 'recurring',
        promptSetBy: 'machine',
        // ownerSubscribed is nullable Boolean? (NULL on all machine schedules).
        OR: [{ ownerSubscribed: null }, { ownerSubscribed: false }],
      },
      select: { id: true, sessionId: true, kind: true, enabled: true, promptSetBy: true, ownerSubscribed: true, runsCount: true },
      take: 25,
    });
    const toPause = (schedules ?? []).filter((s) => isAutoPausableMachineSchedule(s));
    if (!toPause.length) {
      return { lanesChecked: 1, schedulesPaused: 0, pausedScheduleIds: [], pausedChatIds: [] };
    }

    const pausedScheduleIds: string[] = [];
    const emitMod = await import('../coding/schedule.service').catch(() => null);

    for (const row of toPause) {
      try {
        const res = await prisma.chatSchedule.updateMany({
          where: { id: row.id, enabled: true },
          data: {
            enabled: false,
            lastStatus: PAUSED_TICKET_CLOSED_STATUS,
            cancelledBy: 'machine',
            disabledAt: now,
          },
        });
        if (!res || Number((res as any).count ?? 0) === 0) continue;
        pausedScheduleIds.push(row.id);
        if (emitMod?.emitScheduleDisabled) {
          await emitMod
            .emitScheduleDisabled(
              { id: row.id, sessionId: row.sessionId, kind: row.kind },
              'charter_done',
              row.runsCount ?? 0,
              { detail: `ticket ${ticketId.slice(0, 8)} closed` },
            )
            .catch(() => {});
        }
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.STALE_WORK_HYGIENE,
          sessionId: row.sessionId,
          meta: { phase: 'ticket_closed_pause', scheduleId: row.id, ticketId: ticketId.slice(0, 8), status: PAUSED_TICKET_CLOSED_STATUS },
        });
      } catch (err: any) {
        logger.warn(`lane-schedule-hygiene: failed to pause schedule ${row.id.slice(0, 8)} for closed ticket ${ticketId.slice(0, 8)}: ${err?.message ?? err}`);
      }
    }

    if (pausedScheduleIds.length > 0) {
      logger.info(
        `lane-schedule-hygiene: paused ${pausedScheduleIds.length} machine recurring schedule(s) on lane ${chatId.slice(0, 8)} for closed ticket ${ticketId.slice(0, 8)}`,
      );
    }

    return {
      lanesChecked: 1,
      schedulesPaused: pausedScheduleIds.length,
      pausedScheduleIds,
      pausedChatIds: pausedScheduleIds.length > 0 ? [chatId] : [],
    };
  } catch (err: any) {
    logger.warn(`lane-schedule-hygiene: closed-ticket cascade failed for ${ticketId.slice(0, 8)} (non-fatal): ${err?.message ?? err}`);
    return EMPTY_RESULT;
  }
}
