/**
 * Drift guard for the request-time city gate (L2/R2–R7).
 *
 * `frontend/proxy.ts` 404s the generated city pages on a self-host because they
 * are statically prerendered and therefore bake the BUILD-time instance kind —
 * an image-pull install sets DIGBY_INSTANCE only at runtime, so the build-time
 * gate cannot reach it. The proxy cannot import the 2,900-line content module,
 * so it uses a pattern instead. This suite is what keeps that pattern honest:
 *
 *   · it must match EVERY generated city slug, and
 *   · it must match NO core page.
 *
 * A new city market — or a core page that happens to look like one — fails here
 * rather than silently staying published on a self-host (or silently vanishing
 * from Cloud).
 */

import { describe, expect, it } from 'vitest';
import { cityPages } from './cities';
import { CORE_SITE_PAGES } from './content';
import { GATED_CITY_PAGE_RE, isGatedCityPath } from './gated-city-slugs';

describe('request-time city gate pattern', () => {
  it('matches all 30 generated city pages, with no exceptions', () => {
    const city = cityPages().map((p) => `/${p.slug}`);
    expect(city).toHaveLength(30);
    const missed = city.filter((p) => !isGatedCityPath(p));
    expect(missed).toEqual([]);
  });

  it('matches NO hand-written core page (the gate must not hide real pages)', () => {
    const core = CORE_SITE_PAGES.map((p) => `/${p.slug}`);
    const wronglyGated = core.filter((p) => isGatedCityPath(p));
    expect(wronglyGated).toEqual([]);
    // Sanity: the core set is actually populated, so the assertion above is not
    // vacuously true.
    expect(core.length).toBeGreaterThan(10);
  });

  it('does not gate app routes, the help centre or the legal pages', () => {
    for (const p of ['/', '/privacy', '/terms', '/help', '/help/self-host', '/digby', '/account', '/learn/where-your-data-goes']) {
      expect(isGatedCityPath(p), p).toBe(false);
    }
  });

  it('gates the shipped city pages and ONLY them (prefix-decoders and trailing paths are not city pages)', () => {
    // `ai-legal-` alone, a trailing segment, or a query string must not slip
    // through the pattern.
    for (const p of ['/ai-legal-', '/ai-legal-victoria/extra', '/ai-legal', '/ai-legal-victoria-copy']) {
      expect(isGatedCityPath(p), p).toBe(p === '/ai-legal-victoria-copy');
    }
  });

  it('is anchored at the path start (a nested match is not a city page)', () => {
    expect(GATED_CITY_PAGE_RE.test('/deep/ai-legal-victoria')).toBe(false);
  });
});
