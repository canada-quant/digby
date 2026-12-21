/**
 * Non-destructive in-chat message tree branching (SOTA Phase 4A).
 *
 * Whenever the chat owner regenerates an assistant reply or edits-and-resends
 * a user message (`applyChatRerunTruncation` in chat-agent/chat-rerun.ts),
 * the outgoing branch (the user anchor + full downstream tail) is snapshotted
 * into `ContextStoreEntry` (`[chatId, 'chat-branches'] / 'slots'`) rather than
 * permanently discarded.
 *
 * Users can then step cleanly across sibling branches (`< 1 / 2 >`) in-place:
 *   - `GET  /chats/:id/branches` — list active branch slots for the chat
 *   - `POST /chats/:id/branches/:anchorMessageId/switch` `{ index }` — atomically
 *     saves the currently live tail into `slot.versions[slot.activeIndex]`,
 *     replaces `strictlyAfter(anchor)` with the target version's tail, updates
 *     `anchor.content` for edit-branches, and flips `activeIndex`.
 *
 * Privacy & safety invariants:
 *   - Ghost chats (`ghostMode: true`) NEVER archive branch snapshots.
 *   - Child accounts, supervisors, and coding sessions are refused (matching
 *     message-actions.service.ts).
 *   - Switching runs under `SELECT ... FOR UPDATE` on `crossmodel_chats` and
 *     refuses 409 while the chat is busy, has queued messages, or has a pending
 *     late cross-check.
 */

import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { AppError } from '../../../middleware/app-error';
import crossModelService from '../digby.service';
import { isChatBusy } from '../chat-agent/chat-busy';
import { storeGet, storeGetTx, storePut, storePutTx } from '../memory/context-store';
import {
  asRecord,
  isHumanUserRow,
  strictlyAfter,
  type ChatRerunKind,
} from '../chat-agent/chat-rerun';
import { sanitizePgJson, sanitizePgText } from '../chat-agent/pg-sanitize';
import { LATE_CHECK_GUARD_MS, MESSAGE_ACTION_ERRORS } from './message-actions.service';

export const CHAT_BRANCHES_KEY = 'slots';
export const MAX_BRANCH_SLOTS_PER_CHAT = 30;
export const MAX_VERSIONS_PER_SLOT = 20;
export const MAX_MESSAGES_PER_BRANCH = 500;
const MAX_CONTENT_BYTES_PER_MSG = 120_000;

export interface SavedBranchMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface BranchSlotVersion {
  versionId: string;
  kind: ChatRerunKind;
  savedAt: string;
  /** The anchor user message's content on this branch (differs for 'edit' slots). */
  anchorContent: string;
  anchorMetadata: Record<string, unknown> | null;
  /** Messages strictly after the anchor message on this branch, oldest first. */
  tail: SavedBranchMessage[];
}

export interface ChatBranchSlot {
  anchorMessageId: string;
  kind: ChatRerunKind;
  /** 0-based index into `versions` matching the currently live rows in `crossmodel_messages`. */
  activeIndex: number;
  versions: BranchSlotVersion[];
  updatedAt: string;
}

interface ChatBranchesDoc {
  v: 1;
  slots: Record<string, ChatBranchSlot>;
}

export interface ChatBranchSlotSummary {
  anchorMessageId: string;
  /** For `regenerate` slots, the first assistant reply after the anchor (where `< 1 / 2 >` renders). For `edit`, the anchor user message itself. */
  targetMessageId: string;
  kind: ChatRerunKind;
  activeIndex: number;
  total: number;
  versions: Array<{
    versionId: string;
    index: number;
    savedAt: string;
    preview: string;
  }>;
}

export function chatBranchesNamespace(chatId: string): string[] {
  return [chatId, 'chat-branches'];
}

function normalizeRole(role: unknown): 'user' | 'assistant' | 'system' {
  if (role === 'user' || role === 'assistant' || role === 'system') return role;
  return 'assistant';
}

