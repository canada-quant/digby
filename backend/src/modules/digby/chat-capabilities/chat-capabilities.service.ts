/**
 * F1 chat capabilities (owner 2026-11-22: "everything is a chat" — keep the
 * machinery, drop the nouns). One service the chat side panel's Settings tab,
 * the "Start from a template" flow and lane F3 (Digby suggests it + its tools)
 * all read and write. It owns NO business logic of its own: every change is
 * delegated to the service that already does it —
 *
 *   template          assistants.service (create / share / publish to the
 *                     gallery / start a chat) — the Assistant model
 *   reach             channel-bindings.service (Slack / Teams), meetings.service
 *                     (the per-identity meeting opt-in); email / WhatsApp /
 *                     iMessage are ACCOUNT channels (Account → Integrations) —
 *                     reported, never bound to one chat
 *   inbox watch       proactive.service (the bounded scans + their schedule)
 *   team              team.service (publish / unpublish / the team-wide default)
 *   background        named-agents.service pause / resume on a chat with an
 *                     identity; on a plain chat, platform.service's own
 *                     schedule pause, remembered here so resume re-enables
 *                     exactly what it paused
 *
 * THE PROTECTED IDENTITY. Reach, inbox watch and team need a NamedAgent (its
 * own memory scope — the owner's personal memory is never read, the
 * channel-safe tool set, tighten-only rules, approvals routed to the owner,
 * the NAMED_AGENTS_DISABLED lever). The first time one of them is turned on,
 * named-agents.service createNamedAgent creates it with THIS chat adopted as
 * its home conversation (no second chat, the title untouched). Existing agents
 * show up as their home chat with these settings on; existing assistants show
 * up as templates.
 *
 * TENANCY. OWNER-ONLY: a chat the caller does not own is a 404 exactly like a
 * missing id. Digby Kids accounts are refused (the routes' rejectChild is the
 * first fence; this service refuses again). Supervisor chats, coding sessions,
 * archived chats and a chat that belongs to another chat's identity (a channel
 * thread, a meeting chat, a teammate's own thread) are not eligible; a ghost
 * chat and a live shared conversation keep templates and background but get
 * no identity. Every delegated service re-checks its own permission, consent,
 * approval-rule and kids rules — nothing here widens them.
 *
 * WORDS. Every refusal the delegates raise is rewritten into chat words
 * (chat-words.ts) — users never read "agent" or "assistant" here.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { resolveViewMode } from '../view/view-mode';
import { createNamedAgent, listNamedAgents, openNamedAgentThread, pauseNamedAgent, resumeNamedAgent, scopeFor, type NamedAgentViewer } from '../named-agents/named-agents.service';
import { auditNamedAgent, listAgentSchedules } from '../named-agents/named-agent-ops';
import { NAMED_AGENT_LIMITS, normalizeNamedAgentStatus } from '../named-agents/named-agent-limits';
import { isProactivePassPrompt } from '../named-agents/proactive/proactive-limits';
import { ASSISTANT_LIMITS, normalizeVisibility } from '../assistants/assistant-limits';
import { CHAT_CAPABILITIES_STORE_KIND } from '../memory/context-store';
import { validateChannelBinding } from '../channel-agents/channel-binding';
import { BLOCK_SENTENCE, chatWords } from './chat-words';
import { INTEGRATIONS_HREF, ADMIN_SETUP_HREF, instanceAvailability, type InstanceAvailability } from './instance-availability';
import {
  INBOX_SOURCES,
  PER_CHAT_REACH,
  REACH_PROVIDERS,
  type ChatCapabilitiesDto,
  type ChatCapabilityBlock,
  type ChatCapabilityChange,
  type ReachEntry,
  type ReachProvider,
  type TemplateListDto,
  type TemplateListItem,
} from './chat-capabilities.types';

export type CapabilityViewer = NamedAgentViewer;

type ChatRow = {
  id: string; userId: string; title: string; isSupervisor: boolean; isProjectSupervisor: boolean; ghostMode: boolean;
  assistantId: string | null; namedAgentId: string | null; archivedAt: Date | null; systemPrompt: string | null;
  codingState?: { id: string } | null;
};

type IdentityRow = { id: string; name: string; status: string; toolGroups: unknown; organizationId: string | null; homeChatId: string | null; archivedAt: Date | null };

interface Ctx {
  viewer: CapabilityViewer;
  userId: string;
  admin: boolean;
  chat: ChatRow;
  /** The live identity whose HOME is this chat (null = none yet). */
  identity: IdentityRow | null;
  /** An archived identity that once called this chat home (re-created fresh on the next turn-on). */
  dormant: IdentityRow | null;
  /** Why the whole chat is not eligible. */
  block: ChatCapabilityBlock | null;
  /** People were invited into this chat (a live shared conversation). */
  shared: boolean;
}

interface CapabilityState {
  savedTemplateId?: string | null;
  pausedScheduleIds?: string[];
}

