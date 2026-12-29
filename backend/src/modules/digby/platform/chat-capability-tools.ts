/**
 * Chat capabilities, operated from inside a chat (lane F3 — owner: "make sure
 * digby suggests it when applicable" and "anything else digby needs that is
 * missing for digby to run itself").
 *
 *   get_chat_capabilities {chatId?}           READ, never gated: what a chat can
 *                                             do, what is on, what this Digby
 *                                             offers (chat-capabilities service).
 *   set_chat_capability {chatId?, change}     one change, delegated to the same
 *                                             service the Settings tab uses.
 *
 * Both are ACCOUNT tools (platform/account-tools.ts dispatches here; they ride
 * the "account" tool group — NOT trim-pinned).
 *
 * THE GATE, by what the change does (chat-capabilities.types.ts
 * chatCapabilityDirection — production's rules, nothing new):
 *   off       reach.disconnect, inbox_watch.disable, team.unpublish,
 *             background.pause — every run may (a scheduled / automatic one
 *             included): turning things off always works.
 *   on        template.save, inbox_watch.enable, background.resume,
 *             identity.rename — the owner's LIVE turn only (no userTurnAt, or an
 *             executor-classified machine trigger, is refused — the
 *             save_prompt rule); on such a turn it is REQUESTED WORK and runs at
 *             once, audited (Activity account_tool.set_chat_capability).
 *   external  reach.connect, team.publish, template.share, meeting.join — other
 *             people gain a way in (or meet the chat in a meeting): CONSEQUENTIAL + NEVER-AUTONOMOUS in platform-tools.ts (the
 *             create_share_link class): the first call stages a confirmation
 *             card (stageChatCapabilityCard here checks for a doomed action
 *             first), no autonomy grant / Auto-mode waiver / parent→child path
 *             can skip it, and only the owner's confirm executes it.
 * Owner-only, Digby Kids, guests, supervisor chats, coding sessions, ghost and
 * shared chats: the chat-capabilities service refuses exactly as the Settings
 * tab does (owner-only reads as "not found"); a kid is refused here first,
 * fail-closed.
 *
 * WORDS: results and refusals are in chat words (chat-words.ts) — the model is
 * told to say "chat" and "template", never "agent" / "assistant".
 *
 * IMPORT DISCIPLINE (account-tools.ts header): statically this module pulls
 * only type-only imports and the pure types leaf; the service, prisma and the
 * validation schema load by dynamic import inside the handlers.
 */

import type { ToolContext } from '../coding/tools';
import { CHAT_CAPABILITY_KINDS, REACH_PROVIDERS, chatCapabilityDirection, type ChatCapabilityDirection } from '../chat-capabilities/chat-capabilities.types';

export const CHAT_CAPABILITY_TOOL_NAMES = ['get_chat_capabilities', 'set_chat_capability'] as const;

const CONFIRMATION_ID_PARAM = {
  type: 'string',
  description: 'Omit on the first call. If it returned needsConfirmation, re-call with just this confirmationId after the user confirms in a NEW message.',
};

