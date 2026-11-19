/**
 * Assistants (CHAT-11) — API client.
 *
 *   GET    /crossmodel/assistants                 → { mine, shared, limit }
 *   GET    /crossmodel/assistants/gallery         → { items, total, offset, limit, nextOffset }  (q, offset, limit)
 *   GET    /crossmodel/assistants/meta            → builder metadata (bounds, tool groups, documents, workspaces; models for admins)
 *   GET    /crossmodel/assistants/groups          → { groups }
 *   POST   /crossmodel/assistants                 → the new assistant (201)
 *   GET    /crossmodel/assistants/:id             → one assistant
 *   PATCH  /crossmodel/assistants/:id             → the edited assistant
 *   DELETE /crossmodel/assistants/:id
 *   POST   /crossmodel/assistants/:id/duplicate   → your copy (201)
 *   GET    /crossmodel/assistants/:id/shares      → { shares }
 *   POST   /crossmodel/assistants/:id/shares      → { shares, visibility }  ({ email } or { groupId })
 *   DELETE /crossmodel/assistants/:id/shares/:sid → { shares }
 *   POST   /crossmodel/assistants/:id/chats       → { chat, assistant } (201)
 *
 * Every route is scoped server-side by ownership or share. The `model` field is
 * present only in an admin's responses (owner decision 2026-11-19: model
 * choice is admin-only) — never send it as a non-admin.
 */

import apiClient from '../api-client';

export type AssistantVisibility = 'private' | 'shared' | 'org';

export interface AssistantToolGroup {
  id: string;
  label: string;
  description: string;
}

export interface AssistantKnowledgeItem {
  id: string;
  name: string;
  mimeType: string;
  status: string;
}

export interface AssistantSummary {
  id: string;
  name: string;
  description: string;
  emoji: string | null;
  starters: string[];
  visibility: AssistantVisibility;
  knowledgeCount: number;
  /** null = the default tool set. */
  toolGroups: string[] | null;
  owner: { id: string; name: string };
  isOwner: boolean;
  canEdit: boolean;
  updatedAt: string;
  /** Admins only. */
  model?: string | null;
}

export interface Assistant extends AssistantSummary {
  instructions: string;
  createdAt: string;
  /** The owner only. */
  knowledge?: AssistantKnowledgeItem[];
  organizationId?: string | null;
}

export interface AssistantInput {
  name: string;
  description?: string;
  emoji?: string | null;
  instructions?: string;
  starters?: string[];
  knowledgeDocumentIds?: string[];
  toolGroups?: string[] | null;
  /** Admin-only. */
  model?: string | null;
  visibility?: AssistantVisibility;
  organizationId?: string | null;
}

export interface AssistantLists {
  mine: AssistantSummary[];
  shared: AssistantSummary[];
  limit: number;
}

export interface AssistantGalleryPage {
  items: AssistantSummary[];
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
}

export interface AssistantBuilderMeta {
  limits: {
    maxPerUser: number; nameMax: number; descriptionMax: number; instructionsMax: number;
    startersMax: number; starterMax: number; knowledgeMax: number; emojiMax: number;
  };
  toolGroups: AssistantToolGroup[];
  isAdmin: boolean;
  documents: AssistantKnowledgeItem[];
  workspaces: Array<{ id: string; name: string; personal: boolean }>;
  /** Admins only. */
  models?: Array<{ spec: string; name: string; source: 'builtin' | 'registry'; vision: boolean }>;
}

export interface AssistantShare {
  id: string;
  type: 'user' | 'group';
  user?: { id: string; name: string; email: string };
  group?: { id: string; name: string };
  createdAt: string;
}

export interface ShareableGroup {
  id: string;
  name: string;
  workspace: string;
  memberCount: number;
}

/** What "Start chat" returns. */
export interface AssistantChatStart {
  chat: { id: string; title: string; projectId?: string | null; assistantId: string; [k: string]: unknown };
  assistant: { id: string; name: string; emoji: string | null; description: string; starters: string[] };
}

const enc = encodeURIComponent;

export const assistantsApi = {
  list: async (): Promise<AssistantLists> => (await apiClient.get('/crossmodel/assistants')).data.data,

  gallery: async (params: { q?: string; offset?: number; limit?: number } = {}): Promise<AssistantGalleryPage> => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.offset) qs.set('offset', String(params.offset));
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs}` : '';
    return (await apiClient.get(`/crossmodel/assistants/gallery${suffix}`)).data.data;
  },

  meta: async (): Promise<AssistantBuilderMeta> => (await apiClient.get('/crossmodel/assistants/meta')).data.data,

  groups: async (): Promise<ShareableGroup[]> => (await apiClient.get('/crossmodel/assistants/groups')).data.data.groups,

  get: async (id: string): Promise<Assistant> => (await apiClient.get(`/crossmodel/assistants/${enc(id)}`)).data.data,

  create: async (input: AssistantInput): Promise<Assistant> => (await apiClient.post('/crossmodel/assistants', input)).data.data,

  update: async (id: string, patch: Partial<AssistantInput>): Promise<Assistant> =>
    (await apiClient.patch(`/crossmodel/assistants/${enc(id)}`, patch)).data.data,

  remove: async (id: string): Promise<void> => { await apiClient.delete(`/crossmodel/assistants/${enc(id)}`); },

  duplicate: async (id: string): Promise<Assistant> => (await apiClient.post(`/crossmodel/assistants/${enc(id)}/duplicate`)).data.data,

  shares: async (id: string): Promise<AssistantShare[]> => (await apiClient.get(`/crossmodel/assistants/${enc(id)}/shares`)).data.data.shares,

  share: async (id: string, target: { email: string } | { groupId: string }): Promise<{ shares: AssistantShare[]; visibility: AssistantVisibility }> =>
    (await apiClient.post(`/crossmodel/assistants/${enc(id)}/shares`, target)).data.data,

  unshare: async (id: string, shareId: string): Promise<{ shares: AssistantShare[] }> =>
    (await apiClient.delete(`/crossmodel/assistants/${enc(id)}/shares/${enc(shareId)}`)).data.data,

  startChat: async (id: string): Promise<AssistantChatStart> => (await apiClient.post(`/crossmodel/assistants/${enc(id)}/chats`)).data.data,
};

/**
 * The server's own sentence for a refused request (its `error`, or the first
 * zod issue on a 400 "Validation error"), else the fallback.
 */
export function assistantApiErrorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown; details?: Array<{ message?: unknown }> } } })?.response?.data;
  if (data?.error === 'Validation error') {
    const detail = data.details?.find((d) => typeof d?.message === 'string')?.message;
    if (typeof detail === 'string' && detail) return detail;
  }
  if (typeof data?.error === 'string' && data.error) return data.error;
  return fallback;
}
