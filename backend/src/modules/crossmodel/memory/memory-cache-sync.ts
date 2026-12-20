/**
 * Cross-instance memory cache invalidation and debounced-turn persistence bus.
 *
 * Pure leaf module (zero config/env/redis/database imports) so every memory
 * module and keyless unit test can import it safely. `config/redis.ts`
 * registers the live Redis publisher, Pub/Sub subscriber (`digby:mem:invalidate`),
 * and Redis-backed `DebouncedTurnStore` when running against an external Redis.
 *
 * Semantics:
 *   - All local caches remain synchronous on read/write (zero per-read Redis
 *     latency).
 *   - On mutation/invalidation, the mutating instance clears its local Map
 *     synchronously and publishes a small JSON invalidation message stamped with
 *     `LOCAL_ORIGIN_ID`; peer instances receive it and evict their local entries
 *     immediately (ignoring their own echoes).
 *   - Fail-open: when Redis is offline or in single-process memory mode,
 *     broadcasts are silent no-ops and `DebouncedTurnStore` falls back to the
 *     in-process Map.
 */

import { randomUUID } from 'node:crypto';

export const MEMORY_CACHE_INVALIDATE_CHANNEL = 'digby:mem:invalidate';

export type MemoryCacheKind =
  | 'toc'
  | 'commitments'
  | 'bridge_user'
  | 'bridge_project'
  | 'style'
  | 'learnings'
  | 'kg_top';

export interface DebouncedTurnEntry {
  user: string;
  assistant: string;
}

export interface DebouncedTurnStore {
  push(
    chatId: string,
    entry: DebouncedTurnEntry,
    opts: { userId?: string | null; maxEntries: number; ttlSec: number },
  ): Promise<void>;
  drain(chatId: string): Promise<DebouncedTurnEntry[]>;
  clearForUser(userId: string): Promise<number>;
}

type InvalidationListener = (scopeKey: string) => void;
type PublisherFn = (channel: string, payload: string) => Promise<void>;

const LOCAL_ORIGIN_ID = randomUUID();
const listeners = new Map<MemoryCacheKind, Set<InvalidationListener>>();
let publisher: PublisherFn | null = null;
let debouncedTurnStore: DebouncedTurnStore | null = null;

export function registerMemoryCacheInvalidationListener(
  kind: MemoryCacheKind,
  listener: InvalidationListener,
): () => void {
  let set = listeners.get(kind);
  if (!set) {
    set = new Set();
    listeners.set(kind, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

export function registerMemoryCachePublisher(fn: PublisherFn | null): void {
  publisher = fn;
}

export function broadcastMemoryCacheInvalidation(kind: MemoryCacheKind, scopeKey: string): void {
  if (!scopeKey || !publisher) return;
  const payload = JSON.stringify({ o: LOCAL_ORIGIN_ID, k: kind, s: scopeKey });
  try {
    void publisher(MEMORY_CACHE_INVALIDATE_CHANNEL, payload).catch(() => undefined);
  } catch {
    /* fail-open */
  }
}

export function handleRemoteMemoryCacheInvalidation(rawPayload: string): boolean {
  if (!rawPayload) return false;
  try {
    const parsed = JSON.parse(rawPayload) as { o?: unknown; k?: unknown; s?: unknown };
    if (!parsed || typeof parsed !== 'object') return false;
    if (parsed.o === LOCAL_ORIGIN_ID) return false;
    const kind = parsed.k as MemoryCacheKind;
    const scopeKey = typeof parsed.s === 'string' ? parsed.s : '';
    if (!kind || !scopeKey) return false;
    const set = listeners.get(kind);
    if (!set || set.size === 0) return false;
    for (const fn of set) {
      try {
        fn(scopeKey);
      } catch {
        /* listener errors never break sibling listeners */
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function registerDebouncedTurnStore(store: DebouncedTurnStore | null): void {
  debouncedTurnStore = store;
}

export function getDebouncedTurnStore(): DebouncedTurnStore | null {
  return debouncedTurnStore;
}

export function __getLocalOriginIdForTests(): string {
  return LOCAL_ORIGIN_ID;
}

export function __resetMemoryCacheSyncForTests(): void {
  publisher = null;
  debouncedTurnStore = null;
}
