/**
 * Pure, deterministic state machine and single-source-of-truth snapshot
 * reconciler for Digby Mobile back-and-forth messaging, queuing, optimistic
 * user bubbles, and image attachments (`FrontierWorkspace.tsx`).
 *
 * Replaces the fragmented 3-array split-brain (`rows` / `optimisticQueue` /
 * `queuedMessages`) with:
 *  1. `LocalOutboxItem` with explicit lifecycle phases (`uploading` -> `sending`
 *     / `queued_local` -> `queued_server` -> `draining` -> persisted or `failed`).
 *  2. `RunMachineState` (`idle` | `starting` | `streaming` | `draining` |
 *     `reconnecting`) with monotonic generation + Stop/Promote handoff guards.
 *  3. `reconcileChatSnapshot` & `reconcileQueueOnlySnapshot` with monotonic
 *     sequence protection (`reqSeq < latestAppliedSeq` rejected), `uploadIds`
 *     intersection matching before text matching, local image preview fallback
 *     until server `fileId`s resolve, and active `live-*` row preservation.
 *
 * 100% pure TypeScript with zero React Native runtime imports so Node `--test`
 * can verify every transition and race directly.
 */

import type { MessageAttachmentChip } from './message-format';
import { pendingQuestionFromEvent, type PendingQuestion } from './rich-message';
import {
  extractRowUploadIds,
  reconcileTranscriptRows,
  type ReconcilableTranscriptRow,
} from './transcript-stability';

// ── Outbox & Run FSM Types ──────────────────────────────────────────────────

export interface LocalImageRef {
  uri: string;
  uploadId?: string;
  filename?: string;
  mimeType?: string;
}

export type OutboxPhase =
  | 'uploading'
  | 'sending'
  | 'queued_local'
  | 'queued_server'
  | 'draining'
  | 'failed';

export interface LocalOutboxItem {
  localId: string;
  chatId: string | null;
  phase: OutboxPhase;
  /** Clean user-typed text for UI display (`''` on image/file-only sends). */
  text: string;
  /** Exact wire text sent to the backend (falls back to `defaultAttachmentPrompt`). */
  wireText: string;
  localImages: LocalImageRef[];
  localAttachments: MessageAttachmentChip[];
  uploadIds: string[];
  /** Normalized raw `pending_chat_messages.id` (no `pending-` prefix). */
  serverPendingId?: string;
  position?: number;
  createdAt: number;
  /** Monotonic request seq at which the server acknowledged this item. */
  confirmedAtSeq?: number;
  errorMessage?: string;
}

export interface ServerPendingAttachment {
  filename?: string;
  mimeType?: string;
  type?: string;
  fileId?: string;
  uploadId?: string;
}

export interface ServerPendingMessage {
  /** Raw `pending_chat_messages.id` or `pending-<id>` (normalized internally). */
  id: string;
  content: string;
  position?: number;
  createdAt?: string;
  timestamp?: string;
  attachmentCount?: number;
  uploadIds?: string[];
  attachments?: MessageAttachmentChip[];
}

export type RunPhase = 'idle' | 'starting' | 'streaming' | 'draining' | 'reconnecting';

export interface RunMachineState {
  phase: RunPhase;
  gen: number;
  liveKey: string | null;
  /** Persisted message count captured at Stop / Promote / Interrupt time. */
  stoppingFromTurnCount?: number;
  /** Persisted user-message count captured at Stop / Promote / Interrupt time. */
  stoppingFromUserCount?: number;
  /** Normalized pendingId promoted / expected to drain next after Stop / Promote. */
  stoppingPendingHeadId?: string | null;
  /** True once a poll observes `serverRunning === false` after Stop / Promote. */
  sawIdleAfterStop?: boolean;
  /** Number of draining attach checks executed so far in this draining wave. */
  drainAttempt?: number;
}

export interface DisplayQueuedItem {
  key: string;
  localId?: string;
  serverPendingId?: string;
  phase: OutboxPhase;
  position?: number;
  text: string;
  localImages: LocalImageRef[];
  attachments: MessageAttachmentChip[];
  attachmentCount: number;
  errorMessage?: string;
}

export interface AttachmentLike {
  mimeType?: string;
  type?: string;
  filename?: string;
}

/** Bounded post-complete / post-stop drain attach schedule (ms). */
export const DRAIN_ATTACH_DELAYS_MS: readonly number[] = [250, 600, 1200, 2000, 3000, 4500, 6500];

/** Backward timestamp tolerance when text-matching an outbox item to a persisted row. */
export const OUTBOX_TEXT_MATCH_WINDOW_MS = 60_000;

// ── Pure Small Helpers ──────────────────────────────────────────────────────

export function normalizePendingId(raw: string): string {
  const trimmed = (raw ?? '').trim();
  return trimmed.startsWith('pending-') ? trimmed.slice('pending-'.length) : trimmed;
}

/**
 * Mirrors web's attachment-only wire fallback (`frontend/app/digby/page.tsx`,
 * `CodeSessionView.tsx`) so image/audio/file-only idle or queued sends never
 * HTTP-400 while keeping `LocalOutboxItem.text` clean (`''`) for UI display.
 */
export function defaultAttachmentPrompt(pending: ReadonlyArray<AttachmentLike>): string {
  if (!pending || pending.length === 0) return '';
  const hasImage = pending.some(
    (a) => a?.type === 'image' || (typeof a?.mimeType === 'string' && a.mimeType.startsWith('image/'))
  );
  if (hasImage) return 'Describe and analyze the attached image(s).';
  const hasAudio = pending.some(
    (a) => a?.type === 'audio' || (typeof a?.mimeType === 'string' && a.mimeType.startsWith('audio/'))
  );
  if (hasAudio) return 'Analyze the attached audio clip(s).';
  return 'Analyze the attached file(s).';
}

export function initialRunMachineState(): RunMachineState {
  return { phase: 'idle', gen: 0, liveKey: null };
}

export function isRunBusy(phase: RunPhase): boolean {
  return phase !== 'idle';
}

export function transitionRunToStarting(
  _prev: RunMachineState,
  opts: { gen: number; liveKey: string }
): RunMachineState {
  return { phase: 'starting', gen: opts.gen, liveKey: opts.liveKey };
}

export function transitionRunToStreaming(
  prev: RunMachineState,
  opts?: { gen?: number; liveKey?: string | null }
): RunMachineState {
  return {
    phase: 'streaming',
    gen: opts?.gen ?? prev.gen,
    liveKey: opts?.liveKey !== undefined ? opts.liveKey : prev.liveKey,
  };
}

export function transitionRunToDraining(
  _prev: RunMachineState,
  opts: {
    gen: number;
    stoppingFromTurnCount?: number;
    stoppingFromUserCount?: number;
    stoppingPendingHeadId?: string | null;
  }
): RunMachineState {
  return {
    phase: 'draining',
    gen: opts.gen,
    liveKey: null,
    stoppingFromTurnCount: opts.stoppingFromTurnCount,
    stoppingFromUserCount: opts.stoppingFromUserCount,
    stoppingPendingHeadId: opts.stoppingPendingHeadId
      ? normalizePendingId(opts.stoppingPendingHeadId)
      : null,
    sawIdleAfterStop: false,
    drainAttempt: 0,
  };
}

