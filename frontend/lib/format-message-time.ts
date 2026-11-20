import { DEFAULT_LOCALE, intlLocale, type AnyLocale } from './i18n/config';

// Clock-of-day message stamps (the CANONICAL copy — the page.tsx local it once
// mirrored was deleted in the C3 pass; CodeSessionView + code-transcript import
// from here). Relative "N ago" ages live in lib/relative-time.ts instead.

/** Locale time label for a message row — hours:minutes, with the date prefixed
 *  when the message is from a previous day (ticket d808e5aa). */
export function formatMessageTime(ts?: string, locale: AnyLocale = DEFAULT_LOCALE): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  // SEC-8: English passes `undefined` exactly as before; fr-CA pins 'fr-CA' ("13 h 05", "7 sept.").
  const intl = intlLocale(locale);
  const time = d.toLocaleTimeString(intl, { hour: 'numeric', minute: '2-digit' });
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return time;
  const date = d.toLocaleDateString(intl, {
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
  return `${date}, ${time}`;
}
