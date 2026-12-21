/**
 * CHAT-2 — Regenerate and Edit-and-resend: the RERUN descriptor and the ONE
 * truncation step.
 *
 * HOW A RERUN FLOWS (no parallel run path):
 *   1. POST /chats/:id/messages/:messageId/{regenerate|edit} (message-actions
 *      module) checks ownership + eligibility and mints an ordinary stream
 *      token whose registration carries a `rerun` descriptor. NOTHING is
 *      changed in the transcript at this step.
 *   2. The client opens GET /stream?streamToken=… — the composer's own entry
 *      point (digby.controller streamQuery). Every send policy applies:
 *      auth, the stream rate limiter, the security denylist, the org quota /
 *      spend cap, Auto routing + the deep-research quota, the per-chat model
 *      override, ghost mode, the sovereign profile (all decided inside the run).
 *   3. streamQuery calls startDetachedChatRun with `rerun`. ONLY AFTER the
 *      chat's run claim is won (tryStartLiveRun + the Redis SET NX claim) does
 *      startDetachedChatRun call applyChatRerunTruncation below. If that
 *      refuses (the transcript moved since the token was minted), the claim is
 *      released and the start returns null — the caller answers with an error
 *      frame (never the busy queue).
 *   4. The run then proceeds with the orphan-recovery persistence semantics
 *      (`recoveryForMessageId` = the kept user row): no second user row, the
 *      row excluded from the history load, titling counts unchanged.
 *
 * WHY THE TRUNCATION LIVES UNDER THE CLAIM: a refused send (quota, spend cap,
 * denylist…) deletes nothing; two clicks can never run two turns (the second
 * either loses the claim or finds `expectLastMessageId` stale); and the
 * plain-chat orphan sweeper (orphan-recovery.ts Rule B — an old, latest,
 * unanswered user row in an idle chat) can never see the half-truncated chat,
 * because its fail-closed busy probe sees the claim for the whole window.
 *
 * Deliberately dependency-light (prisma + logger only) so chat-agent.service
 * can import it without a cycle.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { sanitizePgJson, sanitizePgText } from './pg-sanitize';

export type ChatRerunKind = 'regenerate' | 'edit';

/** The rerun a stream registration carries (minted by the message-actions routes only). */
export interface ChatRerun {
  kind: ChatRerunKind;
  /** The USER row the turn re-runs for. It is KEPT (an edit replaces its content). */
  userMessageId: string;
  /**
   * The chat's newest row when the token was minted — the optimistic-concurrency
   * token. The truncation refuses unless it is STILL the newest row: a turn that
   * ran in between (another device, a schedule, the first of a double click)
   * makes the token stale instead of silently deleting newer history.
   */
  expectLastMessageId: string;
  /** Edit only: the new text — written onto the kept row, and the run's message. */
  content?: string;
}

/** Upper bound on an edited message (the composer has none; this stops a runaway body). */
export const RERUN_CONTENT_MAX_CHARS = 100_000;

/**
 * The calm sentences a refused rerun answers with (stream error frames carry
 * them with a RERUN_* code). Every refusal means NOTHING was changed.
 */
export const RERUN_REFUSED_MESSAGES = {
  invalid: 'This regenerate or edit request is no longer valid — reload the chat and try again.',
  child: 'Regenerate and edit are not available on this account.',
  forbidden: 'Only the chat owner can regenerate or edit messages.',
  busy: 'Digby is still working in this chat — wait for it to finish, then try again. Nothing was changed.',
  stale: 'This chat changed before that could run — reload it and try again. Nothing was changed.',
} as const;

const ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate a rerun descriptor read back from Redis (a registration is JSON).
 * Returns null for anything malformed — streamQuery then REFUSES the token
 * (running it as an ordinary send would append a duplicate user turn).
 */