function toSavedMessage(row: {
  id: string;
  role?: string;
  content?: string;
  metadata?: unknown;
  createdAt?: Date | string;
}): SavedBranchMessage {
  const rawContent = typeof row.content === 'string' ? row.content : '';
  const content = rawContent.length > MAX_CONTENT_BYTES_PER_MSG
    ? rawContent.slice(0, MAX_CONTENT_BYTES_PER_MSG)
    : rawContent;
  const createdAt = row.createdAt instanceof Date
    ? row.createdAt.toISOString()
    : typeof row.createdAt === 'string' && row.createdAt
      ? row.createdAt
      : new Date().toISOString();
  const meta = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
    ? (row.metadata as Record<string, unknown>)
    : null;
  return {
    id: String(row.id),
    role: normalizeRole(row.role),
    content: sanitizePgText(content),
    metadata: meta ? (sanitizePgJson(meta) as Record<string, unknown>) : null,
    createdAt,
  };
}

function parseBranchesDoc(raw: unknown): ChatBranchesDoc {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { v: 1, slots: {} };
  }
  const obj = raw as Record<string, unknown>;
  const rawSlots = obj.slots && typeof obj.slots === 'object' && !Array.isArray(obj.slots)
    ? (obj.slots as Record<string, unknown>)
    : {};
  const slots: Record<string, ChatBranchSlot> = {};
  for (const [key, val] of Object.entries(rawSlots)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const s = val as Record<string, unknown>;
    if (typeof s.anchorMessageId !== 'string' || !Array.isArray(s.versions) || s.versions.length === 0) continue;
    const versions = s.versions
      .filter((v): v is BranchSlotVersion => !!v && typeof v === 'object' && typeof (v as any).versionId === 'string')
      .slice(-MAX_VERSIONS_PER_SLOT);
    if (!versions.length) continue;
    const idx = typeof s.activeIndex === 'number' && Number.isInteger(s.activeIndex)
      ? Math.max(0, Math.min(versions.length - 1, s.activeIndex))
      : versions.length - 1;
    slots[key] = {
      anchorMessageId: s.anchorMessageId,
      kind: s.kind === 'edit' ? 'edit' : 'regenerate',
      activeIndex: idx,
      versions,
      updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : new Date().toISOString(),
    };
  }
  return { v: 1, slots };
}

function pruneSlots(doc: ChatBranchesDoc): ChatBranchesDoc {
  const entries = Object.entries(doc.slots);
  if (entries.length <= MAX_BRANCH_SLOTS_PER_CHAT) return doc;
  entries.sort((a, b) => String(b[1].updatedAt).localeCompare(String(a[1].updatedAt)));
  return { v: 1, slots: Object.fromEntries(entries.slice(0, MAX_BRANCH_SLOTS_PER_CHAT)) };
}

/**
 * Pure state-transition helper: record the outgoing branch snapshot right
 * before (or upon) a regenerate / edit truncation. Exported for unit testing.
 */
export function applyArchiveToBranchesDoc(
  existingDoc: ChatBranchesDoc,
  input: {
    anchorMessageId: string;
    kind: ChatRerunKind;
    previousAnchorContent: string;
    previousAnchorMetadata: Record<string, unknown> | null;
    nextAnchorContent: string;
    nextAnchorMetadata: Record<string, unknown> | null;
    outgoingTail: SavedBranchMessage[];
    nowIso?: string;
  },
): ChatBranchesDoc {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tail = input.outgoingTail.slice(0, MAX_MESSAGES_PER_BRANCH);
  const nextSlots: Record<string, ChatBranchSlot> = { ...existingDoc.slots };
  const prev = nextSlots[input.anchorMessageId];

  const prevActive = prev?.versions[prev.activeIndex];
  const outgoingSnapshot: BranchSlotVersion = {
    versionId: prevActive?.versionId ?? randomUUID(),
    kind: prevActive?.kind ?? prev?.kind ?? input.kind,
    savedAt: nowIso,
    anchorContent: sanitizePgText(input.previousAnchorContent),
    anchorMetadata: input.previousAnchorMetadata
      ? (sanitizePgJson(input.previousAnchorMetadata) as Record<string, unknown>)
      : null,
    tail,
  };

  const incomingLive: BranchSlotVersion = {
    versionId: randomUUID(),
    kind: input.kind,
    savedAt: nowIso,
    anchorContent: sanitizePgText(input.nextAnchorContent),
    anchorMetadata: input.nextAnchorMetadata
      ? (sanitizePgJson(input.nextAnchorMetadata) as Record<string, unknown>)
      : null,
    tail: [],
  };

  let versions: BranchSlotVersion[];
  if (!prev || prev.versions.length === 0) {
    versions = [outgoingSnapshot, incomingLive];
  } else {
    versions = prev.versions.map((v, idx) => (idx === prev.activeIndex ? outgoingSnapshot : v));
    versions.push(incomingLive);
    if (versions.length > MAX_VERSIONS_PER_SLOT) {
      versions = versions.slice(-MAX_VERSIONS_PER_SLOT);
    }
  }

  // If ANY version in this anchor slot has a different anchorContent (an edit),
  // keep slot.kind = 'edit' so the switcher stays anchored to the user message
  // and switching back/forth restores every version's exact prompt + metadata.
  const hasEditedAnchor = input.kind === 'edit' || versions.some((v) => v.anchorContent !== versions[0].anchorContent);

  nextSlots[input.anchorMessageId] = {
    anchorMessageId: input.anchorMessageId,
    kind: hasEditedAnchor ? 'edit' : 'regenerate',
    activeIndex: versions.length - 1,
    versions,
    updatedAt: nowIso,
  };

  return pruneSlots({ v: 1, slots: nextSlots });
}

