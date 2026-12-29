/**
 * SUP-2 named agents — the cross-module OPERATIONS the service delegates to.
 *
 * Every function here is a thin wrapper over machinery that already exists —
 * nothing is re-implemented:
 *
 *   home chat        digby.service createChat (filed into the owner's
 *                    hidden User Space like any new chat) + platform
 *                    archiveChat (archive / restore);
 *   hand-off         platform.service sendChatMessage — the REST send path:
 *                    a human turn (userTurnAt), the busy-chat queue when a run
 *                    is in progress (delivery 'queue': never steers or
 *                    preempts), the org quota, the 'chat.message' audit;
 *   schedules        platform.service scheduleChatRun / setChatScheduleEnabled /
 *                    cancelChatSchedule + schedule.service listSchedules — the
 *                    same rows, caps and audits the chat Schedules panel uses;
 *   stop             the chat Stop endpoint's own sequence (cancelRun + release
 *                    any parked ask_user wait locally, else the cross-process
 *                    stop flag) and the queue rows of the chat;
 *   share memory     context.service updateMemoryFact (the Memory tab's writer).
 *
 * Kept apart from named-agents.service.ts so the service's own logic (tenancy,
 * bounds, status, the cap) is testable against a fake database with these
 * seams mocked, and so the heavy graphs load only when used (dynamic imports).
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';

/** Activity-table audit (the platform's own `activities` rows; resource 'named_agents'). Never throws, never carries content. */
export async function auditNamedAgent(ownerId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await prisma.activity.create({ data: { userId: ownerId, action, resource: 'named_agents', metadata: metadata as any } });
  } catch (err: any) {
    logger.warn(`named-agents: audit write failed (${action}): ${err?.message ?? err}`);
  }
}

/** The title an agent's home conversation carries (pinned, so titling never renames it). */
export function homeChatTitle(agent: { name: string; emoji?: string | null }): string {
  return `${agent.emoji ? `${agent.emoji} ` : ''}${agent.name}`.slice(0, 120);
}

/** Create the agent's home conversation and mark it as the agent's. Returns the chat id. */
export async function createAgentHomeChat(ownerId: string, agent: { id: string; name: string; emoji?: string | null }): Promise<string> {
  const digbyService = (await import('../digby.service')).default;
  const chat = await digbyService.createChat(ownerId, homeChatTitle(agent), 'auto', null, false);
  await prisma.crossModelChat.updateMany({
    where: { id: chat.id, userId: ownerId },
    data: { namedAgentId: agent.id, titlePinned: true, title: homeChatTitle(agent) },
  });
  return chat.id;
}

/**
 * Keep an agent's AUTO-TITLED conversations in step with a rename (name or
 * emoji): the owner's home conversation and, SUP-6, the members' own threads
 * — for the people in `userIds` only (the service passes the owner and the
 * members who can still use the agent).
 *
 * A chat carries no "titled by hand" marker: titlePinned is set when Digby
 * titles an agent chat (so auto-titling never renames it) AND on any manual
 * rename. So a chat follows only while its title is still exactly the old
 * derived title; anything else is a title someone set by hand and is kept.
 * The guard is part of the write's own WHERE. Returns how many chats were
 * retitled; never throws (a rename never fails over a title).
 */
export async function retitleAgentChats(opts: {
  agentId: string;
  userIds: readonly string[];
  previous: { name: string; emoji?: string | null };
  next: { name: string; emoji?: string | null };
}): Promise<number> {
  const from = homeChatTitle(opts.previous);
  const to = homeChatTitle(opts.next);
  if (from === to || opts.userIds.length === 0) return 0;
  try {
    const { count } = await prisma.crossModelChat.updateMany({
      where: { namedAgentId: opts.agentId, userId: { in: [...opts.userIds] }, title: from },
      data: { title: to, titlePinned: true },
    });
    return count;
  } catch (err: any) {
    logger.warn(`named-agents: could not retitle the chats of agent ${opts.agentId} (${err?.code ?? err?.name ?? 'error'})`);
    return 0;
  }
}

