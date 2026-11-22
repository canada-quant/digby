/**
 * SUP-7 telephony — the short-lived token a media WebSocket presents.
 *
 * The voice webhook (signature-verified) answers a call by pointing the
 * provider at the media WebSocket and handing it this token (a Twilio
 * <Parameter>; Telnyx client_state). The socket is only bridged to a voice
 * session once a valid, unexpired token for a known call arrives, and each
 * call's token is claimed once (media-server.ts), so nobody can open a media
 * session by guessing the URL.
 *
 *   token = <callRowId>.<expiresAtSec>.<HMAC-SHA256(key, callRowId.expiresAtSec), base64url, 32 chars>
 *   key   = HMAC-SHA256('digby-telephony-media-v1', <the provider secret>)
 *
 * Pure (given the secret).
 */

import { createHmac } from 'crypto';
import { safeEqual } from './signatures';
import { TELEPHONY_LIMITS } from './telephony-limits';

function keyOf(secret: string): Buffer {
  return createHmac('sha256', 'digby-telephony-media-v1').update(secret).digest();
}

function sign(secret: string, body: string): string {
  return createHmac('sha256', keyOf(secret)).update(body).digest('base64url').slice(0, 32);
}

export function mintCallToken(secret: string, callRowId: string, nowMs = Date.now(), ttlSec = TELEPHONY_LIMITS.callTokenTtlSec): string {
  const exp = Math.floor(nowMs / 1000) + ttlSec;
  const body = `${callRowId}.${exp}`;
  return `${body}.${sign(secret, body)}`;
}

/** The call row id a valid token names, or null (bad signature, malformed, expired). */
export function verifyCallToken(secret: string, token: unknown, nowMs = Date.now()): string | null {
  if (typeof token !== 'string' || token.length > 200 || !secret) return null;
  const m = /^([0-9a-f-]{36})\.(\d{9,11})\.([A-Za-z0-9_-]{32})$/.exec(token);
  if (!m) return null;
  const [, id, exp, sig] = m;
  if (!safeEqual(sign(secret, `${id}.${exp}`), sig)) return null;
  if (Number(exp) * 1000 < nowMs) return null;
  return id;
}

/** The provider secret the token is keyed with (Twilio auth token / Telnyx API key). */
export function callTokenSecret(cfg: { twilio: { authToken: string } | null; telnyx: { apiKey: string } | null }): string {
  return cfg.twilio?.authToken ?? cfg.telnyx?.apiKey ?? '';
}
