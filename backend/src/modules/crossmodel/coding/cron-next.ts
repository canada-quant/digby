/**
 * Zero-dependency 5-field POSIX/Vixie cron + IANA timezone evaluator (G04 / JOBS_SPEC J1).
 *
 * Pure and dependency-free (Intl.DateTimeFormat only) — safe to import from
 * schemas, controllers, platform tools, and keyless Jest suites without pulling
 * config/env, config/database, or config/redis.
 *
 * Supported 5-field syntax: `<minute> <hour> <day-of-month> <month> <day-of-week>`
 *   - wildcards `*`, steps `*\/n` / `a-b/n` / `a/n`, ranges `a-b`, lists `a,b,c`
 *   - day-of-week `0` and `7` both mean Sunday (plus JAN-DEC / SUN-SAT aliases)
 *   - standard Vixie DOM/DOW semantics (OR when both are restricted, AND otherwise)
 *   - minimum cadence guard: rejects expressions that can fire < 15 minutes apart
 *   - DST-safe wall-clock resolution:
 *       * fall-back (ambiguous hour): yields the FIRST occurrence only (never double-fires)
 *       * spring-forward (non-existent gap): fires at the first valid minute after the jump
 */

export const MIN_CRON_INTERVAL_MINUTES = 15;
export const MIN_CRON_INTERVAL_SEC = MIN_CRON_INTERVAL_MINUTES * 60;

export interface NthWeekday {
  weekday: number; // 0 (Sun) .. 6 (Sat)
  nth: number;     // 1 .. 5
}

export interface ParsedCron {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  nthWeekdays?: NthWeekday[];
  domWildcard: boolean;
  dowWildcard: boolean;
  normalized: string;
}

export interface CronValidationResult {
  valid: boolean;
  error?: string;
  normalized?: string;
  minIntervalMinutes?: number;
}

export interface TimezoneValidationResult {
  valid: boolean;
  normalized?: string;
  error?: string;
}

const MONTH_ALIASES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_ALIASES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const WEEKDAY_SHORT: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

const DOW_NAMES_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const DOW_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

// Bounded cache of Intl.DateTimeFormat instances per timezone to avoid repeated
// ICU formatter construction during multi-day walks.
const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const FORMATTER_CACHE_MAX = 128;

function getFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = FORMATTER_CACHE.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    if (FORMATTER_CACHE.size >= FORMATTER_CACHE_MAX) {
      const oldest = FORMATTER_CACHE.keys().next().value;
      if (oldest !== undefined) FORMATTER_CACHE.delete(oldest);
    }
    FORMATTER_CACHE.set(tz, fmt);
  }
  return fmt;
}

interface LocalWallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

function getLocalParts(at: Date, tz: string): LocalWallParts {
  const parts: Record<string, string> = {};
  for (const part of getFormatter(tz).formatToParts(at)) {
    parts[part.type] = part.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAY_SHORT[parts.weekday] ?? 0,
  };
}

