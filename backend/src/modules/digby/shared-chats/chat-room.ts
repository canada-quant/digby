/**
 * CHAT-14 — the per-chat LIVE ROOM of a shared conversation: fan-out, presence
 * and cut-off.
 *
 * WHAT TRAVELS HERE. Hints, presence and kicks — never message content:
 *   - `activity` — a message landed / a run started / a run finished / a
 *     message was queued. Every open member view answers by re-reading the
 *     chat through the normal, authorized GET and attaching to the run's
 *     existing SSE stream (GET /chats/:id/stream) when one is live. So the
 *     assistant's streaming output reaches every member through the SAME run
 *     stream the owner's own tab uses — this bus only says "look now".
 *   - `presence` — who has the chat open and who is typing (names only).
 *   - `members` — the people list, a role or the owner's settings changed.
 *   - `kick` — a member was removed (or left): every live connection of that
 *     user on that chat is closed AT ONCE, on every box (the room stream AND
 *     any run-stream attachment registered with registerMemberConnection).
 *
 * FAN-OUT is two-tier, exactly like platform/chat-events.ts: in-process
 * listeners first (synchronously), then a Redis pub/sub channel every box
 * shares so a member connected to box B hears a run that started on box A.
 * The publishing box skips its own echo. Digby Lite (REDIS_URL=memory://)
 * gets the in-process store, which is the whole deployment there.
 *
 * PRESENCE is bounded on both ends: a heartbeat lives presenceTtlMs (35 s) and
 * "typing" typingTtlMs (7 s) unless refreshed; the store is one Redis hash per
 * chat (field = user id) whose key expires 2 minutes after the last beat; a
 * snapshot names at most presenceMax people. Expired entries are dropped on
 * every read, and each live stream re-filters its last snapshot on a timer, so
 * a closed laptop disappears within one TTL even if no one else beats.
 *
 * Best-effort by design: nothing here throws into the request that calls it.
 */

import { randomUUID } from 'crypto';
import logger from '../../../utils/logger';
import { SHARED_CHAT_LIMITS } from './shared-chat-limits';

export const CHAT_ROOM_CHANNEL = 'digby:chat-room';
const PRESENCE_KEY = (chatId: string) => `chat-room:presence:${chatId}`;
const PRESENCE_KEY_TTL_SEC = 120;

export type PresenceState = 'viewing' | 'typing';

export interface PresenceEntry {
  userId: string;
  name: string;
  state: PresenceState;
  /** ms epoch the entry expires at (absolute, so every box filters alike). */
  until: number;
  /** ms epoch "typing" expires at (absent = not typing). */
  typingUntil?: number;
}

export type ChatRoomActivity = 'message' | 'queued' | 'run_started' | 'run_finished';
export type ChatRoomKickReason = 'removed' | 'left' | 'unshared';

export type ChatRoomEvent =
  | { type: 'presence'; chatId: string; viewers: PresenceEntry[]; at: string }
  | { type: 'activity'; chatId: string; reason: ChatRoomActivity; at: string }
  | { type: 'members'; chatId: string; at: string }
  | { type: 'kick'; chatId: string; userId: string; reason: ChatRoomKickReason; at: string };

type Listener = (e: ChatRoomEvent) => void;

/** The transport slice (Redis in production; injectable in tests). */
export interface ChatRoomTransport {
  publish: (channel: string, message: string) => Promise<unknown>;
  subscribe: (channel: string, onMessage: (message: string) => void) => Promise<unknown>;
}

/** The presence store slice (a Redis hash in production; injectable in tests). */
export interface PresenceStore {
  hSet: (key: string, field: string, value: string) => Promise<unknown>;
  hGetAll: (key: string) => Promise<Record<string, string>>;
  hDel: (key: string, field: string) => Promise<unknown>;
  expire: (key: string, seconds: number) => Promise<unknown>;
}

const SENDER_ID = randomUUID();
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const listenersByChat = new Map<string, Set<Listener>>();
/** chatId → userId → close callbacks (run-stream attachments + room streams of MEMBERS). */
const memberConnections = new Map<string, Map<string, Set<(reason: ChatRoomKickReason) => void>>>();

let injectedTransport: ChatRoomTransport | null = null;
let injectedPresence: PresenceStore | null = null;

