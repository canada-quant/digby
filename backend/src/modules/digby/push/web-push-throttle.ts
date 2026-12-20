/**
 * Browser push THROTTLE (AGT-1 port, 2026-11-20) — the server-side rail that
 * keeps a lane from spamming a person's browser.
 *
 * The public cut relied on the notification `tag` + RFC 8030 `Topic` alone (a
 * newer card for the same chat + kind replaces the older one). That bounds
 * what is DISPLAYED, not what is SENT: production has supervisors and lanes
 * that stage confirmations / ask questions in bursts, and every send is an
 * outbound request to a third-party relay plus a possible re-alert. Three
 * deterministic gates, checked in this order, only for a user that has at
 * least one opted-in browser (the no-subscription path never reaches here):
 *
 *   1. DEDUPE — one push per (user, kind, chat) per DEDUPE window. A lane that
 *      re-stages / re-asks in the same chat inside the window costs nothing.
 *   2. PER-CHAT CAP — at most WEB_PUSH_MAX_PER_CHAT_PER_HOUR per (user, chat):
 *      one noisy lane cannot burn the person's whole budget.
 *   3. PER-USER CAP — at most WEB_PUSH_MAX_PER_USER_PER_HOUR across every chat.
 *
 * The 'test' kind (the settings button) bypasses all three — the route spaces
 * it on its own (one per 10 s).
 *
 * Counters live in Redis when it answers (shared by the web colours and the
 * worker, which both fire triggers) and fall back to a bounded per-process map
 * when it does not — a throttle that cannot reach its store still throttles.
 *
 * Pure leaf: no imports; the Redis client is injected by web-push.service.ts.
 */

export type ThrottleVerdict = 'ok' | 'duplicate' | 'capped_chat' | 'capped_user';

export interface ThrottleStore {
  /** SET NX EX — true when THIS caller claimed the key (it did not exist). */
  claim(key: string, ttlSec: number): Promise<boolean>;
  /** INCR, with the TTL set when the key is new — returns the new count. */
  incr(key: string, ttlSec: number): Promise<number>;
}

/** Same chat + kind inside this many seconds ⇒ one push. */
export const WEB_PUSH_DEDUPE_SEC: Readonly<Record<string, number>> = {
  question: 120,
  approval: 120,
  run_finished: 60,
};
export const WEB_PUSH_MAX_PER_CHAT_PER_HOUR = 6;
export const WEB_PUSH_MAX_PER_USER_PER_HOUR = 30;
const HOUR_SEC = 3600;

/** A bounded in-process store (the fallback, and the store unit tests use). */
export function createMemoryThrottleStore(maxEntries = 5000, now: () => number = Date.now): ThrottleStore {
  const rows = new Map<string, { expiresAt: number; count: number }>();
  const live = (key: string) => {
    const r = rows.get(key);
    if (r && r.expiresAt <= now()) { rows.delete(key); return undefined; }
    return r;
  };
  const prune = () => {
    if (rows.size < maxEntries) return;
    const t = now();
    for (const [k, r] of rows) if (r.expiresAt <= t) rows.delete(k);
    // Still full of live rows: drop the oldest-inserted — a forgotten counter
    // can only ever allow one extra push, never block one.
    while (rows.size >= maxEntries) {
      const first = rows.keys().next().value;
      if (first === undefined) break;
      rows.delete(first);
    }
  };
  return {
    async claim(key, ttlSec) {
      if (live(key)) return false;
      prune();
      rows.set(key, { expiresAt: now() + ttlSec * 1000, count: 1 });
      return true;
    },
    async incr(key, ttlSec) {
      const r = live(key);
      if (r) { r.count += 1; return r.count; }
      prune();
      rows.set(key, { expiresAt: now() + ttlSec * 1000, count: 1 });
      return 1;
    },
  };
}

/** A store that tries `primary` (Redis) and, on ANY error, answers from `fallback`. */
export function withFallback(primary: ThrottleStore | null, fallback: ThrottleStore): ThrottleStore {
  if (!primary) return fallback;
  return {
    claim: (key, ttl) => primary.claim(key, ttl).catch(() => fallback.claim(key, ttl)),
    incr: (key, ttl) => primary.incr(key, ttl).catch(() => fallback.incr(key, ttl)),
  };
}

/**
 * Decide whether this push may go out, recording it when it may. `chatId`
 * null (an un-linked card) shares one 'none' bucket per user.
 */
export async function throttleWebPush(
  store: ThrottleStore,
  args: { userId: string; kind: string; chatId: string | null | undefined },
): Promise<ThrottleVerdict> {
  if (args.kind === 'test') return 'ok';
  const chat = args.chatId || 'none';
  const dedupeSec = WEB_PUSH_DEDUPE_SEC[args.kind] ?? 60;
  if (!(await store.claim(`webpush:dedupe:${args.userId}:${args.kind}:${chat}`, dedupeSec))) return 'duplicate';
  if ((await store.incr(`webpush:chat:${args.userId}:${chat}`, HOUR_SEC)) > WEB_PUSH_MAX_PER_CHAT_PER_HOUR) return 'capped_chat';
  if ((await store.incr(`webpush:user:${args.userId}`, HOUR_SEC)) > WEB_PUSH_MAX_PER_USER_PER_HOUR) return 'capped_user';
  return 'ok';
}
