/**
 * digby-mcp — self-operation tools (lane F2, 2026-11-22). Owner: "anything
 * else digby needs that is missing for digby to run itself … it needs api as
 * well for digby mcp".
 *
 * Every tool is a 1:1 pass-through onto ONE platform REST route
 * (docs/DIGBY_PLATFORM_API.md; backend platform.routes.ts +
 * platform-account.routes.ts) with the caller's credential forwarded verbatim —
 * this file holds no token, no scope list and no permission logic. Each
 * description names the scope the route requires, so a client that gets a 403
 * insufficient_scope knows what to re-mint (Account → Developer).
 *
 * What is deliberately NOT here mirrors what the platform keeps off this MCP
 * surface (docs/DIGBY_SELF_OPERATION_AUDIT.md): memory writes, loosening /
 * deleting an approval rule, skill writes (MCP keeps skills read-only; REST
 * POST/PATCH /skills accepts account:write under scanSkill governance), note
 * delete, shared-chat invites, regenerate / edit of a human turn, autonomy
 * grants, token management, and every secret (saved logins, push keys,
 * credentials).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { request, path } from './platform.js';
import { uuid, uuidOrPrefix, ok, guard } from './result.js';

const count = (data: any, key: string): number => (Array.isArray(data?.[key]) ? data[key].length : 0);

export function registerSelfOperationTools(server: McpServer, authorization: string): void {
  const get = (p: string, params?: Record<string, unknown>) => request(authorization, 'get', p, params ? { params } : {});
  const post = (p: string, body: Record<string, unknown>) => request(authorization, 'post', p, { body });
  const patch = (p: string, body: Record<string, unknown>) => request(authorization, 'patch', p, { body });
  const del = (p: string) => request(authorization, 'delete', p);

  // ── Account (account:read) ─────────────────────────────────────────────────

  server.tool(
    'get_account_overview',
    "What is set up for the user: integrations, Telegram, paired devices, credential NAMES, schedules, projects, memory / canvas / note counts, saved /commands, skills, approval rules, browser push, inbound channels, deep-research quota. Names and counts only — never a secret. Scope: account:read.",
    {},
    guard(async () => ok('Account overview.', await get('/account'))),
  );

  server.tool(
    'get_instance_setup',
    'What THIS Digby instance has configured (per-feature booleans; an admin also sees the missing env NAMES, how-to hints, seat / Docker probes and the telemetry export status). Never a value. Scope: account:read.',
    {},
    guard(async () => ok('Instance setup.', await get('/setup'))),
  );

  server.tool(
    'list_memory',
    "The user's durable memory facts (read-only — memory is written only from a live user turn inside Digby). Scope: account:read.",
    {},
    guard(async () => {
      const data = await get('/memory');
      return ok(`${typeof data?.count === 'number' ? data.count : 0} memory fact(s).`, data);
    }),
  );

  server.tool(
    'list_saved_prompts',
    "The user's saved prompts — the /commands their composer offers. Scope: account:read.",
    {},
    guard(async () => {
      const data = await get('/prompts');
      return ok(`${count(data, 'prompts')} saved prompt(s).`, data);
    }),
  );

  server.tool(
    'get_saved_prompt',
    'One saved prompt (name, /command, full body). Scope: account:read.',
    { promptId: uuid('prompt') },
    guard(async ({ promptId }) => ok(`Saved prompt ${promptId}.`, await get(path`/prompts/${promptId}`))),
  );

  server.tool(
    'list_skills',
    "The user's own skills, the built-in skill library and the count of skill suggestions awaiting their review. Read-only in MCP (the platform REST API also exposes scanSkill-governed POST/PATCH /skills under account:write). Scope: account:read.",
    {},
    guard(async () => {
      const data = await get('/skills');
      return ok(`${count(data, 'skills')} skill(s) of the user's own.`, data);
    }),
  );

  server.tool(
    'get_skill',
    "One of the user's skills with its full instructions and its last safety-scan summary. Scope: account:read.",
    { skillId: uuid('skill') },
    guard(async ({ skillId }) => ok(`Skill ${skillId}.`, await get(path`/skills/${skillId}`))),
  );

  server.tool(
    'list_approval_rules',
    "The user's approval rules (what Digby must ask about or hand off) and every action category with its built-in behaviour. Scope: account:read.",
    {},
    guard(async () => {
      const data = await get('/approval-rules');
      return ok(`${count(data, 'rules')} approval rule(s).`, data);
    }),
  );

  server.tool(
    'list_connectors',
    'The connector catalogue for this user: every app Digby can reach (built-in integrations, remote MCP templates, automation bridges) with its status — connected, available, needs an admin, or no connector. Connecting happens in the Digby app (credentials never pass through here). Scope: account:read.',
    {},
    guard(async () => ok('Connector catalogue.', await get('/connectors'))),
  );

  // ── Account (account:write) ────────────────────────────────────────────────

  server.tool(
    'create_saved_prompt',
    "Save a prompt as a /command in the user's composer. command = the slug without the slash (lowercase letters, digits, hyphens; ≤32). A /command the user already has is a 409. Scope: account:write.",
    {
      name: z.string().min(1).max(80).describe('Display name (one line).'),
      command: z.string().min(1).max(33).describe('The /command, e.g. "standup" (a leading / is dropped).'),
      body: z.string().min(1).max(20_000).describe('The prompt text, kept exactly as written.'),
    },
    guard(async ({ name, command, body }) => {
      const row = await post('/prompts', { name, command, body });
      return ok(`Saved /${row?.command ?? command} (${row?.id ?? 'id unknown'}).`, row);
    }),
  );

  server.tool(
    'update_saved_prompt',
    'Rename / re-command / rewrite one saved prompt (any subset of name, command, body). Scope: account:write.',
    {
      promptId: uuid('prompt'),
      name: z.string().min(1).max(80).optional(),
      command: z.string().min(1).max(33).optional(),
      body: z.string().min(1).max(20_000).optional(),
    },
    guard(async ({ promptId, name, command, body }) => ok(`Updated saved prompt ${promptId}.`, await patch(path`/prompts/${promptId}`, { name, command, body }))),
  );

  server.tool(
    'delete_saved_prompt',
    'Delete one saved prompt (the /command disappears from the composer). Confirm with the user first. Scope: account:write.',
    { promptId: uuid('prompt') },
    guard(async ({ promptId }) => ok(`Deleted saved prompt ${promptId}.`, await del(path`/prompts/${promptId}`))),
  );

  server.tool(
    'add_approval_rule',
    "Make Digby MORE careful: add an approval rule that asks first ('ask') or hands the action to the user ('handoff'). TIGHTEN ONLY — there is no 'allow' and no edit / delete here; the user loosens or removes a rule in Account → Approvals. scope 'category' (match: email_send, messages, public_post, calendar, documents, tasks, agent_messages, schedules, coding_work, saved_logins, mcp_write, plugin_tools, public_share, account_security, delete, payments), 'tool' (a tool name) or 'custom' (one plain-language line). Scope: account:write.",
    {
      scope: z.enum(['category', 'tool', 'custom']),
      match: z.string().min(1).max(500).describe('The category id, the tool name, or the custom rule text (one line).'),
      decision: z.enum(['ask', 'handoff']),
      note: z.string().max(280).optional().describe('Optional note shown to the user.'),
    },
    guard(async ({ scope, match, decision, note }) => {
      const rule = await post('/approval-rules', { scope, match, decision, note });
      return ok(`Added approval rule ${rule?.id ?? ''} (${decision}).`, rule);
    }),
  );

  // ── Notes (notes:read / notes:write) ───────────────────────────────────────

  server.tool(
    'list_notes',
    "The user's notes (newest and pinned first) with folders and tags; search with q. Scope: notes:read.",
    {
      q: z.string().max(200).optional().describe('Search titles and bodies.'),
      folder: z.string().max(80).optional(),
      tag: z.string().max(40).optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional().describe('true = the archived notes instead of the live ones.'),
      limit: z.number().int().positive().max(100).optional(),
    },
    guard(async (args) => {
      const data = await get('/notes', args);
      return ok(`${count(data, 'notes')} note(s).`, data);
    }),
  );

  server.tool(
    'get_note',
    'One note with its markdown body, version and the chats it is attached to. Scope: notes:read.',
    { noteId: uuid('note') },
    guard(async ({ noteId }) => ok(`Note ${noteId}.`, await get(path`/notes/${noteId}`))),
  );

  server.tool(
    'create_note',
    "Create a note in the user's Notes (it is marked as written by Digby when this credential is an agent token). Scope: notes:write.",
    {
      title: z.string().max(200).optional(),
      body: z.string().max(100_000).optional().describe('Markdown.'),
      folder: z.string().max(80).nullable().optional(),
      tags: z.array(z.string().max(40)).max(12).optional(),
      pinned: z.boolean().optional(),
    },
    guard(async (args) => {
      const note = await post('/notes', args);
      return ok(`Created note ${note?.id ?? ''} "${note?.title ?? ''}".`, note);
    }),
  );

  server.tool(
    'update_note',
    "Edit a note (title / body — pass expectedVersion to refuse a stale write with a 409 carrying the current note), or change its folder, tags, pin, or archive it (archived:true). An agent token's content edit can be undone by the user on the Notes page. There is no delete. Scope: notes:write.",
    {
      noteId: uuid('note'),
      title: z.string().max(200).optional(),
      body: z.string().max(100_000).optional(),
      folder: z.string().max(80).nullable().optional(),
      tags: z.array(z.string().max(40)).max(12).optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      expectedVersion: z.number().int().positive().optional(),
    },
    guard(async ({ noteId, ...body }) => {
      const note = await patch(path`/notes/${noteId}`, body);
      return ok(`Updated note ${noteId}${typeof note?.version === 'number' ? ` (now version ${note.version})` : ''}.`, note);
    }),
  );

  // ── Chats: transcript, receipts, export, people, branch, import ───────────

  server.tool(
    'get_chat_messages',
    "Read a chat's transcript, newest page first (messages within a page are chronological); pass the previous page's nextBefore as before to page back. Scope: chats:read.",
    {
      chatId: uuid('chat'),
      limit: z.number().int().positive().max(200).optional(),
      before: uuid('message').optional().describe('Cursor: the nextBefore of the previous page.'),
    },
    guard(async ({ chatId, limit, before }) => ok(`Transcript page of chat ${chatId}.`, await get(path`/chats/${chatId}/messages`, { limit, before }))),
  );

  server.tool(
    'get_run_receipts',
    "The tool receipts (evidence rows) of a chat's latest runs — what a run REALLY did (a pushed commit, an opened PR, a sent message). No receipt = not done. Scope: chats:read.",
    {
      chatId: uuid('chat'),
      runId: z.string().max(60).optional().describe('One run id (uuid) or chat-turn id (chat-<uuid>).'),
      limit: z.number().int().positive().max(50).optional(),
    },
    guard(async ({ chatId, runId, limit }) => ok(`Receipts of chat ${chatId}.`, await get(path`/chats/${chatId}/receipts`, { runId, limit }))),
  );

  server.tool(
    'export_chat',
    "Export a chat the user OWNS as Markdown (default) or Digby JSON — the same file the app's Export downloads (a non-admin's export omits the machinery, like their view). Returns {filename, content}. Scope: chats:read.",
    { chatId: uuid('chat'), format: z.enum(['md', 'json']).optional() },
    guard(async ({ chatId, format }) => {
      const data = await get(path`/chats/${chatId}/export`, { format });
      return ok(`Exported chat ${chatId} as ${data?.filename ?? format ?? 'md'} (${data?.messageCount ?? '?'} message(s)).`, data);
    }),
  );

  server.tool(
    'list_chat_people',
    'Who is in a shared conversation — the owner, participants, viewers and pending invites. Inviting or removing people happens in the app (it changes another person\'s access). Scope: chats:read.',
    { chatId: uuid('chat') },
    guard(async ({ chatId }) => ok(`People in chat ${chatId}.`, await get(path`/chats/${chatId}/people`))),
  );

  server.tool(
    'branch_chat',
    'Copy a chat the user OWNS, up to and including one message, into a NEW chat they own (the original is untouched). Scope: chats:write.',
    { chatId: uuid('chat'), messageId: uuid('message') },
    guard(async ({ chatId, messageId }) => {
      const r = await post(path`/chats/${chatId}/branch`, { messageId });
      return ok(`Branched chat ${chatId} into ${r?.id ?? 'a new chat'} (${r?.messageCount ?? '?'} message(s)).`, r);
    }),
  );

  server.tool(
    'import_chats',
    "Import chats from export TEXT — a Digby JSON export, a ChatGPT conversations.json or a Claude export — as new chats the user owns. This server's request limit is 10 MB (the platform route itself takes up to 25 MB). Scope: chats:write.",
    { content: z.string().min(1).describe('The export file\'s text.') },
    guard(async ({ content }) => {
      const r = await post('/chats/import', { content });
      return ok(`Imported ${r?.imported ?? 0} chat(s).`, r);
    }),
  );

  server.tool(
    'get_chat_autonomy',
    "A chat's autonomy grant (which consequential tools its runs may use without a card, and its schedule cap); 404 when none. Granting autonomy happens only in the app. Scope: chats:read.",
    { chatId: uuid('chat') },
    guard(async ({ chatId }) => ok(`Autonomy of chat ${chatId}.`, await get(path`/chats/${chatId}/autonomy`))),
  );

  server.tool(
    'list_hooks',
    'The event hooks that wake a chat when another chat finishes, fails or needs attention (filter by source or target chat). Scope: chats:read.',
    { sourceChatId: uuid('source chat').optional(), targetChatId: uuid('target chat').optional() },
    guard(async (args) => {
      const data = await get('/hooks', args);
      return ok(`${count(data, 'hooks')} hook(s).`, data);
    }),
  );

  // ── Schedules (schedules:write) ────────────────────────────────────────────

  server.tool(
    'update_schedule',
    'Pause (enabled:false) / resume (enabled:true) a schedule, or change its prompt or cadence (intervalSec, ≥900). Pausing keeps it resumable; cancel_schedule retires it. Scope: schedules:write.',
    {
      scheduleId: uuidOrPrefix('schedule'),
      enabled: z.boolean().optional(),
      prompt: z.string().min(1).max(100_000).optional(),
      intervalSec: z.number().int().min(900).max(31 * 86_400).optional(),
    },
    guard(async ({ scheduleId, enabled, prompt, intervalSec }) => {
      if (enabled === undefined && prompt === undefined && intervalSec === undefined) {
        throw new Error('Pass enabled, prompt and/or intervalSec.');
      }
      return ok(`Updated schedule ${scheduleId}.`, await patch(path`/schedules/${scheduleId}`, { enabled, prompt, intervalSec }));
    }),
  );

  // ── Folders (folders:write) ────────────────────────────────────────────────

  server.tool(
    'archive_folder',
    'Archive (or restore with archived:false) a folder — the reversible alternative to delete_folder. Scope: folders:write.',
    { folderId: uuid('folder'), archived: z.boolean().optional().describe('Default true. Pass false to restore.') },
    guard(async ({ folderId, archived }) => {
      const folder = await patch(path`/folders/${folderId}`, { archived: archived ?? true });
      return ok(archived === false ? `Restored folder ${folderId}.` : `Archived folder ${folderId}.`, folder);
    }),
  );

  // ── Goals / todos (folders:read / folders:write) ───────────────────────────

  server.tool(
    'list_goals',
    "Goals the fleet supervisor tracks — one folder's, or account-wide across the folders the user owns (tagged with the folder name). Scope: folders:read.",
    {
      projectId: uuid('folder').optional(),
      includeDescendants: z.boolean().optional(),
      status: z.enum(['active', 'blocked', 'done', 'archived']).optional(),
    },
    guard(async ({ projectId, includeDescendants, status }) => {
      const data = await get('/goals', { projectId, status, includeDescendants: includeDescendants === undefined ? undefined : String(includeDescendants) });
      return ok(`${count(data, 'goals')} goal(s).`, data);
    }),
  );

  server.tool(
    'get_goal',
    'One goal with its dependencies, dependents and todos. Scope: folders:read.',
    { goalId: uuid('goal') },
    guard(async ({ goalId }) => ok(`Goal ${goalId}.`, await get(path`/goals/${goalId}`))),
  );

  server.tool(
    'create_goal',
    'Create a goal in a folder (an agent token ranks as a machine: it never overrides an owner-set priority). Scope: folders:write.',
    {
      projectId: uuid('folder'),
      title: z.string().min(1).max(500),
      description: z.string().max(20_000).optional(),
      dependsOnGoalIds: z.array(uuid('goal')).max(50).optional(),
    },
    guard(async (args) => {
      const goal = await post('/goals', args);
      return ok(`Created goal ${goal?.id ?? ''}.`, goal);
    }),
  );

  server.tool(
    'update_goal',
    'Update a goal (title, description, status active|blocked|done|archived, blockedReason). There is no delete — archive instead. Scope: folders:write.',
    {
      goalId: uuid('goal'),
      title: z.string().min(1).max(500).optional(),
      description: z.string().max(20_000).optional(),
      status: z.enum(['active', 'blocked', 'done', 'archived']).optional(),
      blockedReason: z.string().max(2000).optional(),
    },
    guard(async ({ goalId, ...body }) => ok(`Updated goal ${goalId}.`, await patch(path`/goals/${goalId}`, body))),
  );

  server.tool(
    'list_todos',
    "Todos under one goal, one folder, or account-wide (pass at most one of goalId / projectId). Scope: folders:read.",
    { goalId: uuid('goal').optional(), projectId: uuid('folder').optional() },
    guard(async ({ goalId, projectId }) => {
      if (goalId && projectId) throw new Error('Pass at most one of goalId or projectId.');
      const data = await get('/todos', { goalId, projectId });
      return ok(`${count(data, 'todos')} todo(s).`, data);
    }),
  );

  server.tool(
    'get_todo',
    'One todo (uuid or a unique ≥8-character prefix). Scope: folders:read.',
    { todoId: uuidOrPrefix('todo') },
    guard(async ({ todoId }) => ok(`Todo ${todoId}.`, await get(path`/todos/${todoId}`))),
  );

  server.tool(
    'create_todo',
    'Create a todo under a goal, optionally assigned to a chat. Scope: folders:write.',
    {
      goalId: uuid('goal'),
      title: z.string().min(1).max(500),
      assigneeChatId: uuid('assignee chat').optional(),
      dependsOnTodoIds: z.array(uuid('todo')).max(50).optional(),
    },
    guard(async (args) => {
      const todo = await post('/todos', args);
      return ok(`Created todo ${todo?.id ?? ''}.`, todo);
    }),
  );

  server.tool(
    'update_todo',
    'Update a todo (title, status pending|in_progress|blocked|done|dropped, blockedReason, assignee — null unassigns). Scope: folders:write.',
    {
      todoId: uuidOrPrefix('todo'),
      title: z.string().min(1).max(500).optional(),
      status: z.enum(['pending', 'in_progress', 'blocked', 'done', 'dropped']).optional(),
      blockedReason: z.string().max(2000).optional(),
      assigneeChatId: uuid('assignee chat').nullable().optional(),
    },
    guard(async ({ todoId, ...body }) => ok(`Updated todo ${todoId}.`, await patch(path`/todos/${todoId}`, body))),
  );
}

/** The names this module registers — pinned by the digby-mcp tests and listed in docs/DIGBY_MCP.md. */
export const SELF_OPERATION_TOOL_NAMES = [
  'get_account_overview', 'get_instance_setup', 'list_memory', 'list_saved_prompts', 'get_saved_prompt',
  'list_skills', 'get_skill', 'list_approval_rules', 'list_connectors',
  'create_saved_prompt', 'update_saved_prompt', 'delete_saved_prompt', 'add_approval_rule',
  'list_notes', 'get_note', 'create_note', 'update_note',
  'get_chat_messages', 'get_run_receipts', 'export_chat', 'list_chat_people', 'branch_chat', 'import_chats',
  'get_chat_autonomy', 'list_hooks', 'update_schedule', 'archive_folder',
  'list_goals', 'get_goal', 'create_goal', 'update_goal', 'list_todos', 'get_todo', 'create_todo', 'update_todo',
] as const;
