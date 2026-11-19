/**
 * The social-card host line (review D1/D2, 2026-11-11).
 *
 * WHY THIS FILE EXISTS: `ogHost()` in lib/site/og.tsx called a bare
 * `resolveSiteUrl()`, whose default argument was `{}`. It therefore ALWAYS
 * returned the shipped default, so every self-host's Open Graph / Twitter card
 * kept saying "digby.ai" while the PR claimed that row was rewired. Nothing
 * tested og.tsx, which is why CI stayed green. These pins close both holes:
 * the resolver must read the live env when given no argument, and the OG host
 * must follow it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DEFAULT_SITE_URL, resolveSiteUrl } from '@/lib/branding';
import { ogHost } from './og';

const KEYS = ['NEXT_PUBLIC_SITE_URL', 'SELFHOST_PUBLIC_URL', 'FRONTEND_URL'] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** The real ogHost() from lib/site/og.tsx — imported, not mirrored (review
 *  round 4 note): a local re-implementation would stay green if the production
 *  copy were re-hardcoded to digby.ai. */

describe('ogHost — the social-card host follows the instance, not a hardcoded default', () => {
  it('unset ⇒ digby.ai (the production/shipped guarantee)', () => {
    expect(ogHost()).toBe('digby.ai');
    expect(resolveSiteUrl()).toBe(DEFAULT_SITE_URL);
  });

  it("a self-host's own host reaches the card (the exact D1 regression)", () => {
    process.env.SELFHOST_PUBLIC_URL = 'https://acme.example';
    expect(ogHost()).toBe('acme.example');
  });

  it('NEXT_PUBLIC_SITE_URL wins over the API origin', () => {
    process.env.SELFHOST_PUBLIC_URL = 'https://other.example';
    process.env.NEXT_PUBLIC_SITE_URL = 'https://site.acme.example';
    expect(ogHost()).toBe('site.acme.example');
  });

  it('resolveSiteUrl with NO argument reads the live env (the footgun that caused D1)', () => {
    // If this ever reverts to `env: BrandingEnv = {}`, this fails — which is the
    // whole point: a forgotten argument must not silently mean "production".
    process.env.SELFHOST_PUBLIC_URL = 'https://acme.example';
    expect(resolveSiteUrl()).toBe('https://acme.example');
  });
});