export function transitionRunToReconnecting(
  prev: RunMachineState,
  opts?: { gen?: number }
): RunMachineState {
  return {
    ...prev,
    phase: 'reconnecting',
    gen: opts?.gen ?? prev.gen,
  };
}

export function transitionRunToIdle(
  prev: RunMachineState,
  opts?: { gen?: number }
): RunMachineState {
  return {
    phase: 'idle',
    gen: opts?.gen ?? prev.gen,
    liveKey: null,
  };
}

function parsePendingAttachments(raw: unknown): MessageAttachmentChip[] {
  if (!Array.isArray(raw)) return [];
  const out: MessageAttachmentChip[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const filename =
      typeof obj.filename === 'string' && obj.filename.trim()
        ? obj.filename.trim()
        : typeof obj.name === 'string' && obj.name.trim()
          ? obj.name.trim()
          : '';
    const fileId = typeof obj.fileId === 'string' && obj.fileId.trim() ? obj.fileId.trim() : undefined;
    const uploadId = typeof obj.uploadId === 'string' && obj.uploadId.trim() ? obj.uploadId.trim() : undefined;
    if (!filename && !fileId && !uploadId) continue;
    out.push({
      filename: filename || 'attachment',
      mimeType: typeof obj.mimeType === 'string' ? obj.mimeType : undefined,
      type: typeof obj.type === 'string' ? obj.type : undefined,
      fileId,
      uploadId,
    });
  }
  return out;
}

function parsePendingUploadIds(rawUploadIds: unknown, attachments: readonly MessageAttachmentChip[]): string[] {
  const ids = new Set<string>();
  if (Array.isArray(rawUploadIds)) {
    for (const id of rawUploadIds) {
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    }
  }
  for (const att of attachments) {
    if (att.uploadId) ids.add(att.uploadId);
  }
  return [...ids];
}

function normalizeServerPendingEntry(raw: unknown, idx: number): ServerPendingMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawId = typeof obj.id === 'string' ? obj.id : '';
  const id = normalizePendingId(rawId);
  if (!id) return null;
  const attachments = parsePendingAttachments(obj.attachments);
  const uploadIds = parsePendingUploadIds(obj.uploadIds ?? obj.uploadId, attachments);
  const rawCount = typeof obj.attachmentCount === 'number' && Number.isFinite(obj.attachmentCount)
    ? obj.attachmentCount
    : undefined;
  const attachmentCount = rawCount ?? Math.max(attachments.length, uploadIds.length);
  return {
    id,
    content: typeof obj.content === 'string' ? obj.content : '',
    position: typeof obj.position === 'number' && Number.isFinite(obj.position) ? obj.position : idx + 1,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : undefined,
    timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : undefined,
    attachmentCount,
    uploadIds: uploadIds.length ? uploadIds : undefined,
    attachments: attachments.length ? attachments : undefined,
  };
}

/**
 * Extract additive `pendingMessages` returned by `GET /api/digby/chats/:id`
 * using clean structural typing (compatible both standalone and with PR-1).
 *
 * The backend omits `pendingMessages` when the queue is empty (`...(pendingMessages.length ? { pendingMessages } : {})`).
 * When `chat.running === false` and the field is omitted, treat the queue as
 * authoritatively empty so remotely-cancelled `queued_server` items prune cleanly
 * instead of lingering as ghosts (strict `=== false` preserves deploy skew safety
 * when an older server omits `running`).
 */
export function extractServerPendingMessages(chat: unknown): {
  hasField: boolean;
  authoritative: boolean;
  items: ServerPendingMessage[];
} {
  if (!chat || typeof chat !== 'object') {
    return { hasField: false, authoritative: false, items: [] };
  }
  const obj = chat as { pendingMessages?: unknown; running?: unknown };
  const raw = obj.pendingMessages;
  if (!Array.isArray(raw)) {
    return {
      hasField: false,
      authoritative: obj.running === false,
      items: [],
    };
  }
  const items: ServerPendingMessage[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = normalizeServerPendingEntry(raw[i], i);
    if (entry) items.push(entry);
  }
  return { hasField: true, authoritative: true, items };
}

/**
 * Normalize items from `GET /api/digby/chats/:id/queue` (works with both
 * current `ChatQueuedItem` and additive PR-1 `attachments`/`uploadIds`).
 */
export function normalizeQueueItems(rawQueue: ReadonlyArray<unknown>): ServerPendingMessage[] {
  const items: ServerPendingMessage[] = [];
  for (let i = 0; i < rawQueue.length; i++) {
    const entry = normalizeServerPendingEntry(rawQueue[i], i);
    if (entry) items.push(entry);
  }
  return items;
}

function hasUploadIdIntersection(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a?.length || !b?.length) return false;
  const setA = new Set(a);
  for (const id of b) {
    if (setA.has(id)) return true;
  }
  return false;
}

function parseTimestampMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function itemMatchesText(item: LocalOutboxItem, serverContent: string): boolean {
  const srvTrim = (serverContent ?? '').trim();
  if (!srvTrim) return false;
  const wireTrim = item.wireText.trim();
  const textTrim = item.text.trim();
  return (wireTrim.length > 0 && srvTrim === wireTrim) || (textTrim.length > 0 && srvTrim === textTrim);
}

function isWithinMatchWindow(itemCreatedAt: number, serverTimestamp: string | undefined): boolean {
  const srvMs = parseTimestampMs(serverTimestamp);
  if (srvMs === null) return true;
  return srvMs >= itemCreatedAt - OUTBOX_TEXT_MATCH_WINDOW_MS;
}

function matchPriority(phase: OutboxPhase): number {
  switch (phase) {
    case 'sending':
      return 0;
    case 'draining':
      return 1;
    case 'queued_server':
      return 2;
    case 'queued_local':
      return 3;
    case 'uploading':
      return 4;
    case 'failed':
      return 5;
  }
}

// ── Core Single-Source-of-Truth Snapshot Reconcilers ────────────────────────

export interface ReconcileChatSnapshotParams<T extends ReconcilableTranscriptRow> {
  prevRows: readonly T[];
  localOutbox: readonly LocalOutboxItem[];
  serverMessages: readonly T[];
  serverPending: readonly ServerPendingMessage[];
  /** True when `serverPending` reflects the complete server queue (default true). */
  serverPendingAuthoritative?: boolean;
  serverRunning: boolean;
  activeLiveKey: string | null;
  reqSeq: number;
  latestAppliedSeq: number;
}

export interface ReconcileChatSnapshotResult<T extends ReconcilableTranscriptRow> {
  applied: boolean;
  latestAppliedSeq: number;
  rows: T[];
  nextOutbox: LocalOutboxItem[];
  unmatchedServerPending: ServerPendingMessage[];
  matchedOutboxIds: string[];
}