/** Tests only: replace the transport and/or presence store (null restores Redis). */
export function __setChatRoomDepsForTests(deps: { transport?: ChatRoomTransport | null; presence?: PresenceStore | null } | null): void {
  injectedTransport = deps?.transport ?? null;
  injectedPresence = deps?.presence ?? null;
  bridgeUp = false;
  bridgeStarting = null;
}

/** Tests only: drop every listener, connection and bridge state. */
export function __resetChatRoomForTests(): void {
  listenersByChat.clear();
  memberConnections.clear();
  localPresence.clear();
  sharedCache.clear();
  bridgeUp = false;
  bridgeStarting = null;
}

async function appRedis(): Promise<any | null> {
  try {
    const mod = await import('../../../config/redis');
    return mod.default as any;
  } catch {
    return null;
  }
}

async function transport(): Promise<ChatRoomTransport | null> {
  if (injectedTransport) return injectedTransport;
  const client = await appRedis();
  if (!client) return null;
  return {
    publish: (channel, message) => client.publish(channel, message),
    subscribe: async (channel, onMessage) => {
      const sub = client.duplicate();
      sub.on?.('error', (err: any) => logger.warn(`chat-room: bridge subscriber error — ${err?.message ?? err}`));
      await sub.connect();
      await sub.subscribe(channel, onMessage);
    },
  };
}

// ── In-process presence fallback (a Redis outage degrades to this box only) ──
const localPresence = new Map<string, Map<string, string>>();
const localPresenceStore: PresenceStore = {
  hSet: async (key, field, value) => { let m = localPresence.get(key); if (!m) { m = new Map(); localPresence.set(key, m); } m.set(field, value); },
  hGetAll: async (key) => Object.fromEntries(localPresence.get(key) ?? []),
  hDel: async (key, field) => { localPresence.get(key)?.delete(field); },
  expire: async () => undefined,
};

async function presenceStore(): Promise<PresenceStore> {
  if (injectedPresence) return injectedPresence;
  const client = await appRedis();
  if (!client || typeof client.hSet !== 'function') return localPresenceStore;
  return {
    hSet: (key, field, value) => client.hSet(key, field, value),
    hGetAll: (key) => client.hGetAll(key),
    hDel: (key, field) => client.hDel(key, field),
    expire: (key, seconds) => client.expire(key, seconds),
  };
}

// ── Fan-out ───────────────────────────────────────────────────────────────────

function deliverLocal(event: ChatRoomEvent): void {
  if (event.type === 'kick') {
    const byUser = memberConnections.get(event.chatId);
    const closers = byUser?.get(event.userId);
    if (closers) {
      for (const close of [...closers]) {
        try { close(event.reason); } catch { /* one broken connection never breaks the cut-off */ }
      }
      byUser!.delete(event.userId);
      if (byUser!.size === 0) memberConnections.delete(event.chatId);
    }
  }
  const set = listenersByChat.get(event.chatId);
  if (!set) return;
  for (const listener of [...set]) {
    try { listener(event); } catch { /* one broken subscriber never breaks the fan-out */ }
  }
}

let bridgeStarting: Promise<void> | null = null;
let bridgeUp = false;

function startBridge(): Promise<void> {
  if (bridgeUp) return Promise.resolve();
  if (bridgeStarting) return bridgeStarting;
  bridgeStarting = (async () => {
    const t = await transport();
    if (!t) throw new Error('no transport');
    await t.subscribe(CHAT_ROOM_CHANNEL, (message: string) => {
      let env: { sender?: string; event?: ChatRoomEvent } | null = null;
      try { env = JSON.parse(message); } catch { return; }
      if (!env || !env.event || typeof env.event.chatId !== 'string') return;
      if (env.sender === SENDER_ID) return; // own echo — already delivered locally
      deliverLocal(env.event);
    });
    bridgeUp = true;
  })().catch((err: any) => {
    logger.warn(`chat-room: cross-box bridge unavailable — ${err?.message ?? err} (in-process fan-out only)`);
  }).finally(() => { bridgeStarting = null; });
  return bridgeStarting;
}

/** Make sure this box hears other boxes (called when a room stream or a member connection opens). */
export function ensureChatRoomBridge(): Promise<void> {
  return startBridge();
}

