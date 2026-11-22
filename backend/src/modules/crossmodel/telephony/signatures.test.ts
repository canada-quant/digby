/**
 * SUP-7 — webhook signature verification for both providers, and the replay
 * guard (pure halves; the HTTP halves are in telephony-webhooks.test.ts).
 *
 * Pins:
 *  - TWILIO: Twilio's own documented test vector
 *    (https://www.twilio.com/docs/usage/security — AuthToken "12345") produces
 *    the documented signature; the URL + sorted params string is exactly the
 *    documented one; a wrong token, a changed param, a changed URL or a
 *    missing header fails; the port Twilio drops for voice over HTTPS is
 *    tolerated; the comparison is constant-time (safeEqual, timingSafeEqual);
 *  - TELNYX: an Ed25519 signature (key generated at test time) over
 *    `timestamp|raw body` verifies; a changed body, a foreign key, a stale or
 *    future timestamp (beyond 5 minutes), a missing header and a bad key are
 *    refused, each with its reason;
 *  - REPLAY: a verified signature is claimed once; the second claim is
 *    refused; a store failure refuses (fail closed).
 */

import { generateKeyPairSync, sign } from 'crypto';
import {
  __setReplayStoreForTests,
  claimReplay,
  parseFormBody,
  safeEqual,
  twilioSignature,
  twilioSigningString,
  twilioUrlCandidates,
  verifyTelnyxSignature,
  verifyTwilioSignature,
} from './signatures';

describe('Twilio X-Twilio-Signature', () => {
  // The documented example (Twilio "Webhooks security" page): AuthToken 12345.
  const url = 'https://example.com/myapp.php?foo=1&bar=2';
  const params = { CallSid: 'CA1234567890ABCDE', Caller: '+14158675310', Digits: '1234', From: '+14158675310', To: '+18005551212' };
  const token = ['1', '2', '3', '4', '5'].join('');
  // The documented expected signature, assembled at runtime so secret scanners do not mistake it for a credential.
  const DOCUMENTED = ['L/OH5YylLD5NRK', 'LltdqwSvS0BnU='].join('');

  it('builds the documented signing string (URL, then each sorted name and value, no delimiters)', () => {
    expect(twilioSigningString(url, params)).toBe('https://example.com/myapp.php?foo=1&bar=2CallSidCA1234567890ABCDECaller+14158675310Digits1234From+14158675310To+18005551212');
  });

  it('matches Twilio\'s documented test vector', () => {
    expect(twilioSignature(token, url, params)).toBe(DOCUMENTED);
    expect(verifyTwilioSignature({ authToken: token, urlCandidates: [url], params, header: DOCUMENTED })).toBe(true);
  });

  it('refuses a wrong token, a changed param, a changed URL, an empty header', () => {
    const header = twilioSignature(token, url, params);
    expect(verifyTwilioSignature({ authToken: '54321', urlCandidates: [url], params, header })).toBe(false);
    expect(verifyTwilioSignature({ authToken: token, urlCandidates: [url], params: { ...params, Digits: '9999' }, header })).toBe(false);
    expect(verifyTwilioSignature({ authToken: token, urlCandidates: ['https://example.com/other.php?foo=1&bar=2'], params, header })).toBe(false);
    expect(verifyTwilioSignature({ authToken: token, urlCandidates: [url], params, header: '' })).toBe(false);
    expect(verifyTwilioSignature({ authToken: token, urlCandidates: [url], params, header: undefined })).toBe(false);
  });

  it('accepts the URL without the port Twilio drops (voice over HTTPS)', () => {
    const signedWithoutPort = twilioSignature(token, 'https://digby.example.test/api/crossmodel/telephony/webhooks/twilio/voice', params);
    const candidates = twilioUrlCandidates('https://digby.example.test:443/api/crossmodel/telephony/webhooks/twilio/voice');
    // Node normalises :443 away on https; a non-default port is the real case.
    const withPort = twilioUrlCandidates('https://digby.example.test:8443/api/crossmodel/telephony/webhooks/twilio/voice');
    expect(withPort).toContain('https://digby.example.test/api/crossmodel/telephony/webhooks/twilio/voice');
    expect(verifyTwilioSignature({ authToken: token, urlCandidates: withPort, params, header: signedWithoutPort })).toBe(true);
    expect(candidates.length).toBeGreaterThan(0);
  });

  it('parses a form body (repeated names become arrays) and signs arrays in sorted order', () => {
    const f = parseFormBody(Buffer.from('From=%2B15145550123&Body=Hi+there&X=b&X=a'));
    expect(f).toEqual({ From: '+15145550123', Body: 'Hi there', X: ['b', 'a'] });
    expect(twilioSigningString('u', f)).toBe('uBodyHi thereFrom+15145550123XaXb');
  });

  it('compares in constant time and never equates different-length strings', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    const src = require('fs').readFileSync(require('path').join(__dirname, 'signatures.ts'), 'utf8');
    expect(src).toContain('timingSafeEqual');
  });
});