/** UTC offset of `tz` at `at`, in whole minutes (e.g. America/Edmonton MST = -420, MDT = -360). */
function tzOffsetMinutes(at: Date, tz: string): number {
  const p = getLocalParts(at, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  const atMinute = Math.floor(at.getTime() / 60_000) * 60_000;
  return Math.round((asUtc - atMinute) / 60_000);
}

function partsMatch(p: LocalWallParts, y: number, m: number, d: number, h: number, min: number): boolean {
  return p.year === y && p.month === m && p.day === d && p.hour === h && p.minute === min;
}

/**
 * Resolve a local wall-clock timestamp (Y, M, D, H, m) in `tz` to a UTC instant:
 *  - Normal time: exact unique UTC instant.
 *  - Fall-back (ambiguous repeated hour): FIRST occurrence (earlier UTC instant),
 *    so cron jobs never fire twice on the repeated hour.
 *  - Spring-forward (non-existent gap): exact first valid minute after the jump,
 *    found via 6-step minute binary search (handles 30m/60m/any DST transition).
 */
function resolveLocalWallClock(y: number, m: number, d: number, h: number, min: number, tz: string): Date {
  const utcWall = Date.UTC(y, m - 1, d, h, min);
  // First estimate the UTC instant using the zone's offset at utcWall, then
  // bracket ±3h around THAT estimated UTC instant so UTC-12..UTC+14 timezones
  // all accurately detect both fall-back and spring-forward transitions.
  const roughOff = tzOffsetMinutes(new Date(utcWall), tz);
  const approxUtc = utcWall - roughOff * 60_000;
  const oEarly = tzOffsetMinutes(new Date(approxUtc - 3 * 3_600_000), tz);
  const oLate = tzOffsetMinutes(new Date(approxUtc + 3 * 3_600_000), tz);

  if (oEarly === oLate) {
    return new Date(utcWall - oEarly * 60_000);
  }

  const tWithEarly = utcWall - oEarly * 60_000;
  const tWithLate = utcWall - oLate * 60_000;

  // Fall-back (oLate < oEarly, e.g. -360 -> -420): tWithEarly < tWithLate.
  // Prefer tWithEarly (first occurrence) when both match so the slot fires once.
  if (oLate < oEarly) {
    if (partsMatch(getLocalParts(new Date(tWithEarly), tz), y, m, d, h, min)) {
      return new Date(tWithEarly);
    }
    if (partsMatch(getLocalParts(new Date(tWithLate), tz), y, m, d, h, min)) {
      return new Date(tWithLate);
    }
    return new Date(tWithEarly);
  }

  // Spring-forward (oLate > oEarly, e.g. -420 -> -360): tWithLate < tWithEarly.
  if (partsMatch(getLocalParts(new Date(tWithEarly), tz), y, m, d, h, min)) {
    return new Date(tWithEarly);
  }
  if (partsMatch(getLocalParts(new Date(tWithLate), tz), y, m, d, h, min)) {
    return new Date(tWithLate);
  }

  // Non-existent spring-forward gap: binary search minute-by-minute between
  // lo (still at oEarly) and hi (already at oLate) for the first post-jump minute.
  let loMin = Math.floor(tWithLate / 60_000);
  let hiMin = Math.ceil(tWithEarly / 60_000);
  while (loMin < hiMin) {
    const midMin = Math.floor((loMin + hiMin) / 2);
    if (tzOffsetMinutes(new Date(midMin * 60_000), tz) === oLate) {
      hiMin = midMin;
    } else {
      loMin = midMin + 1;
    }
  }
  return new Date(hiMin * 60_000);
}

/** Validate an IANA timezone string using Intl.DateTimeFormat. */
export function validateTimezone(tz: string): TimezoneValidationResult {
  if (typeof tz !== 'string') {
    return { valid: false, error: 'Timezone must be a non-empty IANA timezone string (e.g. "America/Edmonton" or "UTC").' };
  }
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > 100) {
    return { valid: false, error: 'Timezone must be a non-empty IANA timezone string (e.g. "America/Edmonton" or "UTC").' };
  }
  try {
    // Reject bare whitespace or invalid zone names via ICU.
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return { valid: true, normalized: trimmed };
  } catch {
    return { valid: false, error: `Invalid IANA timezone "${trimmed}". Use a valid IANA name such as "America/Edmonton", "America/New_York", or "UTC".` };
  }
}

