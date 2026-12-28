/**
 * MEETINGS CALENDAR-READ WARN LATCH (log-signal 3fc80b16, 2026-12-22, family
 * lead 9d50dd9e): "meetings: Google calendar read for 9e3fba7f failed (403
 * Request failed with status code 403)" fired 227 rows in 24 h — ONE ROW PER
 * MINUTE, five distinct hours. The `meetings` worker cron runs every 60 s
 * (worker.ts, MEETINGS_CRON_INTERVAL_SEC) and `readOwnerCalendars` retried the
 * SAME failing Google account on EVERY pass, re-announcing the SAME standing
 * credential/permission failure each time. A 403 on a connected account does
 * not heal inside a minute — the hourly re-warn is pure zero-information spam
 * (the retry storm class the sweep exists to catch) while the real signal is
 * the STANDING state: this owner's calendar read is failing.
 *
 * The warn row is now latched: ONE row per (provider, owner prefix, HTTP
 * status) per 24 h, fleet-wide. The claim rides the shared spawn-claim-store
 * seam (config/redis registers the Redis-backed store; this module must never
 * import config/redis itself — the hard-won spawn-claim-store rule) so the
 * latch survives worker process rotation — a per-process-only latch would let
 * a rotated worker re-announce the same standing condition (log-signal
 * 99efc019, e9ea614bb3). The local half is a WINDOW, not a lifetime Set: once
 * the 24 h window lapses a stable process re-claims (one row per day, never
 * permanent silence). The claim is RACED against a short unref'd timeout — a
 * store that cannot answer (node-redis QUEUES while reconnecting) must not
 * stall the cron pass; a hung claim is treated like a store error (fail-open:
 * this process warns once and remembers).
 *
 * KEYED BY provider + ownerId.slice(0, 8) + the HTTP status (or the error
 * message head when there is no status): a NEW status — e.g. 401/429 after a
 * 403 — or a different owner announces under its own key, so a change in the
 * failure class is always heard.
 *
 * The MESSAGE TEXT is byte-identical to the pre-fix line (same template, same
 * bare logger.warn, no second arg), so the sweep's fingerprint and the
 * ticket's own acceptance metric (messagePattern "meetings: Google calendar
 * read for", bar <= 2 over 24 h) keep measuring the real class — the fix
 * bounds the FREQUENCY, it never blanks the signal (the 1385 vacuous-pass
 * trap: a log-signal fix that changes the emitted text or its source makes
 * the metric pass while measuring nothing).
 *
 * Release switch MEETINGS_CALENDAR_READ_WARN_LATCH_DISABLED=1 restores the
 * pre-fix per-pass contract — every failed calendar read warns again — for
 * the emergency where the per-pass volume is the signal an operator wants.
 */
import logger from '../../../utils/logger';
import { activeSpawnClaimStore } from '../platform/spawn-claim-store';

const CALENDAR_READ_WARN_WINDOW_SEC = 24 * 60 * 60;
const CALENDAR_READ_WARN_CLAIM_TIMEOUT_MS = 500;

/** latch key → epoch ms of this process's last local decision (claim won, lost, timed out or no store). */
const calendarReadWarnedAt = new Map<string, number>();

/** Kill switch: =1 restores the pre-fix per-pass warn (this site had NO latch before 3fc80b16, so the escape hatch is the full restore). */
export function calendarReadWarnLatchDisabled(): boolean {
  return process.env.MEETINGS_CALENDAR_READ_WARN_LATCH_DISABLED === '1';
}

/** Test isolation only — forget the per-process half of the latch. */
export function __resetCalendarReadWarnLatchForTests(): void {
  calendarReadWarnedAt.clear();
}

/**
 * A rejection that arrives after `ms` — `cancel()` stops it. The timer is
 * unref'd, so a store that never answers cannot hold the process open.
 */
function timeoutRejection(ms: number, what: string): { promise: Promise<never>; cancel: () => void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(what)), ms);
    t.unref?.();
  });
  return { promise, cancel: () => { if (t) clearTimeout(t); } };
}

/**
 * A calendar-read failure warn, latched to one row per key per 24 h fleet-wide
 * (the per-process window when no shared store is registered). The caller
 * builds the exact pre-fix line so the message text stays byte-identical.
 */
export async function warnCalendarReadOnce(key: string, line: string): Promise<void> {
  if (calendarReadWarnLatchDisabled()) {
    logger.warn(line);
    return;
  }
  const last = calendarReadWarnedAt.get(key);
  if (last !== undefined && Date.now() - last < CALENDAR_READ_WARN_WINDOW_SEC * 1000) return;
  try {
    const store = activeSpawnClaimStore();
    if (store) {
      const race = timeoutRejection(CALENDAR_READ_WARN_CLAIM_TIMEOUT_MS, 'meetings calendar-read warn claim timed out');
      let won: boolean;
      try {
        won = await Promise.race([
          store.claim(
            `digby:meetings:calendar-read-warn:${key}`,
            new Date().toISOString(),
            CALENDAR_READ_WARN_WINDOW_SEC,
          ),
          race.promise,
        ]);
      } finally { race.cancel(); }
      if (!won) {
        // Another process already announced this failure inside the 24 h
        // window — remember locally too, so later passes in THIS process skip
        // the claim round-trip entirely (until the window lapses).
        calendarReadWarnedAt.set(key, Date.now());
        return;
      }
    }
  } catch { /* fail-open — store error OR hung claim: the per-process window below still bounds this process */ }
  calendarReadWarnedAt.set(key, Date.now());
  logger.warn(line);
}
