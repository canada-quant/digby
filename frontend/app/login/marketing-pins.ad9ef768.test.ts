/**
 * Ticket ad9ef768 — login-page marketing surface + contact-address migration.
 *
 * SOURCE-LEVEL pins (the phase0-ui-pins / ui-polish-pins idiom: readFileSync +
 * toContain on stable identifiers, never line numbers). The login page is a
 * 'use client' component behind useRouter/useSearchParams — no jsdom, no
 * next/navigation mock precedent in this repo — so its marketing surface is
 * pinned at source level, exactly like the auth pins already in
 * ui-polish-pins.test.ts.
 *
 * 1. The marketing panel keeps the brand headline, gains the differentiator
 *    subhead, renders the seven feature cards (each claim repo-verifiable —
 *    see the LOGIN_FEATURES docblock in page.tsx), and owns its scroll so the
 *    taller grid cannot clip on short viewports.
 * 2. The auth surface is untouched: the login/signup handlers and their
 *    single authApi calls are still there, marketing added no auth logic.
 * 3. Contact addresses: the whole frontend source tree is walked and must
 *    contain NONE of the legacy contact addresses (help@ / hello@ /
 *    support@ / contact@digby.ai) — the site address is digby@digby.ai
 *    (owner directive 2026-09-25). The mobile SUPPORT_EMAIL surfaces are
 *    pinned the same way.
 *
 * A failing pin is a regression to fix in the page, not a test to weaken.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { legalOperator } from '@/lib/site/legal';
import { resolveContactEmail } from '@/lib/branding';
import { enCA } from '@/lib/i18n/catalogs/en-CA';

const LOGIN_PAGE = fileURLToPath(new URL('./page.tsx', import.meta.url));
const FRONTEND_ROOT = fileURLToPath(new URL('../..', import.meta.url));
// test file lives at <repo>/frontend/app/login/ — repo root is three dirs up.
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const read = (abs: string): string => readFileSync(abs, 'utf8');

const page = read(LOGIN_PAGE);
// SEC-8 i18n: the page's visible copy moved into the auth catalog — `copy` is
// the page source plus its en-CA strings, so the claims below stay pinned to
// exactly the same English text.
const copy = `${page}\n${Object.values(enCA.auth).join('\n')}`;

/** The seven marketing cards (titles pin the card set without pinning layout). */
const CARD_TITLES = [
  'The whole AI council',
  'Learns who you are',
  'Canvas workspace',
  'Projects & knowledge',
  'Coding sessions that ship',
  'A fleet while you sleep',
  'Works inside your tools',
];

describe('Login marketing surface (ticket ad9ef768)', () => {
  it('keeps the brand headline and lands the differentiator subhead', () => {
    // The headline is the branding core's default tagline (2026-11-05, todo
    // d2d32b57): a self-hosted operator replaces it with DIGBY_BRAND_TAGLINE,
    // so the pin is "the panel renders branding.tagline, and the shipped
    // default is still the owner's headline" — never a page-local literal.
    expect(page).toContain('{branding.tagline}');
    expect(read(fileURLToPath(new URL('../../lib/branding/index.ts', import.meta.url)))).toContain(
      "tagline: 'Ask once. Get the best of every AI.'"
    );
    expect(page).toContain("{t('panelPitch')}");
    expect(copy).toContain(
      'One question, every frontier model, one blended answer — with long-running coding sessions that ship real PRs.'
    );
  });

  it('declares all seven feature cards (the 4 originals + coding sessions, fleet, integrations)', () => {
    expect(page).toContain('const LOGIN_FEATURES');
    for (const title of CARD_TITLES) {
      expect(copy, `feature card missing: ${title}`).toContain(title);
    }
  });

  it('lays the cards out as a grid with the integrations card spanning both columns', () => {
    expect(page).toContain('grid grid-cols-2 gap-3');
    expect(page).toContain("wide ? ' col-span-2' : ''");
  });

  it('the branding panel owns its scroll so the taller grid cannot clip (short-viewport QA)', () => {
    // Same idiom as the right column (ui-polish-pins pins that one):
    // min-h-full + justify-center inside a flex-1 min-h-0 scroll wrapper.
    expect(page).toContain('relative z-10 flex-1 min-h-0 overflow-y-auto');
    expect(page).toContain('flex min-h-full flex-col items-center justify-center');
  });

  it('trust strip carries only repo-verifiable claims', () => {
    // L2 decoupling (todo 3c01f38c). This pin used to assert
    // 'Self-hostable — MIT licensed' and 'Live at digby.ai'. Neither survived
    // contact with the repo: the LICENSE is AGPL-3.0 (so "MIT" was simply
    // false), and naming digby.ai is not a claim a self-hosted operator can
    // make about their own instance. The strip now says only what is true of
    // ANY instance — keep it that way: a claim here must be checkable by
    // reading this repository.
    expect(copy).toContain('Self-hostable — AGPL-3.0');
    expect(copy).toContain('Frontier & open-source models');
    // The two removed claims must not creep back (in the page OR its catalog).
    expect(copy).not.toContain('MIT licensed');
    expect(copy).not.toContain('Live at digby.ai');
  });
});

describe('Login auth surface untouched (ticket ad9ef768 constraint)', () => {
  it('login/signup handlers and their single authApi calls are intact', () => {
    expect(page).toContain('const handleLogin = async');
    expect(page).toContain('const handleSignup = async');
    expect(page).toContain('await authApi.login(');
    expect(page).toContain('await authApi.register(');
    // Marketing must not have added auth API calls: exactly one of each.
    expect(page.split('authApi.login(').length - 1).toBe(1);
    expect(page.split('authApi.register(').length - 1).toBe(1);
  });
});

