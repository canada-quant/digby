/**
 * Busy-chat queue CONTROLS (ticket ea04454c, owner ask 2026-11-05: "we need to
 * add interrupt/steer options in ui as well not just queued messages").
 *
 * The queue itself has existed since 2026-08-07 (message-queue.service): a
 * message typed while a run is active is persisted to pending_chat_messages and
 * drained FIFO by the finishing run's finally. What was MISSING was any way for
 * the person who typed it to act on it — no visible position, no cancel, no
 * "run this one next", no way to promote one ahead of the others. The owner had
 * exactly one option: wait, or Stop everything.
 *
 * This module is the CONTROL PLANE for those rows — listing, cancelling,
 * promoting and reordering the USER rows of one chat's queue. It is deliberately
 * a SEPARATE module from message-queue.service.ts so the enqueue/drain hot path
 * keeps its import-cycle discipline (that module may not import back into
 * chat-agent.service; this one is only reached from the controller) and so the
 * reorder semantics live in one testable place.
 *
 * ORDERING WITHOUT A SCHEMA CHANGE. The drain order is
 * `ORDER BY createdAt ASC, id ASC` (peekOldest — USER rows first, then the rest)
 * so a "position" is nothing but that sort. Rather than add a priority column
 * and a migration for a control-plane nicety, a control MOVE re-STAMPS the
 * row's createdAt to sit immediately before/after its neighbour. That keeps one
 * sort implementation (the drain's) as the single source of truth: a promoted
 * row is promoted because the drain will genuinely read it next, not because a
 * second, parallel notion of order said so.
 *
 * Re-stamps are NUDGED by ORDER_EPSILON_MS and clamped to "not in the future"
 * so an operator/owner clock cannot park a row above the run that is about to
 * finish, and so two adjacent rows can never collide on createdAt (the id
 * tie-break stays a stable fallback, but never the primary ordering signal).
 *
 * SAFETY RAILS (each one is a way this could otherwise corrupt or lose work):
 *  - USER rows only (`source: 'user'`). Machine relay traffic (agent /
 *    webhook / schedule rows) shares the table; a human control surface must
 *    never reorder or delete a peer agent's report-up.
 *  - OWNER rows only (`userId` matches the caller). pending_chat_messages rows
 *    carry the typing user; a shared project chat can have several humans.
 *  - Promote/cancel take the row id AND the chat id, so a stale id from another
 *    chat 404s instead of touching the wrong queue.
 *  - Every move returns the FRESH list, so the UI re-renders from server truth
 *    (never from its own optimistic idea of the order).
 */

import prisma from '../../../config/database';

/** Gap inserted around a re-stamped row. A millisecond would colliding-collide
 *  with a neighbour stamped in the same tick; 10 ms keeps `<` total while
 *  staying far inside the drain's tolerance for "the same instant". */
export const ORDER_EPSILON_MS = 10;

/** Resolved attachment metadata on a queued user message. */
export interface QueuedAttachmentMeta {
  type: string;
  filename: string;
  mimeType: string;
  uploadId: string;
  fileId: string;
}

/** One queued row as the control surface exposes it. */
export interface QueuedUserMessage {
  /** Raw pending_chat_messages id (the control endpoints take this). */
  id: string;
  /** 1-based position within the USER queue (what the UI badge shows). */
  position: number;
  content: string;
  createdAt: string;
  /** Staged attachment count — the UI shows a paperclip instead of the blobs. */
  attachmentCount: number;
  /** Resolved durable ChatFile attachments (inline previews / chips). */
  attachments?: QueuedAttachmentMeta[];
}

/** Why a control action was refused (mapped to HTTP by the controller). */
export type QueueControlRefusal = 'not_found' | 'not_a_user_row' | 'not_owned' | 'blocked';

export interface QueueControlResult {
  ok: boolean;
  refusal?: QueueControlRefusal;
  /** The chat's USER queue after the action (always fresh server truth). */
  queue: QueuedUserMessage[];
}

function attachmentCountOf(uploadIds: unknown): number {
  if (!Array.isArray(uploadIds)) return 0;
  return uploadIds.filter((x): x is string => typeof x === 'string' && x.length > 0).length;
}

/**
 * The DRAIN's order for a chat's user rows — createdAt asc, id asc, WITHOUT a
 * userId filter, because that is literally what peekOldest does
 * (`where: { chatId, source: 'user' }`). Computing positions inside one user's
 * rows instead would have two consequences, both wrong:
 *   - the number in the badge would not be the person's real place in the queue;
 *   - a re-stamped createdAt could silently jump ANOTHER human's waiting row in
 *     a shared chat, an inversion the other person can neither see nor undo.
 * So: order by the chat's real order, then narrow to the caller for rendering.
 */
