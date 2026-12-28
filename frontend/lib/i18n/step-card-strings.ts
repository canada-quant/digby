/**
 * i18n — the `stepCard` catalog alone, CLIENT-SAFE.
 *
 * lib/i18n/messages.ts is server-side only (it pulls every namespace of every
 * locale into whoever imports it), but the "Resume steps" pill sits in the ROOT
 * layout (app/layout.tsx), which is deliberately static: the LocaleProvider is
 * mounted per route (docs/I18N.md, "How it is built"), never at the root, so
 * nothing there is under `useT`. This module gives that one root client
 * component just its own namespace, straight from the plain catalog objects —
 * the ONLY French it carries is the four `stepCard` strings, which is the
 * documented price of a root-level bilingual string (a root LocaleProvider is
 * not allowed because it would cost the marketing site its prerender).
 */

import en from './catalogs/en-CA/stepCard';
import fr from './catalogs/fr-CA/stepCard';
import type { LocaleMessages } from './translate';

/** `{ stepCard }` messages for a locale (the source locale needs none: the translator falls back to en-CA). */
export function stepCardMessages(locale: 'en-CA' | 'fr-CA'): LocaleMessages | null {
  return locale === 'fr-CA' ? { stepCard: fr } : null;
}

export { en as stepCardSource };
