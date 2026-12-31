/**
 * Transcript scroll & row-identity stability helpers for native iOS/Android
 * chat FlatLists (`FrontierWorkspace.tsx`).
 *
 * Eliminates the root causes of iOS chat jumping during typing, streaming,
 * keyboard open/close, and turn completion:
 *  1. Stable row keys & object-reference preservation across optimistic →
 *     streaming → persisted transitions so FlatList never unmounts/remounts
 *     rows or defeats `React.memo(FrontierMessageRowInner)`.
 *  2. Deterministic offset computation (`computeFollowOffset`) gated on real
 *     measured `layoutHeight > 0` and scrollable content (`contentHeight > layoutHeight`).
 *  3. Drag-safe & pagination-safe content-growth gating (`shouldFollowContentGrowth`)
 *     and scoped `maintainVisibleContentPosition` (only while prepending earlier
 *     history, never fighting streaming bottom-follow).
 */

import { followsContentGrowth, type TranscriptPinState } from './transcript-pin';

export interface ReconcilableTranscriptRow {
  key: string;
  role: 'user' | 'assistant';
  text: string;
  messageId?: string;
  timestamp?: string;
  streaming?: boolean;
  kind?: 'normal' | 'machine' | 'minimal-note';
  machineSummary?: string;
  emailSentAt?: string;
  credentialPaste?: boolean;
  provisionalInterim?: string;
  totalTimeMs?: number;
  parts?: ReadonlyArray<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  images?: ReadonlyArray<{ uri: string }>;
  attachments?: ReadonlyArray<unknown>;
  sources?: ReadonlyArray<unknown>;
  activitySteps?: ReadonlyArray<string>;
  followUps?: ReadonlyArray<string>;
  pill?: unknown;
  escalateChip?: unknown;
  canvases?: ReadonlyArray<unknown>;
}

const LOCAL_ROW_KEY_RE = /^(?:u|live|regen|edit|e|a-live|a-regen|a-edit)-/;

export function isLocalRowKey(key: string): boolean {
  return LOCAL_ROW_KEY_RE.test(key);
}

/**
 * Extract all non-empty staged uploadIds attached to a transcript row (from
 * parsed `attachments[*].uploadId` or raw `metadata.uploadIds` / `uploadId`).
 */
export function extractRowUploadIds(row: ReconcilableTranscriptRow): string[] {
  const ids = new Set<string>();
  if (Array.isArray(row.attachments)) {
    for (const a of row.attachments) {
      if (a && typeof a === 'object') {
        const uid = (a as { uploadId?: unknown }).uploadId;
        if (typeof uid === 'string' && uid.trim()) ids.add(uid.trim());
      }
    }
  }
  const meta = row.metadata;
  if (meta && typeof meta === 'object') {
    const raw = meta.uploadIds ?? meta.uploadId;
    if (Array.isArray(raw)) {
      for (const x of raw) {
        if (typeof x === 'string' && x.trim()) ids.add(x.trim());
      }
    } else if (typeof raw === 'string' && raw.trim()) {
      ids.add(raw.trim());
    }
  }
  return [...ids];
}

/**
 * True when `attachments` already carry durable `fileId`s for every expected
 * image attachment (so local preview URIs can hand off cleanly to `AuthedChatImage`
 * with zero image -> grey-chip -> image flash and zero duplicate thumbnails).
 */
export function hasResolvedImageAttachments(
  attachments: ReadonlyArray<unknown> | undefined,
  minExpectedImages = 1
): boolean {
  if (!Array.isArray(attachments) || attachments.length === 0) return false;
  const imageAtts = attachments.filter((a) => {
    if (!a || typeof a !== 'object') return false;
    const obj = a as { type?: unknown; mimeType?: unknown };
    return (
      obj.type === 'image' ||
      (typeof obj.mimeType === 'string' && obj.mimeType.startsWith('image/'))
    );
  });
  if (imageAtts.length < Math.max(1, minExpectedImages)) return false;
  return imageAtts.every((a) => {
    const fileId = (a as { fileId?: unknown }).fileId;
    return typeof fileId === 'string' && fileId.trim().length > 0;
  });
}

