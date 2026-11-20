/**
 * The ONE relative-time module (UI overhaul Phase 4).
 *
 * Before P4 four separate systems rendered "how long ago": the management
 * tabs' compact `relativeTime`, ChatFilesSection's `relativeDate` wrapper,
 * and two direct date-fns `formatDistanceToNow` call sites — plus ~10 raw
 * `toLocaleDateString()` calls for absolute item dates. Everything funnels
 * through here now; new surfaces must import from this module instead of
 * hand-rolling age math.
 *
 * Formats:
 *   - relativeTime()     — compact "3m ago" / "in 5m" / "just now"; absolute
 *                          date past ~30 days. Sidebars, tables, dense rows.
 *   - relativeTimeLong() — long form "3 minutes ago" (date-fns). Prose-adjacent
 *                          stamps (activity feeds, digest freshness, file rows).
 *   - absoluteDate()     — locale absolute date for fixed stamps (created /
 *                          connected / expires dates on old items).
 *
 * (Clock-of-day message stamps are a different format and live in
 * lib/format-message-time.ts.)
 */

import { formatDistanceToNow } from 'date-fns';
import { DEFAULT_LOCALE, intlLocale, type AnyLocale } from './i18n/config';

/**
 * SEC-8 i18n: every formatter takes an optional UI `locale` (last argument).
 * English (the default) is byte-identical to the pre-SEC-8 output; fr-CA
 * formats through Intl (RelativeTimeFormat / toLocaleDateString('fr-CA')).
 * Components get locale-bound versions from useFormat() (lib/i18n/client).
 */

/** The two sub-minute words, overridable from a catalog (useFormat passes the active locale's). */
export interface RelativeTimeLabels {
  justNow: string;
  inUnderAMinute: string;
}
const EN_LABELS: RelativeTimeLabels = { justNow: 'just now', inUnderAMinute: 'in <1 min' };

const rtfCache = new Map<string, Intl.RelativeTimeFormat>();
function rtf(locale: string, style: 'short' | 'long'): Intl.RelativeTimeFormat {
  const key = `${locale}|${style}`;
  let f = rtfCache.get(key);
  if (!f) {
    f = new Intl.RelativeTimeFormat(locale, { style, numeric: style === 'long' ? 'auto' : 'always' });
    rtfCache.set(key, f);
  }
  return f;
}

/**
 * Compact relative time — handles future dates ("in 5m") for schedule
 * nextRunAt. Falls back to an absolute locale date past ~30 days.
 * `nowMs` is injectable for deterministic tests; production callers omit it.
 */
export function relativeTime(
  dateStr: string | null | undefined,
  nowMs: number = Date.now(),
  locale: AnyLocale = DEFAULT_LOCALE,
  labels: RelativeTimeLabels = EN_LABELS,
): string {
  if (!dateStr) return '—';
  const then = new Date(dateStr).getTime();
  if (Number.isNaN(then)) return '—';
  const diff = then - nowMs; // positive = future
  const abs = Math.abs(diff);
  const mins = Math.floor(abs / 60000);
  // Sub-minute must keep its direction: a schedule firing in 30s labelled
  // "just now" reads as "it already ran".
  if (mins < 1) return diff >= 0 ? labels.inUnderAMinute : labels.justNow;
  const intl = intlLocale(locale);
  const sign = diff >= 0 ? 1 : -1;
  let core: string;
  if (mins < 60) {
    if (intl) return rtf(intl, 'short').format(sign * mins, 'minute');
    core = `${mins}m`;
  } else {
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) {
      if (intl) return rtf(intl, 'short').format(sign * hrs, 'hour');
      core = `${hrs}h`;
    } else {
      const days = Math.floor(hrs / 24);
      if (days < 30) {
        if (intl) return rtf(intl, 'short').format(sign * days, 'day');
        core = `${days}d`;
      } else return new Date(then).toLocaleDateString(intl);
    }
  }
  return diff >= 0 ? `in ${core}` : `${core} ago`;
}

/** Long-form relative time through Intl (non-English locales): the largest whole unit, "il y a 3 heures". */
function intlRelativeLong(d: Date, intl: string, nowMs: number): string {
  const diffS = Math.round((d.getTime() - nowMs) / 1000);
  const abs = Math.abs(diffS);
  const f = rtf(intl, 'long');
  if (abs < 60) return f.format(diffS, 'second');
  if (abs < 3600) return f.format(Math.round(diffS / 60), 'minute');
  if (abs < 86400) return f.format(Math.round(diffS / 3600), 'hour');
  if (abs < 86400 * 30) return f.format(Math.round(diffS / 86400), 'day');
  if (abs < 86400 * 365) return f.format(Math.round(diffS / (86400 * 30)), 'month');
  return f.format(Math.round(diffS / (86400 * 365)), 'year');
}

/**
 * Long-form relative time — "3 minutes ago" / "about 1 hour ago" (date-fns,
 * always suffixed). Returns '' for missing/unparseable input and falls back
 * to an absolute locale date if date-fns throws, so callers can render the
 * result directly without their own guards.
 */
export function relativeTimeLong(iso: string | Date | null | undefined, locale: AnyLocale = DEFAULT_LOCALE): string {
  if (!iso) return '';
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const intl = intlLocale(locale);
  try {
    return intl ? intlRelativeLong(d, intl, Date.now()) : formatDistanceToNow(d, { addSuffix: true });
  } catch {
    return d.toLocaleDateString(intl);
  }
}

/** Absolute-date styles actually used by the app's item stamps. */
export type AbsoluteDateStyle =
  /** Locale default — e.g. "9/7/2026" (en-US). */
  | 'numeric'
  /** "Sep 7, 2026" — file/canvas modified dates. */
  | 'medium'
  /** "Sep 7" — dense admin rows where the year is noise. */
  | 'monthDay';

const ABSOLUTE_DATE_OPTIONS: Record<Exclude<AbsoluteDateStyle, 'numeric'>, Intl.DateTimeFormatOptions> = {
  medium: { month: 'short', day: 'numeric', year: 'numeric' },
  monthDay: { month: 'short', day: 'numeric' },
};

/**
 * Absolute locale date for fixed stamps (created/connected/expires on old
 * items). Returns '' for missing/unparseable input so callers never render
 * "Invalid Date".
 */
export function absoluteDate(iso: string | null | undefined, style: AbsoluteDateStyle = 'numeric', locale: AnyLocale = DEFAULT_LOCALE): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const intl = intlLocale(locale);
  if (style === 'numeric') return d.toLocaleDateString(intl);
  return d.toLocaleDateString(intl, ABSOLUTE_DATE_OPTIONS[style]);
}
