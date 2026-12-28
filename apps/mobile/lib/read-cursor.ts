/**
 * Pure per-chat read-cursor & unread-resume planner for mobile — mirrors
 * frontend/lib/transcript-read-cursor.ts so iOS/Android, macOS, Windows, and
 * Web share identical resume behavior.
 */

import type { ChatReadCursor } from '@digby/api';

export interface MobileReadCursorRow {
  id?: string;
  key: string;
  role: 'user' | 'assistant';
  timestamp?: string;
  hidden?: boolean;
}

export interface MobileUnreadResumePlan {
  mode: 'bottom' | 'unread';
  firstUnreadKey: string | null;
  firstUnreadIndex: number;
  unreadCount: number;
  cursorBeforePage: boolean;
}

const LOCAL_ECHO_RE = /^(?:u-|live-|tmp-|pending-|a-live-)/;
const MAX_STORED_CURSORS = 200;

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

export function isLocalMobileRowId(id: string | null | undefined): boolean {
  return !id || LOCAL_ECHO_RE.test(id);
}

export function parseReadCursor(raw: unknown): ChatReadCursor | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const lastReadMessageId = typeof r.lastReadMessageId === 'string' ? r.lastReadMessageId.trim() : '';
  const lastReadMs = parseIsoMs(r.lastReadAt);
  if (!lastReadMessageId && lastReadMs === null) return null;
  const lastReadAt = lastReadMs !== null ? new Date(lastReadMs).toISOString() : new Date(0).toISOString();
  const updatedMs = parseIsoMs(r.updatedAt);
  const updatedAt = updatedMs !== null ? new Date(updatedMs).toISOString() : lastReadAt;
  return { lastReadMessageId, lastReadAt, updatedAt };
}

export function mergeReadCursors(
  a: ChatReadCursor | null | undefined,
  b: ChatReadCursor | null | undefined
): ChatReadCursor | null {
  const ca = parseReadCursor(a);
  const cb = parseReadCursor(b);
  if (!ca) return cb;
  if (!cb) return ca;
  const aMs = Date.parse(ca.lastReadAt);
  const bMs = Date.parse(cb.lastReadAt);
  if (bMs > aMs) return cb;
  if (bMs < aMs) return ca;
  if (cb.lastReadMessageId && !ca.lastReadMessageId) return cb;
  if (ca.lastReadMessageId && !cb.lastReadMessageId) return ca;
  return Date.parse(cb.updatedAt) >= Date.parse(ca.updatedAt) ? cb : ca;
}

export function cursorFromMobileRow(
  row: Pick<MobileReadCursorRow, 'id' | 'timestamp'> | null | undefined,
  now = Date.now()
): ChatReadCursor | null {
  if (!row) return null;
  const id = typeof row.id === 'string' && !isLocalMobileRowId(row.id) ? row.id : '';
  const ts = parseIsoMs(row.timestamp);
  if (!id && ts === null) return null;
  return {
    lastReadMessageId: id,
    lastReadAt: new Date(ts ?? now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
}

export function computeMobileUnreadResume(
  rows: readonly MobileReadCursorRow[],
  cursor: ChatReadCursor | null | undefined
): MobileUnreadResumePlan {
  const parsed = parseReadCursor(cursor);
  if (!rows.length || !parsed) {
    return { mode: 'bottom', firstUnreadKey: null, firstUnreadIndex: -1, unreadCount: 0, cursorBeforePage: false };
  }

  const persisted = rows
    .map((r, index) => ({ row: r, index }))
    .filter(({ row }) => !row.hidden && !isLocalMobileRowId(row.id));

  if (!persisted.length) {
    return { mode: 'bottom', firstUnreadKey: null, firstUnreadIndex: -1, unreadCount: 0, cursorBeforePage: false };
  }

  if (parsed.lastReadMessageId) {
    const matchPos = persisted.findIndex(({ row }) => row.id === parsed.lastReadMessageId);
    if (matchPos >= 0) {
      const unread = persisted.slice(matchPos + 1);
      if (!unread.length) {
        return { mode: 'bottom', firstUnreadKey: null, firstUnreadIndex: -1, unreadCount: 0, cursorBeforePage: false };
      }
      return {
        mode: 'unread',
        firstUnreadKey: unread[0].row.key,
        firstUnreadIndex: unread[0].index,
        unreadCount: unread.length,
        cursorBeforePage: false,
      };
    }
  }

  const cursorMs = parseIsoMs(parsed.lastReadAt);
  if (cursorMs === null || cursorMs <= 0) {
    return { mode: 'bottom', firstUnreadKey: null, firstUnreadIndex: -1, unreadCount: 0, cursorBeforePage: false };
  }

  let firstPos = -1;
  for (let i = 0; i < persisted.length; i += 1) {
    const mMs = parseIsoMs(persisted[i].row.timestamp);
    if (mMs !== null && mMs > cursorMs) {
      firstPos = i;
      break;
    }
  }
  if (firstPos < 0) {
    return { mode: 'bottom', firstUnreadKey: null, firstUnreadIndex: -1, unreadCount: 0, cursorBeforePage: false };
  }

  return {
    mode: 'unread',
    firstUnreadKey: persisted[firstPos].row.key,
    firstUnreadIndex: persisted[firstPos].index,
    unreadCount: persisted.length - firstPos,
    cursorBeforePage: firstPos === 0,
  };
}

/** Deserialize a bounded JSON map of chatId → ChatReadCursor safely. */
export function parseReadCursorMap(raw: string | null | undefined): Record<string, ChatReadCursor> {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return {};
    const out: Record<string, ChatReadCursor> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const parsed = parseReadCursor(v);
      if (k && parsed) out[k] = parsed;
    }
    return out;
  } catch {
    return {};
  }
}

/** Serialize cursor map keeping at most MAX_STORED_CURSORS most-recently-updated chats. */
export function serializeReadCursorMap(map: Record<string, ChatReadCursor>): string {
  const entries = Object.entries(map)
    .sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt))
    .slice(0, MAX_STORED_CURSORS);
  return JSON.stringify(Object.fromEntries(entries));
}
