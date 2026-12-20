/**
 * SUP-2 named agents — what an agent changes about a RUN, and the run gate.
 *
 * A chat carrying `crossmodel_chats.namedAgentId` (the agent's home
 * conversation) runs WITH the agent. Every run re-reads the agent HERE and
 * re-checks the owner, so an edit applies from the next run and an archived
 * agent stops applying at once. The agent rides the SAME seams a CHAT-11
 * assistant does (chat-agent.service.ts runAssistant), so nothing in the run
 * pipeline is duplicated:
 *
 *   RESPONSIBILITIES  the instructions block (assistant-prompt.ts, agent
 *                     framing), after the project chain and before the user's
 *                     own chat instructions; never above safety / approval
 *                     rules / the system doctrine.
 *   TOOLS             the stored assistant tool groups NARROW the run
 *                     (assistant-tools.ts) — schema filter + execution fence.
 *   MODEL             admin-set only; applied by resolveAssistantModelForRun
 *                     (sovereign profile, frontier refusal, the seat's pick
 *                     set, servability, never on a ghost run) and only while
 *                     its setter is still an admin. Anything else ⇒ ignored.
 *   MEMORY            the agent's own memory lines ride its block; the user's
 *                     general memory is withheld unless readsUserMemory
 *                     (chat-context.ts); writes go to the agent's memory
 *                     (named-agent-memory.ts).
 *   RULES             loadNamedAgentRulesForSession feeds the SUP-1 gate
 *                     (action-gate.ts), tighten-only.
 *
 * SUP-6 (team agents): a chat that is a MEMBER's own thread with a team agent
 * (the member owns the chat; team/team-runtime.ts) loads through the team
 * path — the same read-time access check every route uses, the approved team
 * learnings instead of any private memory, the per-app identity policy, and
 * never the owner's (or the member's) general memory. The owner's own runs of
 * a PUBLISHED agent also see the approved learnings; an unpublished agent's
 * runs are byte-identical to SUP-2.
 *
 * THE GATE. namedAgentRunBlocked: a chat whose agent is PAUSED or STOPPED
 * starts no run (startDetachedChatRun, drainChatQueue) and takes no schedule
 * firing or hook wake (coding/schedule.service.ts). Archived agents no longer
 * gate: their conversation is kept as an ordinary chat.
 *
 * Every function here is FAIL-OPEN and never throws: any read error answers
 * "no agent" and the chat runs exactly as a normal chat would. Queries go
 * through the named_agents table (never a second read of crossmodel_chats),
 * scoped by the chat id and — where a user is known — the owner.
 */

import prisma from '../../../config/database';
import { isAdminViewer } from '../view/view-mode';
import { normalizeAssistantToolGroups } from '../assistants/assistant-tools';
import type { AssistantRunContext } from '../assistants/assistant-runtime';
import { NAMED_AGENT_LIMITS, normalizeNamedAgentStatus, type NamedAgentStatus } from './named-agent-limits';
import { normalizeNamedAgentRules, type NamedAgentRule } from './named-agent-rules';
import { loadAgentMemoryForPrompt } from './named-agent-memory';
import { channelRunToolGroups, describeChannelAccess, CHANNEL_PROVIDER_LABEL } from '../channel-agents/channel-binding';
import { channelContextForChat, FAIL_CLOSED_CHANNEL, type ChannelRunContext } from '../channel-agents/channel-runtime';
import type { TeamRunFacts } from './team/team-runtime';

/** A named agent as one run sees it: the assistant-shaped context plus `agent`. */
export type NamedAgentRunContext = AssistantRunContext & {
  agent: NonNullable<AssistantRunContext['agent']>;
  /** For logs / the activity view only. */
  namedAgentId: string;
  status: NamedAgentStatus;
  /**
   * SUP-3: set when this chat is one of the agent's Slack / Teams thread chats
   * — the run is CHANNEL-SAFE (channel-agents/channel-runtime.ts). null = its
   * home conversation (or another non-channel chat of the agent).
   */
  channel: ChannelRunContext | null;
  /**
   * SUP-6: set on a team agent's run — a member's own thread (`member: true`,
   * with the per-app identity policy) or the owner's run of a published agent.
   * Absent = the SUP-2 run.
   */
  team?: TeamRunFacts | null;
};

