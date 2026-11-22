/**
 * Locale-aware formatting (SUP-8) — pure, unit-tested (format.test.ts).
 * Dates and numbers always go through Intl (docs/I18N.md): never hand-rolled
 * month names.
 */

import type { Locale } from './i18n/translate';

const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];

/** "5 minutes ago" / "il y a 5 minutes" / "in 2 days"; under a minute → `justNow`. */
export function relativeTime(iso: string | null | undefined, now: Date, locale: Locale, justNow: string): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const diffSec = Math.round((t - now.getTime()) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 60) return justNow;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  for (const [unit, sec] of UNITS) {
    if (abs >= sec) return rtf.format(Math.round(diffSec / sec), unit);
  }
  return justNow;
}

/** A short date-time ("Nov. 21, 3:00 p.m." / "21 nov., 15 h 00"). */
export function shortDateTime(iso: string | null | undefined, locale: Locale): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(t));
}

/** A whole hour of the day for the quiet-hours picker ("10 p.m." / "22 h"). */
export function hourLabel(hour: number, locale: Locale): string {
  const d = new Date(Date.UTC(2026, 0, 1, hour, 0));
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', timeZone: 'UTC' }).format(d);
}
