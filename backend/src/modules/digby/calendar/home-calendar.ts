/**
 * The home Today card's two calendar HALVES, as module-level functions.
 *
 * WHY MODULE-LEVEL, NEVER CLASS METHODS (ticket 9ea25082, 2026-11-07).
 * `crossmodel.routes.ts` wires handlers as BARE callbacks
 * (`router.get('/calendar-events', controller.getCalendarEventsForHome)`), and
 * Express calls a bare callback with NO receiver — `this` is undefined inside
 * it. When the unified 2026-11-06 card reached its halves through
 * `this.buildGoogleHomeCalendar(...)` / `this.buildAppleHomeCalendar(...)`,
 * EVERY GET /api/digby/calendar-events FAILED with
 * "Cannot read properties of undefined (reading 'buildGoogleHomeCalendar')"
 * before either half ran: the card was empty for every user, and prod logged it
 * 24x/24h at error level, source error-handler.
 *
 * HOW THE THROW ESCAPED BOTH CATCHES, MEASURED (adversarial review of this
 * very change, 2026-11-07 — the first draft of this comment said "synchronous
 * throw" and that was WRONG). `getCalendarEventsForHome` is an `async` method,
 * and an async body converts a throw into a REJECTED PROMISE:
 *     const p = c.handler.call(undefined);   // returns a Promise
 *     p.then(...).catch(e => ...)            // ASYNCHRONOUS rejection
 * So the failure was a rejected promise, which is why Express 5 forwards it to
 * the error handler and why prod stamped `source: error-handler`. It still beat
 * both per-half `.catch()`es, because those attach to the RESULT of
 * `this.buildGoogleHomeCalendar(...)` — and the property READ on `this` fails
 * while evaluating that argument, before any promise exists to attach to.
 * `Promise.all([...])` cannot help either: its argument array is evaluated
 * first. The conclusion (no graceful degrade, nothing in the handler contained
 * it) stands; only the causality is stated correctly here.
 *
 * WHY THE EXTRACTION RATHER THAN `.bind()`. Binding the handler in the route
 * table would hide the dependency instead of removing it — the repo already
 * treats a `.bind(` on a route-wired handler as the smell (see the ffbf1315
 * suite's structural case, which asserts the controls are wired WITHOUT a
 * receiver). So this takes ffbf1315's own remedy: the helpers live here as
 * plain functions, and the controller keeps its documented invariant that NO
 * method on it touches `this`, so any handler can always be called unbound.
 * Pinned by
 * backend/src/modules/digby/home-calendar.controller.9ea25082.test.ts,
 * which replays the crash unbound AND asserts the controller source is free of
 * `this.` — a future refactor that reintroduces the receiver fails the suite
 * instead of silently emptying the owner's calendar card again.
 */
import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { parseCalendarEventsText } from '../calendar-events.parser';
import { appleEventsForCard, mergeAppleAndGoogleEvents } from './home-calendar-merge';
import { resolveUserTimezone } from '../live-location';

/**
 * The GOOGLE half of the home Today card, as a plain payload — extracted
 * (2026-11-06) so the Apple Calendar half can be merged in without
 * duplicating Google's several early-return branches. Behaviour is
 * unchanged: `connected` still tracks the Google row only, and a failed
 * Google read still reports `error: 'unavailable' | 'reconnect'`.
 */