const CHAT_SELECT = {
  id: true, userId: true, title: true, isSupervisor: true, isProjectSupervisor: true, ghostMode: true,
  assistantId: true, namedAgentId: true, archivedAt: true, systemPrompt: true,
  codingState: { select: { id: true } },
} as const;

const IDENTITY_SELECT = { id: true, name: true, status: true, toolGroups: true, organizationId: true, homeChatId: true, archivedAt: true } as const;

const notFound = () => new AppError(404, 'Chat not found');
const childRefused = () => new AppError(403, 'This feature is not available on a child account.');

/** Re-throw a delegated refusal in chat words. */
function reworded(err: unknown): unknown {
  if (err instanceof AppError) return new AppError(err.statusCode, chatWords(err.message));
  return err;
}

async function inChatWords<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw reworded(err);
  }
}

// ── State (context store, ids only) ─────────────────────────────────────────

const stateNs = (chatId: string) => [chatId, CHAT_CAPABILITIES_STORE_KIND];

async function readState(chatId: string): Promise<CapabilityState> {
  try {
    const { storeGet } = await import('../memory/context-store');
    return (await storeGet<CapabilityState>(stateNs(chatId), 'state')) ?? {};
  } catch {
    return {};
  }
}

async function writeState(chatId: string, state: CapabilityState): Promise<void> {
  const { storePut } = await import('../memory/context-store');
  await storePut(stateNs(chatId), 'state', state as Record<string, unknown>);
}

// ── The chat and its eligibility ─────────────────────────────────────────────

/** Pure: why a chat cannot carry capabilities at all (null = it can). */
export function chatBlockFor(chat: Pick<ChatRow, 'isSupervisor' | 'isProjectSupervisor' | 'archivedAt' | 'namedAgentId' | 'codingState'>, ownsIdentity: boolean): ChatCapabilityBlock | null {
  if (chat.isSupervisor === true || chat.isProjectSupervisor === true) return 'supervisor';
  if (chat.codingState) return 'coding';
  if (chat.archivedAt) return 'archived';
  if (chat.namedAgentId && !ownsIdentity) return 'linked_chat';
  return null;
}

async function loadCtx(viewer: CapabilityViewer, chatId: string): Promise<Ctx> {
  if (viewer.isChild) throw childRefused();
  const scope = await inChatWords(() => scopeFor(viewer));
  const chat = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: CHAT_SELECT }) as ChatRow | null;
  // Owner-only: anyone else's chat (a project member's, a shared conversation's guest) reads like a missing one.
  if (!chat || chat.userId !== scope.userId) throw notFound();
  let identity: IdentityRow | null = null;
  let dormant: IdentityRow | null = null;
  if (chat.namedAgentId) {
    const row = await prisma.namedAgent.findFirst({ where: { id: chat.namedAgentId, ownerId: scope.userId, homeChatId: chat.id }, select: IDENTITY_SELECT }) as IdentityRow | null;
    if (row && !row.archivedAt) identity = row;
    else if (row) dormant = row;
  }
  const block = chatBlockFor(chat, !!identity || !!dormant);
  const shared = block ? false : (await prisma.chatMember.count({ where: { chatId: chat.id } }).catch(() => 0)) > 0;
  return { viewer, userId: scope.userId, admin: scope.admin, chat, identity, dormant, block, shared };
}

/** Why this chat cannot get (or keep growing) an identity, for a section that needs one. */
function identityBlock(ctx: Ctx, avail: InstanceAvailability): ChatCapabilityBlock | null {
  if (ctx.block) return ctx.block;
  if (ctx.identity) return null; // already there: its settings stay reachable (turning things off always works)
  if (ctx.chat.ghostMode) return 'ghost';
  if (ctx.shared) return 'shared';
  if (avail.identitiesSwitchedOff) return 'switched_off';
  return null;
}