/**
 * Transaction-bound variant used inside `applyChatRerunTruncation` under the
 * `SELECT ... FOR UPDATE` lock on `crossmodel_chats` so branch archiving is
 * atomic with the truncation (zero crash/race window).
 */
export async function archiveBranchSnapshotTx(
  tx: Prisma.TransactionClient,
  args: {
    chatId: string;
    ghostMode?: boolean;
    anchorMessageId: string;
    kind: ChatRerunKind;
    previousAnchorContent: string;
    previousAnchorMetadata: Record<string, unknown> | null;
    nextAnchorContent: string;
    nextAnchorMetadata: Record<string, unknown> | null;
    outgoingTail: Array<{
      id: string;
      role?: string;
      content?: string;
      metadata?: unknown;
      createdAt?: Date | string;
    }>;
  },
): Promise<boolean> {
  if (args.ghostMode) return false;
  if (!(tx as any)?.contextStoreEntry?.findUnique || !(tx as any)?.contextStoreEntry?.upsert) {
    return false;
  }
  const ns = chatBranchesNamespace(args.chatId);
  const raw = await storeGetTx<unknown>(tx, ns, CHAT_BRANCHES_KEY);
  const doc = parseBranchesDoc(raw);
  const savedTail = args.outgoingTail.map(toSavedMessage);
  const updated = applyArchiveToBranchesDoc(doc, {
    anchorMessageId: args.anchorMessageId,
    kind: args.kind,
    previousAnchorContent: args.previousAnchorContent,
    previousAnchorMetadata: args.previousAnchorMetadata,
    nextAnchorContent: args.nextAnchorContent,
    nextAnchorMetadata: args.nextAnchorMetadata,
    outgoingTail: savedTail,
  });
  await storePutTx(tx, ns, CHAT_BRANCHES_KEY, updated as unknown as Record<string, unknown>);
  return true;
}

/**
 * Persist the outgoing branch snapshot after a regenerate/edit truncation.
 * Best-effort: never fails a rerun that already committed, and skips ghost chats.
 */
export async function archiveBranchSnapshot(args: {
  chatId: string;
  ghostMode?: boolean;
  anchorMessageId: string;
  kind: ChatRerunKind;
  previousAnchorContent: string;
  previousAnchorMetadata: Record<string, unknown> | null;
  nextAnchorContent: string;
  nextAnchorMetadata: Record<string, unknown> | null;
  outgoingTail: Array<{
    id: string;
    role?: string;
    content?: string;
    metadata?: unknown;
    createdAt?: Date | string;
  }>;
}): Promise<boolean> {
  if (args.ghostMode) return false;
  // Partial unit-test mocks of prisma may not define contextStoreEntry.
  if (!(prisma as any)?.contextStoreEntry?.findUnique || !(prisma as any)?.contextStoreEntry?.upsert) {
    return false;
  }
  try {
    const ns = chatBranchesNamespace(args.chatId);
    const raw = await storeGet<unknown>(ns, CHAT_BRANCHES_KEY);
    const doc = parseBranchesDoc(raw);
    const savedTail = args.outgoingTail.map(toSavedMessage);
    const updated = applyArchiveToBranchesDoc(doc, {
      anchorMessageId: args.anchorMessageId,
      kind: args.kind,
      previousAnchorContent: args.previousAnchorContent,
      previousAnchorMetadata: args.previousAnchorMetadata,
      nextAnchorContent: args.nextAnchorContent,
      nextAnchorMetadata: args.nextAnchorMetadata,
      outgoingTail: savedTail,
    });
    await storePut(ns, CHAT_BRANCHES_KEY, updated as unknown as Record<string, unknown>);
    return true;
  } catch (err: any) {
    logger.warn(`chat-branches: archive failed for chat ${args.chatId}: ${err?.message ?? err}`);
    return false;
  }
}

