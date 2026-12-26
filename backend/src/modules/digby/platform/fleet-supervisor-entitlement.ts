/**
 * Fleet Supervisor entitlement gate.
 *
 * The Fleet Supervisor seat is the account-owner / admin seat: a chat with full
 * consequential-tool autonomy, an owner-scope wildcard hook over every chat the
 * account owns, and a recurring sweep schedule. Ordinary user accounts never
 * receive one.
 *
 * Authority delegates directly to the canonical `isAdminViewer` predicate
 * (`view/view-mode.ts`). The Prisma client is resolved lazily so unit tests can
 * mock `config/database` before import.
 */

import { isAdminViewer } from '../view/view-mode';

async function db(): Promise<any> {
  const mod = await import('../../../config/database');
  return (mod as any).default ?? mod;
}

/**
 * Returns true iff the user row is entitled to the Fleet Supervisor seat.
 * Fails closed on null/undefined/unreadable rows.
 */
export function userRowIsEntitled(user: { role?: string | null; email?: string | null } | null | undefined): boolean {
  return isAdminViewer(user);
}

/**
 * Resolve Fleet Supervisor entitlement for a userId. Fails closed on errors,
 * missing rows, or child accounts.
 */
export async function isFleetSupervisorEntitledUser(userId: string): Promise<boolean> {
  if (!userId) return false;
  try {
    const prisma = await db();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, email: true, isChild: true },
    });
    if (user?.isChild) return false;
    return userRowIsEntitled(user);
  } catch {
    return false;
  }
}

/** Memoization TTL for batch entitlement checks. */
export const ENTITLEMENT_CACHE_TTL_MS = 60_000;
/** Hard upper bound on memoized userIds to prevent unbounded heap growth on multi-tenant instances. */
export const ENTITLEMENT_CACHE_MAX_ENTRIES = 2048;

const cache = new Map<string, { at: number; entitled: boolean }>();

/** Test hook: clear the in-process memo. */
export function clearEntitlementCache(): void {
  cache.clear();
}

/** Test hook: inspect current memo size. */
export function getEntitlementCacheSize(): number {
  return cache.size;
}

/**
 * Memoized entitlement read (one users lookup per TTL window per user, LRU-bounded).
 */
export async function isFleetSupervisorEntitledUserCached(userId: string): Promise<boolean> {
  if (!userId) return false;
  const hit = cache.get(userId);
  const now = Date.now();
  if (hit) {
    if (now - hit.at < ENTITLEMENT_CACHE_TTL_MS) {
      // Promote to most-recently-used.
      cache.delete(userId);
      cache.set(userId, hit);
      return hit.entitled;
    }
    cache.delete(userId);
  }
  const entitled = await isFleetSupervisorEntitledUser(userId);
  cache.delete(userId);
  cache.set(userId, { at: now, entitled });
  while (cache.size > ENTITLEMENT_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  return entitled;
}
