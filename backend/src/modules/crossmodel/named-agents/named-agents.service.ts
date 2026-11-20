/**
 * SUP-2 named agents — persistence, lifecycle and hand-off.
 *
 * TENANCY. OWNER-ONLY: every read and write is scoped by `ownerId` INSIDE the
 * query, so an agent the caller does not own is a 404 exactly like a missing
 * id (no existence leak). There is no sharing in SUP-2 — team agents (SUP-6)
 * attach later through `organizationId` + a members table. A Digby Kids
 * account is refused on every route (rejectChild) and again here.
 *
 * ADMIN-ONLY MODEL (the CHAT-11 rule). Only an admin may set `model`; a
 * non-admin sending one is refused (403); the field is absent from every
 * response a non-admin receives; the run applies it only while its setter is
 * still an admin and the instance's model policy (sovereign included) accepts
 * it (named-agent-runtime.ts → resolveAssistantModelForRun).
 *
 * LIFECYCLE.
 *   create    a row + its HOME conversation (a real chat carrying namedAgentId,
 *             filed into the owner's hidden User Space, title pinned).
 *   hand-off  the owner's task posted into the home conversation as their own
 *             message (named-agent-ops deliverHandoff). Refused unless active.
 *   pause     status 'paused': no schedule firing, no new run on its chats (a
 *             queued hand-off waits); the run in progress finishes.
 *   resume    status 'active' + the queue drain is nudged.
 *   stop      status 'stopped' + the run in progress is cancelled and the
 *             chat's queue dropped.
 *   delete    ARCHIVE: archivedAt + 'stopped', runs stopped, schedules
 *             cancelled, the conversation archived (kept, loadable), memories
 *             kept. Archived agents leave every list and stop counting
 *             against the cap.
 *
 * BOUNDS. Field shapes are validated by the route schema; the 10-per-user cap
 * is enforced HERE under a per-user Postgres advisory lock (the assistants /
 * prompt-templates idiom), so racing creates cannot overshoot it.
 */

import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { isAdminViewer } from '../view/view-mode';
import { ASSISTANT_TOOL_GROUPS, normalizeAssistantToolGroups, type AssistantToolGroupId } from '../assistants/assistant-tools';
import { ACTION_CATEGORIES, NEVER_AUTO_APPROVABLE_CATEGORIES } from '../action-rules/action-categories';
import {
  NAMED_AGENT_COLORS,
  NAMED_AGENT_LIMITS,
  NAMED_AGENT_STATUS_NOTE,
  defaultNamedAgentColor,
  normalizeNamedAgentColor,
  normalizeNamedAgentStatus,
  type NamedAgentColor,
  type NamedAgentStatus,
} from './named-agent-limits';
import { normalizeNamedAgentRules, validateNamedAgentRules, type NamedAgentRule, type NamedAgentRuleInput } from './named-agent-rules';
import { checkAgentMemoryFact, deleteAgentMemory, listAgentMemories, rememberForAgent, type NamedAgentMemoryDto } from './named-agent-memory';
import * as ops from './named-agent-ops';
import { isProactivePassPrompt } from './proactive/proactive-limits';

/** SUP-5: keep the agent's managed proactive schedule in step with its status. Best-effort; never breaks the lifecycle action. */
async function syncProactive(ownerId: string, agentId: string): Promise<void> {
  try {
    const { syncProactiveScheduleQuietly } = await import('./proactive/proactive-schedule');
    await syncProactiveScheduleQuietly(ownerId, agentId);
  } catch (err: any) {
    logger.warn(`named-agents: proactive schedule sync for agent ${agentId} failed: ${err?.message ?? err}`);
  }
}

export interface NamedAgentViewer {
  id: string;
  role?: string | null;
  email?: string | null;
  isChild?: boolean;
}

export interface NamedAgentInput {
  name: string;
  description?: string;
  emoji?: string | null;
  color?: string | null;
  instructions?: string;
  toolGroups?: AssistantToolGroupId[] | null;
  model?: string | null;
  approvalRules?: NamedAgentRuleInput[];
  readsUserMemory?: boolean;
}

