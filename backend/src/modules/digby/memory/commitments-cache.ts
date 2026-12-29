/**
 * Pure leaf cache for the owner's active "Waiting on you" commitments block
 * (shared between `unified-context-bridge.ts` and `task-board.service.ts` with
 * zero logger/env imports so keyless unit tests stay lightweight).
 */

import {
  broadcastMemoryCacheInvalidation,
  registerMemoryCacheInvalidationListener,
} from './memory-cache-sync';

const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 500;
const userCommitmentsCache = new Map<string, { at: number; block: string }>();

registerMemoryCacheInvalidationListener('commitments', (userId) => {
  userCommitmentsCache.delete(userId);
});

export function getCachedCommitmentsBlock(userId: string, now = Date.now()): string | undefined {
  const entry = userCommitmentsCache.get(userId);
  if (!entry || now - entry.at >= CACHE_TTL_MS) return undefined;
  return entry.block;
}

export function setCachedCommitmentsBlock(userId: string, block: string, now = Date.now()): void {
  if (userCommitmentsCache.has(userId)) userCommitmentsCache.delete(userId);
  userCommitmentsCache.set(userId, { at: now, block });
  while (userCommitmentsCache.size > CACHE_MAX_ENTRIES) {
    const oldest = userCommitmentsCache.keys().next().value;
    if (oldest === undefined) break;
    userCommitmentsCache.delete(oldest);
  }
}

export function invalidateCommitmentsCacheForUser(userId: string): void {
  if (!userId) return;
  userCommitmentsCache.delete(userId);
  broadcastMemoryCacheInvalidation('commitments', userId);
}

export function clearCommitmentsCache(): void {
  userCommitmentsCache.clear();
}
