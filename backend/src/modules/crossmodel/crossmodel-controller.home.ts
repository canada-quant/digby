/**
 * CrossModelController — the home screen's cards: news headlines, suggested questions, weather and the merged
 * calendar. Split out of crossmodel.controller.ts (SEC-10, 2026-11-20; a pure move); mixed onto
 * CrossModelController there.
 */

import { Request, Response } from 'express';
// Self-host setup hardening (2026-10-20): instance-level configuration truth (pure leaf).
import { webSearchMissingOnInstance } from './platform/instance-setup';
import { utilityChainUnconfigured } from '../../utils/utility-llm';
import logger from '../../utils/logger';
import { mergeAppleAndGoogleEvents } from './calendar/home-calendar-merge';
// The two calendar halves are MODULE-LEVEL on purpose — Express calls the
// route handler with no receiver, so `this.` is undefined here (9ea25082).
import { buildGoogleHomeCalendar, buildAppleHomeCalendar } from './calendar/home-calendar';

export class CrossModelHomeHandlers {
  // ── Feeds (RETIRED, ticket 43c24152, 2026-10-20) ────────────────────────────
  // Topic feeds are gone from the product; the routes answer 410 tombstones
  // (see crossmodel.routes.ts) and every handler below was deleted with the
  // feed.service module. A topic digest is a schedule on a real chat.

  // ── Home Page News Headlines ────────────────────────────────────────────────

  // ── Home Page News Headlines ──────────────────────────────────────────────

  async getNewsHeadlines(req: Request, res: Response) {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    const userId = user.id;

    try {
      // Self-host setup hardening (2026-10-20): on a NON-production instance
      // with no search backend the briefing can never be built — say so once
      // (no background prefetch, no "checking every few seconds" poll loop).
      if (webSearchMissingOnInstance()) {
        return res.json({ success: true, data: [], unconfigured: true, unconfiguredReason: 'search' });
      }
      // Edge formatter hardening (2026-10-26, the digby.example.test outage): search
      // can be configured while the utility FORMATTER is not — a gateway-only
      // self-host with no DEEPSEEK_API_KEY / DASHSCOPE_API_KEY and no Utility
      // seat assignment. Previously that corner degraded forever
      // ("temporarily unavailable — we'll retry automatically") while retrying
      // could never succeed: the missing piece is configuration, not a
      // transient outage. Same terminal honesty as the search gate — one
      // response, no prefetch kick, no poll loop.
      // CAPABILITY-keyed, not instance-kind-keyed (review F1, 2026-10-27):
      // NOT conjunct-guarded on !isProdInstance() — an Edge deployed without
      // DIGBY_INSTANCE reads as 'prod' and the gate must still fire (the
      // reported digby.example.test box may be exactly that shape). Prod-safe on
      // its own: production's env keys make utilityChainUnconfigured() false
      // before any config read, and a read error fail-opens to false.
      if (await utilityChainUnconfigured()) {
        return res.json({ success: true, data: [], unconfigured: true, unconfiguredReason: 'formatter' });
      }
      // ── Step 1: Check Redis cache (instant — headlines pre-fetched by scheduler) ──
      const { getNewsFromCache, prefetchNewsForUser, isNewsFetchInProgress, MIN_HEALTHY_HEADLINES } = await import('./news.service');
      const cached = await getNewsFromCache(userId);
      if (cached && cached.length > 0) {
        logger.info(`getNewsHeadlines: cache hit for userId=${userId} (${cached.length} headlines)`);
        // Thin briefing (junk filtered down or degenerate fetch): still render it,
        // but kick a background refresh so it repairs without user action. The
        // Redis NX fetching lock + in-memory set dedupe concurrent kicks.
        if (cached.length < MIN_HEALTHY_HEADLINES && !isNewsFetchInProgress(userId)) {
          prefetchNewsForUser(userId).catch((err: any) => {
            logger.error(`getNewsHeadlines: background thin-cache repair failed for userId=${userId}: ${err.message}`);
          });
        }
        return res.json({ success: true, data: cached });
      }

      // ── Step 2: Cache miss — respond immediately, fetch in background ──
      // Instead of blocking the HTTP response for 15-180s while OpenAI generates
      // news, we return immediately with pending=true. The frontend retries every
      // few seconds and will pick up the cached result once the background fetch
      // completes. This ensures the home page loads instantly every time.
      const { isNewsFailureBackoff, isNewsFetchCircuitOpen } = await import('./news.service');
      // Honest degraded signal (ticket d86cf931): when the backend already knows
      // it recently failed (per-user 5-min failure backoff armed, or the fetch
      // circuit breaker open on a sustained outage), say so — the home news card
      // switches to "temporarily unavailable" + a 60s cadence instead of lying
      // "checking every few seconds" for the length of an outage (2026-08-29 ~6h).
      const degraded = (await isNewsFailureBackoff(userId)) || isNewsFetchCircuitOpen();
      const alreadyFetching = isNewsFetchInProgress(userId);
      if (!alreadyFetching) {
        logger.info(`getNewsHeadlines: cache miss for userId=${userId} — triggering background fetch`);
        // Fire-and-forget — don't await. prefetchNewsForUser handles its own errors.
        prefetchNewsForUser(userId).catch((err: any) => {
          logger.error(`getNewsHeadlines: background prefetch failed for userId=${userId}: ${err.message}`);
        });
      } else {
        logger.info(`getNewsHeadlines: cache miss for userId=${userId} — fetch already in progress`);
      }

      return res.json({ success: true, data: [], pending: true, degraded });
    } catch (error: any) {
      logger.error('getNewsHeadlines error:', error.message);
      // The read itself failed — that IS a degraded state; say so honestly.
      return res.json({ success: true, data: [], pending: true, degraded: true });
    }
  }