/** The card shape (the list). */
export interface NamedAgentSummaryDto {
  id: string;
  name: string;
  description: string;
  emoji: string | null;
  color: NamedAgentColor | null;
  status: NamedAgentStatus;
  statusNote: string;
  statusChangedAt: Date | null;
  toolGroups: AssistantToolGroupId[] | null;
  readsUserMemory: boolean;
  homeChatId: string | null;
  ruleCount: number;
  /** Enabled schedules on the home conversation. */
  scheduleCount: number;
  /** The earliest enabled schedule's next firing. */
  nextRunAt: Date | null;
  /** A run is in progress on one of its chats. */
  running: boolean;
  /** Approvals (pending confirmations) and questions waiting on the owner. */
  waitingCount: number;
  lastHandoffAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** Admins only — absent for everyone else. */
  model?: string | null;
}

/** The full shape (read, create, edit). */
export interface NamedAgentDetailDto extends NamedAgentSummaryDto {
  instructions: string;
  approvalRules: NamedAgentRule[];
  schedules: ops.AgentScheduleView[];
  memoryCount: number;
}

const ROW_SELECT = {
  id: true, ownerId: true, name: true, description: true, emoji: true, color: true, instructions: true,
  toolGroups: true, model: true, modelSetById: true, approvalRules: true, readsUserMemory: true,
  status: true, statusChangedAt: true, homeChatId: true, lastHandoffAt: true, archivedAt: true,
  createdAt: true, updatedAt: true,
} as const;

type Row = {
  id: string; ownerId: string; name: string; description: string; emoji: string | null; color: string | null;
  instructions: string; toolGroups: unknown; model: string | null; modelSetById: string | null; approvalRules: unknown;
  readsUserMemory: boolean; status: string; statusChangedAt: Date | null; homeChatId: string | null;
  lastHandoffAt: Date | null; archivedAt: Date | null; createdAt: Date; updatedAt: Date;
};

interface Scope {
  userId: string;
  admin: boolean;
}

const notFound = () => new AppError(404, 'Agent not found');
const adminOnlyModel = () => new AppError(403, 'Only an admin can choose an agent\'s model.');
const childRefused = () => new AppError(403, 'This feature is not available on a child account.');

// ── Scope + reads ────────────────────────────────────────────────────────────

/** The caller's scope: an adult, active account (kids are refused — the route's rejectChild is the first fence). */
async function scopeFor(viewer: NamedAgentViewer): Promise<Scope> {
  if (viewer.isChild) throw childRefused();
  const row = await prisma.user.findUnique({ where: { id: viewer.id }, select: { id: true, role: true, email: true, isChild: true, isActive: true, deletedAt: true } });
  if (!row || row.isActive === false || row.deletedAt) throw new AppError(401, 'Not signed in');
  if (row.isChild) throw childRefused();
  return { userId: row.id, admin: isAdminViewer(row as any) };
}

/** The caller's LIVE agent by id, or 404. */
async function ownedRow(scope: Scope, id: string): Promise<Row> {
  const row = await prisma.namedAgent.findFirst({ where: { id, ownerId: scope.userId, archivedAt: null }, select: ROW_SELECT }) as Row | null;
  if (!row) throw notFound();
  return row;
}

/** Every chat that belongs to these agents (the home conversation today; channel threads later). */
async function agentChatIds(ownerId: string, agentIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!agentIds.length) return out;
  const chats = await prisma.crossModelChat.findMany({
    where: { userId: ownerId, namedAgentId: { in: agentIds } },
    select: { id: true, namedAgentId: true },
    take: 500,
  });
  for (const c of chats as Array<{ id: string; namedAgentId: string | null }>) {
    if (!c.namedAgentId) continue;
    out.set(c.namedAgentId, [...(out.get(c.namedAgentId) ?? []), c.id]);
  }
  return out;
}

interface Signals {
  scheduleCount: number;
  nextRunAt: Date | null;
  running: boolean;
  waitingCount: number;
}

