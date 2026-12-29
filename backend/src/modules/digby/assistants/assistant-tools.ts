/**
 * Assistants (CHAT-11) — which TOOL GROUPS an assistant may keep.
 *
 * An assistant can only NARROW the run's tool set. The run assembles its list
 * exactly as it always does (profile, role, guest diet, machine-run rules,
 * kill switches, the user's MCP servers, skills, plugins, approval rules); the
 * assistant's groups are then applied as a FILTER over that list
 * (coding/agent.ts) and again at EXECUTION (executeTool), so a tool the run
 * would not have had can never appear, and a tool the assistant switched off
 * can never run — not even when a model calls it by name.
 *
 * GROUPS. Each tool belongs to at most one narrowable group; a tool in no group
 * is the always-on BASE (documents, delegation, planning, ask_user, the
 * tool-group gateway …), which every assistant keeps so a run can still work.
 * The mapping reuses coding/tool-groups.ts `groupForTool` (total and
 * deterministic) and carves three user-facing slices out of its core: web
 * search, browser/computer use and image/video generation.
 *
 * `null` groups = no narrowing (the default tool set). `[]` = the base only.
 *
 * Pure leaf: imports only the tool-name leaves. coding/agent.ts imports it.
 */

import { groupForTool } from '../coding/tool-groups';
import { PLATFORM_READ_TOOLS, PLATFORM_MUTATING_TOOLS } from '../platform/platform-tool-names';

export type AssistantToolGroupId =
  | 'web'
  | 'browser'
  | 'images'
  | 'code'
  | 'memory'
  | 'platform'
  | 'connector_google'
  | 'connector_github'
  | 'connector_slack'
  | 'connector_asana'
  | 'connector_x'
  | 'connector_xero'
  | 'connector_plaid'
  | 'connector_imessage'
  | 'connector_discord'
  | 'connector_microsoft'
  | 'connector_mcp'
  | 'skills'
  | 'plugins';

export interface AssistantToolGroup {
  id: AssistantToolGroupId;
  label: string;
  description: string;
}

/** The narrowable groups, in the order the builder lists them. */
export const ASSISTANT_TOOL_GROUPS: readonly AssistantToolGroup[] = Object.freeze([
  { id: 'web', label: 'Web search', description: 'Search the web and read pages, PDFs and videos.' },
  { id: 'browser', label: 'Browser and computer use', description: 'Drive a browser, or your paired computer, to do tasks.' },
  { id: 'images', label: 'Images and video', description: 'Generate images and short videos.' },
  // CHAT-10: the chat code interpreter (run_python) is its own slice — an assistant can switch it off.
  { id: 'code', label: 'Code interpreter', description: 'Run Python on your files in a sandbox: data analysis, charts and conversions.' },
  { id: 'memory', label: 'Memory and knowledge base', description: 'Remember and forget facts, add to your knowledge base, canvases, share links and notifications.' },
  { id: 'platform', label: 'Chats, projects and schedules', description: 'Work with your other chats, projects, schedules, goals and to-dos.' },
  { id: 'connector_google', label: 'Google Workspace', description: 'Gmail, Drive, Calendar, Docs, Sheets and Slides (when connected).' },
  { id: 'connector_github', label: 'GitHub', description: 'Code search, issues and pull requests (when connected).' },
  { id: 'connector_slack', label: 'Slack', description: 'Search, read and post (when connected).' },
  { id: 'connector_asana', label: 'Asana', description: 'Tasks and projects (when connected).' },
  { id: 'connector_x', label: 'X', description: 'Search and post (when connected).' },
  { id: 'connector_xero', label: 'Xero', description: 'Contacts and invoices (when connected).' },
  { id: 'connector_plaid', label: 'Banking (Plaid)', description: 'Balances and transactions (when connected).' },
  { id: 'connector_imessage', label: 'iMessage and Apple Calendar', description: 'Through your paired Mac (when connected).' },
  { id: 'connector_discord', label: 'Discord', description: 'Servers, channels and messages (when connected).' },
  { id: 'connector_microsoft', label: 'Microsoft 365', description: 'Outlook mail and calendar, Teams, OneDrive and SharePoint (when connected).' },
  { id: 'connector_mcp', label: 'Your MCP servers', description: 'Tools from MCP servers you added in Integrations.' },
  { id: 'skills', label: 'Skills', description: 'Your SKILL.md skills, loaded when needed.' },
  { id: 'plugins', label: 'Plugins', description: 'Tools from plugins your admin installed.' },
]);

export const ASSISTANT_TOOL_GROUP_IDS: readonly AssistantToolGroupId[] = ASSISTANT_TOOL_GROUPS.map((g) => g.id);

export function isAssistantToolGroupId(x: unknown): x is AssistantToolGroupId {
  return typeof x === 'string' && (ASSISTANT_TOOL_GROUP_IDS as readonly string[]).includes(x);
}

const WEB_TOOLS = new Set(['search_engine', 'scrape_as_markdown', 'scrape_batch', 'web_pipe', 'youtube_pipe', 'fetch_image']);
const BROWSER_TOOLS = new Set(['browser_task', 'computer_task', 'session_browser']);
const IMAGE_TOOLS = new Set(['generate_image', 'generate_video']);
const CODE_TOOLS = new Set(['run_python']);
const PLATFORM_TOOLS = new Set<string>([...(PLATFORM_READ_TOOLS as readonly string[]), ...(PLATFORM_MUTATING_TOOLS as readonly string[])]);

