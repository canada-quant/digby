/**
 * AGT-2 — explicit pairing of an external identity to a Digby user, per
 * channel, mirroring Telegram's one-time deep-link token.
 *
 *   1. The signed-in user mints a code in Account → Integrations
 *      (POST /inbound/:channel/pairing-code). The code is 8 characters from an
 *      unambiguous alphabet, single-use, and lives 10 minutes in Redis bound to
 *      (channel, userId).
 *   2. They send `pair <CODE>` to the Digby bot on that channel (Slack DM or
 *      mention, `/digby pair:<CODE>` on Discord, a WhatsApp message, an email
 *      whose subject or first line is `pair <CODE>`).
 *   3. The webhook consumes the code and writes inbound_channel_links
 *      (channel, externalUserId) → userId — replacing any earlier link of the
 *      same external identity or of the same user on that channel.
 *
 * Guessing is bounded twice: a per-sender attempt budget (5 per 10 minutes)
 * and the code space (31^8 ≈ 8.5e11). An unknown sender gets a one-time
 * pairing instruction at most once a day per channel+sender (hintOnce).
 */

import redisClient from '../../../config/redis';
import prisma from '../../../config/database';
import type { InboundChannel } from './inbound.types';
import { generatePairCode } from './pair-code';

export { PAIR_CODE_LENGTH, generatePairCode, parsePairCommand } from './pair-code';

export const PAIR_CODE_TTL_SECS = 600;
export const PAIR_ATTEMPTS_PER_WINDOW = 5;
const PAIR_ATTEMPT_WINDOW_SECS = 600;
const HINT_TTL_SECS = 24 * 60 * 60;

const codeKey = (channel: InboundChannel, code: string) => `inbound_pair:${channel}:${code}`;
const attemptKey = (channel: InboundChannel, sender: string) => `inbound_pair_try:${channel}:${sender}`;
const hintKey = (channel: InboundChannel, sender: string) => `inbound_hint:${channel}:${sender}`;

/** Mint a one-time pairing code for (channel, user). */
export async function mintPairCode(channel: InboundChannel, userId: string): Promise<{ code: string; expiresInSec: number }> {
  const code = generatePairCode();
  await redisClient.setEx(codeKey(channel, code), PAIR_CODE_TTL_SECS, userId);
  return { code, expiresInSec: PAIR_CODE_TTL_SECS };
}

/** True while the sender still has pairing attempts left (counts this attempt). Fails OPEN on a Redis hiccup — the code space still bounds guessing. */
export async function takePairAttempt(channel: InboundChannel, sender: string): Promise<boolean> {
  try {
    const key = attemptKey(channel, sender);
    const n = Number(await redisClient.incr(key));
    if (n === 1) await redisClient.expire(key, PAIR_ATTEMPT_WINDOW_SECS);
    return n <= PAIR_ATTEMPTS_PER_WINDOW;
  } catch {
    return true;
  }
}

/** Consume a code (single use). Returns the bound userId, or null when unknown / expired / for another channel. */
export async function consumePairCode(channel: InboundChannel, code: string): Promise<string | null> {
  const key = codeKey(channel, code);
  const userId = await redisClient.get(key);
  if (!userId) return null;
  await redisClient.del(key);
  return userId;
}

/**
 * Write the link. One external identity → one user (unique index); a user
 * re-pairing the same channel from a new identity replaces their old link, so
 * a user has at most one identity per channel and nobody's messages can land
 * in two accounts.
 */
export async function linkIdentity(input: {
  channel: InboundChannel;
  userId: string;
  externalUserId: string;
  displayName?: string | null;
}): Promise<void> {
  await prisma.$transaction([
    prisma.inboundChannelLink.deleteMany({
      where: { channel: input.channel, OR: [{ externalUserId: input.externalUserId }, { userId: input.userId }] },
    }),
    prisma.inboundChannelLink.create({
      data: {
        channel: input.channel,
        userId: input.userId,
        externalUserId: input.externalUserId,
        displayName: input.displayName ? String(input.displayName).slice(0, 120) : null,
      },
    }),
  ]);
}

/** The Digby user an external identity is paired to, or null. */
export async function findLinkedUser(channel: InboundChannel, externalUserId: string): Promise<{ userId: string; linkId: string } | null> {
  const row = await prisma.inboundChannelLink.findUnique({
    where: { channel_externalUserId: { channel, externalUserId } },
    select: { id: true, userId: true },
  });
  return row ? { userId: row.userId, linkId: row.id } : null;
}

/** At most one pairing instruction per channel+sender per day. Fails CLOSED (no hint) on a Redis hiccup — silence beats spam. */
export async function hintOnce(channel: InboundChannel, sender: string): Promise<boolean> {
  try {
    const r = await redisClient.set(hintKey(channel, sender), '1', { NX: true, EX: HINT_TTL_SECS });
    return r === 'OK';
  } catch {
    return false;
  }
}
