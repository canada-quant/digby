/**
 * Bounded 30 s TTL in-memory cache + in-flight coalescer for `user.isChild`.
 *
 * Ticket 86e91b5e (Wave 7 TTFT): run-start tool-offer checks across
 * `code-interpreter.ts`, `skills/run-skills.ts`, `notes/note-tools.ts`, and
 * `work-sync/work-files-tool.ts` each queried `prisma.user.findUnique({ select:
 * { isChild: true } })` independently. Coalescing concurrent reads + caching
 * successful lookups for 30 s collapses 4 sequential DB reads into 1 on a cold
 * turn and 0 on warm turns, while keeping every caller's fail-closed error
 * posture (`null` on DB failure — errors are never cached).
 *
 * Zero top-level dependencies (caller passes `prisma`) so this leaf never pulls
 * config/env/DB initialization into pure unit tests. Under `JEST_WORKER_ID`,
 * caching is bypassed by default so existing unit tests mocking different
 * `isChild` outcomes across tests never cross-contaminate; tests that exercise
 * the cache directly pass `{ enableCacheInJest: true }`.
 */

export const USER_IS_CHILD_CACHE_TTL_MS = 30_000;
const USER_IS_CHILD_CACHE_MAX_ENTRIES = 2_048;

interface CachedChildFlag {
  isChild: boolean;
  expiresAt: number;
}

interface PrismaUserChildLookup {
  user: {
    findUnique: (args: {
      where: { id: string };
      select: { isChild: true };
    }) => Promise<{ isChild?: boolean | null } | null>;
  };
}

export interface UserChildCacheOpts {
  /** Explicit clock for deterministic unit tests (defaults to `Date.now()`). */
  now?: number;
  /** Opt in to cache + in-flight coalescing under `JEST_WORKER_ID`. */
  enableCacheInJest?: boolean;
}

const childFlagCache = new Map<string, CachedChildFlag>();
const inFlightLookups = new Map<string, Promise<boolean | null>>();

function shouldUseCache(opts?: UserChildCacheOpts): boolean {
  if (opts?.enableCacheInJest === true) return true;
  return !process.env.JEST_WORKER_ID;
}

function writeCacheEntry(userId: string, isChild: boolean, now: number): void {
  if (childFlagCache.has(userId)) {
    childFlagCache.delete(userId);
  } else if (childFlagCache.size >= USER_IS_CHILD_CACHE_MAX_ENTRIES) {
    const oldest = childFlagCache.keys().next().value;
    if (oldest !== undefined) childFlagCache.delete(oldest);
  }
  childFlagCache.set(userId, { isChild, expiresAt: now + USER_IS_CHILD_CACHE_TTL_MS });
}

/**
 * Peek a fresh cached `isChild` verdict without issuing a DB query.
 * Returns `boolean` on a live cache hit, or `undefined` on miss / Jest bypass.
 */
export function peekUserIsChildCached(
  userId: string,
  opts?: UserChildCacheOpts,
): boolean | undefined {
  if (!userId || !shouldUseCache(opts)) return undefined;
  const now = opts?.now ?? Date.now();
  const entry = childFlagCache.get(userId);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    childFlagCache.delete(userId);
    return undefined;
  }
  // Refresh LRU recency on hit
  childFlagCache.delete(userId);
  childFlagCache.set(userId, entry);
  return entry.isChild;
}

/**
 * Seed the `isChild` cache from an existing richer `user.findUnique` query
 * (e.g. `userSkillIndexForRun` which already selects `isChild` alongside user skills).
 */
export function seedUserIsChildCache(
  userId: string,
  isChild: boolean,
  opts?: UserChildCacheOpts,
): void {
  if (!userId || !shouldUseCache(opts)) return;
  writeCacheEntry(userId, isChild === true, opts?.now ?? Date.now());
}

/**
 * Look up `user.isChild` with bounded 30 s caching + in-flight coalescing.
 * Returns `true` for a Digby Kids account, `false` for an adult/missing row,
 * or `null` when the DB lookup threw (fail-closed; failures are never cached).
 */
export async function getUserIsChildCached(
  userId: string,
  prismaClient: PrismaUserChildLookup,
  opts?: UserChildCacheOpts,
): Promise<boolean | null> {
  const id = typeof userId === 'string' ? userId.trim() : '';
  if (!id) return null;

  const useCache = shouldUseCache(opts);
  if (useCache) {
    const cached = peekUserIsChildCached(id, opts);
    if (cached !== undefined) return cached;
    const inflight = inFlightLookups.get(id);
    if (inflight) return inflight;
  }

  const run = (async (): Promise<boolean | null> => {
    try {
      const row = await prismaClient.user.findUnique({
        where: { id },
        select: { isChild: true },
      });
      const verdict = row?.isChild === true;
      if (useCache) {
        writeCacheEntry(id, verdict, opts?.now ?? Date.now());
      }
      return verdict;
    } catch {
      return null;
    }
  })();

  if (!useCache) return run;

  inFlightLookups.set(id, run);
  try {
    return await run;
  } finally {
    if (inFlightLookups.get(id) === run) {
      inFlightLookups.delete(id);
    }
  }
}

/** Test & admin invalidation seam. */
export function clearUserIsChildCache(): void {
  childFlagCache.clear();
  inFlightLookups.clear();
}