function previewForVersion(v: BranchSlotVersion, kind: ChatRerunKind): string {
  if (kind === 'edit') {
    return v.anchorContent.replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  const firstAssistant = v.tail.find((m) => m.role === 'assistant');
  return (firstAssistant?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * List visible branch slots for a chat (filtered to anchors currently present
 * in the live transcript with >= 2 versions).
 */
export async function listChatBranches(input: {
  userId: string;
  chatId: string;
}): Promise<ChatBranchSlotSummary[]> {
  const { userId, chatId } = input;
  const { access, exists } = await crossModelService.getChatAccess(chatId, userId);
  if (!exists || access === 'none') {
    throw new AppError(404, MESSAGE_ACTION_ERRORS.notFound, true, { kind: 'chat', id: chatId });
  }

  const raw = await storeGet<unknown>(chatBranchesNamespace(chatId), CHAT_BRANCHES_KEY);
  const doc = parseBranchesDoc(raw);
  const allSlots = Object.values(doc.slots).filter((s) => s.versions.length >= 2);
  if (!allSlots.length) return [];

  const liveMessages = await prisma.crossModelMessage.findMany({
    where: { chatId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, role: true, content: true, createdAt: true },
  });
  const indexById = new Map<string, number>();
  liveMessages.forEach((m, i) => indexById.set(m.id, i));

  const summaries: ChatBranchSlotSummary[] = [];
  for (const slot of allSlots) {
    const anchorPos = indexById.get(slot.anchorMessageId);
    if (anchorPos === undefined) continue;

    // For regenerate slots, attach the `< 1 / 2 >` switcher to the first
    // assistant reply following the anchor user message (falling back to the
    // anchor if the reply hasn't landed yet). For edit slots, attach to the
    // edited user message itself.
    let targetMessageId = slot.anchorMessageId;
    if (slot.kind === 'regenerate') {
      for (let i = anchorPos + 1; i < liveMessages.length; i++) {
        if (liveMessages[i].role === 'assistant') {
          targetMessageId = liveMessages[i].id;
          break;
        }
        if (liveMessages[i].role === 'user') break;
      }
    }

    const liveFirstAssistant = liveMessages
      .slice(anchorPos + 1)
      .find((m) => m.role === 'assistant');

    summaries.push({
      anchorMessageId: slot.anchorMessageId,
      targetMessageId,
      kind: slot.kind,
      activeIndex: slot.activeIndex,
      total: slot.versions.length,
      versions: slot.versions.map((v, idx) => ({
        versionId: v.versionId,
        index: idx,
        savedAt: v.savedAt,
        preview: idx === slot.activeIndex
          ? (slot.kind === 'edit'
            ? (liveMessages[anchorPos]?.content ?? v.anchorContent).replace(/\s+/g, ' ').trim().slice(0, 120)
            : (liveFirstAssistant?.content ?? previewForVersion(v, slot.kind)).replace(/\s+/g, ' ').trim().slice(0, 120))
          : previewForVersion(v, slot.kind),
      })),
    });
  }
  return summaries;
}

/**
 * Atomically switch an anchor slot to sibling branch `targetIndex`.
 * Saves the current live tail into `slot.versions[slot.activeIndex]` before
 * swapping so zero messages are ever lost when navigating back and forth.
 */
export async function switchChatBranch(input: {
  userId: string;
  chatId: string;
  anchorMessageId: string;
  index: number;
}): Promise<{ slot: ChatBranchSlotSummary; restoredCount: number }> {
  const { userId, chatId, anchorMessageId, index } = input;
  const { access, exists } = await crossModelService.getChatAccess(chatId, userId);
  if (!exists || access === 'none') {
    throw new AppError(404, MESSAGE_ACTION_ERRORS.notFound, true, { kind: 'chat', id: chatId });
  }
  if (access !== 'owner') {
    throw new AppError(403, MESSAGE_ACTION_ERRORS.ownerOnly);
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { isChild: true } });
  if (user?.isChild) throw new AppError(403, 'Message actions are unavailable on child accounts');

  const chat = await prisma.crossModelChat.findUnique({
    where: { id: chatId },
    select: { id: true, ghostMode: true, isSupervisor: true, isProjectSupervisor: true },
  });
  if (!chat) throw new AppError(404, MESSAGE_ACTION_ERRORS.notFound);
  if (chat.isSupervisor || chat.isProjectSupervisor) {
    throw new AppError(400, MESSAGE_ACTION_ERRORS.supervisor);
  }
  const coding = await (prisma as any).chatCodingState?.findUnique({ where: { id: chatId }, select: { id: true } });
  if (coding) throw new AppError(400, MESSAGE_ACTION_ERRORS.coding);

  if (await isChatBusy(chatId)) throw new AppError(409, MESSAGE_ACTION_ERRORS.busy);
  const queued = await prisma.pendingChatMessage.count({ where: { chatId } });
  if (queued > 0) throw new AppError(409, MESSAGE_ACTION_ERRORS.queued);

  const ns = chatBranchesNamespace(chatId);
  const doc = parseBranchesDoc(await storeGet<unknown>(ns, CHAT_BRANCHES_KEY));
  const slot = doc.slots[anchorMessageId];
  if (!slot || slot.versions.length < 2) {
    throw new AppError(404, 'No saved branches exist for this message');
  }
  if (!Number.isInteger(index) || index < 0 || index >= slot.versions.length) {
    throw new AppError(400, `Branch index must be between 0 and ${slot.versions.length - 1}`);
  }
  if (index === slot.activeIndex) {
    const summaries = await listChatBranches({ userId, chatId });
    const existingSummary = summaries.find((s) => s.anchorMessageId === anchorMessageId);
    if (!existingSummary) throw new AppError(404, 'Branch anchor is not in the active transcript');
    return { slot: existingSummary, restoredCount: 0 };
  }

  const targetVersion = slot.versions[index];
  const nowIso = new Date().toISOString();

  const txResult = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    if (typeof tx.$queryRaw === 'function') {
      await tx.$queryRaw`SELECT id FROM crossmodel_chats WHERE id = ${chatId} FOR UPDATE`;
    }
    const anchor = await tx.crossModelMessage.findUnique({
      where: { id: anchorMessageId },
      select: { id: true, chatId: true, role: true, content: true, metadata: true, createdAt: true },
    });
    if (!anchor || anchor.chatId !== chatId || anchor.role !== 'user' || !isHumanUserRow(anchor.metadata)) {
      throw new AppError(404, MESSAGE_ACTION_ERRORS.messageNotFound);
    }

    // Refuse if a late cross-check is still pending on any message we would swap out.
    const recentPending = await tx.crossModelMessage.findMany({
      where: {
        chatId,
        role: 'assistant',
        createdAt: { gte: new Date(Date.now() - LATE_CHECK_GUARD_MS) },
        ...strictlyAfter(anchor),
      },
      select: { metadata: true },
      take: 50,
    });
    if (recentPending.some((r) => asRecord(r.metadata).pendingCrossCheck === true)) {
      throw new AppError(409, MESSAGE_ACTION_ERRORS.checking);
    }

    const currentTail = await tx.crossModelMessage.findMany({
      where: { chatId, ...strictlyAfter(anchor) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, role: true, content: true, metadata: true, createdAt: true },
    });
    if (currentTail.length > MAX_MESSAGES_PER_BRANCH) {
      throw new AppError(
        400,
        `This branch has ${currentTail.length} downstream messages (limit ${MAX_MESSAGES_PER_BRANCH}) — refusing to switch so no messages are lost.`,
      );
    }

    // Preserve current live tail + anchor state before deleting it.
    const currentSavedTail = currentTail.map(toSavedMessage);
    const currentAnchorMeta = anchor.metadata && typeof anchor.metadata === 'object' && !Array.isArray(anchor.metadata)
      ? (anchor.metadata as Record<string, unknown>)
      : null;

    if (currentTail.length > 0) {
      await tx.crossModelMessage.deleteMany({
        where: { chatId, id: { in: currentTail.map((r) => r.id) } },
      });
    }

    // Restore anchor text/metadata when content OR metadata differs across sibling versions.
    const targetMetaJson = JSON.stringify(targetVersion.anchorMetadata ?? currentAnchorMeta ?? {});
    const currentMetaJson = JSON.stringify(currentAnchorMeta ?? {});
    if (targetVersion.anchorContent !== anchor.content || targetMetaJson !== currentMetaJson) {
      await tx.crossModelMessage.update({
        where: { id: anchor.id },
        data: {
          content: sanitizePgText(targetVersion.anchorContent),
          metadata: sanitizePgJson(targetVersion.anchorMetadata ?? currentAnchorMeta ?? {}) as Prisma.InputJsonValue,
        },
      });
    }

    // Re-insert target version's tail with strictly monotonic createdAt after anchor.
    const anchorMs = anchor.createdAt.getTime();
    let prevMs = anchorMs;
    const restoredRows: Array<{ id: string; role: string }> = [];
    for (let i = 0; i < targetVersion.tail.length; i++) {
      const m = targetVersion.tail[i];
      const parsedMs = Date.parse(m.createdAt);
      const nextMs = Number.isFinite(parsedMs) && parsedMs > prevMs ? parsedMs : prevMs + 1;
      prevMs = nextMs;
      // Reuse original UUID when free so nested downstream branch slots keep matching.
      const existingConflict = await tx.crossModelMessage.findUnique({
        where: { id: m.id },
        select: { id: true },
      });
      const rowId = existingConflict ? randomUUID() : m.id;
      await tx.crossModelMessage.create({
        data: {
          id: rowId,
          chatId,
          role: m.role,
          content: sanitizePgText(m.content),
          metadata: m.metadata ? (sanitizePgJson(m.metadata) as Prisma.InputJsonValue) : undefined,
          createdAt: new Date(nextMs),
        },
      });
      restoredRows.push({ id: rowId, role: m.role });
    }

    return {
      currentAnchorContent: anchor.content,
      currentAnchorMeta,
      currentSavedTail,
      restoredRows,
    };
  });

  // Update ContextStoreEntry slot with preserved outgoing version + new activeIndex.
  const nextVersions = slot.versions.map((v, idx) =>
    idx === slot.activeIndex
      ? {
          ...v,
          savedAt: nowIso,
          anchorContent: sanitizePgText(txResult.currentAnchorContent),
          anchorMetadata: txResult.currentAnchorMeta,
          tail: txResult.currentSavedTail,
        }
      : v,
  );
  doc.slots[anchorMessageId] = {
    ...slot,
    activeIndex: index,
    versions: nextVersions,
    updatedAt: nowIso,
  };
  await storePut(ns, CHAT_BRANCHES_KEY, doc as unknown as Record<string, unknown>);

  // Best-effort Activity audit row.
  try {
    await prisma.activity.create({
      data: {
        userId,
        action: 'chat.branch.switch',
        resource: 'platform',
        metadata: {
          chatId,
          anchorMessageId,
          fromIndex: slot.activeIndex,
          toIndex: index,
          restoredCount: txResult.restoredRows.length,
        },
      },
    });
  } catch (err: any) {
    logger.warn(`chat-branches: audit write failed for chat ${chatId}: ${err?.message ?? err}`);
  }

  const summaries = await listChatBranches({ userId, chatId });
  const updatedSummary = summaries.find((s) => s.anchorMessageId === anchorMessageId);
  if (!updatedSummary) {
    const fallbackTarget = slot.kind === 'regenerate'
      ? (txResult.restoredRows.find((r) => r.role === 'assistant')?.id ?? anchorMessageId)
      : anchorMessageId;
    return {
      slot: {
        anchorMessageId,
        targetMessageId: fallbackTarget,
        kind: slot.kind,
        activeIndex: index,
        total: nextVersions.length,
        versions: nextVersions.map((v, idx) => ({
          versionId: v.versionId,
          index: idx,
          savedAt: v.savedAt,
          preview: previewForVersion(v, slot.kind),
        })),
      },
      restoredCount: txResult.restoredRows.length,
    };
  }
  return { slot: updatedSummary, restoredCount: txResult.restoredRows.length };
}