function hasAnyUploadIdIntersection(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const setA = new Set(a);
  for (const id of b) {
    if (setA.has(id)) return true;
  }
  return false;
}

export interface ReconcileTranscriptRowsOptions {
  /**
   * Active live streaming assistant row key to preserve during mid-turn
   * hydration if its settled assistant message has not arrived in `next` yet.
   */
  preserveLiveKey?: string | null;
  /** Whether the server reports the chat run is currently active. */
  serverRunning?: boolean;
  /** Optional map of local row key -> uploadIds for authoritative Pass 2 user matching. */
  localUploadIdsByKey?: ReadonlyMap<string, readonly string[]>;
}

function shallowJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    if (a.length === 0) return true;
  }
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function rowsSemanticallyEqual<T extends ReconcilableTranscriptRow>(a: T, b: T): boolean {
  if (a === b) return true;
  if (
    a.role !== b.role ||
    a.text !== b.text ||
    a.messageId !== b.messageId ||
    a.timestamp !== b.timestamp ||
    Boolean(a.streaming) !== Boolean(b.streaming) ||
    a.kind !== b.kind ||
    a.machineSummary !== b.machineSummary ||
    a.emailSentAt !== b.emailSentAt ||
    Boolean(a.credentialPaste) !== Boolean(b.credentialPaste) ||
    a.provisionalInterim !== b.provisionalInterim ||
    a.totalTimeMs !== b.totalTimeMs
  ) {
    return false;
  }
  return (
    shallowJsonEqual(a.pill, b.pill) &&
    shallowJsonEqual(a.escalateChip, b.escalateChip) &&
    shallowJsonEqual(a.sources, b.sources) &&
    shallowJsonEqual(a.followUps, b.followUps) &&
    shallowJsonEqual(a.activitySteps, b.activitySteps) &&
    shallowJsonEqual(a.attachments, b.attachments) &&
    shallowJsonEqual(a.images, b.images) &&
    shallowJsonEqual(a.parts, b.parts) &&
    shallowJsonEqual(a.metadata, b.metadata) &&
    shallowJsonEqual(a.canvases, b.canvases)
  );
}

function preserveLocalImageFallback<T extends ReconcilableTranscriptRow>(prevRow: T, nextRow: T): T {
  // Always carry forward local file:// preview URIs even after server fileIds
  // resolve so AuthedChatImage can use them as zero-flash `placeholderUri`s
  // while fetching the authenticated remote image (FrontierMessageRow hides
  // the separate local thumbnail row once all persisted fileIds are present).
  if (
    prevRow.role === 'user' &&
    prevRow.images &&
    prevRow.images.length > 0 &&
    (!nextRow.images || nextRow.images.length === 0)
  ) {
    return { ...nextRow, images: prevRow.images } as T;
  }
  return nextRow;
}

/**
 * Reconcile freshly hydrated server rows against existing in-memory rows:
 * - Preserves `prev.key` when a persisted row corresponds to an existing row
 *   (matched by `messageId`, `key`, `uploadIds` intersection, or trailing local
 *   optimistic/streaming row) so FlatList never unmounts/remounts the cell and
 *   causes a height-0 jump.
 * - Preserves local user `images` preview URIs until server `attachments` carry
 *   resolved `fileId`s (zero image -> grey-chip -> image flash).
 * - Preserves the active `preserveLiveKey` streaming row at the tail during
 *   mid-turn hydration while enforcing the single `streaming: true` invariant.
 * - Preserves the exact `prev` object reference whenever a row's rendered
 *   fields are unchanged so `React.memo(FrontierMessageRowInner)` skips work.
 */