/** Live signals per agent: enabled schedules, a run in progress, approvals waiting. Batched; best-effort. */
async function signalsFor(ownerId: string, rows: Row[]): Promise<Map<string, Signals>> {
  const out = new Map<string, Signals>();
  for (const r of rows) out.set(r.id, { scheduleCount: 0, nextRunAt: null, running: false, waitingCount: 0 });
  if (!rows.length) return out;
  try {
    const chatsByAgent = await agentChatIds(ownerId, rows.map((r) => r.id));
    const agentOfChat = new Map<string, string>();
    for (const [agentId, chatIds] of chatsByAgent) for (const c of chatIds) agentOfChat.set(c, agentId);
    const chatIds = [...agentOfChat.keys()];
    if (!chatIds.length) return out;
    const now = new Date();
    const [schedules, confirmations, questions, busy] = await Promise.all([
      prisma.chatSchedule.findMany({ where: { sessionId: { in: chatIds }, enabled: true }, select: { sessionId: true, nextRunAt: true }, take: 200 }),
      prisma.pendingConfirmation.findMany({ where: { userId: ownerId, chatId: { in: chatIds }, status: 'pending', expiresAt: { gt: now } }, select: { chatId: true }, take: 500 }),
      prisma.ownerQuestion.findMany({ where: { userId: ownerId, chatId: { in: chatIds }, status: 'open' }, select: { chatId: true }, take: 500 }),
      ops.busyChatIds(chatIds),
    ]);
    for (const s of schedules as Array<{ sessionId: string; nextRunAt: Date }>) {
      const sig = out.get(agentOfChat.get(s.sessionId) ?? '');
      if (!sig) continue;
      sig.scheduleCount += 1;
      if (!sig.nextRunAt || s.nextRunAt < sig.nextRunAt) sig.nextRunAt = s.nextRunAt;
    }
    for (const c of [...confirmations, ...questions] as Array<{ chatId: string }>) {
      const sig = out.get(agentOfChat.get(c.chatId) ?? '');
      if (sig) sig.waitingCount += 1;
    }
    for (const chatId of busy) {
      const sig = out.get(agentOfChat.get(chatId) ?? '');
      if (sig) sig.running = true;
    }
  } catch (err: any) {
    logger.warn(`named-agents: live signals unavailable: ${err?.message ?? err}`);
  }
  return out;
}

function toSummary(row: Row, scope: Scope, sig: Signals): NamedAgentSummaryDto {
  const status = normalizeNamedAgentStatus(row.status);
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    emoji: row.emoji ?? null,
    color: normalizeNamedAgentColor(row.color),
    status,
    statusNote: NAMED_AGENT_STATUS_NOTE[status],
    statusChangedAt: row.statusChangedAt ?? null,
    toolGroups: normalizeAssistantToolGroups(row.toolGroups),
    readsUserMemory: row.readsUserMemory === true,
    homeChatId: row.homeChatId ?? null,
    ruleCount: normalizeNamedAgentRules(row.approvalRules).length,
    scheduleCount: sig.scheduleCount,
    nextRunAt: sig.nextRunAt,
    running: sig.running,
    waitingCount: sig.waitingCount,
    lastHandoffAt: row.lastHandoffAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(scope.admin ? { model: row.model ?? null } : {}),
  };
}

async function toDetail(row: Row, scope: Scope): Promise<NamedAgentDetailDto> {
  const sig = (await signalsFor(scope.userId, [row])).get(row.id)!;
  const [schedules, memoryCount] = await Promise.all([
    row.homeChatId ? ops.listAgentSchedules(row.homeChatId).catch(() => [] as ops.AgentScheduleView[]) : Promise.resolve([] as ops.AgentScheduleView[]),
    prisma.namedAgentMemory.count({ where: { agentId: row.id, ownerId: scope.userId } }),
  ]);
  return {
    ...toSummary(row, scope, sig),
    instructions: row.instructions ?? '',
    approvalRules: normalizeNamedAgentRules(row.approvalRules),
    schedules,
    memoryCount,
  };
}

/** Validate an admin's model pick against the instance's policy (sovereign, frontier refusal, the seat's pick set). */
async function validatedModel(model: string, userId: string): Promise<string> {
  const { validateChatLeadPick } = await import('../chat-agent/chat-lead-model');
  const verdict = await validateChatLeadPick(model, userId);
  if (!verdict.ok) {
    throw new AppError(400, verdict.message || `"${model}" is not a model this instance offers. Pick one from the list, or clear it to use the instance default.`);
  }
  return verdict.spec;
}

