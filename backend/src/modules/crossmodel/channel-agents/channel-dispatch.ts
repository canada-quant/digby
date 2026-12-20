/**
 * SUP-3 — handing a channel message to an agent's THREAD chat, on the AGT-2
 * pipeline's own parts (no second webhook, no second queue):
 *
 *   LEDGER   inbound_messages: (provider, provider message id) is inserted
 *            ONCE — a provider retry, or the same Slack message arriving as
 *            both app_mention and message.channels, is a no-op. The row keeps
 *            ids, the outcome and the reply route (a TeammateReplyTarget) —
 *            never message text.
 *   CHAT     one chat per (agent, thread) — inbound_threads keyed
 *            agent:<agentId>:<workspace>:<channel>:<thread>
 *            (channel-thread.ts), owned by the agent's OWNER and carrying
 *            crossmodel_chats.namedAgentId, so the SUP-2 runtime loads the
 *            agent (and channel-runtime.ts makes it channel-safe). A deleted
 *            or archived chat is replaced; a chat turned ghost refuses (ghost
 *            chats are never involved; new chats are never ghost).
 *   FRAME    channel-frame.ts — the AGT-2 untrusted frame with the reply marker.
 *   QUEUE    platform.service sendChatMessage, origin 'webhook' (a machine
 *            run: it can never confirm a pending approval; anything that needs
 *            the owner waits in their inbox), delivery 'queue' (never steers a
 *            run in progress). A paused / stopped agent's chat holds the
 *            message until resume (the SUP-2 gate).
 *
 * KIDS: the agent's owner must be an adult (the Telegram / AGT-2 guard,
 * fail-closed) — Digby Kids accounts own no agents, and a stray row never runs.
 */

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { linkedUserKind } from '../telegram/telegram.controller';
import { homeChatTitle } from '../named-agents/named-agent-ops';
import { CHANNEL_PROVIDER_LABEL, normalizeChannelBindings, type ChannelBinding, type ChannelProvider } from './channel-binding';
import type { ChannelReplyRoute, TeammateKind, TeammateReplyTarget } from './channel-events';
import { frameTeammateMessage, type HandoffMarker } from './channel-frame';
import { agentThreadKey, threadClaimKey } from './channel-thread';
import type { InboundAttachment } from '../inbound/inbound.types';

/** An agent bound to the channel an event came from. */
export interface BoundAgent {
  id: string;
  ownerId: string;
  name: string;
  emoji: string | null;
  description: string;
  instructions: string;
  status: string;
  homeChatId: string | null;
  binding: ChannelBinding;
}

export interface ThreadRef {
  provider: ChannelProvider;
  workspaceId: string;
  channelId: string;
  threadKey: string;
}