/** Subscribe one live stream to a chat's room. Returns the unsubscribe. */
export function subscribeChatRoom(chatId: string, listener: Listener): () => void {
  let set = listenersByChat.get(chatId);
  if (!set) { set = new Set(); listenersByChat.set(chatId, set); }
  set.add(listener);
  void startBridge();
  return () => {
    const s = listenersByChat.get(chatId);
    if (!s) return;
    s.delete(listener);
    if (s.size === 0) listenersByChat.delete(chatId);
  };
}

/** How many live room streams THIS box holds for a chat (tests / diagnostics). */
export function localRoomListenerCount(chatId: string): number {
  return listenersByChat.get(chatId)?.size ?? 0;
}

type EventInput =
  | { type: 'presence'; viewers: PresenceEntry[] }
  | { type: 'activity'; reason: ChatRoomActivity }
  | { type: 'members' }
  | { type: 'kick'; userId: string; reason: ChatRoomKickReason };

/** Publish one room event: this box synchronously, every other box via the transport. Never throws. */
export function publishChatRoomEvent(chatId: string, input: EventInput): void {
  if (typeof chatId !== 'string' || !ID_RE.test(chatId)) return;
  if (input.type === 'kick' && !ID_RE.test(String(input.userId || ''))) return;
  const event = { ...input, chatId, at: new Date().toISOString() } as ChatRoomEvent;
  deliverLocal(event);
  void transport()
    .then((t) => (t ? t.publish(CHAT_ROOM_CHANNEL, JSON.stringify({ sender: SENDER_ID, event })) : undefined))
    .catch((err: any) => logger.warn(`chat-room: publish failed — ${err?.message ?? err}`));
}

// ── Member connections (the cut-off) ──────────────────────────────────────────

/**
 * Register a MEMBER's live connection (a room stream or a run-stream attach) so
 * a removal closes it at once. Returns the unregister (call it on close).
 */
export function registerMemberConnection(chatId: string, userId: string, close: (reason: ChatRoomKickReason) => void): () => void {
  let byUser = memberConnections.get(chatId);
  if (!byUser) { byUser = new Map(); memberConnections.set(chatId, byUser); }
  let set = byUser.get(userId);
  if (!set) { set = new Set(); byUser.set(userId, set); }
  set.add(close);
  void startBridge();
  return () => {
    const u = memberConnections.get(chatId);
    const s = u?.get(userId);
    if (!s) return;
    s.delete(close);
    if (s.size === 0) u!.delete(userId);
    if (u!.size === 0) memberConnections.delete(chatId);
  };
}

/** Live member connections THIS box holds (tests / diagnostics). */
export function localMemberConnectionCount(chatId: string, userId: string): number {
  return memberConnections.get(chatId)?.get(userId)?.size ?? 0;
}

/** Cut a member off on every box (removal, leave, or the chat stopped being shareable). */
export function kickChatMember(chatId: string, userId: string, reason: ChatRoomKickReason): void {
  publishChatRoomEvent(chatId, { type: 'kick', userId, reason });
}

// ── Presence ──────────────────────────────────────────────────────────────────

/** Pure: the live entries of a stored hash at `now`, newest first, bounded. */
export function livePresence(raw: Record<string, string>, now: number = Date.now()): { live: PresenceEntry[]; expired: string[] } {
  const live: PresenceEntry[] = [];
  const expired: string[] = [];
  for (const [field, value] of Object.entries(raw ?? {})) {
    let e: PresenceEntry | null = null;
    try { e = JSON.parse(value); } catch { e = null; }
    if (!e || typeof e.until !== 'number' || e.until <= now || typeof e.name !== 'string') { expired.push(field); continue; }
    const typing = typeof e.typingUntil === 'number' && e.typingUntil > now;
    live.push({ userId: field, name: e.name.slice(0, 120), state: typing ? 'typing' : 'viewing', until: e.until, ...(typing ? { typingUntil: e.typingUntil } : {}) });
  }
  live.sort((a, b) => b.until - a.until);
  return { live: live.slice(0, SHARED_CHAT_LIMITS.presenceMax), expired };
}

/** Pure: re-filter a snapshot a stream already holds (the per-stream expiry timer). */
export function refreshPresenceSnapshot(viewers: PresenceEntry[], now: number = Date.now()): PresenceEntry[] {
  return viewers
    .filter((v) => v.until > now)
    .map((v) => (v.typingUntil && v.typingUntil > now ? v : { userId: v.userId, name: v.name, state: 'viewing' as const, until: v.until }));
}

