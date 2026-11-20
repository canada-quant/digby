/**
 * AGT-2 — the chat.db reads behind the iMessage inbound forwarder
 * (inbound.ts). Read-only, same database and the same Full Disk Access the
 * existing list_chats / get_messages reads use; nothing is ever written.
 *
 * Only messages NOT from the owner (is_from_me = 0) and only real messages
 * (no tapbacks / reactions: associated_message_type = 0; no group events:
 * item_type = 0) are read. A group chat is chat.style 43 (1:1 is 45) or a chat
 * with more than one participant.
 */

import Database from 'better-sqlite3';
import { homedir } from 'os';
import { join } from 'path';
import { decodeAttributedBody } from './chatdb';
import { resolveContactName } from './contacts';
import type { InboundRow } from './inbound';

const DB_PATH = join(homedir(), 'Library', 'Messages', 'chat.db');
const APPLE_EPOCH_MS = 978_307_200_000;

function openDb(): Database.Database {
  return new Database(DB_PATH, { readonly: true, fileMustExist: true });
}

function appleDateToISO(value: number | bigint | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'bigint' ? Number(value) : value;
  if (!n) return null;
  const ms = n > 1e12 ? n / 1e6 + APPLE_EPOCH_MS : n * 1000 + APPLE_EPOCH_MS;
  const d = new Date(ms);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

const FULL_QUERY = `
  SELECT m.ROWID AS rowId, m.guid AS guid, m.text AS text, m.attributedBody AS attributedBody, m.date AS date,
         h.id AS handle, c.guid AS chatGuid, c.style AS style,
         (SELECT COUNT(*) FROM chat_handle_join chj WHERE chj.chat_id = c.ROWID) AS participants
  FROM message m
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
  LEFT JOIN chat c ON c.ROWID = cmj.chat_id
  WHERE m.ROWID > ? AND m.is_from_me = 0
    AND COALESCE(m.associated_message_type, 0) = 0 AND COALESCE(m.item_type, 0) = 0
  ORDER BY m.ROWID ASC
  LIMIT ?`;

/** Older chat.db schemas lack the tapback / item columns — same read without them. */
const FALLBACK_QUERY = FULL_QUERY.replace(/\n\s*AND COALESCE\(m\.associated_message_type, 0\) = 0 AND COALESCE\(m\.item_type, 0\) = 0/, '');

/** Incoming messages after `afterRowId`, oldest first. Throws when chat.db cannot be opened (FDA missing). */
export function readNewIncomingMessages(afterRowId: number, limit: number): InboundRow[] {
  const db = openDb();
  try {
    let rows: any[];
    try {
      rows = db.prepare(FULL_QUERY).all(afterRowId, limit) as any[];
    } catch {
      rows = db.prepare(FALLBACK_QUERY).all(afterRowId, limit) as any[];
    }
    return rows.map((r) => {
      const isGroup = r.style === 43 || Number(r.participants) > 1;
      const text = r.text && r.text.length ? String(r.text) : decodeAttributedBody(r.attributedBody);
      const handle = String(r.handle ?? '');
      return {
        rowId: Number(r.rowId),
        guid: String(r.guid ?? ''),
        handle,
        text,
        date: appleDateToISO(r.date),
        chatGuid: r.chatGuid ? String(r.chatGuid) : null,
        isGroup,
        displayName: handle ? resolveContactName(handle) : null,
      };
    });
  } finally {
    db.close();
  }
}

/** The newest message ROWID (the forwarder's first watermark — history is never replayed). */
export function maxMessageRowId(): number {
  const db = openDb();
  try {
    const row = db.prepare('SELECT MAX(ROWID) AS n FROM message').get() as { n: number | null } | undefined;
    return Number(row?.n ?? 0);
  } finally {
    db.close();
  }
}