/**
 * Reconcile a `GET /api/digby/chats/:id` snapshot against `prevRows` and
 * `localOutbox`. Enforces:
 *  - Monotonic sequence guard (`reqSeq < latestAppliedSeq` rejected).
 *  - 1-to-1 persisted user-row matching (`uploadIds` intersection first, then
 *    exact trimmed `wireText`/`text` within `createdAt - 60_000`), adopting
 *    `item.localId` as stable React key and keeping `item.localImages` until
 *    server `attachments` resolve `fileId`s.
 *  - Server `pendingMessages` matching (`serverPendingId` -> `uploadIds` ->
 *    text+window) preserving `localImages` & `localAttachments`.
 *  - Safe `queued_server` -> `draining` transition while `serverRunning === true`,
 *    and strict protection of in-flight (`uploading`/`sending`/`queued_local`/
 *    `failed`) and newly confirmed (`reqSeq <= confirmedAtSeq`) items.
 *  - Active `live-*` row preservation + single `streaming: true` invariant.
 */
export function reconcileChatSnapshot<T extends ReconcilableTranscriptRow>(
  params: ReconcileChatSnapshotParams<T>
): ReconcileChatSnapshotResult<T> {
  const {
    prevRows,
    localOutbox,
    serverMessages,
    serverPending,
    serverPendingAuthoritative = true,
    serverRunning,
    activeLiveKey,
    reqSeq,
    latestAppliedSeq,
  } = params;

  // Monotonic sequence guard — reject stale out-of-order responses permanently.
  if (reqSeq < latestAppliedSeq) {
    return {
      applied: false,
      latestAppliedSeq,
      rows: prevRows as T[],
      nextOutbox: localOutbox as LocalOutboxItem[],
      unmatchedServerPending: [],
      matchedOutboxIds: [],
    };
  }

  const normalizedPending: ServerPendingMessage[] = serverPending.map((p, idx) => ({
    ...p,
    id: normalizePendingId(p.id),
    position: p.position ?? idx + 1,
  }));
  const activeServerPendingIds = new Set(normalizedPending.map((p) => p.id));

  // Track already-known persisted server messageIds so a new queued duplicate
  // message (e.g. a second "ok") cannot falsely match an older persisted turn.
  const prevPersistedKeyById = new Map<string, string>();
  for (const r of prevRows) {
    if (r.messageId) prevPersistedKeyById.set(r.messageId, r.key);
  }

  const hydratedServerMessages: T[] = serverMessages.slice();
  const claimedServerIdx = new Set<number>();
  const matchedOutboxSet = new Set<string>();
  const matchedOutboxIds: string[] = [];

  // Process sending/draining items before queued items so a promoted identical
  // message never loses its match to a still-queued duplicate.
  const indexedOutbox = localOutbox.map((item, idx) => ({ item, idx }));
  const matchOrder = indexedOutbox.slice().sort((a, b) => {
    const pDiff = matchPriority(a.item.phase) - matchPriority(b.item.phase);
    return pDiff !== 0 ? pDiff : a.idx - b.idx;
  });

  const isEligibleServerUserRow = (idx: number, item: LocalOutboxItem): boolean => {
    if (claimedServerIdx.has(idx)) return false;
    const msg = hydratedServerMessages[idx];
    if (!msg || msg.role !== 'user') return false;
    if (msg.messageId) {
      const existingKey = prevPersistedKeyById.get(msg.messageId);
      if (existingKey !== undefined && existingKey !== item.localId) return false;
    }
    return true;
  };

  for (const { item } of matchOrder) {
    // An item whose serverPendingId is STILL listed in serverPending is
    // provably still queued on the server — never claim a persisted user row.
    if (item.serverPendingId && activeServerPendingIds.has(normalizePendingId(item.serverPendingId))) {
      continue;
    }

    let matchIdx = -1;

    // 1. Authoritative match: `uploadIds` intersection (immune to text fallback differences).
    if (item.uploadIds.length > 0) {
      for (let i = 0; i < hydratedServerMessages.length; i++) {
        if (!isEligibleServerUserRow(i, item)) continue;
        const rowUploads = extractRowUploadIds(hydratedServerMessages[i]);
        if (hasUploadIdIntersection(item.uploadIds, rowUploads)) {
          matchIdx = i;
          break;
        }
      }
    }

    // 2. Fallback match: exact trimmed wireText or text within `createdAt - 60_000`.
    if (matchIdx === -1) {
      for (let i = 0; i < hydratedServerMessages.length; i++) {
        if (!isEligibleServerUserRow(i, item)) continue;
        const msg = hydratedServerMessages[i];
        const rowUploads = extractRowUploadIds(msg);
        // Never text-match across disjoint non-empty upload sets.
        if (item.uploadIds.length > 0 && rowUploads.length > 0 && !hasUploadIdIntersection(item.uploadIds, rowUploads)) {
          continue;
        }
        if (itemMatchesText(item, msg.text) && isWithinMatchWindow(item.createdAt, msg.timestamp)) {
          matchIdx = i;
          break;
        }
      }
    }

    if (matchIdx !== -1) {
      claimedServerIdx.add(matchIdx);
      matchedOutboxSet.add(item.localId);
      matchedOutboxIds.push(item.localId);

      const serverRow = hydratedServerMessages[matchIdx];
      // Preserve local file:// URIs even after server fileIds resolve so
      // AuthedChatImage can render them as instant zero-flash placeholders
      // while the authenticated remote image downloads (Bug 5.3).
      const hasLocalImages = item.localImages.length > 0;
      const needsLocalAttachments =
        item.localAttachments.length > 0 &&
        (!Array.isArray(serverRow.attachments) || serverRow.attachments.length === 0);

      hydratedServerMessages[matchIdx] = {
        ...serverRow,
        key: item.localId,
        ...(hasLocalImages
          ? { images: item.localImages.map((img) => ({ uri: img.uri })) }
          : {}),
        ...(needsLocalAttachments ? { attachments: item.localAttachments } : {}),
      };
    }
  }

  // Reconcile persisted rows against prevRows (preserving unchanged refs,
  // previously adopted local image previews, and active live-* row).
  const reconciledRows = reconcileTranscriptRows(prevRows, hydratedServerMessages, {
    preserveLiveKey: activeLiveKey,
    serverRunning,
  });

  // Step 4: match remaining unmatched localOutbox items against serverPending.
  const remainingOutbox = localOutbox.filter((item) => !matchedOutboxSet.has(item.localId));
  const { nextOutbox, unmatchedServerPending } = reconcileOutboxAgainstPending({
    remainingOutbox,
    normalizedPending,
    serverPendingAuthoritative,
    serverRunning,
    reqSeq,
  });

  return {
    applied: true,
    latestAppliedSeq: reqSeq,
    rows: reconciledRows,
    nextOutbox,
    unmatchedServerPending,
    matchedOutboxIds,
  };
}