export async function buildGoogleHomeCalendar(userId: string): Promise<any> {
  // Owner 2026-10-21 ("where did the calendar view go from the main
  // homepage?"): a connected calendar whose fetch failed used to answer
  // `connected:false` (the catch) or `connected:true, events:[]` (the fan-out
  // failure text parsed to nothing) — both made the home Today card vanish
  // as if the calendar had never been connected. `connected` now tracks the
  // Google row, and a failed read carries `error:'unavailable'` so the card
  // can say so and offer a retry.
  let connected = false;

  try {
    if (!process.env.GOOGLE_OAUTH_CLIENT_ID) {
      return { connected: false, events: [] };
    }

    const googleRow = await (prisma as any).googleOAuthToken.findFirst({
      where: { userId },
      select: { userId: true },
    });

    if (!googleRow) {
      return { connected: false, events: [] };
    }
    connected = true;

    const googleMcp = await import('../google/google-mcp');

    // Dead credentials (the 2026-10-21 case: Google OAuth client id / secret
    // rotated ⇒ every refresh token minted under the old client fails) —
    // `getAllValidTokens` then yields no account and the fetch returned ''
    // = "Nothing today". Say RECONNECT instead; the card links to
    // Account → Integrations.
    const resolution = await googleMcp.resolveGoogleAccount(userId);
    if (!resolution.ok) {
      if (resolution.reason === 'refresh_failed') {
        logger.warn(`getCalendarEventsForHome: Google token refresh failed for userId=${userId} — reconnect needed`);
        return { connected: true, events: [], error: 'reconnect' };
      }
      if (resolution.reason === 'not_connected') {
        return { connected: false, events: [] };
      }
    }

    // Load user's timezone from memory so we query the correct "today"
    // (server runs in UTC; without this, a user at 10 PM EDT sees tomorrow's events)
    let userTz = 'UTC';
    try {
      const mem = await prisma.userMemory.findUnique({ where: { userId }, select: { facts: true } });
      const facts = (mem?.facts as Record<string, string>) || {};
      if (facts.timezone) userTz = facts.timezone;
      // 2026-11-24: the device-reported zone outranks the memory fact, so
      // "today" is the user's actual day when they travel (live-location.ts).
      userTz = (await resolveUserTimezone(userId, facts.timezone).catch(() => undefined)) ?? userTz;
    } catch { /* non-fatal — fall back to UTC */ }

    // Compute start/end of "today" in the user's local timezone, then convert to UTC.
    // We get the user's local date string (e.g. "2026-04-13") and build midnight/end-of-day
    // in their timezone by computing the UTC offset from the timezone.
    const now = new Date();
    const localDateStr = now.toLocaleDateString('en-CA', { timeZone: userTz }); // "2026-04-13" (ISO format)

    // Compute the UTC offset for the user's timezone by comparing the same instant
    // formatted in UTC vs the user's timezone. This correctly handles DST.
    const utcParts = now.toLocaleString('en-US', { timeZone: 'UTC', hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const tzParts  = now.toLocaleString('en-US', { timeZone: userTz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const parseLocaleDate = (s: string) => {
      // Format: "MM/DD/YYYY, HH:MM:SS" — parse to a comparable timestamp
      const m = s.match(/(\d+)\/(\d+)\/(\d+),?\s*(\d+):(\d+):(\d+)/);
      if (!m) return 0;
      return Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4] === 24 ? 0 : +m[4], +m[5], +m[6]);
    };
    const utcMs = parseLocaleDate(utcParts);
    const tzMs  = parseLocaleDate(tzParts);
    // offsetMs = how many ms to ADD to a "local wall clock" Date to get UTC
    // e.g. for EDT (UTC-4): offsetMs = +4h (local midnight + 4h = UTC midnight of that local day)
    const offsetMs = utcMs - tzMs;

    // Build start/end of day as UTC ISO strings
    const startUtc = new Date(new Date(`${localDateStr}T00:00:00Z`).getTime() + offsetMs);
    const endUtc   = new Date(new Date(`${localDateStr}T23:59:59Z`).getTime() + offsetMs);

    logger.info(`getCalendarEventsForHome: userTz=${userTz}, localDate=${localDateStr}, queryRange=${startUtc.toISOString()} to ${endUtc.toISOString()}`);

    const rawEvents = await googleMcp.getCalendarEvents(userId, startUtc.toISOString(), endUtc.toISOString(), 25, userTz);

    if (!rawEvents || rawEvents.trim() === '') {
      return { connected: true, events: [], day: localDateStr, tz: userTz };
    }
    // The fan-out returns its failure text (no section header) when EVERY
    // account failed — that is an outage to report, not an empty day.
    if (!rawEvents.includes('[Google Calendar Events]')) {
      logger.warn(`getCalendarEventsForHome: calendar fetch failed for userId=${userId}: ${rawEvents.slice(0, 200)}`);
      return { connected: true, events: [], error: 'unavailable', day: localDateStr, tz: userTz };
    }

    const events = parseCalendarEventsText(rawEvents, userTz);
    logger.info(`getCalendarEventsForHome: found ${events.length} events for userId=${userId}`);
    return { connected: true, events: events.slice(0, 20), day: localDateStr, tz: userTz };
  } catch (error: any) {
    logger.error('getCalendarEventsForHome error:', error.message);
    return { connected, events: [], ...(connected ? { error: 'unavailable' } : {}) };
  }
}

/**
 * The APPLE half of the home Today card: today's events from the owner's Mac,
 * already filtered to the local day, normalised into the card's display
 * shape. Never throws; a failure is a classified state with `events: []`
 * (an empty ARRAY is safe here because `state` says whether it means "free
 * day" or "couldn't read" — the card reads the state).
 */
export async function buildAppleHomeCalendar(userId: string, opts: { device?: string | null } = {}): Promise<any> {
  const { readAppleCalendar } = await import('./apple-calendar');
  // Explicit device selection (?device=<label>, extracted by the caller) —
  // the honest way to look at a particular Mac (and the only way to inspect
  // one that is not the default).
  const device = typeof opts.device === 'string' && opts.device ? opts.device : null;
  // 2 days so "today" is always inside the window even across a DST/timezone
  // boundary; the local-day filter below is what actually scopes the card.
  const read = await readAppleCalendar(userId, { device, days: 2 });
  if (read.state !== 'ok' || !read.events) {
    return { state: read.state, device: read.device, via: read.via, events: [], error: read.error, consent: read.consent, skippedSignedOut: read.skippedSignedOut };
  }
  let userTz = 'UTC';
  try {
    const mem = await prisma.userMemory.findUnique({ where: { userId }, select: { facts: true } });
    const facts = (mem?.facts as Record<string, string>) || {};
    if (facts.timezone) userTz = facts.timezone;
    userTz = (await resolveUserTimezone(userId, facts.timezone).catch(() => undefined)) ?? userTz;
  } catch { /* fall back to UTC */ }
  const forCard = appleEventsForCard(read.events, userTz);
  // day/tz ride BOTH halves so the cache envelope can stamp the LOCAL day the
  // card was built for (a card built for yesterday's local day is never
  // served, even inside the TTL — the day-rollover guard).
  return { state: 'ok', device: read.device, via: read.via, events: forCard, consent: read.consent, day: new Date().toLocaleDateString('en-CA', { timeZone: userTz }), tz: userTz };
}

// ── The card ORCHESTRATOR: cache + bounded first paint (ticket 4de9717e) ──────
//
// WHY THIS EXISTS (measured 2026-12-02, ticket 4de9717e). The route crossed
// the slow-route hotspot 10×: p50 16 841 ms / max 22 529 ms. Box-a logs
// attribute it — the GOOGLE half answers in ~1 s (3 accounts, parallel
// fan-out), while the APPLE half is a synchronous Mac round-trip (agent-link
// dispatch, 30 s budget) that was taking ~16 s, and the response waits for
// BOTH, so the route inherited the slower leg. The +874 MB RSS rows are
// ambient process growth absorbed during that long wait (7 of 9 flagged
// requests showed ≤ 83 MB; the two big ones coincide with bursts other FAST
// routes absorbed in ~2.5 s windows — the ff001f00 pattern), so shrinking the
// wait shrinks the attribution with it.
//
// THE FIX, three parts:
//   • A SHORT per-user response cache in Redis (`user:home-calendar:<id>`,
//     the news / suggested-questions idiom): a fresh entry (< 60 s) is served
//     as-is; a stale one (< 10 min) is served IMMEDIATELY and revalidated in
//     the background — stale-while-revalidate, so the card is always fast and
//     at most one TTL + one Mac read behind.
//   • A BOUNDED first paint on a cache miss: the cold path waits at most
//     HOME_CALENDAR_FIRST_PAINT_WAIT_MS (4 s) for the full card, plus at most
//     HOME_CALENDAR_FIRST_PAINT_GOOGLE_WAIT_MS (1 s) for the Google half if
//     the completion has already outlived the first wait — together the
//     route's 5 s designed budget. A Mac that answers within it serves the
//     full card (the 2026-11-26 profile's 3 717 ms case). A slow Mac serves
//     Google plus the Apple half in its classified "read still in flight"
//     state — never an empty free day (the 9ea25082 contract) — while the
//     SAME dispatch keeps running and fills the cache when it lands; a slow
//     GOOGLE leg is reported as a failed read (`error:'unavailable'`), also
//     never a silent empty card.
//   • ONE dispatch per refresh: the in-flight completion is shared by every
//     concurrent caller (the decision-gate chainRefresh pattern), so a burst
//     of home loads cannot stack Mac reads. An explicit `?device=` request
//     bypasses all of it and keeps the pre-cache synchronous behaviour: an
//     intentional inspection of one named Mac answers or says why it cannot.

const HOME_CALENDAR_CACHE_KEY = (userId: string) => `user:home-calendar:${userId}`;
/** A cached card younger than this is served silently ("fresh"). */
const HOME_CALENDAR_FRESH_MS = 60_000;
/** Redis eviction — a cached card older than this is not even served stale. */
const HOME_CALENDAR_STALE_TTL_SEC = 600;
/** How long a cache-miss response may WAIT for the full card before falling
 *  back to the first paint (Google + Apple-pending). Keeps the cold path
 *  inside the route's 5 s designed budget (slow-route-telemetry).
 */
export const HOME_CALENDAR_FIRST_PAINT_WAIT_MS = 4_000;
/** Second bound of the same first paint: once the completion has outlived the
 *  wait above, a GOOGLE half that has still not answered gets this long
 *  before the response reports it as a failed read — a stalled token refresh
 *  or MCP fan-out must not inherit the route either (the review's finding 1:
 *  the bound has to cover the whole first paint, not only the race). 4 s +
 *  1 s = the route's 5 s designed budget (slow-route-telemetry). */
export const HOME_CALENDAR_FIRST_PAINT_GOOGLE_WAIT_MS = 1_000;

/** One shared in-flight refresh per user — see the module doc above. */
interface HomeCalendarRefresh {
  google: Promise<any>;
  completion: Promise<any>;
}
const inflightRefresh = new Map<string, HomeCalendarRefresh>();

/** Test seam — the in-flight map is module state (the Redis side is already
 *  controllable through the mocked redis client). */
export function __resetHomeCalendarCacheForTests(): void {
  inflightRefresh.clear();
}

/** The local date string for a tz, or undefined when the tz is unusable. */
function localDayFor(tz: string): string | undefined {
  try {
    return new Date().toLocaleDateString('en-CA', { timeZone: tz });
  } catch {
    return undefined;
  }
}

/** Read the cached card. Fail-open: a Redis outage or a corrupt entry is a
 *  MISS, never a broken card. Guards: the envelope version and the payload's
 *  events/connected shape (an entry written by a different deploy is a miss,
 *  not a live grenade), and the LOCAL DAY the card was built for — a card
 *  stamped with a different local day than today's is a miss even inside the
 *  TTL, so yesterday's card can never render as today's (review finding 3). */
async function readCachedCard(userId: string): Promise<{ payload: any; fresh: boolean } | null> {
  try {
    const raw = await redisClient.get(HOME_CALENDAR_CACHE_KEY(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { v?: unknown; at?: unknown; day?: unknown; tz?: unknown; payload?: any } | null;
    if (
      !parsed || parsed.v !== 1 || typeof parsed.at !== 'number' ||
      !parsed.payload || typeof parsed.payload !== 'object' ||
      !Array.isArray(parsed.payload.events) || typeof parsed.payload.connected !== 'boolean'
    ) return null;
    if (typeof parsed.day === 'string' && typeof parsed.tz === 'string') {
      const today = localDayFor(parsed.tz);
      if (today && today !== parsed.day) return null; // built for another local day → rebuild
    }
    return { payload: parsed.payload, fresh: Date.now() - parsed.at < HOME_CALENDAR_FRESH_MS };
  } catch {
    return null;
  }
}

/** Write the cached card. Fail-open: the response was already computed. The
 *  envelope carries the version, the build instant, and (when a half knew
 *  them) the local day + tz the card was built for. */
async function writeCachedCard(userId: string, payload: any, day?: string, tz?: string): Promise<void> {
  try {
    await redisClient.setEx(
      HOME_CALENDAR_CACHE_KEY(userId),
      HOME_CALENDAR_STALE_TTL_SEC,
      JSON.stringify({ v: 1, at: Date.now(), ...(day ? { day } : {}), ...(tz ? { tz } : {}), payload }),
    );
  } catch (e: any) {
    logger.warn(`home-calendar: cache write failed (non-blocking): ${e?.message || e}`);
  }
}

/** Resolve with the promise's value, or `undefined` once `ms` elapses. The
 *  underlying promise is NEVER cancelled — the whole point is to let the Mac
 *  read finish and fill the cache after the response has gone out. A
 *  rejection also resolves `undefined` (the halves log their own failures). */
function raceDeadline<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(undefined); },
    );
  });
}