function validatedRules(inputs: NamedAgentRuleInput[]): NamedAgentRule[] {
  const v = validateNamedAgentRules(inputs, () => randomUUID().slice(0, 12));
  if (!v.ok) throw new AppError(400, v.error);
  return v.rules;
}

/** The home conversation, created (or restored) on demand. Returns its chat id. */
async function ensureHomeChat(row: Row): Promise<string> {
  if (row.homeChatId) {
    const chat = await prisma.crossModelChat.findFirst({ where: { id: row.homeChatId, userId: row.ownerId }, select: { id: true, archivedAt: true } }) as { id: string; archivedAt: Date | null } | null;
    if (chat) {
      if (chat.archivedAt) await ops.setAgentChatArchived(row.ownerId, chat.id, false);
      return chat.id;
    }
  }
  const chatId = await ops.createAgentHomeChat(row.ownerId, row);
  // Guarded: a racing ensure that already linked a home keeps it (ours stays an agent chat, harmlessly).
  const { count } = await prisma.namedAgent.updateMany({ where: { id: row.id, ownerId: row.ownerId, homeChatId: row.homeChatId ?? null }, data: { homeChatId: chatId } });
  if (count === 0) {
    const fresh = await prisma.namedAgent.findFirst({ where: { id: row.id, ownerId: row.ownerId }, select: { homeChatId: true } }) as { homeChatId: string | null } | null;
    if (fresh?.homeChatId) return fresh.homeChatId;
  }
  row.homeChatId = chatId;
  return chatId;
}

// ── Reads ────────────────────────────────────────────────────────────────────

/** The caller's live agents (newest activity first) + the cap. */
export async function listNamedAgents(viewer: NamedAgentViewer) {
  const scope = await scopeFor(viewer);
  const rows = await prisma.namedAgent.findMany({
    where: { ownerId: scope.userId, archivedAt: null },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    select: ROW_SELECT,
    take: NAMED_AGENT_LIMITS.maxPerUser,
  }) as Row[];
  const sig = await signalsFor(scope.userId, rows);
  return { agents: rows.map((r) => toSummary(r, scope, sig.get(r.id)!)), limit: NAMED_AGENT_LIMITS.maxPerUser };
}

/** One of the caller's agents. */
export async function getNamedAgent(viewer: NamedAgentViewer, id: string): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  return toDetail(await ownedRow(scope, id), scope);
}

/** What the form needs: bounds, tool groups, colours, the rule vocabulary — and, for an admin, the models. */
export async function namedAgentMeta(viewer: NamedAgentViewer) {
  const scope = await scopeFor(viewer);
  const models = scope.admin
    ? await import('../chat-agent/chat-lead-model').then((m) => m.listChatLeadOptions(scope.userId)).catch(() => [])
    : null;
  return {
    limits: NAMED_AGENT_LIMITS,
    toolGroups: ASSISTANT_TOOL_GROUPS,
    colors: NAMED_AGENT_COLORS,
    ruleCategories: ACTION_CATEGORIES.map((c) => ({
      id: c.id, label: c.label, description: c.description,
      decisions: c.decisions.filter((d) => d !== 'allow'),
      neverAutoApprovable: c.neverAutoApprovable || NEVER_AUTO_APPROVABLE_CATEGORIES.has(c.id),
    })),
    isAdmin: scope.admin,
    ...(scope.admin ? { models: models ?? [] } : {}),
  };
}

// ── Writes ───────────────────────────────────────────────────────────────────

