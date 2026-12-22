/**
 * RFC 6238 TOTP (Time-Based One-Time Password) & RFC 4648 Base32 decoder —
 * zero external dependencies, pure Node `node:crypto`.
 *
 * Used by the model-blind browser vault (`saved-logins.service.ts` /
 * `credential-flow.ts`) to mint live 2FA codes on the server and type them
 * directly into the browser without the LLM ever seeing the TOTP secret or
 * generated code.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';
export type TotpDigits = 6 | 8;

export interface TotpOptions {
  /** Unix epoch time in milliseconds (default `Date.now()`). */
  timestampMs?: number;
  /** Time step period in seconds (default `30`). */
  periodSec?: number;
  /** Number of OTP digits (`6` or `8`, default `6`). */
  digits?: TotpDigits;
  /** HMAC digest algorithm (`SHA1` | `SHA256` | `SHA512`, default `SHA1`). */
  algorithm?: TotpAlgorithm;
  /** Optional counter offset in steps (e.g. `-1`, `0`, `+1`). */
  stepOffset?: number;
}

export interface ParsedTotpConfig {
  secret: string;
  algorithm: TotpAlgorithm;
  digits: TotpDigits;
  periodSec: number;
  issuer?: string;
  label?: string;
}

export interface GeneratedTotp {
  code: string;
  remainingSec: number;
  periodSec: number;
  counter: number;
  algorithm: TotpAlgorithm;
  digits: TotpDigits;
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP: Record<string, number> = Object.create(null);
for (let i = 0; i < BASE32_ALPHABET.length; i++) {
  BASE32_LOOKUP[BASE32_ALPHABET[i]] = i;
}

/**
 * Decode an RFC 4648 Base32 secret string into raw key bytes.
 * Strips spaces and hyphens, accepts upper/lowercase and optional `=` padding.
 */
export function decodeBase32(input: string): Buffer {
  const cleaned = String(input ?? '').replace(/[\s-]+/g, '').toUpperCase().replace(/=+$/, '');
  if (!cleaned) {
    throw new Error('TOTP secret is empty');
  }
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const idx = BASE32_LOOKUP[ch];
    if (idx === undefined) {
      throw new Error(`Invalid Base32 character "${ch}" in TOTP secret`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (!bytes.length) {
    throw new Error('TOTP secret decoded to zero bytes');
  }
  return Buffer.from(bytes);
}

function normalizeAlgorithm(raw: string | null | undefined): TotpAlgorithm {
  const upper = String(raw ?? 'SHA1').trim().toUpperCase().replace(/-/g, '');
  if (upper === 'SHA256') return 'SHA256';
  if (upper === 'SHA512') return 'SHA512';
  if (upper === 'SHA1' || !upper) return 'SHA1';
  throw new Error(`Unsupported TOTP algorithm "${raw}" (expected SHA1, SHA256, or SHA512)`);
}

function normalizeDigits(raw: number | string | null | undefined): TotpDigits {
  if (raw === undefined || raw === null || raw === '') return 6;
  const n = Number(raw);
  if (n === 6 || n === 8) return n;
  throw new Error(`Unsupported TOTP digits "${raw}" (expected 6 or 8)`);
}

function normalizePeriod(raw: number | string | null | undefined): number {
  if (raw === undefined || raw === null || raw === '') return 30;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 5 || n > 300) {
    throw new Error(`Invalid TOTP period "${raw}" (expected integer 5..300 seconds)`);
  }
  return n;
}

/**
 * Parse an `otpauth://totp/...` URI into TOTP parameters, or return `null`
 * if `input` is not an otpauth URI.
 */
export function parseOtpAuthUri(input: string): ParsedTotpConfig | null {
  const trimmed = String(input ?? '').trim();
  if (!/^otpauth:\/\//i.test(trimmed)) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error('Malformed otpauth URI');
  }
  if (u.hostname.toLowerCase() !== 'totp') {
    throw new Error(`Unsupported otpauth type "${u.hostname}" (only totp is supported)`);
  }
  const secret = u.searchParams.get('secret')?.trim() ?? '';
  if (!secret) throw new Error('otpauth URI is missing required "secret" parameter');
  // Validate Base32 eagerly so bad URIs fail at save/parse time.
  decodeBase32(secret);
  const label = decodeURIComponent(u.pathname.replace(/^\/+/, '')) || undefined;
  const issuer = u.searchParams.get('issuer')?.trim() || undefined;
  return {
    secret,
    algorithm: normalizeAlgorithm(u.searchParams.get('algorithm')),
    digits: normalizeDigits(u.searchParams.get('digits')),
    periodSec: normalizePeriod(u.searchParams.get('period')),
    ...(issuer ? { issuer } : {}),
    ...(label ? { label } : {}),
  };
}

/** Resolve either an `otpauth://totp/...` URI or a bare Base32 secret + explicit options. */
export function resolveTotpInput(secretOrUri: string, opts: TotpOptions = {}): {
  key: Buffer;
  algorithm: TotpAlgorithm;
  digits: TotpDigits;
  periodSec: number;
} {
  const parsed = parseOtpAuthUri(secretOrUri);
  if (parsed) {
    return {
      key: decodeBase32(parsed.secret),
      algorithm: opts.algorithm ? normalizeAlgorithm(opts.algorithm) : parsed.algorithm,
      digits: opts.digits ? normalizeDigits(opts.digits) : parsed.digits,
      periodSec: opts.periodSec ? normalizePeriod(opts.periodSec) : parsed.periodSec,
    };
  }
  return {
    key: decodeBase32(secretOrUri),
    algorithm: normalizeAlgorithm(opts.algorithm),
    digits: normalizeDigits(opts.digits),
    periodSec: normalizePeriod(opts.periodSec),
  };
}

/** RFC 4226 HOTP core over an 8-byte big-endian counter. Pure. */
export function generateHotp(
  key: Buffer,
  counter: number | bigint,
  opts: { digits?: TotpDigits; algorithm?: TotpAlgorithm } = {},
): string {
  const digits = normalizeDigits(opts.digits);
  const algorithm = normalizeAlgorithm(opts.algorithm);
  const c = typeof counter === 'bigint' ? counter : BigInt(Math.floor(counter));
  if (c < 0n) throw new Error('HOTP counter must be non-negative');
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(c, 0);

  const nodeAlgo = algorithm === 'SHA256' ? 'sha256' : algorithm === 'SHA512' ? 'sha512' : 'sha1';
  const digest = createHmac(nodeAlgo, key).update(buf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  const mod = digits === 8 ? 100_000_000 : 1_000_000;
  return String(binary % mod).padStart(digits, '0');
}

/**
 * Mint an RFC 6238 TOTP code from a Base32 secret or `otpauth://totp/...` URI.
 * Accepts optional `timestampMs`, `periodSec` (default 30), `digits` (6 | 8),
 * `algorithm` (`SHA1` | `SHA256` | `SHA512`), and `stepOffset`.
 */
export function generateTotp(secretOrUri: string, opts: TotpOptions = {}): GeneratedTotp {
  const { key, algorithm, digits, periodSec } = resolveTotpInput(secretOrUri, opts);
  const timestampMs = opts.timestampMs ?? Date.now();
  const epochSec = Math.floor(timestampMs / 1000);
  const baseCounter = Math.floor(epochSec / periodSec);
  const counter = baseCounter + (opts.stepOffset ?? 0);
  const code = generateHotp(key, counter, { digits, algorithm });
  const elapsedInStep = ((epochSec % periodSec) + periodSec) % periodSec;
  const remainingSec = periodSec - elapsedInStep;
  return { code, remainingSec, periodSec, counter, algorithm, digits };
}

/**
 * Verify a candidate TOTP code across `[-window, +window]` time steps using
 * constant-time comparison (`timingSafeEqual`).
 */
export function verifyTotp(
  secretOrUri: string,
  candidateCode: string,
  opts: TotpOptions & { window?: number } = {},
): boolean {
  const clean = String(candidateCode ?? '').replace(/[\s-]+/g, '');
  if (!/^\d{6,8}$/.test(clean)) return false;
  const window = Math.max(0, Math.min(5, Math.floor(opts.window ?? 1)));
  const candBuf = Buffer.from(clean, 'utf8');
  let matched = false;
  for (let delta = -window; delta <= window; delta++) {
    const minted = generateTotp(secretOrUri, { ...opts, stepOffset: delta }).code;
    const mintBuf = Buffer.from(minted, 'utf8');
    if (mintBuf.length === candBuf.length && timingSafeEqual(mintBuf, candBuf)) {
      matched = true;
    }
  }
  return matched;
}