/**
 * F1 chat capabilities (owner 2026-11-22, "everything is a chat"): a chat that
 * others can reach IS the identity's home chat, so its owner-written standing
 * instructions (crossmodel_chats.systemPrompt) describe how that chat behaves.
 * The home chat's own runs already read them (chat context); the identity's
 * OTHER chats — a Slack / Teams thread, a meeting chat — get them here,
 * appended after the identity's own responsibilities. Owner-authored text only
 * (never a participant's); '' for the home chat itself, a missing home, or any
 * read failure (fail-open: the run proceeds without them, as before).
 */
async function homeChatInstructions(chatId: string, row: { homeChatId?: string | null; ownerId: string }): Promise<string> {
  if (!row.homeChatId || row.homeChatId === chatId) return '';
  try {
    const home = await prisma.crossModelChat.findFirst({ where: { id: row.homeChatId, userId: row.ownerId }, select: { systemPrompt: true } }) as { systemPrompt?: string | null } | null;
    return typeof home?.systemPrompt === 'string' ? home.systemPrompt.trim() : '';
  } catch {
    return '';
  }
}

/** The live (non-archived) agent of `userId` that chat `chatId` belongs to. */
function liveAgentForChatWhere(chatId: string, userId: string) {
  return { ownerId: userId, archivedAt: null, chats: { some: { id: chatId } } };
}

/**
 * Load the agent a chat belongs to, for a run by `userId` (the owner). null =
 * no live agent (or any failure) ⇒ the run is a normal chat.
 */
export async function loadNamedAgentForRun(chatId: string | null | undefined, userId: string | null | undefined): Promise<NamedAgentRunContext | null> {
  if (!chatId || !userId) return null;
  try {
    const row = await prisma.namedAgent.findFirst({
      where: liveAgentForChatWhere(chatId, userId),
      select: {
        id: true, ownerId: true, name: true, emoji: true, instructions: true, toolGroups: true,
        model: true, modelSetById: true, readsUserMemory: true, status: true, channelBindings: true,
        organizationId: true, homeChatId: true,
        owner: { select: { isChild: true } },
      },
    });
    // SUP-6: not one of the runner's own agents — maybe their own thread with a team agent.
    if (!row) return await import('./team/team-runtime').then((m) => m.loadTeamMemberRun(chatId, userId)).catch(() => null);
    // Digby Kids accounts own no agents (every route refuses them); a stray row never runs as one.
    if ((row as any).owner?.isChild) return null;
    let model: string | null = null;
    if (row.model && row.modelSetById) {
      const setter = await prisma.user.findUnique({ where: { id: row.modelSetById }, select: { role: true, email: true, isChild: true, deletedAt: true } });
      if (setter && !setter.isChild && !setter.deletedAt && isAdminViewer(setter as any)) model = row.model;
    }
    // SUP-3: a channel thread chat runs CHANNEL-SAFE. Fail-closed: a read
    // error here narrows the run to "a channel chat with no access" — it never
    // falls back to the agent's (or a plain chat's) full tool set.
    let channel: ChannelRunContext | null;
    try {
      channel = await channelContextForChat(chatId, { id: row.id, ownerId: row.ownerId, channelBindings: (row as any).channelBindings });
    } catch {
      channel = { ...FAIL_CLOSED_CHANNEL };
    }
    const agentGroups = normalizeAssistantToolGroups(row.toolGroups);
    const memory = await loadAgentMemoryForPrompt(row.id, row.ownerId, { channelOnly: !!channel });
    // SUP-6: the owner's run of a PUBLISHED agent also sees its approved team
    // learnings (never in a channel thread). Unpublished: nothing changes.
    const owned = !channel && (row as any).organizationId
      ? await import('./team/team-runtime').then((m) => m.ownerTeamFacts(row as any)).catch(() => null)
      : null;
    const homeInstructions = await homeChatInstructions(chatId, row as { homeChatId?: string | null; ownerId: string });
    return {
      id: row.id,
      namedAgentId: row.id,
      name: row.name,
      emoji: row.emoji ?? null,
      instructions: [String(row.instructions ?? '').trim(), homeInstructions].filter(Boolean).join('\n\n').slice(0, NAMED_AGENT_LIMITS.instructionsMax).trim(),
      knowledgeDocumentIds: [],
      ownerId: row.ownerId,
      toolGroups: channel ? (channelRunToolGroups(agentGroups, channel.access) as AssistantRunContext['toolGroups']) : agentGroups,
      model,
      viewerIsOwner: true,
      status: normalizeNamedAgentStatus(row.status),
      channel,
      ...(owned ? { team: owned.team } : {}),
      agent: {
        memory,
        ...(owned ? { team: owned.facts } : {}),
        readsUserMemory: row.readsUserMemory === true && (!channel || channel.access.ownerMemory),
        ...(channel ? {
          channel: {
            provider: channel.provider ? CHANNEL_PROVIDER_LABEL[channel.provider] : 'the channel',
            place: channel.place,
            access: describeChannelAccess(channel.access),
          },
        } : {}),
      },
    };
  } catch {
    return null;
  }
}