/** Create an agent owned by the caller (400 at the cap) and its home conversation. */
export async function createNamedAgent(viewer: NamedAgentViewer, input: NamedAgentInput): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  const wantsModel = typeof input.model === 'string' && input.model.trim() !== '';
  if (wantsModel && !scope.admin) throw adminOnlyModel();
  const model = wantsModel ? await validatedModel(input.model!.trim(), scope.userId) : null;
  const rules = validatedRules(input.approvalRules ?? []);
  const toolGroups = normalizeAssistantToolGroups(input.toolGroups);
  const row = await prisma.$transaction(async (tx) => {
    // First statement, deliberately: the count below must be read under it.
    await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `named_agents:${scope.userId}`);
    const count = await tx.namedAgent.count({ where: { ownerId: scope.userId, archivedAt: null } });
    if (count >= NAMED_AGENT_LIMITS.maxPerUser) {
      throw new AppError(400, `You can have up to ${NAMED_AGENT_LIMITS.maxPerUser} agents. Delete one to add another.`);
    }
    return tx.namedAgent.create({
      data: {
        ownerId: scope.userId,
        name: input.name,
        description: input.description ?? '',
        emoji: input.emoji ?? null,
        color: normalizeNamedAgentColor(input.color) ?? defaultNamedAgentColor(input.name),
        instructions: input.instructions ?? '',
        toolGroups: toolGroups === null ? undefined : (toolGroups as any),
        model,
        modelSetById: model ? scope.userId : null,
        approvalRules: rules as any,
        readsUserMemory: input.readsUserMemory === true,
        status: 'active',
        statusChangedAt: new Date(),
      },
      select: ROW_SELECT,
    });
  }) as Row;
  // The home conversation. A failure here leaves a working agent whose home is
  // created on its first hand-off (ensureHomeChat) — never a failed create.
  try {
    await ensureHomeChat(row);
  } catch (err: any) {
    logger.warn(`named-agents: home conversation for agent ${row.id} not created yet: ${err?.message ?? err}`);
  }
  logger.info(`named-agents: ${scope.userId} created agent ${row.id}`);
  await ops.auditNamedAgent(scope.userId, 'agent.created', { agentId: row.id });
  return toDetail(row, scope);
}

/** Edit one of the caller's agents. */
export async function updateNamedAgent(viewer: NamedAgentViewer, id: string, patch: Partial<NamedAgentInput>): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  const data: Record<string, unknown> = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.emoji !== undefined) data.emoji = patch.emoji;
  if (patch.color !== undefined) data.color = normalizeNamedAgentColor(patch.color);
  if (patch.instructions !== undefined) data.instructions = patch.instructions;
  if (patch.readsUserMemory !== undefined) data.readsUserMemory = patch.readsUserMemory === true;
  if (patch.toolGroups !== undefined) {
    const groups = normalizeAssistantToolGroups(patch.toolGroups);
    data.toolGroups = groups === null ? Prisma.DbNull : groups;
  }
  if (patch.approvalRules !== undefined) data.approvalRules = validatedRules(patch.approvalRules) as any;
  if (patch.model !== undefined) {
    const wantsModel = typeof patch.model === 'string' && patch.model.trim() !== '';
    if (!scope.admin) {
      if (wantsModel) throw adminOnlyModel();
      // A non-admin's `model: null` is ignored: they can neither see nor clear an admin's choice.
    } else if (wantsModel) {
      data.model = await validatedModel(patch.model!.trim(), scope.userId);
      data.modelSetById = scope.userId;
    } else {
      data.model = null;
      data.modelSetById = null;
    }
  }
  if (Object.keys(data).length === 0) return toDetail(row, scope);
  // Ownership is part of the write's own WHERE.
  const { count } = await prisma.namedAgent.updateMany({ where: { id, ownerId: scope.userId, archivedAt: null }, data: data as any });
  if (count === 0) throw notFound();
  const updated = await ownedRow(scope, id);
  if ((patch.name !== undefined || patch.emoji !== undefined) && updated.homeChatId) {
    await ops.renameAgentChat(scope.userId, updated.homeChatId, updated);
  }
  await ops.auditNamedAgent(scope.userId, 'agent.updated', { agentId: id, fields: Object.keys(data).filter((k) => k !== 'modelSetById') });
  return toDetail(updated, scope);
}

async function setStatus(scope: Scope, row: Row, status: NamedAgentStatus): Promise<Row> {
  const { count } = await prisma.namedAgent.updateMany({
    where: { id: row.id, ownerId: scope.userId, archivedAt: null },
    data: { status, statusChangedAt: new Date() },
  });
  if (count === 0) throw notFound();
  return ownedRow(scope, row.id);
}