export const CHAT_CAPABILITY_TOOL_SCHEMA = [
  {
    type: 'function' as const,
    function: {
      name: 'get_chat_capabilities',
      description: "What a chat can do and what is on (default: THIS chat): template (saved / started from), reach (slack, teams, meetings, email, imessage — available + enabled), inboxWatch, team, background (active / paused + schedules), followUps (suppressed + the account default and per-chat override for the question chips under replies), the name others see. Only what THIS Digby has set up reads available. WHEN: before offering or changing a chat setting, or \"what can this chat do\". Read-only, never gated; owner's own chats only.",
      parameters: {
        type: 'object',
        properties: { chatId: { type: 'string', description: 'Default: the current chat.' } },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'set_chat_capability',
      description: "Change ONE setting of a chat (default: THIS chat). Off / pause (reach.disconnect, inbox_watch.disable, team.unpublish, background.pause) works on any run. On (template.save, inbox_watch.enable, background.resume, identity.rename) needs the user's own turn and runs at once. Letting OTHER people in (reach.connect, team.publish, template.share, meeting.join — send it to a meeting by link) stages a confirm card — say it is NOT done until they confirm. Read get_chat_capabilities first; never turn on what is unavailable. Say \"chat\" / \"template\", never agent / assistant.",
      parameters: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'Default: the current chat.' },
          change: {
            type: 'object',
            description: 'The change: kind plus the fields that kind uses.',
            properties: {
              kind: { type: 'string', enum: [...CHAT_CAPABILITY_KINDS] },
              name: { type: 'string', description: 'template.save: the template name (default: the chat title). identity.rename: the name others see.' },
              description: { type: 'string', description: 'template.save: what it is for (one line).' },
              starters: { type: 'array', items: { type: 'string' }, description: 'template.save: up to 4 starter prompts.' },
              templateId: { type: 'string', description: 'template.share: default the template saved from this chat.' },
              email: { type: 'string', description: 'template.share: a person to share it with.' },
              gallery: { type: 'boolean', description: 'template.share: add it to the workspace gallery.' },
              organizationId: { type: 'string', description: 'team.publish (required) / template.share gallery: the team id from get_chat_capabilities team.targets.' },
              everyone: { type: 'boolean', description: 'team.publish: everyone in the team can use it (default true).' },
              provider: { type: 'string', enum: [...REACH_PROVIDERS], description: 'reach.connect / reach.disconnect: slack, teams or meetings (email / imessage are set up once in Account → Integrations).' },
              workspaceId: { type: 'string', description: 'reach.connect slack / teams: the Slack workspace id (T…) or Microsoft tenant id.' },
              channelId: { type: 'string', description: 'reach.connect slack / teams: the channel id (Slack C…, or the Teams channel link).' },
              channelName: { type: 'string', description: 'reach.connect: a display name for the channel.' },
              mode: { type: 'string', enum: ['mentions', 'watch'], description: 'reach.connect: answer when mentioned (default) or watch the channel.' },
              autoJoin: { type: 'boolean', description: 'reach.connect meetings: automatically join upcoming calendar events that have a Meet, Zoom or Teams link (off by default).' },
              bindingId: { type: 'string', description: 'reach.disconnect: one connection (default: all of that provider).' },
              sources: {
                type: 'object',
                description: 'inbox_watch.enable: which sources (default: connected mail + calendar).',
                properties: { mail: { type: 'boolean' }, calendar: { type: 'boolean' }, documents: { type: 'boolean' } },
              },
              url: { type: 'string', description: 'meeting.join: the Google Meet, Zoom or Microsoft Teams join link the user gave.' },
              title: { type: 'string', description: 'meeting.join: a title for the meeting notes (optional).' },
            },
            required: ['kind'],
          },
          confirmationId: CONFIRMATION_ID_PARAM,
        },
        required: ['change'],
      },
    },
  },
];

// ── Small helpers (no static heavy imports) ───────────────────────────────────

const j = (obj: unknown) => JSON.stringify(obj, null, 1);
const refuse = (tool: string, reason: string, message: string, extra: Record<string, unknown> = {}) =>
  j({ ok: false, tool, reason, message, ...extra });

function isAnonymous(ctx: ToolContext): boolean {
  return !ctx.userId || ctx.userId === 'anonymous';
}

/** The owner's own live turn (the work-tools predicate: an anchor AND not an executor-classified machine trigger). */
export function isOwnerLiveTurn(ctx: Pick<ToolContext, 'userTurnAt' | 'machineTriggered'>): boolean {
  return !!ctx.userTurnAt && ctx.machineTriggered !== true;
}

function targetChatId(ctx: ToolContext, args: any): string {
  const explicit = typeof args?.chatId === 'string' ? args.chatId.trim() : '';
  return explicit || ctx.sessionId;
}

/** The change the call carries (a JSON-string `change` — some models stringify objects — is parsed). */
function changeOf(args: any): any {
  let c = args?.change;
  if (typeof c === 'string') { try { c = JSON.parse(c); } catch { c = null; } }
  return c && typeof c === 'object' ? c : null;
}

/** The change's direction for the gate (pure; no change / an unknown kind is 'external' — the strictest). */
export function chatCapabilityCallDirection(args: any): ChatCapabilityDirection {
  return chatCapabilityDirection(changeOf(args)?.kind);
}

/** True when this call must stage the owner's confirmation card (it lets other people in). */
export function chatCapabilityNeedsCard(args: any): boolean {
  return chatCapabilityCallDirection(args) === 'external';
}

async function db() {
  return (await import('../../../config/database')).default as any;
}

async function log(level: 'info' | 'warn', msg: string): Promise<void> {
  try {
    const logger = (await import('../../../utils/logger')).default;
    logger[level](msg);
  } catch { /* never let logging fail a tool */ }
}

/** The run's account as a capability viewer — FAIL-CLOSED: unreadable or a Digby Kids account ⇒ null. */
async function viewerFor(userId: string): Promise<{ id: string; role: string | null; email: string | null; isChild: boolean } | null> {
  try {
    const row = await (await db()).user.findUnique({ where: { id: userId }, select: { id: true, role: true, email: true, isChild: true } });
    if (!row || row.isChild === true) return null;
    return { id: row.id, role: row.role ?? null, email: row.email ?? null, isChild: false };
  } catch {
    return null;
  }
}

