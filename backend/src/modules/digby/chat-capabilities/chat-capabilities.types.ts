/**
 * F1 chat capabilities (owner 2026-11-22: "everything is a chat") — the
 * contract types. LEAF: no imports beyond other leaves, so the route schemas,
 * the service, the tests and lane F3 (Digby suggests + its tools) all read the
 * same vocabulary.
 *
 * A chat can carry these capabilities (all optional, all off by default):
 *   template       save this chat as a template / start a new chat from one /
 *                  share a template (backed by the Assistant model)
 *   reach          let others reach this chat — Slack / Teams channels,
 *                  meetings; email / WhatsApp / iMessage are ACCOUNT-level
 *                  channels (each external conversation starts its own chat)
 *   inboxWatch     watch my inbox & calendar (the proactive scans)
 *   team           share with my team (team publishing with roles)
 *   background     pause / resume background work for this chat
 *
 * The first time reach / inboxWatch / team is turned on, the PROTECTED
 * IDENTITY is created underneath (a NamedAgent whose home chat is this chat).
 * Users never see that noun: the identity is "the name others see".
 */

export const CHAT_CAPABILITY_KINDS = [
  'template.save',
  'template.share',
  'reach.connect',
  'reach.disconnect',
  'inbox_watch.enable',
  'inbox_watch.disable',
  'team.publish',
  'team.unpublish',
  'background.pause',
  'background.resume',
  /** Extension (not in the first contract): change the name others see. */
  'identity.rename',
  /**
   * Extension: send this chat to ONE meeting now, by its join link
   * (Google Meet, Zoom, Microsoft Teams). Meetings turn on for the chat first.
   * Other people are in that meeting — an EXTERNAL change.
   */
  'meeting.join',
] as const;
export type ChatCapabilityKind = (typeof CHAT_CAPABILITY_KINDS)[number];

/**
 * What a capability change does for non-UI callers (in-loop tools and the
 * platform API):
 *   off       turns something off or pauses it — allowed on every run;
 *   on        turns something on for the owner's own use;
 *   external  lets other people reach this chat or a template (or sends it into
 *             a meeting) — owner's own session (JWT) only on the platform API.
 */
export type ChatCapabilityDirection = 'off' | 'on' | 'external';
export const CHAT_CAPABILITY_EXTERNAL_KINDS: readonly ChatCapabilityKind[] = Object.freeze(['reach.connect', 'team.publish', 'template.share', 'meeting.join']);
export const CHAT_CAPABILITY_OFF_KINDS: readonly ChatCapabilityKind[] = Object.freeze(['reach.disconnect', 'inbox_watch.disable', 'team.unpublish', 'background.pause']);

/** The direction of one change kind (pure; an unknown kind reads as 'external' — the strictest). */
export function chatCapabilityDirection(kind: unknown): ChatCapabilityDirection {
  const k = String(kind ?? '') as ChatCapabilityKind;
  if (CHAT_CAPABILITY_OFF_KINDS.includes(k)) return 'off';
  if ((CHAT_CAPABILITY_KINDS as readonly string[]).includes(k) && !CHAT_CAPABILITY_EXTERNAL_KINDS.includes(k)) return 'on';
  return 'external';
}

/** Every way others can reach a chat. Slack / Teams / meetings are PER CHAT; the rest are account-level channels. */
export const REACH_PROVIDERS = ['slack', 'teams', 'meetings', 'email', 'whatsapp', 'imessage'] as const;
export type ReachProvider = (typeof REACH_PROVIDERS)[number];
/** The providers a chat binds itself (the others are set up once per account). */
export const PER_CHAT_REACH: readonly ReachProvider[] = Object.freeze(['slack', 'teams', 'meetings']);

export const INBOX_SOURCES = ['mail', 'calendar', 'documents'] as const;
export type InboxSource = (typeof INBOX_SOURCES)[number];

/** Why a whole chat (or one section) cannot carry a capability. Stable codes — the UI owns the words. */
export type ChatCapabilityBlock =
  /** A Fleet / project supervisor chat. */
  | 'supervisor'
  /** A coding session (a chat with a workspace). */
  | 'coding'
  /** An archived chat. */
  | 'archived'
  /** A chat that belongs to another chat's identity (a channel thread, a meeting chat, a teammate's own thread). */
  | 'linked_chat'
  /** A Digby Kids account. */
  | 'kid'
  /** A ghost chat (private): nothing about it leaves this account. */
  | 'ghost'
  /** A live shared conversation (people were invited into it). */
  | 'shared'
  /** The instance's operator switched background work for chats off (NAMED_AGENTS_DISABLED). */
  | 'switched_off'
  /** This instance has not set the feature up. */
  | 'not_set_up'
  /** The owner is not in a team they could share to. */
  | 'no_team'
  /** Nothing to share: no connected mail / calendar / documents. */
  | 'not_connected';

