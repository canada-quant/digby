/**
 * SUP-5 proactive agents — the ONE MANAGED SCHEDULE that paces the passes.
 *
 * It is an ordinary schedule on the agent's home conversation (the SUP-2
 * schedule infrastructure: platform scheduleChatRun, the same caps, audit and
 * sweeper), recurring at the chosen cadence, its prompt starting with
 * PROACTIVE_PASS_MARKER. Its nextRunAt is kept on the next pass SLOT
 * (proactive-clock.ts — working hours, the morning pass, quiet hours, the
 * owner's timezone), so it never fires at night just to do nothing.
 *
 * MANAGED:
 *   proactive on + agent active     the schedule exists and is enabled;
 *   agent paused / stopped          it is paused (not deleted); resume
 *                                   re-enables it at the NEXT slot (no
 *                                   catch-up — SUP-2's resume rule);
 *   proactive off / agent deleted   it is cancelled.
 * syncProactiveSchedule is called on every settings change and from the SUP-2
 * pause / resume / stop / delete paths.
 *
 * THE FIRING. coding/schedule.service.ts fireScheduleTarget hands a firing
 * whose prompt carries the marker, on an agent's chat, to
 * proactiveScheduleDispatch BEFORE any model run: the pass pipeline runs
 * instead of a free-form turn (the SUP-2 pause gate and the archived-chat
 * gate already ran upstream). A firing that is not due (an early or late
 * claim, quiet hours) is skipped with the next slot written back; anything
 * unexpected FAILS CLOSED — the marker prompt never becomes a free-form run.
 */

import prisma from '../../../../config/database';
import logger from '../../../../utils/logger';
import * as ops from '../named-agent-ops';
import { normalizeNamedAgentStatus } from '../named-agent-limits';
import { ensureHomeChatFor } from '../named-agents.service';
import { PROACTIVE_PASS_PROMPT, isProactivePassPrompt, normalizeProactiveSettings } from './proactive-limits';
import { nextPassAt, passDueNow } from './proactive-clock';
import { ownerTimeZone, runProactivePass } from './proactive-pass';

export interface ScheduleSyncResult {
  scheduleId: string | null;
  enabled: boolean;
  nextPassAt: Date | null;
}

/** The managed schedule's next run: the next slot, else one cadence from now (a settings combination with no slot). */
async function nextRun(ownerId: string, settings: ReturnType<typeof normalizeProactiveSettings>, now: Date): Promise<Date> {
  const { tz } = await ownerTimeZone(ownerId);
  return nextPassAt(now, settings, tz) ?? new Date(now.getTime() + settings.cadenceHours * 3_600_000);
}

/**
 * Bring the managed schedule in line with the agent and its settings (see the
 * header). Throws an Error whose message is user-facing when the schedule
 * cannot be created (the per-chat schedule cap).
 */
export async function syncProactiveSchedule(ownerId: string, agentId: string, opts: { now?: Date } = {}): Promise<ScheduleSyncResult> {
  const now = opts.now ?? new Date();
  const [agent, row] = await Promise.all([
    prisma.namedAgent.findFirst({ where: { id: agentId, ownerId }, select: { id: true, status: true, archivedAt: true, homeChatId: true } }) as Promise<any>,
    prisma.namedAgentProactive.findFirst({ where: { agentId, ownerId } }) as Promise<any>,
  ]);
  if (!row) return { scheduleId: null, enabled: false, nextPassAt: null };
  const existing = row.scheduleId
    ? await prisma.chatSchedule.findFirst({ where: { id: row.scheduleId, userId: ownerId }, select: { id: true, sessionId: true, enabled: true, intervalSec: true, cancelledBy: true } }) as any
    : null;
  const live = !!agent && !agent.archivedAt;
  const active = live && normalizeNamedAgentStatus(agent.status) === 'active';

  if (!row.enabled || !live) {
    // Off, or the agent is gone: cancel it.
    if (existing?.enabled) await ops.cancelAgentSchedule({ ownerId, chatId: existing.sessionId, scheduleId: existing.id }).catch((err: any) => logger.warn(`proactive: could not cancel schedule ${existing.id}: ${err?.message ?? err}`));
    if (row.scheduleId) await prisma.namedAgentProactive.updateMany({ where: { agentId, ownerId }, data: { scheduleId: null } });
    return { scheduleId: null, enabled: false, nextPassAt: null };
  }
  if (!active) {
    // Paused or stopped: pause it (resume re-enables it at the next slot).
    if (existing?.enabled) {
      await ops.setAgentScheduleEnabled({ ownerId, chatId: existing.sessionId, scheduleId: existing.id, enabled: false })
        .catch((err: any) => logger.warn(`proactive: could not pause schedule ${existing.id}: ${err?.message ?? err}`));
    }
    return { scheduleId: existing?.id ?? null, enabled: false, nextPassAt: null };
  }

  const settings = normalizeProactiveSettings(row.settings);
  const intervalSec = settings.cadenceHours * 3600;
  const chatId = agent.homeChatId && existing?.sessionId === agent.homeChatId ? agent.homeChatId : await ensureHomeChatFor(ownerId, agentId);
  if (!chatId) return { scheduleId: null, enabled: false, nextPassAt: null };
  let scheduleId: string | null = existing && existing.sessionId === chatId ? existing.id : null;
  if (scheduleId && !existing.enabled) {
    try {
      await ops.setAgentScheduleEnabled({ ownerId, chatId, scheduleId, enabled: true });
    } catch {
      scheduleId = null; // cancelled for good — arm a fresh one below
    }
  }
  if (!scheduleId) {
    try {
      const s = await ops.createAgentSchedule({ ownerId, chatId, prompt: PROACTIVE_PASS_PROMPT, kind: 'recurring', intervalSec });
      scheduleId = s.id;
    } catch (err: any) {
      const msg = String(err?.message ?? '');
      throw new Error(/active schedule|at most|limit|cap/i.test(msg)
        ? 'This agent already has 5 active schedules. Remove one in its Schedules tab, then turn proactive work on.'
        : 'Could not set up the proactive schedule. Try again in a moment.');
    }
  }
  const next = await nextRun(ownerId, settings, now);
  // The managed row's cadence and next slot (scoped to the row, its chat and owner).
  // maxRuns null: the run cap would otherwise end it after 500 passes (an owner
  // row is never auto-renewed); the cadence, the daily cap and the sliding
  // lifetime still bound it.
  await prisma.chatSchedule.updateMany({
    where: { id: scheduleId, sessionId: chatId, userId: ownerId },
    data: { nextRunAt: next, intervalSec, prompt: PROACTIVE_PASS_PROMPT, maxRuns: null },
  });
  if (row.scheduleId !== scheduleId) await prisma.namedAgentProactive.updateMany({ where: { agentId, ownerId }, data: { scheduleId } });
  return { scheduleId, enabled: true, nextPassAt: next };
}