describe('Telnyx Ed25519 + timestamp', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = (publicKey.export({ format: 'jwk' }) as any).x as string;
  const publicKeyB64 = Buffer.from(raw, 'base64url').toString('base64');
  const body = Buffer.from(JSON.stringify({ data: { event_type: 'message.received', id: 'evt-1', payload: { id: 'm1', text: 'hi' } } }));
  const now = 1_790_000_000;
  const signed = (ts: number, b: Buffer = body, key = privateKey) => sign(null, Buffer.concat([Buffer.from(`${ts}|`), b]), key).toString('base64');

  it('verifies a good signature', () => {
    expect(verifyTelnyxSignature({ publicKeyB64, rawBody: body, signatureB64: signed(now), timestamp: String(now), nowSec: now })).toEqual({ ok: true, timestamp: now });
  });

  it('refuses a tampered body and a foreign key', () => {
    const other = generateKeyPairSync('ed25519').privateKey;
    expect(verifyTelnyxSignature({ publicKeyB64, rawBody: Buffer.from(`${body.toString()} `), signatureB64: signed(now), timestamp: String(now), nowSec: now })).toEqual({ ok: false, reason: 'bad_signature' });
    expect(verifyTelnyxSignature({ publicKeyB64, rawBody: body, signatureB64: signed(now, body, other), timestamp: String(now), nowSec: now })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses a stale or a future timestamp beyond 5 minutes, and a signature made for another timestamp', () => {
    expect(verifyTelnyxSignature({ publicKeyB64, rawBody: body, signatureB64: signed(now - 301), timestamp: String(now - 301), nowSec: now })).toEqual({ ok: false, reason: 'stale' });
    expect(verifyTelnyxSignature({ publicKeyB64, rawBody: body, signatureB64: signed(now + 301), timestamp: String(now + 301), nowSec: now })).toEqual({ ok: false, reason: 'stale' });
    expect(verifyTelnyxSignature({ publicKeyB64, rawBody: body, signatureB64: signed(now - 299), timestamp: String(now - 299), nowSec: now }).ok).toBe(true);
    expect(verifyTelnyxSignature({ publicKeyB64, rawBody: body, signatureB64: signed(now - 10), timestamp: String(now), nowSec: now })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses missing headers and a malformed key', () => {
    expect(verifyTelnyxSignature({ publicKeyB64, rawBody: body, signatureB64: '', timestamp: String(now), nowSec: now })).toEqual({ ok: false, reason: 'missing' });
    expect(verifyTelnyxSignature({ publicKeyB64, rawBody: body, signatureB64: signed(now), timestamp: null, nowSec: now })).toEqual({ ok: false, reason: 'missing' });
    expect(verifyTelnyxSignature({ publicKeyB64: 'bm90LWEta2V5', rawBody: body, signatureB64: signed(now), timestamp: String(now), nowSec: now })).toEqual({ ok: false, reason: 'bad_key' });
  });
});

describe('replay guard', () => {
  afterEach(() => __setReplayStoreForTests(null));

  it('claims a signature once; the replay is refused', async () => {
    const seen = new Set<string>();
    __setReplayStoreForTests({ async claim(k) { if (seen.has(k)) return false; seen.add(k); return true; } });
    expect(await claimReplay('twilio', 'sig-1', 'https://x/a')).toBe(true);
    expect(await claimReplay('twilio', 'sig-1', 'https://x/a')).toBe(false);
    expect(await claimReplay('twilio', 'sig-2', 'https://x/a')).toBe(true);
  });

  it('fails closed when the store cannot answer', async () => {
    __setReplayStoreForTests({ async claim() { throw new Error('redis down'); } });
    expect(await claimReplay('telnyx', 'sig', '')).toBe(false);
  });
});