/** Pause: schedules stop firing and new hand-offs wait; the run in progress finishes. */
export async function pauseNamedAgent(viewer: NamedAgentViewer, id: string): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  if (normalizeNamedAgentStatus(row.status) === 'paused') return toDetail(row, scope);
  const updated = await setStatus(scope, row, 'paused');
  await syncProactive(scope.userId, id);
  await ops.auditNamedAgent(scope.userId, 'agent.paused', { agentId: id });
  return toDetail(updated, scope);
}

/** Resume: active again; anything that waited in the queue is delivered. */
export async function resumeNamedAgent(viewer: NamedAgentViewer, id: string): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  if (normalizeNamedAgentStatus(row.status) === 'active') return toDetail(row, scope);
  const updated = await setStatus(scope, row, 'active');
  await syncProactive(scope.userId, id);
  for (const chatId of (await agentChatIds(scope.userId, [id])).get(id) ?? []) await ops.nudgeAgentQueue(chatId, scope.userId);
  await ops.auditNamedAgent(scope.userId, 'agent.resumed', { agentId: id });
  return toDetail(updated, scope);
}

/** Stop: paused + the run in progress cancelled + the queue dropped. */
export async function stopNamedAgent(viewer: NamedAgentViewer, id: string): Promise<NamedAgentDetailDto & { stopped: { runsCancelled: number; queuedDropped: number } }> {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  // Status FIRST: from this instant no new run can start on its chats (the
  // run gate), so the queue drain the cancelled run's finally kicks finds the
  // agent stopped and leaves the queue alone.
  const updated = await setStatus(scope, row, 'stopped');
  await syncProactive(scope.userId, id);
  let runsCancelled = 0;
  let queuedDropped = 0;
  for (const chatId of (await agentChatIds(scope.userId, [id])).get(id) ?? []) {
    if (await ops.stopAgentChatRun(chatId).catch(() => false)) runsCancelled += 1;
    queuedDropped += await ops.dropQueuedMessages(chatId, scope.userId).catch(() => 0);
  }
  await ops.auditNamedAgent(scope.userId, 'agent.stopped', { agentId: id, runsCancelled, queuedDropped });
  return { ...(await toDetail(updated, scope)), stopped: { runsCancelled, queuedDropped } };
}

/** Delete = archive (history, conversation and memories are kept). */
export async function archiveNamedAgent(viewer: NamedAgentViewer, id: string): Promise<{ archived: true }> {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  const { count } = await prisma.namedAgent.updateMany({
    where: { id, ownerId: scope.userId, archivedAt: null },
    data: { archivedAt: new Date(), status: 'stopped', statusChangedAt: new Date() },
  });
  if (count === 0) throw notFound();
  await syncProactive(scope.userId, id);
  const chats = (await agentChatIds(scope.userId, [id])).get(id) ?? [];
  for (const chatId of chats) {
    await ops.stopAgentChatRun(chatId).catch(() => false);
    await ops.dropQueuedMessages(chatId, scope.userId).catch(() => 0);
    await ops.cancelAllAgentSchedules(scope.userId, chatId).catch(() => 0);
    await ops.setAgentChatArchived(scope.userId, chatId, true).catch((err: any) => logger.warn(`named-agents: could not archive chat ${chatId}: ${err?.message ?? err}`));
  }
  logger.info(`named-agents: ${scope.userId} archived agent ${row.id}`);
  await ops.auditNamedAgent(scope.userId, 'agent.archived', { agentId: id });
  return { archived: true };
}

// ── Running work ─────────────────────────────────────────────────────────────

/** Hand the agent a task now: it runs in the home conversation as the owner's own message. */
export async function handOffToNamedAgent(viewer: NamedAgentViewer, id: string, input: { task: string }) {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  const status = normalizeNamedAgentStatus(row.status);
  if (status !== 'active') {
    throw new AppError(409, `${row.name} is ${status}. Resume it to hand off work.`);
  }
  const task = String(input.task ?? '').trim();
  if (!task) throw new AppError(400, 'Describe the task');
  const chatId = await ensureHomeChat(row);
  const delivered = await ops.deliverHandoff({ ownerId: scope.userId, chatId, task });
  await prisma.namedAgent.updateMany({ where: { id, ownerId: scope.userId }, data: { lastHandoffAt: new Date() } });
  await ops.auditNamedAgent(scope.userId, 'agent.handoff', { agentId: id, chatId, delivery: delivered.delivery });
  return { chatId, ...delivered };
}

