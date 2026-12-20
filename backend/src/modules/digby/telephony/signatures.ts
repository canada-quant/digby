/**
 * SUP-7 telephony — webhook signature verification, and replay protection.
 *
 * TWILIO (X-Twilio-Signature; https://www.twilio.com/docs/usage/security):
 *   the full URL Twilio requested (scheme through query string), then for a
 *   form POST every parameter name and value appended with no delimiter, the
 *   names in case-sensitive (byte) order; HMAC-SHA1 keyed with the account's
 *   AuthToken; base64. Twilio drops the port for voice over HTTPS and keeps it
 *   for SMS, so the caller passes every URL form it may have signed
 *   (urlCandidates). The comparison is constant-time (timingSafeEqual over two
 *   fixed-length digests — never a string `===`).
 *
 * TELNYX (telnyx-signature-ed25519 + telnyx-timestamp;
 * https://developers.telnyx.com/docs/messaging/messages/receiving-webhooks):
 *   an Ed25519 signature (base64) over `${timestamp}|${rawBody}` — the RAW
 *   bytes, never re-serialised JSON — checked with the account's public key
 *   (base64, 32 bytes, from the Portal). A timestamp more than
 *   TELEPHONY_LIMITS.signatureToleranceSec away from now is refused (stale),
 *   which bounds how long a captured request could be replayed.
 *
 * REPLAY: a signature that verifies is claimed ONCE in shared Redis for the
 * tolerance window (claimReplay). The same signed request presented again is
 * refused even inside the window. (A provider RETRY carries a new signature;
 * the message / call id dedupe in the database catches that.)
 *
 * Node's built-in crypto only (no SDK). Pure except claimReplay.
 */

import { createHash, createHmac, createPublicKey, timingSafeEqual, verify as cryptoVerify } from 'crypto';
import { TELEPHONY_LIMITS } from './telephony-limits';

export type FormParams = Record<string, string | string[]>;

/** The string Twilio signs: URL + each sorted param name and value. Pure. */
export function twilioSigningString(url: string, params: FormParams | null | undefined): string {
  let s = url;
  const p = params ?? {};
  for (const key of Object.keys(p).sort()) {
    const v = p[key];
    if (Array.isArray(v)) for (const item of [...v].sort()) s += key + item;
    else s += key + (v ?? '');
  }
  return s;
}

/** The expected X-Twilio-Signature. Pure. */
export function twilioSignature(authToken: string, url: string, params: FormParams | null | undefined): string {
  return createHmac('sha1', authToken).update(twilioSigningString(url, params), 'utf8').digest('base64');
}

/** Constant-time equality of two strings (digests of both, so length never leaks). */
export function safeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(String(a ?? ''), 'utf8').digest();
  const db = createHash('sha256').update(String(b ?? ''), 'utf8').digest();
  return timingSafeEqual(da, db) && String(a ?? '').length === String(b ?? '').length;
}

export interface TwilioVerifyInput {
  authToken: string;
  /** Every URL form Twilio may have signed (see twilioUrlCandidates). */
  urlCandidates: string[];
  params: FormParams;
  header: string | null | undefined;
}

export function verifyTwilioSignature(input: TwilioVerifyInput): boolean {
  const header = String(input.header ?? '').trim();
  if (!header || !input.authToken) return false;
  let ok = false;
  // Every candidate is checked (no early exit), so timing does not tell which form matched.
  for (const url of input.urlCandidates) {
    if (safeEqual(twilioSignature(input.authToken, url, input.params), header)) ok = true;
  }
  return ok;
}

/** The URL forms Twilio may have signed for one request: as given, without the port, with / without a trailing slash. */
export function twilioUrlCandidates(url: string): string[] {
  const out = new Set<string>([url]);
  try {
    const u = new URL(url);
    if (u.port) {
      const noPort = new URL(url);
      noPort.port = '';
      out.add(noPort.toString());
    }
  } catch { /* the given form only */ }
  for (const v of [...out]) {
    const [path, query] = v.split('?');
    const alt = path.endsWith('/') ? path.slice(0, -1) : `${path}/`;
    out.add(query !== undefined ? `${alt}?${query}` : alt);
  }
  return [...out];
}