/** The identity's name: the chat title on one line (the bound the identity's own name field has). */
export function identityNameFor(title: string | null | undefined): string {
  const one = String(title ?? '').replace(/[\r\n\u0000]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (one || 'Chat').slice(0, NAMED_AGENT_LIMITS.nameMax).trim();
}

/**
 * The protected identity for this chat: the live one, else created now with
 * THIS chat adopted as its home (named-agents.service createNamedAgent). A
 * template this chat was started from carries over its instructions and tool
 * limits, so people who reach the chat get the same behaviour. Refused (in
 * chat words) where the chat cannot have one.
 */
async function ensureIdentity(ctx: Ctx): Promise<IdentityRow> {
  if (ctx.identity) return ctx.identity;
  const avail = instanceAvailability(process.env);
  const block = identityBlock(ctx, avail);
  if (block) throw new AppError(block === 'switched_off' ? 403 : 409, BLOCK_SENTENCE[block]);
  // An archived identity that once called this chat home lets go of it first.
  if (ctx.dormant) {
    await prisma.namedAgent.updateMany({ where: { id: ctx.dormant.id, ownerId: ctx.userId, archivedAt: { not: null } }, data: { homeChatId: null } });
    await prisma.crossModelChat.updateMany({ where: { id: ctx.chat.id, userId: ctx.userId, namedAgentId: ctx.dormant.id }, data: { namedAgentId: null } });
  }
  let instructions = '';
  let toolGroups: string[] | null = null;
  if (ctx.chat.assistantId) {
    try {
      const { getAssistant } = await import('../assistants/assistants.service');
      const t = await getAssistant(ctx.viewer, ctx.chat.assistantId);
      instructions = String(t.instructions ?? '').slice(0, NAMED_AGENT_LIMITS.instructionsMax);
      toolGroups = t.toolGroups ?? null;
    } catch { /* a template the caller can no longer see carries nothing over */ }
  }
  try {
    await createNamedAgent(ctx.viewer, { name: identityNameFor(ctx.chat.title), instructions, toolGroups: toolGroups as any }, { adoptHomeChatId: ctx.chat.id });
  } catch (err: any) {
    // A racing turn-on adopted the chat first: use that identity.
    if (!(err instanceof AppError && err.statusCode === 409)) throw reworded(err);
  }
  const row = await prisma.namedAgent.findFirst({ where: { homeChatId: ctx.chat.id, ownerId: ctx.userId, archivedAt: null }, select: IDENTITY_SELECT }) as IdentityRow | null;
  if (!row) throw new AppError(409, 'This chat could not be set up. Try again.');
  ctx.identity = row;
  return row;
}

// ── Reads ────────────────────────────────────────────────────────────────────

async function templateSection(ctx: Ctx, state: CapabilityState): Promise<ChatCapabilitiesDto['template']> {
  const { getAssistant } = await import('../assistants/assistants.service');
  const [startedFrom, saved] = await Promise.all([
    ctx.chat.assistantId
      ? getAssistant(ctx.viewer, ctx.chat.assistantId).then((t) => ({ id: t.id, name: t.name, emoji: t.emoji ?? null })).catch(() => null)
      : Promise.resolve(null),
    state.savedTemplateId
      ? getAssistant(ctx.viewer, state.savedTemplateId)
        .then((t) => (t.isOwner ? { id: t.id, name: t.name, emoji: t.emoji ?? null, visibility: normalizeVisibility(t.visibility) } : null))
        .catch(() => null)
      : Promise.resolve(null),
  ]);
  return { available: !ctx.block, startedFrom, saved, limit: ASSISTANT_LIMITS.maxPerUser };
}

async function accountChannels(userId: string): Promise<Record<'email' | 'whatsapp' | 'imessage', boolean>> {
  try {
    const [links, settings, macs] = await Promise.all([
      prisma.inboundChannelLink.findMany({ where: { userId }, select: { channel: true } }) as Promise<Array<{ channel: string }>>,
      prisma.inboundChannelSetting.findMany({ where: { userId }, select: { channel: true, enabled: true, allowlist: true } }) as Promise<Array<{ channel: string; enabled: boolean; allowlist: unknown }>>,
      prisma.iMessageAgent.count({ where: { userId } }).catch(() => 0),
    ]);
    const on = (channel: string) => settings.find((s) => s.channel === channel)?.enabled !== false;
    const imessage = settings.find((s) => s.channel === 'imessage');
    return {
      email: links.some((l) => l.channel === 'email') && on('email'),
      whatsapp: links.some((l) => l.channel === 'whatsapp') && on('whatsapp'),
      imessage: macs > 0 && on('imessage') && Array.isArray(imessage?.allowlist) && (imessage!.allowlist as unknown[]).length > 0,
    };
  } catch {
    return { email: false, whatsapp: false, imessage: false };
  }
}

async function reachSection(ctx: Ctx, avail: InstanceAvailability): Promise<ChatCapabilitiesDto['reach']> {
  const block = identityBlock(ctx, avail);
  let bindings: Array<{ id: string; provider: string; mode: string; channelId: string; channelName: string | null }> = [];
  let meetings: { enabled: boolean; autoJoin: boolean } = { enabled: false, autoJoin: false };
  if (ctx.identity) {
    const id = ctx.identity.id;
    const [b, m] = await Promise.all([
      import('../channel-agents/channel-bindings.service').then((s) => s.listChannelBindings(ctx.viewer, id)).then((v) => v.bindings).catch(() => []),
      import('../meetings/meetings.service').then((s) => s.getMeetingSettings(ctx.viewer, id)).catch(() => null),
    ]);
    bindings = b as typeof bindings;
    if (m) meetings = { enabled: Boolean((m as { enabled?: boolean }).enabled ?? m.autoJoin), autoJoin: m.autoJoin === true };
  }
  const account = await accountChannels(ctx.userId);
  const out = {} as Record<ReachProvider, ReachEntry>;
  for (const p of REACH_PROVIDERS) {
    const offer = avail[p];
    const perChat = PER_CHAT_REACH.includes(p);
    let enabled = false;
    let details: Record<string, unknown> = {};
    if (p === 'slack' || p === 'teams') {
      const mine = bindings.filter((x) => x.provider === p);
      enabled = mine.length > 0;
      details = { channels: mine.map((x) => ({ id: x.id, name: x.channelName ?? x.channelId, mode: x.mode })) };
    } else if (p === 'meetings') {
      enabled = meetings.enabled;
      details = { autoJoin: meetings.autoJoin };
    } else {
      enabled = account[p];
      details = { scope: 'account', manageHref: INTEGRATIONS_HREF };
    }
    let unavailableReason: ChatCapabilityBlock | undefined;
    if (!offer.configured) unavailableReason = 'not_set_up';
    else if (perChat && block) unavailableReason = block;
    else if (!perChat && ctx.block) unavailableReason = ctx.block;
    if (unavailableReason === 'not_set_up' && offer.hint) details = { ...details, howToSetUp: offer.hint, setupHref: ADMIN_SETUP_HREF };
    // Something already ON stays visible (and can be turned off) even when it could not be turned on today.
    const available = !unavailableReason || (enabled && unavailableReason !== 'not_set_up' && perChat);
    out[p] = { available, enabled, ...(available ? {} : { unavailableReason }), details };
  }
  return out;
}

async function inboxSection(ctx: Ctx, avail: InstanceAvailability): Promise<ChatCapabilitiesDto['inboxWatch']> {
  const instanceOffers = avail.google.configured || avail.microsoft.configured;
  const block = identityBlock(ctx, avail);
  const sources = Object.fromEntries(INBOX_SOURCES.map((s) => [s, { on: false, providers: [] as string[] }])) as ChatCapabilitiesDto['inboxWatch']['sources'];
  let enabled = false;
  let openItems = 0;
  if (ctx.identity) {
    const view = await import('../named-agents/proactive/proactive.service').then((s) => s.getProactive(ctx.viewer, ctx.identity!.id)).catch(() => null);
    if (view) {
      enabled = view.enabled === true;
      openItems = Number(view.counts?.open ?? 0) || 0;
      for (const s of INBOX_SOURCES) sources[s] = { on: view.settings?.sources?.[s] === true, providers: [...(view.available?.[s] ?? [])] };
    }
  } else if (instanceOffers && !block) {
    const available = await import('../named-agents/proactive/proactive-sources').then((s) => s.sourceAvailability(ctx.userId, null)).catch(() => null);
    if (available) for (const s of INBOX_SOURCES) sources[s] = { on: false, providers: [...(available[s] ?? [])] };
  }
  const connected = INBOX_SOURCES.some((s) => sources[s].providers.length > 0);
  let unavailableReason: ChatCapabilityBlock | undefined;
  if (!instanceOffers) unavailableReason = 'not_set_up';
  else if (block) unavailableReason = block;
  const available = !unavailableReason || enabled;
  return { available, enabled, ...(available ? {} : { unavailableReason }), sources, connected, openItems };
}

async function teamSection(ctx: Ctx, avail: InstanceAvailability): Promise<ChatCapabilitiesDto['team']> {
  const block = identityBlock(ctx, avail);
  const team = await import('../named-agents/team/team.service');
  const targets = block ? [] : await team.publishTargets(ctx.userId).catch(() => [] as Array<{ id: string; name: string }>);
  let published = false;
  let organization: { id: string; name: string } | null = null;
  let everyone = false;
  if (ctx.identity?.organizationId) {
    const view = await team.getTeam(ctx.viewer, ctx.identity.id).catch(() => null);
    if (view) {
      published = view.published === true;
      organization = view.organization ?? null;
      everyone = view.defaultRole === 'collaborator';
    }
  }
  let unavailableReason: ChatCapabilityBlock | undefined;
  if (block) unavailableReason = block;
  else if (!targets.length) unavailableReason = 'no_team';
  const available = !unavailableReason || published;
  return {
    available,
    published,
    ...(available ? {} : { unavailableReason }),
    ...(published && organization ? { orgId: organization.id, role: 'owner' as const, organization } : {}),
    targets,
    everyone,
  };
}

async function backgroundSection(ctx: Ctx, state: CapabilityState, avail: InstanceAvailability): Promise<ChatCapabilitiesDto['background']> {
  const rows = await listAgentSchedules(ctx.chat.id).catch(() => []);
  const schedules = rows
    .filter((s) => !isProactivePassPrompt(s.prompt))
    .slice(0, 20)
    .map((s) => ({
      id: s.id,
      prompt: String(s.prompt ?? '').slice(0, 200),
      kind: s.kind,
      enabled: s.enabled,
      nextRunAt: s.nextRunAt ? new Date(s.nextRunAt as any).toISOString() : null,
    }));
  let status: 'active' | 'paused' | 'stopped';
  if (ctx.identity) {
    const s = normalizeNamedAgentStatus(ctx.identity.status);
    status = s === 'active' && avail.identitiesSwitchedOff ? 'paused' : s;
  } else {
    status = (state.pausedScheduleIds?.length ?? 0) > 0 ? 'paused' : 'active';
  }
  return { status, schedules };
}

/** GET /chats/:id/capabilities — what this chat can do, what is on, and what this instance offers. */
export async function getChatCapabilities(viewer: CapabilityViewer, chatId: string): Promise<ChatCapabilitiesDto> {
  const ctx = await loadCtx(viewer, chatId);
  return buildDto(ctx);
}

async function buildDto(ctx: Ctx): Promise<ChatCapabilitiesDto> {
  const avail = instanceAvailability(process.env, { admin: ctx.admin });
  const state = await readState(ctx.chat.id);
  const [template, reach, inboxWatch, team, background, viewMode] = await Promise.all([
    templateSection(ctx, state),
    reachSection(ctx, avail),
    inboxSection(ctx, avail),
    teamSection(ctx, avail),
    backgroundSection(ctx, state, avail),
    ctx.admin ? resolveViewMode(ctx.viewer as any).catch(() => 'minimal' as const) : Promise.resolve('minimal' as const),
  ]);
  return {
    chatId: ctx.chat.id,
    eligible: !ctx.block,
    ...(ctx.block ? { reasonIfNot: ctx.block } : {}),
    template,
    reach,
    inboxWatch,
    team,
    background,
    ...(ctx.identity ? { identity: { name: ctx.identity.name } } : {}),
    // Admins in Debug mode (the full view) may see the ids behind the chat; nobody else ever does.
    ...(ctx.admin && viewMode === 'full' ? { debug: { identityId: ctx.identity?.id ?? null, templateId: ctx.chat.assistantId ?? null } } : {}),
  };
}

// ── Writes ───────────────────────────────────────────────────────────────────

function requireEligible(ctx: Ctx): void {
  if (ctx.block) throw new AppError(409, BLOCK_SENTENCE[ctx.block]);
}

/** template.save — a new template from this chat: its instructions, starters, the knowledge and tool limits it runs with. */
async function saveTemplate(ctx: Ctx, change: ChatCapabilityChange): Promise<void> {
  requireEligible(ctx);
  const assistants = await import('../assistants/assistants.service');
  let instructions = '';
  let knowledgeDocumentIds: string[] = [];
  let toolGroups: string[] | null = null;
  let emoji: string | null = change.emoji ?? null;
  let starters: string[] = change.starters ?? [];
  let description = change.description ?? '';
  if (ctx.chat.assistantId) {
    try {
      const from = await assistants.getAssistant(ctx.viewer, ctx.chat.assistantId);
      instructions = from.instructions ?? '';
      toolGroups = from.toolGroups ?? null;
      // Knowledge is a reference to the OWNER's own documents: only the template's owner carries it over.
      if (from.isOwner) knowledgeDocumentIds = (from.knowledge ?? []).map((k) => k.id);
      if (!change.starters) starters = from.starters ?? [];
      if (change.emoji === undefined) emoji = from.emoji ?? null;
      if (change.description === undefined) description = from.description ?? '';
    } catch { /* the template the chat came from is gone or no longer shared — start from the chat alone */ }
  }
  if (!toolGroups && ctx.identity) {
    const { normalizeAssistantToolGroups } = await import('../assistants/assistant-tools');
    toolGroups = normalizeAssistantToolGroups(ctx.identity.toolGroups) as string[] | null;
  }
  const chatInstructions = String(ctx.chat.systemPrompt ?? '').trim();
  const combined = [instructions.trim(), chatInstructions].filter(Boolean).join('\n\n').slice(0, ASSISTANT_LIMITS.instructionsMax);
  const created = await inChatWords(() => assistants.createAssistant(ctx.viewer, {
    name: identityNameFor(change.name ?? ctx.chat.title).slice(0, ASSISTANT_LIMITS.nameMax),
    description: description.slice(0, ASSISTANT_LIMITS.descriptionMax),
    emoji,
    instructions: combined,
    starters,
    knowledgeDocumentIds,
    toolGroups: toolGroups as any,
  }));
  const state = await readState(ctx.chat.id);
  await writeState(ctx.chat.id, { ...state, savedTemplateId: created.id });
}

/** template.share — with a person (email) or a group, or to the workspace gallery. */
async function shareTemplate(ctx: Ctx, change: ChatCapabilityChange): Promise<void> {
  const state = await readState(ctx.chat.id);
  const templateId = change.templateId ?? state.savedTemplateId ?? null;
  if (!templateId) throw new AppError(400, 'Save this chat as a template first.');
  const assistants = await import('../assistants/assistants.service');
  if (change.gallery) {
    await inChatWords(() => assistants.updateAssistant(ctx.viewer, templateId, { visibility: 'org', organizationId: change.organizationId ?? null }));
    return;
  }
  if (!change.email && !change.groupId) throw new AppError(400, 'Give an email, a group or the gallery to share with.');
  await inChatWords(() => assistants.addShare(ctx.viewer, templateId, { email: change.email, groupId: change.groupId }));
}

const ACCOUNT_CHANNEL_SENTENCE = 'Messages from email, WhatsApp and iMessage each start their own chat. Set them up once in Account → Integrations.';

/** reach.connect — Slack / Teams channel, or meetings. */
async function connectReach(ctx: Ctx, change: ChatCapabilityChange): Promise<void> {
  requireEligible(ctx);
  const provider = change.provider;
  if (!provider) throw new AppError(400, 'Choose where people can reach this chat.');
  if (!PER_CHAT_REACH.includes(provider)) throw new AppError(400, ACCOUNT_CHANNEL_SENTENCE);
  const avail = instanceAvailability(process.env, { admin: ctx.admin });
  if (!avail[provider].configured) throw new AppError(400, BLOCK_SENTENCE.not_set_up);
  const input = {
    provider,
    workspaceId: change.workspaceId,
    channelId: change.channelId,
    channelName: change.channelName ?? null,
    ...(change.mode ? { mode: change.mode } : {}),
  };
  if (provider !== 'meetings') {
    // The channel service's own validation, run BEFORE an identity is created for a channel that cannot be bound.
    const v = validateChannelBinding(input);
    if (!v.ok) throw new AppError(400, chatWords(v.error));
  }
  const identity = await ensureIdentity(ctx);
  if (provider === 'meetings') {
    const meetings = await import('../meetings/meetings.service');
    await inChatWords(() => meetings.updateMeetingSettings(ctx.viewer, identity.id, { autoJoin: true }));
    return;
  }
  const bindings = await import('../channel-agents/channel-bindings.service');
  await inChatWords(() => bindings.addChannelBinding(ctx.viewer, identity.id, input));
}

/** reach.disconnect — one Slack / Teams connection (or all of that provider), or meetings off. */
async function disconnectReach(ctx: Ctx, change: ChatCapabilityChange): Promise<void> {
  const provider = change.provider;
  if (!provider) throw new AppError(400, 'Choose what to disconnect.');
  if (!PER_CHAT_REACH.includes(provider)) throw new AppError(400, ACCOUNT_CHANNEL_SENTENCE);
  const identity = ctx.identity;
  if (!identity) return; // nothing was ever on — already off
  if (provider === 'meetings') {
    const meetings = await import('../meetings/meetings.service');
    await inChatWords(() => meetings.updateMeetingSettings(ctx.viewer, identity.id, { autoJoin: false }));
    return;
  }
  const bindings = await import('../channel-agents/channel-bindings.service');
  const current = await inChatWords(() => bindings.listChannelBindings(ctx.viewer, identity.id));
  const targets = current.bindings.filter((b) => b.provider === provider && (!change.bindingId || b.id === change.bindingId));
  if (change.bindingId && !targets.length) throw new AppError(404, 'That connection was not found.');
  for (const b of targets) await inChatWords(() => bindings.removeChannelBinding(ctx.viewer, identity.id, b.id));
}

/** inbox_watch.enable — the proactive scans, on the sources asked for (default: connected mail + calendar). */
async function enableInboxWatch(ctx: Ctx, change: ChatCapabilityChange): Promise<void> {
  requireEligible(ctx);
  const avail = instanceAvailability(process.env, { admin: ctx.admin });
  if (!avail.google.configured && !avail.microsoft.configured) throw new AppError(400, BLOCK_SENTENCE.not_set_up);
  const block = identityBlock(ctx, avail);
  if (block) throw new AppError(block === 'switched_off' ? 403 : 409, BLOCK_SENTENCE[block]);
  // Nothing connected: refuse BEFORE an identity is created for nothing.
  const { sourceAvailability } = await import('../named-agents/proactive/proactive-sources');
  const can = await sourceAvailability(ctx.userId, ctx.identity?.toolGroups ?? null);
  if (!INBOX_SOURCES.some((s) => can[s].length > 0)) throw new AppError(400, BLOCK_SENTENCE.not_connected);
  const sources = change.sources ?? { mail: can.mail.length > 0, calendar: can.calendar.length > 0 };
  const identity = await ensureIdentity(ctx);
  const proactive = await import('../named-agents/proactive/proactive.service');
  await inChatWords(() => proactive.updateProactive(ctx.viewer, identity.id, { enabled: true, sources }));
}

async function disableInboxWatch(ctx: Ctx): Promise<void> {
  if (!ctx.identity) return;
  const proactive = await import('../named-agents/proactive/proactive.service');
  await inChatWords(() => proactive.updateProactive(ctx.viewer, ctx.identity!.id, { enabled: false }));
}

/** team.publish — publish to one of the owner's teams; everyone in it may use it unless `everyone: false`. */
async function publishTeam(ctx: Ctx, change: ChatCapabilityChange): Promise<void> {
  requireEligible(ctx);
  if (!change.organizationId) throw new AppError(400, 'Choose the team to share with.');
  const team = await import('../named-agents/team/team.service');
  // A team the caller cannot share to is refused BEFORE an identity is created for nothing
  // (publishAgent re-checks membership, the personal workspace and suspension itself).
  if (!ctx.identity?.organizationId) {
    const targets = await team.publishTargets(ctx.userId).catch(() => [] as Array<{ id: string }>);
    if (!targets.some((t) => t.id === change.organizationId)) throw new AppError(404, 'Team not found');
  }
  const identity = await ensureIdentity(ctx);
  await inChatWords(() => team.publishAgent(ctx.viewer, identity.id, { organizationId: change.organizationId! }));
  await inChatWords(() => team.updateTeamSettings(ctx.viewer, identity.id, { defaultRole: change.everyone === false ? 'none' : 'collaborator' }));
}

async function unpublishTeam(ctx: Ctx): Promise<void> {
  if (!ctx.identity) return;
  const team = await import('../named-agents/team/team.service');
  await inChatWords(() => team.unpublishTeamAgent(ctx.viewer, ctx.identity!.id));
}

/** background.pause — an identity pauses (nothing new runs in its chats); a plain chat pauses its own schedules. */
async function pauseBackground(ctx: Ctx): Promise<void> {
  requireEligible(ctx);
  if (ctx.identity) {
    await inChatWords(() => pauseNamedAgent(ctx.viewer, ctx.identity!.id));
    return;
  }
  const rows = await prisma.chatSchedule.findMany({ where: { sessionId: ctx.chat.id, userId: ctx.userId, enabled: true }, select: { id: true }, take: 50 }) as Array<{ id: string }>;
  if (!rows.length) throw new AppError(409, 'Nothing is running in the background for this chat.');
  const platform = await import('../platform/platform.service');
  const paused: string[] = [];
  for (const r of rows) {
    try {
      await platform.setChatScheduleEnabled({ userId: ctx.userId, chatId: ctx.chat.id, scheduleId: r.id, enabled: false });
      paused.push(r.id);
    } catch (err: any) {
      logger.warn(`chat-capabilities: schedule ${r.id} not paused: ${err?.message ?? err}`);
    }
  }
  const state = await readState(ctx.chat.id);
  await writeState(ctx.chat.id, { ...state, pausedScheduleIds: [...new Set([...(state.pausedScheduleIds ?? []), ...paused])] });
}

async function resumeBackground(ctx: Ctx): Promise<void> {
  requireEligible(ctx);
  if (ctx.identity) {
    await inChatWords(() => resumeNamedAgent(ctx.viewer, ctx.identity!.id));
    return;
  }
  const state = await readState(ctx.chat.id);
  const ids = state.pausedScheduleIds ?? [];
  if (ids.length) {
    const platform = await import('../platform/platform.service');
    for (const id of ids) {
      // A schedule removed meanwhile (or one that ran out) stays as it is.
      await platform.setChatScheduleEnabled({ userId: ctx.userId, chatId: ctx.chat.id, scheduleId: id, enabled: true })
        .catch((err: any) => logger.info(`chat-capabilities: schedule ${id} not resumed: ${err?.message ?? err}`));
    }
  }
  await writeState(ctx.chat.id, { ...state, pausedScheduleIds: [] });
}

/** identity.rename — the name others see (the chat's own title is left alone). */
async function renameIdentity(ctx: Ctx, change: ChatCapabilityChange): Promise<void> {
  if (!ctx.identity) throw new AppError(409, 'Nobody else can reach this chat yet.');
  const name = identityNameFor(change.name);
  if (!change.name || !String(change.name).trim()) throw new AppError(400, 'Give it a name.');
  await prisma.namedAgent.updateMany({ where: { id: ctx.identity.id, ownerId: ctx.userId, archivedAt: null }, data: { name } });
  await auditNamedAgent(ctx.userId, 'agent.updated', { agentId: ctx.identity.id, fields: ['name'], via: 'chat_capabilities' });
}

/**
 * meeting.join — send this chat to ONE meeting now, by its join link
 * (Google Meet, Zoom, or Microsoft Teams). Validates eligibility, instance
 * configuration, and the join link BEFORE creating an identity, then delegates
 * to meetings.startMeeting (which enforces live-meeting limits and announces
 * the chat in the meeting).
 */
async function joinMeeting(ctx: Ctx, change: ChatCapabilityChange): Promise<void> {
  requireEligible(ctx);
  const avail = instanceAvailability(process.env, { admin: ctx.admin });
  if (!avail.meetings.configured) throw new AppError(400, BLOCK_SENTENCE.not_set_up);
  const url = String(change.url ?? '').trim();
  if (!url) throw new AppError(400, 'Paste the meeting link.');
  const { parseMeetingUrl } = await import('../meetings/meeting-shared');
  if (!parseMeetingUrl(url)) throw new AppError(400, 'Paste a Google Meet, Zoom or Microsoft Teams join link.');
  const identity = await ensureIdentity(ctx);
  const meetings = await import('../meetings/meetings.service');
  await inChatWords(() =>
    meetings.startMeeting(ctx.viewer, identity.id, { url, ...(change.title ? { title: change.title } : {}) }),
  );
}

/** POST /chats/:id/capabilities — one change, delegated; answers the chat's capabilities after it. */
export async function setChatCapability(viewer: CapabilityViewer, chatId: string, change: ChatCapabilityChange): Promise<ChatCapabilitiesDto> {
  const ctx = await loadCtx(viewer, chatId);
  switch (change.kind) {
    case 'template.save': await saveTemplate(ctx, change); break;
    case 'template.share': await shareTemplate(ctx, change); break;
    case 'reach.connect': await connectReach(ctx, change); break;
    case 'reach.disconnect': await disconnectReach(ctx, change); break;
    case 'inbox_watch.enable': await enableInboxWatch(ctx, change); break;
    case 'inbox_watch.disable': await disableInboxWatch(ctx); break;
    case 'team.publish': await publishTeam(ctx, change); break;
    case 'team.unpublish': await unpublishTeam(ctx); break;
    case 'background.pause': await pauseBackground(ctx); break;
    case 'background.resume': await resumeBackground(ctx); break;
    case 'identity.rename': await renameIdentity(ctx, change); break;
    case 'meeting.join': await joinMeeting(ctx, change); break;
    default: throw new AppError(400, 'Unknown change.');
  }
  return buildDto(await loadCtx(viewer, chatId));
}

// ── Templates (the new-chat flow) ────────────────────────────────────────────

/** GET /templates — my templates, shared with me, the workspace gallery, and chats teammates shared with my team. */
export async function listTemplates(viewer: CapabilityViewer): Promise<TemplateListDto> {
  const assistants = await import('../assistants/assistants.service');
  const lists = await inChatWords(() => assistants.listAssistants(viewer));
  const toItem = (a: { id: string; name: string; emoji: string | null; description: string; starters: string[]; owner: { name: string }; isOwner: boolean; visibility: string }): TemplateListItem => ({
    id: a.id,
    kind: 'template',
    name: a.name,
    emoji: a.emoji ?? null,
    description: a.description ?? '',
    starters: a.starters ?? [],
    ownerName: a.owner?.name ?? '',
    isOwner: a.isOwner === true,
    visibility: normalizeVisibility(a.visibility),
  });
  let gallery: TemplateListItem[] = [];
  let team: TemplateListItem[] = [];
  if (!viewer.isChild) {
    const known = new Set([...lists.mine, ...lists.shared].map((a) => a.id));
    gallery = await assistants.listGallery(viewer, { limit: ASSISTANT_LIMITS.galleryPageDefault })
      .then((g) => g.items.filter((a) => !known.has(a.id)).map(toItem))
      .catch(() => []);
    team = await listNamedAgents(viewer)
      .then((l) => (l.teamAgents ?? []).filter((a) => a.team?.capabilities?.includes('handoff')).map((a): TemplateListItem => ({
        id: a.id,
        kind: 'team',
        name: a.name,
        emoji: a.emoji ?? null,
        description: a.description ?? '',
        starters: [],
        ownerName: a.team?.ownerName ?? '',
        isOwner: false,
        organization: a.team?.organization ?? null,
      })))
      .catch(() => []);
  }
  return { mine: lists.mine.map(toItem), shared: lists.shared.map(toItem), gallery, team, limit: lists.limit };
}

/**
 * POST /chats/from-template/:templateId — a new chat seeded from a template
 * (its instructions, starters, knowledge and tool limits ride every turn), or —
 * for a chat a teammate shared with your team — your own conversation with it.
 */
export async function startFromTemplate(viewer: CapabilityViewer, templateId: string): Promise<{ chatId: string; kind: 'template' | 'team'; template: { name: string; emoji: string | null; description: string; starters: string[] } | null }> {
  const assistants = await import('../assistants/assistants.service');
  try {
    const started = await assistants.startAssistantChat(viewer, templateId);
    return {
      chatId: String((started.chat as { id: string }).id),
      kind: 'template',
      template: { name: started.assistant.name, emoji: started.assistant.emoji ?? null, description: started.assistant.description ?? '', starters: started.assistant.starters ?? [] },
    };
  } catch (err) {
    if (!(err instanceof AppError && err.statusCode === 404) || viewer.isChild) throw reworded(err);
  }
  // Not a template the caller can see — maybe a chat a teammate shared with their team.
  try {
    const { chatId } = await openNamedAgentThread(viewer, templateId);
    return { chatId, kind: 'team', template: null };
  } catch (err) {
    if (err instanceof AppError && (err.statusCode === 404 || err.statusCode === 403)) throw new AppError(404, 'Template not found');
    throw reworded(err);
  }
}
