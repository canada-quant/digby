/**
 * Home-card freshness labels — ticket 8e3aca0c (bug, 2026-11-08).
 *
 * THE INCIDENT: the home briefing could not tell a story from today apart from a
 * weeks-old one. The card rendered ONLY a category word ("Trending") next to
 * every headline — no date, ever. So an aggregator's fresh re-post of the
 * Oct 17 Wichita soccer-game crash ("Mass casualty event occurs at Kansas soccer
 * game", publication label NOV 8) read exactly like breaking news three weeks
 * later. The backend drops items whose declared UNDERLYING EVENT is stale and
 * carries `eventOrigin` (the older of the formatter's `eventDate` and any
 * "originally reported …" marker) for the ones it keeps; this module is the
 * display half — it turns those labels into ONE honest chip:
 *
 *   event weeks old
 *        → "Originally Oct 17, 2026 · 2 hours ago"   (both facts, neither hidden)
 *   event a day or more older than the page
 *        → "Originally Oct 17, 2026"
 *   event same day / no event label
 *        → the publication label verbatim ("3 hours ago", "today")
 *   nothing datable
 *        → ''  (no chip — never a fabricated "today")
 *
 * Nothing here decides staleness (the backend gate owns that); this only refuses
 * to present an undated or re-dated item as if it were from today.
 */

/** Above this many days an older event is styled as a resurfaced story. */
export const RESURFACED_EVENT_DAYS = 7;

export interface NewsFreshnessItem {
  /** Publication label from the pipeline — verbatim, ''/undefined when absent. */
  published?: string;
  /** The story's displayed origin: the older of the formatter's `eventDate` and
   * any "originally reported …" marker, resolved backend-side. */
  eventOrigin?: string;
  /** Raw formatter field (fallback when `eventOrigin` is absent). */
  eventDate?: string;
}

/** Freshness words that mean "today" — parsed locally, display only. */
const TODAY_WORDS_RE = /^(today|now|right now|just now|this (morning|afternoon|evening))$/i;
const YESTERDAY_RE = /^yesterday$/i;
const RELATIVE_AGE_RE = /^(\d+)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago$/i;
const RELATIVE_UNIT_DAYS: Record<string, number> = {
  minute: 1 / 1440, min: 1 / 1440, hour: 1 / 24, hr: 1 / 24,
  day: 1, week: 7, month: 30, year: 365,
};
const MONTH_NAMES =
  'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const MONTH_INDEX: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8,
  september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};
