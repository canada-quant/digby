/**
 * Locale-aware formatting (SUP-8) — pure, unit-tested (format.test.ts).
 * Dates and numbers always go through Intl (docs/I18N.md): never hand-rolled
 * month names.
 */

import type { Locale } from './i18n/translate';

type RelativeUnit = 'year' | 'month' | 'week' | 'day' | 'hour' | 'minute';

const UNITS: Array<[RelativeUnit, number]> = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];

const FALLBACK_UNITS: Record<Locale, Record<RelativeUnit, [string, string]>> = {
  'en-CA': {
    year: ['year', 'years'],
    month: ['month', 'months'],
    week: ['week', 'weeks'],
    day: ['day', 'days'],
    hour: ['hour', 'hours'],
    minute: ['minute', 'minutes'],
  },
  'fr-CA': {
    year: ['an', 'ans'],
    month: ['mois', 'mois'],
    week: ['semaine', 'semaines'],
    day: ['jour', 'jours'],
    hour: ['heure', 'heures'],
    minute: ['minute', 'minutes'],
  },
};

function formatRelativeFallback(value: number, unit: RelativeUnit, locale: Locale): string {
  const abs = Math.abs(value);
  if (unit === 'day' && abs === 1) {
    if (locale === 'fr-CA') return value < 0 ? 'hier' : 'demain';
    return value < 0 ? 'yesterday' : 'tomorrow';
  }
  const [one, other] = FALLBACK_UNITS[locale][unit];
  const label = abs === 1 ? one : other;
  if (locale === 'fr-CA') return value < 0 ? `il y a ${abs} ${label}` : `dans ${abs} ${label}`;
  return value < 0 ? `${abs} ${label} ago` : `in ${abs} ${label}`;
}

/** "5 minutes ago" / "il y a 5 minutes" / "in 2 days"; under a minute → `justNow`. */
export function relativeTime(iso: string | null | undefined, now: Date, locale: Locale, justNow: string): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const diffSec = Math.round((t - now.getTime()) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 60) return justNow;
  for (const [unit, sec] of UNITS) {
    if (abs >= sec) {
      const value = Math.round(diffSec / sec);
      try {
        if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
          return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(value, unit);
        }
      } catch {
        // Hermes on iOS does not ship Intl.RelativeTimeFormat — use locale fallback below.
      }
      return formatRelativeFallback(value, unit, locale);
    }
  }
  return justNow;
}

/** A short date-time ("Nov. 21, 3:00 p.m." / "21 nov., 15 h 00"). */
export function shortDateTime(iso: string | null | undefined, locale: Locale): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  try {
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

/** A whole hour of the day for the quiet-hours picker ("10 p.m." / "22 h"). */
export function hourLabel(hour: number, locale: Locale): string {
  const d = new Date(Date.UTC(2026, 0, 1, hour, 0));
  try {
    return new Intl.DateTimeFormat(locale, { hour: 'numeric', timeZone: 'UTC' }).format(d);
  } catch {
    if (locale === 'fr-CA') return `${hour}\u00A0h`;
    const h = hour % 12 || 12;
    return `${h} ${hour < 12 ? 'a.m.' : 'p.m.'}`;
  }
}
