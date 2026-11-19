/**
 * Web Push wire crypto (AGT-1) — VAPID (RFC 8292) + aes128gcm message
 * encryption (RFC 8291 over RFC 8188), on Node's built-in `crypto` only.
 *
 * WHY NO `web-push` DEPENDENCY: everything the protocol needs ships with Node
 * (P-256 ECDH, HKDF-SHA-256, AES-128-GCM, ES256 signatures in IEEE P1363
 * form), and the whole wire format is ~150 lines. Owning it keeps the backend
 * dependency tree (and `npm audit --omit=dev`) unchanged, and the RFC 8291
 * Appendix A test vector in web-push-crypto.test.ts proves the output is
 * byte-for-byte what a browser decrypts.
 *
 * Pure: no I/O, no env, no DB. The service layer (web-push.service.ts) owns
 * key custody, subscriptions and the HTTP send.
 */

import {
  createCipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from 'crypto';

/** base64url without padding (RFC 7515 §2) — the encoding every Web Push field uses. */
export function toB64Url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decode base64url (padding optional; standard base64 accepted too). */
export function fromB64Url(s: string): Buffer {
  const norm = String(s).trim().replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(norm + '='.repeat((4 - (norm.length % 4)) % 4), 'base64');
}

/** An uncompressed P-256 public point: 65 bytes, leading 0x04. */
export function isP256PublicKey(buf: Buffer): boolean {
  return buf.length === 65 && buf[0] === 0x04;
}

/** RFC 8291 §3.2: the user agent's authentication secret is exactly 16 bytes. */
export const AUTH_SECRET_BYTES = 16;

export interface VapidKeyPair {
  /** base64url uncompressed P-256 point (65 bytes) — the browser's applicationServerKey. */
  publicKey: string;
  /** base64url 32-byte P-256 scalar. Never leaves the server; stored encrypted. */
  privateKey: string;
}

/** Fresh VAPID key pair (P-256). */
export function generateVapidKeys(): VapidKeyPair {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: toB64Url(ecdh.getPublicKey()),
    privateKey: toB64Url(leftPad32(ecdh.getPrivateKey())),
  };
}

function leftPad32(buf: Buffer): Buffer {
  if (buf.length >= 32) return buf;
  return Buffer.concat([Buffer.alloc(32 - buf.length), buf]);
}

/** Does this private scalar actually produce this public point? (bootstrap sanity check) */
export function vapidKeysMatch(keys: VapidKeyPair): boolean {
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(fromB64Url(keys.privateKey));
    return ecdh.getPublicKey().equals(fromB64Url(keys.publicKey));
  } catch {
    return false;
  }
}

/** RFC 8292 §2: the JWT must expire within 24 h; 12 h leaves room for clock skew. */
export const VAPID_JWT_TTL_SEC = 12 * 60 * 60;

/**
 * The VAPID JWT (RFC 8292 §2): header {typ:JWT, alg:ES256}, claims
 * {aud: <push resource origin>, exp, sub}, ES256 signature in JOSE (P1363)
 * form. `nowSec` is injectable for tests.
 */
