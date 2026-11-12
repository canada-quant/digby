/**
 * Drift guard for the request-time city gate (L2/R2–R7).
 *
 * `frontend/proxy.ts` 404s the generated city pages on a self-host because they
 * are statically prerendered and therefore bake the BUILD-time instance kind —
 * an image-pull install sets DIGBY_INSTANCE only at runtime, so the build-time
 * gate cannot reach it (measured on a prod-built image started with
 * DIGBY_INSTANCE=selfhost: `/ai-legal-victoria` returned 200 and still served
 * "AWS Canada Central").
 *
 * The proxy cannot import the 2,900-line content module, so it uses a pattern
 * instead. This suite is what keeps that pattern honest:
 *
 *   · it must match EVERY generated city slug, and
 *   · it must match NO core page.
 *
 * A new city market — or a core page that happens to look like one — fails here
 * rather than silently staying published on a self-host (or silently vanishing
 * from Cloud).
 */

import { describe, expect, it } from 'vitest';
import { SITE_PAGES } from './content';
import { GATED_CITY_PAGE_RE, isGatedCityPath } from './gated-city-slugs';

/** Generated city × sector pages (group 'local'); core pages are everything else. */
const cityPages = SITE_PAGES.filter((p) => p.group === 'local');
const corePages = SITE_PAGES.filter((p) => p.group !== 'local');

describe('request-time city gate pattern', () => {
  it('matches all 30 generated city pages, with no exceptions', () => {
    const city = cityPages.map((p) => `/${p.slug}`);
    expect(city).toHaveLength(30);
    const missed = city.filter((p) => !isGatedCityPath(p));
    expect(missed).toEqual([]);
  });

  it('matches NO hand-written core page (the gate must not hide real pages)', () => {
    const core = corePages.map((p) => `/${p.slug}`);
    const wronglyGated = core.filter((p) => isGatedCityPath(p));
    expect(wronglyGated).toEqual([]);
    // Sanity: the core set is actually populated, so the assertion above is not
    // vacuously true.
    expect(core.length).toBeGreaterThan(10);
  });

  it('does not gate app routes, the help centre or the legal pages', () => {
    for (const p of ['/account', '/projects', '/help', '/privacy', '/terms', '/', '/login']) {
      expect(isGatedCityPath(p), p).toBe(false);
    }
  });

  it('the pattern is anchored (a city slug inside a longer path is not gated)', () => {
    // `/ai-legal-victoria` is gated; `/x/ai-legal-victoria` must not be, or the
    // proxy would 404 a nested path that is not a city page.
    expect(GATED_CITY_PAGE_RE.test('/x/ai-legal-victoria')).toBe(false);
    expect(isGatedCityPath('/ai-legal-victoria')).toBe(true);
  });
});