/** The Apple half for a first-paint response whose Mac read has not landed
 *  yet: its CLASSIFIED state, so the card renders "still fetching" rather
 *  than an empty free day (the 9ea25082 contract — only `state:'ok'` may be
 *  rendered as a day). Mirrors the shape the controller's per-half catch has
 *  always used for a failed Apple half. */
function applePendingHalf(): any {
  return {
    state: 'calendar-unreachable',
    device: null,
    via: 'none',
    events: [],
    error: 'The Mac calendar read is still running — the card will pick it up on your next load.',
    pending: true,
  };
}

/** The per-half fallbacks the controller historically attached inline. */
function googleHalf(userId: string): Promise<any> {
  return buildGoogleHomeCalendar(userId).catch((e: any) => {
    logger.warn(`getCalendarEventsForHome: Google half failed: ${e?.message || e}`);
    return { connected: false, events: [], error: 'unavailable' };
  });
}
function appleHalf(userId: string, device?: string | null): Promise<any> {
  return buildAppleHomeCalendar(userId, { device }).catch((e: any) => {
    logger.warn(`getCalendarEventsForHome: Apple half failed: ${e?.message || e}`);
    return { state: 'calendar-unreachable' as const, events: [] as any[], error: 'The Mac calendar could not be read.' };
  });
}