/** Best-effort sync from the SUP-2 lifecycle paths (pause / resume / stop / delete). Never throws. */
export async function syncProactiveScheduleQuietly(ownerId: string, agentId: string): Promise<void> {
  try {
    const row = await prisma.namedAgentProactive.findFirst({ where: { agentId, ownerId }, select: { agentId: true } });
    if (!row) return;
    await syncProactiveSchedule(ownerId, agentId);
  } catch (err: any) {
    logger.warn(`proactive: schedule sync for agent ${agentId} failed: ${err?.message ?? err}`);
  }
}

export type DispatchOutcome = { started: boolean; reason?: string };

/**
 * The managed schedule fired (coding/schedule.service.ts fireScheduleTarget).
 * null = not a proactive firing (the caller carries on as before). Otherwise
 * the pass is started in the background ({started: true}) or the firing is
 * skipped with a reason — and never falls through to a free-form run.
 */
export async function proactiveScheduleDispatch(s: { id: string; sessionId: string; prompt: string | null | undefined }, opts: { now?: Date } = {}): Promise<DispatchOutcome | null> {
  if (!isProactivePassPrompt(s.prompt)) return null;
  const now = opts.now ?? new Date();
  try {
    const row = await prisma.namedAgentProactive.findFirst({ where: { scheduleId: s.id } }) as any;
    const agent = row
      ? await prisma.namedAgent.findFirst({ where: { id: row.agentId, ownerId: row.ownerId, archivedAt: null, homeChatId: s.sessionId }, select: { id: true, status: true } }) as any
      : null;
    if (!row || !row.enabled || !agent) {
      // An orphaned managed schedule (proactive off, the agent gone, another chat): retire it.
      await prisma.chatSchedule.updateMany({ where: { id: s.id, enabled: true }, data: { enabled: false, lastStatus: 'cancelled', cancelledBy: 'machine', disabledAt: now } }).catch(() => undefined);
      return { started: false, reason: 'proactive_off' };
    }
    if (normalizeNamedAgentStatus(agent.status) !== 'active') return { started: false, reason: 'agent_paused' };
    const settings = normalizeProactiveSettings(row.settings);
    const { tz } = await ownerTimeZone(row.ownerId);
    const due = passDueNow(now, settings, tz, row.lastPassAt ? new Date(row.lastPassAt) : null);
    const next = nextPassAt(now, settings, tz) ?? new Date(now.getTime() + settings.cadenceHours * 3_600_000);
    await prisma.chatSchedule.updateMany({ where: { id: s.id, sessionId: s.sessionId }, data: { nextRunAt: next } }).catch(() => undefined);
    if (!due) return { started: false, reason: 'proactive_not_due' };
    void runProactivePass(row.agentId, row.ownerId, { trigger: 'schedule' }).catch((err: any) => logger.warn(`proactive: scheduled pass for agent ${row.agentId} failed: ${err?.message ?? err}`));
    return { started: true };
  } catch (err: any) {
    logger.warn(`proactive: dispatch for schedule ${s.id} failed closed: ${err?.message ?? err}`);
    return { started: false, reason: 'proactive_error' };
  }
}