function reconcileOutboxAgainstPending(args: {
  remainingOutbox: readonly LocalOutboxItem[];
  normalizedPending: readonly ServerPendingMessage[];
  serverPendingAuthoritative: boolean;
  serverRunning: boolean;
  reqSeq: number;
}): {
  nextOutbox: LocalOutboxItem[];
  unmatchedServerPending: ServerPendingMessage[];
} {
  const {
    remainingOutbox,
    normalizedPending,
    serverPendingAuthoritative,
    serverRunning,
    reqSeq,
  } = args;

  const claimedPendingIdx = new Set<number>();
  const nextOutbox: LocalOutboxItem[] = [];

  for (const item of remainingOutbox) {
    let pendingIdx = -1;

    // 1. Exact serverPendingId match.
    if (item.serverPendingId) {
      const normId = normalizePendingId(item.serverPendingId);
      for (let i = 0; i < normalizedPending.length; i++) {
        if (claimedPendingIdx.has(i)) continue;
        if (normalizedPending[i].id === normId) {
          pendingIdx = i;
          break;
        }
      }
    }

    // 2. Authoritative uploadIds intersection match.
    if (pendingIdx === -1 && item.uploadIds.length > 0) {
      for (let i = 0; i < normalizedPending.length; i++) {
        if (claimedPendingIdx.has(i)) continue;
        if (hasUploadIdIntersection(item.uploadIds, normalizedPending[i].uploadIds)) {
          pendingIdx = i;
          break;
        }
      }
    }

    // 3. Text + window match (skipping `failed` items which were never persisted).
    if (pendingIdx === -1 && item.phase !== 'failed') {
      for (let i = 0; i < normalizedPending.length; i++) {
        if (claimedPendingIdx.has(i)) continue;
        const p = normalizedPending[i];
        if (item.uploadIds.length > 0 && p.uploadIds?.length && !hasUploadIdIntersection(item.uploadIds, p.uploadIds)) {
          continue;
        }
        if (itemMatchesText(item, p.content) && isWithinMatchWindow(item.createdAt, p.createdAt ?? p.timestamp)) {
          pendingIdx = i;
          break;
        }
      }
    }

    if (pendingIdx !== -1) {
      claimedPendingIdx.add(pendingIdx);
      const p = normalizedPending[pendingIdx];
      nextOutbox.push({
        ...item,
        phase: 'queued_server',
        serverPendingId: p.id,
        position: p.position ?? pendingIdx + 1,
        confirmedAtSeq: Math.max(item.confirmedAtSeq ?? 0, reqSeq),
        uploadIds: item.uploadIds.length > 0 ? item.uploadIds : p.uploadIds ?? [],
        errorMessage: undefined,
      });
      continue;
    }

    // Unmatched against both serverMessages and serverPending:
    if (
      item.phase === 'uploading' ||
      item.phase === 'sending' ||
      item.phase === 'queued_local' ||
      item.phase === 'failed'
    ) {
      // In-flight client writes & retryable failures are ALWAYS preserved.
      nextOutbox.push(item);
      continue;
    }

    if (item.phase === 'queued_server') {
      if (serverRunning) {
        // Turn 2 just claimed this item or is mid-commit — keep visible in flow!
        nextOutbox.push({ ...item, phase: 'draining' });
        continue;
      }
      if (
        !serverPendingAuthoritative ||
        (item.confirmedAtSeq !== undefined && reqSeq <= item.confirmedAtSeq)
      ) {
        nextOutbox.push(item);
        continue;
      }
      // Server idle, absent from both messages & pending, and strictly newer than confirmation -> prune.
      continue;
    }

    if (item.phase === 'draining') {
      if (serverRunning || (item.confirmedAtSeq !== undefined && reqSeq <= item.confirmedAtSeq)) {
        nextOutbox.push(item);
        continue;
      }
      // Server idle, absent from both messages & pending, and strictly newer than confirmation -> prune.
      continue;
    }
  }

  const unmatchedServerPending: ServerPendingMessage[] = [];
  for (let i = 0; i < normalizedPending.length; i++) {
    if (!claimedPendingIdx.has(i)) {
      unmatchedServerPending.push(normalizedPending[i]);
    }
  }

  return { nextOutbox, unmatchedServerPending };
}

export interface ReconcileQueueOnlyParams {
  localOutbox: readonly LocalOutboxItem[];
  serverPending: readonly ServerPendingMessage[];
  serverRunning: boolean;
  reqSeq: number;
  latestAppliedSeq: number;
}

export interface ReconcileQueueOnlyResult {
  applied: boolean;
  latestAppliedSeq: number;
  nextOutbox: LocalOutboxItem[];
  unmatchedServerPending: ServerPendingMessage[];
}

/**
 * Reconcile a `GET /api/digby/chats/:id/queue` response through the same
 * monotonic sequence guard and matching rules as `reconcileChatSnapshot` so
 * stale queue polls can NEVER wipe freshly queued items or their local images.
 */
export function reconcileQueueOnlySnapshot(params: ReconcileQueueOnlyParams): ReconcileQueueOnlyResult {
  const { localOutbox, serverPending, serverRunning, reqSeq, latestAppliedSeq } = params;
  if (reqSeq < latestAppliedSeq) {
    return {
      applied: false,
      latestAppliedSeq,
      nextOutbox: localOutbox as LocalOutboxItem[],
      unmatchedServerPending: [],
    };
  }
  const normalizedPending: ServerPendingMessage[] = serverPending.map((p, idx) => ({
    ...p,
    id: normalizePendingId(p.id),
    position: p.position ?? idx + 1,
  }));
  const { nextOutbox, unmatchedServerPending } = reconcileOutboxAgainstPending({
    remainingOutbox: localOutbox,
    normalizedPending,
    serverPendingAuthoritative: true,
    serverRunning,
    reqSeq,
  });
  return {
    applied: true,
    latestAppliedSeq: reqSeq,
    nextOutbox,
    unmatchedServerPending,
  };
}

// ── Display Partition Helpers ───────────────────────────────────────────────

/**
 * Inject `phase === 'sending'` and `phase === 'draining'` outbox items into
 * the main transcript flow as natural user bubbles (with local image thumbnails!)
 * positioned correctly relative to any active `live-*` assistant row:
 *  - `'sending'` always sits right above `activeLiveKey` (it started this turn).
 *  - `'draining'` sits right above `activeLiveKey` when `activeLiveKey` does not
 *    already have a preceding user row (Turn 2 started streaming before REST
 *    persisted Q2), or at the tail otherwise (e.g. Turn 1 still live or idle).
 */
