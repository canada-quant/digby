/**
 * DigbyController — the home screen's cards: suggested questions, weather and the merged
 * calendar. Split out of digby.controller.ts (SEC-10, 2026-11-20; a pure move); mixed onto
 * DigbyController there.
 */

import { Request, Response } from 'express';
import { utilityChainUnconfigured } from '../../utils/utility-llm';
import logger from '../../utils/logger';
import { mergeAppleAndGoogleEvents } from './calendar/home-calendar-merge';
// The two calendar halves are MODULE-LEVEL on purpose — Express calls the
// route handler with no receiver, so `this.` is undefined here (9ea25082).
import { buildGoogleHomeCalendar, buildAppleHomeCalendar } from './calendar/home-calendar';

import {
  browserLocationOffered,
  clearLiveLocation,
  getLiveLocation,
  isValidTimezoneId,
  liveLocationEnabled,
  parseClientGeo,
  recordClientReport,
} from './live-location';

async function liveLocationView(userId: string) {
  const record = await getLiveLocation(userId);
  return {
    browser: browserLocationOffered(),
    enabled: liveLocationEnabled(),
    fix: record?.fix ? { label: record.fix.label, source: record.fix.source, at: record.fix.at } : null,
    tz: record?.tz?.id ?? null,
  };
}

export class CrossModelHomeHandlers {
  // ── Feeds (RETIRED, ticket 43c24152, 2026-10-20) ────────────────────────────
  // Topic feeds are gone from the product; the routes answer 410 tombstones
  // (see digby.routes.ts) and every handler below was deleted with the
  // feed.service module. A topic digest is a schedule on a real chat.

  // ── Home Page News Headlines (RETIRED, 2026-12-11) ──────────────────────────
  // The dedicated news curator (news.service.ts + news-prefetch cron + web/mobile
  // Daily Briefing cards) was retired; users request live news updates or custom
  // scheduled briefings directly on any chat. Keep GET /api/digby/news as a
  // zero-work 200 compat stub so older clients degrade cleanly without polling.

  async getNewsHeadlines(req: Request, res: Response) {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    return res.json({ success: true, data: [], retired: true });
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

  // ── Live location (live-location.ts) ────────────────────────────────────────

  async getLiveLocationState(req: Request, res: Response) {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    try {
      return res.json({ success: true, data: await liveLocationView(user.id) });
    } catch (error: any) {
      logger.error('getLiveLocationState error:', error.message);
      return res.json({ success: true, data: { browser: false, enabled: false, fix: null, tz: null } });
    }
  }

  async reportLiveLocation(req: Request, res: Response) {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const geo = browserLocationOffered() ? parseClientGeo({ lat: body.lat, lon: body.lon }) : undefined;
      const tz = isValidTimezoneId(body.tz) ? body.tz : undefined;
      if (geo || tz) await recordClientReport(user.id, { geo, tz });
      return res.json({ success: true, data: await liveLocationView(user.id) });
    } catch (error: any) {
      logger.error('reportLiveLocation error:', error.message);
      return res.status(500).json({ error: 'Could not save the location' });
    }
  }

  async clearLiveLocationState(req: Request, res: Response) {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Authentication required' });
    await clearLiveLocation(user.id);
    return res.json({ success: true });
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
