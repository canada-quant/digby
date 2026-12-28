/**
 * Busy-chat message queue (2026-08-07) — the persistence layer for messages
 * sent to a chat while a run is ACTIVE.
 *
 * Before this, such messages were silently LOST: the send_chat_message tool
 * path threw a 409 and the SSE stream path emitted an error event — the
 * content was never persisted anywhere. Now they persist to
 * `pending_chat_messages` and the finishing run's finally drains the OLDEST
 * one as a normal detached turn (chat-agent.service drainChatQueue), one per
 * drain — the newly started run's own finally drains the next, so a backed-up
 * queue unrolls as a natural FIFO chain of runs.
 *
 * Prisma/Redis-only helpers with NO imports from chat-agent.service or the
 * coding controllers BY DESIGN (import-cycle guard): chat-agent.service
 * imports THIS module for the drain; nothing here may import back.
 */

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import { AppError } from '../../../middleware/error-handler';
import { riderBody, formatWakeRider } from './agent-batch-format';
import { sanitizePgText, sanitizePgJson } from './pg-sanitize';

/**
 * Per-chat queue cap — over it, senders get a 409 instead of silent loss.
 * 20 matches the in-memory steer queue's bound (live-runs.ts).
 */
export const MAX_QUEUE_DEPTH = 20;

/** Who the message came from: the SSE stream ('user'), send_chat_message ('agent'), an inbound webhook fire ('webhook'), or a ONE-SHOT schedule firing queued behind a busy chat ('schedule', ticket 3405e332). */
export type PendingChatMessageSource = 'user' | 'agent' | 'webhook' | 'schedule';

/**
 * Fleet origin captured at ENQUEUE time for an AGENT send (send_chat_message
 * to a busy chat). pending_chat_messages has no metadata column (and this
 * audit phase makes no schema changes), so it rides a Redis side-channel
 * keyed by the row id: the drain reads it back to start the run MARKED
 * (messageOrigin 'agent' + sourceChatId — otherwise a queued nudge drains as
 * an interactive human turn in the fleet views) and to re-stamp the sender's
 * hook wake-depth onto this chat (hooks.service ladder — without it every
 * busy-chat hop resets the MAX_HOOK_DEPTH climb to 0). Best-effort by design:
 * a Redis hiccup degrades the drained run to unmarked, never blocks delivery.
 */
export interface PendingSendOrigin {
  /** 'webhook' = inbound webhook fire (2026-08-23) — no source chat, no depth.
   *  'schedule' = a ONE-SHOT schedule firing queued behind a busy chat (ticket
   *  3405e332) — carries scheduleId so the drain can enforce cancel-wins. */
  kind: 'agent' | 'webhook' | 'schedule';
  /** The SENDING chat's id (the run's own session). 'agent' sends only. */
  sourceChatId?: string;
  /** The sender's hook wake-depth at send time (0/absent = not a wake chain). 'agent' sends only. */
  depth?: number;
  /** The coding_schedules row whose firing was queued ('schedule' kind only) —
   *  the drain re-reads it and drops the message when the schedule was
   *  cancelled/deleted after queueing (mirrors run-executor's claim-time
   *  stale-firing guard). */
  scheduleId?: string;
  /** 'schedule' kind only (ticket 6ef770a1): the queued firing belongs to an
   *  owner-armed schedule (promptSetBy 'user') — the drain re-threads
   *  scheduleOwnerArmed so the delayed turn renders EXPANDED like the direct
   *  fire path would. Absent = machine/system/legacy row. */
  ownerArmed?: boolean;
  /** 'schedule' kind only (cohesive-chat wave 2026-09-28): the queued row is a
   *  TURN CONTINUATION of a human ask on this same chat — chat-agent/
   *  turn-continuation.ts armed it at the previous run's finalize. The drain
   *  threads it as ChatAgentRunArgs.continuation (machine origin, no user row,
   *  no wake preamble; the result posts as a new assistant message and the
   *  task card on the original row flips). Never set on user / agent / webhook
   *  rows. Type lives in turn-continuation.ts (ContinuationRun). */
  continuation?: import('./turn-continuation').ContinuationRun;
}

/** Outlives any realistic queue dwell (20-deep FIFO of minutes-long runs). */
const ORIGIN_STASH_TTL_SEC = 24 * 60 * 60;
const originStashKey = (id: string) => `chat:pendingorigin:${id}`;

export interface PendingChatMessageRow {
  id: string;
  chatId: string;
  userId: string;
  content: string;
  mode: string | null;
  source: string;
  /** Staged upload ids riding the queue (ac65d51e) — resolved at drain. */
  uploadIds?: unknown;
  createdAt: Date;
}

/**
 * Persist a message for later delivery. Throws AppError(409) when the chat's
 * queue is full (the ONLY remaining 409 on the busy-send paths). Returns the
 * new row's id and its 1-based FIFO position.
 */
export async function enqueueChatMessage(args: {
  chatId: string;
  userId: string;
  content: string;
  mode?: string | null;
  source: PendingChatMessageSource;
  /** AGENT/WEBHOOK sends only: fleet origin (+ agent wake-depth) to replay at drain time. */
  origin?: PendingSendOrigin;
  /** Staged /crossmodel/upload ids (ac65d51e) — persist with the row and
   *  EXTEND each blob's Redis TTL so attachments outlive the queue dwell. */
  uploadIds?: string[];
}): Promise<{ id: string; position: number; coalesced?: true }> {
  const count = await prisma.pendingChatMessage.count({ where: { chatId: args.chatId } });
  if (count >= MAX_QUEUE_DEPTH) {
    // FULL-QUEUE COALESCE (autonomy loop #15, 2026-09-21): a 409 here LOSES the
    // message — the sender's tool call fails and the report-up is gone (8 lost
    // in 4 h while the Fleet Supervisor's queue sat at 20). An AGENT send whose
    // sender already has a row waiting is appended to that row instead: the
    // two parts deliver as one message, provenance headers intact.
    const merged = await coalesceIntoSameSender(args, count).catch(() => null);
    if (merged) return merged;
    throw new AppError(
      409,
      `Message queue is full for this chat (${MAX_QUEUE_DEPTH} pending) — wait for the active run to finish and drain it, then resend.`,
    );
  }
  if (args.uploadIds?.length) {
    // Queued attachments (ac65d51e): extend staged blob Redis TTLs BEFORE the
    // row lands in Postgres so a concurrent drainer never sees expiring blobs
    // and never races ahead of the origin-stash write below. Best-effort: a
    // Redis hiccup leaves the default TTL and the drain annotates expiry.
    const { attachmentKey } = await import('../upload.controller');
    await Promise.all(
      args.uploadIds.map((id) => redisClient.expire(attachmentKey(id), ORIGIN_STASH_TTL_SEC).catch(() => 0)),
    );
  }
  const userCountBefore = args.source === 'user'
    ? await prisma.pendingChatMessage.count({ where: { chatId: args.chatId, source: 'user' } })
    : count;
  const row = await prisma.pendingChatMessage.create({
    data: {
      chatId: args.chatId,
      userId: args.userId,
      content: sanitizePgText(args.content), // ticket f62012e3: text column rejects NUL; queued agent/user text must never bounce the enqueue
      mode: args.mode ?? null,
      source: args.source,
      ...(args.uploadIds?.length ? { uploadIds: sanitizePgJson(args.uploadIds) } : {}),
    },
  });
  if (args.origin) {
    await redisClient
      .set(originStashKey(row.id), JSON.stringify(args.origin), { EX: ORIGIN_STASH_TTL_SEC })
      .catch(() => {}); // best-effort — see PendingSendOrigin
  }
  return { id: row.id, position: (args.source === 'user' ? userCountBefore : count) + 1 };
}

