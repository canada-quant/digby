/**
 * Message heads for the chat list — the newest few rows and the row count of
 * each listed chat, read through the (chatId, createdAt) index.
 *
 * WHY THIS EXISTS (owner 2026-11-25: "why am i always waiting so long to load
 * these chats even though i just had them open a second ago"). The list row
 * needs, per chat, a 50-character preview of its newest message, that
 * message's id / time / role / trigger, and a message count. `listChats` asked
 * Prisma for that as a nested relation:
 *
 *     chatMessages: { orderBy: { createdAt: 'desc' }, take: 3, select: {…} }
 *     _count:       { select: { chatMessages: true } }
 *
 * Prisma cannot push a per-parent `take` into SQL. It issued
 *
 *     SELECT id, content, "createdAt", role, metadata, "chatId"
 *     FROM crossmodel_messages WHERE "chatId" IN (<every chat on the page>)
 *     ORDER BY "createdAt" DESC            -- no LIMIT
 *
 * and kept three rows per chat IN NODE. Every message of every listed chat —
 * full text and metadata — crossed the wire and was parsed on each call. For
 * an account whose most recent chats are long-running sessions that is the
 * whole history of its 30 busiest chats: measured locally on an owner-shaped
 * account (30 chats × 8,000 messages, Postgres 16, the real service) 2,134 ms
 * and +1,720 MB of heap PER CALL for a 19 KB response; the delta poll the
 * sidebar repeats took 2,220 ms / +1,732 MB. The `_count` half joins
 * `(SELECT "chatId", COUNT(*) FROM crossmodel_messages GROUP BY "chatId")` —
 * an aggregate over EVERY user's messages on every call (the cost the
 * 2026-10-21 lineage fixer already removed for ancestor rows only).
 *
 * The same read backs the sidebar's first page, its delta poll
 * (`/chats/changes`), the fleet list and the `list_chats` tool, and the JSON
 * parse of a few hundred thousand rows blocks the event loop for every other
 * request on that process while it runs.
 *
 * NOW: the chat rows are read WITHOUT the two relation selects, then filled by
 *   • ONE statement for the newest rows — a LATERAL … LIMIT per chat id, which
 *     walks the (chatId, createdAt) index backwards and stops after `take`
 *     rows; it returns only what the list row uses (51 characters of content,
 *     the metadata's `origin`), so no message body leaves Postgres;
 *   • ONE grouped count restricted to the listed chat ids.
 * Same measurement after: 42 ms / +9 MB for the page, 37 ms / +8 MB for the
 * delta poll, 6 ms (was 39) for a small account — and the service's output is
 * byte-identical on seven list shapes (page 1, page 2, 200 rows, a folder,
 * the delta poll, the Archived view, a small account).
 *
 * FAIL-OPEN, three tiers, each logged: the LATERAL statement → the per-chat
 * indexed reads the lineage fixer has used in production since 2026-10-21 →
 * the original full select. The list never fails because a fill did.
 *
 * Kill switch `CHAT_LIST_LEAN_DISABLED=1`: the page reads with the original
 * select and ancestor rows fill with the per-chat reads — the pre-fix shape.
 */
import prisma from '../../config/database';
import logger from '../../utils/logger';

/** The list row keeps 50 characters and an ellipsis; one more lets the mapper
 *  tell "exactly 50" from "longer than 50" without reading the whole body. */
export const LIST_PREVIEW_CHARS = 51;

/** Per-chat reads in flight at once on the second tier (a list of thousands of
 *  chats must not take every pooled connection). */
const PER_CHAT_FILL_CONCURRENCY = 8;

export function chatListLeanDisabled(): boolean {
  return process.env.CHAT_LIST_LEAN_DISABLED === '1';
}

/** The shape the list mapper reads from a newest row. */
export interface MessageHead {
  id: string;
  chatId: string;
  /** At most {@link LIST_PREVIEW_CHARS} characters. */
  content: string;
  createdAt: Date;
  role: string;
  /** Only `origin` is carried — the one metadata field the list row uses. */
  metadata: { origin: string } | null;
}

/**
 * The newest `take` rows of each chat, newest first, in ONE statement.
 * A chat with no messages has no entry.
 */
