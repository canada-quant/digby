/**
 * In-memory handoff for incoming native share payloads (e.g. Android ACTION_SEND)
 * between RootLayout's native intent listener and `app/share.tsx`.
 */

import type { NormalizedSharePayload } from './share-intake';

let pendingShare: NormalizedSharePayload | null = null;

export function setPendingSharePayload(payload: NormalizedSharePayload | null): void {
  pendingShare = payload;
}

export function takePendingSharePayload(): NormalizedSharePayload | null {
  const value = pendingShare;
  pendingShare = null;
  return value;
}

export function peekPendingSharePayload(): NormalizedSharePayload | null {
  return pendingShare;
}
