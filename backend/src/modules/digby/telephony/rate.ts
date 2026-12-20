/**
 * SUP-7 telephony — fixed-window counters in shared Redis (per sender, per
 * line), so blue/green processes share one budget. Fails OPEN on a Redis
 * hiccup, the house convention for limiters (inbound/rate-limit.ts): the
 * per-IP webhook limiter and the caps still bind.
 */

export interface CounterStore {
  incr(key: string, windowSec: number): Promise<number>;
}

let injected: CounterStore | null = null;
/** Tests only. */
export function __setTelephonyCounterStoreForTests(store: CounterStore | null): void {
  injected = store;
}

async function defaultStore(): Promise<CounterStore> {
  const redis = (await import('../../../config/redis')).default as any;
  return {
    async incr(key, windowSec) {
      const n = Number(await redis.incr(key));
      if (n === 1) await redis.expire(key, windowSec);
      return n;
    },
  };
}

/** Take one slot; false when the window's budget is spent. */
export async function takeSlot(key: string, max: number, windowSec: number): Promise<boolean> {
  try {
    const store = injected ?? await defaultStore();
    return (await store.incr(`tel_rl:${key}`, windowSec)) <= max;
  } catch {
    return true;
  }
}

/** An in-memory store (tests, and a process without Redis). */
export function memoryCounterStore(): CounterStore & { counts: Map<string, number> } {
  const counts = new Map<string, number>();
  return {
    counts,
    async incr(key) {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return n;
    },
  };
}
