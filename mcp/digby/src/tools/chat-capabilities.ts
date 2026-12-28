/**
 * digby-mcp — chat capabilities (lane F3, 2026-11-22). Owner: "everything is a
 * chat" + "it needs api as well for digby mcp".
 *
 * A chat can carry a template, let other people reach it (Slack / Teams
 * channels, meetings), watch the inbox & calendar, be shared with a team, and
 * have its background work paused. Four 1:1 pass-throughs onto the platform
 * routes (docs/DIGBY_PLATFORM_API.md § Chat capabilities) with the caller's
 * credential forwarded verbatim — no token, scope list or permission logic
 * here. The platform refuses an agent token the changes that let OTHER people
 * in (reach.connect, team.publish, template.share, meeting.join): those need
 * the owner, in the Digby app — the tool says so instead of pretending.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { request, path } from './platform.js';
import { uuid, ok, guard } from './result.js';

/** The change kinds (mirrors backend chat-capabilities.types.ts CHAT_CAPABILITY_KINDS). */
export const CHAT_CAPABILITY_KINDS = [
  'template.save', 'template.share', 'reach.connect', 'reach.disconnect', 'inbox_watch.enable', 'inbox_watch.disable',
  'team.publish', 'team.unpublish', 'background.pause', 'background.resume', 'identity.rename', 'meeting.join',
] as const;

/** The kinds the platform reserves for the owner's own session (an agent token gets 403 owner_session_required). */
export const OWNER_SESSION_KINDS: readonly string[] = ['reach.connect', 'team.publish', 'template.share', 'meeting.join'];

export function registerChatCapabilityTools(server: McpServer, authorization: string): void {
  const get = (p: string) => request(authorization, 'get', p);
  const post = (p: string, body: Record<string, unknown>) => request(authorization, 'post', p, { body });

  server.tool(
    'get_chat_capabilities',
    "What a chat can do and what is on: template (saved / started from), who can reach it (Slack, Teams, meetings; email / iMessage are account-wide), inbox & calendar watching, team sharing, background work (active / paused + schedules). Only what the user's Digby has set up reads available. Owner's own chats only. Scope: chats:read.",
    { chatId: uuid('chat') },
    guard(async ({ chatId }) => ok(`Capabilities of chat ${chatId}.`, await get(path`/chats/${chatId}/capabilities`))),
  );

  server.tool(
    'set_chat_capability',
    "Change ONE setting of a chat: kind template.save | template.share | reach.connect | reach.disconnect | inbox_watch.enable | inbox_watch.disable | team.publish | team.unpublish | background.pause | background.resume | identity.rename | meeting.join, plus that kind's fields. Turning off / pausing always works. Letting OTHER people in (reach.connect, team.publish, template.share, meeting.join) needs the owner in the Digby app — an agent token gets 403 owner_session_required. Answers the chat's capabilities after the change. Scope: chats:write.",
    {
      chatId: uuid('chat'),
      kind: z.enum(CHAT_CAPABILITY_KINDS),
      name: z.string().max(80).optional().describe('template.save: the template name (default: the chat title); identity.rename: the name others see.'),
      description: z.string().max(280).optional().describe('template.save: what it is for (one line).'),
      starters: z.array(z.string().max(200)).max(4).optional().describe('template.save: up to 4 starter prompts.'),
      templateId: uuid('template').optional().describe('template.share: default the template saved from this chat.'),
      email: z.string().max(320).optional().describe('template.share: a person to share it with.'),
      gallery: z.boolean().optional().describe('template.share: add it to the workspace gallery.'),
      organizationId: uuid('team').optional().describe('team.publish (required) / template.share gallery: the team id from get_chat_capabilities team.targets.'),
      everyone: z.boolean().optional().describe('team.publish: everyone in the team can use it (default true).'),
      provider: z.enum(['slack', 'teams', 'meetings', 'email', 'imessage']).optional().describe('reach.connect / reach.disconnect: slack, teams or meetings.'),
      workspaceId: z.string().max(200).optional().describe('reach.connect slack / teams: the Slack workspace id (T…) or Microsoft tenant id.'),
      channelId: z.string().max(300).optional().describe('reach.connect slack / teams: the channel id (Slack C…, or the Teams channel link).'),
      channelName: z.string().max(80).optional(),
      mode: z.enum(['mentions', 'watch']).optional().describe('reach.connect: answer when mentioned (default) or watch the channel.'),
      bindingId: z.string().max(64).optional().describe('reach.disconnect: one connection (default: all of that provider).'),
      sources: z.object({ mail: z.boolean().optional(), calendar: z.boolean().optional(), documents: z.boolean().optional() }).optional()
        .describe('inbox_watch.enable: which sources (default: connected mail + calendar).'),
      url: z.string().max(2048).optional().describe('meeting.join: the Google Meet, Zoom or Microsoft Teams join link.'),
      title: z.string().max(200).optional().describe('meeting.join: a title for the meeting notes.'),
    },
    guard(async ({ chatId, ...change }) => {
      const data = await post(path`/chats/${chatId}/capabilities`, change);
      return ok(`Changed chat ${chatId}: ${change.kind}.`, data);
    }),
  );

  server.tool(
    'list_templates',
    'Templates the user can start a new chat from: their own, shared with them, the workspace gallery, and chats teammates shared with their team. Scope: chats:read.',
    {},
    guard(async () => {
      const data = await get('/templates');
      const n = ['mine', 'shared', 'gallery', 'team'].reduce((a, k) => a + (Array.isArray(data?.[k]) ? data[k].length : 0), 0);
      return ok(`${n} template(s).`, data);
    }),
  );

  server.tool(
    'start_chat_from_template',
    "Start a new chat from a template (its instructions, starter prompts, files and tool limits ride every turn) — or, for a chat a teammate shared with the user's team, open the user's own conversation with it. Returns the chatId. Scope: chats:write.",
    { templateId: uuid('template') },
    guard(async ({ templateId }) => {
      const data = await post(path`/chats/from-template/${templateId}`, {});
      return ok(`Started chat ${data?.chatId ?? ''}.`, data);
    }),
  );
}

/** The names this module registers — pinned by the digby-mcp tests and listed in docs/DIGBY_MCP.md. */
export const CHAT_CAPABILITY_TOOL_NAMES = ['get_chat_capabilities', 'set_chat_capability', 'list_templates', 'start_chat_from_template'] as const;
