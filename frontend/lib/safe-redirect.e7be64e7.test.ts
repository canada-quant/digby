import { describe, it, expect } from 'vitest';
import { safeRedirectTarget } from './safe-redirect';

/**
 * Ticket e7be64e7 review, D6 — the login page feeds `?redirect=` straight into
 * `router.push()`. These cases are the ones that turn a login page into an open
 * redirect; each must fall back to the root rather than be followed.
 *
 * Mutation check: reverting to `searchParams.get('redirect') || '/'` (no
 * validation) fails the 'absolute' and 'protocol-relative' cases.
 */
describe('safeRedirectTarget (open-redirect guard, D6)', () => {
  it('keeps a same-origin path-absolute target', () => {
    expect(safeRedirectTarget('/crossmodel?chatId=abc')).toBe('/crossmodel?chatId=abc');
    expect(safeRedirectTarget('/account')).toBe('/account');
    expect(safeRedirectTarget('/')).toBe('/');
  });

  it('refuses an absolute URL to another origin', () => {
    expect(safeRedirectTarget('https://evil.example/steal')).toBe('/');
    expect(safeRedirectTarget('http://evil.example')).toBe('/');
  });

  it('refuses a protocol-relative URL (//host is off-origin despite the leading slash)', () => {
    expect(safeRedirectTarget('//evil.example/steal')).toBe('/');
  });

  it('refuses non-http schemes', () => {
    expect(safeRedirectTarget('javascript:alert(1)')).toBe('/');
    expect(safeRedirectTarget('data:text/html,<script>alert(1)</script>')).toBe('/');
  });

  it('refuses a backslash-normalised authority (browsers treat /\\evil.example as //evil.example)', () => {
    expect(safeRedirectTarget('/\\evil.example')).toBe('/');
  });

  it('refuses control characters that a browser could normalise away', () => {
    expect(safeRedirectTarget('/\tevil')).toBe('/');
    expect(safeRedirectTarget('/\u0000evil')).toBe('/');
  });

  it('falls back when the param is absent, empty or not a string', () => {
    expect(safeRedirectTarget(null)).toBe('/');
    expect(safeRedirectTarget(undefined)).toBe('/');
    expect(safeRedirectTarget('')).toBe('/');
    expect(safeRedirectTarget(['/a', '/b'])).toBe('/');
  });

  it('honours a caller-supplied fallback', () => {
    expect(safeRedirectTarget('https://evil.example', '/crossmodel')).toBe('/crossmodel');
  });
});