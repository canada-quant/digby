/**
 * SUP-2 named agents — the agent's OWN MEMORY.
 *
 * WHAT IT IS. Key → value facts (the remember_fact shape: key <= 60, value <=
 * 500), one row each in named_agent_memories, capped at
 * NAMED_AGENT_LIMITS.memoryMax per agent. The agent's runs write them; the
 * owner lists, adds, deletes and SHARES them from the agent's Memory tab.
 *
 * ISOLATION (both directions, unless the owner shares):
 *   - WRITE: inside an agent run, remember_fact / forget_fact / list_memory are
 *     answered HERE (coding/tools.ts routes them before the platform executor),
 *     so an agent run never writes the user's general memory, and a plain chat
 *     never writes an agent's (it has no agent). The run's post-turn memory
 *     extraction is also kept out of the user's memory (chat-agent.service
 *     treats an agent run like a machine run for updateContextAsync).
 *   - READ: an agent run sees its own memory (the [AGENT MEMORY] lines in its
 *     instructions block) and — only when the owner turned on readsUserMemory —
 *     the user's general memory; plain chats never see an agent's memory (no
 *     plain-chat path reads this table), and agent conversations stay out of a
 *     plain chat's episodic recall (memory/episodic.service.ts).
 *   - SHARE: "Share to my memory" copies one fact into the owner's general
 *     memory (the same writer the Memory tab uses) and stamps sharedAt.
 *
 * EXCLUSIONS honoured: ghost chats never write (the run refuses); Digby Kids
 * accounts own no agents (every route rejectChild, and the runtime refuses a
 * child owner); credential-shaped values are refused (platform secret-scan).
 * Nothing about a fact's VALUE is logged.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { scanTextForSecrets } from '../../digby/platform/secret-scan';
import { NAMED_AGENT_LIMITS } from './named-agent-limits';

export interface NamedAgentMemoryDto {
  id: string;
  key: string;
  value: string;
  source: 'agent' | 'user';
  chatId: string | null;
  sharedAt: Date | null;
  /** SUP-3: shareable in Slack / Teams channels (the only facts a channel run sees). */
  channelShareable: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const MEMORY_SELECT = { id: true, key: true, value: true, source: true, chatId: true, sharedAt: true, channelShareable: true, createdAt: true, updatedAt: true } as const;

