/**
 * SUP-5 proactive agents — WHEN a pass runs, in the owner's local time.
 *
 * The owner's timezone is the one every other local-time feature reads (the
 * daily news briefing: user_memory.facts.timezone), falling back to UTC. A
 * day's pass SLOTS are:
 *
 *   the morning pass at workStartHour (when on), then every cadenceHours from
 *   workStartHour while inside working hours [workStartHour, workEndHour);
 *   weekends skipped when weekdaysOnly; any slot inside quiet hours dropped.
 *
 * e.g. 4 h, 8–18, morning on → 08:00 (morning), 12:00, 16:00.
 *
 * Pure (Intl only): every function takes `now` and the zone.
 */

import type { ProactiveSettings } from './proactive-limits';

/** A valid IANA zone, else 'UTC'. */
export function safeTimeZone(tz: unknown): string {
  if (typeof tz !== 'string' || !tz.trim()) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return tz.trim();
  } catch {
    return 'UTC';
  }
}

interface LocalParts { year: number; month: number; day: number; hour: number; minute: number; weekday: number }

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The wall-clock parts of an instant in a zone. */
export function localParts(at: Date, tz: string): LocalParts {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short',
  });
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(at)) p[part.type] = part.value;
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: Number(p.hour) % 24, minute: Number(p.minute), weekday: WEEKDAY[p.weekday] ?? 0,
  };
}

/** The zone's offset from UTC at an instant, in minutes. */
function offsetMinutes(at: Date, tz: string): number {
  const p = localParts(at, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return Math.round((asUtc - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/** The instant a local wall-clock time names in a zone (DST-safe to the hour; a skipped hour lands just after it). */
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let t = guess - offsetMinutes(new Date(guess), tz) * 60_000;
  const second = guess - offsetMinutes(new Date(t), tz) * 60_000;
  if (second !== t) t = second;
  return new Date(t);
}

/** True when the local hour falls inside [start, end) — wrapping midnight; start === end = never. */
export function inHourWindow(hour: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

export function isQuietTime(now: Date, s: ProactiveSettings, tz: string): boolean {
  return inHourWindow(localParts(now, tz).hour, s.quietStartHour, s.quietEndHour);
}

/** The local hours of one day's slots, in order (deduplicated). Pure. */
export function slotHours(s: ProactiveSettings): number[] {
  const out = new Set<number>();
  if (s.morningPass) out.add(s.workStartHour);
  for (let h = s.workStartHour + s.cadenceHours; h < s.workEndHour; h += s.cadenceHours) out.add(h);
  return [...out]
    .filter((h) => !inHourWindow(h, s.quietStartHour, s.quietEndHour))
    .sort((a, b) => a - b);
}

/** Is this local hour the morning pass's slot? */
export function isMorningSlot(at: Date, s: ProactiveSettings, tz: string): boolean {
  return s.morningPass && localParts(at, tz).hour === s.workStartHour;
}

/**
 * The next pass slot strictly after `after` (null when the settings leave no
 * slot at all — e.g. working hours entirely inside quiet hours). Pure.
 */
export function nextPassAt(after: Date, s: ProactiveSettings, tz: string): Date | null {
  const zone = safeTimeZone(tz);
  const hours = slotHours(s);
  if (!hours.length) return null;
  const start = localParts(after, zone);
  // Walk local days (UTC-noon arithmetic avoids DST edges when stepping days).
  for (let i = 0; i < 9; i += 1) {
    const dayNoon = new Date(Date.UTC(start.year, start.month - 1, start.day, 12) + i * 86_400_000);
    const y = dayNoon.getUTCFullYear();
    const m = dayNoon.getUTCMonth() + 1;
    const d = dayNoon.getUTCDate();
    const weekday = dayNoon.getUTCDay();
    if (s.weekdaysOnly && (weekday === 0 || weekday === 6)) continue;
    for (const h of hours) {
      const at = zonedTime(y, m, d, h, 0, zone);
      if (at.getTime() > after.getTime()) return at;
    }
  }
  return null;
}

/**
 * Is a scheduled pass due now? Due when the most recent slot at or before
 * `now` is within `graceMs` and no pass ran since that slot (so an early or
 * late firing, or a resume, never doubles a pass and never catches up a
 * missed day). Pure.
 */
export function passDueNow(now: Date, s: ProactiveSettings, tz: string, lastPassAt: Date | null, graceMs = 90 * 60_000): boolean {
  const zone = safeTimeZone(tz);
  if (isQuietTime(now, s, zone)) return false;
  const slot = previousSlot(now, s, zone);
  if (!slot) return false;
  if (now.getTime() - slot.getTime() > graceMs) return false;
  return !lastPassAt || lastPassAt.getTime() < slot.getTime() - 60_000;
}

/** The latest slot at or before `now` (within the last 8 days), or null. */
export function previousSlot(now: Date, s: ProactiveSettings, tz: string): Date | null {
  const zone = safeTimeZone(tz);
  const hours = slotHours(s);
  if (!hours.length) return null;
  const p = localParts(now, zone);
  for (let i = 0; i < 9; i += 1) {
    const dayNoon = new Date(Date.UTC(p.year, p.month - 1, p.day, 12) - i * 86_400_000);
    const weekday = dayNoon.getUTCDay();
    if (s.weekdaysOnly && (weekday === 0 || weekday === 6)) continue;
    for (const h of [...hours].reverse()) {
      const at = zonedTime(dayNoon.getUTCFullYear(), dayNoon.getUTCMonth() + 1, dayNoon.getUTCDate(), h, 0, zone);
      if (at.getTime() <= now.getTime()) return at;
    }
  }
  return null;
}

/** The start of the owner's local day containing `now` (the daily escalation cap's window). */
export function localDayStart(now: Date, tz: string): Date {
  const zone = safeTimeZone(tz);
  const p = localParts(now, zone);
  return zonedTime(p.year, p.month, p.day, 0, 0, zone);
}
