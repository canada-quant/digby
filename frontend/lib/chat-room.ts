'use client';

/**
 * CHAT-14 — the LIVE ROOM of a shared conversation, client side.
 *
 * ONE EventSource per open shared chat to GET /crossmodel/chats/:id/live (the
 * server's chat-room bus). The wire carries hints and presence, never message
 * content:
 *   - `activity` (a message landed, a run started / finished, a message was
 *     queued) → the host re-reads the chat through its normal authorized GET
 *     and attaches to the run's existing SSE stream (CodeSessionView
 *     resyncActive) — so a member sees the assistant stream exactly as the
 *     owner's own tab does;
 *   - `presence` → who has the chat open / is typing;
 *   - `members` → the people list or a role changed (refetch it);
 *   - `removed` (terminal) → this viewer lost access; the stream closes.
 *
 * Presence is a bounded heartbeat: POST /chats/:id/presence every 15 s while
 * the tab is open (the server forgets a viewer 35 s after their last beat),
 * and a throttled `typing` beat while the composer is used (the server
 * forgets typing after 7 s).
 *
 * The state lives in a tiny module store (useSyncExternalStore) so the chat
 * header can render presence without the page re-rendering on every beat —
 * the view that owns the stream WRITES it, the header READS it.
 *
 * This module lives in lib/ (NOT page.tsx) on purpose: the page holds no
 * stream machinery (the C3 retirement pin forbids `new EventSource(` there).
 */

import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { sharedChatsApi, type PresenceViewer, type SharedChatViewerRole } from '@/lib/api/shared-chats';

export interface ChatRoomState {
  /** The live stream is open. */
  connected: boolean;
  /** The viewer's relation to the chat (from the stream's ready frame). */
  role: SharedChatViewerRole | null;
  /** Who has the chat open right now (the viewer included). */
  viewers: PresenceViewer[];
  /** Bumped on every `members` frame — the people list should be refetched. */
  membersVersion: number;
  /** The viewer was removed (or left in another tab): read-only, then gone. */
  removed: boolean;
}

/** The window event the page dispatches on a `chat.shared` push (the sidebar group and an open view re-read). */
export const SHARED_CHATS_CHANGED_EVENT = 'digby:shared-chats-changed';

/** Heartbeat cadence (the server's presence TTL is sized for it). */
export const PRESENCE_HEARTBEAT_MS = 15_000;
/** At most one typing beat per this window. */
export const TYPING_BEAT_MS = 3_000;

const EMPTY: ChatRoomState = { connected: false, role: null, viewers: [], membersVersion: 0, removed: false };
const states = new Map<string, ChatRoomState>();
const listeners = new Map<string, Set<() => void>>();
/** Chats the client knows are shared (the chat GET's `shared` field, or the owner just invited someone). */
const sharedChats = new Set<string>();
const sharedListeners = new Set<() => void>();

function emit(chatId: string): void {
  for (const l of listeners.get(chatId) ?? []) l();
}

/** Read the room state of a chat (EMPTY when no stream is open). */
export function getChatRoomState(chatId: string | null | undefined): ChatRoomState {
  return (chatId && states.get(chatId)) || EMPTY;
}

/** Merge a patch into a chat's room state and notify its readers. */
export function patchChatRoomState(chatId: string, patch: Partial<ChatRoomState>): void {
  states.set(chatId, { ...getChatRoomState(chatId), ...patch });
  emit(chatId);
}

/** Drop a chat's room state (its stream closed). */
export function clearChatRoomState(chatId: string): void {
  states.delete(chatId);
  emit(chatId);
}

/** Subscribe a component to one chat's room state. */
export function useChatRoomState(chatId: string | null | undefined): ChatRoomState {
  const subscribe = useCallback((cb: () => void) => {
    if (!chatId) return () => {};
    let set = listeners.get(chatId);
    if (!set) { set = new Set(); listeners.set(chatId, set); }
    set.add(cb);
    return () => { set!.delete(cb); };
  }, [chatId]);
  return useSyncExternalStore(subscribe, () => getChatRoomState(chatId), () => EMPTY);
}

/** Mark (or unmark) a chat as shared — enables its live room in an open view. */
export function markChatShared(chatId: string, shared = true): void {
  const had = sharedChats.has(chatId);
  if (shared) sharedChats.add(chatId); else sharedChats.delete(chatId);
  if (had !== shared) for (const l of sharedListeners) l();
}

