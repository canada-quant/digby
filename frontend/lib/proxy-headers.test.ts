/**
 * `/api` proxy client-identity forwarding (audit 2026-11-10, frontend-chat-ux
 * #4). The proxy used to forward only auth/body/cookies, so the backend saw the
 * frontend container for every caller: guest geolocation collapsed to the
 * datacenter, per-IP limits shared one bucket, and the X-Digby-Visitor
 * fallback (cookie blocked) never arrived.
 *
 * ── WHAT THE ADVERSARIAL REVIEW ADDED (2026-11-11) ─────────────────────────
 * The reviewer executed a spoofing matrix against the rightmost-hop rule and
 * confirmed it: forged prefixes, a spoofed X-Real-IP and a four-hop chain all
 * still yielded the edge-observed address, so the DEFAULT MUST NOT WEAKEN. It
 * also executed two gaps, both pinned below:
 *   · M1 — no trust-depth knob: hard-coded "last hop" cannot express a
 *     deployment with two appending proxies (CDN + ALB).
 *   · M2 — no validation: `unknown`, `not-an-ip` and `203.0.113.9:1234` were
 *     forwarded verbatim, so one client could mint several identity keys.
 *
 * The first describe-block is the regression net for the verified behaviour;
 * it deliberately restates the reviewer's own executed cases.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  forwardedClientIp,
  forwardedHeaders,
  normalizeIp,
  trustedProxyHops,
} from './proxy-headers';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('forwardedClientIp — the verified default (one trusted edge) is unchanged', () => {
  it('takes the peer the edge proxy appended, dropping a client-forged prefix', () => {
    // The client sent "1.2.3.4"; Caddy/ALB appended the real peer.
    expect(forwardedClientIp('1.2.3.4, 203.0.113.9')).toBe('203.0.113.9');
  });

  it('ignores a long forged prefix (the reviewer\'s four-hop case)', () => {
    expect(forwardedClientIp('9.9.9.9, 8.8.8.8, 7.7.7.7, 203.0.113.9')).toBe('203.0.113.9');
  });

  it('keeps a single-entry chain (the normal ALB / Next socket case)', () => {
    expect(forwardedClientIp('203.0.113.9')).toBe('203.0.113.9');
  });

  it('normalizes whitespace and empty entries', () => {
    expect(forwardedClientIp(' 198.51.100.7 ,  , ')).toBe('198.51.100.7');
    expect(forwardedClientIp('')).toBeNull();
    expect(forwardedClientIp(null)).toBeNull();
    expect(forwardedClientIp(undefined)).toBeNull();
  });

  it('falls back to X-Real-IP when the edge sent no X-Forwarded-For', () => {
    expect(forwardedClientIp(null, '203.0.113.10')).toBe('203.0.113.10');
    expect(forwardedClientIp(undefined, '   ')).toBeNull();
  });
});

describe('forwardedClientIp — configurable trust depth (review M1)', () => {
  it('counting back N hops reaches the client behind N appending proxies', () => {
    // CDN saw 198.51.100.4, ALB saw the CDN, Next saw the ALB. With two trusted
    // proxies the real client is two from the right — NOT the CDN.
    const chain = '1.2.3.4, 198.51.100.4, 203.0.113.9';
    expect(forwardedClientIp(chain, null, 1)).toBe('203.0.113.9'); // wrong but documented default
    expect(forwardedClientIp(chain, null, 2)).toBe('198.51.100.4'); // the client
    expect(forwardedClientIp(chain, null, 3)).toBe('1.2.3.4');
  });

  it('a chain shorter than the trust depth yields NO identity, never a client-claimed one', () => {
    // The whole chain is client-supplied: trusting 3 hops must not fall back to
    // the leftmost (forgeable) entry.
    expect(forwardedClientIp('1.2.3.4', null, 3)).toBeNull();
    expect(forwardedClientIp('1.2.3.4, 5.6.7.8', null, 3)).toBeNull();
  });

  it('hops=0 disables IP forwarding entirely (no proxy, nothing is trustworthy)', () => {
    expect(forwardedClientIp('203.0.113.9', '203.0.113.9', 0)).toBeNull();
  });

  it('trustedProxyHops reads the env, defaults to 1, and never fails OPEN', () => {
    expect(trustedProxyHops({})).toBe(1);
    expect(trustedProxyHops({ DIGBY_TRUSTED_PROXY_HOPS: '' })).toBe(1);
    expect(trustedProxyHops({ DIGBY_TRUSTED_PROXY_HOPS: '2' })).toBe(2);
    expect(trustedProxyHops({ DIGBY_TRUSTED_PROXY_HOPS: '0' })).toBe(0);
    // Garbage must fall back to the verified default, never to unbounded trust.
    expect(trustedProxyHops({ DIGBY_TRUSTED_PROXY_HOPS: 'all' })).toBe(1);
    expect(trustedProxyHops({ DIGBY_TRUSTED_PROXY_HOPS: '-1' })).toBe(1);
    expect(trustedProxyHops({ DIGBY_TRUSTED_PROXY_HOPS: '1.5' })).toBe(1);
    expect(trustedProxyHops({ DIGBY_TRUSTED_PROXY_HOPS: '999' })).toBe(1);
  });
});

describe('normalizeIp — validation (review M2)', () => {
  it('accepts real IPv4 and IPv6 literals', () => {
    expect(normalizeIp('203.0.113.9')).toBe('203.0.113.9');
    expect(normalizeIp('0.0.0.0')).toBe('0.0.0.0');
    expect(normalizeIp('255.255.255.255')).toBe('255.255.255.255');
    expect(normalizeIp('2001:db8::2')).toBe('2001:db8::2');
    expect(normalizeIp('::1')).toBe('::1');
    expect(normalizeIp('2001:DB8::2')).toBe('2001:db8::2'); // case-folded
  });

  it('rejects everything that is not an address (the executed gap)', () => {
    for (const bad of ['unknown', 'not-an-ip', 'localhost', '1.2.3', '256.1.1.1', '01.2.3.4', '1.2.3.4.5', '', '   ']) {
      expect(normalizeIp(bad), `expected ${JSON.stringify(bad)} to be rejected`).toBeNull();
    }
  });

  it('strips a trailing port so one client keeps ONE identity key', () => {
    expect(normalizeIp('203.0.113.9:1234')).toBe('203.0.113.9');
    expect(normalizeIp('[2001:db8::2]:443')).toBe('2001:db8::2');
    expect(normalizeIp('[2001:db8::2]')).toBe('2001:db8::2');
  });

  it('collapses an IPv4-mapped IPv6 address onto its v4 identity', () => {
    expect(normalizeIp('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(normalizeIp('::FFFF:203.0.113.9')).toBe('203.0.113.9');
  });

  it('drops an IPv6 zone id (not part of the address identity)', () => {
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1');
  });
});

describe('forwardedHeaders', () => {
  it('forwards the client IP chain and mirrors it into X-Real-IP', () => {
    const out = forwardedHeaders(new Headers({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }), 1);
    expect(out['x-forwarded-for']).toBe('203.0.113.9');
    expect(out['x-real-ip']).toBe('203.0.113.9');
  });

  it('forwards the visitor header (the cookie-blocked fallback) and the request identity headers', () => {
    const out = forwardedHeaders(new Headers({
      'x-forwarded-for': '203.0.113.9',
      'x-digby-visitor': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'user-agent': 'DigbyTest/1.0',
      accept: 'application/json',
    }), 1);
    expect(out['x-digby-visitor']).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(out['user-agent']).toBe('DigbyTest/1.0');
    expect(out.accept).toBe('application/json');
  });

  it('omits what the request did not carry (never invents an address)', () => {
    expect(forwardedHeaders(new Headers(), 1)).toEqual({});
    const onlyUa = forwardedHeaders(new Headers({ 'user-agent': 'x' }), 1);
    expect(onlyUa['x-forwarded-for']).toBeUndefined();
    expect(onlyUa['x-real-ip']).toBeUndefined();
  });

  it('drops an unparseable address rather than forwarding an attacker string', () => {
    const out = forwardedHeaders(new Headers({ 'x-forwarded-for': 'not-an-ip' }), 1);
    expect(out['x-forwarded-for']).toBeUndefined();
    expect(out['x-real-ip']).toBeUndefined();
  });

  it('a deployment with two appending proxies forwards the true client', () => {
    const out = forwardedHeaders(
      new Headers({ 'x-forwarded-for': '1.2.3.4, 198.51.100.4, 203.0.113.9' }),
      2,
    );
    expect(out['x-forwarded-for']).toBe('198.51.100.4');
    expect(out['x-real-ip']).toBe('198.51.100.4');
  });

  it('the /api route actually applies it, with the configured depth', () => {
    const route = read('../app/api/[...path]/route.ts');
    expect(route).toContain("import { forwardedHeaders, trustedProxyHops } from '@/lib/proxy-headers';");
    expect(route).toContain('Object.assign(headers, forwardedHeaders(request.headers, trustedProxyHops()));');
  });
});
