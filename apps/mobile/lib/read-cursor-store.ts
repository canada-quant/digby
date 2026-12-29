/**
 * Persistent per-chat read-cursor store for iOS & Android.
 * Uses the synchronous shared store (iOS UserDefaults / Android SharedPreferences)
 * backed by an in-memory map so chat switches read instantaneously with zero async flash.
 */

import type { ChatReadCursor } from '@digby/api';
import { readSharedString, writeSharedString } from './widget-storage';
import { mergeReadCursors, parseReadCursorMap, serializeReadCursorMap } from './read-cursor';

const STORAGE_KEY = 'digby.chatReadCursors.v1';

let cache: Record<string, ChatReadCursor> | null = null;

function ensureCache(): Record<string, ChatReadCursor> {
  if (!cache) {
    cache = parseReadCursorMap(readSharedString(STORAGE_KEY));
  }
  return cache;
}

export function readLocalMobileCursor(chatId: string | null | undefined): ChatReadCursor | null {
  if (!chatId) return null;
  return ensureCache()[chatId] ?? null;
}

export function writeLocalMobileCursor(
  chatId: string | null | undefined,
  cursor: ChatReadCursor | null | undefined
): ChatReadCursor | null {
  if (!chatId || !cursor) return null;
  const map = ensureCache();
  const prev = map[chatId] ?? null;
  const merged = mergeReadCursors(prev, cursor);
  if (!merged) return null;
  if (
    prev &&
    prev.lastReadMessageId === merged.lastReadMessageId &&
    prev.lastReadAt === merged.lastReadAt
  ) {
    return merged;
  }
  map[chatId] = merged;
  writeSharedString(STORAGE_KEY, serializeReadCursorMap(map));
  return merged;
}