export function reconcileTranscriptRows<T extends ReconcilableTranscriptRow>(
  prev: readonly T[],
  next: readonly T[],
  opts?: ReconcileTranscriptRowsOptions
): T[] {
  const preserveLiveKey = opts?.preserveLiveKey ?? null;
  if (prev.length === 0) return next.slice();
  if (next.length === 0) {
    if (preserveLiveKey) {
      const liveRow = prev.find((r) => r.key === preserveLiveKey);
      if (liveRow) return [liveRow];
    }
    return [];
  }

  const byMessageId = new Map<string, T>();
  const byKey = new Map<string, T>();
  const unmatchedLocals: T[] = [];

  for (const row of prev) {
    byKey.set(row.key, row);
    if (row.messageId) {
      byMessageId.set(row.messageId, row);
    } else if (isLocalRowKey(row.key)) {
      unmatchedLocals.push(row);
    }
  }

  const usedKeys = new Set<string>();
  const consumedLocals = new Set<T>();
  const result: T[] = new Array(next.length);
  let allSameRef = prev.length === next.length;

  // Pass 1: exact matches by messageId or key.
  for (let i = 0; i < next.length; i++) {
    const n = next[i];
    const match = (n.messageId ? byMessageId.get(n.messageId) : undefined) ?? byKey.get(n.key);
    if (match && !usedKeys.has(match.key)) {
      usedKeys.add(match.key);
      const withKey = match.key === n.key ? n : ({ ...n, key: match.key } as T);
      const candidate = preserveLocalImageFallback(match, withKey);
      result[i] = rowsSemanticallyEqual(match, candidate) ? match : candidate;
      if (result[i] !== prev[i]) allSameRef = false;
    }
  }

  // Pass 2: adopt stable local keys for optimistic user / streaming assistant
  // rows that just landed on the server with a new persisted messageId.
  for (let i = 0; i < next.length; i++) {
    if (result[i]) continue;
    const n = next[i];
    let localMatch: T | undefined;
    const nextTrimmed = n.text.trim();
    const nextUploads = n.role === 'user' ? extractRowUploadIds(n) : [];
    const isNearTail = i >= next.length - 4;

    // 2a. Authoritative uploadIds intersection for user rows (any position).
    if (n.role === 'user' && nextUploads.length > 0 && unmatchedLocals.length > 0) {
      for (const cand of unmatchedLocals) {
        if (consumedLocals.has(cand) || usedKeys.has(cand.key) || cand.role !== 'user') continue;
        const candUploads = opts?.localUploadIdsByKey?.get(cand.key) ?? extractRowUploadIds(cand);
        if (hasAnyUploadIdIntersection(candUploads, nextUploads)) {
          localMatch = cand;
          break;
        }
      }
    }

    // 2b. Tail text / assistant-prefix matching.
    if (!localMatch && isNearTail && unmatchedLocals.length > 0) {
      for (const cand of unmatchedLocals) {
        if (consumedLocals.has(cand) || usedKeys.has(cand.key) || cand.role !== n.role) continue;
        const candTrimmed = cand.text.trim();
        const isActiveLiveWhileRunning =
          preserveLiveKey !== null && cand.key === preserveLiveKey && opts?.serverRunning === true;
        if (isActiveLiveWhileRunning) {
          // While the server run is still live, never let an earlier settled
          // assistant row steal the active liveKey unless the streamed prefix
          // genuinely matches.
          const strongPrefixMatch =
            candTrimmed.length >= 16 &&
            nextTrimmed.startsWith(candTrimmed.slice(0, Math.min(32, candTrimmed.length)));
          if (!strongPrefixMatch) continue;
        }
        const exactText = candTrimmed.length > 0 && candTrimmed === nextTrimmed;
        const assistantPrefixMatch =
          n.role === 'assistant' &&
          !isActiveLiveWhileRunning &&
          (candTrimmed.length === 0 ||
            (nextTrimmed.length > 0 &&
              (nextTrimmed.startsWith(candTrimmed.slice(0, Math.min(32, candTrimmed.length))) ||
                candTrimmed.startsWith(nextTrimmed.slice(0, Math.min(32, nextTrimmed.length))))) ||
            (i === next.length - 1 && cand.streaming === true));
        if (exactText || assistantPrefixMatch) {
          localMatch = cand;
          break;
        }
      }
    }

    if (localMatch) {
      consumedLocals.add(localMatch);
      usedKeys.add(localMatch.key);
      const adopted = preserveLocalImageFallback(localMatch, { ...n, key: localMatch.key } as T);
      result[i] = rowsSemanticallyEqual(localMatch, adopted) ? localMatch : adopted;
    } else {
      usedKeys.add(n.key);
      result[i] = n;
    }
    if (result[i] !== prev[i]) allSameRef = false;
  }

  // Pass 3: preserve active live streaming assistant row at tail during
  // mid-turn hydration if its settled row has not landed in `next` yet.
  if (preserveLiveKey && !usedKeys.has(preserveLiveKey)) {
    const liveRow = byKey.get(preserveLiveKey);
    if (liveRow) {
      const settledByMessageId =
        Boolean(liveRow.messageId) && result.some((r) => r.messageId === liveRow.messageId);
      if (!settledByMessageId && (opts?.serverRunning !== false || liveRow.streaming)) {
        result.push(liveRow);
        if (result.length !== prev.length || result[result.length - 1] !== prev[result.length - 1]) {
          allSameRef = false;
        }
      }
    }
  }

  // Pass 4: enforce single `streaming: true` live-row invariant.
  let streamingCount = 0;
  for (const r of result) {
    if (r.streaming) streamingCount += 1;
  }
  if (streamingCount > 1) {
    let keptIdx = preserveLiveKey ? result.findIndex((r) => r.key === preserveLiveKey && r.streaming) : -1;
    if (keptIdx === -1) {
      for (let i = result.length - 1; i >= 0; i--) {
        if (result[i].streaming) {
          keptIdx = i;
          break;
        }
      }
    }
    for (let i = 0; i < result.length; i++) {
      if (result[i].streaming && i !== keptIdx) {
        result[i] = { ...result[i], streaming: false } as T;
        allSameRef = false;
      }
    }
  }

  return allSameRef && result.length === prev.length ? (prev as T[]) : result;
}