/** Archive (or restore) a home conversation through the platform's own archive path. */
export async function setAgentChatArchived(ownerId: string, chatId: string, archived: boolean): Promise<void> {
  const platform = await import('../platform/platform.service');
  try {
    await platform.archiveChat({ userId: ownerId, chatId, archived, ...(archived ? { ownerAction: true } : {}) });
  } catch (err: any) {
    if (!archived) throw err;
    // A run that is still unwinding from Stop (or a schedule row) refuses the
    // platform archive with a 409; the agent is archived regardless and its
    // plain conversation is stamped directly (no workspace satellite to flip).
    logger.info(`named-agents: platform archive refused for chat ${chatId} (${err?.message ?? err}) — stamping archivedAt directly`);
    await prisma.crossModelChat.updateMany({ where: { id: chatId, userId: ownerId, archivedAt: null }, data: { archivedAt: new Date() } });
  }
}

export interface HandoffDelivery {
  delivery: 'started' | 'queued';
  position?: number;
}

/** Deliver a hand-off into the home conversation as the owner's own message (see the header). */
export async function deliverHandoff(opts: { ownerId: string; chatId: string; task: string }): Promise<HandoffDelivery> {
  const platform = await import('../platform/platform.service');
  const res: any = await platform.sendChatMessage({
    userId: opts.ownerId,
    chatId: opts.chatId,
    content: opts.task,
    userTurnAt: new Date(),
    origin: { kind: 'user' },
    delivery: 'queue',
  });
  return res?.delivery === 'started' ? { delivery: 'started' } : { delivery: 'queued', ...(typeof res?.position === 'number' ? { position: res.position } : {}) };
}

/** Cancel the run in progress on a chat (local registry, else the cross-process stop flag). true = a stop was issued. */
export async function stopAgentChatRun(chatId: string): Promise<boolean> {
  const { isRunActive, cancelRun, chatRunKeys } = await import('../coding/live-runs');
  let stopped = false;
  for (const key of chatRunKeys(chatId)) {
    if (!isRunActive(key)) continue;
    cancelRun(key);
    stopped = true;
  }
  if (stopped) {
    // Stop parity with the chat Stop button: a run parked inside ask_user is released at once.
    const { resolvePendingForSession } = await import('../coding/question-registry');
    resolvePendingForSession(chatId);
    return true;
  }
  const { hasRemoteChatRun, requestChatRunStop } = await import('../chat-agent/chat-busy');
  if (await hasRemoteChatRun(chatId)) return requestChatRunStop(chatId);
  return false;
}

/** Drop every message waiting in a chat's queue (Stop). Returns how many were dropped. */
export async function dropQueuedMessages(chatId: string, ownerId: string): Promise<number> {
  const rows = await prisma.pendingChatMessage.findMany({ where: { chatId }, select: { id: true, mode: true }, take: 100 });
  if (!rows.length) return 0;
  const { deletePending } = await import('../chat-agent/message-queue.service');
  let dropped = 0;
  for (const r of rows) {
    try {
      await deletePending(r.id);
      dropped += 1;
      if (r.mode === 'deep_research' || r.mode === 'deep_research_all') {
        const { refundDeepResearchQuota } = await import('../rate-limit.service');
        await refundDeepResearchQuota(ownerId).catch(() => undefined);
      }
    } catch { /* a row the drain consumed meanwhile — already gone */ }
  }
  return dropped;
}

/** After a resume: deliver what waited in the queue while the agent was paused. */
export async function nudgeAgentQueue(chatId: string, ownerId: string): Promise<void> {
  try {
    const { nudgeQueueDrainSoon } = await import('../chat-agent/chat-agent.service');
    nudgeQueueDrainSoon(chatId, ownerId);
  } catch (err: any) {
    logger.warn(`named-agents: queue nudge failed for chat ${chatId}: ${err?.message ?? err}`);
  }
}

/** Which of these chats have a run in progress (local + cross-process). */
export async function busyChatIds(chatIds: string[]): Promise<Set<string>> {
  if (!chatIds.length) return new Set();
  try {
    const { getBusyChatIds } = await import('../chat-agent/chat-busy');
    return await getBusyChatIds(chatIds);
  } catch {
    return new Set();
  }
}

// ── Schedules: the chat's own coding_schedules rows ─────────────────────────

export interface AgentScheduleView {
  id: string;
  name?: string | null;
  prompt: string;
  kind: 'once' | 'recurring';
  intervalSec: number | null;
  cronExpr?: string | null;
  timezone?: string | null;
  nextRunAt: Date | string | null;
  enabled: boolean;
  lastFiredAt: Date | string | null;
  lastStatus: string | null;
  runsCount: number;
}