export function promoteDrainingToTail<T extends ReconcilableTranscriptRow>(
  rows: readonly T[],
  localOutbox: readonly LocalOutboxItem[],
  activeLiveKey: string | null
): T[] {
  const activeItems = localOutbox.filter(
    (item) => item.phase === 'sending' || item.phase === 'draining'
  );
  if (activeItems.length === 0) return rows as T[];

  const existingKeys = new Set(rows.map((r) => r.key));
  const freshItems = activeItems.filter((item) => !existingKeys.has(item.localId));
  if (freshItems.length === 0) return rows as T[];

  const toUserRow = (item: LocalOutboxItem): T =>
    ({
      key: item.localId,
      role: 'user',
      kind: 'normal',
      text: item.text,
      images: item.localImages.length
        ? item.localImages.map((img) => ({ uri: img.uri }))
        : undefined,
      attachments: item.localAttachments.length ? item.localAttachments : undefined,
      streaming: false,
    }) as unknown as T;

  const liveIdx = activeLiveKey ? rows.findIndex((r) => r.key === activeLiveKey) : -1;
  if (liveIdx === -1) {
    return [...rows, ...freshItems.map(toUserRow)];
  }

  const rowBeforeLive = liveIdx > 0 ? rows[liveIdx - 1] : null;
  const liveAlreadyHasUserAbove = rowBeforeLive?.role === 'user';

  const beforeLive: T[] = [];
  const afterTail: T[] = [];
  for (const item of freshItems) {
    if (item.phase === 'sending' || !liveAlreadyHasUserAbove) {
      beforeLive.push(toUserRow(item));
    } else {
      afterTail.push(toUserRow(item));
    }
  }

  return [
    ...rows.slice(0, liveIdx),
    ...beforeLive,
    ...rows.slice(liveIdx),
    ...afterTail,
  ];
}

/**
 * Build the queued-section list rendered below `LiveProgressCard` from local
 * outbox items (`uploading`, `queued_local`, `queued_server`, `failed`) plus
 * cross-device `unmatchedServerPending` rows.
 */
export function buildDisplayQueue(
  localOutbox: readonly LocalOutboxItem[],
  unmatchedServerPending: readonly ServerPendingMessage[]
): DisplayQueuedItem[] {
  const serverOrdered: Array<{ sortPos: number; createdAt: number; item: DisplayQueuedItem }> = [];
  const localTail: Array<{ createdAt: number; item: DisplayQueuedItem }> = [];

  for (const item of localOutbox) {
    if (item.phase === 'sending' || item.phase === 'draining') continue;
    const attachmentCount = Math.max(
      item.localImages.length + item.localAttachments.length,
      item.uploadIds.length
    );
    const display: DisplayQueuedItem = {
      key: item.localId,
      localId: item.localId,
      serverPendingId: item.serverPendingId,
      phase: item.phase,
      position: item.position,
      text: item.text,
      localImages: item.localImages,
      attachments: item.localAttachments,
      attachmentCount,
      errorMessage: item.errorMessage,
    };
    if (item.phase === 'queued_server') {
      serverOrdered.push({
        sortPos: item.position ?? Number.MAX_SAFE_INTEGER,
        createdAt: item.createdAt,
        item: display,
      });
    } else {
      localTail.push({ createdAt: item.createdAt, item: display });
    }
  }

  for (let i = 0; i < unmatchedServerPending.length; i++) {
    const p = unmatchedServerPending[i];
    const normId = normalizePendingId(p.id);
    const attachments = p.attachments ?? [];
    const attachmentCount = p.attachmentCount ?? Math.max(attachments.length, p.uploadIds?.length ?? 0);
    const display: DisplayQueuedItem = {
      key: `srv-q-${normId}`,
      serverPendingId: normId,
      phase: 'queued_server',
      position: p.position ?? i + 1,
      text: p.content,
      localImages: [],
      attachments,
      attachmentCount,
    };
    serverOrdered.push({
      sortPos: p.position ?? Number.MAX_SAFE_INTEGER,
      createdAt: parseTimestampMs(p.createdAt ?? p.timestamp) ?? Number.MAX_SAFE_INTEGER,
      item: display,
    });
  }

  serverOrdered.sort((a, b) => a.sortPos - b.sortPos || a.createdAt - b.createdAt);
  localTail.sort((a, b) => a.createdAt - b.createdAt);

  const combined = [...serverOrdered.map((e) => e.item), ...localTail.map((e) => e.item)];
  return combined.map((entry, idx) => ({
    ...entry,
    position: entry.phase === 'failed' ? undefined : idx + 1,
  }));
}

export function hasPendingOrDrainingOutbox(
  localOutbox: readonly LocalOutboxItem[],
  unmatchedServerPending: readonly ServerPendingMessage[]
): boolean {
  if (unmatchedServerPending.length > 0) return true;
  return localOutbox.some(
    (item) =>
      item.phase === 'uploading' ||
      item.phase === 'queued_local' ||
      item.phase === 'queued_server' ||
      item.phase === 'draining'
  );
}

/** True when local or remote outbox tracks server-acknowledged queued/draining items. */
export function hasServerBackedOutbox(
  localOutbox: readonly LocalOutboxItem[],
  unmatchedServerPending: readonly ServerPendingMessage[]
): boolean {
  if (unmatchedServerPending.length > 0) return true;
  return localOutbox.some((item) => item.phase === 'queued_server' || item.phase === 'draining');
}

// ── Per-Chat Outbox Store, Primary Barrier, Worker Token & Composer Drafts ──

export const HOME_CHAT_KEY = '__home__';

export function chatBucketKey(chatId: string | null | undefined): string {
  return typeof chatId === 'string' && chatId.trim() ? chatId.trim() : HOME_CHAT_KEY;
}

export interface ChatOutboxState<TPayload = unknown> {
  items: LocalOutboxItem[];
  unmatchedServerPending: ServerPendingMessage[];
  payloads: Map<string, TPayload>;
  /** Active promise while a primary idle send is uploading / admitting to server. */
  primarySendBarrier: Promise<void> | null;
  /** Monotonic active worker token (0 = idle). Only matching token may clear it. */
  workerToken: number;
  /** Strictly increasing token issuer (never resets to 0). */
  workerSeq: number;
  /** Per-chat monotonic sync/queue request sequence counters. */
  syncSeq: number;
  latestAppliedSeq: number;
}

export interface ComposerDraftState<TPending = unknown> {
  draft: string;
  pending: TPending[];
}

export function createChatOutboxState<TPayload = unknown>(): ChatOutboxState<TPayload> {
  return {
    items: [],
    unmatchedServerPending: [],
    payloads: new Map(),
    primarySendBarrier: null,
    workerToken: 0,
    workerSeq: 0,
    syncSeq: 0,
    latestAppliedSeq: 0,
  };
}

export function getOrCreateChatOutboxState<TPayload = unknown>(
  map: Map<string, ChatOutboxState<TPayload>>,
  chatId: string | null | undefined
): ChatOutboxState<TPayload> {
  const key = chatBucketKey(chatId);
  let state = map.get(key);
  if (!state) {
    state = createChatOutboxState<TPayload>();
    map.set(key, state);
  }
  return state;
}