/** Assemble the card's `data` payload from the two halves — moved VERBATIM
 * from the controller (ticket 4de9717e) so the cache stores and serves the
 * exact same shape the route has always answered.
 *
 * Merge semantics (unchanged, documented where they were): Google events keep
 * their exact old shape (title/startTime/startEpoch/account/aiPrompts …) plus
 * `source:'google'`; Apple events are normalised into the SAME display shape
 * with `source:'apple'` and the source device label; `connected` becomes
 * "SOME calendar is connected"; `apple` carries this Mac read's own state so
 * the card can be honest about the Apple half (never-requested / denied /
 * no-account / unreachable) without turning the whole card into an error.
 * DEDUPE is deliberately conservative (mergeAppleAndGoogleEvents): a pair is
 * collapsed only when the normalised title matches AND the start instants
 * agree within 60 s — showing a duplicate once is better than showing the
 * same meeting twice, but silently DELETING a distinct event is worse still.
 */
export function assembleHomeCardData(google: any, apple: any): any {
  const googleEvents: any[] = Array.isArray(google?.events) ? google.events.map((e: any) => ({ ...e, source: 'google' })) : [];
  const appleEvents: any[] = Array.isArray(apple?.events) ? apple.events : [];
  const events = mergeAppleAndGoogleEvents(appleEvents, googleEvents).slice(0, 40);

  // `connected` = SOME source can serve (keeps the old Google semantics when
  // no Apple Mac is paired, and stops hiding the card from an Apple-only user).
  const appleUsable = apple?.state === 'ok';
  const connected = Boolean(google?.connected) || appleUsable;

  // A Google-only outage keeps its historical `error` so the existing card
  // copy is unchanged; an Apple-only problem rides `apple.state` instead.
  const data: any = { connected, events };
  if (google?.error) data.error = google.error;
  if (apple) {
    data.apple = {
      state: apple.state,
      device: apple.device ?? null,
      via: apple.via ?? 'none',
      ...(apple.error ? { error: apple.error } : {}),
      ...(apple.consent ? { consent: apple.consent } : {}),
      ...(apple.skippedSignedOut?.length ? { skippedSignedOut: apple.skippedSignedOut } : {}),
      ...(apple.pending ? { pending: true } : {}),
    };
  }
  return data;
}

