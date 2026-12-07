/**
 * The owner's daily iMessage SEND budget — every iMessage Digby sends AS the
 * owner draws from it: the imessage_send connector tool
 * (coding/coding-integrations.ts) and, since the inbound-channels port (B1,
 * public 769d2a7 / AGT-2), the automatic answer to an allowlisted contact
 * (inbound/inbound-reply.ts). Moved here verbatim from coding-integrations.ts
 * so the inbound reply path does not import the whole connector-tool graph.
 *
 * Per user per UTC day in shared Redis (blue/green processes share one
 * count); `IMESSAGE_SEND_DAILY_CAP` (default 40). Fails OPEN on a Redis
 * hiccup — the cap is a courtesy bound, not a security gate.
 */

export const IMESSAGE_SEND_DAILY_CAP = (): number => Math.max(1, Number(process.env.IMESSAGE_SEND_DAILY_CAP) || 40);

export async function imessageSendSlot(userId: string): Promise<{ ok: true } | { ok: false; cap: number }> {
  try {
    const redis = (await import('../../../config/redis')).default as any;
    const key = `imessage_send:user:${userId}:${new Date().toISOString().slice(0, 10)}`;
    const n = await redis.incr(key);
    await redis.expire(key, 2 * 86_400);
    if (n > IMESSAGE_SEND_DAILY_CAP()) { await redis.decr(key).catch(() => {}); return { ok: false, cap: IMESSAGE_SEND_DAILY_CAP() }; }
    return { ok: true };
  } catch { return { ok: true }; } // counter unavailable — allow (user-scoped)
}
