/**
 * Is this user an ADMIN of the instance? — for prompt builders that have a
 * user id but no request (chat-context, the coding loop). The ADMIN role is
 * the only standing authority (view-mode.ts isAdminViewer); this is the same
 * rule keyed by id, cached 60 s in-process so a chat turn costs at most one
 * one-column read a minute.
 *
 * FAILS CLOSED: any read failure answers false — a non-admin is told nothing
 * about models (chat-agent/disclosure-rule.ts), so "unknown" must mean "not
 * an admin", never the reverse.
 */
import prisma from '../../../config/database';

const TTL_MS = 60_000;
const MAX_ENTRIES = 5_000;
const cache = new Map<string, { admin: boolean; at: number }>();

export async function isAdminUserCached(userId: string | null | undefined, now: number = Date.now()): Promise<boolean> {
  if (!userId) return false;
  const hit = cache.get(userId);
  if (hit && now - hit.at < TTL_MS) return hit.admin;
  let admin = false;
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    admin = String(user?.role ?? '').toUpperCase() === 'ADMIN';
  } catch {
    return false; // never cached: the next turn reads again
  }
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(userId, { admin, at: now });
  return admin;
}

/** Test seam. */
export function __resetAdminCacheForTests(): void {
  cache.clear();
}
