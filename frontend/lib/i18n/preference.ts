/**
 * SEC-8 i18n — the saved per-user language (backend user_preferences.locale,
 * GET / PUT /api/crossmodel/preferences) and the browser cookie that mirrors it.
 *
 * Client-only helpers. The API calls go through the shared apiClient (bearer
 * token + refresh) but deliberately not lib/api/crossmodel, so the sign-in
 * page does not pull the whole app API module into its bundle.
 */
import apiClient from '@/lib/api-client';
import { LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE_S, isLocale, type AnyLocale, type Locale } from './config';

/** The signed-in user's saved locale, or null when they never chose one. Throws on a failed request. */
export async function fetchSavedLocale(): Promise<Locale | null> {
  const response = await apiClient.get('/crossmodel/preferences');
  const saved = response.data?.data?.locale;
  return isLocale(saved) ? saved : null;
}

/** Save the signed-in user's locale. Throws on a failed request (the backend refuses anything but en-CA / fr-CA). */
export async function saveLocalePreference(locale: Locale): Promise<void> {
  await apiClient.put('/crossmodel/preferences', { locale });
}

/** Is there a signed-in session in this browser (bearer token present)? */
export function hasSession(): boolean {
  try {
    return typeof window !== 'undefined' && !!window.localStorage.getItem('accessToken');
  } catch {
    return false;
  }
}

/** Write the digby_locale cookie (read by the server render and the next visit). */
export function writeLocaleCookie(locale: AnyLocale): void {
  if (typeof document === 'undefined') return;
  const secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${LOCALE_COOKIE}=${encodeURIComponent(locale)}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE_S}; SameSite=Lax${secure}`;
}
