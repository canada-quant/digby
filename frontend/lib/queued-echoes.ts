/**
 * partitionQueuedEchoes (ticket 08d31b1a) — split a transcript into the
 * persisted history and the locally-echoed messages still queued behind a
 * live run (optimistic steer bubbles `steer-*`, plain busy-queue echoes
 * `tmp-*` — their ids are tracked in the view's pendingSteerIds set).
 *
 * Why: the echo is appended at the END of the messages array at send time
 * (its true chronological position — PR #328 / ticket 3d6a8cb2 keeps that
 * array as the record), but the LIVE run block renders AFTER the whole
 * array. In a coding session the live block grows thousands of pixels tall
 * (streamed tool cards, thoughts), so an echo rendered at its array slot
 * lands at the live block's TOP edge — the user, pinned to the live tail,
 * never sees it and later finds the bubble "very high up". The view
 * partitions instead: history renders in the list, the live block follows,
 * and the queued echoes render IN-FLOW at the bottom (before the composer)
 * where the user's attention actually is. On run complete the pending set
 * clears and the server-persisted steer row takes its true chronological
 * slot via reloadSession — the echo ids (`steer-*` / `tmp-*`) never collide
 * with server ids, so the handoff is seamless.
 *
 * Pure + total: the inputs are not mutated; both output arrays preserve
 * their source relative order.
 */
export function partitionQueuedEchoes<T extends { id: string }>(
  messages: T[],
  pendingIds: ReadonlySet<string>,
): { history: T[]; queuedEchoes: T[] } {
  const history: T[] = [];
  const queuedEchoes: T[] = [];
  for (const m of messages) {
    (pendingIds.has(m.id) ? queuedEchoes : history).push(m);
  }
  return { history, queuedEchoes };
}

/**
 * reconcileQueuedEchoes (owner report 2026-09-16, "I don't visually see my
 * queued messages in coding sessions like I used to") — merge a freshly
 * fetched transcript page into the loaded transcript WITHOUT losing the
 * queued bubbles.
 *
 * The old merge dropped every local echo (`steer-*` / `tmp-*`) on ANY reload,
 * and a coding session reloads mid-run on every re-attach (tab switch, network
 * blip, deploy flip). The server persists a steer eagerly as a user row, so
 * after the reload that row sat in `history` at its chronological slot —
 * ABOVE the live block, thousands of pixels from the pinned viewport — while
 * the pending set still held a `steer-*` id that no longer matched any row.
 * Net effect: the queued bubble vanished the moment the view re-attached.
 *
 * Here a pending echo is RECONCILED with its server twin (same role 'user',
 * same trimmed text, created within `windowMs`): the echo row is replaced by
 * the server row and the caller re-keys the pending set through `idMap`, so
 * the server row keeps rendering in the queued slot until the run ends. A
 * pending echo with no twin yet (the persist has not landed) is KEPT. Local
 * echoes that are not pending are dropped as before; server rows always win
 * on id.
 *
 * Window (owner report 2026-09-18, "when I send a message and it queues it
 * disappears … then later reappears"): a CODING steer is persisted eagerly, so
 * its twin sits within seconds of the echo — the symmetric `windowMs` fits.
 * A PLAIN busy-queue message is persisted only when the drain RUNS it — the
 * twin's createdAt is the drain time, minutes or hours after the send. Plain
 * callers pass an asymmetric window (`windowBeforeMs` small, `windowAfterMs`
 * Infinity): a twin may be arbitrarily NEWER than the echo, never older — so
 * an old row with the same text ("ok") can't be claimed as the twin.
 *
 * Pure + total; output sorted by createdAt then id (the previous merge order).
 */
export interface EchoAttachment {
  filename?: string;
  type?: string;
  uploadId?: string;
  fileId?: string;
  mimeType?: string;
  localPreview?: string;
}

export interface EchoRow {
  id: string;
  role?: string;
  content?: string;
  createdAt?: string;
  plainMeta?: { attachments?: EchoAttachment[] };
}

function uploadIdsOf(row: EchoRow): Set<string> {
  const out = new Set<string>();
  const atts = row.plainMeta?.attachments;
  if (!Array.isArray(atts)) return out;
  for (const a of atts) {
    if (typeof a?.uploadId === 'string' && a.uploadId) out.add(a.uploadId);
  }
  return out;
}