// ── contact-address migration ────────────────────────────────────────────────

/** Legacy contact addresses the owner retired in favour of digby@digby.ai. */
const LEGACY_ADDRESSES = [
  'help@digby.ai',
  'hello@digby.ai',
  'support@digby.ai',
  'contact@digby.ai',
];

/** Text extensions worth scanning (skips binaries in public/ and lockfiles). */
const TEXT_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.md', '.mdx',
  '.css', '.html', '.txt', '.yml', '.yaml', '.xml', '.svg',
]);

const SKIP_DIRS = new Set(['node_modules', '.next', '__snapshots__', '.git']);

/** Recursively collect text-file paths under root. */
function collectTextFiles(root: string, out: string[] = []): string[] {
  for (const name of readdirSync(root)) {
    const abs = join(root, name);
    const st = statSync(abs);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      collectTextFiles(abs, out);
    } else {
      const dot = name.lastIndexOf('.');
      const ext = dot >= 0 ? name.slice(dot).toLowerCase() : '';
      // Test files legitimately NAME the banned literals (this pin does);
      // package-lock.json is generated. Neither is user-facing source.
      if (TEXT_EXT.has(ext) && !/\.test\.[cm]?[jt]sx?$/.test(name) && name !== 'package-lock.json') {
        out.push(abs);
      }
    }
  }
  return out;
}

describe('Contact-address migration — digby@digby.ai everywhere (ticket ad9ef768)', () => {
  it('no legacy contact address (help@/hello@/support@/contact@digby.ai) anywhere in frontend source', () => {
    const offenders: string[] = [];
    for (const abs of collectTextFiles(FRONTEND_ROOT)) {
      const src = read(abs);
      const lower = src.toLowerCase();
      for (const legacy of LEGACY_ADDRESSES) {
        if (lower.includes(legacy)) offenders.push(`${abs.replace(FRONTEND_ROOT, '')}: ${legacy}`);
      }
    }
    expect(offenders, `legacy contact addresses found:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('ToS, privacy, landing footer and login footer all use digby@digby.ai', () => {
    // L2 decoupling (todo 3c01f38c, R4): the two legal pages no longer carry the
    // address as a literal — on a self-host the operator's own contact replaces
    // it (lib/site/legal.ts). The INTENT of this pin (the shipped address is
    // digby@digby.ai, never a legacy help@/hello@ alias) is preserved by
    // asserting the resolver's Cloud output, which those pages render.
    expect(legalOperator({}).contactEmail).toBe('digby@digby.ai');
    for (const rel of ['app/(site)/terms/page.tsx', 'app/(site)/privacy/page.tsx']) {
      expect(read(join(FRONTEND_ROOT, rel)), `${rel}`).toContain('OPERATOR.contactEmail');
    }
    // L2/R2–R7 review ROUND 3 (blocking finding 1) — this assertion previously
    // demanded the literal `mailto:digby@digby.ai` in BOTH footers, which turned
    // the leak into a defended invariant: on a self-hosted install those two
    // surfaces routed the operator's own users to OUR mailbox, two inches below
    // a /privacy page that had just stopped claiming the instance was ours.
    // The address is now resolved from the branding snapshot (a client component
    // cannot read DIGBY_OPERATOR_CONTACT_EMAIL from process.env), so the pin
    // asserts the RESOLVER and the binding: the literal must be gone, and both
    // surfaces must render `branding.contactEmail` behind a presence guard.
    expect(resolveContactEmail({})).toBe('digby@digby.ai'); // Cloud: unchanged
    expect(resolveContactEmail({ DIGBY_INSTANCE: 'selfhost' })).toBeNull();
    expect(resolveContactEmail({ DIGBY_INSTANCE: 'selfhost', DIGBY_OPERATOR_CONTACT_EMAIL: 'ops@acme.example' })).toBe('ops@acme.example');
    expect(resolveContactEmail({ DIGBY_INSTANCE: 'selfhost', DIGBY_OPERATOR_CONTACT_EMAIL: 'not-an-address' })).toBeNull();
    for (const rel of ['app/crossmodel/page.tsx', 'app/login/page.tsx']) {
      const src = read(join(FRONTEND_ROOT, rel));
      expect(src, `${rel} still hardcodes our mailbox into a self-host footer`).not.toContain('mailto:digby@digby.ai');
      expect(src, `${rel} must render the resolved address`).toContain('branding.contactEmail');
    }
  });

  it('mobile SUPPORT_EMAIL surfaces use digby@digby.ai (settings + chat report + privacy labels doc)', () => {
    for (const rel of [
      'apps/mobile/app/settings.tsx',
      'apps/mobile/app/chat/[id].tsx',
      'docs/MOBILE_PRIVACY_LABELS.md',
    ]) {
      // `docs/MOBILE_PRIVACY_LABELS.md` is an internal store-submission brief and
      // the public export DROPS it (scrub-rules: internal engineering ledgers).
      // This suite ships in the export, so absence is BY POLICY — skip that file
      // rather than fail on it. It still pins in the private tree.
      let src: string;
      try {
        src = read(join(REPO_ROOT, rel));
      } catch {
        continue;
      }
      expect(src, `${rel} must carry digby@digby.ai`).toContain('digby@digby.ai');
      for (const legacy of LEGACY_ADDRESSES) {
        expect(src.toLowerCase(), `${rel} still carries ${legacy}`).not.toContain(legacy);
      }
    }
  });
});