export interface ReachEntry {
  /** The instance offers it AND this chat may use it. */
  available: boolean;
  /** On for this chat (Slack / Teams: at least one channel; meetings: on; account channels: paired and on). */
  enabled: boolean;
  /** Why it is not available (absent when available). */
  unavailableReason?: ChatCapabilityBlock;
  details: Record<string, unknown>;
}

export interface TemplateRef {
  id: string;
  name: string;
  emoji: string | null;
}

export interface ChatCapabilitiesDto {
  chatId: string;
  eligible: boolean;
  reasonIfNot?: ChatCapabilityBlock;
  template: {
    available: boolean;
    /** The template this chat was started from (still visible to the caller), else null. */
    startedFrom: TemplateRef | null;
    /** The template last saved from this chat (still the caller's own), else null. */
    saved: (TemplateRef & { visibility: 'private' | 'shared' | 'org' }) | null;
    /** How many templates the caller may own. */
    limit: number;
  };
  reach: Record<ReachProvider, ReachEntry>;
  inboxWatch: {
    available: boolean;
    enabled: boolean;
    unavailableReason?: ChatCapabilityBlock;
    /** Per source: switched on for this chat, and which providers can be read now. */
    sources: Record<InboxSource, { on: boolean; providers: string[] }>;
    /** At least one source has a connected provider. */
    connected: boolean;
    /** Open items it found (deadlines, meetings to prepare, follow-ups, decisions). */
    openItems: number;
  };
  team: {
    available: boolean;
    published: boolean;
    unavailableReason?: ChatCapabilityBlock;
    orgId?: string;
    /** The caller's role on it (capabilities are owner-only, so always 'owner' once published). */
    role?: 'owner';
    organization?: { id: string; name: string } | null;
    /** The teams the caller can share to. */
    targets: Array<{ id: string; name: string }>;
    /** Everyone in the team can use it (the team-wide default), else only people added one by one. */
    everyone: boolean;
  };
  background: {
    status: 'active' | 'paused' | 'stopped';
    /** The chat's schedules (the managed inbox-watch pacing schedule excluded). */
    schedules: Array<{ id: string; prompt: string; kind: 'once' | 'recurring'; enabled: boolean; nextRunAt: string | null }>;
  };
  /** Present once reach / inbox watch / team was turned on: the name others see. */
  identity?: { name: string };
  /** Admins in Debug mode only: the internal ids behind this chat. */
  debug?: { identityId: string | null; templateId: string | null };
}

export interface ChatCapabilityChange {
  kind: ChatCapabilityKind;
  /** template.save */
  name?: string;
  description?: string;
  emoji?: string | null;
  starters?: string[];
  /** template.share — the template (default: the one saved from this chat). */
  templateId?: string;
  email?: string;
  groupId?: string;
  /** template.share — publish to the workspace gallery. */
  gallery?: boolean;
  /** template.share (gallery) / team.publish — the workspace / team. */
  organizationId?: string;
  /** reach.connect / reach.disconnect */
  provider?: ReachProvider;
  workspaceId?: string;
  channelId?: string;
  channelName?: string | null;
  mode?: 'mentions' | 'watch';
  /** reach.connect (meetings) — automatically join upcoming calendar events with a meeting link. */
  autoJoin?: boolean;
  /** reach.disconnect — one Slack / Teams connection (default: all of that provider). */
  bindingId?: string;
  /** inbox_watch.enable — which sources (default: every connected one of mail + calendar). */
  sources?: Partial<Record<InboxSource, boolean>>;
  /** team.publish — everyone in the team may use it (default true). */
  everyone?: boolean;
  /** meeting.join — the meeting's join link, and an optional title for its notes. */
  url?: string;
  title?: string;
}

/** One entry of GET /templates. `kind: 'team'` = a chat a teammate shared with your team (opens your own copy of the conversation). */
export interface TemplateListItem {
  id: string;
  kind: 'template' | 'team';
  name: string;
  emoji: string | null;
  description: string;
  starters: string[];
  ownerName: string;
  isOwner: boolean;
  visibility?: 'private' | 'shared' | 'org';
  organization?: { id: string; name: string } | null;
}

export interface TemplateListDto {
  mine: TemplateListItem[];
  shared: TemplateListItem[];
  gallery: TemplateListItem[];
  team: TemplateListItem[];
  limit: number;
}