/**
 * Migrate an in-flight Home (`__home__`) outbox bucket to its newly created
 * persistent `chatId`, preserving the exact `ChatOutboxState` object reference
 * so an awaiting `pumpOutboxWorker` or `primarySendBarrier` stays seamlessly
 * linked to the created chat.
 */
export function migrateChatOutboxState<TPayload = unknown>(
  map: Map<string, ChatOutboxState<TPayload>>,
  fromChatId: string | null | undefined,
  toChatId: string
): ChatOutboxState<TPayload> {
  const fromKey = chatBucketKey(fromChatId);
  const toKey = chatBucketKey(toChatId);
  if (fromKey === toKey) {
    return getOrCreateChatOutboxState(map, toKey);
  }
  const fromState = map.get(fromKey);
  if (!fromState) {
    return getOrCreateChatOutboxState(map, toKey);
  }
  map.delete(fromKey);
  const stampedItems = fromState.items.map((item) =>
    item.chatId === toKey ? item : { ...item, chatId: toKey }
  );
  const existingTarget = map.get(toKey);
  if (!existingTarget) {
    fromState.items = stampedItems;
    map.set(toKey, fromState);
    return fromState;
  }
  // Defensive merge if target bucket already existed.
  const seen = new Set(existingTarget.items.map((it) => it.localId));
  existingTarget.items = [
    ...stampedItems.filter((it) => !seen.has(it.localId)),
    ...existingTarget.items,
  ];
  for (const [k, v] of fromState.payloads.entries()) {
    if (!existingTarget.payloads.has(k)) existingTarget.payloads.set(k, v);
  }
  if (fromState.primarySendBarrier && !existingTarget.primarySendBarrier) {
    existingTarget.primarySendBarrier = fromState.primarySendBarrier;
  }
  existingTarget.syncSeq = Math.max(existingTarget.syncSeq, fromState.syncSeq);
  existingTarget.latestAppliedSeq = Math.max(
    existingTarget.latestAppliedSeq,
    fromState.latestAppliedSeq
  );
  return existingTarget;
}

/**
 * Install a per-chat primary-send barrier while Q1 is creating the chat,
 * uploading attachments, and opening `sendMessageStream`. `pumpOutboxWorker`
 * awaits this barrier before delivering Q2 so Q2 can NEVER overtake Q1.
 * Returns an idempotent `release()` callback.
 */
export function beginPrimarySendBarrier<TPayload = unknown>(
  state: ChatOutboxState<TPayload>
): () => void {
  const prevBarrier = state.primarySendBarrier;
  let resolveSelf!: () => void;
  const selfPromise = new Promise<void>((resolve) => {
    resolveSelf = resolve;
  });
  const combined = prevBarrier ? prevBarrier.then(() => selfPromise) : selfPromise;
  state.primarySendBarrier = combined;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    resolveSelf();
    if (state.primarySendBarrier === combined) {
      state.primarySendBarrier = null;
    }
  };
}

/**
 * Acquire a monotonic per-chat worker mutex token. Returns the non-zero token
 * if acquired, or `null` if another worker is already active on this chat.
 */
export function acquireOutboxWorkerToken<TPayload = unknown>(
  state: ChatOutboxState<TPayload>
): number | null {
  if (state.workerToken !== 0) return null;
  const myToken = ++state.workerSeq;
  state.workerToken = myToken;
  return myToken;
}

/**
 * Release the per-chat worker mutex ONLY if `state.workerToken` still matches
 * `token` — a retiring worker can NEVER clear a newer worker's mutex.
 */
export function releaseOutboxWorkerToken<TPayload = unknown>(
  state: ChatOutboxState<TPayload>,
  token: number
): boolean {
  if (token <= 0 || state.workerToken !== token) return false;
  state.workerToken = 0;
  return true;
}

/**
 * Demote an interrupted primary idle send (`phase: 'sending'`) to `'queued_local'`
 * (preserving its localId, attachments, and upload payload) when generation
 * changes before server admission (e.g. iOS backgrounding or chat switching),
 * preventing Q1 from turning into an eternal ghost bubble.
 */
export function demoteSendingItemToQueuedLocal(
  items: readonly LocalOutboxItem[],
  localId: string
): LocalOutboxItem[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.localId === localId && item.phase === 'sending') {
      changed = true;
      return { ...item, phase: 'queued_local' as const };
    }
    return item;
  });
  return changed ? next : (items as LocalOutboxItem[]);
}

export function saveComposerDraft<TPending = unknown>(
  map: Map<string, ComposerDraftState<TPending>>,
  chatId: string | null | undefined,
  state: ComposerDraftState<TPending>
): void {
  const key = chatBucketKey(chatId);
  if (!state.draft && state.pending.length === 0) {
    map.delete(key);
    return;
  }
  map.set(key, {
    draft: state.draft,
    pending: state.pending.slice(),
  });
}

export function restoreComposerDraft<TPending = unknown>(
  map: Map<string, ComposerDraftState<TPending>>,
  chatId: string | null | undefined
): ComposerDraftState<TPending> {
  const saved = map.get(chatBucketKey(chatId));
  if (!saved) return { draft: '', pending: [] };
  return {
    draft: saved.draft,
    pending: saved.pending.slice(),
  };
}

// ── Foreground / Network Recovery & Parked Interactive Card Reconciliation ──

export type ForegroundRecoveryAction =
  | { action: 'attach'; sameRunReconnect: true }
  | { action: 'drain' }
  | { action: 'idle' }
  | { action: 'noop' };

/**
 * Pure recovery decision shared by `AppState` foreground resume (Bugs 2.1, 2.4)
 * and `online` false -> true network recovery (Bug 2.2).
 */
export function decideForegroundRecoveryAction(params: {
  refreshed: { running?: boolean } | null;
  hasActiveStream: boolean;
  runPhase: RunPhase;
  hasPendingOrDraining: boolean;
}): ForegroundRecoveryAction {
  const { refreshed, hasActiveStream, runPhase, hasPendingOrDraining } = params;
  if (hasActiveStream) return { action: 'noop' };

  if (refreshed) {
    if (refreshed.running === true) {
      return { action: 'attach', sameRunReconnect: true };
    }
    // Turn 1 finished while backgrounded/offline, but queued/draining items
    // remain (Turn 1 -> Turn 2 drain gap): transition to draining & poll attach!
    if (hasPendingOrDraining) {
      return { action: 'drain' };
    }
    if (isRunBusy(runPhase)) {
      return { action: 'idle' };
    }
    return { action: 'noop' };
  }

  // Transcript GET failed (e.g. momentary wake blip): re-attach if busy, drain if queued.
  if (isRunBusy(runPhase)) {
    return { action: 'attach', sameRunReconnect: true };
  }
  if (hasPendingOrDraining) {
    return { action: 'drain' };
  }
  return { action: 'noop' };
}

export interface PendingInboxEntryLike {
  chatId: string;
  kind: string;
  id: string;
  question?: string;
  options?: string[];
  optionDetails?: unknown;
  multiSelect?: boolean;
  questions?: unknown;
  tool?: string;
  args?: Record<string, unknown>;
  expiresAt?: number;
  expired?: boolean;
}

