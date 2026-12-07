/**
 * [CURRENT DATE & TIME] block builder — dependency-free on purpose.
 *
 * Extracted from chat-context.ts (2026-09-08) so background services that
 * must NOT import the chat-context module (prisma/redis/rag/memory graph, and
 * an import cycle via user-facts.service → suggested-questions.service) can
 * still hand a model the exact same date block every chat query receives.
 * chat-context.ts re-exports both symbols, so existing importers are unchanged.
 *
 * 2026-12-01 (ticket 460cef8f): the User local line now carries the numeric
 * UTC offset (utcOffsetLabel, from the server's live IANA tzdata) plus a
 * trust rule. A chat model with pre-2026 DST memory "corrected" Vancouver's
 * UTC-7 winter clock (BC adopted permanent DST in March 2026, tzdata 2026b)
 * and told the user his meeting was at 5:00 PM PST instead of 6:00 PM PDT.
 */

/**
 * Owner convention (ticket 63698528 — "aren't you always supposed to show time
 * as both z and user?"): every timestamp REPORTED TO THE USER renders both
 * clocks — local first, the UTC instant in parentheses. Passed as
 * buildDateTimeBlock's extraNote whenever the user's timezone is known (the
 * chat injection below; the coding surface derives its own rule with the
 * user-vs-machine split in coding/datetime-context.ts).
 */
export const dualTimestampRule = (tz: string) =>
  `Timestamp rule: when reporting any time to the user, render BOTH clocks — the user's local time (${tz}) first, with the UTC instant in parentheses, e.g. "10:30 PM PDT (05:30Z)". Never a bare Zulu-only or local-only timestamp.`;

/**
 * Numeric UTC offset for a zone at an instant, from the server's live IANA
 * tzdata (ticket 460cef8f): 'UTC-07:00', 'UTC+05:30', 'UTC+00:00'. Intl
 * 'longOffset' renders 'GMT-07:00' / 'GMT+05:30' (some ICUs render UTC+0 as
 * bare 'GMT') — respelled 'UTC…' so the local line can be verified directly
 * against the ISO 8601 line beside it. undefined on any failure: the caller
 * then omits the offset (never the zone name, never the whole line).
 */
export function utcOffsetLabel(now: Date, timeZone: string): string | undefined {
  try {
    const raw = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(now)
      .find((p) => p.type === 'timeZoneName')?.value;
    if (!raw?.startsWith('GMT')) return undefined;
    const rest = raw.slice(3);
    return rest === '' ? 'UTC+00:00' : `UTC${rest}`;
  } catch {
    return undefined;
  }
}

export function buildDateTimeBlock(userTimezone?: string, extraNote?: string): string {
  const now = new Date();
  const weekday   = now.toLocaleDateString('en-US', { weekday: 'long',  timeZone: 'UTC' });
  const monthName = now.toLocaleDateString('en-US', { month: 'long',   timeZone: 'UTC' });
  const day       = now.getUTCDate();
  const year      = now.getUTCFullYear();
  const timeStr   = now.toLocaleTimeString('en-US', {
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    timeZone: 'UTC', hour12: false,
  });
  const startOfYear = new Date(Date.UTC(year, 0, 1));
  const dayOfYear   = Math.ceil((now.getTime() - startOfYear.getTime()) / 86400000);
  const quarter     = Math.ceil((now.getUTCMonth() + 1) / 3);

  // Build user's local time block if timezone is available.
  // This is CRITICAL for calendar queries — without it, the AI miscalculates
  // "today" vs "tomorrow" when the user's local date differs from UTC date.
  let localTimeBlock = '';
  if (userTimezone) {
    try {
      const localWeekday = now.toLocaleDateString('en-US', { weekday: 'long', timeZone: userTimezone });
      const localMonth   = now.toLocaleDateString('en-US', { month: 'long', timeZone: userTimezone });
      const localDay     = now.toLocaleDateString('en-US', { day: 'numeric', timeZone: userTimezone });
      const localYear    = now.toLocaleDateString('en-US', { year: 'numeric', timeZone: userTimezone });
      const localTime    = now.toLocaleTimeString('en-US', {
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        timeZone: userTimezone, hour12: true, timeZoneName: 'short',
      });
      // Ticket 460cef8f: the numeric UTC offset rides beside the zone name so
      // a model can verify the local line against the ISO 8601 line above
      // instead of "correcting" it from memorized historical DST rules.
      const offset = utcOffsetLabel(now, userTimezone);
      localTimeBlock = `\nUser local: ${localWeekday}, ${localMonth} ${localDay}, ${localYear} at ${localTime} (${userTimezone}${offset ? `, ${offset}` : ''})`;
      localTimeBlock += `\nIMPORTANT : When the user says "today", "tomorrow", "this week", etc., use the USER LOCAL date above — NOT the UTC date. Calendar events should be described relative to the user's local date.`;
      // Ticket 460cef8f: the anti-gaslighting rule — the local line is
      // rendered from the server's live tzdata, never from model memory.
      localTimeBlock += `\nTimezone truth: the User local line and its UTC offset come from the server's live IANA tzdata — ALWAYS trust them as ground truth and NEVER override them or claim a "clock-offset bug" from memorized historical DST rules (zone rules change, e.g. a zone adopting permanent DST).`;
    } catch {
      // Invalid timezone string — skip local time block
    }
  }

  return `[CURRENT DATE & TIME — USE THIS DIRECTLY, NO WEB SEARCH NEEDED]
Date      : ${weekday}, ${monthName} ${day}, ${year}
Time      : ${timeStr} UTC
ISO 8601  : ${now.toISOString()}
Unix ts   : ${Math.floor(now.getTime() / 1000)}
Quarter   : Q${quarter} of ${year}   (Day ${dayOfYear} of the year)${localTimeBlock}
Note      : If the user asks what time/date/day/year it is, answer from the above — no web search required.${extraNote?.trim() ? `\n${extraNote.trim()}` : ''}
[/CURRENT DATE & TIME]`;
}
