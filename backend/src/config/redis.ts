import { randomUUID } from 'crypto';
import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import { env } from './env';
import logger from '../utils/logger';
import { EpisodeLogGate } from '../utils/episode-log-gate';
import { registerSpawnClaimStore, type SpawnClaimStore } from '../modules/digby/platform/spawn-claim-store';
import { registerEmbedCacheStore, type EmbedCacheStore } from '../modules/digby/memory/embed-cache-store';
import {
  registerEmbedOutboundFleetSlotStore,
  type EmbedOutboundFleetSlotStore,
} from '../modules/digby/embed-outbound-admission';
import {
  MEMORY_CACHE_INVALIDATE_CHANNEL,
  handleRemoteMemoryCacheInvalidation,
  registerDebouncedTurnStore,
  registerMemoryCachePublisher,
  type DebouncedTurnEntry,
  type DebouncedTurnStore,
} from '../modules/digby/memory/memory-cache-sync';
import { resolveRedisMode } from './redis-mode';
import { createMemoryRedisClient } from './redis-memory';

// REDIS_URL=memory:// (Digby Lite, roadmap SEC-5) selects the in-process store,
// which implements the node-redis subset this codebase calls (redis-memory.ts).
// Any other URL builds the node-redis client exactly as before.
const redisMode = resolveRedisMode(env.REDIS_URL);
const redisClient: RedisClientType = redisMode.kind === 'memory'
  ? (createMemoryRedisClient({ maxMemoryBytes: redisMode.maxMemoryBytes }) as unknown as RedisClientType)
  : createClient({
    url: env.REDIS_URL,
  });
if (redisMode.kind === 'memory' && process.env.DIGBY_LITE !== '1') {
  logger.warn('REDIS_URL=memory:// — in-process store: locks, counters and pub/sub are local to THIS process. Run a real Redis when more than one backend/worker/relay process shares the database.');
}

const redisErrorGate = new EpisodeLogGate();

redisClient.on('error', (err) => {
  if (redisErrorGate.shouldEmit(String(err?.message ?? err))) {
    logger.error('Redis Client Error:', err);
  }
});

redisClient.on('connect', () => {
  logger.info('✅ Redis connected');
});

redisClient.on('ready', () => {
  redisErrorGate.rearm();
});

let memoryInvalidateSubscriber: RedisClientType | null = null;

// Connect to Redis
export const connectRedis = async () => {
  if (!redisClient.isOpen) {
    await redisClient.connect();
  }
  if (
    redisMode.kind !== 'memory' &&
    !memoryInvalidateSubscriber &&
    typeof (redisClient as any).duplicate === 'function'
  ) {
    try {
      const sub = redisClient.duplicate();
      const subErrorGate = new EpisodeLogGate();
      sub.on('error', (err) => {
        if (subErrorGate.shouldEmit(String(err?.message ?? err))) {
          logger.warn('Redis memory-cache subscriber error (non-fatal):', err);
        }
      });
      sub.on('ready', () => subErrorGate.rearm());
      await sub.connect();
      await sub.subscribe(MEMORY_CACHE_INVALIDATE_CHANNEL, (message) => {
        handleRemoteMemoryCacheInvalidation(message);
      });
      memoryInvalidateSubscriber = sub;
    } catch (err: any) {
      logger.warn(`Redis memory-cache Pub/Sub unavailable (fail-open to local TTL): ${err?.message ?? err}`);
    }
  }
};

/**
 * SPAWN-CLAIM STORE (ticket d1120ffc, 2026-11-02) — the cross-box face of the
 * start_coding_session dedupe. Registered HERE, at the one module that owns the
 * client, because the consumer (platform-tools.ts) must never import this file:
 * it validates the whole env at import and `process.exit(1)`s in a bare test
 * env, which reds every hermetic suite that walks the tools import graph.
 * Read the header of platform/spawn-claim-store.ts for the full rationale.
 *
 * Semantics are deliberately the minimum the dedupe needs, and every method
 * THROWS on a Redis error — the tool seam catches and fails OPEN (a dedupe that
 * cannot read its claim must never block a legitimate spawn).
 */