function toScheduleView(s: any): AgentScheduleView {
  return {
    id: s.id,
    ...(typeof s.name === 'string' && s.name ? { name: s.name } : {}),
    prompt: String(s.prompt ?? ''),
    kind: s.kind === 'once' ? 'once' : 'recurring',
    intervalSec: typeof s.intervalSec === 'number' ? s.intervalSec : null,
    ...(typeof s.cronExpr === 'string' && s.cronExpr ? { cronExpr: s.cronExpr } : {}),
    ...(typeof s.timezone === 'string' && s.timezone ? { timezone: s.timezone } : {}),
    nextRunAt: s.nextRunAt ?? null,
    enabled: s.enabled === true,
    lastFiredAt: s.lastFiredAt ?? null,
    lastStatus: s.lastStatus ?? null,
    runsCount: typeof s.runsCount === 'number' ? s.runsCount : 0,
  };
}

export async function listAgentSchedules(chatId: string): Promise<AgentScheduleView[]> {
  const { listSchedules } = await import('../coding/schedule.service');
  return (await listSchedules(chatId)).map(toScheduleView);
}

export async function createAgentSchedule(opts: {
  ownerId: string;
  chatId: string;
  prompt: string;
  kind: 'once' | 'recurring';
  intervalSec?: number;
  name?: string | null;
  cronExpr?: string | null;
  timezone?: string | null;
  maxRuns?: number;
}): Promise<AgentScheduleView & { warning?: string }> {
  const platform = await import('../platform/platform.service');
  // The owner set it up in the Agents screen or live owner turn: owner-authored and owner-subscribed (its results are content they asked for).
  const res: any = await platform.scheduleChatRun({
    userId: opts.ownerId,
    chatId: opts.chatId,
    prompt: opts.prompt,
    kind: opts.kind,
    ...(typeof opts.intervalSec === 'number' ? { intervalSec: opts.intervalSec } : {}),
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.cronExpr ? { cronExpr: opts.cronExpr } : {}),
    ...(opts.timezone ? { timezone: opts.timezone } : {}),
    ...(typeof opts.maxRuns === 'number' ? { maxRuns: opts.maxRuns } : {}),
    promptSetBy: 'user',
    ownerSubscribed: true,
  });
  return { ...toScheduleView(res), ...(res?.capWarning ? { warning: String(res.capWarning) } : {}) };
}

export async function setAgentScheduleEnabled(opts: { ownerId: string; chatId: string; scheduleId: string; enabled: boolean }): Promise<AgentScheduleView> {
  const platform = await import('../platform/platform.service');
  const res = await platform.setChatScheduleEnabled({ userId: opts.ownerId, chatId: opts.chatId, scheduleId: opts.scheduleId, enabled: opts.enabled });
  return toScheduleView(res.schedule);
}

export async function cancelAgentSchedule(opts: { ownerId: string; chatId: string; scheduleId: string }): Promise<void> {
  const platform = await import('../platform/platform.service');
  await platform.cancelChatSchedule({ userId: opts.ownerId, chatId: opts.chatId, scheduleId: opts.scheduleId });
}

/** Cancel every enabled schedule on a chat (archive). Returns how many. */
export async function cancelAllAgentSchedules(ownerId: string, chatId: string): Promise<number> {
  const rows = await prisma.chatSchedule.findMany({ where: { sessionId: chatId, enabled: true }, select: { id: true }, take: 50 });
  let n = 0;
  for (const r of rows) {
    try {
      await cancelAgentSchedule({ ownerId, chatId, scheduleId: r.id });
      n += 1;
    } catch (err: any) {
      logger.warn(`named-agents: could not cancel schedule ${r.id}: ${err?.message ?? err}`);
    }
  }
  return n;
}

// ── Memory: share one agent fact into the owner's general memory ────────────

/** The user's general-memory cap (platform/account-tools.ts MEMORY_FACT_CAP). */
const USER_MEMORY_FACT_CAP = 500;

export async function shareFactToUserMemory(ownerId: string, key: string, value: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const contextService = (await import('../context.service')).default;
  const facts = await contextService.getUserMemory(ownerId);
  const visible = Object.keys(facts).filter((k) => !k.startsWith('__'));
  if (!Object.prototype.hasOwnProperty.call(facts, key) && visible.length >= USER_MEMORY_FACT_CAP) {
    return { ok: false, message: `Your memory is full (${visible.length} facts). Remove some in Account → Memory first.` };
  }
  await contextService.updateMemoryFact(ownerId, key, value, 'api');
  return { ok: true };
}
