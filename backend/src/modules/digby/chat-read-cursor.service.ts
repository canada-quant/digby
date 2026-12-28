/**
 * Per-user, per-chat read cursor — synced across web, macOS app, Windows shell,
 * and iOS/Android mobile so returning to any chat or coding session that kept
 * running while the user was away opens at the last place they read with
 * "Jump to latest" rather than yanking them past unread replies.
 *
 * Stored in the existing context-store table under namespace
 * `['user-chat-read', userId]` and key `chatId` (zero-migration, primary-key
 * lookup, per-user so shared chats track each member's position independently).
 */

import prisma from '../../config/database';
import { storeGet, storeGetMany, storePut } from './memory/context-store';

export interface ChatReadCursor {
  /** ID of the newest message the user has read in this chat/session. */
  lastReadMessageId: string;
  /** Canonical ISO timestamp of that message (used for cross-page / monotonic comparison). */
  lastReadAt: string;
  /** ISO timestamp when this cursor was written. */
  updatedAt: string;
}

export interface UpdateChatReadCursorInput {
  lastReadMessageId?: string;
  lastReadAt?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Keep read cursors for 1 year without cluttering inactive accounts forever. */
const READ_CURSOR_TTL_MS = 365 * 24 * 60 * 60 * 1000;

function readNamespace(userId: string): string[] {
  return ['user-chat-read', userId];
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

/** Validate and normalize a stored read cursor object; null if malformed. Pure. */
export function parseChatReadCursor(raw: unknown): ChatReadCursor | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const lastReadMessageId = typeof r.lastReadMessageId === 'string' ? r.lastReadMessageId.trim() : '';
  const lastReadMs = parseIsoMs(r.lastReadAt);
  if (!lastReadMessageId && lastReadMs === null) return null;
  const lastReadAt = lastReadMs !== null ? new Date(lastReadMs).toISOString() : new Date(0).toISOString();
  const updatedMs = parseIsoMs(r.updatedAt);
  const updatedAt = updatedMs !== null ? new Date(updatedMs).toISOString() : lastReadAt;
  return {
    lastReadMessageId,
    lastReadAt,
    updatedAt,
  };
}

/**
 * Monotonic-forward merge of two read cursors for the same (user, chat).
 * Re-reading an older scroll position never regresses the watermark backward;
 * newer timestamps win, and equal timestamps prefer a newer updatedAt (tie-break
 * for messages created within the same millisecond). Pure.
 */
export function mergeChatReadCursors(
  prev: ChatReadCursor | null | undefined,
  next: ChatReadCursor | null | undefined,
): ChatReadCursor | null {
  const a = parseChatReadCursor(prev);
  const b = parseChatReadCursor(next);
  if (!a) return b;
  if (!b) return a;
  const aMs = Date.parse(a.lastReadAt);
  const bMs = Date.parse(b.lastReadAt);
  if (bMs > aMs) return b;
  if (bMs < aMs) return a;
  if (b.lastReadMessageId && !a.lastReadMessageId) return b;
  if (b.lastReadMessageId === a.lastReadMessageId) {
    return Date.parse(b.updatedAt) >= Date.parse(a.updatedAt) ? b : a;
  }
  return Date.parse(b.updatedAt) >= Date.parse(a.updatedAt) ? b : a;
}

export function sameChatReadCursor(a: ChatReadCursor | null, b: ChatReadCursor | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.lastReadMessageId === b.lastReadMessageId && a.lastReadAt === b.lastReadAt;
}

/** Read a single chat's read cursor for a user. Never throws. */
export async function getChatReadCursor(userId: string, chatId: string): Promise<ChatReadCursor | null> {
  if (!userId || !chatId) return null;
  try {
    const raw = await storeGet<unknown>(readNamespace(userId), chatId);
    return parseChatReadCursor(raw);
  } catch {
    return null;
  }
}

/** Batched read for many chat IDs. Never throws. */
export async function getChatReadCursors(userId: string, chatIds: string[]): Promise<Map<string, ChatReadCursor>> {
  const out = new Map<string, ChatReadCursor>();
  if (!userId || !chatIds.length) return out;
  try {
    const rawMap = await storeGetMany<unknown>(readNamespace(userId), chatIds);
    for (const [k, v] of rawMap.entries()) {
      const parsed = parseChatReadCursor(v);
      if (parsed) out.set(k, parsed);
    }
  } catch {
    // fail-open
  }
  return out;
}

/**
 * Advance (monotonically) the user's read cursor for a chat/session.
 * When `lastReadMessageId` is a persisted CrossModelMessage UUID belonging to
 * `chatId`, its canonical DB `createdAt` anchors `lastReadAt` so client clock
 * skew cannot corrupt cross-device ordering.
 */
export async function updateChatReadCursor(
  userId: string,
  chatId: string,
  input: UpdateChatReadCursorInput,
  now = new Date(),
): Promise<ChatReadCursor | null> {
  if (!userId || !chatId) return null;
  const rawId = typeof input.lastReadMessageId === 'string' ? input.lastReadMessageId.trim() : '';
  let resolvedId = rawId;
  let resolvedAtMs = parseIsoMs(input.lastReadAt);

  if (rawId && UUID_RE.test(rawId)) {
    const msg = await prisma.crossModelMessage
      .findFirst({ where: { id: rawId, chatId }, select: { id: true, createdAt: true } })
      .catch(() => null);
    if (msg) {
      resolvedId = msg.id;
      resolvedAtMs = msg.createdAt.getTime();
    }
  }

  // If caller omitted messageId (or sent a non-persisted id) and gave no valid timestamp, nothing to persist.
  if (!resolvedId && resolvedAtMs === null) return getChatReadCursor(userId, chatId);
  const candidate: ChatReadCursor = {
    lastReadMessageId: resolvedId,
    lastReadAt: new Date(resolvedAtMs ?? now.getTime()).toISOString(),
    updatedAt: now.toISOString(),
  };

  const prev = await getChatReadCursor(userId, chatId);
  const merged = mergeChatReadCursors(prev, candidate);
  if (!merged) return null;
  if (!sameChatReadCursor(prev, merged)) {
    await storePut(readNamespace(userId), chatId, merged as unknown as Record<string, unknown>, { ttlMs: READ_CURSOR_TTL_MS });
  }
  return merged;
}
