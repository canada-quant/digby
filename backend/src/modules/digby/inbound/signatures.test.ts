/**
 * AGT-2 — webhook signature verification, per provider.
 *
 * Known vectors where the provider publishes one (Slack's documented signing
 * example; RFC 8032 Ed25519 TEST 2 driven through the Discord verifier),
 * fixed regression vectors for the HMAC schemes (computed once with the
 * obviously fake secrets below), and Ed25519 keys GENERATED AT TEST TIME for
 * realistic Discord payloads — no private key is committed anywhere.
 */
import crypto from 'crypto';
import {
  SIGNATURE_MAX_SKEW_SEC,
  ed25519PublicKeyFromHex,
  emailSignature,
  metaSignature,
  slackSignature,
  verifyDiscordSignature,
  verifyEmailSignature,
  verifyMetaChallenge,
  verifyMetaSignature,
  verifySlackSignature,
} from './signatures';

// Slack's published request-signing example (api.slack.com/authentication/verifying-requests-from-slack).
const SLACK_DOC = {
  s: '8f742231b10e8888abcd99yyyzzz85a5',
  ts: '1531420618',
  body:
    'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar'
    + '&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com'
    + '%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c',
  expected: 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503',
};

// RFC 8032 §7.1 TEST 2 — message is the single byte 0x72 ('r'), so it rides the Discord
// verifier as timestamp 'r' + an empty body (Discord signs timestamp ‖ body).
const RFC8032_TEST2 = {
  pub: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
  sig: '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
};

const FAKE_SLACK = 'test-signing-secret';
const FAKE_APP = 'test-app-secret';
const FAKE_EMAIL = 'test-inbound-secret';

describe('Slack signing secret (v0 HMAC + 5-minute window)', () => {
  it("matches Slack's documented example vector", () => {
    expect(slackSignature(SLACK_DOC.s, SLACK_DOC.ts, SLACK_DOC.body)).toBe(SLACK_DOC.expected);
    expect(verifySlackSignature({ signingSecret: SLACK_DOC.s, timestamp: SLACK_DOC.ts, signature: SLACK_DOC.expected, rawBody: SLACK_DOC.body, nowSec: 1531420618 })).toBe(true);
  });

  it('fixed regression vector with a fake secret', () => {
    const body = '{"type":"url_verification","challenge":"abc"}';
    expect(slackSignature(FAKE_SLACK, '1700000000', body)).toBe('v0=150f3e2597227d90deb3d93af65b6450381ac5c2ff275a89b8daf98c8df38326');
  });

  it('rejects a tampered body, a wrong secret, a missing/foreign prefix and a missing secret', () => {
    const now = 1700000000;
    const body = '{"a":1}';
    const sig = slackSignature(FAKE_SLACK, String(now), body);
    const base = { signingSecret: FAKE_SLACK, timestamp: String(now), signature: sig, rawBody: body, nowSec: now };
    expect(verifySlackSignature(base)).toBe(true);
    expect(verifySlackSignature({ ...base, rawBody: '{"a":2}' })).toBe(false);
    expect(verifySlackSignature({ ...base, signingSecret: 'other-secret' })).toBe(false);
    expect(verifySlackSignature({ ...base, signature: sig.slice(3) })).toBe(false);
    expect(verifySlackSignature({ ...base, signature: `v1=${sig.slice(3)}` })).toBe(false);
    expect(verifySlackSignature({ ...base, signature: undefined })).toBe(false);
    expect(verifySlackSignature({ ...base, signingSecret: '' })).toBe(false);
    expect(verifySlackSignature({ ...base, rawBody: Buffer.from(body) })).toBe(true); // Buffer and string agree
  });

  it('enforces the 5-minute timestamp window both ways (replay protection) and rejects junk timestamps', () => {
    const ts = 1700000000;
    const body = 'x';
    const sig = slackSignature(FAKE_SLACK, String(ts), body);
    const at = (nowSec: number, timestamp: unknown = String(ts)) => verifySlackSignature({ signingSecret: FAKE_SLACK, timestamp, signature: sig, rawBody: body, nowSec });
    expect(at(ts + SIGNATURE_MAX_SKEW_SEC)).toBe(true);
    expect(at(ts + SIGNATURE_MAX_SKEW_SEC + 1)).toBe(false);
    expect(at(ts - SIGNATURE_MAX_SKEW_SEC)).toBe(true);
    expect(at(ts - SIGNATURE_MAX_SKEW_SEC - 1)).toBe(false);
    expect(at(ts, 'abc')).toBe(false);
    expect(at(ts, null)).toBe(false);
    expect(at(ts, '')).toBe(false);
    expect(at(ts, ['1700000000'])).toBe(true); // a repeated header reads its first value
  });
});

