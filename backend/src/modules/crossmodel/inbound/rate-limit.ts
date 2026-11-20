/**
 * AGT-2 — per-sender rate limit for inbound messages.
 *
 * Every accepted inbound message can start a paid run, so each paired sender
 * gets a fixed window budget per channel (20 messages / 10 minutes) on top of
 * the per-chat queue cap (pending_chat_messages MAX_QUEUE_DEPTH) and the
 * per-IP webhook limiter in app.ts. Counted in shared Redis so blue/green
 * processes share one budget. Fails OPEN on a Redis hiccup, the house
 * convention for limiters (RedisRateLimitStore) — the queue cap still binds.
 */

import redisClient from '../../../config/redis';
import type { InboundChannel } from './inbound.types';

export const INBOUND_SENDER_MAX_PER_WINDOW = 20;
export const INBOUND_SENDER_WINDOW_SECS = 600;
/** One "slow down" notice per sender per window, so the limiter itself never floods the channel. */
const NOTICE_TTL_SECS = INBOUND_SENDER_WINDOW_SECS;

const key = (channel: InboundChannel, sender: string) => `inbound_rl:${channel}:${sender}`;
const noticeKey = (channel: InboundChannel, sender: string) => `inbound_rl_notice:${channel}:${sender}`;

export async function takeSenderSlot(
  channel: InboundChannel,
  sender: string,
  max = INBOUND_SENDER_MAX_PER_WINDOW,
): Promise<{ ok: boolean; count: number; notify: boolean }> {
  try {
    const k = key(channel, sender);
    const n = Number(await redisClient.incr(k));
    if (n === 1) await redisClient.expire(k, INBOUND_SENDER_WINDOW_SECS);
    if (n <= max) return { ok: true, count: n, notify: false };
    const first = await redisClient.set(noticeKey(channel, sender), '1', { NX: true, EX: NOTICE_TTL_SECS }).catch(() => null);
    return { ok: false, count: n, notify: first === 'OK' };
  } catch {
    return { ok: true, count: 0, notify: false };
  }
}