/** Parse an application/x-www-form-urlencoded body into params (repeated names become arrays). */
export function parseFormBody(raw: Buffer | string): FormParams {
  const out: FormParams = {};
  const sp = new URLSearchParams(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? ''));
  for (const [k, v] of sp) {
    const prev = out[k];
    if (prev === undefined) out[k] = v;
    else out[k] = Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}

export type TelnyxVerifyResult = { ok: true; timestamp: number } | { ok: false; reason: 'missing' | 'bad_key' | 'stale' | 'bad_signature' };

export interface TelnyxVerifyInput {
  publicKeyB64: string;
  rawBody: Buffer;
  signatureB64: string | null | undefined;
  timestamp: string | null | undefined;
  nowSec?: number;
  toleranceSec?: number;
}

/** An Ed25519 public key object from the raw 32-byte key (base64). */
function ed25519Key(publicKeyB64: string) {
  const raw = Buffer.from(String(publicKeyB64 ?? '').trim(), 'base64');
  if (raw.length !== 32) return null;
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
  } catch {
    return null;
  }
}

export function verifyTelnyxSignature(input: TelnyxVerifyInput): TelnyxVerifyResult {
  const sig = String(input.signatureB64 ?? '').trim();
  const ts = String(input.timestamp ?? '').trim();
  if (!sig || !/^\d{9,11}$/.test(ts)) return { ok: false, reason: 'missing' };
  const key = ed25519Key(input.publicKeyB64);
  if (!key) return { ok: false, reason: 'bad_key' };
  const now = input.nowSec ?? Math.floor(Date.now() / 1000);
  const tolerance = input.toleranceSec ?? TELEPHONY_LIMITS.signatureToleranceSec;
  if (Math.abs(now - Number(ts)) > tolerance) return { ok: false, reason: 'stale' };
  const sigBuf = Buffer.from(sig, 'base64');
  if (sigBuf.length !== 64) return { ok: false, reason: 'bad_signature' };
  const message = Buffer.concat([Buffer.from(`${ts}|`, 'utf8'), input.rawBody]);
  let ok = false;
  try {
    ok = cryptoVerify(null, message, key, sigBuf);
  } catch {
    ok = false;
  }
  return ok ? { ok: true, timestamp: Number(ts) } : { ok: false, reason: 'bad_signature' };
}

// ── Replay ───────────────────────────────────────────────────────────────────

export interface ReplayStore {
  /** SET key NX EX ttl → true when this caller claimed it first. */
  claim(key: string, ttlSec: number): Promise<boolean>;
}

let injectedStore: ReplayStore | null = null;
/** Tests only. */
export function __setReplayStoreForTests(store: ReplayStore | null): void {
  injectedStore = store;
}

async function defaultStore(): Promise<ReplayStore> {
  const redis = (await import('../../../config/redis')).default as any;
  return {
    async claim(key, ttlSec) {
      return (await redis.set(key, '1', { NX: true, EX: ttlSec })) === 'OK';
    },
  };
}

/**
 * Claim a verified signature once. Returns false for a REPLAY. Fails CLOSED
 * when Redis cannot answer: an unverifiable replay check refuses the request
 * (the provider retries later), because a replayed call or text can cost money.
 */
export async function claimReplay(provider: string, signature: string, extra = ''): Promise<boolean> {
  const key = `tel_replay:${provider}:${createHash('sha256').update(`${signature}|${extra}`).digest('hex').slice(0, 40)}`;
  try {
    const store = injectedStore ?? await defaultStore();
    return await store.claim(key, TELEPHONY_LIMITS.signatureToleranceSec * 2);
  } catch {
    return false;
  }
}
