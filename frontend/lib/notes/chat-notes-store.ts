'use client';

/**
 * Notes (CHAT-15) — the notes attached to each open chat, shared by the
 * composer's "attach a note" picker and the attached-notes bar above the
 * composer (two components, one truth: attaching from the picker updates the
 * bar at once). A tiny external store keyed by chat id (useSyncExternalStore).
 */

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { notesApi, type ChatNotesList } from '@/lib/api/notes';

export interface ChatNotesState {
  data: ChatNotesList | null;
  loading: boolean;
  error: boolean;
}

const EMPTY: ChatNotesState = { data: null, loading: false, error: false };
const states = new Map<string, ChatNotesState>();
const listeners = new Set<() => void>();

function set(chatId: string, next: ChatNotesState): void {
  states.set(chatId, next);
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export async function loadChatNotes(chatId: string): Promise<void> {
  const prev = states.get(chatId) ?? EMPTY;
  set(chatId, { ...prev, loading: true, error: false });
  try {
    set(chatId, { data: await notesApi.chatNotes(chatId), loading: false, error: false });
  } catch {
    set(chatId, { data: prev.data, loading: false, error: true });
  }
}

export async function attachChatNote(chatId: string, noteId: string): Promise<ChatNotesList> {
  const data = await notesApi.attach(chatId, noteId);
  set(chatId, { data, loading: false, error: false });
  return data;
}

export async function detachChatNote(chatId: string, noteId: string): Promise<ChatNotesList> {
  const data = await notesApi.detach(chatId, noteId);
  set(chatId, { data, loading: false, error: false });
  return data;
}

/** Tests only. */
export function __resetChatNotesStore(): void {
  states.clear();
  for (const l of listeners) l();
}

/** The notes attached to `chatId` (loaded on first use). null chat → the empty state. */
export function useChatNotes(chatId: string | null | undefined): ChatNotesState & { reload: () => void } {
  const getSnapshot = useCallback(() => (chatId ? states.get(chatId) ?? EMPTY : EMPTY), [chatId]);
  const state = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY);
  useEffect(() => {
    if (chatId && !states.has(chatId)) void loadChatNotes(chatId);
  }, [chatId]);
  const reload = useCallback(() => { if (chatId) void loadChatNotes(chatId); }, [chatId]);
  return { ...state, reload };
}