const redisSpawnClaimStore: SpawnClaimStore = {
  async claim(key, value, ttlSec) {
    // SET NX EX: the first caller wins; `null` back means a claim already exists.
    const res = await redisClient.set(key, value, { NX: true, EX: Math.max(1, ttlSec) });
    return res === 'OK';
  },
  async read(key) {
    return redisClient.get(key);
  },
  async write(key, value, ttlSec) {
    await redisClient.set(key, value, { EX: Math.max(1, ttlSec) });
  },
  async release(key) {
    await redisClient.del(key);
  },
  async reclaim(key, expectedValue, value, ttlSec) {
    // Compare-and-set across boxes. A WATCH/MULTI transaction is the only way to
    // make "still holds the stale value" and "replace it" atomic on Redis; a bare
    // GET-then-SET would let two callers both reclaim and both spawn — the exact
    // duplicate lane this seam exists to prevent.
    await redisClient.watch(key);
    try {
      const current = await redisClient.get(key);
      if (current !== expectedValue) {
        await redisClient.unwatch();
        return false;
      }
      const tx = redisClient.multi();
      tx.set(key, value, { EX: Math.max(1, ttlSec) });
      const res = await tx.exec();
      return Array.isArray(res) && res.length > 0;
    } catch (err) {
      await redisClient.unwatch().catch(() => undefined);
      throw err;
    }
  },
  async ageSec(key) {
    // HONEST null: a Redis TTL alone says how long is LEFT, not when the claim
    // was taken, so this store cannot report an age. The replay note omits the
    // age rather than inventing one (the in-process store does know it).
    const exists = await redisClient.exists(key);
    return exists ? null : null;
  },
};
registerSpawnClaimStore(redisSpawnClaimStore);

const isRedisUsable = (): boolean => {
  if (redisMode.kind === 'memory') return false;
  if (typeof (redisClient as any).isReady === 'boolean' && !(redisClient as any).isReady) return false;
  if (typeof (redisClient as any).isOpen === 'boolean' && !(redisClient as any).isOpen) return false;
  return true;
};

