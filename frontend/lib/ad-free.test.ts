/**
 * AD-FREE & MARKETING-FREE GATE — regression guard.
 *
 * Self-hosted Digby ships strictly as an AI harness and UI framework:
 * no ad-serving libraries, no Google Ads / GA4 tags, no Meta Pixel,
 * no marketing website route group, and no dev-only UI harnesses.
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const FRONTEND_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const WALKED_DIRS = ['app', 'components', 'lib'] as const;

function sources(): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (name.name === 'node_modules' || name.name === '.next' || name.name.startsWith('.')) continue;
      const p = join(dir, name.name);
      if (name.isDirectory()) {
        walk(p);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(name.name) || /\.test\.(ts|tsx)$/.test(name.name)) continue;
      const rel = '/' + p.slice(FRONTEND_ROOT.length).replace(/^\/+/, '').replace(/\\/g, '/');
      out.push({ rel, text: readFileSync(p, 'utf8') });
    }
  };
  for (const dir of WALKED_DIRS) {
    const abs = join(FRONTEND_ROOT, dir);
    if (existsSync(abs)) walk(abs);
  }
  return out;
}

describe('ad-free & marketing-free gate — no ad-tech or marketing site may re-enter', () => {
  const files = sources();

  it('walks every source tree (components/ included)', () => {
    expect([...WALKED_DIRS]).toEqual(['app', 'components', 'lib']);
    expect(files.some((f) => f.rel.startsWith('/components/'))).toBe(true);
  });

  const FORBIDDEN_MARKERS = [
    'securepubads.g.doubleclick.net',
    'googletag.defineSlot',
    'googletag.pubads',
    'enableServices',
    'adsbygoogle',
    'google_ad_client',
    'googletagmanager.com',
    'connect.facebook.net',
    'pub-5522451507419838',
    'G-NK7XPHC7FE',
    'AW-16512038948',
    '4660227547545860',
  ];

  it('no frontend source file loads ad libraries, analytics tags, or hosted tracking IDs', () => {
    const hits = files.flatMap((f) =>
      FORBIDDEN_MARKERS.filter((m) => f.text.includes(m)).map((m) => `${f.rel}: ${m}`),
    );
    expect(hits).toEqual([]);
  });

  it('removed marketing site, tracking components, ads.txt, and dev harness stay gone', () => {
    for (const rel of [
      'public/ads.txt',
      'public/site',
      'app/(site)',
      'app/opengraph-image.tsx',
      'app/GoogleAdsTag.tsx',
      'app/MetaPixel.tsx',
      'app/VisitorAnalytics.tsx',
      'app/dev-accordion-harness',
      'lib/google-ads.ts',
      'lib/meta-pixel.ts',
      'lib/visitor-analytics.ts',
      'lib/site/content.ts',
      'lib/site/cities.ts',
      'lib/site/pricing.ts',
      'lib/site/seo.ts',
      'app/crossmodel',
      'lib/api/crossmodel.ts',
      'app/digby/components/ThinkingAd.tsx',
    ]) {
      expect(existsSync(join(FRONTEND_ROOT, rel)), `${rel} should remain removed`).toBe(false);
    }
  });

  it('root layout mounts no ad or tracking components', () => {
    const layout = readFileSync(join(FRONTEND_ROOT, 'app', 'layout.tsx'), 'utf8');
    expect(layout).not.toContain('GoogleAdsTag');
    expect(layout).not.toContain('MetaPixel');
    expect(layout).not.toContain('VisitorAnalytics');
  });
});