describe('Discord interactions (Ed25519 over timestamp ‖ body)', () => {
  it('verifies the RFC 8032 TEST 2 vector through the Discord verifier, and rejects a flipped bit', () => {
    expect(verifyDiscordSignature({ publicKeyHex: RFC8032_TEST2.pub, timestamp: 'r', signature: RFC8032_TEST2.sig, rawBody: '' })).toBe(true);
    const flipped = RFC8032_TEST2.sig.slice(0, -1) + (RFC8032_TEST2.sig.endsWith('0') ? '1' : '0');
    expect(verifyDiscordSignature({ publicKeyHex: RFC8032_TEST2.pub, timestamp: 'r', signature: flipped, rawBody: '' })).toBe(false);
    expect(verifyDiscordSignature({ publicKeyHex: RFC8032_TEST2.pub, timestamp: 's', signature: RFC8032_TEST2.sig, rawBody: '' })).toBe(false);
  });

  it('verifies a realistic interaction signed with a key generated at test time', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubHex = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('hex');
    const ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ type: 1, id: '1', application_id: '2', token: 'x', version: 1 });
    const sig = crypto.sign(null, Buffer.from(ts + body), privateKey).toString('hex');
    expect(verifyDiscordSignature({ publicKeyHex: pubHex, timestamp: ts, signature: sig, rawBody: Buffer.from(body) })).toBe(true);
    expect(verifyDiscordSignature({ publicKeyHex: pubHex, timestamp: ts, signature: sig, rawBody: body.replace('"x"', '"y"') })).toBe(false);
    // Another key's signature never verifies.
    const other = crypto.generateKeyPairSync('ed25519');
    const otherSig = crypto.sign(null, Buffer.from(ts + body), other.privateKey).toString('hex');
    expect(verifyDiscordSignature({ publicKeyHex: pubHex, timestamp: ts, signature: otherSig, rawBody: body })).toBe(false);
  });

  it('fails closed on a malformed key, signature or missing timestamp', () => {
    expect(ed25519PublicKeyFromHex('zz')).toBeNull();
    expect(ed25519PublicKeyFromHex('')).toBeNull();
    expect(verifyDiscordSignature({ publicKeyHex: 'nothex', timestamp: 'r', signature: RFC8032_TEST2.sig, rawBody: '' })).toBe(false);
    expect(verifyDiscordSignature({ publicKeyHex: RFC8032_TEST2.pub, timestamp: 'r', signature: 'abcd', rawBody: '' })).toBe(false);
    expect(verifyDiscordSignature({ publicKeyHex: RFC8032_TEST2.pub, timestamp: '', signature: RFC8032_TEST2.sig, rawBody: 'r' })).toBe(false);
    expect(verifyDiscordSignature({ publicKeyHex: undefined, timestamp: 'r', signature: RFC8032_TEST2.sig, rawBody: '' })).toBe(false);
  });
});