if (redisMode.kind !== 'memory') {
  registerMemoryCachePublisher(async (channel, payload) => {
    if (!isRedisUsable()) return;
    await redisClient.publish(channel, payload);
  });

  const DEBOUNCE_CHAT_PREFIX = 'digby:mem:debounce:chat:';
  const DEBOUNCE_USER_PREFIX = 'digby:mem:debounce:user:';

  const redisDebouncedTurnStore: DebouncedTurnStore = {
    async push(chatId, entry, opts) {
      if (!isRedisUsable() || !chatId) return;
      const chatKey = `${DEBOUNCE_CHAT_PREFIX}${chatId}`;
      const ttl = Math.max(60, Math.floor(opts.ttlSec));
      const maxEntries = Math.max(1, Math.floor(opts.maxEntries));
      const tx = redisClient.multi();
      tx.rPush(chatKey, JSON.stringify(entry));
      tx.lTrim(chatKey, -maxEntries, -1);
      tx.expire(chatKey, ttl);
      if (opts.userId) {
        const userKey = `${DEBOUNCE_USER_PREFIX}${opts.userId}`;
        tx.sAdd(userKey, chatId);
        tx.expire(userKey, ttl);
      }
      await tx.exec();
    },
    async drain(chatId) {
      if (!isRedisUsable() || !chatId) return [];
      const chatKey = `${DEBOUNCE_CHAT_PREFIX}${chatId}`;
      const tx = redisClient.multi();
      tx.lRange(chatKey, 0, -1);
      tx.del(chatKey);
      const res = await tx.exec();
      const rawItems = Array.isArray(res) && Array.isArray(res[0]) ? (res[0] as unknown[]) : [];
      const parsed: DebouncedTurnEntry[] = [];
      for (const raw of rawItems) {
        if (typeof raw !== 'string') continue;
        try {
          const obj = JSON.parse(raw);
          if (obj && typeof obj.user === 'string') {
            parsed.push({ user: obj.user, assistant: typeof obj.assistant === 'string' ? obj.assistant : '' });
          }
        } catch { /* skip malformed entry */ }
      }
      return parsed;
    },
    async clearForUser(userId) {
      if (!isRedisUsable() || !userId) return 0;
      const userKey = `${DEBOUNCE_USER_PREFIX}${userId}`;
      const chatIds = await redisClient.sMembers(userKey);
      const keysToDel = [userKey, ...chatIds.filter(Boolean).map((id) => `${DEBOUNCE_CHAT_PREFIX}${id}`)];
      if (keysToDel.length === 0) return 0;
      await redisClient.del(keysToDel);
      return chatIds.length;
    },
  };
  registerDebouncedTurnStore(redisDebouncedTurnStore);

  /**
   * Shared L2 query-embedding cache seam (zero-import from `rag.service.ts` so
   * hermetic Jest suites never pull `config/redis` / `config/env`). Offline-safe
   * via `isRedisUsable()` (`typeof client.isReady === 'boolean' && !client.isReady`).
   */
  const redisEmbedCacheStore: EmbedCacheStore = {
    async get(key) {
      if (!isRedisUsable()) return null;
      const val = await redisClient.get(key);
      return typeof val === 'string' ? val : null;
    },
    async set(key, val, ttlSec) {
      if (!isRedisUsable()) return;
      await redisClient.set(key, val, { EX: Math.max(1, Math.floor(ttlSec)) });
    },
  };
  registerEmbedCacheStore(redisEmbedCacheStore);

  /**
   * FLEET-WIDE outbound embed slot store (todo acf6d3a8 — see
   * modules/digby/embed-outbound-admission.ts): the gate's embed pool is SHARED
   * (2 slots, WAIT_SLOT_S 4.0 s) but the admission cap there is per-process.
   * One Redis key per gate embed slot: `SET NX PX` is the atomic cross-process
   * claim, and a compare-and-del Lua releases ONLY the caller's own token (a
   * lease that expired and was re-claimed by another process must never be
   * released by its stale owner). `isRedisUsable()` short-circuits so a
   * disconnected client never queues commands — the admission layer then fails
   * open to its per-process cap. Every op is bounded to
   * EMBED_FLEET_SLOT_OP_TIMEOUT_MS so a slow Redis can never stall an embed
   * attempt past its budget.
   */
  const EMBED_FLEET_SLOT_KEY_PREFIX = 'digby:embed:outbound:fleet-slot:';
  const EMBED_FLEET_SLOT_OP_TIMEOUT_MS = 120;
  const EMBED_FLEET_SLOT_RELEASE_LUA =
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

  function embedFleetSlotOp<T>(op: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('embed fleet slot redis op timed out')),
        EMBED_FLEET_SLOT_OP_TIMEOUT_MS,
      );
      op.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  const redisEmbedOutboundFleetSlotStore: EmbedOutboundFleetSlotStore = {
    async tryClaim(index, leaseMs) {
      if (!isRedisUsable()) throw new Error('redis not ready');
      const token = randomUUID();
      const key = `${EMBED_FLEET_SLOT_KEY_PREFIX}${index}`;
      const res = await embedFleetSlotOp(
        redisClient.set(key, token, { NX: true, PX: Math.max(1000, Math.floor(leaseMs)) }),
      );
      return res === 'OK' ? token : null;
    },
    async release(index, token) {
      if (!isRedisUsable()) return;
      const key = `${EMBED_FLEET_SLOT_KEY_PREFIX}${index}`;
      await embedFleetSlotOp(
        redisClient.eval(EMBED_FLEET_SLOT_RELEASE_LUA, { keys: [key], arguments: [token] }) as Promise<unknown>,
      );
    },
  };
  registerEmbedOutboundFleetSlotStore(redisEmbedOutboundFleetSlotStore);
}

// Graceful shutdown
process.on('beforeExit', async () => {
  if (memoryInvalidateSubscriber?.isOpen) {
    await memoryInvalidateSubscriber.quit().catch(() => undefined);
  }
  if (redisClient.isOpen) {
    await redisClient.quit();
  }
});

export default redisClient;
