/**
 * Delete must cancel first — the run-row lifetime race.
 *
 * The hole: `agent_runs` cascades from `chat_coding_state` (onDelete: Cascade),
 * and a chat / session / project delete removed those rows while a worker's
 * executor was STILL RUNNING a run it had claimed. The executor kept calling
 * tools — commits, pushes, messages — for a chat that no longer existed, and
 * every durable event append failed the agent_events → agent_runs foreign key,
 * until the heartbeat zombie guard noticed the missing row on its next
 * 2.5-minute beat.
 *
 * The fix, delete side: every delete path (crossmodel.service deleteChat,
 * platform.service deleteProject, coding.controller deleteProject,
 * coding-data deleteCodingProjectData / deleteCodingChatData) calls this guard
 * BEFORE its rows go. It asks each live executor to stop at its next step
 * boundary through the same channel the Stop button uses —
 * `requestRunCancel(sessionId)` writes the Redis cancel key the executor's 2 s
 * poll takes — then waits a short, bounded moment for the run rows to leave
 * queued/running, so the run finalizes while its rows still exist.
 *
 * The fix, executor side (run-executor.ts): a failed event append that names
 * the agent_events → agent_runs foreign key is treated as a terminal cancel —
 * the executor stops appending and cancels the run at once — so a delete that
 * bypasses this guard still cannot leave a zombie run executing tools.
 *
 * A request, never a refusal: the owner asked for the data to be gone. A busy
 * or wedged run must never make a chat undeletable, so every step here is
 * best-effort (logged, never thrown), the wait is bounded in TOTAL however many
 * sessions are involved, and the delete proceeds whatever happens.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';

/** Total wait for cancelling runs to finalize, when any of them is running. */
const RUNNING_WAIT_MS = 5_000;
/** Total wait when only queued rows were seen (no executor holds them yet). */
const QUEUED_WAIT_MS = 1_000;
/** Poll granularity while waiting. */
const POLL_MS = 250;

const ACTIVE_STATUSES = ['queued', 'running'];

export interface CancelRunsBeforeDeleteResult {
  /** How many active (queued/running) run rows were seen. */
  activeRuns: number;
  /** True when every session asked to cancel had no active row left before the wait ended. */
  settled: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** The subset of `sessionIds` that still has a queued/running row. An unreadable state counts as unsettled. */
async function unsettledSessions(sessionIds: string[]): Promise<string[]> {
  try {
    const rows = await prisma.agentRun.findMany({
      where: { sessionId: { in: sessionIds }, status: { in: ACTIVE_STATUSES } },
      select: { sessionId: true },
    });
    const live = new Set((Array.isArray(rows) ? rows : []).map((r) => r.sessionId));
    return sessionIds.filter((id) => live.has(id));
  } catch {
    return sessionIds; // not proof of settlement — keep waiting until the deadline
  }
}

/**
 * Best-effort: ask any live executor for these sessions to stop, then wait a
 * bounded moment for their run rows to leave queued/running before the caller
 * deletes the rows. NEVER throws; never waits longer than RUNNING_WAIT_MS (plus
 * one poll) in total.
 */
export async function cancelActiveRunsBeforeChatDelete(sessionIds: string[]): Promise<CancelRunsBeforeDeleteResult> {
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).filter((s) => typeof s === 'string' && s.length > 0))];
  if (!ids.length) return { activeRuns: 0, settled: true };
  try {
    const { requestRunCancel } = await import('./session-run-lock');

    // What is actually live for these sessions right now?
    let active: Array<{ sessionId: string; status: string }> = [];
    let readFailed = false;
    try {
      const rows = await prisma.agentRun.findMany({
        where: { sessionId: { in: ids }, status: { in: ACTIVE_STATUSES } },
        select: { sessionId: true, status: true },
      });
      active = Array.isArray(rows) ? rows : [];
    } catch (err: any) {
      // An unreadable state is not proof of absence — request the cancel for
      // every session anyway (a no-op where nothing is live) and wait the floor.
      readFailed = true;
      logger.warn(`run-delete-guard: active-run lookup failed for ${ids.length} session(s) (${err?.message ?? err}) — requesting cancel anyway`);
    }

    const targets = readFailed ? ids : [...new Set(active.map((r) => r.sessionId))].filter((id) => ids.includes(id));
    if (!targets.length) return { activeRuns: 0, settled: true };

    // Ask each executor (if any) to stop at its next step boundary. A queued
    // row has no executor yet; the key simply expires (TTL in session-run-lock)
    // and the row goes with the delete.
    for (const id of targets) await requestRunCancel(id).catch(() => {});

    const deadline = Date.now() + (active.some((r) => r.status === 'running') ? RUNNING_WAIT_MS : QUEUED_WAIT_MS);
    let remaining = await unsettledSessions(targets);
    while (remaining.length && Date.now() < deadline) {
      await sleep(POLL_MS);
      remaining = await unsettledSessions(remaining);
    }
    if (remaining.length) {
      logger.warn(`run-delete-guard: ${remaining.length} session(s) still have an active run row after the cancel wait — proceeding with the delete (the executor treats the post-delete foreign-key failure as a cancel)`);
    }
    return { activeRuns: active.length, settled: remaining.length === 0 };
  } catch (err: any) {
    // Never block the delete on the guard itself.
    logger.warn(`run-delete-guard: cancel-before-delete failed (${err?.message ?? err}) — proceeding with the delete`);
    return { activeRuns: 0, settled: false };
  }
}
