/**
 * SUP-7 telephony — the PHONE-SAFE run: what a run in a phone REQUESTER
 * thread (an allowed texter's chat) may use. Its history is a third party's
 * words, and its answer goes back to them by text, so — whoever starts the
 * run, the texter or the owner typing into that chat — it runs in the SUP-3
 * requester posture:
 *
 *   tools   web search only, plus the owner's connected apps when the line's
 *           "allowConnectors" switch is on — intersected with the agent's own
 *           tool groups (it only ever narrows; the phone tools are never
 *           offered here, telephony-tools.ts);
 *   memory  only the agent's memory lines the owner marked shareable; the
 *           owner's general memory only with "allowOwnerMemory" AND the
 *           agent's own readsUserMemory;
 *   prompt  the agent block's CHANNEL paragraph (assistant-prompt.ts): a
 *           conversation with someone who is NOT the owner — never reveal the
 *           owner's private information.
 *
 * An agent line's requester chat carries the agent (namedAgentId), so this
 * narrows the loaded SUP-2 context (applyPhoneSafety, like SUP-4's
 * applyMeetingSafety). A person's OWN line has no agent, so its requester
 * chat gets a minimal assistant-shaped context of its own
 * (phoneRequesterContext) — the same seam, the same narrowing.
 *
 * FAIL-CLOSED: a read error on a phone-framed run answers the narrowest
 * context (web only, no memory), never the owner's full tool set.
 */

import type { AssistantToolGroupId } from '../assistants/assistant-tools';
import type { AssistantRunContext } from '../assistants/assistant-runtime';
import { MEETING_CONNECTOR_GROUPS } from '../meetings/meeting-safety';
import { isPhoneFramedMessage } from './phone-frame';
import { maskPhoneForDisplay } from './phone-numbers';
import { telephonyEnabled } from './telephony-config';
import { loadLineSettings, requesterThreadForChat, type LineSettings } from './telephony.service';
import { ops } from './telephony-ops';

/** Pure: the tool groups a phone requester run keeps. */
export function phoneToolGroups(agentGroups: readonly AssistantToolGroupId[] | null, settings: Pick<LineSettings, 'allowConnectors'>, all: readonly AssistantToolGroupId[]): AssistantToolGroupId[] {
  const allowed = new Set<AssistantToolGroupId>(['web']);
  if (settings.allowConnectors) for (const g of MEETING_CONNECTOR_GROUPS) allowed.add(g);
  return (agentGroups ?? all).filter((g) => allowed.has(g));
}

export function describePhoneAccess(settings: Pick<LineSettings, 'allowConnectors' | 'allowOwnerMemory'>): string {
  return [
    'web search and reading web pages',
    settings.allowConnectors ? 'the owner\'s connected apps (the owner allowed it for this line)' : 'NOT the owner\'s connected apps',
    settings.allowOwnerMemory ? 'the owner\'s general memory (allowed for this line)' : 'NOT the owner\'s general memory',
    'no other tools: never calls, texts, emails, posts, payments or changes',
  ].join('; ');
}

type RunAgentLike = {
  toolGroups: AssistantToolGroupId[] | null;
  agent: { memory: unknown; readsUserMemory: boolean; channel?: unknown };
  namedAgentId: string;
  ownerId: string;
};

async function allGroups(): Promise<readonly AssistantToolGroupId[]> {
  return (await import('../assistants/assistant-tools')).ASSISTANT_TOOL_GROUP_IDS;
}

/** Narrow a loaded SUP-2 agent context when `chatId` is one of its phone requester chats. Never throws. */
export async function applyPhoneSafety<T extends RunAgentLike>(run: T | null, chatId: string | null | undefined, message?: string | null): Promise<T | null> {
  if (!run || !chatId || !telephonyEnabled()) return run;
  let thread: Awaited<ReturnType<typeof requesterThreadForChat>> = null;
  let settings: LineSettings | null = null;
  try {
    thread = await requesterThreadForChat(chatId);
    if (!thread) return run;
    settings = await loadLineSettings(thread.lineKey);
  } catch {
    if (!isPhoneFramedMessage(message)) return run;
  }
  const s = settings ?? { allowConnectors: false, allowOwnerMemory: false } as LineSettings;
  let memory: string[] = [];
  try { memory = await ops().agentMemory(run.namedAgentId, run.ownerId, true); } catch { memory = []; }
  return {
    ...run,
    toolGroups: phoneToolGroups(run.toolGroups, s, await allGroups()),
    agent: {
      ...run.agent,
      memory,
      readsUserMemory: run.agent.readsUserMemory === true && s.allowOwnerMemory === true,
      channel: {
        provider: 'text message (SMS)',
        place: thread ? `a conversation with ${maskPhoneForDisplay(thread.remoteE164)}, an allowed texter who is NOT the owner` : 'a text conversation with someone who is NOT the owner',
        access: describePhoneAccess(s),
      },
    },
  };
}

/**
 * A person's OWN line: their requester chat has no agent, so it gets a
 * minimal assistant-shaped context that narrows it the same way. null when
 * the chat is not a phone requester chat (the normal chat path runs).
 */
export async function phoneRequesterContext(chatId: string | null | undefined, userId: string | null | undefined, message?: string | null): Promise<AssistantRunContext | null> {
  if (!chatId || !userId || !telephonyEnabled()) return null;
  let thread: Awaited<ReturnType<typeof requesterThreadForChat>> = null;
  let settings: LineSettings | null = null;
  try {
    thread = await requesterThreadForChat(chatId);
    if (!thread) return null;
    // Another account's chat is not ours to shape. An agent line's requester chat whose agent did not
    // load (archived, a read error) still runs phone-safe here — never with the owner's full tool set.
    if (thread.ownerId !== userId) return null;
    settings = await loadLineSettings(thread.lineKey);
  } catch {
    if (!isPhoneFramedMessage(message)) return null;
  }
  const s = settings ?? { allowConnectors: false, allowOwnerMemory: false } as LineSettings;
  return {
    id: `phone:${chatId}`,
    name: 'Digby',
    emoji: null,
    instructions: 'You are answering text messages that arrive on the owner\'s Digby phone number from people the owner allowed to text it. Be helpful and brief. Pass anything that needs the owner to the owner.',
    knowledgeDocumentIds: [],
    ownerId: userId,
    toolGroups: phoneToolGroups(null, s, await allGroups()),
    model: null,
    viewerIsOwner: true,
    agent: {
      memory: [],
      readsUserMemory: s.allowOwnerMemory === true,
      channel: {
        provider: 'text message (SMS)',
        place: thread ? `a conversation with ${maskPhoneForDisplay(thread.remoteE164)}, an allowed texter who is NOT the owner` : 'a text conversation with someone who is NOT the owner',
        access: describePhoneAccess(s),
      },
    },
  };
}
