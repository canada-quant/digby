/**
 * SUP-4 meetings (ported from public 8d484ac / PR #122) — CALENDAR AUTO-JOIN.
 *
 * Per agent, OFF until the owner opts in TWICE (production): meetings on for
 * the agent (named_agent_meeting_settings.enabled) and auto-join on
 * (.autoJoin). When both are on, the `meetings` cron (worker.ts, every
 * minute) reads the owner's connected calendars — every connected Google
 * account (Calendar API, the existing OAuth tokens and their calendar.readonly
 * scope) and Microsoft 365 (Graph calendarView, the B3 connector's token and
 * its Calendars feature) — for events with a Meet, Zoom or Teams link, and
 * sends the agent `leadMinutes` before each one that passes the filters:
 *
 *   only events I organise    the owner is the organiser;
 *   only with external people an attendee outside the owner's own email
 *                             domains (resources and the owner excluded);
 *   keyword                   the title or description contains it.
 *
 * Cancelled, declined and all-day events are never joined, nor one already
 * more than 10 minutes underway. IDEMPOTENT per event: the meeting row's
 * (agentId, calendarEventKey) unique key — `<provider>:<event id>:<start>` —
 * means a second pass (or a second worker) can never join the same event
 * twice. BOUNDED: 50 agents and 25 events per agent a pass, one calendar read
 * per owner per pass.
 *
 * Production: the cron runs on any worker (DB + Google / Graph HTTPS only), so
 * it CREATES the meeting `scheduled`; a web process with a browser service
 * claims and starts it (meetings.service startScheduledMeetings).
 */

import axios from 'axios';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { MEETING_LIMITS, meetingsAvailability } from './meeting-limits';
import { findMeetingLinks, type ParsedMeetingUrl } from './meeting-shared';
import { warnCalendarReadOnce } from './calendar-read-warn';

export interface CalendarMeeting {
  provider: 'google' | 'microsoft';
  eventId: string;
  title: string;
  description: string;
  start: Date;
  end: Date | null;
  allDay: boolean;
  cancelled: boolean;
  /** The owner declined it. */
  declined: boolean;
  organizerIsSelf: boolean;
  /** Attendee emails, lowercased (resources excluded). */
  attendeeEmails: string[];
  link: ParsedMeetingUrl | null;
}

export interface AutoJoinFilters {
  autoJoin: boolean;
  leadMinutes: number;
  onlyIfOrganizer: boolean;
  onlyWithExternal: boolean;
  keyword: string;
}

export type AutoJoinVerdict =
  | { join: true; joinAt: Date }
  | { join: false; joinAt: Date | null; reason: 'off' | 'no_link' | 'cancelled' | 'declined' | 'all_day' | 'not_yet' | 'too_late' | 'not_organizer' | 'no_external' | 'keyword' };

/** Domains of the owner's own addresses. Pure. */
export function ownDomains(emails: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const e of emails) {
    const at = String(e ?? '').toLowerCase().trim().split('@')[1];
    if (at) out.add(at);
  }
  return out;
}

/** Does the event have someone from outside the owner's domains? Pure. */
export function hasExternalAttendee(ev: CalendarMeeting, ownerEmails: readonly string[]): boolean {
  const mine = new Set(ownerEmails.map((e) => e.toLowerCase().trim()));
  const domains = ownDomains(ownerEmails);
  return ev.attendeeEmails.some((a) => {
    if (!a || mine.has(a)) return false;
    const d = a.split('@')[1];
    return !!d && !domains.has(d);
  });
}

/**
 * Should the agent join this event now? Pure (the clock is an argument).
 * `joinAt` = start − lead time (when the agent will / would join).
 */
export function autoJoinVerdict(ev: CalendarMeeting, f: AutoJoinFilters, ctx: { now: Date; ownerEmails: readonly string[] }): AutoJoinVerdict {
  const lead = Math.max(MEETING_LIMITS.leadMinutesMin, Math.min(MEETING_LIMITS.leadMinutesMax, Math.floor(f.leadMinutes || 0)));
  const joinAt = new Date(ev.start.getTime() - lead * 60_000);
  if (!f.autoJoin) return { join: false, joinAt, reason: 'off' };
  if (!ev.link) return { join: false, joinAt: null, reason: 'no_link' };
  if (ev.cancelled) return { join: false, joinAt, reason: 'cancelled' };
  if (ev.declined) return { join: false, joinAt, reason: 'declined' };
  if (ev.allDay) return { join: false, joinAt, reason: 'all_day' };
  if (f.onlyIfOrganizer && !ev.organizerIsSelf) return { join: false, joinAt, reason: 'not_organizer' };
  if (f.onlyWithExternal && !hasExternalAttendee(ev, ctx.ownerEmails)) return { join: false, joinAt, reason: 'no_external' };
  const kw = f.keyword.trim().toLowerCase();
  if (kw && !`${ev.title}\n${ev.description}`.toLowerCase().includes(kw)) return { join: false, joinAt, reason: 'keyword' };
  const now = ctx.now.getTime();
  if (now < joinAt.getTime()) return { join: false, joinAt, reason: 'not_yet' };
  if (now > ev.start.getTime() + MEETING_LIMITS.autoJoinLateMs || (ev.end && now >= ev.end.getTime())) return { join: false, joinAt, reason: 'too_late' };
  return { join: true, joinAt };
}