export function parseChatRerun(v: unknown): ChatRerun | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (r.kind !== 'regenerate' && r.kind !== 'edit') return null;
  if (typeof r.userMessageId !== 'string' || !ID_SHAPE.test(r.userMessageId)) return null;
  if (typeof r.expectLastMessageId !== 'string' || !ID_SHAPE.test(r.expectLastMessageId)) return null;
  if (r.kind === 'edit') {
    if (typeof r.content !== 'string' || !r.content.trim() || r.content.length > RERUN_CONTENT_MAX_CHARS) return null;
    return { kind: 'edit', userMessageId: r.userMessageId, expectLastMessageId: r.expectLastMessageId, content: r.content };
  }
  return { kind: 'regenerate', userMessageId: r.userMessageId, expectLastMessageId: r.expectLastMessageId };
}

/** Rows strictly AFTER `row` in the transcript's (createdAt, id) order — ties at ms precision are possible. */
export function strictlyAfter(row: { id: string; createdAt: Date }) {
  return { OR: [{ createdAt: { gt: row.createdAt } }, { createdAt: row.createdAt, id: { gt: row.id } }] };
}

/** Rows strictly BEFORE `row` in the transcript's (createdAt, id) order. */
export function strictlyBefore(row: { id: string; createdAt: Date }) {
  return { OR: [{ createdAt: { lt: row.createdAt } }, { createdAt: row.createdAt, id: { lt: row.id } }] };
}

/** Rows up to AND including `row` in the transcript's (createdAt, id) order. */
export function atOrBefore(row: { id: string; createdAt: Date }) {
  return { OR: [{ createdAt: { lt: row.createdAt } }, { createdAt: row.createdAt, id: { lte: row.id } }] };
}

/** The transcript order, newest first — the (createdAt, id) contract every pager uses. */
export const NEWEST_FIRST = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

/** Defensive object read of a Json? column (objects only). */
export function asRecord(v: unknown): Record<string, any> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {};
}

/**
 * A HUMAN user row: metadata.origin absent or 'user'. Machine traffic
 * (schedule / hook / agent / webhook wakes, machine injects — orphan-recovery's
 * MACHINE_ORIGINS) and any unknown origin never qualify: a rerun is a human act
 * on a human row, and re-running a wake down the interactive path would drop
 * its preamble / origin semantics.
 */
export function isHumanUserRow(metadata: unknown): boolean {
  const origin = asRecord(metadata).origin;
  return origin == null || origin === 'user';
}

export type RerunTruncationResult =
  | { ok: true; removed: number; removedIds: string[] }
  | { ok: false; reason: 'message_gone' | 'stale' | 'error' };

/**
 * Apply a rerun's transcript change — CALLED ONLY UNDER THE CHAT'S RUN CLAIM
 * (startDetachedChatRun). One transaction:
 *   - the kept user row must still exist in this chat;
 *   - the chat's newest row must still be `expectLastMessageId` (else 'stale');
 *   - an edit rewrites the kept row's content (+ metadata.editedAt);
 *   - EXACTLY the rows strictly after the kept row are deleted — never the row
 *     itself, never anything earlier.
 * The kept row also loses any `branchedFrom` marker (see message-actions
 * branchChatFromMessage) and any orphan-recovery `recovery` stamp a PREVIOUS
 * run of it left (attempts / escalatedAt): from here on it is a NEW turn with
 * a run, so the orphan sweeper must recover it like any other — with a fresh
 * budget — if this run dies. Left in place, a spent or escalated stamp would
 * make the sweeper treat the new run's death as already handled.
 *
 * What a deletion leaves behind is deliberate: MessageFeedback rows survive
 * (FK onDelete: SetNull — the report stays, unlinked); ContentReport rows keep
 * their soft messageId; ChatFile uploads, generated files and canvases are
 * CHAT-keyed and stay on the chat. One Activity audit row records the change.
 */
