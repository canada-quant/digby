/**
 * AGT-2 — webhook signature verification, one pure function per provider.
 *
 * Every inbound webhook route is unauthenticated by SESSION and authenticated
 * by SIGNATURE. These functions answer only true/false: the controller turns a
 * false into a uniform 401 that never says which part failed (missing header,
 * stale timestamp and bad MAC all look the same from outside).
 *
 * All comparisons are constant-time over equal-length buffers; a length
 * mismatch is a plain false (it leaks only the length of a hex digest, which
 * is public).
 *
 *   Slack     — signing secret HMAC-SHA256 over `v0:<ts>:<raw body>`, header
 *               `X-Slack-Signature: v0=<hex>`, `X-Slack-Request-Timestamp`
 *               within 5 minutes of now (Slack's documented replay window).
 *   Discord   — Ed25519 over `<X-Signature-Timestamp><raw body>` with the
 *               application's public key (hex, 32 bytes); `X-Signature-Ed25519`
 *               is the 64-byte signature in hex.
 *   WhatsApp  — Meta's `X-Hub-Signature-256: sha256=<hex>`, HMAC-SHA256 of the
 *               raw body with the app secret. (Meta sends no timestamp; replay
 *               is bounded by the message-id dedupe instead.)
 *   Email     — Digby's own provider-agnostic scheme: HMAC-SHA256 over
 *               `<ts>.<raw body>` with INBOUND_EMAIL_SECRET, headers
 *               `X-Digby-Timestamp` (unix seconds) and
 *               `X-Digby-Signature: v1=<hex>`, 5-minute window.
 *
 * Pure: node:crypto only, no I/O, no env reads (callers pass the secrets).
 */

import crypto from 'crypto';

/** Slack's documented replay window, reused for the email scheme. */
export const SIGNATURE_MAX_SKEW_SEC = 5 * 60;

function safeEqualHex(aHex: string, bHex: string): boolean {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  if (!/^[0-9a-f]+$/i.test(aHex) || !/^[0-9a-f]+$/i.test(bHex)) return false;
  const a = Buffer.from(aHex.toLowerCase(), 'hex');
  const b = Buffer.from(bHex.toLowerCase(), 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function hmacHex(secret: string, ...parts: Array<string | Buffer>): string {
  const h = crypto.createHmac('sha256', secret);
  for (const p of parts) h.update(p);
  return h.digest('hex');
}

function timestampFresh(tsRaw: unknown, nowSec: number, maxSkewSec = SIGNATURE_MAX_SKEW_SEC): boolean {
  if (typeof tsRaw !== 'string' || !/^\d{1,12}$/.test(tsRaw)) return false;
  const ts = Number(tsRaw);
  return Number.isFinite(ts) && Math.abs(nowSec - ts) <= maxSkewSec;
}

const headerString = (v: unknown): string => (Array.isArray(v) ? String(v[0] ?? '') : typeof v === 'string' ? v : '');

// ── Slack ────────────────────────────────────────────────────────────────────

export function slackSignature(signingSecret: string, timestamp: string, rawBody: Buffer | string): string {
  return `v0=${hmacHex(signingSecret, `v0:${timestamp}:`, rawBody)}`;
}

export function verifySlackSignature(input: {
  signingSecret: string | undefined | null;
  timestamp: unknown;
  signature: unknown;
  rawBody: Buffer | string;
  nowSec?: number;
}): boolean {
  if (!input.signingSecret) return false;
  const ts = headerString(input.timestamp);
  const sig = headerString(input.signature);
  if (!timestampFresh(ts, input.nowSec ?? Math.floor(Date.now() / 1000))) return false;
  if (!sig.startsWith('v0=')) return false;
  const expected = slackSignature(input.signingSecret, ts, input.rawBody);
  return safeEqualHex(sig.slice(3), expected.slice(3));
}

// ── Discord (Ed25519) ───────────────────────────────────────────────────────

/** DER SubjectPublicKeyInfo prefix for a raw 32-byte Ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Build a KeyObject from Discord's hex public key; null when malformed. */
export function ed25519PublicKeyFromHex(hex: string | undefined | null): crypto.KeyObject | null {
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex.trim())) return null;
  try {
    return crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex.trim(), 'hex')]),
      format: 'der',
      type: 'spki',
    });
  } catch {
    return null;
  }
}

export function verifyDiscordSignature(input: {
  publicKeyHex: string | undefined | null;
  timestamp: unknown;
  signature: unknown;
  rawBody: Buffer | string;
}): boolean {
  const key = ed25519PublicKeyFromHex(input.publicKeyHex);
  if (!key) return false;
  const ts = headerString(input.timestamp);
  const sigHex = headerString(input.signature);
  if (!ts || !/^[0-9a-f]{128}$/i.test(sigHex)) return false;
  try {
    const body = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody, 'utf8');
    return crypto.verify(null, Buffer.concat([Buffer.from(ts, 'utf8'), body]), key, Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

// ── WhatsApp / Meta ─────────────────────────────────────────────────────────

export function metaSignature(appSecret: string, rawBody: Buffer | string): string {
  return `sha256=${hmacHex(appSecret, rawBody)}`;
}

export function verifyMetaSignature(input: {
  appSecret: string | undefined | null;
  signature: unknown;
  rawBody: Buffer | string;
}): boolean {
  if (!input.appSecret) return false;
  const sig = headerString(input.signature);
  if (!sig.startsWith('sha256=')) return false;
  return safeEqualHex(sig.slice('sha256='.length), metaSignature(input.appSecret, input.rawBody).slice('sha256='.length));
}

/** The GET subscription handshake: mode=subscribe and a verify token equal to ours (constant-time). */
export function verifyMetaChallenge(input: { verifyToken: string | undefined | null; mode: unknown; token: unknown }): boolean {
  if (!input.verifyToken) return false;
  if (headerString(input.mode) !== 'subscribe') return false;
  const given = Buffer.from(headerString(input.token), 'utf8');
  const want = Buffer.from(input.verifyToken, 'utf8');
  return given.length === want.length && want.length > 0 && crypto.timingSafeEqual(given, want);
}

// ── Inbound email (Digby's own HMAC scheme) ─────────────────────────────────

export function emailSignature(secret: string, timestamp: string, rawBody: Buffer | string): string {
  return `v1=${hmacHex(secret, `${timestamp}.`, rawBody)}`;
}

export function verifyEmailSignature(input: {
  secret: string | undefined | null;
  timestamp: unknown;
  signature: unknown;
  rawBody: Buffer | string;
  nowSec?: number;
}): boolean {
  if (!input.secret) return false;
  const ts = headerString(input.timestamp);
  const sig = headerString(input.signature);
  if (!timestampFresh(ts, input.nowSec ?? Math.floor(Date.now() / 1000))) return false;
  if (!sig.startsWith('v1=')) return false;
  return safeEqualHex(sig.slice(3), emailSignature(input.secret, ts, input.rawBody).slice(3));
}
