/**
 * Notes API (/api/digby/notes) — mirrors frontend/lib/api/notes.ts.
 */

import type { DigbyApiClient, ApiEnvelope } from './client';

export interface NoteSummary {
  id: string;
  title: string;
  folder: string | null;
  tags: string[];
  pinned: boolean;
  archived: boolean;
  version: number;
  createdVia: string;
  excerpt: string;
  bodyChars: number;
  attachedChatCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface NoteDetail extends NoteSummary {
  body: string;
  attachedChats?: Array<{ chatId: string; title: string }>;
}

export interface NotesList {
  notes: NoteSummary[];
  folders: string[];
  tags: string[];
  total: number;
}

export interface NoteInput {
  title?: string;
  body?: string;
  folder?: string | null;
  tags?: string[];
  pinned?: boolean;
  archived?: boolean;
}

export interface AttachedNoteItem {
  id: string;
  title: string;
  folder: string | null;
  tags: string[];
  version: number;
  bodyChars: number;
  attachedAt?: string;
  updatedAt?: string;
}

export interface ChatNotesList {
  notes: AttachedNoteItem[];
}

export function fetchNotes(client: DigbyApiClient) {
  return {
    async list(params?: { q?: string; folder?: string; pinned?: boolean; archived?: boolean; limit?: number }): Promise<NotesList> {
      const parts: string[] = [];
      if (params?.q?.trim()) parts.push(`q=${encodeURIComponent(params.q.trim())}`);
      if (params?.folder) parts.push(`folder=${encodeURIComponent(params.folder)}`);
      if (params?.pinned) parts.push('pinned=true');
      if (params?.archived) parts.push('archived=true');
      if (params?.limit != null) parts.push(`limit=${params.limit}`);
      const qs = parts.join('&');
      const res = await client.request<ApiEnvelope<NotesList>>(
        qs ? `/api/digby/notes?${qs}` : '/api/digby/notes'
      );
      return res.data;
    },

    async get(id: string): Promise<NoteDetail> {
      const res = await client.request<ApiEnvelope<NoteDetail>>(
        `/api/digby/notes/${encodeURIComponent(id)}`
      );
      return res.data;
    },

    async create(input: NoteInput): Promise<NoteDetail> {
      const res = await client.request<ApiEnvelope<NoteDetail>>('/api/digby/notes', {
        method: 'POST',
        body: input,
      });
      return res.data;
    },

    async update(id: string, patch: NoteInput): Promise<NoteDetail> {
      const res = await client.request<ApiEnvelope<NoteDetail>>(
        `/api/digby/notes/${encodeURIComponent(id)}`,
        { method: 'PUT', body: patch }
      );
      return res.data;
    },

    async remove(id: string): Promise<void> {
      await client.request<ApiEnvelope<unknown>>(
        `/api/digby/notes/${encodeURIComponent(id)}`,
        { method: 'DELETE' }
      );
    },

    /** POST /api/digby/notes/:id/undo — undo Digby's latest edit when version matches. */
    async undo(id: string, version: number): Promise<NoteDetail> {
      const res = await client.request<ApiEnvelope<NoteDetail>>(
        `/api/digby/notes/${encodeURIComponent(id)}/undo`,
        { method: 'POST', body: { version } }
      );
      return res.data;
    },

    /** GET /api/digby/chats/:chatId/notes — notes attached to a chat (CHAT-15). */
    async listForChat(chatId: string): Promise<AttachedNoteItem[]> {
      const res = await client.request<ApiEnvelope<ChatNotesList | AttachedNoteItem[]>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/notes`
      );
      const d = res.data;
      if (Array.isArray(d)) return d;
      return Array.isArray(d?.notes) ? d.notes : [];
    },

    /** POST /api/digby/chats/:chatId/notes — attach a note to a chat (CHAT-15). */
    async attachToChat(chatId: string, noteId: string): Promise<AttachedNoteItem[]> {
      const res = await client.request<ApiEnvelope<ChatNotesList | AttachedNoteItem[]>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/notes`,
        { method: 'POST', body: { noteId } }
      );
      const d = res.data;
      if (Array.isArray(d)) return d;
      return Array.isArray(d?.notes) ? d.notes : [];
    },

    /** DELETE /api/digby/chats/:chatId/notes/:noteId — detach a note from a chat. */
    async detachFromChat(chatId: string, noteId: string): Promise<AttachedNoteItem[]> {
      const res = await client.request<ApiEnvelope<ChatNotesList | AttachedNoteItem[]>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/notes/${encodeURIComponent(noteId)}`,
        { method: 'DELETE' }
      );
      const d = res.data;
      if (Array.isArray(d)) return d;
      return Array.isArray(d?.notes) ? d.notes : [];
    },
  };
}