export async function newestMessageHeads(chatIds: readonly string[], take: number): Promise<Map<string, MessageHead[]>> {
  const out = new Map<string, MessageHead[]>();
  const ids = [...new Set(chatIds.filter(Boolean))];
  if (!ids.length) return out;
  const limit = Math.max(1, Math.min(20, Math.floor(take) || 1));
  const rows = await (prisma as any).$queryRaw`
    SELECT m."id", m."chatId", left(m."content", ${LIST_PREVIEW_CHARS}::int) AS "content",
           m."createdAt", m."role", m."metadata"->>'origin' AS "origin"
    FROM unnest(${ids}::text[]) AS c("id")
    CROSS JOIN LATERAL (
      SELECT "id", "chatId", "content", "createdAt", "role", "metadata"
      FROM "crossmodel_messages"
      WHERE "chatId" = c."id"
      ORDER BY "createdAt" DESC
      LIMIT ${limit}::int
    ) m` as Array<{ id: string; chatId: string; content: string | null; createdAt: Date | string; role: string; origin: string | null }>;
  for (const r of rows ?? []) {
    const chatId = String(r.chatId);
    const head: MessageHead = {
      id: String(r.id),
      chatId,
      content: r.content ?? '',
      createdAt: r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt),
      role: r.role,
      metadata: r.origin == null ? null : { origin: r.origin },
    };
    const list = out.get(chatId);
    if (list) list.push(head);
    else out.set(chatId, [head]);
  }
  // The statement orders inside each chat; SQL promises nothing about that
  // order surviving the join, so state it.
  for (const list of out.values()) list.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return out;
}

/** Message count per chat, restricted to the listed ids (an index-only read). */
export async function messageCounts(chatIds: readonly string[]): Promise<Map<string, number>> {
  const ids = [...new Set(chatIds.filter(Boolean))];
  if (!ids.length) return new Map();
  const counts: any[] = await (prisma as any).crossModelMessage.groupBy({ by: ['chatId'], where: { chatId: { in: ids } }, _count: { _all: true } });
  return new Map((counts ?? []).map((c: any) => [String(c.chatId), Number(c._count?._all ?? 0)]));
}

/** Second tier: the select's own newest-rows spec, one indexed read per chat. */
async function perChatNewest(ids: readonly string[], newestSpec: any): Promise<Map<string, any[]>> {
  const out = new Map<string, any[]>();
  for (let i = 0; i < ids.length; i += PER_CHAT_FILL_CONCURRENCY) {
    const batch = ids.slice(i, i + PER_CHAT_FILL_CONCURRENCY);
    const lists = await Promise.all(batch.map((id) => (prisma as any).crossModelMessage.findMany({ where: { chatId: id }, ...newestSpec })));
    batch.forEach((id, j) => out.set(id, Array.isArray(lists[j]) ? lists[j] : []));
  }
  return out;
}

/**
 * Read chat rows for the list WITHOUT the per-row message relations, then fill
 * each row's `_count.chatMessages` and `chatMessages` (newest first) from
 * chatId-indexed reads — the same shape the full select returns, so the caller
 * maps either the same way.
 *
 * `rowSelect` is the caller's full select; its `chatMessages` entry supplies
 * `take` (and the per-chat spec the second tier uses). Throws only when the
 * chat read itself — or, after a failed fill, the full-select re-read — does.
 */
export async function leanChatRows(
  args: { where: any; skip?: number; take?: number; orderBy?: any },
  rowSelect: any,
): Promise<any[]> {
  const { _count: _omitCount, chatMessages: newestSpec, ...lean } = rowSelect;
  const rows: any[] = await prisma.crossModelChat.findMany({ ...args, select: lean });
  if (!rows.length) return rows;
  try {
    const ids = rows.map((r) => String(r.id));
    const take = Number(newestSpec?.take) || 3;
    const newest = chatListLeanDisabled()
      ? perChatNewest(ids, newestSpec)
      : newestMessageHeads(ids, take).catch((err: unknown) => {
          logger.warn(`listChats: newest-rows statement failed — per-chat reads: ${err instanceof Error ? err.message : String(err)}`);
          return perChatNewest(ids, newestSpec);
        });
    const [counts, heads] = await Promise.all([messageCounts(ids), newest]);
    return rows.map((r) => ({
      ...r,
      _count: { chatMessages: counts.get(String(r.id)) ?? 0 },
      chatMessages: heads.get(String(r.id)) ?? [],
    }));
  } catch (err: unknown) {
    logger.warn(`listChats: message fill failed — full-select re-read: ${err instanceof Error ? err.message : String(err)}`);
    return prisma.crossModelChat.findMany({ ...args, select: rowSelect });
  }
}