/** Start (or join) the ONE in-flight refresh for this user. Every cold or
 *  stale-serving request shares it, so the Mac is asked once. The completion
 *  writes the cache when it lands and never rejects past its consumers. */
function ensureInflightRefresh(userId: string): HomeCalendarRefresh {
  const existing = inflightRefresh.get(userId);
  if (existing) return existing;

  const googleStarted = Date.now();
  const google = googleHalf(userId);
  const appleStarted = Date.now();
  const completion = (async () => {
    const [g, a] = await Promise.all([google, appleHalf(userId)]);
    const payload = assembleHomeCardData(g, a);
    await writeCachedCard(userId, payload, g?.day ?? a?.day, g?.tz ?? a?.tz);
    logger.info(`getCalendarEventsForHome: card refreshed for userId=${userId} — google=${Date.now() - googleStarted}ms apple=${Date.now() - appleStarted}ms`);
    return payload;
  })();

  const ctx: HomeCalendarRefresh = { google, completion };
  // Fire-and-forget safety for the background (stale-serve) reference; every
  // racer attaches its own handlers via raceDeadline. The in-flight slot
  // always clears, so a failed refresh can never wedge a user.
  completion
    .catch(() => { /* per-half failures are logged by the halves */ })
    .finally(() => {
      if (inflightRefresh.get(userId) === ctx) inflightRefresh.delete(userId);
    });
  inflightRefresh.set(userId, ctx);
  return ctx;
}

