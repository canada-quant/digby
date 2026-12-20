/**
 * ENG-20 — registry SIGNATURES (a pure leaf: node:crypto only, no I/O, no env).
 *
 * Every published registry version is signed with ed25519 over a CANONICAL
 * ENCODING of exactly six fields — name, version, description, body, author,
 * createdAt — so a change to any one of them (or a swap between two of them)
 * breaks the signature. The same scheme the licence token uses (org/
 * licence.token.ts: Node's built-in ed25519, `sign(null, …)`), so this adds no
 * dependency and no second signing idiom.
 *
 * CANONICAL ENCODING (stable across instances and languages):
 *
 *   "digby-skill/v1\n"
 *   then, for each field in this fixed order — name, version, description,
 *   body, author, createdAt —
 *   "<field>:<UTF-8 byte length>:" <the UTF-8 bytes> "\n"
 *
 * Length prefixes make the boundaries unambiguous (a description cannot
 * "borrow" bytes from the body), and nothing is normalised: the bytes signed
 * are the bytes stored. `createdAt` is an ISO-8601 UTC string with
 * milliseconds (Date#toISOString), which round-trips through Postgres
 * TIMESTAMP(3) exactly.
 *
 * KEY IDS. A key is named by `ed25519:<first 16 hex of sha256(raw 32-byte
 * public key)>`. A signature records the key id; verification looks the id up
 * in the TRUSTED set (registry-keys.ts) — a signature by a key that is not
 * trusted is "untrusted_key", never "verified", whatever the bytes say.
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'crypto';

export const SKILL_SIGNATURE_DOMAIN = 'digby-skill/v1';

export interface SignedSkillFields {
  name: string;
  version: string;
  description: string;
  body: string;
  author: string;
  /** ISO-8601 UTC with milliseconds. */
  createdAt: string;
}

export const SIGNED_FIELDS: ReadonlyArray<keyof SignedSkillFields> = ['name', 'version', 'description', 'body', 'author', 'createdAt'];

/** The canonical bytes a signature covers. Pure. */
export function canonicalSkillBytes(fields: SignedSkillFields): Buffer {
  const parts: Buffer[] = [Buffer.from(`${SKILL_SIGNATURE_DOMAIN}\n`, 'utf8')];
  for (const key of SIGNED_FIELDS) {
    const value = Buffer.from(String(fields[key] ?? ''), 'utf8');
    parts.push(Buffer.from(`${key}:${value.length}:`, 'utf8'), value, Buffer.from('\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

/** DER SubjectPublicKeyInfo prefix for a raw 32-byte ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** The raw 32 bytes of an ed25519 public key. */
export function rawPublicKey(key: KeyObject): Buffer {
  const der = key.export({ format: 'der', type: 'spki' }) as Buffer;
  return der.subarray(der.length - 32);
}

/** `ed25519:<16 hex>` — the fingerprint a signature names its key by. Pure. */
export function keyIdFor(key: KeyObject): string {
  return `ed25519:${createHash('sha256').update(rawPublicKey(key)).digest('hex').slice(0, 16)}`;
}

/** The raw public key as base64 (the compact form the admin page and bundles show). */
export function publicKeyBase64(key: KeyObject): string {
  return rawPublicKey(key).toString('base64');
}

/** Normalise "\n"-escaped PEM (compose env cannot always carry newlines). */
function unescapePem(text: string): string {
  return text.includes('\\n') ? text.replace(/\\n/g, '\n') : text;
}

/**
 * Parse an ed25519 PUBLIC key from any of: a PEM block (SPKI), 64 hex
 * characters (the raw key), base64 of the raw 32 bytes, or base64 of the SPKI
 * DER. null when malformed or not ed25519. Pure.
 */
export function parseEd25519PublicKey(input: string | null | undefined): KeyObject | null {
  const text = unescapePem(String(input ?? '').trim());
  if (!text) return null;
  try {
    let key: KeyObject;
    if (text.includes('-----BEGIN')) key = createPublicKey(text);
    else if (/^[0-9a-f]{64}$/i.test(text)) key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(text, 'hex')]), format: 'der', type: 'spki' });
    else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
      const raw = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      if (raw.length === 32) key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
      else key = createPublicKey({ key: raw, format: 'der', type: 'spki' });
    } else return null;
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

/** Parse an ed25519 PRIVATE key (PKCS#8 PEM, "\n"-escaped accepted). null when malformed or not ed25519. Pure. */
export function parseEd25519PrivateKey(input: string | null | undefined): KeyObject | null {
  const text = unescapePem(String(input ?? '').trim());
  if (!text.includes('-----BEGIN')) return null;
  try {
    const key = createPrivateKey(text);
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

/** Sign the six fields. Returns the base64 signature and the signer's key id. Pure. */
export function signSkillFields(fields: SignedSkillFields, privateKey: KeyObject): { signature: string; keyId: string } {
  const signature = sign(null, canonicalSkillBytes(fields), privateKey).toString('base64');
  return { signature, keyId: keyIdFor(createPublicKey(privateKey)) };
}

export type SignatureStatus = 'verified' | 'tampered' | 'untrusted_key' | 'malformed';

/**
 * Verify a signed version against the TRUSTED keys (key id → public key).
 *   verified       the key id is trusted and the signature covers these exact fields;
 *   untrusted_key  the key id is not in the trusted set (removed, or never added);
 *   tampered       the key is trusted but the fields no longer match the signature;
 *   malformed      the signature is not a 64-byte base64 value.
 * Pure; never throws.
 */
export function verifySkillFields(
  fields: SignedSkillFields,
  signature: string | null | undefined,
  keyId: string | null | undefined,
  trusted: ReadonlyMap<string, KeyObject>,
): SignatureStatus {
  const sig = String(signature ?? '');
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sig)) return 'malformed';
  const key = keyId ? trusted.get(keyId) : undefined;
  if (!key) return 'untrusted_key';
  try {
    return verify(null, canonicalSkillBytes(fields), key, Buffer.from(sig, 'base64')) ? 'verified' : 'tampered';
  } catch {
    return 'tampered';
  }
}

/** MAJOR.MINOR.PATCH, each 0–999999. */
export const SKILL_VERSION_RE = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/** Compare two MAJOR.MINOR.PATCH versions (−1 / 0 / 1). An invalid version sorts lowest. Pure. */
export function compareSkillVersions(a: string, b: string): number {
  const pa = SKILL_VERSION_RE.exec(a);
  const pb = SKILL_VERSION_RE.exec(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