function parseFieldAtom(
  raw: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  isRangeEnd = false,
): number | null {
  const upper = raw.toUpperCase();
  if (aliases && Object.prototype.hasOwnProperty.call(aliases, upper)) {
    // Allow FRI-SUN on day-of-week by mapping SUN at range end to 7.
    if (isRangeEnd && aliases === DOW_ALIASES && upper === 'SUN') return 7;
    return aliases[upper];
  }
  if (!/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function parseCronField(
  field: string,
  label: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalizeValue?: (v: number) => number,
): { ok: true; values: number[] } | { ok: false; error: string } {
  if (!field) return { ok: false, error: `Empty ${label} field in cron expression.` };
  const parts = field.split(',');
  const out = new Set<number>();

  for (const part of parts) {
    if (!part) return { ok: false, error: `Invalid empty list entry in ${label} field "${field}".` };
    const slashSplit = part.split('/');
    if (slashSplit.length > 2) {
      return { ok: false, error: `Invalid step syntax "${part}" in ${label} field.` };
    }
    const base = slashSplit[0];
    let step = 1;
    if (slashSplit.length === 2) {
      if (!/^\d+$/.test(slashSplit[1])) {
        return { ok: false, error: `Invalid step "${slashSplit[1]}" in ${label} field "${part}".` };
      }
      step = Number.parseInt(slashSplit[1], 10);
      if (!Number.isInteger(step) || step < 1) {
        return { ok: false, error: `Step must be ≥ 1 in ${label} field "${part}".` };
      }
    }

    let rangeStart: number;
    let rangeEnd: number;

    if (base === '*') {
      rangeStart = min;
      // For day-of-week wildcard, iterate 0..6 (avoid duplicating Sunday via 7).
      rangeEnd = normalizeValue ? max - 1 : max;
    } else if (base.includes('-')) {
      const dashSplit = base.split('-');
      if (dashSplit.length !== 2 || !dashSplit[0] || !dashSplit[1]) {
        return { ok: false, error: `Invalid range "${base}" in ${label} field.` };
      }
      const a = parseFieldAtom(dashSplit[0], min, max, aliases, false);
      const b = parseFieldAtom(dashSplit[1], min, max, aliases, true);
      if (a === null || b === null) {
        return { ok: false, error: `Value out of range (${min}-${max}) in ${label} field "${part}".` };
      }
      if (a > b) {
        return { ok: false, error: `Range start (${a}) exceeds end (${b}) in ${label} field "${part}".` };
      }
      rangeStart = a;
      rangeEnd = b;
    } else {
      const v = parseFieldAtom(base, min, max, aliases, false);
      if (v === null) {
        return { ok: false, error: `Invalid value "${base}" in ${label} field (expected ${min}-${max}).` };
      }
      rangeStart = v;
      rangeEnd = slashSplit.length === 2 ? (normalizeValue ? max - 1 : max) : v;
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      out.add(normalizeValue ? normalizeValue(v) : v);
    }
  }

  if (out.size === 0) {
    return { ok: false, error: `Cron ${label} field "${field}" matched no values.` };
  }
  return { ok: true, values: [...out].sort((a, b) => a - b) };
}

function parseDowField(
  field: string,
): { ok: true; values: number[]; nthWeekdays?: NthWeekday[] } | { ok: false; error: string } {
  if (!field.includes('#')) {
    return parseCronField(field, 'day-of-week', 0, 7, DOW_ALIASES, (v) => (v === 7 ? 0 : v));
  }
  const parts = field.split(',');
  const regularParts: string[] = [];
  const nthList: NthWeekday[] = [];
  const seenNth = new Set<string>();
  for (const part of parts) {
    if (!part) return { ok: false, error: `Invalid empty list entry in day-of-week field "${field}".` };
    if (part.includes('#')) {
      const pieces = part.split('#');
      if (pieces.length !== 2 || !pieces[0] || !pieces[1]) {
        return { ok: false, error: `Invalid nth-weekday syntax "${part}" in day-of-week field (expected e.g. "5#1" or "FRI#1").` };
      }
      const dowRaw = parseFieldAtom(pieces[0], 0, 7, DOW_ALIASES, false);
      if (dowRaw === null) {
        return { ok: false, error: `Invalid weekday "${pieces[0]}" in day-of-week field "${part}" (expected 0-7 or SUN-SAT).` };
      }
      if (!/^\d+$/.test(pieces[1])) {
        return { ok: false, error: `Invalid ordinal "${pieces[1]}" in day-of-week field "${part}" (expected 1-5).` };
      }
      const nth = Number.parseInt(pieces[1], 10);
      if (nth < 1 || nth > 5) {
        return { ok: false, error: `Ordinal out of range (1-5) in day-of-week field "${part}".` };
      }
      const weekday = dowRaw === 7 ? 0 : dowRaw;
      const key = `${weekday}#${nth}`;
      if (!seenNth.has(key)) {
        seenNth.add(key);
        nthList.push({ weekday, nth });
      }
    } else {
      regularParts.push(part);
    }
  }
  let values: number[] = [];
  if (regularParts.length > 0) {
    const reg = parseCronField(regularParts.join(','), 'day-of-week', 0, 7, DOW_ALIASES, (v) => (v === 7 ? 0 : v));
    if (!reg.ok) return reg;
    values = reg.values;
  }
  return { ok: true, values, nthWeekdays: nthList };
}

/** Parse a 5-field cron expression without checking cadence bounds. */
export function parseCronExpr(cronExpr: string): { ok: true; parsed: ParsedCron } | { ok: false; error: string } {
  if (typeof cronExpr !== 'string') {
    return { ok: false, error: 'Cron expression must be a string with 5 whitespace-separated fields.' };
  }
  const normalized = cronExpr.trim().replace(/\s+/g, ' ');
  if (!normalized) {
    return { ok: false, error: 'Cron expression cannot be empty.' };
  }
  const fields = normalized.split(' ');
  if (fields.length !== 5) {
    return {
      ok: false,
      error: `Cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week); got ${fields.length} in "${normalized}".`,
    };
  }

  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields;
  const minutes = parseCronField(minRaw, 'minute', 0, 59);
  if (!minutes.ok) return minutes;
  const hours = parseCronField(hourRaw, 'hour', 0, 23);
  if (!hours.ok) return hours;
  const daysOfMonth = parseCronField(domRaw, 'day-of-month', 1, 31);
  if (!daysOfMonth.ok) return daysOfMonth;
  const months = parseCronField(monthRaw, 'month', 1, 12, MONTH_ALIASES);
  if (!months.ok) return months;
  const daysOfWeek = parseDowField(dowRaw);
  if (!daysOfWeek.ok) return daysOfWeek;

  return {
    ok: true,
    parsed: {
      minutes: minutes.values,
      hours: hours.values,
      daysOfMonth: daysOfMonth.values,
      months: months.values,
      daysOfWeek: daysOfWeek.values,
      ...(daysOfWeek.nthWeekdays?.length ? { nthWeekdays: daysOfWeek.nthWeekdays } : {}),
      domWildcard: domRaw === '*',
      dowWildcard: dowRaw === '*',
      normalized,
    },
  };
}

function dayMatchesParsed(parsed: ParsedCron, month: number, day: number, weekday: number): boolean {
  if (!parsed.months.includes(month)) return false;
  const domMatch = parsed.daysOfMonth.includes(day);
  const nth = Math.floor((day - 1) / 7) + 1;
  const dowMatch = parsed.daysOfWeek.includes(weekday)
    || (parsed.nthWeekdays?.some((n) => n.weekday === weekday && n.nth === nth) ?? false);
  // Standard Vixie cron semantics: when BOTH DOM and DOW are restricted, match if EITHER matches.
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Advisory when BOTH day-of-month and day-of-week are non-wildcard (Month End
 * audit 2026-12-06, schedule 7e861846): `0 17 1-7 * 5` uses standard Vixie OR
 * semantics (fires on days 1–7 AND every Friday, e.g. Sunday Dec 6), not "1st
 * Friday". Returns a concise non-blocking warning naming `<dow>#<1..5>` syntax,
 * or null when at most one of DOM/DOW is restricted. Pure.
 */
export function cronDomDowUnionWarning(cronExpr: string): string | null {
  const parsedRes = parseCronExpr(cronExpr);
  if (!parsedRes.ok) return null;
  const { domWildcard, dowWildcard, daysOfWeek, normalized } = parsedRes.parsed;
  if (domWildcard || dowWildcard) return null;
  const [minRaw, hourRaw, , monthRaw] = normalized.split(' ');
  const example = daysOfWeek.length === 1
    ? `${minRaw} ${hourRaw} * ${monthRaw} ${daysOfWeek[0]}#1`
    : `${minRaw} ${hourRaw} * ${monthRaw} 5#1`;
  return `⚠ Cron "${normalized}" restricts BOTH day-of-month and day-of-week. Standard Vixie cron uses OR semantics here (fires on EVERY matching date OR matching weekday). If you meant an nth weekday of the month (e.g. 1st Friday), use "${example}" with "*" for day-of-month.`;
}

/**
 * Scan a 4-year leap cycle (2024-01-01..2027-12-31, 1461 days) in pure integer
 * UTC math to verify at least one calendar day matches AND compute the exact
 * minimum spacing (in minutes) between any two consecutive wall-clock firings.
 */
function analyzeCronCadence(parsed: ParsedCron): { validCalendar: boolean; minGapMinutes: number } {
  const startNoon = Date.UTC(2024, 0, 1, 12);
  let matchedDays = 0;
  let prevMatchedDay = -10;
  let hasAdjacentDays = false;

  for (let i = 0; i < 1461; i++) {
    const dt = new Date(startNoon + i * 86_400_000);
    const month = dt.getUTCMonth() + 1;
    const day = dt.getUTCDate();
    const weekday = dt.getUTCDay();
    if (dayMatchesParsed(parsed, month, day, weekday)) {
      matchedDays++;
      if (i === prevMatchedDay + 1) hasAdjacentDays = true;
      prevMatchedDay = i;
    }
  }
  // Check wrap-around across the 4-year boundary (Dec 31 -> Jan 1) if needed.
  if (!hasAdjacentDays && prevMatchedDay === 1460) {
    const jan1 = new Date(startNoon);
    if (dayMatchesParsed(parsed, jan1.getUTCMonth() + 1, jan1.getUTCDate(), jan1.getUTCDay())) {
      hasAdjacentDays = true;
    }
  }
  if (matchedDays === 0) {
    return { validCalendar: false, minGapMinutes: Infinity };
  }

  const mins = parsed.minutes;
  const hrs = parsed.hours;
  let minGap = Infinity;

  // 1. Intra-hour gaps between consecutive matched minutes
  for (let i = 0; i < mins.length - 1; i++) {
    minGap = Math.min(minGap, mins[i + 1] - mins[i]);
  }

  // 2. Inter-hour gaps on the same day
  for (let i = 0; i < hrs.length - 1; i++) {
    const hourDiff = hrs[i + 1] - hrs[i];
    const gap = hourDiff * 60 - mins[mins.length - 1] + mins[0];
    minGap = Math.min(minGap, gap);
  }

  // 3. Overnight wrap-around gap if consecutive calendar days can match
  if (hasAdjacentDays) {
    const overnightGap = (24 - hrs[hrs.length - 1] + hrs[0]) * 60 - mins[mins.length - 1] + mins[0];
    minGap = Math.min(minGap, overnightGap);
  } else if (minGap === Infinity) {
    // At most 1 firing per matched day and non-adjacent days → at least 48h apart
    minGap = 48 * 60;
  }

  return { validCalendar: true, minGapMinutes: minGap };
}

/**
 * Validate a 5-field cron expression, enforcing:
 *  - valid syntax & bounds
 *  - at least one reachable calendar date (rejects e.g. Feb 31)
 *  - minimum 15-minute cadence between consecutive firings (matching MIN_INTERVAL_SEC)
 */
export function validateCronExpr(cronExpr: string): CronValidationResult {
  const parsedRes = parseCronExpr(cronExpr);
  if (!parsedRes.ok) return { valid: false, error: parsedRes.error };

  const { validCalendar, minGapMinutes } = analyzeCronCadence(parsedRes.parsed);
  if (!validCalendar) {
    return { valid: false, error: `Cron expression "${parsedRes.parsed.normalized}" never matches any calendar date.` };
  }
  if (minGapMinutes < MIN_CRON_INTERVAL_MINUTES) {
    return {
      valid: false,
      error: `Cron expression "${parsedRes.parsed.normalized}" fires as often as every ${minGapMinutes} minute(s) — minimum cadence is ${MIN_CRON_INTERVAL_MINUTES} minutes.`,
    };
  }
  return {
    valid: true,
    normalized: parsedRes.parsed.normalized,
    minIntervalMinutes: minGapMinutes,
  };
}

/**
 * Compute the next UTC Date strictly after `afterDate` matching `cronExpr` in
 * IANA `timezone`. Throws on invalid cron expression or invalid timezone.
 */
export function nextCronOccurrence(cronExpr: string, timezone = 'UTC', afterDate: Date = new Date()): Date {
  const vCron = validateCronExpr(cronExpr);
  if (!vCron.valid) throw new Error(vCron.error || 'Invalid cron expression');
  const vTz = validateTimezone(timezone);
  if (!vTz.valid || !vTz.normalized) throw new Error(vTz.error || 'Invalid timezone');

  const parsedRes = parseCronExpr(cronExpr);
  if (!parsedRes.ok) throw new Error(parsedRes.error);
  const parsed = parsedRes.parsed;
  const tz = vTz.normalized;

  const afterMs = afterDate.getTime();
  if (!Number.isFinite(afterMs)) throw new Error('afterDate must be a valid Date');

  const start = getLocalParts(afterDate, tz);
  const startNoon = Date.UTC(start.year, start.month - 1, start.day, 12);

  // Walk up to 4 full years + buffer (covers Feb 29 leap-day schedules).
  for (let dayOffset = 0; dayOffset <= 1466; dayOffset++) {
    const dayNoon = new Date(startNoon + dayOffset * 86_400_000);
    const y = dayNoon.getUTCFullYear();
    const m = dayNoon.getUTCMonth() + 1;
    const d = dayNoon.getUTCDate();
    const weekday = dayNoon.getUTCDay();

    if (!dayMatchesParsed(parsed, m, d, weekday)) continue;

    for (const h of parsed.hours) {
      for (const min of parsed.minutes) {
        const candidate = resolveLocalWallClock(y, m, d, h, min, tz);
        if (candidate.getTime() > afterMs) {
          return candidate;
        }
      }
    }
  }

  throw new Error(`No occurrence found within 4 years for cron "${parsed.normalized}" in timezone "${tz}".`);
}

/** Project the next `count` ISO timestamps after `afterDate` for a cron expression. */
export function projectCronOccurrences(
  cronExpr: string,
  timezone = 'UTC',
  afterDate: Date = new Date(),
  count = 3,
): string[] {
  if (count <= 0) return [];
  const out: string[] = [];
  let cursor = afterDate;
  for (let i = 0; i < count; i++) {
    cursor = nextCronOccurrence(cronExpr, timezone, cursor);
    out.push(cursor.toISOString());
  }
  return out;
}

/**
 * Count how many times a cron expression fires inside the 24-hour window
 * `(fromDate, fromDate + 24h]` — used for daily cap projections.
 */
export function countCronFiringsIn24h(cronExpr: string, timezone = 'UTC', fromDate: Date = new Date()): number {
  const endMs = fromDate.getTime() + 86_400_000;
  let cursor = fromDate;
  let count = 0;
  // Upper bound: at >=15m spacing, at most 96 firings in 24h (+1 buffer for DST fall-back 25h day).
  for (let i = 0; i < 105; i++) {
    const next = nextCronOccurrence(cronExpr, timezone, cursor);
    if (next.getTime() > endMs) break;
    count++;
    cursor = next;
  }
  return count;
}

/**
 * Estimate a representative cadence interval in seconds for cap/deadline calculations:
 * the gap between the first and second firing (floored at MIN_CRON_INTERVAL_SEC).
 */
export function estimateCronCadenceSec(cronExpr: string, timezone = 'UTC', fromDate: Date = new Date()): number {
  const first = nextCronOccurrence(cronExpr, timezone, fromDate);
  const second = nextCronOccurrence(cronExpr, timezone, first);
  const diffSec = Math.round((second.getTime() - first.getTime()) / 1000);
  return Math.max(MIN_CRON_INTERVAL_SEC, diffSec);
}

function formatClockTime(hour: number, minute: number): string {
  const period = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const mm = String(minute).padStart(2, '0');
  return `${h12}:${mm} ${period}`;
}

function formatDayOfWeekSummary(dows: number[]): string | null {
  const key = dows.join(',');
  if (key === '1,2,3,4,5') return 'Every weekday';
  if (key === '0,6') return 'Weekends';
  if (key === '0,1,2,3,4,5,6') return 'Every day';
  if (dows.length === 1) return `Every ${DOW_NAMES_FULL[dows[0]]}`;
  return dows.map((d) => DOW_NAMES_SHORT[d]).join(', ');
}

const NTH_ORDINALS = ['', '1st', '2nd', '3rd', '4th', '5th'] as const;

/** Produce a concise human-readable description of a 5-field cron expression. */
export function humanizeCron(cronExpr: string, timezone?: string | null): string {
  const parsedRes = parseCronExpr(cronExpr);
  const tzSuffix = timezone && timezone.trim() ? ` (${timezone.trim()})` : '';
  if (!parsedRes.ok) return `${String(cronExpr ?? '').trim()}${tzSuffix}`;

  const { minutes, hours, daysOfMonth, months, daysOfWeek, nthWeekdays, domWildcard, dowWildcard, normalized } = parsedRes.parsed;
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = normalized.split(' ');

  // Every N minutes: `*/N * * * *`
  if (/^\*\/(\d+)$/.test(minRaw) && hourRaw === '*' && domRaw === '*' && monthRaw === '*' && dowRaw === '*') {
    const step = Number.parseInt(minRaw.slice(2), 10);
    return `Every ${step} minutes${tzSuffix}`;
  }

  // Every hour / every N hours on a single minute: `M * * * *` or `M */N * * *`
  if (minutes.length === 1 && domRaw === '*' && monthRaw === '*' && dowRaw === '*') {
    if (hourRaw === '*') {
      const m = minutes[0];
      return m === 0 ? `Every hour${tzSuffix}` : `Every hour at :${String(m).padStart(2, '0')}${tzSuffix}`;
    }
    const hStepMatch = /^\*\/(\d+)$/.exec(hourRaw);
    if (hStepMatch) {
      const step = Number.parseInt(hStepMatch[1], 10);
      const m = minutes[0];
      const atMin = m === 0 ? '' : ` at :${String(m).padStart(2, '0')}`;
      return `Every ${step} hours${atMin}${tzSuffix}`;
    }
  }

  // Single time of day (`M H ...`)
  if (minutes.length === 1 && hours.length === 1 && monthRaw === '*') {
    const timeStr = formatClockTime(hours[0], minutes[0]);
    if (domWildcard && dowWildcard) {
      return `Every day at ${timeStr}${tzSuffix}`;
    }
    if (domWildcard && !dowWildcard) {
      if (nthWeekdays?.length === 1 && daysOfWeek.length === 0) {
        const { weekday, nth } = nthWeekdays[0];
        return `${NTH_ORDINALS[nth]} ${DOW_NAMES_FULL[weekday]} of every month at ${timeStr}${tzSuffix}`;
      }
      if (!nthWeekdays?.length) {
        const dowSummary = formatDayOfWeekSummary(daysOfWeek);
        if (dowSummary) return `${dowSummary} at ${timeStr}${tzSuffix}`;
      }
    }
    if (!domWildcard && dowWildcard && daysOfMonth.length === 1) {
      return `Day ${daysOfMonth[0]} of every month at ${timeStr}${tzSuffix}`;
    }
  }

  // Multiple times of day on everyday / weekdays
  if (minutes.length === 1 && hours.length > 1 && hours.length <= 4 && monthRaw === '*' && domWildcard && !nthWeekdays?.length) {
    const times = hours.map((h) => formatClockTime(h, minutes[0])).join(', ');
    const dayPrefix = dowWildcard ? 'Every day' : formatDayOfWeekSummary(daysOfWeek);
    if (dayPrefix) return `${dayPrefix} at ${times}${tzSuffix}`;
  }

  return `Cron "${normalized}"${tzSuffix}`;
}