/** The idempotency key of one calendar occurrence. Pure. */
export function calendarEventKey(ev: Pick<CalendarMeeting, 'provider' | 'eventId' | 'start'>): string {
  return `${ev.provider}:${ev.eventId}:${ev.start.toISOString()}`.slice(0, 400);
}

// ── Reading the calendars ────────────────────────────────────────────────────

const S = (v: unknown) => (v == null ? '' : String(v));

/** One Google Calendar API event → CalendarMeeting (null when unusable). Pure. */
export function fromGoogleEvent(e: any, ownerEmails: readonly string[]): CalendarMeeting | null {
  const startRaw = e?.start?.dateTime || e?.start?.date;
  if (!e?.id || !startRaw) return null;
  const start = new Date(startRaw);
  if (Number.isNaN(start.getTime())) return null;
  const endRaw = e?.end?.dateTime || e?.end?.date;
  const mine = new Set(ownerEmails.map((x) => x.toLowerCase()));
  const attendees: any[] = Array.isArray(e.attendees) ? e.attendees : [];
  const self = attendees.find((a) => a?.self || mine.has(S(a?.email).toLowerCase()));
  const linkText = [
    S(e.hangoutLink),
    ...(Array.isArray(e?.conferenceData?.entryPoints) ? e.conferenceData.entryPoints.filter((p: any) => p?.entryPointType === 'video').map((p: any) => S(p.uri)) : []),
    S(e.location),
    S(e.description),
  ].join('\n');
  return {
    provider: 'google',
    eventId: S(e.id),
    title: S(e.summary).slice(0, 200),
    description: S(e.description).slice(0, 4000),
    start,
    end: endRaw ? new Date(endRaw) : null,
    allDay: !e?.start?.dateTime,
    cancelled: e.status === 'cancelled',
    declined: self?.responseStatus === 'declined',
    organizerIsSelf: e?.organizer?.self === true || mine.has(S(e?.organizer?.email).toLowerCase()),
    attendeeEmails: attendees.filter((a) => !a?.resource).map((a) => S(a?.email).toLowerCase()).filter(Boolean),
    link: findMeetingLinks(linkText, 1)[0] ?? null,
  };
}

/** One Graph calendarView event → CalendarMeeting (times requested in UTC). Pure. */
export function fromGraphEvent(e: any, ownerEmails: readonly string[]): CalendarMeeting | null {
  const startRaw = S(e?.start?.dateTime);
  if (!e?.id || !startRaw) return null;
  const asUtc = (s: string) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  const start = asUtc(startRaw);
  if (Number.isNaN(start.getTime())) return null;
  const mine = new Set(ownerEmails.map((x) => x.toLowerCase()));
  const attendees: any[] = Array.isArray(e.attendees) ? e.attendees : [];
  const linkText = [S(e?.onlineMeeting?.joinUrl), S(e.onlineMeetingUrl), S(e?.location?.displayName), S(e?.body?.content)].join('\n');
  return {
    provider: 'microsoft',
    eventId: S(e.id),
    title: S(e.subject).slice(0, 200),
    description: S(e?.body?.content).slice(0, 4000),
    start,
    end: e?.end?.dateTime ? asUtc(S(e.end.dateTime)) : null,
    allDay: e.isAllDay === true,
    cancelled: e.isCancelled === true,
    declined: S(e?.responseStatus?.response).toLowerCase() === 'declined',
    organizerIsSelf: e.isOrganizer === true || mine.has(S(e?.organizer?.emailAddress?.address).toLowerCase()),
    attendeeEmails: attendees.filter((a) => S(a?.type).toLowerCase() !== 'resource').map((a) => S(a?.emailAddress?.address).toLowerCase()).filter(Boolean),
    link: findMeetingLinks(linkText, 1)[0] ?? null,
  };
}