const IN_FLIGHT_RUN_START_SKEW_MS = 5_000;

/**
 * Mobile twin of web's `withoutInFlightAssistantRow` (ticket 85be8ea3):
 * while attached to a live streaming coding run, drop any persisted partial
 * assistant row whose `timestamp` is at or after the active run's start so the
 * live replay bubble does not paint the same in-flight turn twice back-to-back.
 * Pure; identity-preserving when nothing is dropped.
 */
export function withoutInFlightAssistantRow<T extends ReconcilableTranscriptRow>(
  rows: readonly T[],
  opts: { liveRunning: boolean; runStartedAt: number | null }
): T[] {
  if (!opts.liveRunning || opts.runStartedAt == null) return rows as T[];
  const cutoff = opts.runStartedAt - IN_FLIGHT_RUN_START_SKEW_MS;
  let changed = false;
  const out: T[] = [];
  for (const r of rows) {
    if (r.role === 'assistant' && !r.streaming && typeof r.timestamp === 'string') {
      const created = Date.parse(r.timestamp);
      if (Number.isFinite(created) && created >= cutoff) {
        changed = true;
        continue;
      }
    }
    out.push(r);
  }
  return changed ? out : (rows as T[]);
}

function taskIdOfPart(p: Record<string, unknown> | undefined): string | undefined {
  if (!p || typeof p !== 'object' || p.type !== 'task') return undefined;
  if (typeof p.taskId === 'string' && p.taskId) return p.taskId;
  const inner = p.task;
  if (inner && typeof inner === 'object' && typeof (inner as { taskId?: unknown }).taskId === 'string') {
    return (inner as { taskId: string }).taskId;
  }
  return undefined;
}

