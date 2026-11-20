/**
 * SUP-7 telephony — which chat a call or text belongs to.
 *
 *   OWNER      an agent line → the agent's home conversation (a normal
 *              hand-off); a person's own line → their "Phone" chat (one per
 *              line, telephony_threads kind 'owner').
 *   REQUESTER  one chat per (line, remote number) — telephony_threads kind
 *              'requester' — owned by the line's owner and, for an agent line,
 *              carrying the agent's namedAgentId so the SUP-2 runtime loads it;
 *              telephony-safety.ts makes every run in it PHONE-SAFE (its history
 *              is a third party's words).
 *
 * New chats are never ghost; a deleted, archived or ghost chat is replaced.
 */

import { formatPhone, maskPhoneForDisplay } from './phone-numbers';
import { ops } from './telephony-ops';
import { findThread, saveThread, type ResolvedLine } from './telephony.service';

/** The owner thread is one per line, whoever's phone it is reached from. */
export const OWNER_THREAD_KEY = 'owner';

function lineName(line: ResolvedLine): string {
  return line.agent ? `${line.agent.emoji ? `${line.agent.emoji} ` : ''}${line.agent.name}` : 'Digby';
}

/** The owner's chat for a line (one per line): the agent's home conversation, else the line's Phone chat. */
export async function ownerThreadChat(line: ResolvedLine): Promise<string> {
  if (line.agent?.homeChatId && await ops().chatUsable(line.agent.homeChatId, line.ownerId)) return line.agent.homeChatId;
  const existing = await findThread(line.lineKey, OWNER_THREAD_KEY, 'owner');
  if (existing && await ops().chatUsable(existing.chatId, line.ownerId)) return existing.chatId;
  const title = `${lineName(line)} · Phone (${formatPhone(line.number.e164)})`.slice(0, 120);
  const chatId = await ops().createChat({ ownerId: line.ownerId, title, agentId: line.agent?.id ?? null });
  await saveThread({ lineKey: line.lineKey, remoteE164: OWNER_THREAD_KEY, kind: 'owner', ownerId: line.ownerId, agentId: line.agent?.id ?? null, chatId });
  return chatId;
}

export async function requesterThreadChat(line: ResolvedLine, remoteE164: string): Promise<string> {
  const existing = await findThread(line.lineKey, remoteE164, 'requester');
  if (existing && await ops().chatUsable(existing.chatId, line.ownerId)) return existing.chatId;
  const title = `${lineName(line)} · ${maskPhoneForDisplay(remoteE164)}`.slice(0, 120);
  const chatId = await ops().createChat({ ownerId: line.ownerId, title, agentId: line.agent?.id ?? null });
  await saveThread({ lineKey: line.lineKey, remoteE164, kind: 'requester', ownerId: line.ownerId, agentId: line.agent?.id ?? null, chatId });
  return chatId;
}
