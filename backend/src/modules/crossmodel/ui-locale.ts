/**
 * SEC-8 — the user's UI language (docs/I18N.md).
 *
 * Stored per user in user_preferences.locale ('' = never chosen) and written by
 * PUT /api/crossmodel/preferences. The frontend owns negotiation (saved
 * preference → cookie → Accept-Language, frontend/lib/i18n/negotiate.ts); the
 * backend only validates what is saved and tells the chat agent which language
 * to answer in (chat-agent/reply-language.ts).
 *
 * Keep SUPPORTED_UI_LOCALES in step with frontend/lib/i18n/config.ts LOCALES.
 * The dev-only pseudo-locale (en-XA) is never accepted here.
 */
import prisma from '../../config/database';

export const SUPPORTED_UI_LOCALES = ['en-CA', 'fr-CA'] as const;
export type UiLocale = (typeof SUPPORTED_UI_LOCALES)[number];

export function isSupportedUiLocale(value: unknown): value is UiLocale {
  return typeof value === 'string' && (SUPPORTED_UI_LOCALES as readonly string[]).includes(value);
}

/**
 * The user's saved UI locale, or null when they never chose one (or the read
 * failed). Never throws: a missing preference must not cost a chat turn.
 */
export async function loadUserUiLocale(userId: string | null | undefined): Promise<UiLocale | null> {
  if (!userId) return null;
  try {
    const row = await prisma.userPreferences.findUnique({ where: { userId }, select: { locale: true } });
    return isSupportedUiLocale(row?.locale) ? row.locale : null;
  } catch {
    return null;
  }
}