// ── Schedules (rows on the home conversation) ────────────────────────────────

export interface NamedAgentScheduleInput {
  prompt: string;
  kind: 'once' | 'recurring';
  /** For 'recurring': the cadence; for 'once': the delay from now. */
  intervalMinutes: number;
}

export async function addNamedAgentSchedule(viewer: NamedAgentViewer, id: string, input: NamedAgentScheduleInput) {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  const chatId = await ensureHomeChat(row);
  const enabled = await prisma.chatSchedule.count({ where: { sessionId: chatId, enabled: true } });
  if (enabled >= NAMED_AGENT_LIMITS.schedulesMax) {
    throw new AppError(400, `An agent can have up to ${NAMED_AGENT_LIMITS.schedulesMax} active schedules. Remove one to add another.`);
  }
  const schedule = await ops.createAgentSchedule({ ownerId: scope.userId, chatId, prompt: input.prompt, kind: input.kind, intervalSec: Math.round(input.intervalMinutes * 60) });
  await ops.auditNamedAgent(scope.userId, 'agent.schedule_added', { agentId: id, scheduleId: schedule.id, kind: input.kind });
  return schedule;
}

/** The schedule must be on one of this agent's chats (else 404). */
async function scheduleChat(scope: Scope, row: Row, scheduleId: string): Promise<string> {
  const chats = (await agentChatIds(scope.userId, [row.id])).get(row.id) ?? [];
  const s = chats.length
    ? await prisma.chatSchedule.findFirst({ where: { id: scheduleId, userId: scope.userId, sessionId: { in: chats } }, select: { sessionId: true } }) as { sessionId: string } | null
    : null;
  if (!s) throw new AppError(404, 'Schedule not found');
  return s.sessionId;
}

/** SUP-5: the managed proactive schedule is changed from the Proactive tab only. */
async function refuseManagedSchedule(scope: Scope, scheduleId: string): Promise<void> {
  const s = await prisma.chatSchedule.findFirst({ where: { id: scheduleId, userId: scope.userId }, select: { prompt: true } }) as { prompt: string } | null;
  if (s && isProactivePassPrompt(s.prompt)) {
    throw new AppError(409, 'This schedule paces the agent’s proactive work. Change it or turn it off in the Proactive tab.');
  }
}

export async function setNamedAgentScheduleEnabled(viewer: NamedAgentViewer, id: string, scheduleId: string, enabled: boolean) {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  const chatId = await scheduleChat(scope, row, scheduleId);
  await refuseManagedSchedule(scope, scheduleId);
  return ops.setAgentScheduleEnabled({ ownerId: scope.userId, chatId, scheduleId, enabled });
}

export async function removeNamedAgentSchedule(viewer: NamedAgentViewer, id: string, scheduleId: string) {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  const chatId = await scheduleChat(scope, row, scheduleId);
  await refuseManagedSchedule(scope, scheduleId);
  await ops.cancelAgentSchedule({ ownerId: scope.userId, chatId, scheduleId });
  return { removed: true };
}

// ── Memory ───────────────────────────────────────────────────────────────────

export async function listNamedAgentMemories(viewer: NamedAgentViewer, id: string): Promise<{ memories: NamedAgentMemoryDto[]; limit: number }> {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  return { memories: await listAgentMemories(row.id, scope.userId), limit: NAMED_AGENT_LIMITS.memoryMax };
}

export async function addNamedAgentMemory(viewer: NamedAgentViewer, id: string, input: { key: string; value: string }) {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  const r = await rememberForAgent({ id: row.id, ownerId: scope.userId }, input.key, input.value, { source: 'user' });
  if (!r.ok) throw new AppError(400, r.message);
  return listNamedAgentMemories(viewer, id);
}