  // ── Home Page Personalized Starter Questions ────────────────────────────────

  async getSuggestedQuestions(req: Request, res: Response) {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    const userId = user.id;

    try {
      const { getQuestionsFromCache, generateQuestionsForUser, isQuestionsFetchInProgress, isQuestionsFailureBackoff, isQuestionsStale, DEFAULT_QUESTIONS } =
        await import('./suggested-questions.service');

      // Edge/self-host hardening (2026-10-26, same class as the news
      // formatter gate): generation rides the utility chain — on a
      // gateway-only instance with no DEEPSEEK_API_KEY / DASHSCOPE_API_KEY
      // and no Utility seat, every background run returns '' , the 5-min
      // failure backoff re-arms forever and the home screen polls for
      // ~140 s on every visit serving generic defaults. Answer the same
      // TERMINAL unconfigured state the news card uses: defaults (honest —
      // they are the generic chips), no pending, no generation kick, no
      // poll loop.
      // CAPABILITY-keyed, not instance-kind-keyed (review F1, 2026-10-27):
      // not conjunct-guarded on !isProdInstance() — an Edge deployed without
      // DIGBY_INSTANCE reads as 'prod' and must still get the honest answer.
      // Prod-safe on its own: production's keys make the gate false.
      if (await utilityChainUnconfigured()) {
        return res.json({ success: true, data: DEFAULT_QUESTIONS, unconfigured: true });
      }

      const cached = await getQuestionsFromCache(userId);
      if (cached && cached.length > 0) {
        // Stale-while-revalidate (2026-09-08): a fact writer marked the set
        // stale. Keep serving the last good set (pending:true so the frontend
        // re-polls) and regenerate in the background — the reasoning pipeline
        // takes 1-2.5 min and must never show generic defaults to a user who
        // already had a personalized set.
        const stale = await isQuestionsStale(userId);
        if (stale && !isQuestionsFetchInProgress(userId) && !(await isQuestionsFailureBackoff(userId))) {
          generateQuestionsForUser(userId).catch((err: any) => {
            logger.error(`getSuggestedQuestions: stale regeneration failed for userId=${userId}: ${err.message}`);
          });
        }
        return res.json({ success: true, data: cached, ...(stale ? { pending: true } : {}) });
      }

      // Cache miss — same pattern as news: respond instantly with the defaults
      // and pending=true, generate in the background, frontend re-fetches.
      // Skip re-triggering during a transient-failure backoff window (avoids
      // hammering the LLM on every home load after a timeout) — generation
      // resumes automatically once the backoff lapses.
      if (!isQuestionsFetchInProgress(userId) && !(await isQuestionsFailureBackoff(userId))) {
        generateQuestionsForUser(userId).catch((err: any) => {
          logger.error(`getSuggestedQuestions: background generation failed for userId=${userId}: ${err.message}`);
        });
      }
      return res.json({ success: true, data: DEFAULT_QUESTIONS, pending: true });
    } catch (error: any) {
      logger.error('getSuggestedQuestions error:', error.message);
      const { DEFAULT_QUESTIONS } = await import('./suggested-questions.service');
      return res.json({ success: true, data: DEFAULT_QUESTIONS, pending: true });
    }
  }