/** Ceiling for a coalesced row's content — past it the send is refused (409) as before. */
export const QUEUE_COALESCE_MAX_CHARS = 24_000;
export const COALESCED_FOLLOW_UP_PREFIX = '[+ FOLLOW-UP from the same sender';

async function coalesceIntoSameSender(
  args: { chatId: string; content: string; source: PendingChatMessageSource; origin?: PendingSendOrigin; uploadIds?: string[] },
  pendingCount: number,
): Promise<{ id: string; position: number; coalesced: true } | null> {
  if (args.source !== 'agent' || args.origin?.kind !== 'agent' || !args.origin.sourceChatId || args.uploadIds?.length) return null;
  const sender = args.origin.sourceChatId;
  const rows = await prisma.pendingChatMessage.findMany({
    where: { chatId: args.chatId, source: 'agent' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MAX_QUEUE_DEPTH,
    select: { id: true, content: true, createdAt: true, uploadIds: true },
  });
  // Newest first regardless of driver ordering — the sender's LATEST row absorbs the follow-up.
  const newestFirst = (rows as Array<{ id: string; content: string; createdAt: Date; uploadIds?: unknown }>)
    .slice()
    .sort((a, b) => (new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()) || (b.id > a.id ? 1 : -1));
  for (const r of newestFirst) {
    const uploads = Array.isArray(r.uploadIds) ? (r.uploadIds as unknown[]).filter((x) => typeof x === 'string' && (x as string).length > 0) : [];
    if (uploads.length) continue; // attachment rows drain singly — never merge into them
    const raw = await redisClient.get(originStashKey(r.id)).catch(() => null);
    if (!raw) continue;
    let o: PendingSendOrigin | null = null;
    try { o = JSON.parse(raw) as PendingSendOrigin; } catch { continue; }
    if (o?.kind !== 'agent' || o.sourceChatId !== sender) continue;
    const suffix = `\n\n${COALESCED_FOLLOW_UP_PREFIX} ${sender.slice(0, 8)}, queued ${new Date().toISOString()} while this chat's queue was full (${MAX_QUEUE_DEPTH} pending) — read both parts as one report]\n${sanitizePgText(args.content)}`; // ticket f62012e3 (cross-family review): a poisoned follow-up must never throw the coalesce back into the 409 message-loss path
    if (r.content.length + suffix.length > QUEUE_COALESCE_MAX_CHARS) return null;
    if (typeof (prisma as any).$executeRaw === 'function') {
      // Atomic SQL append: prevents lost updates under concurrent coalesces
      // and skips cleanly (0 rows updated) if a drainer just consumed the row
      // or another coalesce pushed it past QUEUE_COALESCE_MAX_CHARS.
      const updated = await prisma.$executeRaw`
        UPDATE "pending_chat_messages"
        SET "content" = "content" || ${suffix}
        WHERE "id" = ${r.id}
          AND char_length("content") + char_length(${suffix}) <= ${QUEUE_COALESCE_MAX_CHARS}`;
      if (Number(updated) <= 0) continue;
    } else {
      await prisma.pendingChatMessage.update({ where: { id: r.id }, data: { content: `${r.content}${suffix}` } });
    }
    const ahead = await prisma.pendingChatMessage.count({ where: { chatId: args.chatId, createdAt: { lt: r.createdAt } } }).catch(() => 0);
    return { id: r.id, position: Math.min(pendingCount, ahead + 1), coalesced: true };
  }
  return null;
}

/**
 * Head of a chat's queue for the finalize's fairness arbitration (loop #15):
 * the OLDEST row of any class, reported as source 'user' whenever any human
 * row waits (peekOldest serves user rows first, so that is the row a drain
 * would start). null = empty queue. Never throws.
 */
export async function oldestPendingHead(chatId: string): Promise<{ createdAt: Date; source: string } | null> {
  try {
    const rows = await prisma.pendingChatMessage.findMany({
      where: { chatId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 1,
      select: { createdAt: true, source: true },
    });
    const row = rows?.[0];
    if (!row) return null;
    if (row.source !== 'user') {
      const users = await prisma.pendingChatMessage.count({ where: { chatId, source: 'user' } }).catch(() => 0);
      if (users > 0) return { createdAt: row.createdAt, source: 'user' };
    }
    return { createdAt: row.createdAt, source: row.source };
  } catch {
    return null;
  }
}

/** The origin stash for a queued row (null when absent/expired/hiccup). Read-only — deletePending clears it. */
export async function readPendingOrigin(id: string): Promise<PendingSendOrigin | null> {
  try {
    const raw = await redisClient.get(originStashKey(id));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.kind === 'agent' || parsed?.kind === 'webhook' || parsed?.kind === 'schedule' ? (parsed as PendingSendOrigin) : null;
  } catch {
    return null;
  }
}

/**
 * The next queued message for a chat, or null when empty. USER-origin rows
 * drain FIRST (owner incident 2026-09-04, chat c0e22e36: the owner's typed
 * question sat 12 minutes behind queued machine/relay traffic in a plain FIFO)
 * — the `source` column ('user' vs 'agent'/'webhook') is the origin marker,
 * captured at enqueue. Within each class the order stays FIFO (createdAt, id),
 * so two user messages still deliver in the order they were typed.
 */
export async function peekOldest(chatId: string): Promise<PendingChatMessageRow | null> {
  const user = await prisma.pendingChatMessage.findFirst({
    where: { chatId, source: 'user' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (user) return user;
  return prisma.pendingChatMessage.findFirst({
    where: { chatId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}

/**
 * Coalesced report-up digest (owner 2026-09-14 — the Fleet Supervisor ran 50
 * turns in 3 h, 24 of them one-message agent report-ups queued while it was
 * busy): the oldest consecutive AGENT rows for a chat, FIFO, up to `limit`,
 * drained as ONE turn by chat-agent drainChatQueue. USER rows are never
 * batched (a human turn is a human turn) and rows carrying staged uploads
 * drain singly (attachment resolution is per-row).
 */
export const AGENT_DRAIN_BATCH_MAX = 6;
export async function peekOldestAgentBatch(chatId: string, limit: number = AGENT_DRAIN_BATCH_MAX): Promise<PendingChatMessageRow[]> {
  const rows = await prisma.pendingChatMessage.findMany({
    where: { chatId, source: 'agent' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: Math.max(1, limit),
  });
  // Leading run of upload-free rows only (FIFO within the agent class is preserved).
  const out: PendingChatMessageRow[] = [];
  for (const r of rows as PendingChatMessageRow[]) {
    const uploads = Array.isArray(r.uploadIds) ? (r.uploadIds as unknown[]).filter((x) => typeof x === 'string' && (x as string).length > 0) : [];
    if (uploads.length) break;
    out.push(r);
  }
  return out;
}

/** Remove a queued row (after its run has successfully started) + its origin stash. */
export async function deletePending(id: string): Promise<void> {
  await prisma.pendingChatMessage.delete({ where: { id } });
  await redisClient.del(originStashKey(id)).catch(() => {});
}

/**
 * CONSUME-AT-PERSIST — the MERGE-1 cutover kill-window fix (2026-11-05).
 *
 * THE DEFECT. Delivery of a queued row is two independent writes: the drain
 * deletes `pending_chat_messages` (chat-agent.service drainChatQueue, right
 * after `startDetachedChatRun` returns) and the detached run persists the
 * transcript row later (runChatAgentTurnInner's user-row create). A blue-green
 * cutover kills the old colour anywhere in between, so the handover had TWO
 * reachable failure modes and no ordering fixes both:
 *   · kill between the CLAIM and the DELETE -> the row survives, the run may
 *     have persisted; once the Redis liveness key expires (LIVE_RUN_TTL_SEC =
 *     60 s) the surviving colour peeks the same row and starts a SECOND run
 *     for the same content => DUPLICATION;
 *   · kill between the DELETE and the PERSIST -> the row is gone and the
 *     content was never written => LOSS (the pre-existing order made this the
 *     likelier of the two, because the delete is synchronous in the drain
 *     while the persist runs detached).
 * Deleting BEFORE the start converts duplication into loss (proved in
 * message-queue.merge1-bluegreen.test.ts) — so neither order is safe. The
 * writes must be ONE write.
 *
 * THE FIX. Create the transcript row(s) and delete the consumed pending rows
 * in a single Postgres transaction. Then every kill point resolves safely:
 *   · before the commit  -> nothing happened: the row survives, the message is
 *     absent, the next drain delivers it (no loss, and not a duplication
 *     because the content was never persisted);
 *   · after the commit   -> both effects exist exactly once (no duplication,
 *     because the row cannot outlive the persist).
 * `deleteMany` (not `delete`) is deliberate: a row already removed by an
 * unrelated deliberate-drop path is simply not matched, so the consume is
 * idempotent and never throws on a row that is gone.
 *
 * Callers pass the ids of the rows whose CONTENT the messages carry. A caller
 * with no ids keeps the plain create (no transaction is opened needlessly).
 */
export interface CoalescedBatchItem {
  id: string;
  content: string;
  sourceChatId?: string;
  supersededNote?: string | null;
  uploadIds?: string[];
}

export interface CoalescedBatchResult {
  message: string;
  dedupedRows: number;
  keptCount: number;
}

/**
 * Build the delivered prompt for one or more drained agent queue rows.
 * Shared by `drainChatQueue` and `createMessagesConsumingPending`'s partial-
 * cancellation rebuild so a cancelled row's text is NEVER persisted or executed.
 */
export function formatCoalescedAgentBatch(
  items: ReadonlyArray<CoalescedBatchItem>,
  opts?: { dedupe?: boolean },
): CoalescedBatchResult {
  if (items.length === 0) return { message: '', dedupedRows: 0, keptCount: 0 };
  if (items.length === 1) {
    const only = items[0];
    const msg = only.supersededNote ? `${only.supersededNote}\n${only.content}` : only.content;
    return { message: msg, dedupedRows: 0, keptCount: 1 };
  }
  const AGENT_HDR = '[AGENT-SENT MESSAGE';
  const dedupeOn = opts?.dedupe ?? (process.env.CHAT_AGENT_BATCH_DEDUPE_DISABLED !== '1');
  const bodyList: Array<{ body: string; note: string; src?: string; count: number }> = [];
  for (const item of items) {
    const body = String(item.content ?? '').trim();
    const note = item.supersededNote ? `${item.supersededNote}\n` : '';
    const src = item.sourceChatId;
    const prev = dedupeOn ? bodyList.find((b) => b.body === body && b.src === src) : undefined;
    if (prev) {
      prev.count += 1;
      continue;
    }
    bodyList.push({ body, note, src, count: 1 });
  }
  const dedupedRows = bodyList.reduce((a, b) => a + b.count, 0) - bodyList.length;
  const bodies = bodyList.map((b) => {
    const dupTag = b.count > 1 ? `[same message delivered ${b.count}× — one copy shown]\n` : '';
    const body = b.body;
    if (body.startsWith(AGENT_HDR)) return `${b.note}${dupTag}${body}`;
    return `${b.note}${dupTag}${b.src ? `[queued agent message from chat ${String(b.src).slice(0, 8)} — another Digby agent, NOT the owner]\n` : ''}${body}`;
  });
  return {
    message: `[${items.length} agent messages arrived while this chat was busy — coalesced into ONE turn. Act on asks and state changes; a status-only report from a project supervisor needs no answer — do not narrate it. Owner directives in this transcript govern over all of them.]\n\n${bodies.join('\n\n— — —\n\n')}`,
    dedupedRows,
    keptCount: bodyList.length,
  };
}

export interface ConsumedPendingMessageSpec {
  chatId: string;
  role: string;
  content: string;
  metadata?: object;
}

export async function createMessagesConsumingPending(args: {
  messages: ConsumedPendingMessageSpec[];
  pendingIds: string[];
  /**
   * Optional builder called inside the transaction when only a strict subset of
   * `pendingIds` survived concurrent cancellation (`0 < claimedIds.length < pendingIds.length`),
   * rebuilding the persisted message(s) strictly from the actually claimed rows
   * so a cancelled row's text or attachments never land in the transcript.
   */
  buildMessagesForClaimedIds?: (claimedIds: string[]) => ConsumedPendingMessageSpec[];
  /** Optional observer receiving the exact claimed pending row ids after commit. */
  onClaimedIds?: (claimedIds: string[]) => void;
}): Promise<Array<{ id: string; createdAt: Date }>> {
  const { messages, pendingIds, buildMessagesForClaimedIds, onClaimedIds } = args;
  // ticket f62012e3: the DRAIN path's caller passes raw user text + userMetadata
  // (attachment filenames!) straight through — sanitize at the create boundary so
  // every caller is covered; a 22P05 inside the tx would roll back the consume and
  // re-drain the same poisoned row forever.
  const safeData = (data: { chatId: string; role: string; content: string; metadata?: object; parts?: unknown[] }) => {
    // parts destructured OUT of the base spread so the sanitized override fully
    // owns its type — `unknown[]` fails Prisma's InputJsonValue (CI Backend
    // type-check at 656884df4); object[] is the module idiom for parts.
    const { parts: rawParts, ...rest } = data;
    return {
      ...rest,
      content: sanitizePgText(data.content),
      ...(data.metadata ? { metadata: sanitizePgJson(data.metadata) } : {}),
      ...(rawParts ? { parts: sanitizePgJson(rawParts) as unknown as object[] } : {}), // ticket f62012e3 (cross-family review): future callers may pass parts — the boundary covers them
    };
  };
  if (!pendingIds.length) {
    const rows = [];
    for (const data of messages) rows.push(await prisma.crossModelMessage.create({ data: safeData(data) }));
    return rows as Array<{ id: string; createdAt: Date }>;
  }
  const result = await prisma.$transaction(async (tx) => {
    // Atomically delete ONLY still-present pending row(s) FIRST inside the
    // transaction and recover the exact claimed IDs (`DELETE ... RETURNING id`
    // on real Postgres, with transactional findMany+deleteMany and legacy
    // deleteMany-only fallbacks for unit-test mocks). If every peeked row was
    // cancelled/consumed concurrently, abort BEFORE inserting any transcript row.
    // If a multi-row coalesced batch was PARTIALLY cancelled, rebuild the
    // transcript message(s) strictly from the actually claimed surviving rows.
    let claimedIds: string[] = [];
    if (typeof (tx as any).$queryRaw === 'function') {
      const deleted = await (tx as any).$queryRaw<Array<{ id: string }>>`
        DELETE FROM "pending_chat_messages"
        WHERE "id" = ANY(${pendingIds}::text[])
        RETURNING "id"`;
      claimedIds = Array.isArray(deleted)
        ? deleted.map((r) => String(r?.id ?? '')).filter(Boolean)
        : [];
    } else if (typeof (tx as any).pendingChatMessage?.findMany === 'function') {
      const present = await (tx as any).pendingChatMessage.findMany({
        where: { id: { in: pendingIds } },
        select: { id: true },
      });
      claimedIds = Array.isArray(present)
        ? present.map((r: { id?: string }) => String(r?.id ?? '')).filter(Boolean)
        : [];
      if (claimedIds.length === 0) return { created: [] as Array<{ id: string; createdAt: Date }>, claimedIds: [] as string[] };
      const del = await tx.pendingChatMessage.deleteMany({ where: { id: { in: claimedIds } } });
      if (typeof del?.count === 'number' && del.count === 0) {
        return { created: [] as Array<{ id: string; createdAt: Date }>, claimedIds: [] as string[] };
      }
    } else {
      const del = await tx.pendingChatMessage.deleteMany({ where: { id: { in: pendingIds } } });
      if (typeof del?.count === 'number' && del.count === 0) {
        return { created: [] as Array<{ id: string; createdAt: Date }>, claimedIds: [] as string[] };
      }
      claimedIds = pendingIds.slice();
    }
    if (claimedIds.length === 0) {
      return { created: [] as Array<{ id: string; createdAt: Date }>, claimedIds: [] as string[] };
    }
    // Preserve caller FIFO ordering across the claimed subset.
    const claimedSet = new Set(claimedIds);
    const orderedClaimedIds = pendingIds.filter((id) => claimedSet.has(id));
    const messagesToPersist =
      orderedClaimedIds.length < pendingIds.length && typeof buildMessagesForClaimedIds === 'function'
        ? buildMessagesForClaimedIds(orderedClaimedIds)
        : messages;
    if (messagesToPersist.length === 0) {
      return { created: [] as Array<{ id: string; createdAt: Date }>, claimedIds: [] as string[] };
    }
    const created: Array<{ id: string; createdAt: Date }> = [];
    for (const data of messagesToPersist) created.push(await tx.crossModelMessage.create({ data: safeData(data) }));
    return { created, claimedIds: orderedClaimedIds };
  });
  if (result.created.length === 0) return [];
  onClaimedIds?.(result.claimedIds);
  // The origin stash is Redis-only (best-effort by design) — cleared AFTER the
  // durable consume, so a Redis hiccup leaves a stale stash (harmless) rather
  // than dropping provenance for a message that is still queued.
  await Promise.all(result.claimedIds.map((id) => redisClient.del(originStashKey(id)).catch(() => 0)));
  // A delivered row starts with a clean attempt budget if it is ever re-queued.
  await clearDrainAttempts(result.claimedIds);
  return result.created;
}

/**
 * Consume the drained rows for a branch that persists NO transcript row of its
 * own (a turn continuation: the harness prompt is never a user row). See
 * createMessagesConsumingPending for the kill-window rationale — the point
 * here is only that these rows still must not survive their delivery.
 * Best-effort by contract: the caller's content is the harness's, so a failure
 * leaves the row queued for one more round rather than losing owner content.
 */
export async function consumeDrainedPendingRows(pendingIds: string[] | undefined): Promise<void> {
  const ids = Array.isArray(pendingIds) ? pendingIds.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  if (!ids.length) return;
  await prisma.pendingChatMessage.deleteMany({ where: { id: { in: ids } } });
  await Promise.all(ids.map((id) => redisClient.del(originStashKey(id)).catch(() => 0)));
  await clearDrainAttempts(ids);
}

/**
 * Ticket 0acd5691: cancel any queued turn-continuation rounds for `chatId`
 * (source 'schedule' whose Redis origin carries `continuation`, or whose body
 * starts with the continuation marker). Called when the owner confirms a
 * staged confirmation card in the UI so a stale queued continuation round
 * never races with or contradicts the confirmed action. Never touches user
 * queued messages, agent sends, webhooks, or regular scheduled wakes.
 * Best-effort: returns the number of dropped continuation rows.
 */
export async function cancelPendingContinuationsForChat(chatId: string): Promise<number> {
  if (!chatId) return 0;
  try {
    const rows = await prisma.pendingChatMessage.findMany({
      where: { chatId, source: 'schedule' },
      select: { id: true, content: true },
      take: MAX_QUEUE_DEPTH,
    });
    if (!rows.length) return 0;
    const toDrop: string[] = [];
    for (const r of rows) {
      let isCont = /\[(?:HARNESS|TURN) CONTINUATION\b/.test(r.content || '');
      if (!isCont) {
        try {
          const raw = await redisClient.get(originStashKey(r.id));
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.continuation) isCont = true;
          }
        } catch { /* best-effort */ }
      }
      if (isCont) toDrop.push(r.id);
    }
    if (!toDrop.length) return 0;
    await consumeDrainedPendingRows(toDrop);
    return toDrop.length;
  } catch {
    return 0;
  }
}
/**
 * DRAIN ATTEMPT BOUND — companion to consume-at-persist (MERGE-1 kill-window
 * fix, 2026-11-05). Consuming at persist is what makes a killed delivery LOSE
 * nothing (the failed transaction rolls back and the row stays queued), but
 * that also means a row whose persist keeps failing is re-drained by the
 * finished run's own finally — which is a tight retry LOOP, not a recovery.
 * This counts delivery attempts per row so the immediate chain gives up after
 * a small number; the row stays QUEUED (never dropped) and the periodic
 * sweeper/nudge still retries it later, so nothing is lost either way.
 *
 * FAIL-CLOSED FOR LOOP PREVENTION (2026-11-05 rework — the OOM defect).
 * The first cut of this bound read the count ONLY from Redis and answered 0 on
 * any Redis error ("fail-open, so a cache hiccup can never block a delivery").
 * That polarity is WRONG for a bound whose entire job is to stop a hot loop: it
 * is blind exactly when the system is unhealthy, which is when the loop fires.
 * Measured (preemption.test.ts, source WITH the fix vs origin/main): 19/19
 * passing in 4.078s without the fix, versus 0 tests in 173.66s with it — a jest
 * worker SIGTERM at 4041.3 MB of a 4137.4 MB heap. Mechanism: the persist threw,
 * the row was never consumed, the finished run's own finally re-drained the SAME
 * head row, and the Redis-only counter (a mocked/degraded Redis answers 0) never
 * tripped — an unbounded promise chain, no progress per cycle.
 *
 * The bound is therefore now IN-PROCESS AUTHORITATIVE: a plain Map cannot fail,
 * so the immediate chain can never be unbounded. Redis is kept only as a
 * cross-instance BACKSTOP with a short window; it is read, never required.
 *
 * PROGRESS MODEL: at most MAX_DRAIN_ATTEMPTS deliveries per row, then a bounded
 * COOLDOWN during which the drain declines instantly (a Map lookup — no run
 * started, no persist attempted) and the periodic sweeper/nudge retries later.
 * The row is never dropped; a transient fault recovers without operator action
 * and a permanent one cannot spin.
 */
const drainAttemptKey = (id: string) => `chat:pendingattempt:${id}`;
/**
 * Fleet-wide consecutive-trip counter (ticket 6912a43a, 2026-11-13).
 *
 * The local `drainTrips` map is per-PROCESS. A row whose persist fails
 * deterministically is retried by whichever worker's sweep/nudge/finally
 * reaches it first, and production runs SEVERAL backend processes (web +
 * worker across boxes) that all restart every few hours on the deploy wave —
 * so every process kept tripping its own "first" trip and announcing at warn:
 * measured 2026-11-12, ONE queue row (cmwaif5vs000101kbayigujhe) produced 57
 * warn rows in 36 h, every single one reading "consecutive trip 1", in
 * 6–7-minute pairs (two processes) recurring every ~1.5–2.5 h (restarts).
 * The a9f1f326 "announce ONCE" promise was true only per process.
 *
 * This key carries the CONSECUTIVE-TRIP count in Redis so it survives restarts
 * and is shared by every process; the announce decision reads it through a
 * SET NX latch (below) so exactly ONE process fleet-wide ever warns per
 * undelivered-row episode. Both are backstops for the LOCAL state, never
 * authorities: a Redis error fails OPEN to the local count (the cooldown
 * itself is enforced by the in-process ledger, which cannot fail).
 */
const drainTripKey = (id: string) => `chat:pendingtripcount:${id}`;
/**
 * The one-warn latch: SET NX wins for exactly one process per episode. Cleared
 * by CONSUME together with every other piece of the row's failure history, so
 * a row that recovers and later fails again announces itself afresh (the
 * honest reset a9f1f326 gave the single-process case).
 */
const drainAnnounceKey = (id: string) => `chat:pendingannounce:${id}`;
/** Cross-instance backstop window (the local ledger is the authority). */
const DRAIN_ATTEMPT_TTL_SEC = 60 * 5;
/** Immediate-chain attempts before the drain stops starting runs for one row. */
export const MAX_DRAIN_ATTEMPTS = 3;
/** Quiet window after the FIRST trip — no run is started for the row. */
const DRAIN_COOLDOWN_MS = 60_000;
/**
 * Ceiling on the ESCALATED quiet window (ticket a9f1f326, 2026-11-10).
 *
 * The pre-fix bound had a single fixed 60 s cooldown, so a row that can NEVER
 * be delivered (its persist fails deterministically) cycled forever: 3 fresh
 * run-starts → trip → 60 s → repeat, re-triggering the same `exceeded N
 * immediate deliveries` warn on EVERY cycle. Measured in prod: ONE row
 * (cmw9qxzf5000101mee7cvseo3, chat 1519e0ee) produced 64 warn rows in 24 h,
 * 2–4 minutes apart — the log line was level-triggered in the long run because
 * nothing carried the trip count across the cooldown.
 *
 * Each consecutive trip now doubles the window (60 s, 2 m, 4 m … capped here),
 * so a permanently poisoned row costs ~1 run-start per 30 minutes instead of
 * per minute, and — see the announce policy below — logs ONCE instead of
 * forever. A TRANSIENT fault still heals without operator action: the trip
 * count is cleared the moment the row is CONSUMED, and a healed row simply
 * resumes on the next sweep inside the current window (at most one window of
 * extra latency, which is the price of not hammering a failing persist).
 */
const DRAIN_COOLDOWN_MAX_MS = 30 * 60_000;
/**
 * How long a row's ESCALATION history is remembered (ticket a9f1f326). It must
 * outlive every cooldown — otherwise each window would reset the backoff to
 * 60 s and the escalation would be decorative. Cleared on CONSUME (the honest
 * "this row works again" reset) and expired here so a long-lived worker cannot
 * leak rows.
 */
const DRAIN_TRIP_RETENTION_MS = 24 * 60 * 60_000;
/**
 * Redis TTL for the fleet-wide trip count and announce latch (6912a43a) — the
 * same 24 h retention as the local `drainTrips` history, in seconds. Redis
 * expires what consume would have cleared anyway, so an unconsumed row's
 * backstop state can never outlive the episode it describes.
 */
const DRAIN_TRIP_TTL_SEC = 24 * 60 * 60;
/**
 * Local ledger entry lifetime. Must EXCEED a failing delivery cycle: if it were
 * shorter than a typical failing run, the count would reset to 1 every cycle and
 * only the Redis backstop would ever trip the bound (review 2026-11-05) — which
 * is precisely the blindness this rework removes.
 */
const LOCAL_ATTEMPT_WINDOW_MS = 10 * 60_000;

/**
 * In-process ledger — the AUTHORITATIVE bound. `{ n }` counts attempts in the
 * current window; `{ until }` is a tripped cooldown (a row that exhausted its
 * budget). Pruned on every write so a long-lived worker cannot leak rows.
 */
const localDrainLedger = new Map<string, { n: number; at: number } | { until: number }>();
/**
 * CONSECUTIVE-TRIP escalation state, kept SEPARATE from `localDrainLedger` on
 * purpose: `isDrainCoolingDown` deletes the ledger entry when a cooldown
 * expires, so escalation state stored there would be wiped exactly when the
 * next decision needs it. See DRAIN_TRIP_RETENTION_MS.
 */
const drainTrips = new Map<string, { trips: number; at: number }>();
let lastLocalPrune = 0;

function pruneLocalLedger(now: number): void {
  if (now - lastLocalPrune < 30_000) return;
  lastLocalPrune = now;
  for (const [id, entry] of localDrainLedger) {
    const dead = 'until' in entry ? entry.until <= now : now - entry.at > LOCAL_ATTEMPT_WINDOW_MS;
    if (dead) localDrainLedger.delete(id);
  }
  for (const [id, entry] of drainTrips) {
    if (now - entry.at > DRAIN_TRIP_RETENTION_MS) drainTrips.delete(id);
  }
}

/**
 * Is this row inside its post-bound cooldown? A Map lookup only — deliberately
 * synchronous and failure-free, because this is the guard that must hold when
 * everything else (Redis, the DB) is down.
 */
export function isDrainCoolingDown(id: string): boolean {
  const entry = localDrainLedger.get(id);
  if (!entry || !('until' in entry)) return false;
  if (entry.until > Date.now()) return true;
  localDrainLedger.delete(id);
  return false;
}

/**
 * Count one delivery attempt for a queued row; returns the new count.
 * The LOCAL count is always incremented first and cannot fail, so the bound is
 * guaranteed to trip; the Redis count is layered on when available.
 */
export async function noteDrainAttempt(id: string): Promise<number> {
  const now = Date.now();
  pruneLocalLedger(now);
  const prior = localDrainLedger.get(id);
  const local = (prior && 'n' in prior && now - prior.at <= LOCAL_ATTEMPT_WINDOW_MS ? prior.n : 0) + 1;
  localDrainLedger.set(id, { n: local, at: now });
  let remote = 0;
  try {
    const n = await redisClient.incr(drainAttemptKey(id));
    if (n === 1) await redisClient.expire(drainAttemptKey(id), DRAIN_ATTEMPT_TTL_SEC).catch(() => 0);
    remote = Number(n) || 0;
  } catch {
    remote = 0; // backstop only — the local count above is what enforces the bound
  }
  return Math.max(local, remote);
}

/**
 * Trip the cooldown for a row that exhausted its budget, ESCALATING the window
 * on each consecutive trip (ticket a9f1f326).
 *
 * The pre-fix cut reset BOTH counters and always cooled for a fixed 60 s, so a
 * permanently undeliverable row re-earned 3 run-starts and re-announced itself
 * forever (measured: 64 warns / 24 h for ONE row). Two things change here:
 *
 *  - the WINDOW doubles per consecutive trip, capped at
 *    DRAIN_COOLDOWN_MAX_MS, so a poisoned row costs ~1 run-start per 30 min;
 *  - the caller announces the FIRST trip only (`announce: true`), then logs the
 *    steady state at info. The condition is unchanged and still recorded on
 *    every trip — it is just no longer RE-announced every window, which is what
 *    made a level-triggered condition look like a recurring incident.
 *
 * The attempt counter is still reset (both legs) so a RECOVERED row does not
 * inherit a lifetime tally; the escalation history is kept separately in
 * `drainTrips` and cleared by consume.
 */
export async function tripDrainCooldown(
  id: string,
): Promise<{ trips: number; cooldownMs: number; announce: boolean }> {
  const now = Date.now();
  pruneLocalLedger(now);
  const prior = drainTrips.get(id);
  const localTrips = (prior && now - prior.at <= DRAIN_TRIP_RETENTION_MS ? prior.trips : 0) + 1;
  drainTrips.set(id, { trips: localTrips, at: now });
  // ARM the in-process cooldown BEFORE the first await (review round 2, D4):
  // the ledger is the authority that "cannot fail", yet it was only written
  // after the awaited Redis legs below — a concurrent same-process caller
  // inside that gap saw `not cooling down`. Arm on the LOCAL estimate now (a
  // floor: the fleet merge can only raise trips, and the final write re-arms
  // with the merged window), so the gap sees the local cooldown at minimum.
  localDrainLedger.set(id, {
    until: now + Math.min(DRAIN_COOLDOWN_MS * 2 ** (localTrips - 1), DRAIN_COOLDOWN_MAX_MS),
  });
  // FLEET-WIDE legs (ticket 6912a43a). Both are backstops, never authorities:
  // the cooldown itself is enforced by the in-process ledger above, which
  // cannot fail, so every Redis lapse degrades to the single-process
  // a9f1f326 behaviour instead of blocking the drain.
  let trips = localTrips;
  try {
    // The consecutive-trip count shared across processes and restarts: max()
    // never UN-escalates because a fresh process or a Redis flush saw fewer
    // trips, and never loses a trip another process paid.
    const remote = await redisClient.incr(drainTripKey(id));
    // Refresh the TTL on EVERY trip, not just the first (adversarial review
    // F1 on this family's lane): anchoring it to the first INCR let the key
    // expire 24 h into a still-failing episode — a process restarted after
    // that saw INCR→1 and cooled for 60 s again — and a process death
    // between INCR and EXPIRE could leave a TTL-less key no later trip
    // ever repaired. Refresh unconditionally; the catch keeps it a
    // backstop, never a blocker.
    await redisClient.expire(drainTripKey(id), DRAIN_TRIP_TTL_SEC).catch(() => 0);
    trips = Math.max(localTrips, Number(remote) || 0);
  } catch { /* backstop only */ }
  // Merge against the CURRENT map value before writing back (review F3): a
  // sibling call in this same process may have recorded a higher count while
  // we awaited Redis — a plain set would clobber it. Redis INCR stays the
  // monotone authority; this keeps the local view monotone inside the race.
  const concurrent = drainTrips.get(id);
  if (concurrent && concurrent.trips > trips) trips = concurrent.trips;
  drainTrips.set(id, { trips, at: now });
  let announce = localTrips === 1;
  try {
    // ONE warn per stuck-row episode FLEET-WIDE — this latch is the
    // AUTHORITY for the announce decision, not a backstop (review F2): a
    // healthy Redis answering `null` (another process holds it) means this
    // process logs the steady state at info even on its own local trip 1,
    // which is the whole point (the 57-rows-in-36h recurrence). Only a
    // Redis ERROR fails open to the local answer.
    const claimed = await redisClient.set(drainAnnounceKey(id), String(now), { NX: true, EX: DRAIN_TRIP_TTL_SEC });
    if (claimed === 'OK') announce = true;
    else if (claimed === null) {
      announce = false;
      // REFRESH the latch TTL on the LOSING branch (review round 2, D3): the
      // trip-count key refreshes on every trip but this key did not, so an
      // episode outliving 24 h let the latch lapse MID-EPISODE and every
      // process re-announced (~1 warn/day instead of one per episode).
      // Refreshing here ties the latch's lifetime to the episode's continued
      // activity — exactly the trip-count key's rule — while CONSUME still
      // clears it on recovery and the .catch keeps it a backstop.
      await redisClient.expire(drainAnnounceKey(id), DRAIN_TRIP_TTL_SEC).catch(() => 0);
    }
    // anything else (undefined: an unimplemented test double, a degraded
    // client) leaves the local answer in force — fail OPEN.
  } catch { /* backstop only */ }
  // 60s, 2m, 4m, 8m, 16m, then pinned at the 30m ceiling.
  const cooldownMs = Math.min(DRAIN_COOLDOWN_MS * 2 ** (trips - 1), DRAIN_COOLDOWN_MAX_MS);
  localDrainLedger.set(id, { until: now + cooldownMs });
  await redisClient.del(drainAttemptKey(id)).catch(() => 0);
  return { trips, cooldownMs, announce };
}

/** Clear the attempt budget for rows that were CONSUMED (a successful delivery). */
async function clearDrainAttempts(ids: string[]): Promise<void> {
  for (const id of ids) {
    localDrainLedger.delete(id);
    // A CONSUMED row is the honest "this row works again" reset — the next time
    // it fails it starts over from the 60 s window and announces itself once
    // (ticket a9f1f326). Kept separate from the ledger entry above, which
    // isDrainCoolingDown also deletes on expiry.
    drainTrips.delete(id);
  }
  await Promise.all(ids.map((id) => Promise.all([
    redisClient.del(drainAttemptKey(id)).catch(() => 0),
    // 6912a43a: the fleet-wide trip count and the one-warn latch are part of
    // the row's failure history — a CONSUMED row must reset them too, or a row
    // that recovers would never announce a LATER failure episode (its latch
    // from the first episode would still hold).
    redisClient.del(drainTripKey(id)).catch(() => 0),
    redisClient.del(drainAnnounceKey(id)).catch(() => 0),
  ])));
}

/**
 * TEST-ONLY: drop the in-process ledger. It is module state, so a jest file
 * that resets its id counter between cases mints the SAME row ids again and the
 * attempts of an earlier case carry over (they accumulated 1→2→3→4 and tripped
 * the cooldown, so later cases never reached the persist at all). Production
 * ids are cuids and never collide; only fixtures need this. Not called by any
 * production path.
 */
export function __resetDrainAttemptLedgerForTests(): void {
  localDrainLedger.clear();
  // The escalation history is separate state (see drainTrips) — a fixture that
  // only cleared the ledger would carry a prior case's trip count into the next
  // one and skip its announce, re-creating exactly the cross-case bleed this
  // helper exists to prevent.
  drainTrips.clear();
  lastLocalPrune = 0;
}

/**
 * TEST-ONLY: run the CONSUME reset (clearDrainAttempts) for rows without
 * driving the prisma-consuming paths. 6912a43a's pin needs to prove the
 * fleet-wide legs (trip count + announce latch) are cleared on consume; the
 * real callers are createMessagesConsumingPending / consumeDrainedPendingRows,
 * which require a prisma mock far heavier than the contract needs.
 */
export async function __clearDrainAttemptsForTests(ids: string[]): Promise<void> {
  await clearDrainAttempts(ids);
}

/**
 * Shorten the enqueue's 24h TTL pin back to the normal 15-min upload TTL after
 * a SUCCESSFUL drain (Wave 9A P1 #7): immediate DEL broke Turn 2 tools like
 * `fill_pdf_form` that still read staged upload binaries by uploadId during
 * execution, while EX 900 keeps Redis memory bounded without starving tools.
 */
export async function consumePendingUploads(uploadIds: string[]): Promise<void> {
  if (!uploadIds.length) return;
  const { attachmentKey } = await import('../upload.controller');
  await Promise.all(uploadIds.map((id) => redisClient.expire(attachmentKey(id), 900).catch(() => 0)));
}

/**
 * Supersession-marker support (ticket c6db9c72, 2026-09-16): a queued agent
 * steer can be DELIVERED long after its source chat moved on — the owner may
 * have ruled there after the steer was queued, and a receiver ruling on the
 * cold copy inverts the owner's call (the 23:01Z fleet incident: spark's
 * stand-down steer delivered with the owner's 22:42Z ruling sitting unread in
 * the source chat). The drain checks each distinct source chat for
 * owner-authored rows NEWER than the row's enqueue time and annotates the
 * delivered copy.
 *
 * "Owner-authored" = role 'user' whose metadata.origin is absent/'user'
 * (machine origins — schedule/hook/agent/webhook — never count). The JS-side
 * filter sidesteps Prisma's JSON-null / missing-key edge cases: owner rows
 * variously carry SQL-NULL metadata, {origin:'user'}, or attachment-only
 * metadata. One bounded indexed query per distinct source chat
 * (crossmodel_messages(chatId, createdAt), newest 50 rows in the window).
 * Best-effort: a DB hiccup yields no marker and never blocks delivery.
 */
export async function latestOwnerRowsAfter(
  queries: ReadonlyArray<{ sourceChatId: string | undefined; since: Date }>,
): Promise<Map<string, Date | null>> {
  const out = new Map<string, Date | null>();
  // Dedupe source chats, keeping the OLDEST since per chat (widest window).
  const byChat = new Map<string, Date>();
  for (const q of queries) {
    if (!q?.sourceChatId || !(q.since instanceof Date) || Number.isNaN(q.since.getTime())) continue;
    const prev = byChat.get(q.sourceChatId);
    if (!prev || q.since < prev) byChat.set(q.sourceChatId, q.since);
  }
  await Promise.all(
    [...byChat].map(async ([sourceChatId, since]) => {
      try {
        const rows = await prisma.crossModelMessage.findMany({
          where: { chatId: sourceChatId, role: 'user', createdAt: { gt: since } },
          orderBy: { createdAt: 'desc' },
          take: 50,
          select: { createdAt: true, metadata: true },
        });
        let newest: Date | null = null;
        for (const r of rows) {
          const origin = (r.metadata as { origin?: unknown } | null)?.origin;
          if (origin !== undefined && origin !== null && origin !== 'user') continue;
          if (!newest || r.createdAt > newest) newest = r.createdAt;
        }
        out.set(sourceChatId, newest);
      } catch {
        out.set(sourceChatId, null); // hiccup → no marker, delivery unaffected
      }
    }),
  );
  return out;
}

/** Marker prefix for the supersession note (tests assert on this constant). */
export const SUPERSEDED_STEER_NOTE_PREFIX = '⚠ SUPERSEDED?';

/**
 * The one-line delivery note prepended to a queued agent message whose source
 * chat has an owner row NEWER than the message's own enqueue time. Advisory —
 * it tells the receiver to re-read the source chat before acting; it never
 * drops the message. Timestamps stay ISO/UTC (machine-to-machine content).
 */
export function buildSupersededSteerNote(sourceChatId: string, ownerAt: Date, queuedAt: Date): string {
  return `[${SUPERSEDED_STEER_NOTE_PREFIX} — the OWNER posted in the source chat ${sourceChatId.slice(0, 8)} at ${ownerAt.toISOString()}, AFTER this message was queued (${queuedAt.toISOString()}). What follows may be SUPERSEDED by that ruling — read the source chat (get_chat_messages) BEFORE acting on it.]`;
}

/** How many messages are waiting in a chat's queue. */
export async function countPending(chatId: string): Promise<number> {
  return prisma.pendingChatMessage.count({ where: { chatId } });
}

/** How many USER-typed messages are waiting (F3 honest-status surfaces:
 *  "your message is queued" must count the user's own sends, not machine
 *  relay traffic sharing the queue). */
export async function countPendingUser(chatId: string): Promise<number> {
  return prisma.pendingChatMessage.count({ where: { chatId, source: 'user' } });
}

// ── Queued report-up RIDER on hook/schedule wakes (hardening loop iteration 7, 2026-09-24) ──
//
// The Fleet Supervisor (24 h to 2026-09-24 12:00Z): 121 turns, busy 19.2 h of
// 24, p50 8 / p90 19 min per turn; 66 turns were single AGENT report-ups
// (project supervisors' per-sweep deltas, ~1.2 KB) drained one per turn — the
// coalesced batch drain (peekOldestAgentBatch) rarely saw two rows because
// report-ups arrive slower than the turns. Every hook (39/day) or schedule
// (16/day) wake that finds agent rows queued now carries them as a RIDER in
// the same machine turn: the row is delivered once (deleted after the wake
// STARTS — the same peek → start → delete order drainChatQueue uses) and the
// separate drain turn never happens. USER rows never ride (a human turn is a
// human turn — and a waiting human row means the wake should not be taking
// the idle window anyway); rows with staged uploads never ride (per-row
// attachment resolution); the block is bounded by WAKE_RIDER_MAX_CHARS so a
// wake prompt (~17 KB today) does not double — rows that do not fit stay
// queued and the header says so.

export const WAKE_RIDER_MAX_CHARS = 8_000;

export interface WakeRider {
  /** The queued rows riding this wake, FIFO. */
  rows: PendingChatMessageRow[];
  /** The rendered block to append to the wake prompt (before the sweep-doctrine suffix). */
  text: string;
  /** Deepest stashed hook wake-depth among the riders (0 = none) — the caller re-stamps it on the chat. */
  maxDepth: number;
  /** Queued agent rows that did NOT fit this wake (drain after the turn). */
  remaining: number;
}

/**
 * Peek the agent rows that can ride a machine wake for `chatId`. null when a
 * USER row is waiting, no upload-free agent row is queued, or
 * even the oldest row does not fit the budget (it drains on its own). Read-only:
 * consumeWakeRider deletes the rows once the wake has STARTED.
 */
export async function peekWakeRider(chatId: string, opts: { maxChars?: number } = {}): Promise<WakeRider | null> {
  if (!chatId) return null;
  const maxChars = Math.max(500, opts.maxChars ?? WAKE_RIDER_MAX_CHARS);
  try {
    if ((await countPendingUser(chatId)) > 0) return null;
    const batch = await peekOldestAgentBatch(chatId);
    if (!batch.length) return null;
    const origins = await Promise.all(batch.map((r) => readPendingOrigin(r.id)));
    // A stash that says the row is NOT an agent send (impossible for source
    // 'agent' today, kept as a guard) ends the leading run there.
    let usable = batch.length;
    for (let i = 0; i < batch.length; i++) { if (origins[i] && origins[i]!.kind !== 'agent') { usable = i; break; } }
    if (!usable) return null;
    const rows = batch.slice(0, usable);
    let notes: Array<string | null> = rows.map(() => null);
    try {
      const newestOwner = await latestOwnerRowsAfter(rows.map((r, i) => ({ sourceChatId: origins[i]?.sourceChatId, since: r.createdAt })));
      notes = rows.map((r, i) => {
        const src = origins[i]?.sourceChatId;
        const ownerAt = src ? newestOwner.get(src) : null;
        return src && ownerAt && ownerAt > r.createdAt ? buildSupersededSteerNote(src, ownerAt, r.createdAt) : null;
      });
    } catch { /* advisory */ }
    const bodies: string[] = [];
    let used = 0;
    for (let i = 0; i < rows.length; i++) {
      const b = riderBody(rows[i].content, origins[i]?.sourceChatId, notes[i]);
      if (bodies.length && used + b.length > maxChars) break;
      if (!bodies.length && b.length > maxChars) return null; // the oldest alone is too big — it drains on its own
      bodies.push(b);
      used += b.length;
    }
    const taken = rows.slice(0, bodies.length);
    const totalAgent = await prisma.pendingChatMessage.count({ where: { chatId, source: 'agent' } }).catch(() => taken.length);
    const remaining = Math.max(0, totalAgent - taken.length);
    const maxDepth = Math.max(0, ...taken.map((_r, i) => Number(origins[i]?.depth ?? 0) || 0));
    return { rows: taken, text: formatWakeRider(bodies, remaining), maxDepth, remaining };
  } catch {
    return null; // the rider is an optimization — never block a wake on it
  }
}

/** Delete the rider rows (+ origin stashes) once the wake has started. Best-effort per row; returns rows removed. */
export async function consumeWakeRider(rider: WakeRider): Promise<number> {
  let n = 0;
  for (const r of rider.rows) {
    try { await deletePending(r.id); n++; } catch { /* a surviving row re-delivers on the next drain — logged by the caller */ }
  }
  return n;
}