export async function deleteNamedAgentMemory(viewer: NamedAgentViewer, id: string, memoryId: string) {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  if (!(await deleteAgentMemory(row.id, scope.userId, memoryId))) throw new AppError(404, 'Memory not found');
  return { deleted: true };
}

/** Copy one of the agent's facts into the owner's general memory. */
export async function shareNamedAgentMemory(viewer: NamedAgentViewer, id: string, memoryId: string) {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  const mem = await prisma.namedAgentMemory.findFirst({ where: { id: memoryId, agentId: row.id, ownerId: scope.userId }, select: { id: true, key: true, value: true } }) as { id: string; key: string; value: string } | null;
  if (!mem) throw new AppError(404, 'Memory not found');
  const fact = checkAgentMemoryFact(mem.key, mem.value);
  if (!fact.ok) throw new AppError(400, fact.message);
  const shared = await ops.shareFactToUserMemory(scope.userId, fact.key, fact.value);
  if (!shared.ok) throw new AppError(400, shared.message);
  await prisma.namedAgentMemory.updateMany({ where: { id: mem.id, agentId: row.id, ownerId: scope.userId }, data: { sharedAt: new Date() } });
  await ops.auditNamedAgent(scope.userId, 'agent.memory_shared', { agentId: id, memoryId });
  return { shared: true };
}

// ── For the channel bindings (SUP-3) ────────────────────────────────────────

/**
 * The caller's scope and one of their LIVE agents (owner-only: anyone else's
 * is a 404; a child account is refused) — the gate every channel-binding
 * route goes through before channel-agents/channel-bindings.service.ts reads
 * or writes the agent's bindings.
 */
export async function ownedAgentForViewer(viewer: NamedAgentViewer, id: string): Promise<{
  ownerId: string;
  admin: boolean;
  agent: { id: string; name: string; emoji: string | null; status: NamedAgentStatus; homeChatId: string | null };
}> {
  const scope = await scopeFor(viewer);
  const row = await ownedRow(scope, id);
  return {
    ownerId: scope.userId,
    admin: scope.admin,
    agent: { id: row.id, name: row.name, emoji: row.emoji ?? null, status: normalizeNamedAgentStatus(row.status), homeChatId: row.homeChatId ?? null },
  };
}

/**
 * SUP-3: the home conversation of one of `ownerId`'s LIVE agents, created or
 * restored on demand — where an agent → agent hand-off lands. null = no such
 * live agent of this owner.
 */
export async function ensureHomeChatFor(ownerId: string, agentId: string): Promise<string | null> {
  const row = await prisma.namedAgent.findFirst({ where: { id: agentId, ownerId, archivedAt: null }, select: ROW_SELECT }) as Row | null;
  if (!row) return null;
  return ensureHomeChat(row);
}

// ── For the activity feed ────────────────────────────────────────────────────

/** The caller's live agents (id, name, emoji, colour) and their chats — what the feed is built over. */
export async function feedScope(viewer: NamedAgentViewer, agentId?: string | null): Promise<{
  ownerId: string;
  agents: Array<{ id: string; name: string; emoji: string | null; color: NamedAgentColor | null }>;
  chatToAgent: Map<string, string>;
}> {
  const scope = await scopeFor(viewer);
  const rows = await prisma.namedAgent.findMany({
    where: { ownerId: scope.userId, archivedAt: null, ...(agentId ? { id: agentId } : {}) },
    select: { id: true, name: true, emoji: true, color: true },
    take: NAMED_AGENT_LIMITS.maxPerUser,
  }) as Array<{ id: string; name: string; emoji: string | null; color: string | null }>;
  if (agentId && !rows.length) throw notFound();
  const chats = await agentChatIds(scope.userId, rows.map((r) => r.id));
  const chatToAgent = new Map<string, string>();
  for (const [aid, ids] of chats) for (const c of ids) chatToAgent.set(c, aid);
  return {
    ownerId: scope.userId,
    agents: rows.map((r) => ({ id: r.id, name: r.name, emoji: r.emoji ?? null, color: normalizeNamedAgentColor(r.color) })),
    chatToAgent,
  };
}
