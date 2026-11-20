/**
 * ENG-17 — the PRIVACY pass every exported trajectory text goes through.
 *
 *   1. Secrets — ALWAYS: the telemetry scrubber's credential half
 *      (utils/telemetry/privacy.ts scrubSecretsText — URL credentials, every
 *      shape platform/secret-scan.ts knows, auth headers / schemes, JWTs, long
 *      opaque tokens), plus credential-NAMED keys in tool arguments
 *      (`password`, `api_key`, `token`, … — a value alone is not recognisable)
 *      and the value of the store_secret tool.
 *   2. PII — when the admin keeps it on (default ON): e-mail addresses (the
 *      telemetry rule's own pattern) and phone numbers.
 *   3. Size — every text past the cap is cut with a visible marker
 *      (trajectory-schema.ts truncationMarker) and the step records
 *      `truncated.originalChars`.
 * Ids are pseudonymised with an HMAC keyed off the instance's JWT_SECRET
 * (stable per instance, not reversible without it) under a label of its own,
 * so a trajectory hash never equals a telemetry hash.
 *
 * Pure apart from the env read for the HMAC key. Never throws on content: a
 * scrubber failure DROPS the text (fail closed), it never exports it raw.
 */

import crypto from 'crypto';
import { scrubSecretsText, EMAIL_PATTERN, EMAIL_MASK } from '../../../utils/telemetry/privacy';
import { truncationMarker } from './trajectory-schema';

export const PHONE_MASK = '[phone]';
export { EMAIL_MASK };

/** Every mask the secret pass can leave (counted to report how much was redacted). */
const SECRET_MASK_RE = /\[REDACTED: looked like a credential\]|\[redacted\]|\*\*\*/g;
const PII_MASK_RE = /\[email\]|\[phone\]/g;

/**
 * A phone number: optional +country code, optional (area) group, then 2–4
 * digit groups joined by space / dot / dash. Validated by digit count
 * (7–15, E.164's ceiling) so dates (2026-11-20), times, versions, IPs and
 * git shas never match (they fail the separators, the group sizes or the
 * guards on either side).
 */
const PHONE_RE = /(?<![\w.+/-])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]\d{2,4}){1,3}(?![\w/-]|\.\d)/g;

function digitCount(s: string): number {
  let n = 0;
  for (const ch of s) if (ch >= '0' && ch <= '9') n += 1;
  return n;
}

function looksLikePhone(match: string): boolean {
  const digits = digitCount(match);
  if (digits < 7 || digits > 15) return false;
  // A date-shaped run (YYYY-MM-DD or DD.MM.YYYY) is never a phone number, nor a dotted IPv4 address.
  if (/^\d{4}[-.]\d{2}[-.]\d{2}$/.test(match) || /^\d{2}[-.]\d{2}[-.]\d{4}$/.test(match)) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(match) && match.split('.').every((o) => Number(o) <= 255)) return false;
  // Without a + or a parenthesised area code, demand at least two separators (a bare "1234 5678" is a number, not a phone).
  if (!/^\+|\(/.test(match) && (match.match(/[\s.-]/g)?.length ?? 0) < 2) return false;
  return true;
}

export interface RedactionCounter {
  secrets: number;
  pii: number;
  truncated: number;
}

export function newRedactionCounter(): RedactionCounter {
  return { secrets: 0, pii: 0, truncated: 0 };
}

const countOf = (s: string, re: RegExp): number => (s.match(new RegExp(re.source, 'g'))?.length ?? 0);

/** Mask e-mail addresses and phone numbers. Pure. */
export function redactPii(text: string): string {
  let s = text.replace(new RegExp(EMAIL_PATTERN.source, 'g'), EMAIL_MASK);
  s = s.replace(PHONE_RE, (m) => (looksLikePhone(m) ? PHONE_MASK : m));
  return s;
}

/**
 * Scrub one text for training: secrets always, PII when `pii`. Counts what it
 * masked into `counter`. Fail-closed: a scrubber throw returns ''.
 */
export function scrubTrainingText(input: unknown, opts: { pii: boolean }, counter?: RedactionCounter): string {
  try {
    const raw = typeof input === 'string' ? input : String(input ?? '');
    if (!raw) return raw;
    const secretsBefore = countOf(raw, SECRET_MASK_RE);
    let s = scrubSecretsText(raw);
    if (raw && !s) return ''; // the scrubber failed closed
    if (counter) counter.secrets += Math.max(0, countOf(s, SECRET_MASK_RE) - secretsBefore);
    if (opts.pii) {
      const piiBefore = countOf(s, PII_MASK_RE);
      s = redactPii(s);
      if (counter) counter.pii += Math.max(0, countOf(s, PII_MASK_RE) - piiBefore);
    }
    return s;
  } catch {
    return '';
  }
}

/** Argument keys whose VALUE is a credential whatever it looks like. */
export const CREDENTIAL_KEY_RE = /^(?:.*[-_])?(?:password|passwd|passphrase|pass|secret|client[-_]?secret|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|token|bearer|authorization|cookie|set[-_]?cookie|private[-_]?key|otp|totp|pin)$/i;

