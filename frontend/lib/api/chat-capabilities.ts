/**
 * Chat capabilities (F1, owner 2026-11-22: "everything is a chat") — API client.
 *
 *   GET    /crossmodel/chats/:id/capabilities          → ChatCapabilities (owner-only; kids refused)
 *   POST   /crossmodel/chats/:id/capabilities          → ChatCapabilities after the change ({ kind, … })
 *   GET    /crossmodel/templates                       → TemplateLists (mine, shared, gallery, team)
 *   POST   /crossmodel/chats/from-template/:templateId → { chatId, kind, template } (201)
 *
 * Users only ever see CHATS: a template, people who can reach a chat, the
 * inbox & calendar watch, sharing with a team and background work are all
 * settings of a chat (the side panel's Settings tab). The server never sends
 * internal ids a user does not need (admins in Debug mode get `debug`).
 */

import apiClient from '../api-client';

export const REACH_PROVIDERS = ['slack', 'teams', 'meetings', 'email', 'whatsapp', 'imessage'] as const;
export type ReachProvider = (typeof REACH_PROVIDERS)[number];
/** The places a chat connects itself; email / WhatsApp / iMessage are set up once for the account. */
export const PER_CHAT_REACH: readonly ReachProvider[] = ['slack', 'teams', 'meetings'];

export const INBOX_SOURCES = ['mail', 'calendar', 'documents'] as const;
export type InboxSource = (typeof INBOX_SOURCES)[number];

export type CapabilityBlock =
  | 'supervisor' | 'coding' | 'archived' | 'linked_chat' | 'kid' | 'ghost' | 'shared'
  | 'switched_off' | 'not_set_up' | 'no_team' | 'not_connected';

export interface ReachChannel {
  id: string;
  name: string;
  mode: 'mentions' | 'watch';
}

export interface ReachEntry {
  available: boolean;
  enabled: boolean;
  unavailableReason?: CapabilityBlock;
  details: {
    /** Slack / Teams: the channels this chat is in. */
    channels?: ReachChannel[];
    /** Meetings: joins from the calendar on its own. */
    autoJoin?: boolean;
    /** Email / WhatsApp / iMessage: set up once for the account. */
    scope?: 'account';
    manageHref?: string;
    /** Admins only, when the instance has not set it up. */
    howToSetUp?: string;
    setupHref?: string;
  };
}

export interface TemplateRef {
  id: string;
  name: string;
  emoji: string | null;
}

export type TemplateVisibility = 'private' | 'shared' | 'org';

export interface ChatCapabilities {
  chatId: string;
  eligible: boolean;
  reasonIfNot?: CapabilityBlock;
  template: {
    available: boolean;
    startedFrom: TemplateRef | null;
    saved: (TemplateRef & { visibility: TemplateVisibility }) | null;
    limit: number;
  };
  reach: Record<ReachProvider, ReachEntry>;
  inboxWatch: {
    available: boolean;
    enabled: boolean;
    unavailableReason?: CapabilityBlock;
    sources: Record<InboxSource, { on: boolean; providers: string[] }>;
    connected: boolean;
    openItems: number;
  };
  team: {
    available: boolean;
    published: boolean;
    unavailableReason?: CapabilityBlock;
    orgId?: string;
    role?: 'owner';
    organization?: { id: string; name: string } | null;
    targets: Array<{ id: string; name: string }>;
    everyone: boolean;
  };
  background: {
    status: 'active' | 'paused' | 'stopped';
    schedules: Array<{ id: string; prompt: string; kind: 'once' | 'recurring'; enabled: boolean; nextRunAt: string | null }>;
  };
  identity?: { name: string };
  debug?: { identityId: string | null; templateId: string | null };
}

export type CapabilityKind =
  | 'template.save' | 'template.share'
  | 'reach.connect' | 'reach.disconnect'
  | 'inbox_watch.enable' | 'inbox_watch.disable'
  | 'team.publish' | 'team.unpublish'
  | 'background.pause' | 'background.resume'
  | 'identity.rename';

export interface CapabilityChange {
  kind: CapabilityKind;
  name?: string;
  description?: string;
  emoji?: string | null;
  starters?: string[];
  templateId?: string;
  email?: string;
  groupId?: string;
  gallery?: boolean;
  organizationId?: string;
  provider?: ReachProvider;
  workspaceId?: string;
  channelId?: string;
  channelName?: string | null;
  mode?: 'mentions' | 'watch';
  bindingId?: string;
  sources?: Partial<Record<InboxSource, boolean>>;
  everyone?: boolean;
}

export interface TemplateItem {
  id: string;
  /** 'team' = a chat a teammate shared with your team (opens your own conversation with it). */
  kind: 'template' | 'team';
  name: string;
  emoji: string | null;
  description: string;
  starters: string[];
  ownerName: string;
  isOwner: boolean;
  visibility?: TemplateVisibility;
  organization?: { id: string; name: string } | null;
}

export interface TemplateLists {
  mine: TemplateItem[];
  shared: TemplateItem[];
  gallery: TemplateItem[];
  team: TemplateItem[];
  limit: number;
}

export interface StartedFromTemplate {
  chatId: string;
  kind: 'template' | 'team';
  template: { name: string; emoji: string | null; description: string; starters: string[] } | null;
}

const enc = encodeURIComponent;

export const chatCapabilitiesApi = {
  get: async (chatId: string): Promise<ChatCapabilities> =>
    (await apiClient.get(`/crossmodel/chats/${enc(chatId)}/capabilities`)).data.data,

  change: async (chatId: string, change: CapabilityChange): Promise<ChatCapabilities> =>
    (await apiClient.post(`/crossmodel/chats/${enc(chatId)}/capabilities`, change)).data.data,

  templates: async (): Promise<TemplateLists> => (await apiClient.get('/crossmodel/templates')).data.data,

  startFromTemplate: async (templateId: string): Promise<StartedFromTemplate> =>
    (await apiClient.post(`/crossmodel/chats/from-template/${enc(templateId)}`)).data.data,
};

/** The server's refusal sentence (already in chat words), else null. */
export function capabilityErrorMessage(err: unknown): string | null {
  const e = err as { response?: { data?: { error?: unknown } }; message?: unknown } | null;
  const msg = e?.response?.data?.error;
  return typeof msg === 'string' && msg.trim() ? msg : null;
}
