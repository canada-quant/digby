/**
 * SUP-2 named agents — persistence, lifecycle and hand-off.
 *
 * TENANCY. OWNER-ONLY by default: an agent the caller does not own is a 404
 * exactly like a missing id (no existence leak). A Digby Kids account is
 * refused on every route (rejectChild) and again here.
 *
 * SUP-6 TEAM AGENTS. An agent its owner PUBLISHED to a team org is also
 * reachable by the people team/team-access.ts admits AT READ TIME (a grant or
 * the org-wide default, while they and the owner are active members of that
 * org; an org admin may see and unpublish it). Each route names the team
 * capability it needs (accessRow): no access at all => 404 (ids never leak),
 * access without the capability => 403. Owner-only surfaces (delete, the
 * agent's private memory, channels, meetings, proactive work, the activity
 * feed) stay owner-only (ownedRow / ownedAgentForViewer). A manager's edits
 * are bounded: tools only narrow, rules only tighten, and the owner's memory
 * switch and the admin model stay theirs.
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
import { accessCan, accessCapabilities, resolveTeamAccess, teamAgentIdsForViewer, type TeamAccess } from './team/team-access';
import type { TeamCapability, TeamRole } from './team/team-limits';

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

/** SUP-6: the viewer's place on a TEAM agent (absent on an owner's unpublished agent — the SUP-2 shape). */
export interface NamedAgentTeamInfo {
  /** The viewer's role; null = an org admin with no grant (see + unpublish only). */
  role: TeamRole | null;
  orgAdmin: boolean;
  /** Published, and the publish is live. */
  published: boolean;
  organization: { id: string; name: string } | null;
  /** The owner's display name (for a viewer who is not the owner). */
  ownerName: string | null;
  /** What the viewer may do (the UI hides the rest; the server refuses it anyway). */
  capabilities: TeamCapability[];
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
  /** SUP-6: present on a published agent (and for every viewer who is not the owner). */
  team?: NamedAgentTeamInfo;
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
  organizationId: true, createdAt: true, updatedAt: true,
} as const;

export type Row = {
  id: string; ownerId: string; name: string; description: string; emoji: string | null; color: string | null;
  instructions: string; toolGroups: unknown; model: string | null; modelSetById: string | null; approvalRules: unknown;
  readsUserMemory: boolean; status: string; statusChangedAt: Date | null; homeChatId: string | null;
  lastHandoffAt: Date | null; archivedAt: Date | null; organizationId?: string | null; createdAt: Date; updatedAt: Date;
};

export interface Scope {
  userId: string;
  admin: boolean;
}

const notFound = () => new AppError(404, 'Agent not found');
const adminOnlyModel = () => new AppError(403, 'Only an admin can choose an agent\'s model.');
const childRefused = () => new AppError(403, 'This feature is not available on a child account.');

// ── Scope + reads ────────────────────────────────────────────────────────────

