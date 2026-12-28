/**
 * Per-conversation attachment bucket helpers (Wave 9C — Bug 4.1).
 *
 * Replaces global composer attachment state (`attachments`,
 * `attachmentRejections`, `attachBusy`) with buckets keyed by conversation
 * identity (`chatId ?? '__new__'`, or `guest:<guestSessionId>` for named guest
 * threads). Switching from Chat A to Chat B while an upload is in flight or
 * staged keeps Chat A's chips, rejections, and busy lock strictly isolated to
 * Chat A's bucket; creating a new chat from Home migrates `'__new__'` into the
 * newly-minted chat id atomically.
 *
 * Pure + total: never mutates input records or arrays.
 */

export const NEW_CHAT_ATTACHMENT_KEY = '__new__';

export function attachmentBucketKey(
  chatId: string | null | undefined,
  guestSessionId?: string | null,
): string {
  if (typeof chatId === 'string' && chatId.length > 0) return chatId;
  if (typeof guestSessionId === 'string' && guestSessionId.length > 0) {
    return `guest:${guestSessionId}`;
  }
  return NEW_CHAT_ATTACHMENT_KEY;
}

export function updateBucketRecord<T>(
  record: Record<string, T[]>,
  key: string,
  updater: T[] | ((prev: T[]) => T[]),
): Record<string, T[]> {
  const prevList = record[key] ?? [];
  const nextList = typeof updater === 'function' ? updater(prevList) : updater;
  if (nextList === prevList && (nextList.length > 0 || !(key in record))) {
    return record;
  }
  if (nextList.length === 0) {
    if (!(key in record)) return record;
    const copy = { ...record };
    delete copy[key];
    return copy;
  }
  return { ...record, [key]: nextList };
}

export function migrateBucketRecord<T>(
  record: Record<string, T[]>,
  fromKey: string,
  toKey: string,
): Record<string, T[]> {
  if (!fromKey || !toKey || fromKey === toKey) return record;
  const staged = record[fromKey];
  if (!staged || staged.length === 0) return record;
  const existing = record[toKey] ?? [];
  const copy = { ...record };
  delete copy[fromKey];
  copy[toKey] = existing.length ? [...staged, ...existing] : staged;
  return copy;
}

export function dropBucketRecord<T>(
  record: Record<string, T[]>,
  key: string,
): Record<string, T[]> {
  if (!(key in record)) return record;
  const copy = { ...record };
  delete copy[key];
  return copy;
}

export function mergeRestoredAttachments<T extends { uploadId: string }>(
  prev: T[],
  restored: readonly T[],
): T[] {
  if (!restored.length) return prev;
  const seen = new Set(prev.map((a) => a.uploadId));
  const back = restored.filter((a) => !seen.has(a.uploadId));
  return back.length ? [...back, ...prev] : prev;
}
