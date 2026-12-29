/**
 * Voice client capability store (ticket d6660cd9) — per-user Redis record of
 * the LAST browser report about speech/audio capability (see the pure contract
 * in voice-client-capability.ts).
 *
 * WHY REDIS, NOT POSTGRES: this is ephemeral client telemetry, not a durable
 * account fact — it is rewritten whenever the browser reports again, expires
 * on its own, and every read already degrades to null (a user who never
 * reported and a Redis outage read the same: "not reported"). No migration,
 * no user_preferences column.
 */

import logger from '../../utils/logger';
import redisClient from '../../config/redis';
import {
  normalizeVoiceClientCapability,
  type VoiceClientCapability,
} from './voice-client-capability';

export type { VoiceClientCapability, VoiceClientCapabilityInput } from './voice-client-capability';

/** A month: long enough that the assistant can explain a silence from a recent session, short enough that a stale device never lingers. */
export const VOICE_CLIENT_TTL_SECONDS = 60 * 60 * 24 * 30;

export function voiceClientKey(userId: string): string {
  return `digby:voice:client:${userId}`;
}

/** Store the browser's report for this user. Returns the normalized record, or null when the store was unavailable. Never throws. */
export async function reportVoiceClientCapability(
  userId: string,
  input: unknown,
  now: Date = new Date(),
): Promise<VoiceClientCapability | null> {
  if (!userId) return null;
  const record = normalizeVoiceClientCapability(input, now);
  try {
    if (!redisClient.isOpen) return record; // normalized answer still useful to the caller; nothing persisted
    await redisClient.set(voiceClientKey(userId), JSON.stringify(record), { EX: VOICE_CLIENT_TTL_SECONDS });
    return record;
  } catch (err: any) {
    logger.debug(`voice-client-capability: write failed for ${userId}: ${err?.message ?? err}`);
    return record;
  }
}

/** The last report for this user, or null when none was stored / the read failed. Never throws. */
export async function readVoiceClientCapability(userId: string): Promise<VoiceClientCapability | null> {
  if (!userId) return null;
  try {
    if (!redisClient.isOpen) return null;
    const raw = await redisClient.get(voiceClientKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    // Re-normalize: a legacy / hand-edited row must never leak an unexpected shape.
    const reportedAt = typeof (parsed as any).reportedAt === 'string' ? new Date((parsed as any).reportedAt) : new Date();
    const normalized = normalizeVoiceClientCapability(parsed, Number.isFinite(reportedAt.getTime()) ? reportedAt : new Date());
    return { ...normalized, reportedAt: Number.isFinite(reportedAt.getTime()) ? reportedAt.toISOString() : normalized.reportedAt };
  } catch (err: any) {
    logger.debug(`voice-client-capability: read failed for ${userId}: ${err?.message ?? err}`);
    return null;
  }
}
