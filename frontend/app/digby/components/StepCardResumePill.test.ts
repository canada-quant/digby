/**
 * Step card resume pill (ticket 9f94d009) — i18n boundary pin.
 *
 * The pill is a ROOT client component (app/layout.tsx). lib/i18n/messages.ts
 * is server-side only (it pulls every namespace of every locale into its
 * importer), so the pill must take its strings from the client-safe
 * lib/i18n/step-card-strings.ts instead — the only French a root-level
 * bilingual string is allowed to put in a client bundle.
 */

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const PILL = readFileSync(fileURLToPath(new URL('./StepCardResumePill.tsx', import.meta.url)), 'utf8');
const STRINGS = readFileSync(fileURLToPath(new URL('../../../lib/i18n/step-card-strings.ts', import.meta.url)), 'utf8');

describe('StepCardResumePill i18n boundary', () => {
  it('does not import the server-only messages module, only the stepCard strings module', () => {
    expect(PILL).not.toMatch(/from\s+['"]@\/lib\/i18n\/messages['"]/);
    expect(PILL).not.toMatch(/localeMessages|catalogFor/);
    expect(PILL).toMatch(/from\s+['"]@\/lib\/i18n\/step-card-strings['"]/);
  });

  it('the strings module carries only the stepCard catalog objects (no whole-catalog import)', () => {
    expect(STRINGS).not.toMatch(/i18n\/(messages|server|catalogs\/(en|fr)-CA\/index|catalogs\/(en|fr)-CA)['"]/);
    expect(STRINGS).toMatch(/catalogs\/en-CA\/stepCard/);
    expect(STRINGS).toMatch(/catalogs\/fr-CA\/stepCard/);
  });

  it('ticket c87e9d37: pill anchors bottom-center on z-(--z-rail), hides on chat workspace routes, scrubs markdown titles, and offers dismiss ×', () => {
    expect(PILL).toMatch(/left-1\/2/);
    expect(PILL).toMatch(/-translate-x-1\/2/);
    expect(PILL).toMatch(/z-\(--z-rail\)/);
    expect(PILL).not.toMatch(/left-4|right-4|z-40/);
    expect(PILL).toMatch(/isStepCardPillHiddenPath\(pathname\)/);
    expect(PILL).toMatch(/stepCardDisplayTitle\(latest\.card\.title\)/);
    expect(PILL).toMatch(/dismissStepCard\(latest\.chatId\)/);
    expect(PILL).toMatch(/truncate/);
  });
});