  // ── Home Page Weather ───────────────────────────────────────────────────────

  async getWeatherForHome(req: Request, res: Response) {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });

    try {
      const { getWeatherForUser } = await import('./weather.service');
      const weather = await getWeatherForUser(user.id);
      return res.json({ success: true, data: weather });
    } catch (error: any) {
      logger.error('getWeatherForHome error:', error.message);
      return res.json({ success: true, data: { available: false } });
    }
  }

  // ── Home Page Calendar Events ───────────────────────────────────────────────


  /**
   * GET /calendar-events — the home Today card, now UNIFIED (2026-11-06).
   *
   * WHY: the card was Google-only by construction. With no Google row it
   * answered `connected:false`, so an owner whose real calendar is Apple
   * Calendar got a "Connect your calendar" prompt and never saw an event —
   * reported as "calendar sync isn't working or showing in my digby calendar".
   * The two sources are now merged:
   *
   *   • Google events keep their exact old shape (title/startTime/startEpoch/
   *     account/aiPrompts …) plus `source:'google'` so a client can tell them
   *     apart. The legacy response fields are untouched — the existing card
   *     renders the merged list unchanged.
   *   • Apple events are normalised into the SAME display shape (startRaw/
   *     endRaw/startEpoch/endEpoch/title/location/account) with
   *     `source:'apple'` and the source device label.
   *   • `connected` becomes "SOME calendar is connected", and `apple` carries
   *     this Mac read's own state so the card can be honest about the Apple
   *     half (never-requested / denied / no-account / unreachable) without
   *     turning the whole card into an error.
   *   • The MAC read is bounded and never throws: a dead Mac leaves Google's
   *     answer exactly as it was.
   *
   * DEDUPE is deliberately conservative (mergeAppleAndGoogleEvents): the same
   * meeting is usually on BOTH calendars, and showing it twice is worse than
   * showing it once — but silently DELETING a distinct event is worse still.
   * So a pair is collapsed only when the normalised title matches AND the
   * start instants agree within 60 s (an all-day/datetime mismatch never
   * collapses, and Apple's version is the one kept because it carries the
   * user's own calendar/source label).
   */
  async getCalendarEventsForHome(req: Request, res: Response) {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    const userId = user.id;

    const [google, apple] = await Promise.all([
      buildGoogleHomeCalendar(userId).catch((e: any) => {
        logger.warn(`getCalendarEventsForHome: Google half failed: ${e?.message || e}`);
        return { connected: false, events: [], error: 'unavailable' };
      }),
      buildAppleHomeCalendar(req, userId).catch((e: any) => {
        logger.warn(`getCalendarEventsForHome: Apple half failed: ${e?.message || e}`);
        return { state: 'calendar-unreachable' as const, events: [] as any[], error: 'The Mac calendar could not be read.' };
      }),
    ]);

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
      };
    }
    return res.json({ success: true, data });
  }
}