describe('WhatsApp / Meta X-Hub-Signature-256', () => {
  const body = '{"object":"whatsapp_business_account","entry":[]}';

  it('fixed regression vector with a fake app secret', () => {
    expect(metaSignature(FAKE_APP, body)).toBe('sha256=c84a394cc475525991e78ff16e430b02e47f953877d2af0ade26956ce6f384dc');
    expect(verifyMetaSignature({ appSecret: FAKE_APP, signature: metaSignature(FAKE_APP, body), rawBody: Buffer.from(body) })).toBe(true);
  });

  it('rejects tampering, the sha1 header form, uppercase-prefix junk and a missing secret', () => {
    const sig = metaSignature(FAKE_APP, body);
    expect(verifyMetaSignature({ appSecret: FAKE_APP, signature: sig, rawBody: `${body} ` })).toBe(false);
    expect(verifyMetaSignature({ appSecret: FAKE_APP, signature: `sha1=${sig.slice(7)}`, rawBody: body })).toBe(false);
    expect(verifyMetaSignature({ appSecret: FAKE_APP, signature: 'sha256=', rawBody: body })).toBe(false);
    expect(verifyMetaSignature({ appSecret: '', signature: sig, rawBody: body })).toBe(false);
    expect(verifyMetaSignature({ appSecret: FAKE_APP, signature: sig.toUpperCase().replace('SHA256=', 'sha256='), rawBody: body })).toBe(true); // hex case-insensitive
  });

  it('the GET subscription handshake needs mode=subscribe and the exact verify token', () => {
    expect(verifyMetaChallenge({ verifyToken: 'test-verify-token', mode: 'subscribe', token: 'test-verify-token' })).toBe(true);
    expect(verifyMetaChallenge({ verifyToken: 'test-verify-token', mode: 'subscribe', token: 'test-verify-tokeX' })).toBe(false);
    expect(verifyMetaChallenge({ verifyToken: 'test-verify-token', mode: 'unsubscribe', token: 'test-verify-token' })).toBe(false);
    expect(verifyMetaChallenge({ verifyToken: '', mode: 'subscribe', token: '' })).toBe(false);
  });
});

describe('inbound email (Digby v1 HMAC over "<ts>.<raw>" + 5-minute window)', () => {
  const raw = 'From: a@example.com\r\n\r\nhi\r\n';

  it('fixed regression vector with a fake secret', () => {
    expect(emailSignature(FAKE_EMAIL, '1700000000', raw)).toBe('v1=ff51c16a27e47541071b74c51cf0a48949c3ffb1c051ef174a22f43568a7f937');
    expect(verifyEmailSignature({ secret: FAKE_EMAIL, timestamp: '1700000000', signature: emailSignature(FAKE_EMAIL, '1700000000', raw), rawBody: Buffer.from(raw), nowSec: 1700000100 })).toBe(true);
  });

  it('rejects a stale timestamp, a re-signed timestamp swap, tampering and an unset secret', () => {
    const sig = emailSignature(FAKE_EMAIL, '1700000000', raw);
    expect(verifyEmailSignature({ secret: FAKE_EMAIL, timestamp: '1700000000', signature: sig, rawBody: raw, nowSec: 1700000000 + SIGNATURE_MAX_SKEW_SEC + 1 })).toBe(false);
    expect(verifyEmailSignature({ secret: FAKE_EMAIL, timestamp: '1700000001', signature: sig, rawBody: raw, nowSec: 1700000001 })).toBe(false);
    expect(verifyEmailSignature({ secret: FAKE_EMAIL, timestamp: '1700000000', signature: sig, rawBody: `${raw}x`, nowSec: 1700000000 })).toBe(false);
    expect(verifyEmailSignature({ secret: '', timestamp: '1700000000', signature: sig, rawBody: raw, nowSec: 1700000000 })).toBe(false);
    expect(verifyEmailSignature({ secret: FAKE_EMAIL, timestamp: '1700000000', signature: `v0=${sig.slice(3)}`, rawBody: raw, nowSec: 1700000000 })).toBe(false);
  });
});