/**
 * The run gate: the status of a PAUSED / STOPPED live agent this chat belongs
 * to (the chat starts no run), else null. Chat-level — whoever starts the run.
 */
export async function namedAgentRunBlocked(chatId: string | null | undefined): Promise<'paused' | 'stopped' | null> {
  if (!chatId) return null;
  try {
    const row = await prisma.namedAgent.findFirst({
      where: { archivedAt: null, chats: { some: { id: chatId } } },
      select: { status: true },
    });
    if (!row) return null;
    const status = normalizeNamedAgentStatus(row.status);
    return status === 'active' ? null : status;
  } catch {
    return null;
  }
}

/**
 * The live agent a chat belongs to (for the memory tools): id, owner, name and
 * the chat's ghost flag. SUP-6: `teamMember` is set when the chat is the
 * runner's own thread with a TEAM agent (their memory tools propose learnings).
 */
export async function namedAgentForChat(chatId: string, userId: string): Promise<{ id: string; ownerId: string; name: string; ghost: boolean; teamMember?: { role: 'manager' | 'collaborator' } } | null> {
  try {
    const row = await prisma.namedAgent.findFirst({
      where: liveAgentForChatWhere(chatId, userId),
      select: { id: true, ownerId: true, name: true, chats: { where: { id: chatId }, select: { ghostMode: true } } },
    });
    if (!row) {
      const { teamAgentForMemberChat } = await import('./team/team-runtime');
      const found = await teamAgentForMemberChat(chatId, userId);
      if (!found) return null;
      return { id: found.row.id, ownerId: found.row.ownerId, name: found.row.name, ghost: found.ghost, teamMember: { role: found.access.role } };
    }
    const chat = Array.isArray((row as any).chats) ? (row as any).chats[0] : null;
    return { id: row.id, ownerId: row.ownerId, name: row.name, ghost: chat?.ghostMode === true };
  } catch {
    return null;
  }
}

/** The agent's tighten-only approval rules for a run in `sessionId` (null = not an agent chat). */
export async function loadNamedAgentRulesForSession(sessionId: string, userId: string): Promise<{ name: string; rules: NamedAgentRule[] } | null> {
  if (!sessionId || !userId) return null;
  const row = await prisma.namedAgent.findFirst({
    where: liveAgentForChatWhere(sessionId, userId),
    select: { name: true, approvalRules: true },
  });
  if (!row) {
    // SUP-6: a member's own thread with a team agent — the agent's rules tighten their run too.
    const { teamRulesForMemberChat } = await import('./team/team-runtime');
    const team = await teamRulesForMemberChat(sessionId, userId);
    return team ? { name: team.name, rules: normalizeNamedAgentRules(team.approvalRules) } : null;
  }
  return { name: row.name, rules: normalizeNamedAgentRules(row.approvalRules) };
}