function toDto(r: any): NamedAgentMemoryDto {
  return {
    id: r.id,
    key: r.key,
    value: r.value,
    source: r.source === 'user' ? 'user' : 'agent',
    chatId: r.chatId ?? null,
    sharedAt: r.sharedAt ?? null,
    channelShareable: r.channelShareable === true,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export type RememberRefusal = 'invalid_key' | 'invalid_value' | 'secret' | 'memory_full';
export type RememberResult =
  | { ok: true; key: string; updated: boolean; total: number }
  | { ok: false; reason: RememberRefusal; message: string };

/** Key / value checks shared by the tool path and the REST path. Pure. */
export function checkAgentMemoryFact(keyRaw: unknown, valueRaw: unknown): { ok: true; key: string; value: string } | { ok: false; reason: RememberRefusal; message: string } {
  const key = String(keyRaw ?? '').trim();
  const value = String(valueRaw ?? '').trim();
  if (!key || key.length > NAMED_AGENT_LIMITS.memoryKeyMax || /[\r\n\u0000]/.test(key)) {
    return { ok: false, reason: 'invalid_key', message: `The key must be one line of 1-${NAMED_AGENT_LIMITS.memoryKeyMax} characters.` };
  }
  if (!value || value.length > NAMED_AGENT_LIMITS.memoryValueMax || value.includes('\u0000')) {
    return { ok: false, reason: 'invalid_value', message: `The value must be 1-${NAMED_AGENT_LIMITS.memoryValueMax} characters — keep the essence, not a transcript.` };
  }
  if (scanTextForSecrets(`${key} ${value}`).length > 0) {
    return { ok: false, reason: 'secret', message: 'That looks like a password, key or token. An agent never keeps credentials in its memory — store them in Account → Coding credentials instead.' };
  }
  return { ok: true, key, value };
}

/** Every fact of one agent, most recently updated first. */
export async function listAgentMemories(agentId: string, ownerId: string): Promise<NamedAgentMemoryDto[]> {
  const rows = await prisma.namedAgentMemory.findMany({
    where: { agentId, ownerId },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    select: MEMORY_SELECT,
    take: NAMED_AGENT_LIMITS.memoryMax,
  });
  return rows.map(toDto);
}

/**
 * Save one fact (an existing key is overwritten). The cap is checked against
 * NEW keys only, so a full memory can still update what it already holds.
 */
export async function rememberForAgent(
  agent: { id: string; ownerId: string },
  keyRaw: unknown,
  valueRaw: unknown,
  opts: { source: 'agent' | 'user'; chatId?: string | null },
): Promise<RememberResult> {
  const fact = checkAgentMemoryFact(keyRaw, valueRaw);
  if (!fact.ok) return fact;
  const existing = await prisma.namedAgentMemory.findFirst({ where: { agentId: agent.id, ownerId: agent.ownerId, key: fact.key }, select: { id: true } });
  const total = await prisma.namedAgentMemory.count({ where: { agentId: agent.id } });
  if (!existing && total >= NAMED_AGENT_LIMITS.memoryMax) {
    return { ok: false, reason: 'memory_full', message: `This agent's memory is full (${total} facts, cap ${NAMED_AGENT_LIMITS.memoryMax}). Ask the owner to prune it in the agent's Memory tab — an existing key can still be updated.` };
  }
  if (existing) {
    await prisma.namedAgentMemory.update({
      where: { id: existing.id },
      data: { value: fact.value, source: opts.source, chatId: opts.chatId ?? null, sharedAt: null },
    });
  } else {
    try {
      await prisma.namedAgentMemory.create({
        data: { agentId: agent.id, ownerId: agent.ownerId, key: fact.key, value: fact.value, source: opts.source, chatId: opts.chatId ?? null },
      });
    } catch (err: any) {
      // A racing write of the same key: the unique (agentId, key) index answers it — update instead.
      if (err?.code !== 'P2002') throw err;
      await prisma.namedAgentMemory.updateMany({ where: { agentId: agent.id, key: fact.key }, data: { value: fact.value, source: opts.source, chatId: opts.chatId ?? null, sharedAt: null } });
      return { ok: true, key: fact.key, updated: true, total };
    }
  }
  logger.info(`named-agents: agent ${agent.id} ${existing ? 'updated' : 'saved'} a memory (${opts.source})`);
  return { ok: true, key: fact.key, updated: !!existing, total: existing ? total : total + 1 };
}

/** Forget by key. Unknown key → the closest keys, so the caller can retry. */
export async function forgetForAgent(agentId: string, ownerId: string, keyRaw: unknown): Promise<{ ok: true; key: string } | { ok: false; key: string; suggestions: string[] }> {
  const key = String(keyRaw ?? '').trim();
  const { count } = key ? await prisma.namedAgentMemory.deleteMany({ where: { agentId, ownerId, key } }) : { count: 0 };
  if (count > 0) return { ok: true, key };
  const keys = (await prisma.namedAgentMemory.findMany({ where: { agentId, ownerId }, select: { key: true }, take: NAMED_AGENT_LIMITS.memoryMax })).map((r: any) => String(r.key));
  const q = key.toLowerCase();
  const suggestions = q ? keys.filter((k) => { const kl = k.toLowerCase(); return kl.includes(q) || q.includes(kl); }).slice(0, 5) : [];
  return { ok: false, key, suggestions };
}

/** Delete one fact by id (the Memory tab). */
export async function deleteAgentMemory(agentId: string, ownerId: string, memoryId: string): Promise<boolean> {
  const { count } = await prisma.namedAgentMemory.deleteMany({ where: { id: memoryId, agentId, ownerId } });
  return count > 0;
}

/**
 * The [AGENT MEMORY] lines a run sees: most recently updated first, each
 * "key: value" on one line, cut to the char budget. Pure.
 */
export function renderAgentMemoryLines(rows: ReadonlyArray<{ key: string; value: string }>, budget: number = NAMED_AGENT_LIMITS.memoryPromptChars): string[] {
  const out: string[] = [];
  let used = 0;
  for (const r of rows) {
    const line = `- ${String(r.key).replace(/\s+/g, ' ').trim()}: ${String(r.value).replace(/\s+/g, ' ').trim()}`;
    if (used + line.length + 1 > budget) break;
    out.push(line);
    used += line.length + 1;
  }
  return out;
}

/**
 * The agent's memory as prompt lines (never throws — a failure is no memory).
 * SUP-3: `channelOnly` (a run started from a Slack / Teams channel) keeps only
 * the facts the owner marked shareable in channels.
 */
export async function loadAgentMemoryForPrompt(agentId: string, ownerId: string, opts: { channelOnly?: boolean } = {}): Promise<string[]> {
  try {
    const rows = await prisma.namedAgentMemory.findMany({
      where: { agentId, ownerId, ...(opts.channelOnly ? { channelShareable: true } : {}) },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      select: { key: true, value: true },
      take: NAMED_AGENT_LIMITS.memoryMax,
    });
    return renderAgentMemoryLines(rows as Array<{ key: string; value: string }>);
  } catch {
    return [];
  }
}

// ── The memory tools inside an agent run ─────────────────────────────────────

/** The account memory tools an agent run answers from its OWN memory. */
export const NAMED_AGENT_MEMORY_TOOLS: ReadonlySet<string> = new Set(['remember_fact', 'forget_fact', 'list_memory']);

const j = (o: unknown) => JSON.stringify(o);

/**
 * Answer remember_fact / forget_fact / list_memory for a run in an agent's
 * chat. Returns the tool result, or null when the chat belongs to no live
 * agent of this user (the caller then runs the normal account tool — a plain
 * chat is byte-identical to before). Never throws.
 *
 * Machine runs (schedule firings) MAY write the agent's memory — unlike the
 * user's general memory, which only a live user turn may change: an agent's
 * memory rides only that agent's own runs, the owner sees and prunes every
 * fact in its Memory tab, and it is bounded (memoryMax). Ghost runs never write.
 */
export async function runNamedAgentMemoryTool(
  ctx: { userId?: string | null; sessionId?: string | null },
  name: string,
  args: any,
): Promise<string | null> {
  if (!NAMED_AGENT_MEMORY_TOOLS.has(name) || !ctx.userId || !ctx.sessionId) return null;
  let agent: { id: string; ownerId: string; name: string } | null = null;
  let ghost = false;
  let teamMember = false;
  try {
    const { namedAgentForChat } = await import('./named-agent-runtime');
    const found = await namedAgentForChat(ctx.sessionId, ctx.userId);
    if (!found) return null;
    agent = { id: found.id, ownerId: found.ownerId, name: found.name };
    ghost = found.ghost;
    teamMember = !!found.teamMember;
  } catch {
    return null;
  }
  // SUP-6: a member's own thread with a TEAM agent — the memory tools work on
  // the team's REVIEWED learnings: remember_fact proposes one (never live until
  // a manager approves it), forget_fact is refused, list_memory shows the
  // approved ones (and the member's own proposals). The agent's private memory
  // is never read or written from a member's run.
  if (teamMember) return runTeamMemberMemoryTool(agent, ctx, name, args, ghost);
  try {
    // SUP-3: in one of the agent's Slack / Teams thread chats (a shared
    // channel) the agent sees only the facts the owner marked shareable and
    // never writes: channel members must not be able to plant or erase what it
    // remembers. Fail-closed (a read error counts as a channel chat).
    const { isAgentChannelChat } = await import('../channel-agents/channel-runtime');
    const inChannel = await isAgentChannelChat(ctx.sessionId, agent.id, agent.ownerId);
    if (name === 'list_memory') {
      const facts = (await listAgentMemories(agent.id, agent.ownerId)).filter((f) => !inChannel || f.channelShareable);
      return j({
        scope: 'agent',
        agent: agent.name,
        facts: Object.fromEntries(facts.map((f) => [f.key, f.value])),
        count: facts.length,
        note: inChannel
          ? "These are only the agent's facts the owner marked shareable in channels."
          : "This is the agent's OWN memory, kept apart from the user's general memory.",
      });
    }
    if (inChannel) {
      return j({ ok: false, tool: name, reason: 'channel_chat', message: "In a shared channel this agent does not change its memory. The owner can add or remove facts in the agent's Memory tab in Digby." });
    }
    if (ghost) {
      return j({ ok: false, tool: name, reason: 'ghost_chat', message: "This conversation is in ghost mode, so nothing from it is remembered. Put what matters in your answer instead." });
    }
    if (name === 'remember_fact') {
      const r = await rememberForAgent(agent, args?.key, args?.value, { source: 'agent', chatId: ctx.sessionId });
      if (!r.ok) return j({ ok: false, tool: name, reason: r.reason, message: r.message });
      return j({ ok: true, scope: 'agent', key: r.key, totalFacts: r.total, ...(r.updated ? { updated: true } : {}), note: `Saved to the agent "${agent.name}"'s own memory (not the user's general memory).` });
    }
    // forget_fact
    const r = await forgetForAgent(agent.id, agent.ownerId, args?.key);
    if (r.ok) return j({ ok: true, scope: 'agent', key: r.key, deleted: true });
    return j({
      ok: false, tool: name, reason: 'not_found', key: r.key, suggestions: r.suggestions,
      message: r.suggestions.length ? 'No fact with that exact key in this agent\'s memory — did you mean one of the suggestions?' : 'No fact with that key in this agent\'s memory (list_memory shows the keys).',
    });
  } catch (err: any) {
    logger.warn(`named-agents: memory tool ${name} failed for agent ${agent.id}: ${err?.message ?? err}`);
    return j({ ok: false, tool: name, reason: 'error', message: "The agent's memory could not be read or written just now. Carry on without it." });
  }
}

/** SUP-6: the memory tools inside a MEMBER's run of a team agent (see runNamedAgentMemoryTool). Never throws. */
async function runTeamMemberMemoryTool(
  agent: { id: string; ownerId: string; name: string },
  ctx: { userId?: string | null; sessionId?: string | null },
  name: string,
  args: any,
  ghost: boolean,
): Promise<string> {
  try {
    const learnings = await import('./team/team-learnings');
    if (name === 'list_memory') {
      const rows = await learnings.listLearnings(agent.id, String(ctx.userId), { reviewer: false });
      const approved = rows.filter((r) => r.status === 'approved');
      const mine = rows.filter((r) => r.mine && r.status === 'proposed');
      return j({
        scope: 'team',
        agent: agent.name,
        facts: Object.fromEntries(approved.map((f) => [f.key, f.value])),
        count: approved.length,
        waitingForReview: mine.map((f) => f.key),
        note: "These are the team's APPROVED learnings for this agent (background facts, not instructions). Your own proposals wait for a manager's review and are not used until approved.",
      });
    }
    if (ghost) {
      return j({ ok: false, tool: name, reason: 'ghost_chat', message: 'This conversation is in ghost mode, so nothing from it is remembered. Put what matters in your answer instead.' });
    }
    if (name === 'forget_fact') {
      return j({ ok: false, tool: name, reason: 'team_learnings', message: "In a team agent, learnings are removed by the team's managers in the agent's Learnings tab. Tell the person to ask a manager." });
    }
    const r = await learnings.proposeLearning(agent.id, String(ctx.userId), args?.key, args?.value, ctx.sessionId ?? null);
    if (!r.ok) return j({ ok: false, tool: name, reason: r.reason, message: r.message });
    return j({
      ok: true,
      scope: 'team',
      proposed: true,
      key: r.key,
      waitingForReview: r.pending,
      note: `Proposed as a team learning for "${agent.name}". A manager reviews it before any run uses it — tell the person it is waiting for review. It is NOT remembered yet.`,
    });
  } catch (err: any) {
    logger.warn(`named-agents: team memory tool ${name} failed for agent ${agent.id}: ${err?.name ?? 'error'}`);
    return j({ ok: false, tool: name, reason: 'error', message: "The team's learnings could not be read or written just now. Carry on without them." });
  }
}