/** The caller's scope: an adult, active account (kids are refused — the route's rejectChild is the first fence). */
export async function scopeFor(viewer: NamedAgentViewer): Promise<Scope> {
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

const OWNER_ACCESS: TeamAccess = { role: 'owner', orgAdmin: false, via: 'owner', published: false, organization: null };

const TEAM_FORBIDDEN: Record<TeamCapability, string> = {
  view: 'You cannot see this agent.',
  handoff: 'Only the agent\'s owner, managers and collaborators can hand it work.',
  edit: 'Only the agent\'s owner and managers can change it.',
  lifecycle: 'Only the agent\'s owner and managers can pause, resume or stop it.',
  schedules: 'Only the agent\'s owner and managers can change its schedules.',
  members: 'Only the agent\'s owner and managers can change who uses it.',
  identity: 'Only the agent\'s owner and managers can choose whose accounts it uses.',
  'learnings:review': 'Only the agent\'s owner and managers can review team learnings.',
  'analytics:team': 'Only the agent\'s owner and managers can see the team\'s analytics.',
  unpublish: 'Only the agent\'s owner or an admin of its team can unpublish it.',
};

/**
 * SUP-6: one LIVE agent the caller may reach with `cap` — the owner always;
 * anyone else through the read-time team check. No access => 404 (the id never
 * confirms the agent exists); access without the capability => 403.
 */
export async function accessRow(scope: Scope, id: string, cap: TeamCapability): Promise<{ row: Row; access: TeamAccess }> {
  const row = await prisma.namedAgent.findFirst({ where: { id, archivedAt: null }, select: ROW_SELECT }) as Row | null;
  if (!row) throw notFound();
  const ref = { id: row.id, ownerId: row.ownerId, organizationId: row.organizationId ?? null, archivedAt: row.archivedAt };
  if (row.ownerId === scope.userId) {
    const access = ref.organizationId ? await resolveTeamAccess(ref, scope.userId) : null;
    return { row, access: access ?? OWNER_ACCESS };
  }
  const access = await resolveTeamAccess(ref, scope.userId);
  if (!access || !accessCan(access, 'view')) throw notFound();
  if (!accessCan(access, cap)) throw new AppError(403, TEAM_FORBIDDEN[cap]);
  return { row, access };
}

async function ownerNameOf(ownerId: string): Promise<string | null> {
  const { displayNames } = await import('./team/team-learnings');
  return (await displayNames([ownerId])).get(ownerId) ?? null;
}

/** The DTO's team block — only on a published agent, or for a viewer who is not the owner. */
async function teamInfo(row: Row, access: TeamAccess, scope: Scope): Promise<NamedAgentTeamInfo | null> {
  const isOwner = row.ownerId === scope.userId;
  if (isOwner && !access.published) return null;
  return {
    role: access.role,
    orgAdmin: access.orgAdmin,
    published: access.published,
    organization: access.organization,
    ownerName: isOwner ? null : await ownerNameOf(row.ownerId).catch(() => null),
    capabilities: accessCapabilities(access),
  };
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
  /** SUP-6: the viewer's own thread with a team agent they do not own. */
  ownThreadId?: string | null;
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
    // SUP-6: on a team agent the viewer does not own, their chats with it are their own thread(s).
    for (const r of rows) if (r.ownerId !== ownerId) out.get(r.id)!.ownThreadId = chatsByAgent.get(r.id)?.[0] ?? null;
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

function toSummary(row: Row, scope: Scope, sig: Signals, team: NamedAgentTeamInfo | null = null): NamedAgentSummaryDto {
  const status = normalizeNamedAgentStatus(row.status);
  const isOwner = row.ownerId === scope.userId;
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
    // SUP-6: the owner's memory switch is the owner's business; a member's run never reads it.
    readsUserMemory: isOwner && row.readsUserMemory === true,
    // SUP-6: a member's "conversation" is their OWN thread with the agent (signals carry it).
    homeChatId: isOwner ? row.homeChatId ?? null : sig.ownThreadId ?? null,
    ruleCount: normalizeNamedAgentRules(row.approvalRules).length,
    scheduleCount: sig.scheduleCount,
    nextRunAt: sig.nextRunAt,
    running: sig.running,
    waitingCount: sig.waitingCount,
    lastHandoffAt: row.lastHandoffAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(scope.admin ? { model: row.model ?? null } : {}),
    ...(team ? { team } : {}),
  };
}

async function toDetail(row: Row, scope: Scope, access: TeamAccess = OWNER_ACCESS): Promise<NamedAgentDetailDto> {
  const isOwner = row.ownerId === scope.userId;
  const sig = (await signalsFor(scope.userId, [row])).get(row.id)!;
  // The home conversation's schedules: the owner's and managers' (cadence) — never a collaborator's view.
  const seesSchedules = isOwner || accessCan(access, 'schedules');
  const [schedules, memoryCount, team] = await Promise.all([
    seesSchedules && row.homeChatId ? ops.listAgentSchedules(row.homeChatId).catch(() => [] as ops.AgentScheduleView[]) : Promise.resolve([] as ops.AgentScheduleView[]),
    isOwner ? prisma.namedAgentMemory.count({ where: { agentId: row.id, ownerId: scope.userId } }) : Promise.resolve(0),
    teamInfo(row, access, scope),
  ]);
  if (!isOwner && seesSchedules) {
    const enabled = schedules.filter((x) => x.enabled);
    sig.scheduleCount = enabled.length;
    sig.nextRunAt = enabled.filter((x) => x.nextRunAt).map((x) => new Date(x.nextRunAt as any)).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
  }
  return {
    ...toSummary(row, scope, sig, team),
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

const refOf = (r: Row) => ({ id: r.id, ownerId: r.ownerId, organizationId: r.organizationId ?? null, archivedAt: r.archivedAt });

/** A notice for a manager: a team agent was unpublished because its owner left the team. */
export interface TeamAgentNotice {
  agentId: string;
  agentName: string;
  reason: 'owner_left';
  organizationId: string | null;
  at: Date;
}

/** SUP-6: the team agents the caller can see (not their own) and the managers' notices. Never throws. */
async function listTeamAgents(scope: Scope): Promise<{ agents: NamedAgentSummaryDto[]; notices: TeamAgentNotice[] }> {
  const agents: NamedAgentSummaryDto[] = [];
  try {
    const visible = await teamAgentIdsForViewer(scope.userId);
    if (visible.length) {
      const accessById = new Map(visible.map((v) => [v.id, v.access]));
      const rows = await prisma.namedAgent.findMany({ where: { id: { in: [...accessById.keys()] }, archivedAt: null }, select: ROW_SELECT, take: 200 }) as Row[];
      const sig = await signalsFor(scope.userId, rows);
      for (const r of rows) {
        const access = accessById.get(r.id);
        if (!access) continue;
        agents.push(toSummary(r, scope, sig.get(r.id)!, await teamInfo(r, access, scope)));
      }
    }
  } catch (err: any) {
    logger.warn(`named-agents: team agents unavailable for ${scope.userId}: ${err?.name ?? 'error'}`);
  }
  const notices: TeamAgentNotice[] = [];
  try {
    const { TEAM_LIMITS } = await import('./team/team-limits');
    const grants = await prisma.namedAgentMember.findMany({ where: { userId: scope.userId, role: 'manager' }, select: { agentId: true }, take: 100 }) as Array<{ agentId: string }>;
    if (grants.length) {
      const since = new Date(Date.now() - TEAM_LIMITS.noticeDays * 86_400_000);
      const teams = await prisma.namedAgentTeam.findMany({
        where: { agentId: { in: grants.map((g) => g.agentId) }, unpublishReason: 'owner_left', unpublishedAt: { gte: since } },
        select: { agentId: true, unpublishedAt: true, lastOrganizationId: true },
        take: 50,
      }) as Array<{ agentId: string; unpublishedAt: Date; lastOrganizationId: string | null }>;
      if (teams.length) {
        const names = await prisma.namedAgent.findMany({ where: { id: { in: teams.map((t) => t.agentId) }, organizationId: null }, select: { id: true, name: true } }) as Array<{ id: string; name: string }>;
        const nameOf = new Map(names.map((n) => [n.id, n.name]));
        for (const t of teams) {
          const name = nameOf.get(t.agentId);
          if (name) notices.push({ agentId: t.agentId, agentName: name, reason: 'owner_left', organizationId: t.lastOrganizationId ?? null, at: t.unpublishedAt });
        }
      }
    }
  } catch { /* notices are best-effort */ }
  return { agents, notices };
}

/** The caller's live agents (newest activity first) + the cap; SUP-6: + the team agents they can see. */
export async function listNamedAgents(viewer: NamedAgentViewer) {
  const scope = await scopeFor(viewer);
  const rows = await prisma.namedAgent.findMany({
    where: { ownerId: scope.userId, archivedAt: null },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    select: ROW_SELECT,
    take: NAMED_AGENT_LIMITS.maxPerUser,
  }) as Row[];
  const sig = await signalsFor(scope.userId, rows);
  const agents: NamedAgentSummaryDto[] = [];
  for (const r of rows) {
    // SUP-6: an owner's PUBLISHED agent carries its team block; an unpublished one is the SUP-2 card.
    const access = r.organizationId ? await resolveTeamAccess(refOf(r), scope.userId) : null;
    agents.push(toSummary(r, scope, sig.get(r.id)!, access ? await teamInfo(r, access, scope) : null));
  }
  const team = await listTeamAgents(scope);
  return { agents, limit: NAMED_AGENT_LIMITS.maxPerUser, teamAgents: team.agents, teamNotices: team.notices };
}

/** One agent the caller owns — or, SUP-6, a team agent they may see. */
export async function getNamedAgent(viewer: NamedAgentViewer, id: string): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  const { row, access } = await accessRow(scope, id, 'view');
  return toDetail(row, scope, access);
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

export interface CreateNamedAgentOptions {
  /**
   * F1 chat capabilities (owner 2026-11-22, "everything is a chat"): ADOPT one
   * of the caller's existing plain chats as the home conversation instead of
   * creating a new one. The link is written inside the create transaction,
   * guarded on the chat still being the caller's own, live, non-supervisor and
   * not yet linked (`namedAgentId: null`) — a racing adopt loses with a 409 and
   * the transaction rolls the row back. The chat keeps its own title (nothing
   * is renamed or pinned).
   */
  adoptHomeChatId?: string;
}

/** Create an agent owned by the caller (400 at the cap) and its home conversation. */
export async function createNamedAgent(viewer: NamedAgentViewer, input: NamedAgentInput, opts: CreateNamedAgentOptions = {}): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  const adopt = typeof opts.adoptHomeChatId === 'string' && opts.adoptHomeChatId ? opts.adoptHomeChatId : null;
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
    if (adopt) {
      // Phase 4: serialize posture mutation against concurrent ghostMode / workspace attach
      // on the same chat row using FOR NO KEY UPDATE (never blocks FK message/run inserts).
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM "crossmodel_chats" WHERE id = ${adopt} FOR NO KEY UPDATE`;
      }
      const existingSat = typeof (tx as any).chatCodingState?.findUnique === 'function'
        ? await Promise.resolve((tx as any).chatCodingState.findUnique({
            where: { id: adopt },
            select: { id: true },
          }))
        : null;
      if (existingSat) {
        throw new AppError(400, 'A workspace-backed chat cannot be shared via channels, inbox watch, or team publishing.');
      }
      const adoptRow = typeof (tx as any).crossModelChat?.findUnique === 'function'
        ? await Promise.resolve((tx as any).crossModelChat.findUnique({
            where: { id: adopt },
            select: { ghostMode: true },
          }))
        : null;
      if (adoptRow?.ghostMode === true) {
        throw new AppError(400, 'Turn off Ghost mode before enabling channels, inbox watch, or team publishing.');
      }
    }
    const created = await tx.namedAgent.create({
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
        ...(adopt ? { homeChatId: adopt } : {}),
      },
      select: ROW_SELECT,
    }).catch((err: any) => {
      // homeChatId is unique: another agent already calls this chat home.
      if (adopt && err?.code === 'P2002') throw new AppError(409, 'This chat is already set up.');
      throw err;
    });
    if (adopt) {
      // The adopted chat must still be the caller's own plain non-ghost chat, not yet linked.
      const { count: linked } = await tx.crossModelChat.updateMany({
        where: {
          id: adopt,
          userId: scope.userId,
          namedAgentId: null,
          archivedAt: null,
          isSupervisor: false,
          isProjectSupervisor: false,
          ghostMode: false,
        },
        data: { namedAgentId: created.id },
      });
      if (linked === 0) throw new AppError(409, 'This chat is already set up.');
    }
    return created;
  }) as Row;
  // The home conversation. A failure here leaves a working agent whose home is
  // created on its first hand-off (ensureHomeChat) — never a failed create.
  if (!adopt) {
    try {
      await ensureHomeChat(row);
    } catch (err: any) {
      logger.warn(`named-agents: home conversation for agent ${row.id} not created yet: ${err?.message ?? err}`);
    }
  }
  logger.info(`named-agents: ${scope.userId} created agent ${row.id}${adopt ? ' on an existing chat' : ''}`);
  // F1: an identity adopted onto an existing chat says so (the chat id only, never content).
  await ops.auditNamedAgent(scope.userId, 'agent.created', { agentId: row.id, ...(adopt ? { adoptedChatId: adopt } : {}) });
  return toDetail(row, scope);
}

/** SUP-6: a manager may only NARROW the tools (the owner's runs follow the agent's tools with the owner's accounts). */
function managerToolsCheck(current: AssistantToolGroupId[] | null, next: AssistantToolGroupId[] | null): void {
  if (current === null) return;
  if (next === null || next.some((g) => !current.includes(g))) {
    throw new AppError(403, 'A manager can switch tools off, not on. Ask the agent\'s owner to give it more tools.');
  }
}

const RULE_RANK: Record<string, number> = { ask: 1, handoff: 2 };
const ruleKey = (r: NamedAgentRule) => `${r.scope}:${r.scope === 'custom' ? r.match.toLowerCase() : r.match}`;

/** SUP-6: a manager may only TIGHTEN the rules: every existing rule stays, as strict or stricter. */
function managerRulesCheck(current: NamedAgentRule[], next: NamedAgentRule[]): void {
  const byKey = new Map(next.map((r) => [ruleKey(r), r]));
  for (const r of current) {
    const n = byKey.get(ruleKey(r));
    if (!n || (RULE_RANK[n.decision] ?? 0) < (RULE_RANK[r.decision] ?? 0)) {
      throw new AppError(403, 'A manager can add rules or make them stricter, not remove or loosen them. Ask the agent\'s owner.');
    }
  }
}

/** Edit an agent: the owner — or, SUP-6, a manager of a team agent (within bounds). */
export async function updateNamedAgent(viewer: NamedAgentViewer, id: string, patch: Partial<NamedAgentInput>): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  const { row, access } = await accessRow(scope, id, 'edit');
  const isOwner = row.ownerId === scope.userId;
  if (!isOwner && patch.readsUserMemory !== undefined) {
    throw new AppError(403, 'Only the agent\'s owner can share their own memory with it.');
  }
  const data: Record<string, unknown> = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.emoji !== undefined) data.emoji = patch.emoji;
  if (patch.color !== undefined) data.color = normalizeNamedAgentColor(patch.color);
  if (patch.instructions !== undefined) data.instructions = patch.instructions;
  if (patch.readsUserMemory !== undefined) data.readsUserMemory = patch.readsUserMemory === true;
  if (patch.toolGroups !== undefined) {
    const groups = normalizeAssistantToolGroups(patch.toolGroups);
    if (!isOwner) managerToolsCheck(normalizeAssistantToolGroups(row.toolGroups), groups);
    data.toolGroups = groups === null ? Prisma.DbNull : groups;
  }
  if (patch.approvalRules !== undefined) {
    const rules = validatedRules(patch.approvalRules);
    if (!isOwner) managerRulesCheck(normalizeNamedAgentRules(row.approvalRules), rules);
    data.approvalRules = rules as any;
  }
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
  if (Object.keys(data).length === 0) return toDetail(row, scope, access);
  // Ownership (the agent's real owner) is part of the write's own WHERE.
  const { count } = await prisma.namedAgent.updateMany({ where: { id, ownerId: row.ownerId, archivedAt: null }, data: data as any });
  if (count === 0) throw notFound();
  const { row: updated, access: after } = await accessRow(scope, id, 'view');
  if (patch.name !== undefined || patch.emoji !== undefined) {
    // The owner's home conversation and the members' threads follow the new name — only where the title is still the derived one.
    await ops.retitleAgentChats({ agentId: id, userIds: await retitleUserIds(updated), previous: row, next: updated });
  }
  // The owner's own history says who changed it (a manager's edit steers the owner's runs too).
  await ops.auditNamedAgent(row.ownerId, 'agent.updated', { agentId: id, fields: Object.keys(data).filter((k) => k !== 'modelSetById'), ...(isOwner ? {} : { byUserId: scope.userId }) });
  return toDetail(updated, scope, after);
}

/**
 * SUP-6: whose agent chats follow a rename — the owner, and each member with a
 * thread who can STILL use the agent (resolveTeamAccess, read now). A former
 * member keeps their old thread under the name they knew: a rename made after
 * they lost access never reaches them. Bounded; a failed read leaves members out.
 */
async function retitleUserIds(row: Row): Promise<string[]> {
  const users = new Set<string>([row.ownerId]);
  if (!row.organizationId) return [...users];
  try {
    const threads = await prisma.crossModelChat.findMany({
      where: { namedAgentId: row.id, userId: { not: row.ownerId } },
      select: { userId: true },
      take: 500,
    }) as Array<{ userId: string }>;
    for (const userId of new Set(threads.map((t) => t.userId))) {
      if (await resolveTeamAccess(refOf(row), userId)) users.add(userId);
    }
  } catch (err: any) {
    logger.warn(`named-agents: member threads of agent ${row.id} not retitled (${err?.code ?? err?.name ?? 'error'})`);
  }
  return [...users];
}

async function setStatus(scope: Scope, row: Row, status: NamedAgentStatus): Promise<{ row: Row; access: TeamAccess }> {
  const { count } = await prisma.namedAgent.updateMany({
    where: { id: row.id, ownerId: row.ownerId, archivedAt: null },
    data: { status, statusChangedAt: new Date() },
  });
  if (count === 0) throw notFound();
  return accessRow(scope, row.id, 'view');
}

/**
 * SUP-6: EVERY chat of the agent with its user — the owner's conversations and
 * each member's own thread (the pause gate is per chat already; Stop and
 * Resume act on all of them).
 */
async function allAgentChats(agentId: string): Promise<Array<{ id: string; userId: string }>> {
  return await prisma.crossModelChat.findMany({ where: { namedAgentId: agentId }, select: { id: true, userId: true }, take: 500 }) as Array<{ id: string; userId: string }>;
}

const byActor = (scope: Scope, row: Row) => (row.ownerId === scope.userId ? {} : { byUserId: scope.userId });

/** Pause: schedules stop firing and new hand-offs wait; the run in progress finishes. */
export async function pauseNamedAgent(viewer: NamedAgentViewer, id: string): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  const { row, access } = await accessRow(scope, id, 'lifecycle');
  if (normalizeNamedAgentStatus(row.status) === 'paused') return toDetail(row, scope, access);
  const updated = await setStatus(scope, row, 'paused');
  await syncProactive(row.ownerId, id);
  await ops.auditNamedAgent(row.ownerId, 'agent.paused', { agentId: id, ...byActor(scope, row) });
  return toDetail(updated.row, scope, updated.access);
}

/** Resume: active again; anything that waited in the queue is delivered. */
export async function resumeNamedAgent(viewer: NamedAgentViewer, id: string): Promise<NamedAgentDetailDto> {
  const scope = await scopeFor(viewer);
  const { row, access } = await accessRow(scope, id, 'lifecycle');
  if (normalizeNamedAgentStatus(row.status) === 'active') return toDetail(row, scope, access);
  const updated = await setStatus(scope, row, 'active');
  await syncProactive(row.ownerId, id);
  for (const chat of await allAgentChats(id)) await ops.nudgeAgentQueue(chat.id, chat.userId);
  await ops.auditNamedAgent(row.ownerId, 'agent.resumed', { agentId: id, ...byActor(scope, row) });
  return toDetail(updated.row, scope, updated.access);
}

/** Stop: paused + the run in progress cancelled + the queue dropped. */
export async function stopNamedAgent(viewer: NamedAgentViewer, id: string): Promise<NamedAgentDetailDto & { stopped: { runsCancelled: number; queuedDropped: number } }> {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'lifecycle');
  // Status FIRST: from this instant no new run can start on its chats (the
  // run gate), so the queue drain the cancelled run's finally kicks finds the
  // agent stopped and leaves the queue alone.
  const updated = await setStatus(scope, row, 'stopped');
  await syncProactive(row.ownerId, id);
  let runsCancelled = 0;
  let queuedDropped = 0;
  for (const chat of await allAgentChats(id)) {
    if (await ops.stopAgentChatRun(chat.id).catch(() => false)) runsCancelled += 1;
    queuedDropped += await ops.dropQueuedMessages(chat.id, chat.userId).catch(() => 0);
  }
  await ops.auditNamedAgent(row.ownerId, 'agent.stopped', { agentId: id, runsCancelled, queuedDropped, ...byActor(scope, row) });
  return { ...(await toDetail(updated.row, scope, updated.access)), stopped: { runsCancelled, queuedDropped } };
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
  // SUP-6: an archived agent leaves its team at once (the read-time check already refuses it).
  if (row.organizationId) await import('./team/team-access').then((m) => m.unpublishAgent(id, 'archived', scope.userId)).catch(() => false);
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

/**
 * SUP-6: a member's OWN thread with a team agent — a chat THEY own, carrying
 * namedAgentId, created (or restored) on demand. Never ghost. Returns its id.
 */
async function ensureMemberThread(row: Row, memberId: string): Promise<string> {
  const existing = await prisma.crossModelChat.findFirst({
    where: { userId: memberId, namedAgentId: row.id },
    orderBy: [{ createdAt: 'asc' }],
    select: { id: true, archivedAt: true, ghostMode: true },
  }) as { id: string; archivedAt: Date | null; ghostMode: boolean } | null;
  if (existing && !existing.ghostMode) {
    if (existing.archivedAt) await ops.setAgentChatArchived(memberId, existing.id, false);
    return existing.id;
  }
  return ops.createAgentHomeChat(memberId, row);
}

/**
 * Hand the agent a task now. The owner's task runs in the home conversation as
 * their own message; SUP-6: a manager's or collaborator's runs in THEIR OWN
 * thread, as their own message (their run: their accounts, approvals, usage).
 */
export async function handOffToNamedAgent(viewer: NamedAgentViewer, id: string, input: { task: string }) {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'handoff');
  const status = normalizeNamedAgentStatus(row.status);
  if (status !== 'active') {
    throw new AppError(409, `${row.name} is ${status}. Resume it to hand off work.`);
  }
  const task = String(input.task ?? '').trim();
  if (!task) throw new AppError(400, 'Describe the task');
  const isOwner = row.ownerId === scope.userId;
  const chatId = isOwner ? await ensureHomeChat(row) : await ensureMemberThread(row, scope.userId);
  const delivered = await ops.deliverHandoff({ ownerId: scope.userId, chatId, task });
  await prisma.namedAgent.updateMany({ where: { id, ownerId: row.ownerId }, data: { lastHandoffAt: new Date() } });
  await ops.auditNamedAgent(scope.userId, 'agent.handoff', { agentId: id, chatId, delivery: delivered.delivery, ...(isOwner ? {} : { team: true }) });
  return { chatId, ...delivered };
}

/** SUP-6: open (create on first use) the caller's conversation with an agent — the owner's home, or a member's own thread. */
export async function openNamedAgentThread(viewer: NamedAgentViewer, id: string): Promise<{ chatId: string }> {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'handoff');
  return { chatId: row.ownerId === scope.userId ? await ensureHomeChat(row) : await ensureMemberThread(row, scope.userId) };
}

// ── Schedules (rows on the home conversation) ────────────────────────────────

export interface NamedAgentScheduleInput {
  prompt: string;
  kind: 'once' | 'recurring';
  /** For 'recurring': the cadence; for 'once': the delay from now. Optional when cronExpr is supplied. */
  intervalMinutes?: number;
  /** Optional 5-field cron expression for recurring schedules (e.g. "0 8 * * *"). */
  cronExpr?: string | null;
  /** Optional IANA timezone for cronExpr (e.g. "America/Vancouver"). */
  timezone?: string | null;
  /** Optional short label for the schedule. */
  name?: string | null;
  /** Optional max runs cap. */
  maxRuns?: number;
}

export async function addNamedAgentSchedule(viewer: NamedAgentViewer, id: string, input: NamedAgentScheduleInput) {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'schedules');
  const chatId = await ensureHomeChat(row);
  const enabled = await prisma.chatSchedule.count({ where: { sessionId: chatId, enabled: true } });
  if (enabled >= NAMED_AGENT_LIMITS.schedulesMax) {
    throw new AppError(400, `An agent can have up to ${NAMED_AGENT_LIMITS.schedulesMax} active schedules. Remove one to add another.`);
  }
  const cronExpr = typeof input.cronExpr === 'string' && input.cronExpr.trim() ? input.cronExpr.trim() : null;
  const intervalSec =
    typeof input.intervalMinutes === 'number' && Number.isFinite(input.intervalMinutes) && input.intervalMinutes > 0
      ? Math.round(input.intervalMinutes * 60)
      : undefined;
  if (!cronExpr && intervalSec === undefined) {
    throw new AppError(400, 'Provide intervalMinutes > 0 or a valid cronExpr.');
  }
  const schedule = await ops.createAgentSchedule({
    ownerId: row.ownerId,
    chatId,
    prompt: input.prompt,
    kind: input.kind,
    ...(intervalSec !== undefined ? { intervalSec } : {}),
    ...(cronExpr ? { cronExpr } : {}),
    ...(input.timezone ? { timezone: input.timezone } : {}),
    ...(input.name ? { name: input.name } : {}),
    ...(typeof input.maxRuns === 'number' ? { maxRuns: input.maxRuns } : {}),
  });
  await ops.auditNamedAgent(row.ownerId, 'agent.schedule_added', { agentId: id, scheduleId: schedule.id, kind: input.kind, ...byActor(scope, row) });
  return schedule;
}

/** The schedule must be on one of this agent's (owner's) chats (else 404). */
async function scheduleChat(row: Row, scheduleId: string): Promise<string> {
  const chats = (await agentChatIds(row.ownerId, [row.id])).get(row.id) ?? [];
  const s = chats.length
    ? await prisma.chatSchedule.findFirst({ where: { id: scheduleId, userId: row.ownerId, sessionId: { in: chats } }, select: { sessionId: true } }) as { sessionId: string } | null
    : null;
  if (!s) throw new AppError(404, 'Schedule not found');
  return s.sessionId;
}

/** SUP-5: the managed proactive schedule is changed from the Proactive tab only. */
async function refuseManagedSchedule(row: Row, scheduleId: string): Promise<void> {
  const s = await prisma.chatSchedule.findFirst({ where: { id: scheduleId, userId: row.ownerId }, select: { prompt: true } }) as { prompt: string } | null;
  if (s && isProactivePassPrompt(s.prompt)) {
    throw new AppError(409, 'This schedule paces the agent’s proactive work. Change it or turn it off in the Proactive tab.');
  }
}

export async function setNamedAgentScheduleEnabled(viewer: NamedAgentViewer, id: string, scheduleId: string, enabled: boolean) {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'schedules');
  const chatId = await scheduleChat(row, scheduleId);
  await refuseManagedSchedule(row, scheduleId);
  return ops.setAgentScheduleEnabled({ ownerId: row.ownerId, chatId, scheduleId, enabled });
}

export async function removeNamedAgentSchedule(viewer: NamedAgentViewer, id: string, scheduleId: string) {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'schedules');
  const chatId = await scheduleChat(row, scheduleId);
  await refuseManagedSchedule(row, scheduleId);
  await ops.cancelAgentSchedule({ ownerId: row.ownerId, chatId, scheduleId });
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