/** The route's whole body after auth: the cached, bounded-first-paint card.
 *  `firstPaintWaitMs` / `firstPaintGoogleWaitMs` exist for the 9ea25082 suite
 *  (production always uses the defaults); `device` is the caller-extracted
 *  `?device=` param. */
export async function getHomeCalendarData(
  userId: string,
  opts: { device?: string | null; firstPaintWaitMs?: number; firstPaintGoogleWaitMs?: number } = {},
): Promise<any> {
  // An explicit device is an intentional inspection of ONE named Mac: the
  // pre-cache synchronous behaviour, uncached (the Apple device policy in
  // apple-calendar.ts answers or says why it cannot).
  if (opts.device) {
    const [google, apple] = await Promise.all([googleHalf(userId), appleHalf(userId, opts.device)]);
    return assembleHomeCardData(google, apple);
  }

  const cached = await readCachedCard(userId);
  if (cached) {
    if (!cached.fresh) ensureInflightRefresh(userId); // stale → revalidate behind the response
    return cached.payload;
  }

  // Cold: ONE shared refresh; the response waits only up to the first-paint bounds.
  const ctx = ensureInflightRefresh(userId);
  const full = await raceDeadline(ctx.completion, opts.firstPaintWaitMs ?? HOME_CALENDAR_FIRST_PAINT_WAIT_MS);
  if (full !== undefined) return full;
  const google = await raceDeadline(ctx.google, opts.firstPaintGoogleWaitMs ?? HOME_CALENDAR_FIRST_PAINT_GOOGLE_WAIT_MS);
  if (google === undefined) {
    // A Google half that cannot answer inside the first-paint budget is a
    // FAILED read from this request's point of view: report `unavailable`
    // (the 2026-10-21 owner contract), never a silently empty connected card.
    // The shared completion keeps running and fills the cache when it lands.
    return assembleHomeCardData({ connected: false, events: [], error: 'unavailable' }, applePendingHalf());
  }
  return assembleHomeCardData(google, applePendingHalf());
}