function shareUploadId(a: EchoRow, b: EchoRow): boolean {
  const sa = uploadIdsOf(a);
  if (!sa.size) return false;
  const sb = uploadIdsOf(b);
  for (const id of sa) if (sb.has(id)) return true;
  return false;
}

/**
 * Carry client-only `localPreview` blob URLs from a superseded optimistic echo
 * (or prior same-id row) onto its matched server row so `AuthedFileImage` can
 * keep painting the blob thumbnail continuously while the durable `fileId`
 * fetches (zero loading-box flash on persist / reload — Wave 9C Bug 5.3).
 * Pure: returns `serverRow` by reference when nothing needs to be carried.
 */
function carryLocalPreviews<T extends EchoRow>(echo: T, serverRow: T): T {
  const echoAtts = echo.plainMeta?.attachments;
  if (!Array.isArray(echoAtts) || !echoAtts.length) return serverRow;
  const echoWithPreview = echoAtts.filter((a) => typeof a?.localPreview === 'string' && a.localPreview.length > 0);
  if (!echoWithPreview.length) return serverRow;
  const srvAtts = serverRow.plainMeta?.attachments;
  if (!Array.isArray(srvAtts) || !srvAtts.length) {
    return {
      ...serverRow,
      plainMeta: { ...(serverRow.plainMeta ?? {}), attachments: echoAtts },
    };
  }
  let changed = false;
  const merged = srvAtts.map((sa, idx) => {
    if (sa.localPreview) return sa;
    const match = (sa.uploadId ? echoWithPreview.find((ea) => ea.uploadId === sa.uploadId) : undefined)
      ?? echoWithPreview.find((ea) => ea.filename && ea.filename === sa.filename)
      ?? (echoAtts[idx]?.localPreview ? echoAtts[idx] : undefined);
    if (!match?.localPreview) return sa;
    changed = true;
    return { ...sa, localPreview: match.localPreview };
  });
  if (!changed) return serverRow;
  return {
    ...serverRow,
    plainMeta: { ...(serverRow.plainMeta ?? {}), attachments: merged },
  };
}

