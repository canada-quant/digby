/**
 * `/api` proxy client-identity forwarding (audit 2026-11-10, frontend-chat-ux
 * #4). The proxy used to forward only auth/body/cookies, so the backend saw
 * the frontend container for every caller: guest geolocation collapsed to the
 * datacenter, per-IP limits shared one bucket, and the X-Digby-Visitor
 * fallback (cookie blocked) never arrived.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { forwardedClientIp, forwardedHeaders } from './proxy-headers';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('forwardedClientIp — trust only the last hop the edge appended', () => {
  it('takes the peer the edge proxy appended, dropping a client-forged prefix', () => {
    // The client sent "1.2.3.4"; Caddy/ALB appended the real peer.
    expect(forwardedClientIp('1.2.3.4, 203.0.113.9')).toBe('203.0.113.9');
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

describe('forwardedHeaders', () => {
  it('forwards the client IP chain and mirrors it into X-Real-IP', () => {
    const out = forwardedHeaders(new Headers({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }));
    expect(out['x-forwarded-for']).toBe('203.0.113.9');
    expect(out['x-real-ip']).toBe('203.0.113.9');
  });

  it('forwards the visitor header (the cookie-blocked fallback) and the request identity headers', () => {
    const out = forwardedHeaders(new Headers({
      'x-forwarded-for': '203.0.113.9',
      'x-digby-visitor': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'user-agent': 'DigbyTest/1.0',
      accept: 'application/json',
    }));
    expect(out['x-digby-visitor']).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(out['user-agent']).toBe('DigbyTest/1.0');
    expect(out.accept).toBe('application/json');
  });

  it('omits what the request did not carry (never invents an address)', () => {
    expect(forwardedHeaders(new Headers())).toEqual({});
    const onlyUa = forwardedHeaders(new Headers({ 'user-agent': 'x' }));
    expect(onlyUa['x-forwarded-for']).toBeUndefined();
    expect(onlyUa['x-real-ip']).toBeUndefined();
  });

  it('the /api route actually applies it to the upstream request', () => {
    const route = read('../app/api/[...path]/route.ts');
    expect(route).toContain("import { forwardedHeaders } from '@/lib/proxy-headers';");
    expect(route).toContain('Object.assign(headers, forwardedHeaders(request.headers));');
  });
});