/** Tools whose named argument carries a raw secret by design. */
const SECRET_VALUE_ARGS: Readonly<Record<string, ReadonlySet<string>>> = {
  store_secret: new Set(['value', 'secret']),
};

/**
 * Deep-scrub a tool's arguments: every string leaf through scrubAndCap (at
 * `leafCap`), a credential-named key's string value replaced outright. Depth
 * ≤ 12; other values pass through. Never mutates the input.
 */
export function scrubArgs(tool: string, args: unknown, opts: { pii: boolean }, counter?: RedactionCounter, leafCap = 0): unknown {
  const forced = SECRET_VALUE_ARGS[tool];
  const walk = (v: unknown, key: string, depth: number): unknown => {
    if (typeof v === 'string') {
      if (key && (CREDENTIAL_KEY_RE.test(key) || (depth === 1 && forced?.has(key)))) {
        if (v.length && counter) counter.secrets += 1;
        return v.length ? '[redacted]' : v;
      }
      return leafCap > 0 ? scrubAndCap(v, leafCap, opts, counter).text : scrubTrainingText(v, opts, counter);
    }
    if (depth >= 12 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, key, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, k, depth + 1);
    return out;
  };
  try {
    return walk(args, '', 0);
  } catch {
    return {};
  }
}

/** Cut `text` to `cap` chars (code-point safe) with the visible marker; reports the original length. */
export function truncateText(text: string, cap: number, counter?: RedactionCounter): { text: string; truncated?: { originalChars: number } } {
  const s = String(text ?? '');
  if (!(cap > 0) || s.length <= cap) return { text: s };
  let cut = s.slice(0, cap);
  // Never split a surrogate pair.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  if (counter) counter.truncated += 1;
  return { text: `${cut}${truncationMarker(s.length - cut.length)}`, truncated: { originalChars: s.length } };
}

/** Redact-before-clip window (platform/secret-scan.ts redactInboundHead's numbers). */
export const SCRUB_MARGIN = 512;
export const SCRUB_MAX_WINDOW = 16_384;

/**
 * Scrub, then cap — without scrubbing what the cap drops. Only a window of
 * cap + SCRUB_MARGIN chars is scrubbed, extended to the end of the token on
 * that edge (≤ cap + SCRUB_MAX_WINDOW), so a credential straddling the cut is
 * matched WHOLE (never half a key left before the marker) while a huge tool
 * result costs no more than its window. The marker reports the ORIGINAL length.
 */
export function scrubAndCap(text: unknown, cap: number, opts: { pii: boolean }, counter?: RedactionCounter): { text: string; truncated?: { originalChars: number } } {
  const s = typeof text === 'string' ? text : String(text ?? '');
  let end = s.length;
  if (cap > 0 && s.length > cap + SCRUB_MARGIN) {
    const ws = s.slice(cap + SCRUB_MARGIN, cap + SCRUB_MAX_WINDOW).search(/\s/);
    end = ws < 0 ? Math.min(s.length, cap + SCRUB_MAX_WINDOW) : cap + SCRUB_MARGIN + ws;
  }
  const scrubbed = scrubTrainingText(end < s.length ? s.slice(0, end) : s, opts, counter);
  if (!(cap > 0) || (scrubbed.length <= cap && end >= s.length)) return { text: scrubbed };
  let cut = scrubbed.slice(0, cap);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  if (counter) counter.truncated += 1;
  return { text: `${cut}${truncationMarker(Math.max(0, s.length - cut.length))}`, truncated: { originalChars: s.length } };
}

/** Arguments bigger than `cap` (as JSON) become the truncated JSON TEXT (the schema allows a string). */
export function capArgs(args: unknown, cap: number, counter?: RedactionCounter): Record<string, unknown> | string {
  let json = '';
  try { json = JSON.stringify(args ?? {}); } catch { json = '{}'; }
  if (json.length <= cap && args && typeof args === 'object' && !Array.isArray(args)) return args as Record<string, unknown>;
  if (json.length <= cap) return typeof args === 'string' ? args : json;
  return truncateText(json, cap, counter).text;
}

// ── Pseudonymous ids ─────────────────────────────────────────────────────────

/** The fixed derivation label — changing it re-keys every exported hash. */
export const TRAJECTORY_HASH_LABEL = 'digby-trajectory-id-v1';
let keyMemo: { jwt: string; key: Buffer } | null = null;

function hashKey(env: Record<string, string | undefined>): Buffer {
  const jwt = String(env.JWT_SECRET ?? '');
  if (keyMemo && keyMemo.jwt === jwt) return keyMemo.key;
  const key = crypto.createHmac('sha256', jwt || 'digby-no-jwt-secret').update(TRAJECTORY_HASH_LABEL).digest();
  keyMemo = { jwt, key };
  return key;
}

/** `u_` / `s_` + 24 hex chars of HMAC-SHA256 — stable per instance. */
export function pseudonym(prefix: 'u' | 's', id: string, env: Record<string, string | undefined> = process.env): string {
  return `${prefix}_${crypto.createHmac('sha256', hashKey(env)).update(`${prefix}:${String(id ?? '')}`).digest('hex').slice(0, 24)}`;
}

export function sha256Tagged(text: string): string {
  return `sha256:${crypto.createHash('sha256').update(String(text ?? '')).digest('hex')}`;
}