/**
 * The narrowable group a tool belongs to, or null for the always-on base.
 * Pure and total.
 */
export function assistantGroupForTool(name: string | null | undefined): AssistantToolGroupId | null {
  const n = String(name ?? '');
  if (!n) return null;
  if (WEB_TOOLS.has(n)) return 'web';
  if (BROWSER_TOOLS.has(n)) return 'browser';
  if (IMAGE_TOOLS.has(n)) return 'images';
  if (CODE_TOOLS.has(n)) return 'code';
  const g = groupForTool(n);
  switch (g) {
    case 'account':
    case 'memory':
      return 'memory';
    case 'local_files':
      return 'browser';
    case 'platform_reads':
    case 'platform_actions':
    case 'triage':
    case 'supervisor':
      return 'platform';
    case 'connector_google':
    case 'connector_github':
    case 'connector_slack':
    case 'connector_asana':
    case 'connector_x':
    case 'connector_xero':
    case 'connector_plaid':
    case 'connector_imessage':
    case 'connector_discord':
    case 'connector_microsoft':
    case 'connector_mcp':
    case 'skills':
    case 'plugins':
      return g;
    case 'custom_tools':
      return 'connector_mcp';
    case 'core':
    default:
      // The core keeps the fleet-coordination platform tools (chats, schedules,
      // goals …) always on for ordinary chats; an assistant may switch them off.
      return PLATFORM_TOOLS.has(n) ? 'platform' : null;
  }
}

/**
 * The stored groups, normalized: null stays null (no narrowing); anything else
 * becomes the de-duplicated list of KNOWN ids (unknown ids are dropped — they
 * can only ever narrow further, never widen).
 */
export function normalizeAssistantToolGroups(v: unknown): AssistantToolGroupId[] | null {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v)) return [];
  const out: AssistantToolGroupId[] = [];
  for (const x of v) if (isAssistantToolGroupId(x) && !out.includes(x)) out.push(x);
  return out;
}

/**
 * SUP-3 (agents in Slack / Teams): RUN-ONLY narrowing markers — never a stored
 * assistant group (normalizeAssistantToolGroups and the route schemas drop
 * them), added to a run's groups only by named-agents/named-agent-runtime.ts
 * for a CHANNEL-originated run. With CHANNEL_SAFE_MARKER present the
 * always-on BASE is narrowed too, to CHANNEL_SAFE_BASE_TOOLS (planning,
 * research delegation, the gateway, the agent hand-off): a run started from a
 * shared channel reads no owner files, searches no session memory and
 * schedules nothing. Each CHANNEL_SAFE_PLUS marker adds a slice of the base
 * back, only when the owner switched it on for that binding.
 */
export const CHANNEL_SAFE_MARKER = 'channel_safe';
export const CHANNEL_SAFE_PLUS = Object.freeze({
  files: 'channel_safe+files',
  memory: 'channel_safe+memory',
  coding: 'channel_safe+coding',
});
export const CHANNEL_SAFE_BASE_TOOLS: ReadonlySet<string> = new Set([
  'update_plan', 'delegate', 'delegate_parallel', 'delegate_status', 'load_tool_group', 'list_tool_groups', 'load_tools',
  'hand_off_to_agent',
]);
const CHANNEL_SAFE_PLUS_TOOLS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  [CHANNEL_SAFE_PLUS.files]: new Set(['list_files', 'read_document', 'create_document', 'update_document', 'fill_pdf_form']),
  [CHANNEL_SAFE_PLUS.memory]: new Set(['search_memory']),
  [CHANNEL_SAFE_PLUS.coding]: new Set(['schedule_self', 'run_command', 'read_file', 'list_dir', 'glob', 'grep']),
});

/** May a run narrowed to `groups` use this tool? null groups ⇒ always (no narrowing). */
export function assistantAllowsTool(name: string | null | undefined, groups: readonly string[] | null | undefined): boolean {
  if (groups === null || groups === undefined) return true;
  const g = assistantGroupForTool(name);
  if (g !== null) return groups.includes(g);
  if (!groups.includes(CHANNEL_SAFE_MARKER)) return true;
  const n = String(name ?? '');
  if (CHANNEL_SAFE_BASE_TOOLS.has(n)) return true;
  return groups.some((m) => CHANNEL_SAFE_PLUS_TOOLS[m]?.has(n) === true);
}

/**
 * Narrow an assembled tool-schema list (OpenAI function shape) to what the
 * assistant allows. Returns the SAME array when nothing is narrowed. Never adds
 * a schema.
 */
export function narrowToolSchemasForAssistant<T extends { function?: { name?: string } }>(
  tools: readonly T[],
  groups: readonly string[] | null | undefined,
): T[] {
  if (groups === null || groups === undefined) return tools as T[];
  return tools.filter((t) => assistantAllowsTool(t?.function?.name, groups));
}

/** Whether the narrowed run keeps web search (workers inherit `noWebTools` from this). */
export function assistantAllowsWeb(groups: readonly string[] | null | undefined): boolean {
  return groups === null || groups === undefined || groups.includes('web');
}
