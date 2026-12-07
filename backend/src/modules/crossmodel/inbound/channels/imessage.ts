/**
 * AGT-2 — iMessage inbound, over the existing paired-Mac agent link.
 *
 * The Mac agent (imessage-agent/src/inbound.ts) watches chat.db for NEW
 * incoming messages (it already holds Full Disk Access for the read tools),
 * keeps only those from contacts on the owner's allowlist (fetched from
 * GET /imessage/agent/inbound-config — non-allowlisted messages never leave
 * the Mac), drops group chats unless the owner opted in, and POSTs them to
 * /imessage/agent/inbound with its agent token — the same dial-out transport
 * the poll/result link uses (no inbound port on the Mac).
 *
 * The backend re-checks everything (the agent is not trusted to filter): the
 * agent token names the owner, the pipeline re-applies the allowlist and the
 * group rule, and every message is framed as a THIRD-PARTY message (the
 * sender is a contact, never the owner).
 *
 * Reply: `send_message` dispatched to the same Mac over the agent broker —
 * the existing iMessage send path — after SUP-1's `messages` rules (an
 * iMessage reply goes out as the owner). Group chats carry `chatGuid` on the
 * reply target and only run when explicitly opted in + allowlisted + mentioned
 * under Group Privacy Mode (G19), targeting `chat id "<escaped-chatGuid>"` in
 * Messages AppleScript.
 */

import type { InboundMessage } from '../inbound.types';
import { normalizeHandle } from '../handles';
import { normalizeGroupId } from '../group-privacy';

export const IMESSAGE_INBOUND_BATCH_MAX = 50;
export const IMESSAGE_INBOUND_POLL_SECONDS = 10;

export interface AgentInboundItem {
  guid: string;
  handle: string;
  text: string;
  date?: string;
  chatGuid?: string;
  isGroup?: boolean;
  displayName?: string;
}

/** Validate + normalise the agent's batch into inbound messages. Pure. */
export function parseAgentInbound(body: any, agent: { id: string; userId: string }, now = new Date()): InboundMessage[] {
  const items: any[] = Array.isArray(body?.messages) ? body.messages.slice(0, IMESSAGE_INBOUND_BATCH_MAX) : [];
  const out: InboundMessage[] = [];
  for (const it of items) {
    const guid = typeof it?.guid === 'string' ? it.guid.trim().slice(0, 200) : '';
    const handle = normalizeHandle(typeof it?.handle === 'string' ? it.handle : '');
    const text = typeof it?.text === 'string' ? it.text : '';
    if (!guid || !handle) continue;
    const isGroup = it?.isGroup === true;
    const rawChatGuid = typeof it?.chatGuid === 'string' ? normalizeGroupId(it.chatGuid) : '';
    const chatGuid = rawChatGuid || handle;
    const sent = typeof it?.date === 'string' ? new Date(it.date) : null;
    const label = typeof it?.displayName === 'string' ? it.displayName.trim().slice(0, 80) : '';
    out.push({
      channel: 'imessage',
      // Per OWNER: two Macs on one Apple ID forward the same guid once; two
      // different owners in one group chat each get their own copy.
      providerMessageId: `${agent.userId}:${guid}`,
      externalThreadId: isGroup ? `group:${chatGuid}` : handle,
      externalUserId: handle,
      senderLabel: label ? `${label} (${handle})` : handle,
      text,
      receivedAt: sent && !Number.isNaN(sent.getTime()) ? sent : now,
      replyTarget: isGroup
        ? { channel: 'imessage', to: '', agentId: agent.id, ...(rawChatGuid ? { chatGuid: rawChatGuid } : {}), isGroup: true }
        : { channel: 'imessage', to: handle, agentId: agent.id },
      ownerUserId: agent.userId,
      threadLabel: label || handle,
      isPublic: false,
      isGroup,
      ...(isGroup && rawChatGuid ? { groupId: rawChatGuid } : {}),
      unknownSenderPolicy: 'ignore',
    });
  }
  return out;
}
