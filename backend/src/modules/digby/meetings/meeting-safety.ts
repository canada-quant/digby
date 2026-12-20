/**
 * SUP-4 meetings — the MEETING-SAFE TOOL SET.
 *
 * A turn in a meeting chat answers people who may be outside the owner's
 * organisation, from a transcript anyone in the call could have steered. So a
 * meeting turn runs on a narrow set, the same principle as SUP-3's
 * channel-safe set:
 *
 *   always     the base every run keeps (documents, planning, …) and public
 *              WEB lookups;
 *   never      browser / computer use (it could drive the owner's saved
 *              logins), the platform tools (other chats, schedules, projects),
 *              images, the code interpreter, skills, plugins and the memory /
 *              sharing group (share links, notifications, the knowledge base);
 *   opt-in     the owner's personal CONNECTORS (Gmail, Drive, Slack, Microsoft
 *              365, MCP servers, …) only with the agent's "allowConnectors"
 *              meeting setting, and the owner's GENERAL MEMORY only with
 *              "allowOwnerMemory" (and the agent's own readsUserMemory).
 *
 * It only ever NARROWS: the result is the intersection with the agent's own
 * tool groups (null = all), so a meeting turn never gets a tool the agent
 * itself does not have. The narrowing rides the assistant tool-group seam
 * (schema filter + execution fence), applied in chat-agent.service right
 * after the SUP-2 runtime loads the agent for a meeting chat.
 */

import { ASSISTANT_TOOL_GROUP_IDS, type AssistantToolGroupId } from '../assistants/assistant-tools';

export interface MeetingSafetySettings {
  allowConnectors: boolean;
  allowOwnerMemory: boolean;
}

/** Groups a meeting turn may always keep (on top of the always-on base). */
export const MEETING_SAFE_GROUPS: readonly AssistantToolGroupId[] = ['web'];

/** The owner's personal connectors — opt-in per agent. */
export const MEETING_CONNECTOR_GROUPS: readonly AssistantToolGroupId[] = ASSISTANT_TOOL_GROUP_IDS.filter((g) => g.startsWith('connector_'));

/** Pure: the tool groups a meeting turn runs with. */
export function meetingToolGroups(agentGroups: readonly AssistantToolGroupId[] | null, settings: MeetingSafetySettings): AssistantToolGroupId[] {
  const allowed = new Set<AssistantToolGroupId>(MEETING_SAFE_GROUPS);
  if (settings.allowConnectors) for (const g of MEETING_CONNECTOR_GROUPS) allowed.add(g);
  const base = agentGroups ?? ASSISTANT_TOOL_GROUP_IDS;
  return base.filter((g) => allowed.has(g));
}

/** Pure: does a meeting turn see the owner's general memory? */
export function meetingReadsUserMemory(agentReadsUserMemory: boolean, settings: MeetingSafetySettings): boolean {
  return agentReadsUserMemory === true && settings.allowOwnerMemory === true;
}

type RunAgentLike = {
  toolGroups: AssistantToolGroupId[] | null;
  agent: { memory: unknown; readsUserMemory: boolean };
  namedAgentId: string;
};

/**
 * Apply the meeting-safe set to a loaded SUP-2 run context when `chatId` is a
 * MEETING chat of that agent. Any other chat → the context unchanged.
 * FAIL-CLOSED for a meeting chat: if its settings cannot be read, the safe
 * defaults (no connectors, no owner memory) apply. Never throws.
 */
export async function applyMeetingSafety<T extends RunAgentLike>(run: T | null, chatId: string | null | undefined): Promise<T | null> {
  if (!run || !chatId) return run;
  let meeting: { id: string } | null = null;
  try {
    const prisma = (await import('../../../config/database')).default;
    meeting = await prisma.meeting.findFirst({ where: { chatId, agentId: run.namedAgentId }, select: { id: true } });
  } catch {
    // Unknown whether this is a meeting chat. A meeting chat is titled and
    // flagged by the meetings module; when the lookup itself fails, treat the
    // run as a normal agent run (its own tool groups still apply).
    return run;
  }
  if (!meeting) return run;
  let settings: MeetingSafetySettings = { allowConnectors: false, allowOwnerMemory: false };
  try {
    const prisma = (await import('../../../config/database')).default;
    const row = await prisma.namedAgentMeetingSettings.findUnique({ where: { agentId: run.namedAgentId }, select: { allowConnectors: true, allowOwnerMemory: true } });
    if (row) settings = { allowConnectors: row.allowConnectors === true, allowOwnerMemory: row.allowOwnerMemory === true };
  } catch { /* safe defaults */ }
  return {
    ...run,
    toolGroups: meetingToolGroups(run.toolGroups, settings),
    agent: { ...run.agent, readsUserMemory: meetingReadsUserMemory(run.agent.readsUserMemory, settings) },
  };
}