export function reconcileQueuedEchoes<T extends EchoRow>(
  prev: T[],
  page: T[],
  pendingIds: ReadonlySet<string>,
  opts: { isLocalEcho: (id: string) => boolean; windowMs?: number; windowBeforeMs?: number; windowAfterMs?: number; dropPrevAbsent?: (id: string) => boolean },
): { messages: T[]; idMap: Map<string, string> } {
  const windowMs = opts.windowMs ?? 10 * 60_000;
  const beforeMs = opts.windowBeforeMs ?? windowMs; // twin may be this much OLDER than the echo
  const afterMs = opts.windowAfterMs ?? windowMs;   // twin may be this much NEWER than the echo
  const byId = new Map<string, T>();
  const idMap = new Map<string, string>();
  const claimed = new Set<string>();
  const norm = (s: unknown) => String(s ?? '').trim();
  const ms = (s: unknown) => { const t = new Date(String(s ?? '')).getTime(); return Number.isFinite(t) ? t : NaN; };
  for (const m of page) byId.set(m.id, m);
  for (const m of prev) {
    // Server-listed rows (ticket c0b2b0c8 — the plain GET now returns
    // `pendingMessages`, mapped as `pending-<rowId>` rows): the server list
    // is the source of truth for queue state, so a prev pending row ABSENT
    // from the fresh page has been drained (persisted as a real row in the
    // page) — keeping it would render a duplicate beside that real row.
    if (opts.dropPrevAbsent?.(m.id) && !byId.has(m.id)) continue;
    if (!opts.isLocalEcho(m.id)) {
      // `byId` was seeded from `page` above, so `freshPageRow` is the fresh
      // server row while `m` is the prior `prev` row that may still hold a
      // client-only `localPreview` blob URL.
      const freshPageRow = byId.get(m.id);
      if (!freshPageRow) {
        byId.set(m.id, m);
      } else {
        const enriched = carryLocalPreviews(m, freshPageRow);
        if (enriched !== freshPageRow) byId.set(m.id, enriched);
      }
      continue;
    }
    if (!pendingIds.has(m.id)) continue; // stale local echo — the server copy is the record
    const t0 = ms(m.createdAt);
    const twin = page.find((p) => !claimed.has(p.id) && !opts.isLocalEcho(p.id) && (p.role ?? 'user') === 'user'
      && (
        shareUploadId(m, p)
        || (norm(p.content) === norm(m.content) && norm(m.content) !== '')
      )
      && (!Number.isFinite(t0) || !Number.isFinite(ms(p.createdAt))
        || (ms(p.createdAt) >= t0 - beforeMs && ms(p.createdAt) <= t0 + afterMs)));
    if (twin) {
      claimed.add(twin.id);
      idMap.set(m.id, twin.id);
      const enriched = carryLocalPreviews(m, twin);
      if (enriched !== twin) byId.set(twin.id, enriched);
      continue;
    }
    byId.set(m.id, m); // persist not landed yet — keep the bubble
  }
  const messages = Array.from(byId.values()).sort((a, b) => {
    const ca = String(a.createdAt ?? ''), cb = String(b.createdAt ?? '');
    return ca < cb ? -1 : ca > cb ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return { messages, idMap };
}

/**
 * The PLAIN busy-queue echo id family — `send()` mints `tmp-<epochMs>` for the
 * optimistic bubble of a message handed to the server's pending queue.
 * Deliberately narrow: `steer-*` (coding steers, persisted eagerly) and the
 * provision / guest queue ids never reach the server queue this reconciles
 * against, so they must not be matched here.
 */
export function isPlainQueueEchoId(id: string | null | undefined): boolean {
  return typeof id === 'string' && /^tmp-\d+$/.test(id);
}

/**
 * Identify acked plain queue echoes (`tmp-*` ids whose server pending row id
 * was recorded in `echoToPending`) that became orphans after the chat went
 * idle with an empty server queue (`!running && pendingCount === 0`) — e.g.
 * the user cancelled the queued item from another tab or device (Wave 9C Bug 3.3).
 * Pure: inputs are never mutated.
 */
export function findOrphanedAckedEchoIds<T extends { id: string }>(
  messages: readonly T[],
  echoToPending: ReadonlyMap<string, string>,
  opts: { running: boolean; pendingCount: number },
): Set<string> {
  const orphans = new Set<string>();
  if (opts.running || opts.pendingCount > 0 || echoToPending.size === 0) return orphans;
  for (const m of messages) {
    if (isPlainQueueEchoId(m.id) && echoToPending.has(m.id)) {
      orphans.add(m.id);
    }
  }
  return orphans;
}

/**
 * reconcilePendingEchoes ("Send now" shows the message TWICE — owner report
 * 2026-11-05, ticket 81b229e1).
 *
 * The plain-chat Send now path queues the message, PROMOTES it, then STOPS the
 * live run. Stopping triggers `reloadPlain` while the promoted row is still
 * sitting in `pending_chat_messages` (nothing has drained it yet), so the same
 * text arrives twice over different render paths:
 *   - the optimistic `tmp-*` echo the composer appended at send time, still in
 *     `pendingSteerIds` (the run has not persisted anything to reconcile it
 *     with), and
 *   - that same message as the server-listed `pending-<rowId>` row.
 * `reconcileQueuedEchoes` cannot merge them: its twin search only looks at the
 * PERSISTED page, and a queue entry is not persisted until it drains. The
 * id-only append therefore keeps both, and the queued part renders two
 * identical bubbles — the bug the owner screenshotted.
 *
 * The server's queue row is the record (it is what will actually run), so the
 * local echo is DROPPED in favour of it, and `idMap` maps the echo id onto the
 * row id for callers that track the pending set.
 *
 * IDENTITY FIRST (adversarial review, blocking #2). A clock heuristic alone is
 * unsound here because `promoteQueuedUserMessage` REWRITES the very row this
 * matches (backend …/chat-agent/queue-controls.ts):
 *     const desired = new Date(order[myFirst].createdAt.getTime() - ORDER_EPSILON_MS);
 *     await prisma.pendingChatMessage.update({ … data: { createdAt: target } });
 * i.e. promoting re-stamps the row to just before the caller's OLDEST queued
 * message — so its createdAt can jump arbitrarily BACK in time relative to the
 * echo, and any fixed window either misses the real pair or starts claiming
 * unrelated same-text rows.
 *
 * The send path knows the pairing EXACTLY (`onQueued` carries the row id next
 * to the `tmp-<epochMs>` echo it belongs to), so `echoToPending` is passed in
 * and wins outright. That is the authoritative path and it is immune to the
 * re-stamp.
 *
 * The clock path is only a FALLBACK for a reattach that has lost the pairing,
 * and it is deliberately tight and symmetric: when we cannot prove identity we
 * would rather MISS (the duplicate stays visible for one more render, failing
 * safe) than claim an unrelated row that happens to hold the same text.
 *
 * Matching also requires the same user role and the same non-empty trimmed
 * content, and each row is claimed at most ONCE, so two consecutive identical
 * sends map onto two distinct rows in order.
 *
 * Pure + total: inputs are not mutated; order is preserved.
 */
export function reconcilePendingEchoes<T extends EchoRow>(
  messages: T[],
  pendingRows: T[],
  opts?: {
    isQueueEcho?: (id: string) => boolean;
    /** Exact echo→row pairing recorded at send time (authoritative). */
    echoToPending?: ReadonlyMap<string, string>;
    windowMs?: number;
  },
): { messages: T[]; idMap: Map<string, string>; pendingRows: T[] } {
  const isQueueEcho = opts?.isQueueEcho ?? isPlainQueueEchoId;
  const windowMs = opts?.windowMs ?? 2 * 60_000;
  const norm = (s: unknown) => String(s ?? '').trim();
  const ms = (s: unknown) => { const t = new Date(String(s ?? '')).getTime(); return Number.isFinite(t) ? t : NaN; };
  const byId = new Map<string, T>(pendingRows.map((p) => [p.id, p]));
  const idMap = new Map<string, string>();
  const claimed = new Set<string>();
  const out: T[] = [];
  for (const m of messages) {
    if (!isQueueEcho(m.id)) { out.push(m); continue; }
    // 1. The exact pairing the send recorded — normalize `pending-` prefix so
    //    raw DB pendingIds stored in plainEchoToPendingRef match `pending-<id>`
    //    rows from GET /chats/:id (no guessing, no clock).
    const known = opts?.echoToPending?.get(m.id);
    const resolvedKnown = known
      ? (byId.has(known)
          ? known
          : (!known.startsWith('pending-') && byId.has(`pending-${known}`)
              ? `pending-${known}`
              : (known.startsWith('pending-') && byId.has(known.slice(8))
                  ? known.slice(8)
                  : null)))
      : null;
    if (resolvedKnown && !claimed.has(resolvedKnown)) {
      claimed.add(resolvedKnown);
      idMap.set(m.id, resolvedKnown);
      const target = byId.get(resolvedKnown);
      if (target) byId.set(resolvedKnown, carryLocalPreviews(m, target));
      continue;
    }
    // 2. Fallback: same role + uploadId intersection OR identical non-empty
    //    text close in time.
    const t0 = ms(m.createdAt);
    const twin = pendingRows.find((p) => {
      if (claimed.has(p.id)) return false;
      if (isQueueEcho(p.id)) return false;
      if ((p.role ?? 'user') !== 'user' || (m.role ?? 'user') !== 'user') return false;
      if (shareUploadId(m, p)) return true;
      if (norm(p.content) !== norm(m.content) || norm(m.content) === '') return false;
      const t1 = ms(p.createdAt);
      // An unparseable timestamp cannot be placed in time — refuse the match
      // rather than letting content alone claim a row of any age.
      if (!Number.isFinite(t0) || !Number.isFinite(t1)) return false;
      return Math.abs(t1 - t0) <= windowMs;
    });
    if (twin) {
      claimed.add(twin.id);
      idMap.set(m.id, twin.id);
      const current = byId.get(twin.id) ?? twin;
      byId.set(twin.id, carryLocalPreviews(m, current));
      continue; // server row renders instead
    }
    out.push(m);
  }
  const mergedPending = pendingRows.map((p) => byId.get(p.id) ?? p);
  return { messages: out, idMap, pendingRows: mergedPending };
}