/** Validate the change with the ONE schema the routes use; a message in plain words on failure. */
async function parseChange(raw: unknown): Promise<{ ok: true; change: any } | { ok: false; message: string }> {
  const { chatCapabilityChangeBody } = await import('../chat-capabilities/chat-capabilities.validation');
  const parsed = chatCapabilityChangeBody.safeParse(raw ?? {});
  if (parsed.success) return { ok: true, change: parsed.data };
  const first = parsed.error.issues[0];
  return { ok: false, message: `${first?.path?.length ? `${first.path.join('.')}: ` : ''}${first?.message ?? 'invalid change'}` };
}

/** A delegated refusal (AppError < 500) as a structured, chat-worded result; anything else re-throws. */
async function refusalOf(tool: string, err: any): Promise<string> {
  if (typeof err?.statusCode === 'number' && err.statusCode < 500) {
    const { chatWords } = await import('../chat-capabilities/chat-words');
    const reason = err.statusCode === 404 ? 'not_found' : err.statusCode === 403 ? 'forbidden' : err.statusCode === 409 ? 'not_available' : 'invalid_change';
    const message = err.statusCode === 404 && /chat not found/i.test(String(err.message))
      ? 'Chat not found among the chats you own — copy the exact id from list_chats (omit chatId for THIS chat).'
      : chatWords(String(err.message));
    return refuse(tool, reason, message);
  }
  throw err;
}

async function audit(userId: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await (await db()).activity.create({ data: { userId, action: 'account_tool.set_chat_capability', resource: 'platform', metadata } });
  } catch (err: any) {
    void log('warn', `chat-capability-tools: audit row failed for user ${userId}: ${err?.message ?? err}`);
  }
}

/** A change as a card names it (only the kinds an approval rule can card on their own). */
const CHANGE_LABEL: Readonly<Record<string, string>> = Object.freeze({
  'template.save': 'save it as a template',
  'inbox_watch.enable': 'watch the inbox and calendar a few times a day',
  'background.resume': 'resume its background work',
});

/** What a successful change says, in plain words (never "agent" / "assistant"). */
function doneLine(kind: string, change: any): string {
  switch (kind) {
    case 'template.save': return 'Saved this chat as a template. It is listed under "Start from a template" in New chat.';
    case 'template.share': return change?.gallery ? 'The template is now in the workspace gallery.' : 'The template is shared.';
    case 'reach.connect': return change?.provider === 'meetings'
      ? (change?.autoJoin === true
        ? 'This chat will now automatically join upcoming calendar meetings (it says it is an AI taking notes).'
        : change?.autoJoin === false
          ? 'Calendar auto-join is off; this chat will only join meetings you send it to.'
          : 'This chat can now join meetings you send it to (it says it is an AI taking notes).')
      : 'People in that channel can now reach this chat. Invite the Digby bot to the channel if it is not there yet.';
    case 'reach.disconnect': return 'Disconnected — people there can no longer reach this chat.';
    case 'inbox_watch.enable': return 'This chat now watches the inbox and calendar a few times a day and brings back what needs the user.';
    case 'inbox_watch.disable': return 'Stopped watching the inbox and calendar.';
    case 'team.publish': return 'Shared with the team — each teammate uses it in their own conversation.';
    case 'team.unpublish': return 'Stopped sharing with the team.';
    case 'background.pause': return 'Paused this chat\'s background work. The user can keep chatting here.';
    case 'background.resume': return 'Resumed this chat\'s background work.';
    case 'identity.rename': return 'Changed the name others see.';
    case 'meeting.join': return 'This chat is joining the meeting. It says it is an AI taking notes, and posts a summary here afterwards.';
    default: return 'Done.';
  }
}

// ── Staging (called from stageAccountTool for the card-bound kinds) ───────────

/**
 * The "never let the user confirm a doomed action" rule for the external
 * kinds: the change is validated, the chat must be the caller's own and
 * eligible, the place / team / template must exist here — refused NOW, not
 * after the owner clicks Confirm. Defaults (chatId = this chat) are stamped
 * into the staged args; the summary names what others will get.
 */
