/**
 * Guest (anonymous) session runs — the liveness marker a RELOADED guest tab
 * reads (owner report 2026-09-26: a guest who refreshed mid-answer came back
 * to a chat with the assistant turn GONE — the run kept going server-side,
 * but a guest chat lives in localStorage + the 24h Redis `cm_session:<id>`
 * history, and the assistant message was only ever appended from the stream
 * in the tab that was open).
 *
 * Chat runs already publish their liveness cross-process (chat-busy.ts, keyed
 * on chatId). Anonymous runs are keyed on the session id and used to be
 * process-local only. This leaf module mirrors the chat-busy pattern for them:
 *   - `chatSessionRunKey(sid)` — the in-process live-runs key (moved here from
 *     chat-agent.service so the controller can read it without the service's
 *     import graph; the service re-exports it).
 *   - a Redis marker `cm_session_run:<sid>` (TTL 60 s, heartbeat-refreshed by
 *     the run) so `GET /session/:id/state` answers `active` truthfully on
 *     EITHER blue/green instance — the ALB has no stickiness, so the reloaded
 *     tab lands on the other box half the time.
 *   - `isGuestSessionRunActive(sid)` — local registry OR the Redis marker.
 * Fail-open on Redis errors (a hiccup reads "not active" — the client then
 * shows what the session history holds, never a phantom spinner).
 */

import { randomBytes } from 'crypto';
import redisClient from '../../../config/redis';
import { isRunActive } from '../coding/live-runs';
import logger from '../../../utils/logger';

/** Live-run key for an ANONYMOUS session's agent run (cm_session identity). */
export function chatSessionRunKey(sessionId: string): string {
  return `chat:session:${sessionId}`;
}

const MARKER_PREFIX = 'cm_session_run:';
/** Same window as chat-busy's LIVE_RUN_TTL_SEC: a hard-crashed run stops
 *  reading "active" within a minute; the heartbeat keeps a live one fresh. */
export const GUEST_RUN_TTL_SEC = 60;

export const guestSessionRunMarkerKey = (sessionId: string): string => `${MARKER_PREFIX}${sessionId}`;

const isRedisUnavailable = (): boolean => {
  const c = redisClient as unknown as { isReady?: boolean; isOpen?: boolean };
  return c.isReady === false || c.isOpen === false;
};

const isValidGuestSessionId = (sessionId: string): boolean =>
  typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 128 && !/[\s\u0000]/.test(sessionId);

const OWNED_GUEST_CLAIMS_MAX = 4096;
const ownedGuestClaims = new Map<string, string>();
function rememberGuestClaim(sessionId: string, token: string): void {
  if (ownedGuestClaims.has(sessionId)) ownedGuestClaims.delete(sessionId);
  ownedGuestClaims.set(sessionId, token);
  while (ownedGuestClaims.size > OWNED_GUEST_CLAIMS_MAX) {
    const oldest = ownedGuestClaims.keys().next().value;
    if (oldest === undefined) break;
    ownedGuestClaims.delete(oldest);
  }
}

const RELEASE_GUEST_IF_OWNER_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/** Atomic cross-process claim for a guest session run (SET NX, fail-open on Redis outage). */
export async function claimGuestSessionRunLive(sessionId: string): Promise<boolean> {
  if (!isValidGuestSessionId(sessionId)) return false;
  if (isRedisUnavailable()) return true;
  try {
    const token = `${process.pid}:${randomBytes(8).toString('hex')}`;
    const r = await redisClient.set(guestSessionRunMarkerKey(sessionId), token, { NX: true, EX: GUEST_RUN_TTL_SEC });
    if (r !== 'OK') return false;
    rememberGuestClaim(sessionId, token);
    return true;
  } catch (err: any) {
    logger.warn(`guest-session-run: claim degraded to local-only for ${sessionId.slice(0, 8)}: ${err?.message ?? err}`);
    return true;
  }
}

/** Write (or refresh) the cross-process liveness marker. Best-effort. */
export async function markGuestSessionRunLive(sessionId: string): Promise<void> {
  if (!isValidGuestSessionId(sessionId) || isRedisUnavailable()) return;
  try {
    const token = ownedGuestClaims.get(sessionId) ?? `${process.pid}:${randomBytes(8).toString('hex')}`;
    await redisClient.set(guestSessionRunMarkerKey(sessionId), token, { EX: GUEST_RUN_TTL_SEC });
    rememberGuestClaim(sessionId, token);
  } catch (err: any) {
    logger.warn(`guest-session-run: marker write failed for ${sessionId.slice(0, 8)}: ${err?.message ?? err}`);
  }
}

/** Drop the marker at run end (fenced by ownership token when available; TTL is the backstop). */
export async function clearGuestSessionRunLive(sessionId: string): Promise<void> {
  const token = ownedGuestClaims.get(sessionId);
  ownedGuestClaims.delete(sessionId);
  if (!isValidGuestSessionId(sessionId) || isRedisUnavailable()) return;
  try {
    const key = guestSessionRunMarkerKey(sessionId);
    const evalFn = (redisClient as any).eval;
    if (token && typeof evalFn === 'function') {
      await evalFn.call(redisClient, RELEASE_GUEST_IF_OWNER_LUA, { keys: [key], arguments: [token] });
      return;
    }
    if (token && typeof (redisClient as any).get === 'function') {
      const cur = await redisClient.get(key);
      if (cur != null && cur !== token) return;
    }
    await redisClient.del(key);
  } catch { /* the key expires on its own within GUEST_RUN_TTL_SEC */ }
}

/**
 * TRUE while a run for this session is live in THIS process (registry) or in
 * any process (marker). A Redis error degrades to the local answer only.
 */
export async function isGuestSessionRunActive(sessionId: string): Promise<boolean> {
  if (!isValidGuestSessionId(sessionId)) return false;
  if (isRunActive(chatSessionRunKey(sessionId))) return true;
  if (isRedisUnavailable()) return false;
  try {
    const n = await redisClient.exists(guestSessionRunMarkerKey(sessionId));
    return Number(n) > 0;
  } catch {
    return false;
  }
}
