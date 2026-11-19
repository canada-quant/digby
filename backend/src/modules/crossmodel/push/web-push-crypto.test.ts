/**
 * AGT-1 — Web Push wire crypto, proven against the standards:
 *
 *  - RFC 8291 Appendix A: with the RFC's fixed application-server key pair and
 *    salt, encryptPushPayload reproduces the RFC's encrypted message BYTE FOR
 *    BYTE (that vector is what every browser's decryptor is tested against).
 *  - An INDEPENDENT user-agent-side decryptor (raw HMAC steps exactly as RFC
 *    8291 §3.4 / RFC 8188 §2 spell them — not hkdfSync) recovers the
 *    plaintext from a freshly-keyed message.
 *  - RFC 8292: the VAPID JWT has the §2 shape (typ JWT / alg ES256, aud = the
 *    push resource ORIGIN, exp ≤ 24 h, sub) and its ES256 signature verifies
 *    against the advertised public key; the Authorization header is
 *    `vapid t=…, k=…` (§3).
 *
 * Key material other than the published RFC vector is generated in-test.
 */

import { createCipheriv, createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'crypto';
import {
  MAX_PLAINTEXT_BYTES,
  RECORD_SIZE,
  VAPID_JWT_TTL_SEC,
  buildVapidJwt,
  encryptPushPayload,
  fromB64Url,
  generateVapidKeys,
  pushTopic,
  toB64Url,
  vapidAuthorizationHeader,
  vapidKeysMatch,
} from './web-push-crypto';

// RFC 8291 Appendix A — published example values (not credentials of any
// service: they appear verbatim in the RFC text). Field names follow the RFC
// roles: "as" = application server, "ua" = user agent.
const RFC8291 = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  uaSixteen: 'BTBZMqHH6r4Tts7J_aSIgg', // the RFC's 16-byte "authentication secret"
  ecdhShared: 'kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs',
  message:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();

/** User-agent-side decrypt, written from the RFC text with raw HMACs (independent of the implementation). */
function uaDecrypt(message: Buffer, uaPrivate: Buffer, uaSixteen: Buffer): { plaintext: Buffer; rs: number; asPublic: Buffer } {
  const salt = message.subarray(0, 16);
  const rs = message.readUInt32BE(16);
  const idlen = message[20];
  const asPublic = message.subarray(21, 21 + idlen);
  const ua = createECDH('prime256v1');
  ua.setPrivateKey(uaPrivate);
  const uaPublic = ua.getPublicKey();
  const shared = ua.computeSecret(asPublic);
  const prkKey = hmac(uaSixteen, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0', 'latin1'), Buffer.from([1])])).subarray(0, 12);
  const record = message.subarray(21 + idlen);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (padded[end] !== 0x02) throw new Error('missing last-record delimiter');
  return { plaintext: padded.subarray(0, end), rs, asPublic };
}

function freshUserAgent() {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const sixteen = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) sixteen[i] = (i * 37 + 11) & 0xff; // deterministic, low-entropy filler
  return { privateKey: ua.getPrivateKey(), publicKey: ua.getPublicKey(), sixteen };
}

describe('RFC 8291 Appendix A — aes128gcm message encryption', () => {
  it('the published key pairs and ECDH secret are self-consistent (vector sanity)', () => {
    const as = createECDH('prime256v1');
    as.setPrivateKey(fromB64Url(RFC8291.asPrivate));
    expect(toB64Url(as.getPublicKey())).toBe(RFC8291.asPublic);
    const ua = createECDH('prime256v1');
    ua.setPrivateKey(fromB64Url(RFC8291.uaPrivate));
    expect(toB64Url(ua.getPublicKey())).toBe(RFC8291.uaPublic);
    expect(toB64Url(as.computeSecret(fromB64Url(RFC8291.uaPublic)))).toBe(RFC8291.ecdhShared);
  });

  it('reproduces the RFC encrypted message byte for byte', () => {
    const out = encryptPushPayload({
      plaintext: Buffer.from(RFC8291.plaintext, 'utf8'),
      uaPublicKey: fromB64Url(RFC8291.uaPublic),
      authSecret: fromB64Url(RFC8291.uaSixteen),
      asPrivateKey: fromB64Url(RFC8291.asPrivate),
      salt: fromB64Url(RFC8291.salt),
    });
    expect(toB64Url(out)).toBe(RFC8291.message);
  });

  it('the independent RFC-text decryptor recovers the RFC plaintext', () => {
    const { plaintext, rs } = uaDecrypt(fromB64Url(RFC8291.message), fromB64Url(RFC8291.uaPrivate), fromB64Url(RFC8291.uaSixteen));
    expect(plaintext.toString('utf8')).toBe(RFC8291.plaintext);
    expect(rs).toBe(4096);
  });

  it('a production message (fresh ephemeral key + random salt) decrypts on the user-agent side', () => {
    const ua = freshUserAgent();
    const payload = JSON.stringify({ v: 1, kind: 'question', title: 'Digby has a question' });
    const a = encryptPushPayload({ plaintext: Buffer.from(payload), uaPublicKey: ua.publicKey, authSecret: ua.sixteen });
    const b = encryptPushPayload({ plaintext: Buffer.from(payload), uaPublicKey: ua.publicKey, authSecret: ua.sixteen });
    // Fresh key + salt per message: two encryptions of the same payload differ.
    expect(a.equals(b)).toBe(false);
    const dec = uaDecrypt(a, ua.privateKey, ua.sixteen);
    expect(dec.plaintext.toString('utf8')).toBe(payload);
    expect(dec.rs).toBe(RECORD_SIZE);
    expect(dec.asPublic).toHaveLength(65);
    // header 86 + plaintext + delimiter + 16-byte tag
    expect(a.length).toBe(86 + Buffer.byteLength(payload) + 1 + 16);
  });

  it('refuses malformed subscription keys and oversized payloads', () => {
    const ua = freshUserAgent();
    expect(() => encryptPushPayload({ plaintext: Buffer.from('x'), uaPublicKey: ua.publicKey.subarray(1), authSecret: ua.sixteen }))
      .toThrow(/P-256/);
    expect(() => encryptPushPayload({ plaintext: Buffer.from('x'), uaPublicKey: ua.publicKey, authSecret: ua.sixteen.subarray(0, 8) }))
      .toThrow(/16 bytes/);
    expect(() => encryptPushPayload({ plaintext: Buffer.alloc(MAX_PLAINTEXT_BYTES + 1), uaPublicKey: ua.publicKey, authSecret: ua.sixteen }))
      .toThrow(/too large/);
    // The largest allowed payload still fits one 4096-byte push message.
    const max = encryptPushPayload({ plaintext: Buffer.alloc(MAX_PLAINTEXT_BYTES, 0x61), uaPublicKey: ua.publicKey, authSecret: ua.sixteen });
    expect(max.length).toBe(RECORD_SIZE);
  });

  it('the AES-GCM primitive is the standard one (sanity: the cipher name is supported)', () => {
    expect(() => createCipheriv('aes-128-gcm', Buffer.alloc(16), Buffer.alloc(12))).not.toThrow();
  });
});

describe('RFC 8292 — VAPID', () => {
  const endpoint = 'https://fcm.googleapis.com/fcm/send/abc:def';

  it('generates a matching P-256 pair (65-byte public point, 32-byte scalar)', () => {
    const keys = generateVapidKeys();
    expect(fromB64Url(keys.publicKey)).toHaveLength(65);
    expect(fromB64Url(keys.publicKey)[0]).toBe(0x04);
    expect(fromB64Url(keys.privateKey)).toHaveLength(32);
    expect(vapidKeysMatch(keys)).toBe(true);
    const other = generateVapidKeys();
    expect(vapidKeysMatch({ publicKey: keys.publicKey, privateKey: other.privateKey })).toBe(false);
  });

  it('the JWT has the §2 shape: ES256 header, aud = push resource ORIGIN, exp within 24 h, sub', () => {
    const keys = generateVapidKeys();
    const nowSec = 1_700_000_000;
    const jwt = buildVapidJwt({ endpoint, subject: 'https://digby.example', keys, nowSec });
    const [h, c, s] = jwt.split('.');
    expect(JSON.parse(fromB64Url(h).toString('utf8'))).toEqual({ typ: 'JWT', alg: 'ES256' });
    const claims = JSON.parse(fromB64Url(c).toString('utf8'));
    expect(claims).toEqual({ aud: 'https://fcm.googleapis.com', exp: nowSec + VAPID_JWT_TTL_SEC, sub: 'https://digby.example' });
    expect(claims.exp - nowSec).toBeLessThanOrEqual(24 * 3600);
    // JOSE ES256 signature: raw r||s, 64 bytes, base64url (no DER).
    expect(fromB64Url(s)).toHaveLength(64);
    expect(s).not.toMatch(/[+/=]/);
  });

  it('the signature verifies against the advertised public key (and only that key)', () => {
    const keys = generateVapidKeys();
    const jwt = buildVapidJwt({ endpoint, subject: 'mailto:ops@digby.example', keys });
    const [h, c, s] = jwt.split('.');
    const pub = fromB64Url(keys.publicKey);
    const asKey = (p: Buffer) => createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: toB64Url(p.subarray(1, 33)), y: toB64Url(p.subarray(33, 65)) },
      format: 'jwk',
    });
    const data = Buffer.from(`${h}.${c}`);
    expect(verify('sha256', data, { key: asKey(pub), dsaEncoding: 'ieee-p1363' }, fromB64Url(s))).toBe(true);
    const stranger = fromB64Url(generateVapidKeys().publicKey);
    expect(verify('sha256', data, { key: asKey(stranger), dsaEncoding: 'ieee-p1363' }, fromB64Url(s))).toBe(false);
  });

  it('the Authorization header is `vapid t=<jwt>, k=<public key>` (§3)', () => {
    const keys = generateVapidKeys();
    const header = vapidAuthorizationHeader({ endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/x', subject: 'https://digby.example', keys });
    const m = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(header);
    expect(m).not.toBeNull();
    expect(m![2]).toBe(keys.publicKey);
    const claims = JSON.parse(fromB64Url(m![1].split('.')[1]).toString('utf8'));
    expect(claims.aud).toBe('https://updates.push.services.mozilla.com');
  });
});

describe('pushTopic (RFC 8030 §5.4)', () => {
  it('is ≤ 32 base64url chars, stable per kind+chat, and never contains the chat id', () => {
    const t = pushTopic('question', 'chat-123');
    expect(t).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(t).toBe(pushTopic('question', 'chat-123'));
    expect(t).not.toBe(pushTopic('approval', 'chat-123'));
    expect(t).not.toContain('chat-123');
  });
});