/**
 * Mobile twin of web's `messagesHaveTask` (CodeSessionView.tsx): when an SSE
 * `task` / `task_card` update arrives for a `taskId` that already lives on an
 * earlier persisted row (e.g. a 15 s background continuation digest while the
 * user has moved on to a later turn), update that owning row in place instead
 * of appending a duplicate task trace onto the current live turn.
 */
export function upsertTaskInRows<T extends ReconcilableTranscriptRow>(
  rows: readonly T[],
  taskData: Record<string, unknown>,
  opts?: { skipKey?: string | null }
): { rows: T[]; updated: boolean } {
  const taskId =
    typeof taskData.taskId === 'string' && taskData.taskId
      ? taskData.taskId
      : typeof taskData.id === 'string' && taskData.id
        ? taskData.id
        : '';
  if (!taskId) return { rows: rows as T[], updated: false };

  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row || (opts?.skipKey && row.key === opts.skipKey)) continue;
    const parts = Array.isArray(row.parts) ? row.parts : null;
    if (parts) {
      const partIdx = parts.findIndex((p) => taskIdOfPart(p) === taskId);
      if (partIdx !== -1) {
        const existingPart = parts[partIdx];
        const prevTask =
          existingPart.task && typeof existingPart.task === 'object'
            ? (existingPart.task as Record<string, unknown>)
            : existingPart;
        const mergedTask = { ...prevTask, ...taskData };
        const nextParts = parts.slice();
        nextParts[partIdx] = { ...existingPart, type: 'task', taskId, task: mergedTask };
        const nextRows = rows.slice();
        nextRows[i] = { ...row, parts: nextParts } as T;
        return { rows: nextRows, updated: true };
      }
    }
    const meta = row.metadata;
    if (meta && typeof meta === 'object') {
      const metaTask = meta.task;
      if (
        metaTask &&
        typeof metaTask === 'object' &&
        ((metaTask as { taskId?: unknown }).taskId === taskId ||
          (metaTask as { id?: unknown }).id === taskId)
      ) {
        const mergedTask = { ...(metaTask as Record<string, unknown>), ...taskData };
        const nextRows = rows.slice();
        nextRows[i] = { ...row, metadata: { ...meta, task: mergedTask } } as T;
        return { rows: nextRows, updated: true };
      }
    }
  }
  return { rows: rows as T[], updated: false };
}

/**
 * Compute the exact target `scrollToOffset` value to pin the viewport to the
 * bottom of the transcript. Returns `null` when layout height is not yet
 * measured (`<= 0`) or the transcript fits inside the viewport without scrolling.
 */
export function computeFollowOffset(contentHeight: number, layoutHeight: number): number | null {
  if (!Number.isFinite(contentHeight) || !Number.isFinite(layoutHeight)) return null;
  if (layoutHeight <= 0) return null;
  const maxOffset = contentHeight - layoutHeight;
  if (maxOffset <= 1) return null;
  return maxOffset;
}

/**
 * Master gate for auto-following transcript content growth. Never follows
 * while backgrounded, while the user's finger is dragging the list, while
 * prepending earlier history pages, or after the user scrolled up to read.
 */
export function shouldFollowContentGrowth(
  pin: TranscriptPinState,
  opts: {
    appActive: boolean;
    userDragging: boolean;
    loadingEarlier: boolean;
  }
): boolean {
  if (!opts.appActive) return false;
  if (opts.userDragging) return false;
  if (opts.loadingEarlier) return false;
  return followsContentGrowth(pin);
}

/**
 * Only enable iOS `maintainVisibleContentPosition` while actively prepending
 * earlier history pages. Keeping it permanently enabled during streaming
 * fights bottom-follow on iOS `RCTScrollView`, causing violent multi-frame
 * scroll oscillation.
 */
export function shouldEnableMaintainVisibleContentPosition(opts: {
  loadingEarlier: boolean;
  hasMoreMessages: boolean;
}): boolean {
  return opts.hasMoreMessages && opts.loadingEarlier;
}