export async function applyChatRerunTruncation(args: { chatId: string; userId: string; rerun: ChatRerun }): Promise<RerunTruncationResult> {
  const { chatId, userId, rerun } = args;
  let result: RerunTruncationResult;
  interface BranchArchivePayload {
    ghostMode: boolean;
    anchorMessageId: string;
    previousAnchorContent: string;
    previousAnchorMetadata: Record<string, unknown> | null;
    nextAnchorContent: string;
    nextAnchorMetadata: Record<string, unknown> | null;
    outgoingTail: Array<{ id: string; role?: string; content?: string; metadata?: unknown; createdAt?: Date }>;
  }
  const archiveHolder: { payload: BranchArchivePayload | null } = { payload: null };
  try {
    result = await prisma.$transaction(async (tx: any) => {
      const kept = await tx.crossModelMessage.findUnique({
        where: { id: rerun.userMessageId },
        select: { id: true, chatId: true, role: true, content: true, createdAt: true, metadata: true },
      });
      if (!kept || kept.chatId !== chatId || kept.role !== 'user') return { ok: false as const, reason: 'message_gone' as const };
      const newest = await tx.crossModelMessage.findFirst({ where: { chatId }, orderBy: NEWEST_FIRST, select: { id: true } });
      if (!newest || newest.id !== rerun.expectLastMessageId) return { ok: false as const, reason: 'stale' as const };
      const doomed: Array<{ id: string; role?: string; content?: string; metadata?: unknown; createdAt?: Date }> = await tx.crossModelMessage.findMany({
        where: { chatId, ...strictlyAfter(kept) },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, role: true, content: true, metadata: true, createdAt: true },
      });
      const meta = asRecord(kept.metadata);
      const { branchedFrom: _branchedFrom, recovery: _recovery, ...keptMeta } = meta;
      const nextContent = rerun.kind === 'edit' && typeof rerun.content === 'string'
        ? sanitizePgText(rerun.content)
        : (typeof kept.content === 'string' ? kept.content : '');
      const nextMeta = rerun.kind === 'edit'
        ? sanitizePgJson({ ...keptMeta, editedAt: new Date().toISOString() })
        : sanitizePgJson(keptMeta);
      const chatRow = typeof tx.crossModelChat?.findUnique === 'function'
        ? await tx.crossModelChat.findUnique({ where: { id: chatId }, select: { ghostMode: true } }).catch(() => null)
        : null;
      if (doomed.length > 0 && typeof kept.content === 'string') {
        archiveHolder.payload = {
          ghostMode: Boolean(chatRow?.ghostMode),
          anchorMessageId: kept.id,
          previousAnchorContent: kept.content,
          previousAnchorMetadata: Object.keys(meta).length ? meta : null,
          nextAnchorContent: nextContent,
          nextAnchorMetadata: nextMeta && typeof nextMeta === 'object' ? (nextMeta as Record<string, unknown>) : null,
          outgoingTail: doomed,
        };
      }
      if (rerun.kind === 'edit' && typeof rerun.content === 'string') {
        await tx.crossModelMessage.update({
          where: { id: kept.id },
          data: { content: sanitizePgText(rerun.content), metadata: nextMeta },
        });
      } else if (_branchedFrom !== undefined || _recovery !== undefined) {
        await tx.crossModelMessage.update({ where: { id: kept.id }, data: { metadata: sanitizePgJson(keptMeta) } });
      }
      const removedIds = doomed.map((d) => d.id);
      const del = removedIds.length
        ? await tx.crossModelMessage.deleteMany({ where: { chatId, id: { in: removedIds } } })
        : { count: 0 };
      // Archive outgoing branch snapshot INSIDE the FOR UPDATE transaction when
      // contextStoreEntry is available on tx (atomic with truncation; zero race).
      if (archiveHolder.payload && !archiveHolder.payload.ghostMode && (tx as any)?.contextStoreEntry?.findUnique) {
        try {
          const { archiveBranchSnapshotTx } = await import('../message-actions/chat-branches.service');
          await archiveBranchSnapshotTx(tx, {
            chatId,
            kind: rerun.kind,
            ...archiveHolder.payload,
          });
          archiveHolder.payload = null;
        } catch (err: any) {
          logger.warn(`chat-rerun: transactional branch archive failed for chat ${chatId}: ${err?.message ?? err}`);
        }
      }
      return { ok: true as const, removed: Number(del.count ?? 0), removedIds };
    });
  } catch (err: any) {
    logger.warn(`chat-rerun: truncation failed for chat ${chatId} (${rerun.kind}): ${err?.message ?? err}`);
    return { ok: false, reason: 'error' };
  }
  if (result.ok) {
    if (archiveHolder.payload && !archiveHolder.payload.ghostMode) {
      try {
        const { archiveBranchSnapshot } = await import('../message-actions/chat-branches.service');
        await archiveBranchSnapshot({
          chatId,
          kind: rerun.kind,
          ...archiveHolder.payload,
        });
      } catch (err: any) {
        logger.warn(`chat-rerun: branch archive failed for chat ${chatId}: ${err?.message ?? err}`);
      }
    }
    // ONE audit row per applied rerun (the crossmodel / platform Activity shape).
    // Best-effort: an audit hiccup never fails a turn that already committed.
    try {
      await prisma.activity.create({
        data: {
          userId,
          action: rerun.kind === 'edit' ? 'chat.message.edit' : 'chat.message.regenerate',
          resource: 'platform',
          metadata: {
            chatId,
            messageId: rerun.userMessageId,
            removed: result.removed,
            removedIds: result.removedIds.slice(0, 50),
            ...(rerun.kind === 'edit' ? { chars: rerun.content?.length ?? 0 } : {}),
          },
        },
      });
    } catch (err: any) {
      logger.warn(`chat-rerun: audit write failed for chat ${chatId}: ${err?.message ?? err}`);
    }
  } else {
    logger.info(`chat-rerun: refused ${rerun.kind} in chat ${chatId} (${result.reason}) — nothing changed`);
  }
  return result;
}

