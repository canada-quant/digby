/**
 * Trusted-proxy client-IP derivation — behavioural fixtures
 * (goal 6c5459d9, todos 055b00d4 + 44de011d, 2026-11-09).
 *
 * WHY A DEDICATED FILE. `middleware/client-ip.ts` is the single leaf every
 * ban-attribution surface reads: the denylist IP guard, the login-failure path
 * (error-handler) and the JWT spike-sample path (auth-signal). Until now it was
 * covered only by a SOURCE-REGEX pin in
 * `fleet/deploy-healthcheck-probe.4a8fcbde.pin.test.ts` — which asserts the
 * file CONTAINS `chain[chain.length - hops]` and does not contain `parts[0]`.
 * A regex like that passes on a file that contains the right string and still
 * derives the wrong address, so it pins the TEXT and not the BEHAVIOUR. These
 * fixtures call the function and assert what it returns.
 *
 * THE ATTACK THESE EXIST FOR. Behind ALB → nginx → Express, the trusted proxies
 * APPEND to X-Forwarded-For; anything to the LEFT of the rightmost trusted hop
 * is client-supplied and therefore forgeable. A client that prepends
 * `9.9.9.9, ` to its own header must NOT be able to shift the address the
 * platform holds it to — otherwise every ban is evadable by editing one header,
 * and worse, an attacker can attribute their traffic to a victim's address.
 *
 * Every address here is DISPOSABLE (RFC 5737 documentation ranges and RFC 1918
 * / RFC 4193 private ranges). Nothing points at a real host.
 */

import { peelClientIp, isPrivateOrLoopback } from './client-ip';

/** A request-shaped object — only the three fields peelClientIp reads. */
function req(xff: string | string[] | undefined, ip = '10.0.0.12') {
  const headers: Record<string, unknown> = {};
  if (xff !== undefined) headers['x-forwarded-for'] = xff;
  return { headers, socket: {}, ip } as any;
}

const ORIGINAL = process.env.QUOTA_TRUSTED_PROXY_HOPS;

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.QUOTA_TRUSTED_PROXY_HOPS;
  else process.env.QUOTA_TRUSTED_PROXY_HOPS = ORIGINAL;
});

// ── 1. The hop count is a hard precondition: unset or nonsense ⇒ no subject ──

describe('hop count — never guesses a subject when the deployment has not declared its proxy depth', () => {
  it('returns undefined when QUOTA_TRUSTED_PROXY_HOPS is unset', () => {
    delete process.env.QUOTA_TRUSTED_PROXY_HOPS;
    // An unconfigured box must not attribute anything: picking a position here
    // would be a coin-flip between the caller and an ALB node.
    expect(peelClientIp(req('203.0.113.7, 10.0.0.12'))).toBeUndefined();
  });

  it.each([
    ['0', 'zero'],
    ['-1', 'negative'],
    ['1.5', 'fractional'],
    ['two', 'non-numeric'],
    ['', 'empty string'],
  ])('returns undefined for hops=%j (%s)', (value) => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = value as string;
    expect(peelClientIp(req('203.0.113.7, 10.0.0.12'))).toBeUndefined();
  });
});

// ── 2. THE forgery case ─────────────────────────────────────────────────────

describe('spoofed-header rejection — a prepended hop cannot move the subject', () => {
  it('derives the APPENDED hop, not the client-forged first hop', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    // Client sends: "9.9.9.9, " + what it actually looks like to nginx.
    const derived = peelClientIp(req('9.9.9.9, 203.0.113.7, 10.0.0.12'));
    expect(derived).toBe('203.0.113.7');
    // The two-sided half: the forged address must not be the answer. A
    // `parts[0]` regression passes the line above only if it also fails here.
    expect(derived).not.toBe('9.9.9.9');
  });

  it('ignores arbitrarily many prepended forged hops', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    const derived = peelClientIp(req('1.1.1.1, 8.8.8.8, 9.9.9.9, 203.0.113.7, 10.0.0.12'));
    expect(derived).toBe('203.0.113.7');
  });

  it('with hops=1 reads the rightmost entry (the immediate peer), not the leftmost', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '1';
    expect(peelClientIp(req('9.9.9.9, 203.0.113.7'))).toBe('203.0.113.7');
  });

  it('reports the SAME subject when only the forged prefix changes', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    const a = peelClientIp(req('203.0.113.7, 10.0.0.12'));
    const b = peelClientIp(req('1.2.3.4, 203.0.113.7, 10.0.0.12'));
    const c = peelClientIp(req('5.6.7.8, 9.9.9.9, 203.0.113.7, 10.0.0.12'));
    // Ban-evasion by prepending: all three are the same client.
    expect(a).toBe('203.0.113.7');
    expect(b).toBe(a);
    expect(c).toBe(a);
  });
});

// ── 3. Short / malformed chains ─────────────────────────────────────────────