export interface ReconciledLiveApproval {
  approvalId: string;
  tool: string;
  args?: unknown;
}

/**
 * Reconcile parked `ask_user` (`kind === 'question'`) and coding
 * `permission_request` (`kind === 'approval'`) cards from
 * `GET /api/digby/confirmations/pending` (Bug 2.3):
 *  - Rehydrates cards missed on open / foreground / network reconnect.
 *  - Preserves object identity when the same `questionId`/`approvalId` is active.
 *  - Clears stale cards resolved from another device (unless guarded by
 *    `allowClearAskUser === false` / `allowClearApproval === false` for an
 *    in-flight poll that started before a newer live SSE frame arrived).
 */
export function reconcilePendingInteractiveCards(params: {
  targetChatId: string;
  pendingEntries: ReadonlyArray<PendingInboxEntryLike>;
  prevAskUser: PendingQuestion | null;
  prevApproval: ReconciledLiveApproval | null;
  isCodingSession: boolean;
  allowClearAskUser?: boolean;
  allowClearApproval?: boolean;
  now?: number;
}): {
  nextAskUser: PendingQuestion | null;
  nextApproval: ReconciledLiveApproval | null;
  awaitingInput: boolean;
} {
  const {
    targetChatId,
    pendingEntries,
    prevAskUser,
    prevApproval,
    isCodingSession,
    allowClearAskUser = true,
    allowClearApproval = true,
    now = Date.now(),
  } = params;

  const qEntry = pendingEntries.find(
    (p) => p.chatId === targetChatId && !p.expired && p.kind === 'question'
  );
  let nextAskUser: PendingQuestion | null;
  if (qEntry) {
    if (prevAskUser && prevAskUser.questionId === qEntry.id) {
      nextAskUser = prevAskUser;
    } else {
      nextAskUser = pendingQuestionFromEvent(
        {
          questionId: qEntry.id,
          question: qEntry.question,
          options: qEntry.options,
          optionDetails: qEntry.optionDetails,
          multiSelect: qEntry.multiSelect,
          questions: qEntry.questions,
          expiresAt: qEntry.expiresAt,
          source: isCodingSession ? 'coding' : 'chat',
        },
        now
      );
    }
  } else {
    nextAskUser = allowClearAskUser ? null : prevAskUser;
  }

  const aEntry = pendingEntries.find(
    (p) => p.chatId === targetChatId && !p.expired && p.kind === 'approval'
  );
  let nextApproval: ReconciledLiveApproval | null;
  if (aEntry) {
    if (prevApproval && prevApproval.approvalId === aEntry.id) {
      nextApproval = prevApproval;
    } else {
      const toolLabel =
        (typeof aEntry.tool === 'string' && aEntry.tool.trim()) ||
        (typeof aEntry.question === 'string' && aEntry.question.trim()) ||
        'tool';
      nextApproval = {
        approvalId: aEntry.id,
        tool: toolLabel,
        args: aEntry.args,
      };
    }
  } else {
    nextApproval = allowClearApproval ? null : prevApproval;
  }

  return {
    nextAskUser,
    nextApproval,
    awaitingInput: Boolean(nextAskUser || nextApproval),
  };
}

// ── SSE Event & Live-Attach Pure Reducers ───────────────────────────────────

/**
 * Guarantee zero lingering `streaming: true` rows before opening a new live
 * stream in `attachToLiveRun` (eliminates Bug #7 duplicate `live-*` rows).
 *  - `sameRunReconnect`: drop prior streaming rows so server replay builds a
 *    single clean row without duplicating already-streamed tokens.
 *  - new turn (`!sameRunReconnect`): freeze any non-empty prior streaming row
 *    (`streaming: false`) and drop empty orphan streaming rows.
 */
export function prepareRowsForLiveAttach<T extends ReconcilableTranscriptRow>(
  rows: readonly T[],
  opts?: { sameRunReconnect?: boolean; activeLiveKey?: string | null }
): T[] {
  let changed = false;
  const out: T[] = [];
  for (const row of rows) {
    const isUnpersistedActiveLive =
      Boolean(opts?.sameRunReconnect) &&
      Boolean(opts?.activeLiveKey) &&
      row.key === opts?.activeLiveKey &&
      !row.messageId;
    if (!row.streaming && !isUnpersistedActiveLive) {
      out.push(row);
      continue;
    }
    changed = true;
    if (opts?.sameRunReconnect) {
      continue;
    }
    const hasContent =
      (typeof row.text === 'string' && row.text.trim().length > 0) ||
      (Array.isArray(row.parts) && row.parts.length > 0);
    if (hasContent) {
      out.push({ ...row, streaming: false });
    }
  }
  return changed ? out : (rows as T[]);
}

/**
 * Handle SSE `ev.type === 'queued'` arriving on an idle `sendMessageStream`:
 * transition the active `'sending'` outbox item to `'queued_server'` cleanly.
 */
