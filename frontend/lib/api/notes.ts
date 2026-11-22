/**
 * Notes (CHAT-15) — API client.
 *
 *   GET    /crossmodel/notes                                  → { notes, folders, tags, total, limits }  (q, folder, tag, pinned, archived, limit)
 *   POST   /crossmodel/notes                                  → the new note (201)
 *   GET    /crossmodel/notes/:id                              → one note (body + attached chats)
 *   PUT    /crossmodel/notes/:id                              → the saved note — a stale content save is a 409 { code: 'note_conflict', current }
 *   DELETE /crossmodel/notes/:id
 *   GET    /crossmodel/notes/:id/revisions                    → { current, revisions }
 *   GET    /crossmodel/notes/:id/revisions/:revisionId        → one revision + the version before it
 *   POST   /crossmodel/notes/:id/revisions/:revisionId/restore → the note (restored as a new revision)
 *   POST   /crossmodel/notes/:id/undo                         → the note (one of Digby's edits undone)
 *   GET    /crossmodel/chats/:id/notes                        → { role, notes, max }  (role 'reader' = a member of a shared chat)
 *   GET    /crossmodel/chats/:id/notes/:noteId                → one attached note (read-only for members)
 *   POST   /crossmodel/chats/:id/notes                        → { role, notes, max }  ({ noteId })
 *   DELETE /crossmodel/chats/:id/notes/:noteId                → { role, notes, max }
 *
 * Every route is owner-only server-side, and refused for Digby Kids accounts.
 */

import apiClient from '../api-client';

export interface NoteSummary {
  id: string;
  title: string;
  folder: string | null;
  tags: string[];
  pinned: boolean;
  archived: boolean;
  version: number;
  createdVia: 'user' | 'assistant' | string;
  excerpt: string;
  bodyChars: number;
  attachedChatCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface NoteDetail extends NoteSummary {
  body: string;
  attachedChats: Array<{ chatId: string; title: string }>;
}

export interface NotesLimits {
  titleMax: number;
  bodyMax: number;
  tagsMax: number;
  folderMax: number;
  attachmentsPerChat: number;
}

export interface NotesList {
  notes: NoteSummary[];
  folders: string[];
  tags: string[];
  total: number;
  limits: NotesLimits;
}

export type NoteRevisionSource = 'create' | 'user' | 'assistant' | 'restore';

export interface NoteRevisionSummary {
  id: string;
  version: number;
  source: NoteRevisionSource | string;
  summary: string | null;
  chatId: string | null;
  title: string;
  bodyChars: number;
  createdAt: string;
}

export interface NoteRevisionDetail extends NoteRevisionSummary {
  body: string;
  previous: { version: number; title: string; body: string } | null;
}

export interface ChatNotesList {
  role: 'owner' | 'reader';
  notes: NoteSummary[];
  max: number;
}

export interface ListNotesParams {
  q?: string;
  folder?: string;
  tag?: string;
  pinned?: boolean;
  archived?: boolean;
  limit?: number;
}

export interface NoteInput {
  title?: string;
  body?: string;
  folder?: string | null;
  tags?: string[];
  pinned?: boolean;
}

export interface NoteUpdate extends NoteInput {
  archived?: boolean;
  expectedVersion?: number;
}

const enc = encodeURIComponent;

/** The current note a 409 `note_conflict` carries, or null for any other error. */
export function noteConflictOf(err: unknown): NoteDetail | null {
  const r = (err as { response?: { status?: number; data?: { code?: string; current?: NoteDetail } } })?.response;
  return r?.status === 409 && r.data?.code === 'note_conflict' && r.data.current ? r.data.current : null;
}

/** The server's error sentence (AppError / validation), or null. */
export function noteErrorMessage(err: unknown): string | null {
  const d = (err as { response?: { data?: { error?: string; details?: Array<{ message?: string }> } } })?.response?.data;
  return d?.details?.[0]?.message ?? d?.error ?? null;
}

export const notesApi = {
  list: async (params: ListNotesParams = {}): Promise<NotesList> => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.folder) qs.set('folder', params.folder);
    if (params.tag) qs.set('tag', params.tag);
    if (params.pinned) qs.set('pinned', 'true');
    if (params.archived) qs.set('archived', 'true');
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs}` : '';
    return (await apiClient.get(`/crossmodel/notes${suffix}`)).data.data;
  },

  create: async (input: NoteInput): Promise<NoteDetail> => (await apiClient.post('/crossmodel/notes', input)).data.data,

  get: async (id: string): Promise<NoteDetail> => (await apiClient.get(`/crossmodel/notes/${enc(id)}`)).data.data,

  update: async (id: string, patch: NoteUpdate): Promise<NoteDetail> => (await apiClient.put(`/crossmodel/notes/${enc(id)}`, patch)).data.data,

  remove: async (id: string): Promise<void> => { await apiClient.delete(`/crossmodel/notes/${enc(id)}`); },

  revisions: async (id: string): Promise<{ current: number; revisions: NoteRevisionSummary[] }> =>
    (await apiClient.get(`/crossmodel/notes/${enc(id)}/revisions`)).data.data,

  revision: async (id: string, revisionId: string): Promise<NoteRevisionDetail> =>
    (await apiClient.get(`/crossmodel/notes/${enc(id)}/revisions/${enc(revisionId)}`)).data.data,

  restore: async (id: string, revisionId: string, expectedVersion?: number): Promise<NoteDetail> =>
    (await apiClient.post(`/crossmodel/notes/${enc(id)}/revisions/${enc(revisionId)}/restore`, expectedVersion ? { expectedVersion } : {})).data.data,

  undo: async (id: string, version: number): Promise<NoteDetail> => (await apiClient.post(`/crossmodel/notes/${enc(id)}/undo`, { version })).data.data,

  chatNotes: async (chatId: string): Promise<ChatNotesList> => (await apiClient.get(`/crossmodel/chats/${enc(chatId)}/notes`)).data.data,

  /** One note attached to a chat — readable by the chat's owner and, read-only, by a member of the owner's shared chat. */
  chatNote: async (chatId: string, noteId: string): Promise<NoteDetail> => (await apiClient.get(`/crossmodel/chats/${enc(chatId)}/notes/${enc(noteId)}`)).data.data,

  attach: async (chatId: string, noteId: string): Promise<ChatNotesList> => (await apiClient.post(`/crossmodel/chats/${enc(chatId)}/notes`, { noteId })).data.data,

  detach: async (chatId: string, noteId: string): Promise<ChatNotesList> => (await apiClient.delete(`/crossmodel/chats/${enc(chatId)}/notes/${enc(noteId)}`)).data.data,
};