const MONTH_FIRST_RE = new RegExp(`\\b(${MONTH_NAMES})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,)?\\s*(\\d{4})?\\b`, 'i');
const DAY_FIRST_RE = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAMES})\\.?(?:,)?\\s*(\\d{4})?\\b`, 'i');
const ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})\b/;
const USELESS_LABEL_RE = /^(unknown|n\/?a|none|null|unsure|unclear|not available|no date|not specified)$/i;
/** Leading marker words stripped from an event label before parsing. */
const EVENT_PREFIX_RE = /^(?:it\s+)?(?:was\s+)?(?:originally|first|initially)\s+(?:reported|published|aired|posted|covered)\b(?:\s+(?:on|in))?\s*[,:]?\s*/i;

/** Cleaned display text: '' when the label is absent or a useless non-date. */
export function cleanLabel(raw?: string): string {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!s || USELESS_LABEL_RE.test(s)) return '';
  return s;
}

/**
 * The DATE part of a label, when the label is prose ("The crash occurred on
 * Oct 17" → "Oct 17"). `eventOrigin` is model free-text, so rendering it raw
 * would put a whole sentence in the chip. Returns '' when no date is present —
 * the caller then shows no "Originally" claim rather than a garbled one.
 */
export function extractDatePortion(raw?: string): string {
  const s = cleanLabel(raw).replace(EVENT_PREFIX_RE, '').trim();
  if (!s) return '';
  if (TODAY_WORDS_RE.test(s) || YESTERDAY_RE.test(s) || RELATIVE_AGE_RE.test(s)) return s;
  const iso = ISO_DATE_RE.exec(s);
  if (iso) return iso[0];
  const mf = MONTH_FIRST_RE.exec(s);
  if (mf) return mf[0].trim().replace(/,$/, '');
  const df = DAY_FIRST_RE.exec(s);
  if (df) return df[0].trim().replace(/,$/, '');
  return '';
}

/**
 * Age of a label in days, or null when it cannot be dated. Display heuristic
 * only — ambiguous numeric forms ("10/28") return null and still render
 * verbatim when they are the publication label, they just cannot age.
 */
export function labelAgeDays(label: string, now: Date = new Date()): number | null {
  const s = extractDatePortion(label);
  if (!s) return null;
  // Count calendar days, not elapsed milliseconds: a DST transition inside the
  // span would otherwise add/subtract an hour and yield e.g. 22.04 days.
  const dayIndex = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const daysSince = (d: Date) => (dayIndex(now) - dayIndex(d)) / 86_400_000;
  if (TODAY_WORDS_RE.test(s)) return 0;
  if (YESTERDAY_RE.test(s)) return 1;
  const rel = RELATIVE_AGE_RE.exec(s);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const perUnit = RELATIVE_UNIT_DAYS[rel[2].toLowerCase().replace(/s$/, '')];
    if (!perUnit || !Number.isFinite(n) || n <= 0) return null;
    return n * perUnit;
  }
  const mf = MONTH_FIRST_RE.exec(s);
  if (mf) {
    const month = MONTH_INDEX[mf[1].toLowerCase().replace(/\.$/, '')];
    const day = parseInt(mf[2], 10);
    if (month === undefined || day < 1 || day > 31) return null;
    let year = mf[3] ? parseInt(mf[3], 10) : now.getFullYear();
    if (!mf[3] && new Date(year, month, day).getTime() - now.getTime() > 30 * 86_400_000) year -= 1;
    return daysSince(new Date(year, month, day));
  }
  const df = DAY_FIRST_RE.exec(s);
  if (df) {
    const day = parseInt(df[1], 10);
    const month = MONTH_INDEX[df[2].toLowerCase().replace(/\.$/, '')];
    if (month === undefined || day < 1 || day > 31) return null;
    let year = df[3] ? parseInt(df[3], 10) : now.getFullYear();
    if (!df[3] && new Date(year, month, day).getTime() - now.getTime() > 30 * 86_400_000) year -= 1;
    return daysSince(new Date(year, month, day));
  }
  const iso = ISO_DATE_RE.exec(s);
  if (iso) {
    return daysSince(
      new Date(parseInt(iso[1], 10), parseInt(iso[2], 10) - 1, parseInt(iso[3], 10))
    );
  }
  return null;
}

export interface NewsFreshnessChip {
  /** Rendered text; '' means the card shows no freshness chip at all. */
  text: string;
  /** 'resurfaced' = the chip carries an older event date (styled as a caution). */
  kind: 'fresh' | 'resurfaced' | 'none';
}

/**
 * ONE honest chip for a home-card row. Never claims a freshness the item cannot
 * show: with no datable label the chip is empty (the row then shows only its
 * category, exactly as before — never "today").
 */
export function newsFreshnessChip(item: NewsFreshnessItem, now: Date = new Date()): NewsFreshnessChip {
  const eventLabel = extractDatePortion(item.eventOrigin || item.eventDate);
  const publishedLabel = cleanLabel(item.published);
  const eventAge = eventLabel ? labelAgeDays(eventLabel, now) : null;
  const publishedAge = publishedLabel ? labelAgeDays(publishedLabel, now) : null;

  // The event is older than "today" — say so. When the page itself is at least
  // a full day more recent (the aggregator-repost case) show both facts; a
  // same-day page adds nothing a bare "Originally yesterday" doesn't already say.
  if (eventAge !== null && eventAge >= 1) {
    const showBoth =
      publishedLabel &&
      (publishedAge === null || eventAge - publishedAge >= 1);
    return {
      text: showBoth ? `Originally ${eventLabel} · ${publishedLabel}` : `Originally ${eventLabel}`,
      kind: eventAge > RESURFACED_EVENT_DAYS ? 'resurfaced' : 'fresh',
    };
  }

  if (publishedLabel) {
    return { text: publishedLabel, kind: 'fresh' };
  }
  return { text: '', kind: 'none' };
}