describe('chain shape — a chain shorter than the declared depth yields no subject', () => {
  it('returns undefined when the chain has fewer entries than hops', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    expect(peelClientIp(req('203.0.113.7'))).toBeUndefined();
  });

  it('returns undefined when the header is absent', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    expect(peelClientIp(req(undefined))).toBeUndefined();
  });

  it('trims whitespace and drops empty entries rather than counting them as hops', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    // " , " entries would shift the index if counted; they must not be.
    expect(peelClientIp(req(' 9.9.9.9 , 203.0.113.7 ,, 10.0.0.12 '))).toBe('203.0.113.7');
  });

  it('joins an array-valued x-forwarded-for (Express can hand back an array)', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    expect(peelClientIp(req(['9.9.9.9', '203.0.113.7, 10.0.0.12']))).toBe('203.0.113.7');
  });

  it('does NOT fall back to req.ip — behind the ALB that is a rotating node address', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    // req.ip is set to a plausible ALB node; the header is missing. Returning
    // req.ip here would make ALB node rotation read as attacker IP rotation.
    expect(peelClientIp(req(undefined, '10.0.0.12'))).toBeUndefined();
    expect(peelClientIp(req(undefined, '198.51.100.9'))).toBeUndefined();
  });
});

// ── 4. Private / loopback is never a subject ────────────────────────────────

describe('private + loopback candidates are never subjects', () => {
  it('returns undefined when the derived candidate is private', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    // A fully internal chain: no client to recover, so no ban subject.
    expect(peelClientIp(req('10.9.9.9, 10.0.0.12'))).toBeUndefined();
  });

  it('returns undefined for a loopback candidate', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    expect(peelClientIp(req('127.0.0.1, 10.0.0.12'))).toBeUndefined();
  });

  it('still returns a PUBLIC candidate (the guard must not be a universal opt-out)', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    expect(peelClientIp(req('198.51.100.9, 10.0.0.12'))).toBe('198.51.100.9');
  });
});

// ── 5. IPv6 is carried through unchanged (no lossy v4 rewrite) ──────────────

describe('IPv6', () => {
  it('returns a public IPv6 candidate verbatim', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    expect(peelClientIp(req('2001:db8::1, 10.0.0.12'))).toBe('2001:db8::1');
  });

  it('treats a private IPv6 candidate as no subject', () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    expect(peelClientIp(req('fd00::5, 10.0.0.12'))).toBeUndefined();
  });
});

// ── 6. isPrivateOrLoopback: both sides of every range boundary ──────────────
//
// Each range is checked IN and just OUTSIDE. A one-sided table passes on an
// off-by-one mask that over-matches (e.g. 172.32.0.1 read as private, which
// would silently make a real external client unbannable).

describe('isPrivateOrLoopback — range boundaries', () => {
  it.each([
    ['10.0.0.1', true, 'RFC1918 10/8'],
    ['10.255.255.254', true, 'RFC1918 10/8 top'],
    ['172.16.0.1', true, 'RFC1918 172.16/12 low'],
    ['172.31.255.254', true, 'RFC1918 172.16/12 high'],
    ['172.32.0.1', false, 'just ABOVE 172.16/12 — must stay public'],
    ['172.15.255.254', false, 'just BELOW 172.16/12 — must stay public'],
    ['192.168.1.1', true, 'RFC1918 192.168/16'],
    ['192.169.0.1', false, 'just above 192.168/16'],
    ['127.0.0.1', true, 'loopback'],
    ['169.254.10.10', true, 'link-local'],
    ['169.253.0.1', false, 'just below link-local'],
  ])('IPv4 %s → %s (%s)', (ip, expected) => {
    expect(isPrivateOrLoopback(ip)).toBe(expected);
  });

  it.each([
    ['100.64.0.1', true, 'CGNAT low'],
    ['100.127.255.255', true, 'CGNAT high — last address in 100.64/10'],
    ['100.63.255.254', false, 'just below CGNAT'],
    ['100.128.0.1', false, 'just above CGNAT'],
  ])('CGNAT %s → %s (%s)', (ip, expected) => {
    expect(isPrivateOrLoopback(ip)).toBe(expected);
  });

  it.each([
    ['198.18.0.1', true, 'benchmarking low'],
    ['198.19.255.254', true, 'benchmarking high'],
    ['198.17.255.254', false, 'just below benchmarking'],
    ['198.20.0.1', false, 'just above benchmarking'],
  ])('benchmark range %s → %s (%s)', (ip, expected) => {
    expect(isPrivateOrLoopback(ip)).toBe(expected);
  });

  it.each([
    ['::1', true, 'v6 loopback'],
    ['fe80::1', true, 'v6 link-local'],
    ['fd00::1', true, 'v6 unique-local (fd)'],
    ['fc00::1', true, 'v6 unique-local (fc)'],
    ['2001:db8::1', false, 'v6 documentation range is PUBLIC (deliberately unbannable-proof)'],
  ])('IPv6 %s → %s (%s)', (ip, expected) => {
    expect(isPrivateOrLoopback(ip)).toBe(expected);
  });

  it('treats a documentation-range IPv4 address as PUBLIC (fixtures stay bannable)', () => {
    // 203.0.113.0/24 is RFC 5737. It is not private, so a fixture banned on it
    // is a real subject — which is exactly what the denylist fixtures need.
    expect(isPrivateOrLoopback('203.0.113.7')).toBe(false);
  });
});