/**
 * CHAT-14 — the SHARED-SAFE tool set for a run started by someone other than
 * the chat's owner.
 *
 * A participant's message starts a run that executes AS THE OWNER (the chat,
 * its history and its approvals are the owner's), so everything the run can
 * reach is the owner's. The rule is therefore an ALLOWLIST, not a deny list:
 * a tool added to the registry tomorrow is refused on participant turns until
 * someone decides it is safe here.
 *
 *   shared-safe (the default):
 *     - web search and page / PDF / video reading (the `web` group names);
 *     - the files attached IN THIS CHAT (list_chat_files / read_chat_file —
 *       chat-file-tools.ts, scoped to the chat, never the owner's Files page or
 *       knowledge base);
 *     - planning (update_plan) and the model itself;
 *     - search_work_files (AGT-8) — the PARTICIPANT's own org work files, read
 *       with the participant's source permissions, never the owner's.
 *   NOT included, ever, on a participant turn: the owner's memory (read or
 *   write), knowledge base and Files page, chats / projects / schedules,
 *   coding and workspace tools, browser and computer use, image generation,
 *   delegation, skills and plugins.
 *
 *   widened (the owner's explicit, warned per-chat toggle): the shared-safe set
 *   PLUS the owner's connected apps (Google, Microsoft 365, Slack, GitHub …,
 *   and the owner's own MCP servers). Every write those apps can make still
 *   goes through the owner's approval rules, and a participant's message can
 *   never confirm one (the run carries no user-turn anchor — shared-turn.ts).
 *
 * Enforced twice in coding/agent.ts, exactly like an assistant's narrowing:
 * the schema list is filtered (the model never sees the rest) and executeTool
 * refuses a by-name call outside the policy. Workers inherit it.
 *
 * Pure leaf: imports only the tool-group leaf.
 */

import { assistantGroupForTool, type AssistantToolGroupId } from '../assistants/assistant-tools';
import { isUserCustomToolName } from '../custom-tools/custom-tool-names';

/** The chat-scoped file tools a shared run gets instead of the owner's document tools. */
export const CHAT_FILE_TOOL_NAMES = ['list_chat_files', 'read_chat_file'] as const;

/** Web search and reading — the CHAT-11 `web` group, by name. */
export const SHARED_WEB_TOOL_NAMES = ['search_engine', 'scrape_as_markdown', 'scrape_batch', 'web_pipe', 'youtube_pipe', 'fetch_image'] as const;

/** Every tool name a participant turn may use by default. */
export const SHARED_SAFE_TOOL_NAMES: readonly string[] = Object.freeze([
  ...SHARED_WEB_TOOL_NAMES,
  ...CHAT_FILE_TOOL_NAMES,
  'update_plan',
  // AGT-8: the PARTICIPANT's own synced org work files — searched with the
  // participant's source permissions (never the owner's), org sources only
  // (work-sync/work-files-tool.ts resolveRequester). Nothing of the owner's.
  'search_work_files',
]);

/** The owner's connected apps — what the widen toggle adds (by assistant group). */
export const OWNER_CONNECTOR_GROUPS: readonly AssistantToolGroupId[] = Object.freeze([
  'connector_google',
  'connector_microsoft',
  'connector_slack',
  'connector_github',
  'connector_asana',
  'connector_x',
  'connector_xero',
  'connector_plaid',
  'connector_imessage',
  'connector_discord',
  'connector_mcp',
]);

/** A participant turn's tool policy (serializable — it rides the run input and the tool context). */
export interface SharedToolPolicy {
  /** Tool names allowed by name. */
  names: readonly string[];
  /** Assistant tool groups allowed wholesale (empty unless widened). */
  groups: readonly string[];
  /** True when the owner widened the chat to their connected apps. */
  widened: boolean;
}

/** The policy for a participant turn. */
export function sharedToolPolicyFor(widened: boolean): SharedToolPolicy {
  return {
    names: SHARED_SAFE_TOOL_NAMES,
    groups: widened ? OWNER_CONNECTOR_GROUPS : [],
    widened,
  };
}

/** May a run under `policy` use this tool? No policy ⇒ yes (not a shared participant turn). */
export function sharedPolicyAllowsTool(name: string | null | undefined, policy: SharedToolPolicy | null | undefined): boolean {
  if (!policy) return true;
  const n = String(name ?? '');
  if (!n) return false;
  if (isUserCustomToolName(n)) return false;
  if (policy.names.includes(n)) return true;
  const g = assistantGroupForTool(n);
  return g !== null && policy.groups.includes(g);
}

/**
 * Does the policy keep a whole tool group (used to skip LOADING the owner's MCP
 * servers, skills and plugins on a run that could never call them)?
 */
export function sharedPolicyKeepsGroup(policy: SharedToolPolicy | null | undefined, group: string): boolean {
  if (!policy) return true;
  return policy.groups.includes(group);
}

/** The refusal a by-name call outside the policy gets (model-facing). */
export function sharedToolRefusal(name: string, policy: SharedToolPolicy): string {
  return policy.widened
    ? `Tool "${name}" is not available in this shared conversation: a message from someone other than the chat's owner can use web search, the files attached in this chat and the owner's connected apps — nothing else. Answer with those, or say that only the owner can do this.`
    : `Tool "${name}" is not available in this shared conversation: a message from someone other than the chat's owner can only use web search and the files attached in this chat. Answer with those, or say that only the owner can do this.`;
}