/** The live agents (adult, active owners) bound to this channel, oldest binding first. */
export async function loadBoundAgents(provider: ChannelProvider, workspaceId: string, channelId: string): Promise<BoundAgent[]> {
  const rows: any[] = await prisma.namedAgent.findMany({
    where: { archivedAt: null, channelBindings: { array_contains: [{ provider, workspaceId, channelId }] } },
    select: {
      id: true, ownerId: true, name: true, emoji: true, description: true, instructions: true, status: true, homeChatId: true, channelBindings: true, createdAt: true,
      owner: { select: { isChild: true, isActive: true, deletedAt: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 25,
  });
  const out: BoundAgent[] = [];
  for (const r of rows) {
    if (!r.owner || r.owner.isChild || r.owner.isActive === false || r.owner.deletedAt) continue;
    const binding = normalizeChannelBindings(r.channelBindings).find((b) => b.provider === provider && b.workspaceId === workspaceId && b.channelId === channelId);
    if (!binding) continue;
    out.push({
      id: r.id, ownerId: r.ownerId, name: r.name, emoji: r.emoji ?? null, description: r.description ?? '',
      instructions: r.instructions ?? '', status: r.status, homeChatId: r.homeChatId ?? null, binding,
    });
  }
  return out;
}

const isUniqueViolation = (err: any) => err?.code === 'P2002';

/** Insert the dedupe/ledger row. Returns its id, 'duplicate', or null on any other failure. */
export async function insertLedgerRow(provider: ChannelProvider, providerMessageId: string, receivedAt: Date): Promise<string | 'duplicate' | null> {
  try {
    const row = await prisma.inboundMessage.create({
      data: { channel: provider, providerMessageId: String(providerMessageId).slice(0, 300), status: 'received', receivedAt },
      select: { id: true },
    });
    return row.id;
  } catch (err: any) {
    if (isUniqueViolation(err)) return 'duplicate';
    logger.warn(`channel-agents: ledger insert failed for ${provider}: ${err?.message ?? err}`);
    return null;
  }
}

export async function setLedger(id: string, data: Record<string, unknown>): Promise<void> {
  await prisma.inboundMessage.update({ where: { id }, data }).catch((err: any) => {
    logger.warn(`channel-agents: could not update ledger row ${id.slice(0, 8)}: ${err?.message ?? err}`);
  });
}

async function withThreadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = `chagent_thread_lock:${key}`;
  let held = false;
  for (let i = 0; i < 20 && !held; i++) {
    try {
      held = (await redisClient.set(lockKey, '1', { NX: true, EX: 15 })) === 'OK';
    } catch {
      break; // Redis hiccup: proceed (the unique index still keeps one row per thread)
    }
    if (!held) await new Promise((r) => setTimeout(r, 150));
  }
  try {
    return await fn();
  } finally {
    if (held) await redisClient.del(lockKey).catch(() => undefined);
  }
}

/** "Ana · Slack #eng-help" — `place` already names the provider. */
function threadChatTitle(agent: Pick<BoundAgent, 'name' | 'emoji'>, provider: ChannelProvider, place: string): string {
  return `${homeChatTitle(agent)} · ${place || CHANNEL_PROVIDER_LABEL[provider]}`.replace(/\s+/g, ' ').slice(0, 120);
}

/** Find (or create) the agent's chat for this external thread. */
export async function resolveAgentThreadChat(agent: Pick<BoundAgent, 'id' | 'ownerId' | 'name' | 'emoji'>, thread: ThreadRef, place: string, at: Date): Promise<{ chatId: string } | { refused: 'ghost' }> {
  const externalThreadId = agentThreadKey({ agentId: agent.id, workspaceId: thread.workspaceId, channelId: thread.channelId, threadKey: thread.threadKey });
  const where = { userId_channel_externalThreadId: { userId: agent.ownerId, channel: thread.provider, externalThreadId } };
  return withThreadLock(`${agent.ownerId}:${thread.provider}:${externalThreadId}`, async () => {
    const existing = await prisma.inboundThread.findUnique({ where, select: { id: true, chatId: true } });
    if (existing) {
      const chat = await prisma.crossModelChat.findUnique({ where: { id: existing.chatId }, select: { id: true, userId: true, ghostMode: true, archivedAt: true, namedAgentId: true } });
      if (chat && chat.userId === agent.ownerId && !chat.archivedAt && chat.namedAgentId === agent.id) {
        if (chat.ghostMode) return { refused: 'ghost' as const };
        await prisma.inboundThread.update({ where: { id: existing.id }, data: { lastInboundAt: at } }).catch(() => undefined);
        return { chatId: chat.id };
      }
    }
    // A new chat: never ghost (createChat's default), filed like any chat the owner creates, then marked as the agent's.
    const { createChat } = await import('../../digby/platform/platform.service');
    const title = threadChatTitle(agent, thread.provider, place);
    const chat = await createChat({ userId: agent.ownerId, title });
    await prisma.crossModelChat.updateMany({ where: { id: chat.id, userId: agent.ownerId }, data: { namedAgentId: agent.id, titlePinned: true, title } });
    await prisma.inboundThread.upsert({
      where,
      create: { userId: agent.ownerId, channel: thread.provider, externalThreadId, chatId: chat.id, lastInboundAt: at },
      update: { chatId: chat.id, lastInboundAt: at },
    });
    return { chatId: chat.id };
  });
}

export interface DispatchInput {
  agent: BoundAgent;
  thread: ThreadRef;
  route: ChannelReplyRoute;
  place: string;
  kind: TeammateKind;
  text: string;
  senderDescription: string;
  receivedAt: Date;
  attachments?: InboundAttachment[];
  /** A ledger row the router already inserted (dedupe), else one is inserted from providerMessageId. */
  inboundId?: string;
  providerMessageId?: string;
  handoff?: (HandoffMarker & { fromAgentName: string }) | null;
  threadLink?: string | null;
}

export type DispatchResult =
  | { status: 'queued'; chatId: string; inboundId: string; delivery: 'started' | 'queued' }
  | { status: 'duplicate' }
  | { status: 'refused'; reason: 'child' | 'ghost' | 'missing' | 'unreadable' }
  | { status: 'failed'; reason: string };

export async function dispatchToAgent(input: DispatchInput): Promise<DispatchResult> {
  const { agent, thread } = input;
  let inboundId = input.inboundId ?? null;
  if (!inboundId) {
    const ins = await insertLedgerRow(thread.provider, input.providerMessageId ?? `${input.kind}:${agent.id}:${thread.threadKey}:${input.receivedAt.getTime()}`, input.receivedAt);
    if (ins === 'duplicate') return { status: 'duplicate' };
    if (!ins) return { status: 'failed', reason: 'ledger' };
    inboundId = ins;
  }
  const kind = await linkedUserKind(agent.ownerId);
  if (kind !== 'adult') {
    await setLedger(inboundId, { status: 'refused' });
    return { status: 'refused', reason: kind };
  }
  let pick: { chatId: string } | { refused: 'ghost' };
  try {
    pick = await resolveAgentThreadChat(agent, thread, input.place, input.receivedAt);
  } catch (err: any) {
    logger.warn(`channel-agents: thread chat for agent ${agent.id} failed: ${err?.message ?? err}`);
    await setLedger(inboundId, { status: 'failed', userId: agent.ownerId });
    return { status: 'failed', reason: 'chat' };
  }
  if ('refused' in pick) {
    await setLedger(inboundId, { status: 'refused', userId: agent.ownerId });
    return { status: 'refused', reason: 'ghost' };
  }
  const { chatId } = pick;
  const target: TeammateReplyTarget = {
    channel: thread.provider,
    route: input.route,
    teammate: {
      agentId: agent.id,
      ownerId: agent.ownerId,
      bindingId: agent.binding.id,
      kind: input.kind,
      claimKey: threadClaimKey(thread.provider, thread.workspaceId, thread.channelId, thread.threadKey),
      persona: { name: agent.name, emoji: agent.emoji },
      silentOk: input.kind === 'watch' || input.kind === 'follow',
    },
  };
  const content = frameTeammateMessage({
    inboundId,
    provider: thread.provider,
    kind: input.kind,
    agentName: agent.name,
    place: input.place,
    text: input.text,
    senderDescription: input.senderDescription,
    attachments: input.attachments,
    handoff: input.handoff ?? null,
    threadLink: input.threadLink ?? null,
  });
  // 'queued' BEFORE the run can finish (a fast run's finalize claims the reply off status 'queued').
  await setLedger(inboundId, { status: 'queued', userId: agent.ownerId, chatId, replyTarget: target as any });
  try {
    const { sendChatMessage } = await import('../../digby/platform/platform.service');
    const res: any = await sendChatMessage({ userId: agent.ownerId, chatId, content, origin: { kind: 'webhook' }, delivery: 'queue' });
    return { status: 'queued', chatId, inboundId, delivery: typeof res?.position === 'number' || res?.delivery === 'queued' ? 'queued' : 'started' };
  } catch (err: any) {
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    await setLedger(inboundId, { status: 'failed' });
    logger.warn(`channel-agents: queue refused a ${input.kind} for chat ${chatId.slice(0, 8)} (${status}): ${err?.message ?? err}`);
    return { status: 'failed', reason: String(status) };
  }
}