/** Is this chat known to be shared? (reactive) */
export function useChatMarkedShared(chatId: string | null | undefined): boolean {
  const subscribe = useCallback((cb: () => void) => { sharedListeners.add(cb); return () => { sharedListeners.delete(cb); }; }, []);
  return useSyncExternalStore(subscribe, () => !!chatId && sharedChats.has(chatId), () => false);
}

/** The room's SSE URL (EventSource cannot set headers — the token rides ?token=). Exported for tests. */
export function chatRoomUrl(apiBase: string, chatId: string, token: string | null): string {
  const params = new URLSearchParams(token ? { token } : {});
  const qs = params.toString();
  return `${apiBase}/crossmodel/chats/${encodeURIComponent(chatId)}/live${qs ? `?${qs}` : ''}`;
}

/** Pure: the people to name in the presence line — everyone but the viewer, typing first. */
export function presenceOthers(viewers: PresenceViewer[], viewerId: string | null | undefined): { typing: PresenceViewer[]; viewing: PresenceViewer[] } {
  const others = viewers.filter((v) => v.userId !== viewerId);
  return { typing: others.filter((v) => v.state === 'typing'), viewing: others.filter((v) => v.state !== 'typing') };
}

export type ChatRoomActivity = 'message' | 'queued' | 'run_started' | 'run_finished';

/**
 * Open (and own) the live room of one shared chat. Returns `noteTyping` (call
 * on composer input — throttled here) and `stopTyping` (call after a send).
 */
export function useChatRoom(opts: {
  chatId: string | null | undefined;
  enabled: boolean;
  onActivity?: (reason: ChatRoomActivity) => void;
  onMembersChanged?: () => void;
  onRemoved?: (reason: string) => void;
}): { noteTyping: () => void; stopTyping: () => void } {
  const { chatId, enabled } = opts;
  const cbs = useRef(opts);
  useEffect(() => { cbs.current = opts; });
  const lastTyping = useRef(0);

  useEffect(() => {
    if (!enabled || !chatId) return;
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    const apiBase = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';
    let token: string | null = null;
    try { token = localStorage.getItem('accessToken'); } catch { /* storage blocked */ }
    let es: EventSource | null = null;
    let closed = false;
    try {
      es = new EventSource(chatRoomUrl(apiBase, chatId, token));
    } catch {
      return;
    }
    patchChatRoomState(chatId, { connected: false, removed: false });
    es.onopen = () => patchChatRoomState(chatId, { connected: true });
    es.onmessage = (ev: MessageEvent<string>) => {
      let msg: { type?: string; data?: any } | null = null;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg) return;
      switch (msg.type) {
        case 'ready':
          patchChatRoomState(chatId, { connected: true, role: msg.data?.role ?? null, viewers: Array.isArray(msg.data?.viewers) ? msg.data.viewers : [] });
          return;
        case 'presence':
          patchChatRoomState(chatId, { viewers: Array.isArray(msg.data?.viewers) ? msg.data.viewers : [] });
          return;
        case 'activity':
          cbs.current.onActivity?.(msg.data?.reason as ChatRoomActivity);
          return;
        case 'members':
          patchChatRoomState(chatId, { membersVersion: getChatRoomState(chatId).membersVersion + 1 });
          cbs.current.onMembersChanged?.();
          return;
        case 'removed':
          closed = true;
          es?.close();
          patchChatRoomState(chatId, { connected: false, removed: true, viewers: [] });
          cbs.current.onRemoved?.(String(msg.data?.reason ?? 'removed'));
          return;
        default:
          return; // forward-compat
      }
    };
    es.onerror = () => {
      // EventSource retries on its own; presence beats keep this viewer listed.
      if (!closed) patchChatRoomState(chatId, { connected: false });
    };
    const beat = () => { void sharedChatsApi.presence(chatId).catch(() => undefined); };
    const timer = setInterval(beat, PRESENCE_HEARTBEAT_MS);
    return () => {
      clearInterval(timer);
      if (!closed) es?.close();
      clearChatRoomState(chatId);
    };
  }, [chatId, enabled]);

  const noteTyping = useCallback(() => {
    if (!enabled || !chatId) return;
    const now = Date.now();
    if (now - lastTyping.current < TYPING_BEAT_MS) return;
    lastTyping.current = now;
    void sharedChatsApi.presence(chatId, true).catch(() => undefined);
  }, [chatId, enabled]);

  const stopTyping = useCallback(() => {
    if (!enabled || !chatId || !lastTyping.current) return;
    lastTyping.current = 0;
    void sharedChatsApi.presence(chatId, false).catch(() => undefined);
  }, [chatId, enabled]);

  return { noteTyping, stopTyping };
}