export async function stageChatCapabilityCard(ctx: ToolContext, args: any): Promise<{ ok: true; args: any; summary: string } | { ok: false; error: string }> {
  const name = 'set_chat_capability';
  if (isAnonymous(ctx)) return { ok: false, error: refuse(name, 'anonymous', 'Chat settings need a signed-in user.') };
  const parsed = await parseChange(changeOf(args));
  if (!parsed.ok) return { ok: false, error: refuse(name, 'invalid_change', `${parsed.message}. Nothing was staged.`) };
  const change = parsed.change;
  const chatId = targetChatId(ctx, args);
  const viewer = await viewerFor(ctx.userId);
  if (!viewer) return { ok: false, error: refuse(name, 'child_account', 'Chat settings are not available on this account. Nothing was staged.') };
  let caps: any;
  try {
    const svc = await import('../chat-capabilities/chat-capabilities.service');
    caps = await svc.getChatCapabilities(viewer, chatId);
  } catch (err: any) {
    return { ok: false, error: await refusalOf(name, err) };
  }
  const { BLOCK_SENTENCE } = await import('../chat-capabilities/chat-words');
  if (!caps.eligible) return { ok: false, error: refuse(name, 'not_available', `${BLOCK_SENTENCE[caps.reasonIfNot as keyof typeof BLOCK_SENTENCE] ?? 'This chat cannot do that.'} Nothing was staged.`) };
  let title: string | null = null;
  try {
    const chat = await (await db()).crossModelChat.findFirst({ where: { id: chatId, userId: ctx.userId }, select: { title: true } });
    title = chat?.title ?? null;
  } catch { /* id-only summary */ }
  const label = title ? `"${String(title).replace(/\s+/g, ' ').slice(0, 80)}" (${chatId})` : chatId;
  let summary: string;
  if (change.kind === 'reach.connect') {
    const p = change.provider;
    const entry = p ? caps.reach?.[p] : null;
    if (!p || !entry) return { ok: false, error: refuse(name, 'invalid_change', 'Choose where people can reach this chat: provider slack, teams or meetings. Nothing was staged.') };
    if (p === 'email' || p === 'imessage') {
      return { ok: false, error: refuse(name, 'account_channel', 'Email and iMessage are set up once in Account → Integrations; each conversation starts its own chat. Nothing was staged.') };
    }
    if (!entry.available) {
      const why = BLOCK_SENTENCE[entry.unavailableReason as keyof typeof BLOCK_SENTENCE] ?? 'That is not available for this chat.';
      return { ok: false, error: refuse(name, 'not_available', `${why} Nothing was staged.`) };
    }
    const where = p === 'meetings'
      ? (change.autoJoin === true
        ? 'automatically join upcoming Google Meet, Zoom or Teams meetings on the user\'s connected calendars (it says it is an AI taking notes)'
        : 'join the Google Meet, Zoom or Teams meetings the user sends it to (it says it is an AI taking notes)')
      : `answer people in ${p === 'slack' ? 'Slack' : 'Microsoft Teams'} channel ${change.channelName || change.channelId || '(no channel given)'}${change.mode === 'watch' ? ' (watching the channel)' : ' (when mentioned)'}`;
    summary = `Let chat ${label} ${where}. People who reach it get its instructions and a safe set of tools — never the user's personal memory, accounts or other chats.`;
  } else if (change.kind === 'meeting.join') {
    const entry = caps.reach?.meetings;
    if (!entry?.available) {
      const why = BLOCK_SENTENCE[entry?.unavailableReason as keyof typeof BLOCK_SENTENCE] ?? 'Meetings are not available for this chat.';
      return { ok: false, error: refuse(name, 'not_available', `${why} Nothing was staged.`) };
    }
    if (!change.url) return { ok: false, error: refuse(name, 'invalid_change', 'Give the meeting\'s join link (url). Nothing was staged.') };
    let host = '';
    try { host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(change.url) ? change.url : `https://${change.url}`).host; } catch { /* the schema already checked it */ }
    summary = `Send chat ${label} into the meeting at ${host || 'that link'}${change.title ? ` ("${String(change.title).slice(0, 80)}")` : ''}. It says in the meeting chat that it is an AI taking notes for the user, answers questions put to it there, and posts a summary in this chat afterwards.`;
  } else if (change.kind === 'team.publish') {
    const team = (caps.team?.targets ?? []).find((t: any) => t.id === change.organizationId);
    if (!caps.team?.available) return { ok: false, error: refuse(name, 'not_available', `${BLOCK_SENTENCE[caps.team?.unavailableReason as keyof typeof BLOCK_SENTENCE] ?? 'Sharing with a team is not available for this chat.'} Nothing was staged.`) };
    if (!team) return { ok: false, error: refuse(name, 'invalid_change', `Choose the team by its id from get_chat_capabilities team.targets (${(caps.team?.targets ?? []).map((t: any) => `${t.name}: ${t.id}`).join(', ') || 'none'}). Nothing was staged.`) };
    summary = `Share chat ${label} with team "${team.name}" — ${change.everyone === false ? 'only people added one by one' : 'everyone in the team'} can use it in their own conversation (never this conversation or the user's memory).`;
  } else if (change.kind !== 'template.share') {
    // Any other kind reaches a card only because one of the user's approval
    // rules asks for it (the gate's forceCard): the plain description of the change.
    summary = `Change chat ${label}: ${CHANGE_LABEL[change.kind] ?? change.kind}.`;
  } else {
    // template.share
    const templateId = change.templateId ?? caps.template?.saved?.id ?? null;
    if (!templateId) return { ok: false, error: refuse(name, 'no_template', 'Save this chat as a template first (template.save), then share it. Nothing was staged.') };
    if (!change.gallery && !change.email && !change.groupId) return { ok: false, error: refuse(name, 'invalid_change', 'Give an email (or gallery:true for the workspace gallery) to share the template with. Nothing was staged.') };
    const tName = caps.template?.saved?.id === templateId ? `"${caps.template.saved.name}"` : templateId;
    summary = change.gallery
      ? `Add template ${tName} to the workspace gallery — everyone in the workspace can start a chat from it.`
      : `Share template ${tName} with ${change.email ?? 'a group'} — they can start chats from it but not change it.`;
  }
  return { ok: true, args: { ...args, chatId, change }, summary };
}

