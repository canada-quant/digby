/**
 * RFC 6238 TOTP unit tests — verified against the official RFC 6238 Appendix B
 * test vectors for SHA1, SHA256, and SHA512, plus Base32 & otpauth URI parsing.
 */

import {
  decodeBase32,
  generateHotp,
  generateTotp,
  parseOtpAuthUri,
  verifyTotp,
} from './totp';

// RFC 6238 Appendix B ASCII test seeds:
// SHA1:   "12345678901234567890" (20 bytes)
// SHA256: "12345678901234567890123456789012" (32 bytes)
// SHA512: "1234567890123456789012345678901234567890123456789012345678901234" (64 bytes)
const SEED_SHA1_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const SEED_SHA256_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====';
const SEED_SHA512_B32 =
  'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA=';

describe('decodeBase32 (RFC 4648)', () => {
  it('decodes standard, lowercase, spaced, hyphenated, and unpadded secrets', () => {
    expect(decodeBase32(SEED_SHA1_B32).toString('ascii')).toBe('12345678901234567890');
    expect(decodeBase32('gezd-gnbv gy3t qojq gezd gnbv gy3t qojq').toString('ascii')).toBe('12345678901234567890');
    expect(decodeBase32('JBSWY3DPEHPK3PXP')).toEqual(Buffer.from('Hello!\xde\xad\xbe\xef', 'latin1'));
  });

  it('rejects empty or invalid alphabet characters', () => {
    expect(() => decodeBase32('')).toThrow(/empty/i);
    expect(() => decodeBase32('   ')).toThrow(/empty/i);
    expect(() => decodeBase32('ABCD1890')).toThrow(/Invalid Base32/i);
  });
});

describe('generateTotp — RFC 6238 Appendix B test vectors', () => {
  const vectors: Array<{ sec: number; sha1: string; sha256: string; sha512: string }> = [
    { sec: 59, sha1: '94287082', sha256: '46119246', sha512: '90693936' },
    { sec: 1111111109, sha1: '07081804', sha256: '68084774', sha512: '25091201' },
    { sec: 1111111111, sha1: '14050471', sha256: '67062674', sha512: '99943326' },
    { sec: 1234567890, sha1: '89005924', sha256: '91819424', sha512: '93441116' },
    { sec: 2000000000, sha1: '69279037', sha256: '90698825', sha512: '38618901' },
    { sec: 20000000000, sha1: '65353130', sha256: '77737706', sha512: '47863826' },
  ];

  it.each(vectors)('matches RFC 6238 8-digit vectors at t=$sec', ({ sec, sha1, sha256, sha512 }) => {
    const timestampMs = sec * 1000;
    expect(generateTotp(SEED_SHA1_B32, { timestampMs, digits: 8, algorithm: 'SHA1' }).code).toBe(sha1);
    expect(generateTotp(SEED_SHA256_B32, { timestampMs, digits: 8, algorithm: 'SHA256' }).code).toBe(sha256);
    expect(generateTotp(SEED_SHA512_B32, { timestampMs, digits: 8, algorithm: 'SHA512' }).code).toBe(sha512);
  });

  it('produces standard 6-digit codes and accurate remainingSec / counter', () => {
    const res = generateTotp(SEED_SHA1_B32, { timestampMs: 59_000, periodSec: 30, digits: 6 });
    expect(res.code).toBe('287082'); // last 6 digits of 94287082
    expect(res.counter).toBe(1);
    expect(res.remainingSec).toBe(1);
    expect(res.periodSec).toBe(30);
  });

  it('supports RFC 4226 HOTP directly', () => {
    const key = Buffer.from('12345678901234567890', 'ascii');
    expect(generateHotp(key, 0, { digits: 6, algorithm: 'SHA1' })).toBe('755224');
    expect(generateHotp(key, 1, { digits: 6, algorithm: 'SHA1' })).toBe('287082');
    expect(generateHotp(key, 2, { digits: 6, algorithm: 'SHA1' })).toBe('359152');
  });
});

describe('parseOtpAuthUri & verifyTotp', () => {
  it('parses otpauth://totp URIs with custom algorithm, digits, and period', () => {
    const uri = `otpauth://totp/Example:alice@example.test?secret=${SEED_SHA256_B32}&issuer=Example&algorithm=SHA256&digits=8&period=30`;
    const parsed = parseOtpAuthUri(uri);
    expect(parsed).toEqual({
      secret: SEED_SHA256_B32,
      issuer: 'Example',
      label: 'Example:alice@example.test',
      algorithm: 'SHA256',
      digits: 8,
      periodSec: 30,
    });
    expect(generateTotp(uri, { timestampMs: 59_000 }).code).toBe('46119246');
  });

  it('verifies codes across a configurable time-step window and rejects wrong codes', () => {
    const t0 = 1_700_000_000_000;
    const prevCode = generateTotp(SEED_SHA1_B32, { timestampMs: t0 - 30_000 }).code;
    const currCode = generateTotp(SEED_SHA1_B32, { timestampMs: t0 }).code;
    const nextCode = generateTotp(SEED_SHA1_B32, { timestampMs: t0 + 30_000 }).code;
    const farCode = generateTotp(SEED_SHA1_B32, { timestampMs: t0 + 120_000 }).code;

    expect(verifyTotp(SEED_SHA1_B32, currCode, { timestampMs: t0, window: 0 })).toBe(true);
    expect(verifyTotp(SEED_SHA1_B32, prevCode, { timestampMs: t0, window: 0 })).toBe(false);
    expect(verifyTotp(SEED_SHA1_B32, prevCode, { timestampMs: t0, window: 1 })).toBe(true);
    expect(verifyTotp(SEED_SHA1_B32, nextCode, { timestampMs: t0, window: 1 })).toBe(true);
    expect(verifyTotp(SEED_SHA1_B32, farCode, { timestampMs: t0, window: 1 })).toBe(false);
    expect(verifyTotp(SEED_SHA1_B32, 'not-a-code', { timestampMs: t0 })).toBe(false);
  });
});