export function buildVapidJwt(args: {
  endpoint: string;
  subject: string;
  keys: VapidKeyPair;
  nowSec?: number;
}): string {
  const aud = new URL(args.endpoint).origin;
  const now = args.nowSec ?? Math.floor(Date.now() / 1000);
  const header = toB64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = toB64Url(Buffer.from(JSON.stringify({ aud, exp: now + VAPID_JWT_TTL_SEC, sub: args.subject })));
  const signingInput = `${header}.${claims}`;
  const pub = fromB64Url(args.keys.publicKey);
  if (!isP256PublicKey(pub)) throw new Error('VAPID public key is not an uncompressed P-256 point');
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: args.keys.privateKey,
      x: toB64Url(pub.subarray(1, 33)),
      y: toB64Url(pub.subarray(33, 65)),
    },
    format: 'jwk',
  });
  const sig = sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${toB64Url(sig)}`;
}

/** RFC 8292 §3: `Authorization: vapid t=<jwt>, k=<public key>`. */
export function vapidAuthorizationHeader(args: Parameters<typeof buildVapidJwt>[0]): string {
  return `vapid t=${buildVapidJwt(args)}, k=${args.keys.publicKey}`;
}

/** The single-record size we declare (RFC 8188 rs). Push services cap bodies at 4096 bytes. */
export const RECORD_SIZE = 4096;
/** Header (16 salt + 4 rs + 1 idlen + 65 keyid) + 16-byte GCM tag + 1 delimiter byte. */
const OVERHEAD = 16 + 4 + 1 + 65 + 16 + 1;
/** Largest plaintext that fits one 4096-byte push message. */
export const MAX_PLAINTEXT_BYTES = RECORD_SIZE - OVERHEAD;

/**
 * Encrypt a push message body (RFC 8291 §3.4 key derivation, RFC 8188
 * aes128gcm content coding, one record). `asPrivateKey` (32 bytes) and `salt`
 * (16 bytes) are injectable ONLY so the RFC test vector can be reproduced —
 * production passes neither and gets a fresh ephemeral key + random salt.
 */
export function encryptPushPayload(args: {
  plaintext: Buffer;
  /** Subscription keys.p256dh (65 bytes). */
  uaPublicKey: Buffer;
  /** Subscription keys.auth (16 bytes). */
  authSecret: Buffer;
  asPrivateKey?: Buffer;
  salt?: Buffer;
}): Buffer {
  const { plaintext, uaPublicKey, authSecret } = args;
  if (!isP256PublicKey(uaPublicKey)) throw new Error('subscription p256dh is not an uncompressed P-256 point');
  if (authSecret.length !== AUTH_SECRET_BYTES) throw new Error('subscription auth secret must be 16 bytes');
  if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new Error(`push payload too large (${plaintext.length} > ${MAX_PLAINTEXT_BYTES} bytes)`);
  const salt = args.salt ?? randomBytes(16);
  if (salt.length !== 16) throw new Error('salt must be 16 bytes');

  const ecdh = createECDH('prime256v1');
  if (args.asPrivateKey) ecdh.setPrivateKey(args.asPrivateKey);
  else ecdh.generateKeys();
  const asPublicKey = ecdh.getPublicKey(); // 65 bytes, uncompressed
  const ecdhSecret = ecdh.computeSecret(uaPublicKey);

  // RFC 8291 §3.4: PRK_key = HMAC(auth_secret, ecdh_secret);
  // IKM = HMAC(PRK_key, "WebPush: info" || 0x00 || ua_public || as_public || 0x01)
  // — exactly HKDF(salt=auth_secret, ikm=ecdh_secret, info=key_info, L=32).
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublicKey, asPublicKey]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  // RFC 8188 §2.2/2.3: PRK = HMAC(salt, IKM); CEK/NONCE = HKDF-Expand with the
  // content-coding info strings.
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12));

  // One (last) record: plaintext || 0x02 delimiter, no padding.
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([0x02])])), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 §2.1 header: salt(16) || rs(uint32 BE) || idlen(1) || keyid (= as_public, RFC 8291 §4).
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublicKey.length;
  return Buffer.concat([header, asPublicKey, body]);
}

/**
 * RFC 8030 §5.4 `Topic` header value: ≤ 32 base64url characters. A later
 * message with the same topic REPLACES an undelivered earlier one at the push
 * service (a device that was offline wakes to one card per chat+kind, not a
 * backlog). Hashed so the chat id never appears in a header verbatim.
 */
export function pushTopic(kind: string, chatId: string | null | undefined): string {
  return toB64Url(createHash('sha256').update(`${kind}:${chatId ?? ''}`).digest()).slice(0, 32);
}