/** The chat's live presence (expired entries are removed as a side effect). */
export async function readPresence(chatId: string): Promise<PresenceEntry[]> {
  try {
    const store = await presenceStore();
    const { live, expired } = livePresence(await store.hGetAll(PRESENCE_KEY(chatId)));
    for (const f of expired) void store.hDel(PRESENCE_KEY(chatId), f).catch(() => undefined);
    return live;
  } catch {
    return [];
  }
}

/**
 * One heartbeat from a person with the chat open. `typing` refreshes the
 * typing window. Publishes the new snapshot to every box. Never throws.
 */
export async function beatPresence(chatId: string, person: { id: string; name: string }, opts: { typing?: boolean } = {}): Promise<PresenceEntry[]> {
  const now = Date.now();
  try {
    const store = await presenceStore();
    const key = PRESENCE_KEY(chatId);
    const prior = (await store.hGetAll(key).catch(() => ({} as Record<string, string>)))[person.id];
    let priorTyping: number | undefined;
    try { priorTyping = prior ? (JSON.parse(prior) as PresenceEntry).typingUntil : undefined; } catch { priorTyping = undefined; }
    const typingUntil = opts.typing ? now + SHARED_CHAT_LIMITS.typingTtlMs : (opts.typing === false ? undefined : priorTyping);
    const entry: Omit<PresenceEntry, 'userId'> = {
      name: person.name.slice(0, 120),
      state: typingUntil && typingUntil > now ? 'typing' : 'viewing',
      until: now + SHARED_CHAT_LIMITS.presenceTtlMs,
      ...(typingUntil && typingUntil > now ? { typingUntil } : {}),
    };
    await store.hSet(key, person.id, JSON.stringify(entry));
    await store.expire(key, PRESENCE_KEY_TTL_SEC).catch(() => undefined);
  } catch (err: any) {
    logger.warn(`chat-room: presence beat failed — ${err?.message ?? err}`);
  }
  const viewers = await readPresence(chatId);
  publishChatRoomEvent(chatId, { type: 'presence', viewers });
  return viewers;
}

/** A person closed the chat (or was cut off): drop their entry and publish. Never throws. */
export async function leavePresence(chatId: string, userId: string): Promise<void> {
  try {
    const store = await presenceStore();
    await store.hDel(PRESENCE_KEY(chatId), userId);
  } catch { /* the TTL is the backstop */ }
  publishChatRoomEvent(chatId, { type: 'presence', viewers: await readPresence(chatId) });
}

// ── Activity (the run seam calls this) ───────────────────────────────────────

/** chatId → { shared, at } — "does this chat have active members" (30 s). */
const sharedCache = new Map<string, { shared: boolean; at: number }>();
const SHARED_CACHE_MS = 30_000;
const SHARED_CACHE_MAX = 2_000;

/** Forget the cached shared flag (membership mutations call this). */
export function invalidateSharedChatCache(chatId: string): void {
  sharedCache.delete(chatId);
}

async function chatIsShared(chatId: string): Promise<boolean> {
  const hit = sharedCache.get(chatId);
  if (hit && Date.now() - hit.at < SHARED_CACHE_MS) return hit.shared;
  let shared = false;
  try {
    const prisma = (await import('../../../config/database')).default as any;
    shared = (await prisma.chatMember.count({ where: { chatId, status: 'active' } })) > 0;
  } catch {
    // Unknown → no hint (and no cache entry): an open member view still
    // reconciles on focus and on its stream's own terminal events.
    return false;
  }
  if (sharedCache.size >= SHARED_CACHE_MAX) sharedCache.clear();
  sharedCache.set(chatId, { shared, at: Date.now() });
  return shared;
}

/**
 * The run seam's one call: tell a SHARED chat's open member views to look now.
 * A chat with no active members publishes nothing (one cached count, 30 s).
 * Fire-and-forget; never throws.
 */
export function notifyChatRoomActivity(chatId: string | null | undefined, reason: ChatRoomActivity): void {
  if (!chatId || !ID_RE.test(chatId)) return;
  void chatIsShared(chatId)
    .then((shared) => { if (shared) publishChatRoomEvent(chatId, { type: 'activity', reason }); })
    .catch(() => undefined);
}
