/**
 * Chat capabilities — the ONE shape of a change ({ kind, … }). Lane F3
 * (2026-11-22) moved it out of chat-capabilities.routes.ts so the app route,
 * the platform API route and the in-loop `set_chat_capability` tool all
 * validate the SAME body (no second schema to drift). Light leaf: zod and the
 * limit leaves only — never express, auth or prisma (the in-loop tool loads it
 * inside the agent loop's import graph).
 */

import { z } from 'zod';
import { uuidString } from '../../../utils/zod-uuid';
import { ASSISTANT_LIMITS } from '../assistants/assistant-limits';
import { NAMED_AGENT_LIMITS } from '../named-agents/named-agent-limits';
import { CHANNEL_LIMITS } from '../channel-agents/channel-binding';
import { MEETING_LIMITS } from '../meetings/meeting-limits';
import { parseMeetingUrl } from '../meetings/meeting-shared';
import { CHAT_CAPABILITY_KINDS, REACH_PROVIDERS } from './chat-capabilities.types';

// A NUL character cannot be stored in a Postgres TEXT column (it would surface as a 500).
const NO_NUL = (s: string) => !s.includes('\u0000');

const oneLine = (max: number, what: string) => z
  .string()
  .trim()
  .max(max, `${what} must be at most ${max} characters`)
  .refine((s) => !/[\r\n]/.test(s), `${what} must be a single line`)
  .refine(NO_NUL, `${what} contains an invalid character`);

/** One change to a chat's capabilities (POST /chats/:id/capabilities, its platform twin, set_chat_capability). */
export const chatCapabilityChangeBody = z.object({
  kind: z.enum(CHAT_CAPABILITY_KINDS as unknown as [string, ...string[]], 'Unknown change'),
  // template.save / identity.rename
  name: oneLine(Math.min(ASSISTANT_LIMITS.nameMax, NAMED_AGENT_LIMITS.nameMax), 'Name').optional(),
  description: oneLine(ASSISTANT_LIMITS.descriptionMax, 'Description').optional(),
  emoji: z.string().trim().max(ASSISTANT_LIMITS.emojiMax, 'Use a single emoji').refine((s) => !/[\r\n\u0000]/.test(s), 'Use a single emoji').transform((s) => s || null).nullable().optional(),
  starters: z.array(oneLine(ASSISTANT_LIMITS.starterMax, 'A starter prompt')).max(ASSISTANT_LIMITS.startersMax, `Up to ${ASSISTANT_LIMITS.startersMax} starter prompts`).optional(),
  // template.share
  templateId: uuidString('Invalid template ID').optional(),
  email: z.string().trim().max(320).pipe(z.email('Enter a valid email')).optional(),
  groupId: uuidString('Invalid group id').optional(),
  gallery: z.boolean().optional(),
  // template.share (gallery) / team.publish
  organizationId: uuidString('Invalid team id').optional(),
  // reach.connect / reach.disconnect (the channel ids are validated by the channel service itself)
  provider: z.enum(REACH_PROVIDERS as unknown as [string, ...string[]], 'Unknown place').optional(),
  workspaceId: oneLine(200, 'Workspace').optional(),
  channelId: oneLine(300, 'Channel').optional(),
  channelName: oneLine(CHANNEL_LIMITS.channelNameMax, 'Channel name').nullable().optional(),
  mode: z.enum(['mentions', 'watch'], 'Choose mentions or watch').optional(),
  autoJoin: z.boolean().optional(),
  bindingId: oneLine(64, 'Connection').optional(),
  // inbox_watch.enable
  sources: z.object({ mail: z.boolean().optional(), calendar: z.boolean().optional(), documents: z.boolean().optional() }).optional(),
  // team.publish
  everyone: z.boolean().optional(),
  // meeting.join (lane F3): the join link (Google Meet, Zoom or Microsoft Teams) and an optional title
  url: z.string().trim().min(1, 'Paste the meeting link').max(MEETING_LIMITS.urlMax, 'That link is too long')
    .refine((s) => !!parseMeetingUrl(s), 'Paste a Google Meet, Zoom or Microsoft Teams join link').optional(),
  title: oneLine(MEETING_LIMITS.titleMax, 'Title').optional(),
});