/** An image the kept row carried, re-read from the chat's durable files (upload.controller's AttachmentFile shape). */
export interface RerunImageAttachment {
  type: 'image';
  filename: string;
  mimeType: string;
  base64: string;
}

/** At most this many images are re-read (the agent's image validation caps them further). */
const RERUN_IMAGE_READ_CAP = 8;

/**
 * The IMAGES the kept user row was sent with, re-read from the chat's ChatFile
 * rows (persistChatUploads stored them, keyed (uploadId, chatId); the row's
 * metadata.attachments chips carry the uploadId). The staged Redis blobs of the
 * original send expired long ago — without this a regenerated answer about a
 * photo would be produced blind. Chat-scoped by construction (the chatId is in
 * the where clause); best-effort — any failure re-runs text-only.
 */
export async function loadRerunImageAttachments(chatId: string, userMessageId: string): Promise<RerunImageAttachment[]> {
  try {
    const row = await prisma.crossModelMessage.findUnique({ where: { id: userMessageId }, select: { chatId: true, metadata: true } });
    if (!row || row.chatId !== chatId) return [];
    const chips = asRecord(row.metadata).attachments;
    if (!Array.isArray(chips)) return [];
    const uploadIds = chips
      .filter((c: any) => c && c.type === 'image' && typeof c.uploadId === 'string' && c.uploadId)
      .map((c: any) => String(c.uploadId))
      .slice(0, RERUN_IMAGE_READ_CAP);
    if (!uploadIds.length) return [];
    const files: Array<{ uploadId: string | null; filename: string; mimeType: string; data: Uint8Array }> = await prisma.chatFile.findMany({
      where: { chatId, uploadId: { in: uploadIds } },
      select: { uploadId: true, filename: true, mimeType: true, data: true },
    });
    const byUpload = new Map(files.map((f) => [String(f.uploadId), f]));
    return uploadIds
      .map((id) => byUpload.get(id))
      .filter((f): f is NonNullable<typeof f> => !!f && typeof f.mimeType === 'string' && f.mimeType.startsWith('image/'))
      .map((f) => ({ type: 'image' as const, filename: f.filename, mimeType: f.mimeType, base64: Buffer.from(f.data).toString('base64') }));
  } catch (err: any) {
    logger.warn(`chat-rerun: image re-read failed for chat ${chatId} (text-only rerun): ${err?.message ?? err}`);
    return [];
  }
}
