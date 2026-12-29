/**
 * Phase 0 UI pins (receipts-backed audit, 2026-09-07).
 *
 * SOURCE-LEVEL pins (the c1-convergence-smoke / dashboard-polish idiom —
 * anchor on stable identifiers, never line numbers):
 *
 * 1. Eleven unscrollable routes: globals.css sets `html, body
 *    { overflow: hidden }` app-wide, so any route whose root is
 *    min-h-screen/min-h-dvh with no inner scroll container clips everything
 *    below the fold with no way to reach it. The fix (the app/login/page.tsx
 *    precedent) makes the root `h-dvh overflow-y-auto` — the root IS the
 *    scroll container, and sticky headers stick because they live inside it.
 *
 * 2. Permissions-Policy microphone=(self): `microphone=()` hard-blocked
 *    navigator.mediaDevices.getUserMedia — the voice-composer fallback path
 *    (Firefox + the Mac app) — for first-party pages too.
 *
 * 3. typescript.ignoreBuildErrors must stay OFF: production builds are the
 *    last gate; shipping with type errors silently is never acceptable.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

/** Every route the audit found unreachable below the fold. `stickyHeader`
 *  routes must keep the header INSIDE the scroll container to keep sticking. */
const ROUTES: { rel: string; stickyHeader: boolean }[] = [
  { rel: './privacy/page.tsx', stickyHeader: true },
  { rel: './terms/page.tsx', stickyHeader: true },
  { rel: './digby/shared/chat/[token]/page.tsx', stickyHeader: true },
  { rel: './digby/shared/project/[token]/page.tsx', stickyHeader: true },
  { rel: './help/help-doc.tsx', stickyHeader: true },
  { rel: './help/help-index.tsx', stickyHeader: true },
  { rel: './digby/files/page.tsx', stickyHeader: true },
  { rel: './digby/projects/[id]/page.tsx', stickyHeader: true },
  // /admin adopted the banner-proof fixed viewport shell (pinned in management-shell.pins.test.ts).
];

const SCROLL_ROOT = 'h-dvh overflow-y-auto';

describe('Phase 0 — routes must own their scroll (html/body scroll is disabled app-wide)', () => {
  for (const { rel, stickyHeader } of ROUTES) {
    describe(rel, () => {
      const src = read(rel);

      it('has an h-dvh + overflow-y-auto scroll container', () => {
        expect(src).toContain(SCROLL_ROOT);
      });

      it('does not regress the main root back to a scroll-less min-h-screen/min-h-dvh shell', () => {
        // Loading/error early-returns may keep min-h-screen (a centered spinner
        // never overflows); the pin is that the scroll container exists AND the
        // root class string it replaced is gone.
        expect(src).not.toContain('"min-h-screen bg-background');
        expect(src).not.toContain('"min-h-dvh bg-background');
      });

      if (stickyHeader) {
        it('keeps the sticky header INSIDE the scroll container (after it in source)', () => {
          const container = src.indexOf(SCROLL_ROOT);
          const sticky = src.indexOf('sticky top-0', container);
          expect(container).toBeGreaterThanOrEqual(0);
          expect(sticky).toBeGreaterThan(container);
        });
      }
    });
  }
});

describe('Phase 0 — next.config.ts pins', () => {
  const config = read('../next.config.ts');

  it('Permissions-Policy allows first-party microphone (voice composer) and location, and nothing more', () => {
    expect(config).toContain(
      "{ key: 'Permissions-Policy', value: 'geolocation=(self), microphone=(self), camera=(), payment=()' }",
    );
    // The old hard-block shapes must not come back: an EMPTY allowlist makes
    // the browser refuse the API outright with no prompt and no visible error.
    expect(config).not.toContain('microphone=()');
    expect(config).not.toContain('geolocation=()');
  });

  it('production builds are type-checked (ignoreBuildErrors stays off)', () => {
    expect(config).toContain('ignoreBuildErrors: false');
    expect(config).not.toContain('ignoreBuildErrors: true');
  });
});