async function chatUserOrder(chatId: string): Promise<Array<{ id: string; userId: string; createdAt: Date }>> {
  return prisma.pendingChatMessage.findMany({
    where: { chatId, source: 'user' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, userId: true, createdAt: true },
  });
}

/**
 * The chat's USER queue as the CALLER sees it: their own rows, each carrying its
 * true 1-based position in the chat's delivery order. Never throws for a
 * caller-facing read — the controller maps an empty list to an empty panel.
 */
export async function listUserQueue(chatId: string, userId: string): Promise<QueuedUserMessage[]> {
  const order = await chatUserOrder(chatId);
  const mine = new Set<string>();
  for (const r of order) if (r.userId === userId) mine.add(r.id);
  if (!mine.size) return [];
  const rows = await prisma.pendingChatMessage.findMany({
    where: { chatId, source: 'user', userId, id: { in: [...mine] } },
    select: { id: true, content: true, createdAt: true, uploadIds: true },
  });
  const byId = new Map((rows ?? []).map((r) => [r.id, r]));
  const allUploadIds = new Set<string>();
  for (const full of rows ?? []) {
    if (Array.isArray(full.uploadIds)) {
      for (const uid of full.uploadIds) {
        if (typeof uid === 'string' && uid.length > 0) allUploadIds.add(uid);
      }
    }
  }
  const fileByUploadId = new Map<string, { id: string; uploadId: string | null; filename: string; mimeType: string }>();
  if (allUploadIds.size > 0 && typeof prisma.chatFile?.findMany === 'function') {
    try {
      const files = (await prisma.chatFile.findMany({
        where: { chatId, uploadId: { in: [...allUploadIds] } },
        select: { id: true, uploadId: true, filename: true, mimeType: true },
      })) ?? [];
      for (const f of files) {
        if (typeof f.uploadId === 'string' && f.uploadId) fileByUploadId.set(f.uploadId, f);
      }
    } catch { /* best-effort */ }
  }
  const out: QueuedUserMessage[] = [];
  order.forEach((r, i) => {
    if (!mine.has(r.id)) return;
    const full = byId.get(r.id);
    if (!full) return;
    const rowUploadIds = Array.isArray(full.uploadIds)
      ? (full.uploadIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
      : [];
    const attachments: QueuedAttachmentMeta[] = rowUploadIds
      .map((uid) => {
        const f = fileByUploadId.get(uid);
        if (!f) return null;
        const mimeType = String(f.mimeType || 'application/octet-stream');
        return {
          type: mimeType.startsWith('image/') ? 'image' : 'file',
          filename: f.filename,
          mimeType,
          uploadId: uid,
          fileId: f.id,
        };
      })
      .filter((x): x is QueuedAttachmentMeta => x !== null);
    out.push({
      id: full.id,
      position: i + 1, // position in the CHAT's user queue — the truth
      content: full.content,
      createdAt: full.createdAt.toISOString(),
      attachmentCount: attachmentCountOf(full.uploadIds),
      ...(attachments.length ? { attachments } : {}),
    });
  });
  return out;
}

/** Load one row and prove it is the caller's own USER row in THIS chat. */
async function loadControllable(chatId: string, userId: string, id: string) {
  const row = await prisma.pendingChatMessage.findFirst({
    where: { id, chatId },
    select: { id: true, chatId: true, userId: true, source: true, createdAt: true, mode: true, uploadIds: true },
  });
  if (!row) return { row: null, refusal: 'not_found' as QueueControlRefusal };
  // A machine row is not the human's to move — report it distinctly so the UI
  // can say "that message is from another sender" instead of "no longer queued".
  if (row.source !== 'user') return { row: null, refusal: 'not_a_user_row' as QueueControlRefusal };
  if (row.userId !== userId) return { row: null, refusal: 'not_owned' as QueueControlRefusal };
  return { row, refusal: undefined as QueueControlRefusal | undefined };
}

function isPrismaRecordNotFound(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'P2025';
}

async function takenStamps(chatId: string, excludeIds: ReadonlySet<string>): Promise<Set<number>> {
  const all = await prisma.pendingChatMessage.findMany({
    where: { chatId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, createdAt: true },
  });
  const taken = new Set<number>();
  for (const r of all) {
    if (!excludeIds.has(r.id)) taken.add(r.createdAt.getTime());
  }
  return taken;
}

/**
 * Stamp `id` at `desired`, nudged backward so it can never EQUAL an existing
 * row's createdAt. A tie is not cosmetic: the drain tie-breaks by `id ASC`, so
 * an equal stamp could land the row on the wrong side of its neighbour.
 */
async function freeStamp(chatId: string, id: string, desired: Date): Promise<Date> {
  const taken = await takenStamps(chatId, new Set([id]));
  let ms = desired.getTime();
  for (let i = 0; i < 1000 && taken.has(ms); i += 1) ms -= 1; // step back (earlier) to stay well-ordered
  return new Date(ms);
}

/**
 * Find a free integer millisecond strictly inside `(lowerExclusiveMs, upperExclusiveMs)`,
 * starting near `preferredMs` (scanning downward then upward). Returns null if
 * no integer millisecond exists in the open interval.
 */
function freeStampInOpenInterval(
  taken: ReadonlySet<number>,
  lowerExclusiveMs: number,
  upperExclusiveMs: number,
  preferredMs: number,
): number | null {
  if (upperExclusiveMs - lowerExclusiveMs <= 1) return null;
  const start = Math.max(lowerExclusiveMs + 1, Math.min(upperExclusiveMs - 1, preferredMs));
  for (let ms = start, steps = 0; ms > lowerExclusiveMs && steps < 1000; ms -= 1, steps += 1) {
    if (!taken.has(ms)) return ms;
  }
  for (let ms = start + 1, steps = 0; ms < upperExclusiveMs && steps < 1000; ms += 1, steps += 1) {
    if (!taken.has(ms)) return ms;
  }
  return null;
}

/** Find a free integer millisecond stepping FORWARD from `desiredMs` while `< upperExclusiveMs`. */
function freeStampForward(
  taken: ReadonlySet<number>,
  desiredMs: number,
  upperExclusiveMs: number,
): number | null {
  for (let ms = desiredMs, steps = 0; ms < upperExclusiveMs && steps < 1000; ms += 1, steps += 1) {
    if (!taken.has(ms)) return ms;
  }
  return null;
}

/** Cancel one queued message before it fires. Atomic deleteMany closes the
 *  cancel-vs-drain race (no P2025 HTTP 500, no duplicate Deep Research refund). */
export async function cancelQueuedUserMessage(chatId: string, userId: string, id: string): Promise<QueueControlResult> {
  const { row, refusal } = await loadControllable(chatId, userId, id);
  if (!row) return { ok: false, refusal, queue: await listUserQueue(chatId, userId) };
  // The daily Council slot is reserved at ENQUEUE time (digby.controller),
  // so deleting the row gives it back — strictly when THIS cancel actually
  // deleted the row (`count === 1`), never when a concurrent drain or second
  // cancel beat us (`count === 0`).
  const mode = (row as { mode?: string | null }).mode ?? null;
  const del = await prisma.pendingChatMessage.deleteMany({
    where: { id: row.id, chatId, source: 'user', userId },
  });
  if (del.count === 0) {
    return { ok: false, refusal: 'not_found', queue: await listUserQueue(chatId, userId) };
  }
  if (del.count === 1 && (mode === 'deep_research' || mode === 'deep_research_all')) {
    const { refundDeepResearchQuota } = await import('../rate-limit.service');
    await refundDeepResearchQuota(userId).catch(() => {});
  }
  // Purge orphaned durable ChatFile rows belonging exclusively to this cancelled
  // queued message so cancelled photos/files never leak into [THIS CHAT'S UPLOADS]
  // on subsequent turns. Redis staging blobs keep their TTL so the sender can
  // still re-send from the composer (which cleanly re-persists ChatFile on send).
  const cancelledUploadIds = Array.isArray((row as { uploadIds?: unknown }).uploadIds)
    ? ((row as { uploadIds?: unknown }).uploadIds as unknown[]).filter(
        (x): x is string => typeof x === 'string' && x.length > 0,
      )
    : [];
  if (del.count === 1 && cancelledUploadIds.length > 0 && typeof prisma.chatFile?.deleteMany === 'function') {
    try {
      const referenced = new Set<string>();
      const remainingPending = (await prisma.pendingChatMessage.findMany({
        where: { chatId },
        select: { uploadIds: true },
      })) ?? [];
      for (const p of remainingPending) {
        if (Array.isArray(p.uploadIds)) {
          for (const uid of p.uploadIds) {
            if (typeof uid === 'string' && uid.length > 0) referenced.add(uid);
          }
        }
      }
      const unqueuedCandidates = cancelledUploadIds.filter((uid) => !referenced.has(uid));
      // Fail-closed: only purge durable ChatFile bytes when we can run an exact,
      // unwindowed, role-agnostic reference check across the full chat transcript.
      if (unqueuedCandidates.length > 0 && typeof prisma.crossModelMessage?.count === 'function') {
        const candidateFiles = typeof prisma.chatFile?.findMany === 'function'
          ? ((await prisma.chatFile.findMany({
              where: { chatId, uploadId: { in: unqueuedCandidates } },
              select: { id: true, uploadId: true },
            })) ?? [])
          : [];
        const fileIdsByUpload = new Map<string, string[]>();
        for (const f of candidateFiles) {
          if (typeof f.uploadId === 'string' && typeof f.id === 'string' && f.id.length > 0) {
            const list = fileIdsByUpload.get(f.uploadId) ?? [];
            list.push(f.id);
            fileIdsByUpload.set(f.uploadId, list);
          }
        }
        const orphanUploadIds: string[] = [];
        for (const uid of unqueuedCandidates) {
          const fileIds = fileIdsByUpload.get(uid) ?? [];
          const orClauses = [
            { metadata: { path: ['attachments'], array_contains: [{ uploadId: uid }] } },
            ...fileIds.map((fid) => ({ metadata: { path: ['attachments'], array_contains: [{ fileId: fid }] } })),
          ];
          const refCount = await prisma.crossModelMessage.count({
            where: {
              chatId,
              OR: orClauses,
            },
          });
          if (refCount === 0) orphanUploadIds.push(uid);
        }
        if (orphanUploadIds.length > 0) {
          await prisma.chatFile.deleteMany({
            where: { chatId, uploadId: { in: orphanUploadIds } },
          });
        }
      }
    } catch { /* best-effort — never fail a cancel on ChatFile cleanup */ }
  }
  return { ok: true, queue: await listUserQueue(chatId, userId) };
}

/**
 * Move one queued message to the front of the CALLER's contiguous block of
 * messages — never above a row another human is waiting on. The blocker rule
 * matters: the drain reads the chat's user rows in one order, so letting one
 * person's promote jump another person's waiting row would invert a queue the
 * other person can neither see nor undo (ea04454c + Wave 9A P2 #12).
 */
export async function promoteQueuedUserMessage(chatId: string, userId: string, id: string): Promise<QueueControlResult> {
  const { row, refusal } = await loadControllable(chatId, userId, id);
  if (!row) return { ok: false, refusal, queue: await listUserQueue(chatId, userId) };
  const order = await chatUserOrder(chatId);
  const idx = order.findIndex((r) => r.id === row.id);
  const myFirst = order.findIndex((r) => r.userId === userId);
  if (idx < 0 || myFirst < 0) return { ok: false, refusal: 'not_found', queue: await listUserQueue(chatId, userId) };
  // Already at the front of my own block → nothing to move.
  if (idx === myFirst) return { ok: true, queue: await listUserQueue(chatId, userId) };
  // Walk back through the caller's contiguous block ending at `idx`: never
  // cross another user's earlier queued row in a shared chat.
  let blockStart = idx;
  while (blockStart > 0 && order[blockStart - 1].userId === userId) blockStart -= 1;
  if (blockStart === idx) {
    return { ok: false, refusal: 'blocked', queue: await listUserQueue(chatId, userId) };
  }
  const blocker = blockStart > 0 ? order[blockStart - 1] : null;
  const headMs = order[blockStart].createdAt.getTime();
  try {
    if (!blocker) {
      const desired = new Date(headMs - ORDER_EPSILON_MS);
      const target = await freeStamp(chatId, row.id, desired);
      await prisma.pendingChatMessage.update({ where: { id: row.id }, data: { createdAt: target } });
      return { ok: true, queue: await listUserQueue(chatId, userId) };
    }
    const lowerMs = blocker.createdAt.getTime();
    const taken = await takenStamps(chatId, new Set([row.id]));
    const slot = freeStampInOpenInterval(
      taken,
      lowerMs,
      headMs,
      Math.max(lowerMs + 1, headMs - ORDER_EPSILON_MS),
    );
    if (slot !== null) {
      await prisma.pendingChatMessage.update({ where: { id: row.id }, data: { createdAt: new Date(slot) } });
      return { ok: true, queue: await listUserQueue(chatId, userId) };
    }
    // Zero free ms strictly between `blocker` and `order[blockStart]` — rotate
    // timestamps within the caller's own contiguous block `[blockStart..idx]`
    // so `row` moves to the front of the block while staying strictly AFTER `blocker`.
    const block = order.slice(blockStart, idx + 1);
    const nextRow = idx + 1 < order.length ? order[idx + 1] : null;
    const upperExclusiveMs = nextRow ? Math.min(nextRow.createdAt.getTime(), Date.now() + 1) : Date.now() + 1;
    const blockTaken = await takenStamps(chatId, new Set(block.map((b) => b.id)));
    const newOrder = [row, ...block.slice(0, -1)];
    const assigned: number[] = [];
    let cursor = lowerMs;
    for (let i = 0; i < block.length; i += 1) {
      const base = Math.max(cursor + 1, block[i].createdAt.getTime());
      const free = freeStampForward(blockTaken, base, upperExclusiveMs);
      if (free === null) {
        return { ok: false, refusal: 'blocked', queue: await listUserQueue(chatId, userId) };
      }
      assigned.push(free);
      blockTaken.add(free);
      cursor = free;
    }
    for (let i = 0; i < newOrder.length; i += 1) {
      await prisma.pendingChatMessage.update({
        where: { id: newOrder[i].id },
        data: { createdAt: new Date(assigned[i]) },
      });
    }
    return { ok: true, queue: await listUserQueue(chatId, userId) };
  } catch (err) {
    if (isPrismaRecordNotFound(err)) {
      return { ok: false, refusal: 'not_found', queue: await listUserQueue(chatId, userId) };
    }
    throw err;
  }
}

export type QueueMoveDirection = 'up' | 'down';

/**
 * Reorder one queued message by one slot, within the CHAT's real user order (so
 * a move can lift the caller's message past their own neighbour only when that
 * neighbour is theirs — it never hops another person's waiting row).
 * 'up' = one closer to the front. A move past either end is a successful no-op
 * (the UI disables the button at the ends, so a race that hits one just
 * re-renders the true order).
 */
export async function moveQueuedUserMessage(
  chatId: string,
  userId: string,
  id: string,
  direction: QueueMoveDirection,
): Promise<QueueControlResult> {
  const { row, refusal } = await loadControllable(chatId, userId, id);
  if (!row) return { ok: false, refusal, queue: await listUserQueue(chatId, userId) };
  const order = await chatUserOrder(chatId);
  const idx = order.findIndex((s) => s.id === row.id);
  if (idx < 0) return { ok: false, refusal: 'not_found', queue: await listUserQueue(chatId, userId) };
  const swapWith = direction === 'up' ? idx - 1 : idx + 1;
  if (swapWith < 0 || swapWith >= order.length) {
    return { ok: true, queue: await listUserQueue(chatId, userId) };
  }
  const neighbour = order[swapWith];
  // Refuse to hop a row somebody else is waiting on (same rule as promote): the
  // other person cannot see or undo this reorder, so it must not move them.
  if (neighbour.userId !== userId) {
    return { ok: false, refusal: 'blocked', queue: await listUserQueue(chatId, userId) };
  }
  try {
    if (direction === 'up') {
      const prevRow = idx - 2 >= 0 ? order[idx - 2] : null;
      const upperMs = neighbour.createdAt.getTime();
      if (!prevRow) {
        const target = await freeStamp(chatId, row.id, new Date(upperMs - ORDER_EPSILON_MS));
        await prisma.pendingChatMessage.update({ where: { id: row.id }, data: { createdAt: target } });
        return { ok: true, queue: await listUserQueue(chatId, userId) };
      }
      // Clamp strictly AFTER `prevRow` so moving up in a shared chat can never
      // jump ahead of another user's earlier queued row.
      const lowerMs = prevRow.createdAt.getTime();
      const taken = await takenStamps(chatId, new Set([row.id]));
      const slot = freeStampInOpenInterval(
        taken,
        lowerMs,
        upperMs,
        Math.max(lowerMs + 1, upperMs - ORDER_EPSILON_MS),
      );
      if (slot !== null) {
        await prisma.pendingChatMessage.update({ where: { id: row.id }, data: { createdAt: new Date(slot) } });
        return { ok: true, queue: await listUserQueue(chatId, userId) };
      }
      // Zero free ms between `prevRow` and `neighbour` — swap/re-space the pair
      // while staying strictly after `prevRow` and before `order[idx + 1]`.
      const nextRow = idx + 1 < order.length ? order[idx + 1] : null;
      const upperCap = nextRow ? Math.min(nextRow.createdAt.getTime(), Date.now() + 1) : Date.now() + 1;
      const pairTaken = await takenStamps(chatId, new Set([row.id, neighbour.id]));
      const firstMs = freeStampForward(pairTaken, Math.max(lowerMs + 1, upperMs), upperCap);
      if (firstMs === null) {
        return { ok: false, refusal: 'blocked', queue: await listUserQueue(chatId, userId) };
      }
      pairTaken.add(firstMs);
      const secondMs = freeStampForward(pairTaken, Math.max(firstMs + 1, row.createdAt.getTime()), upperCap);
      if (secondMs === null) {
        return { ok: false, refusal: 'blocked', queue: await listUserQueue(chatId, userId) };
      }
      await prisma.pendingChatMessage.update({ where: { id: row.id }, data: { createdAt: new Date(firstMs) } });
      await prisma.pendingChatMessage.update({ where: { id: neighbour.id }, data: { createdAt: new Date(secondMs) } });
      return { ok: true, queue: await listUserQueue(chatId, userId) };
    }

    // direction === 'down': place `row` strictly AFTER `neighbour`, without
    // crossing `nextRow` or stamping into the future. When `neighbour` sits
    // right at `Date.now()` (or adjacent to `nextRow`), re-space `[neighbour, row]`
    // cleanly instead of stepping backward past `neighbour`.
    const now = Date.now();
    const nextRow = idx + 2 < order.length ? order[idx + 2] : null;
    const prevRow = idx - 1 >= 0 ? order[idx - 1] : null;
    const lowerMs = neighbour.createdAt.getTime();
    const upperExclusiveMs = nextRow ? Math.min(nextRow.createdAt.getTime(), now + 1) : now + 1;
    if (lowerMs < upperExclusiveMs - 1) {
      const taken = await takenStamps(chatId, new Set([row.id]));
      const preferred = Math.min(lowerMs + ORDER_EPSILON_MS, upperExclusiveMs - 1);
      const slot =
        freeStampForward(taken, preferred, upperExclusiveMs)
        ?? freeStampInOpenInterval(taken, lowerMs, upperExclusiveMs, preferred);
      if (slot !== null) {
        await prisma.pendingChatMessage.update({ where: { id: row.id }, data: { createdAt: new Date(slot) } });
        return { ok: true, queue: await listUserQueue(chatId, userId) };
      }
    }
    // Re-space `[neighbour, row]` cleanly inside `(prevBound, capMs]` where
    // `capMs <= now` and `< nextRow` (handles `neighbour` near `Date.now()`,
    // clock-skewed future `neighbour`, and tight gaps before `nextRow`).
    const prevBound = prevRow ? prevRow.createdAt.getTime() : -Infinity;
    const capMs = nextRow ? Math.min(lowerMs, now, nextRow.createdAt.getTime() - 1) : Math.min(lowerMs, now);
    const pairTaken = await takenStamps(chatId, new Set([row.id, neighbour.id]));
    let rowTarget: number | null = null;
    for (let ms = capMs, steps = 0; ms > prevBound + 1 && steps < 1000; ms -= 1, steps += 1) {
      if (!pairTaken.has(ms)) { rowTarget = ms; break; }
    }
    if (rowTarget === null) {
      return { ok: false, refusal: 'blocked', queue: await listUserQueue(chatId, userId) };
    }
    pairTaken.add(rowTarget);
    const preferredNeighbour = row.createdAt.getTime() < rowTarget && row.createdAt.getTime() > prevBound
      ? row.createdAt.getTime()
      : Math.max(prevBound + 1, rowTarget - ORDER_EPSILON_MS);
    const neighbourTarget = freeStampInOpenInterval(pairTaken, prevBound, rowTarget, preferredNeighbour);
    if (neighbourTarget === null) {
      return { ok: false, refusal: 'blocked', queue: await listUserQueue(chatId, userId) };
    }
    await prisma.pendingChatMessage.update({ where: { id: neighbour.id }, data: { createdAt: new Date(neighbourTarget) } });
    await prisma.pendingChatMessage.update({ where: { id: row.id }, data: { createdAt: new Date(rowTarget) } });
    return { ok: true, queue: await listUserQueue(chatId, userId) };
  } catch (err) {
    if (isPrismaRecordNotFound(err)) {
      return { ok: false, refusal: 'not_found', queue: await listUserQueue(chatId, userId) };
    }
    throw err;
  }
}