export interface CalendarRead {
  events: CalendarMeeting[];
  ownerEmails: string[];
  sources: string[];
}

/** Read the owner's connected calendars for [from, to). Never throws; a failing source is skipped. */
export async function readOwnerCalendars(ownerId: string, from: Date, to: Date): Promise<CalendarRead> {
  const events: CalendarMeeting[] = [];
  const ownerEmails: string[] = [];
  const sources: string[] = [];
  const user = await prisma.user.findUnique({ where: { id: ownerId }, select: { email: true } }).catch(() => null);
  if (user?.email) ownerEmails.push(user.email.toLowerCase());

  try {
    const { getAllValidTokens } = await import('../google/token-manager');
    const accounts = await getAllValidTokens(ownerId);
    for (const a of accounts) if (a.email) ownerEmails.push(a.email.toLowerCase());
    for (const a of accounts.slice(0, 5)) {
      try {
        const res = await axios.get('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
          params: { timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: true, orderBy: 'startTime', maxResults: 50, conferenceDataVersion: 1 },
          headers: { Authorization: `Bearer ${a.token}` },
          timeout: 15_000,
        });
        for (const e of Array.isArray(res.data?.items) ? res.data.items : []) {
          const ev = fromGoogleEvent(e, ownerEmails);
          if (ev) events.push(ev);
        }
        sources.push('google');
      } catch (err: any) {
        // 3fc80b16 (2026-12-22, log-signal family lead 9d50dd9e): the meetings
        // cron runs every 60 s; an unlatched warn here re-announced the SAME
        // standing 403 every minute (227 rows / 24 h). Latched to one row per
        // (provider, owner, status) per 24 h fleet-wide; message byte-identical.
        const status = err?.response?.status ?? '';
        await warnCalendarReadOnce(
          `google:${ownerId.slice(0, 8)}:${status}`,
          `meetings: Google calendar read for ${ownerId.slice(0, 8)} failed (${status} ${String(err?.message ?? err).slice(0, 80)})`,
        );
      }
    }
  } catch { /* Google not configured */ }

  try {
    const { resolveMicrosoftForTool } = await import('../microsoft/microsoft-graph');
    const acct = await resolveMicrosoftForTool(ownerId, 'outlook_list_events');
    if (acct.ok) {
      const email = String((acct.row as any)?.email ?? '').toLowerCase();
      if (email) ownerEmails.push(email);
      const { graphPaged } = await import('../microsoft/graph-client');
      const page = await graphPaged<any>(acct.token, '/me/calendarView', {
        operation: 'calendar read (meetings auto-join)',
        query: {
          startDateTime: from.toISOString(),
          endDateTime: to.toISOString(),
          $select: 'id,subject,start,end,isAllDay,isCancelled,isOrganizer,onlineMeeting,onlineMeetingUrl,location,body,organizer,attendees,responseStatus',
          $orderby: 'start/dateTime',
          $top: 50,
        },
        headers: { Prefer: 'outlook.timezone="UTC", outlook.body-content-type="text"' },
        maxItems: 50,
        maxPages: 2,
      } as any);
      for (const e of page.items) {
        const ev = fromGraphEvent(e, ownerEmails);
        if (ev) events.push(ev);
      }
      sources.push('microsoft');
    }
  } catch (err: any) {
    // Same latch as the Google arm (3fc80b16): the Microsoft read is retried
    // on the same 60 s cron pass and would storm identically on a standing
    // failure. Message byte-identical.
    await warnCalendarReadOnce(
      `microsoft:${ownerId.slice(0, 8)}:${String(err?.message ?? err).slice(0, 40)}`,
      `meetings: Microsoft calendar read for ${ownerId.slice(0, 8)} failed (${String(err?.message ?? err).slice(0, 80)})`,
    );
  }

  events.sort((a, b) => a.start.getTime() - b.start.getTime());
  return { events, ownerEmails: [...new Set(ownerEmails)], sources };
}

// ── The cron pass ────────────────────────────────────────────────────────────

export interface AutoJoinDeps {
  readCalendars?: typeof readOwnerCalendars;
  start?: (input: { ownerId: string; agentId: string; url: string; title: string; calendarEventKey: string; scheduledStart: Date }) => Promise<unknown>;
}

/**
 * One auto-join pass. Returns a ≤200-character summary for cron_jobs.lastStatus.
 * Never throws.
 */