export function applyQueuedEventToOutbox(
  localOutbox: readonly LocalOutboxItem[],
  opts: { pendingId?: string | null; position?: number | null; seq: number }
): LocalOutboxItem[] {
  let targetIdx = -1;
  for (let i = localOutbox.length - 1; i >= 0; i--) {
    if (localOutbox[i].phase === 'sending') {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx === -1) return localOutbox as LocalOutboxItem[];
  const normId = opts.pendingId ? normalizePendingId(opts.pendingId) : undefined;
  return localOutbox.map((item, idx) =>
    idx === targetIdx
      ? {
          ...item,
          phase: 'queued_server',
          serverPendingId: normId ?? item.serverPendingId,
          position: typeof opts.position === 'number' ? opts.position : item.position,
          confirmedAtSeq: Math.max(item.confirmedAtSeq ?? 0, opts.seq),
        }
      : item
  );
}

/**
 * Handle `question_answered` (SSE frame or `queueMessageBehindLive` result):
 * transition the matching outbox item to `'draining'` so it remains visible
 * until `syncTranscript` adopts the persisted `question_answer` row.
 */
export function applyQuestionAnsweredToOutbox(
  localOutbox: readonly LocalOutboxItem[],
  opts: { localId?: string; seq: number }
): LocalOutboxItem[] {
  let targetIdx = -1;
  if (opts.localId) {
    targetIdx = localOutbox.findIndex((item) => item.localId === opts.localId);
  } else {
    for (let i = localOutbox.length - 1; i >= 0; i--) {
      if (localOutbox[i].phase === 'sending') {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx === -1) return localOutbox as LocalOutboxItem[];
  return localOutbox.map((item, idx) =>
    idx === targetIdx
      ? {
          ...item,
          phase: 'draining',
          confirmedAtSeq: Math.max(item.confirmedAtSeq ?? 0, opts.seq),
        }
      : item
  );
}

export interface SseUserMessagePayload {
  id?: string;
  messageId?: string;
  pendingId?: string;
  content?: string;
  text?: string;
  timestamp?: string;
  createdAt?: string;
  uploadIds?: string[];
  attachments?: ServerPendingAttachment[];
}

/**
 * Handle SSE `ev.type === 'user_message'`: immediately reconcile a drained
 * outbox item into a persisted user row above `activeLiveKey` (preserving
 * `localId` key and local image previews until server `fileId`s resolve).
 */
export function applyUserMessageEvent<T extends ReconcilableTranscriptRow>(args: {
  rows: readonly T[];
  localOutbox: readonly LocalOutboxItem[];
  activeLiveKey: string | null;
  payload: SseUserMessagePayload | undefined;
  now?: number;
}): { rows: T[]; nextOutbox: LocalOutboxItem[]; matchedLocalId: string | null } {
  const { rows, localOutbox, activeLiveKey, payload } = args;
  if (!payload || typeof payload !== 'object') {
    return { rows: rows as T[], nextOutbox: localOutbox as LocalOutboxItem[], matchedLocalId: null };
  }

  const messageId =
    typeof payload.messageId === 'string' && payload.messageId.trim()
      ? payload.messageId.trim()
      : typeof payload.id === 'string' && payload.id.trim()
        ? payload.id.trim()
        : undefined;
  const pendingId =
    typeof payload.pendingId === 'string' && payload.pendingId.trim()
      ? normalizePendingId(payload.pendingId)
      : undefined;
  const content =
    typeof payload.content === 'string'
      ? payload.content
      : typeof payload.text === 'string'
        ? payload.text
        : '';
  const attachments = parsePendingAttachments(payload.attachments);
  const uploadIds = parsePendingUploadIds(payload.uploadIds, attachments);
  const timestamp = payload.timestamp ?? payload.createdAt;

  // Match against localOutbox: pendingId -> uploadIds -> text.
  let matchIdx = -1;
  if (pendingId) {
    matchIdx = localOutbox.findIndex(
      (item) => item.serverPendingId && normalizePendingId(item.serverPendingId) === pendingId
    );
  }
  if (matchIdx === -1 && uploadIds.length > 0) {
    matchIdx = localOutbox.findIndex((item) => hasUploadIdIntersection(item.uploadIds, uploadIds));
  }
  if (matchIdx === -1 && content.trim()) {
    // Prefer draining/sending/queued_server items over failed.
    const order = localOutbox
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => matchPriority(a.item.phase) - matchPriority(b.item.phase) || a.idx - b.idx);
    const found = order.find(
      ({ item }) => item.phase !== 'failed' && itemMatchesText(item, content)
    );
    if (found) matchIdx = found.idx;
  }

  const matched = matchIdx !== -1 ? localOutbox[matchIdx] : null;
  const nextOutbox =
    matchIdx !== -1
      ? [...localOutbox.slice(0, matchIdx), ...localOutbox.slice(matchIdx + 1)]
      : (localOutbox as LocalOutboxItem[]);

  // If this persisted messageId is already in `rows`, avoid duplicating it.
  if (messageId && rows.some((r) => r.messageId === messageId)) {
    return { rows: rows as T[], nextOutbox, matchedLocalId: matched?.localId ?? null };
  }

  const rowKey = matched?.localId ?? messageId ?? `u-srv-${args.now ?? Date.now()}`;
  if (rows.some((r) => r.key === rowKey)) {
    return { rows: rows as T[], nextOutbox, matchedLocalId: matched?.localId ?? null };
  }

  const effectiveAttachments =
    attachments.length > 0
      ? attachments
      : matched?.localAttachments.length
        ? matched.localAttachments
        : undefined;
  const localImageList =
    matched && matched.localImages.length > 0
      ? matched.localImages.map((img) => ({ uri: img.uri }))
      : undefined;

  const newRow = {
    key: rowKey,
    role: 'user',
    kind: 'normal',
    text: content || matched?.text || '',
    messageId,
    timestamp,
    images: localImageList,
    attachments: effectiveAttachments,
    streaming: false,
  } as unknown as T;

  const liveIdx = activeLiveKey ? rows.findIndex((r) => r.key === activeLiveKey) : -1;
  const nextRows =
    liveIdx !== -1
      ? [...rows.slice(0, liveIdx), newRow, ...rows.slice(liveIdx)]
      : [...rows, newRow];

  return { rows: nextRows, nextOutbox, matchedLocalId: matched?.localId ?? null };
}

// ── Stop / Promote / Interrupt Drain Handoff Decision (Bug #4) ──────────────

export interface DecideDrainPollActionParams {
  runState: RunMachineState;
  serverRunning: boolean;
  persistedMessageCount: number;
  persistedUserCount: number;
  serverPending: readonly ServerPendingMessage[];
  serverPendingAuthoritative: boolean;
  matchedOutboxIds: readonly string[];
  hasRemainingQueuedOrDraining: boolean;
  isFinalAttempt: boolean;
}

export interface DrainPollDecision {
  action: 'attach' | 'wait' | 'settled';
  sawIdleAfterStop: boolean;
}

/**
 * Decide whether a draining poll should attach to Turn 2, keep waiting (e.g.
 * dying Turn 1 has not exited cancel yet), or settle to idle.
 */
export function decideDrainPollAction(params: DecideDrainPollActionParams): DrainPollDecision {
  const {
    runState,
    serverRunning,
    persistedUserCount,
    serverPending,
    serverPendingAuthoritative,
    matchedOutboxIds,
    hasRemainingQueuedOrDraining,
    isFinalAttempt,
  } = params;

  const isStopHandoff =
    runState.stoppingFromTurnCount !== undefined ||
    runState.stoppingFromUserCount !== undefined ||
    Boolean(runState.stoppingPendingHeadId);

  if (serverRunning) {
    if (!isStopHandoff) {
      return { action: 'attach', sawIdleAfterStop: Boolean(runState.sawIdleAfterStop) };
    }
    const sawIdle = Boolean(runState.sawIdleAfterStop);
    const newUserRowArrived =
      (runState.stoppingFromUserCount !== undefined &&
        persistedUserCount > runState.stoppingFromUserCount) ||
      matchedOutboxIds.length > 0;
    const headClaimed = Boolean(
      runState.stoppingPendingHeadId &&
        serverPendingAuthoritative &&
        !serverPending.some(
          (p) => normalizePendingId(p.id) === normalizePendingId(runState.stoppingPendingHeadId!)
        )
    );
    if (sawIdle || newUserRowArrived || headClaimed || isFinalAttempt) {
      return { action: 'attach', sawIdleAfterStop: sawIdle };
    }
    // Still dying Turn 1 — do NOT re-attach or wipe the queue; wait for next poll.
    return { action: 'wait', sawIdleAfterStop: false };
  }

  // serverRunning === false
  if (hasRemainingQueuedOrDraining && !isFinalAttempt) {
    return { action: 'wait', sawIdleAfterStop: true };
  }
  return { action: 'settled', sawIdleAfterStop: true };
}