// ── Executor (account-tools.ts dispatch) ──────────────────────────────────────

export async function executeChatCapabilityTool(ctx: ToolContext, name: string, args: any): Promise<string> {
  if (isAnonymous(ctx)) return refuse(name, 'anonymous', 'Chat settings need a signed-in user — a free account unlocks them.');
  const chatId = targetChatId(ctx, args);
  const svc = await import('../chat-capabilities/chat-capabilities.service');

  if (name === 'get_chat_capabilities') {
    const viewer = await viewerFor(ctx.userId);
    if (!viewer) return refuse(name, 'child_account', 'Chat settings are not available on this account.');
    try {
      const caps = await svc.getChatCapabilities(viewer, chatId);
      return j({ ok: true, tool: name, ...caps, words: 'Say "this chat" and "template" to the user, never "agent" or "assistant".' });
    } catch (err: any) {
      return refusalOf(name, err);
    }
  }

  // set_chat_capability
  const parsed = await parseChange(changeOf(args));
  if (!parsed.ok) return refuse(name, 'invalid_change', `${parsed.message}. Nothing was changed.`);
  const change = parsed.change;
  const direction = chatCapabilityDirection(change.kind);
  // Turning anything ON (or letting anyone in) is the owner's own decision: a
  // scheduled / automatic run may only read, pause or turn things off. A
  // confirmed card arrives here on the owner's NEW turn (or the app's confirm,
  // which is the owner's click) — both carry the anchor.
  if (direction !== 'off' && !isOwnerLiveTurn(ctx)) {
    return refuse(name, 'no_user_turn', 'Turning a chat setting on needs the user\'s own request in a live chat — a scheduled or automatic run may only read, pause or turn things off. Suggest it in your answer instead.');
  }
  const viewer = await viewerFor(ctx.userId);
  if (!viewer) return refuse(name, 'child_account', 'Chat settings are not available on this account.');
  try {
    const caps = await svc.setChatCapability(viewer, chatId, change);
    await audit(ctx.userId, {
      chatId, kind: change.kind, direction,
      ...(change.provider ? { provider: change.provider } : {}),
      runChatId: ctx.sessionId || null,
      machine: !isOwnerLiveTurn(ctx),
    });
    void log('info', `chat-capability-tools: ${change.kind} on chat ${chatId} (user ${ctx.userId}, run chat ${ctx.sessionId}, ${direction})`);
    return j({ ok: true, tool: name, kind: change.kind, chatId, message: doneLine(change.kind, change), capabilities: caps });
  } catch (err: any) {
    return refusalOf(name, err);
  }
}

/** Log-safe args (ids and enums only — never an email or a name). */
export function chatCapabilityArgsForLog(args: any): string {
  const c = changeOf(args) ?? {};
  return JSON.stringify({ chatId: args?.chatId, kind: c.kind, provider: c.provider, mode: c.mode, ...(typeof c.autoJoin === 'boolean' ? { autoJoin: c.autoJoin } : {}), gallery: c.gallery, ...(c.url ? { url: 'set' } : {}) });
}