export async function runMeetingsAutoJoinOnce(now = new Date(), deps: AutoJoinDeps = {}): Promise<string> {
  if (!meetingsAvailability().available) return 'auto-join: meetings unavailable';
  let joined = 0;
  let considered = 0;
  let skipped = 0;
  try {
    const rows = await prisma.namedAgentMeetingSettings.findMany({
      where: { autoJoin: true },
      select: { agentId: true, ownerId: true, autoJoin: true, leadMinutes: true, onlyIfOrganizer: true, onlyWithExternal: true, keyword: true },
      orderBy: { updatedAt: 'asc' },
      take: MEETING_LIMITS.autoJoinAgentsPerPass,
    });
    const calendars = new Map<string, CalendarRead>();
    const read = deps.readCalendars ?? readOwnerCalendars;
    const start = deps.start ?? (async (input) => (await import('./meetings.service')).startMeetingInternal({ ...input, source: 'calendar' }));
    for (const s of rows) {
      const agent = await prisma.namedAgent.findFirst({
        where: { id: s.agentId, ownerId: s.ownerId, archivedAt: null },
        select: { id: true, status: true, owner: { select: { isChild: true, isActive: true, deletedAt: true } } },
      }) as { id: string; status: string; owner: { isChild: boolean; isActive: boolean; deletedAt: Date | null } | null } | null;
      // The opt-in only counts for a live, active agent of an adult, active account.
      if (!agent || agent.status !== 'active' || !agent.owner || agent.owner.isChild || agent.owner.isActive === false || agent.owner.deletedAt) continue;
      let cal = calendars.get(s.ownerId);
      if (!cal) {
        cal = await read(s.ownerId, new Date(now.getTime() - MEETING_LIMITS.autoJoinLateMs), new Date(now.getTime() + MEETING_LIMITS.calendarWindowMs));
        calendars.set(s.ownerId, cal);
      }
      for (const ev of cal.events.slice(0, MEETING_LIMITS.autoJoinEventsPerAgent)) {
        considered += 1;
        const v = autoJoinVerdict(ev, s, { now, ownerEmails: cal.ownerEmails });
        if (!v.join || !ev.link) continue;
        const key = calendarEventKey(ev);
        const already = await prisma.meeting.findFirst({ where: { agentId: s.agentId, calendarEventKey: key }, select: { id: true } });
        if (already) continue;
        try {
          await start({ ownerId: s.ownerId, agentId: s.agentId, url: ev.link.url, title: ev.title, calendarEventKey: key, scheduledStart: ev.start });
          joined += 1;
        } catch (err: any) {
          skipped += 1;
          logger.info(`meetings: auto-join of ${ev.link.redacted} for agent ${s.agentId.slice(0, 8)} skipped (${String(err?.message ?? err).slice(0, 120)})`);
        }
      }
    }
    return `auto-join: ${rows.length} agent(s), ${considered} event(s), ${joined} joined, ${skipped} skipped`.slice(0, 200);
  } catch (err: any) {
    return `auto-join failed: ${String(err?.message ?? err)}`.slice(0, 200);
  }
}

export interface UpcomingAutoJoin {
  title: string;
  start: string;
  platform: string | null;
  urlRedacted: string | null;
  willJoin: boolean;
  joinAt: string | null;
  reason: string | null;
  provider: 'google' | 'microsoft';
}

/** The next events on the owner's calendars and what the agent will do about each (the Meetings tab). */
export async function upcomingAutoJoins(ownerId: string, f: AutoJoinFilters, now = new Date(), deps: { readCalendars?: typeof readOwnerCalendars } = {}): Promise<{ events: UpcomingAutoJoin[]; sources: string[] }> {
  const cal = await (deps.readCalendars ?? readOwnerCalendars)(ownerId, now, new Date(now.getTime() + 3 * 86_400_000));
  const events = cal.events.filter((e) => !!e.link).slice(0, 25).map((e) => {
    // Judge as if it were time to join, so the reason is the filter, not the clock.
    const v = autoJoinVerdict(e, f, { now: new Date(Math.max(now.getTime(), e.start.getTime() - Math.min(MEETING_LIMITS.leadMinutesMax, Math.max(0, f.leadMinutes)) * 60_000)), ownerEmails: cal.ownerEmails });
    const willJoin = v.join || (!v.join && (v.reason === 'not_yet'));
    return {
      title: e.title,
      start: e.start.toISOString(),
      platform: e.link?.platform ?? null,
      urlRedacted: e.link?.redacted ?? null,
      willJoin: f.autoJoin && willJoin && e.start.getTime() > now.getTime() - MEETING_LIMITS.autoJoinLateMs,
      joinAt: v.joinAt ? v.joinAt.toISOString() : null,
      reason: v.join ? null : v.reason === 'not_yet' ? null : v.reason,
      provider: e.provider,
    };
  });
  return { events, sources: cal.sources };
}
