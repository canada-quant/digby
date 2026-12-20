/**
 * SUP-4 — calendar auto-join: the filters (organiser, external attendees,
 * keyword), the lead time and the "already underway" cut-off, cancelled /
 * declined / all-day events, the opt-in requirement, paused / archived agents
 * and kid accounts skipped, idempotency per event, and the Google / Graph
 * event shapes.
 */

import type { MeetingsDb } from './meetings.testkit';

let mockDb: MeetingsDb;
jest.mock('../../../config/database', () => {
  const { makeMeetingsPrisma } = jest.requireActual('./meetings.testkit');
  return { __esModule: true, default: makeMeetingsPrisma(() => mockDb) };
});
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import {
  autoJoinVerdict, calendarEventKey, fromGoogleEvent, fromGraphEvent, hasExternalAttendee, runMeetingsAutoJoinOnce, upcomingAutoJoins,
  type AutoJoinFilters, type CalendarMeeting,
} from './meeting-calendar';
import { parseMeetingUrl } from './meeting-shared';
import { ALICE, KID, seedMeetingsDb } from './meetings.testkit';

const NOW = new Date('2026-11-20T14:59:00Z');
const START = new Date('2026-11-20T15:00:00Z');
const OWNER = ['alice@acme.test'];

const ev = (over: Partial<CalendarMeeting> = {}): CalendarMeeting => ({
  provider: 'google',
  eventId: 'evt1',
  title: 'Weekly sync',
  description: '',
  start: START,
  end: new Date(START.getTime() + 30 * 60_000),
  allDay: false,
  cancelled: false,
  declined: false,
  organizerIsSelf: true,
  attendeeEmails: ['alice@acme.test', 'bo@acme.test'],
  link: parseMeetingUrl('https://meet.google.com/abc-defg-hij'),
  ...over,
});

const ON: AutoJoinFilters = { autoJoin: true, leadMinutes: 1, onlyIfOrganizer: false, onlyWithExternal: false, keyword: '' };

describe('autoJoinVerdict', () => {
  it('joins at start − lead time, not before, and not once well underway', () => {
    expect(autoJoinVerdict(ev(), ON, { now: NOW, ownerEmails: OWNER })).toEqual({ join: true, joinAt: new Date('2026-11-20T14:59:00Z') });
    expect(autoJoinVerdict(ev(), { ...ON, leadMinutes: 0 }, { now: NOW, ownerEmails: OWNER })).toMatchObject({ join: false, reason: 'not_yet' });
    expect(autoJoinVerdict(ev(), { ...ON, leadMinutes: 5 }, { now: new Date('2026-11-20T14:54:00Z'), ownerEmails: OWNER })).toMatchObject({ join: false, reason: 'not_yet' });
    expect(autoJoinVerdict(ev(), ON, { now: new Date('2026-11-20T15:09:00Z'), ownerEmails: OWNER }).join).toBe(true);
    expect(autoJoinVerdict(ev(), ON, { now: new Date('2026-11-20T15:11:00Z'), ownerEmails: OWNER })).toMatchObject({ join: false, reason: 'too_late' });
  });

  it('the lead time is clamped to 0..15 minutes', () => {
    expect(autoJoinVerdict(ev(), { ...ON, leadMinutes: 60 }, { now: new Date('2026-11-20T14:40:00Z'), ownerEmails: OWNER })).toMatchObject({ join: false, reason: 'not_yet', joinAt: new Date('2026-11-20T14:45:00Z') });
  });

  it('opt-in is required', () => {
    expect(autoJoinVerdict(ev(), { ...ON, autoJoin: false }, { now: NOW, ownerEmails: OWNER })).toMatchObject({ join: false, reason: 'off' });
  });

  it.each([
    [{ link: null }, 'no_link'],
    [{ cancelled: true }, 'cancelled'],
    [{ declined: true }, 'declined'],
    [{ allDay: true }, 'all_day'],
  ] as Array<[Partial<CalendarMeeting>, string]>)('never joins %o', (over, reason) => {
    expect(autoJoinVerdict(ev(over), ON, { now: NOW, ownerEmails: OWNER })).toMatchObject({ join: false, reason });
  });

  it('only events I organise', () => {
    expect(autoJoinVerdict(ev({ organizerIsSelf: false }), { ...ON, onlyIfOrganizer: true }, { now: NOW, ownerEmails: OWNER })).toMatchObject({ join: false, reason: 'not_organizer' });
    expect(autoJoinVerdict(ev(), { ...ON, onlyIfOrganizer: true }, { now: NOW, ownerEmails: OWNER }).join).toBe(true);
  });

  it('only with external attendees', () => {
    expect(hasExternalAttendee(ev(), OWNER)).toBe(false);
    expect(hasExternalAttendee(ev({ attendeeEmails: ['alice@acme.test', 'cy@client.test'] }), OWNER)).toBe(true);
    expect(autoJoinVerdict(ev(), { ...ON, onlyWithExternal: true }, { now: NOW, ownerEmails: OWNER })).toMatchObject({ join: false, reason: 'no_external' });
    expect(autoJoinVerdict(ev({ attendeeEmails: ['cy@client.test'] }), { ...ON, onlyWithExternal: true }, { now: NOW, ownerEmails: OWNER }).join).toBe(true);
  });

  it('keyword in the title or description, case-insensitive', () => {
    expect(autoJoinVerdict(ev(), { ...ON, keyword: 'Board' }, { now: NOW, ownerEmails: OWNER })).toMatchObject({ join: false, reason: 'keyword' });
    expect(autoJoinVerdict(ev({ title: 'board review' }), { ...ON, keyword: 'Board' }, { now: NOW, ownerEmails: OWNER }).join).toBe(true);
    expect(autoJoinVerdict(ev({ description: 'agenda: BOARD deck' }), { ...ON, keyword: 'board' }, { now: NOW, ownerEmails: OWNER }).join).toBe(true);
  });

  it('the idempotency key names provider, event and start', () => {
    expect(calendarEventKey(ev())).toBe('google:evt1:2026-11-20T15:00:00.000Z');
  });
});

describe('event shapes', () => {
  it('Google: conference link, organiser, attendees (resources dropped), declined', () => {
    const e = fromGoogleEvent({
      id: 'g1', status: 'confirmed', summary: 'Sync', start: { dateTime: '2026-11-20T15:00:00Z' }, end: { dateTime: '2026-11-20T15:30:00Z' },
      organizer: { email: 'alice@acme.test', self: true },
      attendees: [{ email: 'alice@acme.test', self: true, responseStatus: 'declined' }, { email: 'room@resource.calendar.google.com', resource: true }, { email: 'cy@client.test' }],
      conferenceData: { entryPoints: [{ entryPointType: 'phone', uri: 'tel:+1-555-0100' }, { entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' }] },
    }, OWNER)!;
    expect(e).toMatchObject({ provider: 'google', eventId: 'g1', organizerIsSelf: true, declined: true, allDay: false, attendeeEmails: ['alice@acme.test', 'cy@client.test'] });
    expect(e.link?.url).toBe('https://meet.google.com/abc-defg-hij');
    expect(fromGoogleEvent({ id: 'g2', start: { date: '2026-11-20' }, description: 'https://zoom.us/j/81234567890' }, OWNER)).toMatchObject({ allDay: true, link: expect.objectContaining({ platform: 'zoom' }) });
  });

  it('Graph: Teams join URL, UTC times, organiser flag, resource attendees dropped', () => {
    const e = fromGraphEvent({
      id: 'm1', subject: 'Client call', start: { dateTime: '2026-11-20T15:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-11-20T15:30:00.0000000' },
      isOrganizer: false, isCancelled: false, onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_FAKE%40thread.v2/0' },
      attendees: [{ type: 'required', emailAddress: { address: 'Cy@Client.test' } }, { type: 'resource', emailAddress: { address: 'room@acme.test' } }],
      responseStatus: { response: 'accepted' },
    }, OWNER)!;
    expect(e.start.toISOString()).toBe('2026-11-20T15:00:00.000Z');
    expect(e).toMatchObject({ provider: 'microsoft', organizerIsSelf: false, declined: false, attendeeEmails: ['cy@client.test'] });
    expect(e.link?.platform).toBe('teams');
  });
});

describe('runMeetingsAutoJoinOnce', () => {
  const saved = { ...process.env };
  let agentId: string;
  const start = jest.fn();
  const readCalendars = jest.fn();

  beforeEach(() => {
    process.env.BROWSER_SERVICE_ENABLED = '1';
    process.env.BROWSER_SERVICE_SECRET = 'test-secret';
    delete process.env.MEETINGS_DISABLED;
    const s = seedMeetingsDb();
    mockDb = s.db;
    agentId = s.agentId;
    mockDb.namedAgentMeetingSettings.push({ agentId, ownerId: ALICE, ...ON, updatedAt: new Date() });
    start.mockReset().mockImplementation(async (input: any) => {
      // What startMeetingInternal persists: the unique (agentId, calendarEventKey) row.
      mockDb.meeting.push({ id: `m-${mockDb.meeting.length}`, ownerId: input.ownerId, agentId: input.agentId, calendarEventKey: input.calendarEventKey, state: 'joining' });
    });
    readCalendars.mockReset().mockResolvedValue({ events: [ev(), ev({ eventId: 'later', start: new Date('2026-11-20T16:00:00Z') })], ownerEmails: OWNER, sources: ['google'] });
  });
  afterAll(() => { process.env = saved; });

  it('joins the due event once — a second pass (or worker) does nothing', async () => {
    expect(await runMeetingsAutoJoinOnce(NOW, { start, readCalendars })).toMatch(/1 joined/);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).toMatchObject({ ownerId: ALICE, agentId, url: 'https://meet.google.com/abc-defg-hij', title: 'Weekly sync', calendarEventKey: 'google:evt1:2026-11-20T15:00:00.000Z' });
    await runMeetingsAutoJoinOnce(NOW, { start, readCalendars });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('nothing without the opt-in', async () => {
    mockDb.namedAgentMeetingSettings[0].autoJoin = false;
    await runMeetingsAutoJoinOnce(NOW, { start, readCalendars });
    expect(readCalendars).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('a paused or archived agent, or a kid owner, never auto-joins', async () => {
    mockDb.namedAgent[0].status = 'paused';
    await runMeetingsAutoJoinOnce(NOW, { start, readCalendars });
    mockDb.namedAgent[0].status = 'active';
    mockDb.namedAgent[0].archivedAt = new Date();
    await runMeetingsAutoJoinOnce(NOW, { start, readCalendars });
    mockDb.namedAgent[0].archivedAt = null;
    mockDb.namedAgent[0].ownerId = KID;
    mockDb.namedAgentMeetingSettings[0].ownerId = KID;
    await runMeetingsAutoJoinOnce(NOW, { start, readCalendars });
    expect(start).not.toHaveBeenCalled();
  });

  it('nothing when meetings are unavailable on the instance', async () => {
    delete process.env.BROWSER_SERVICE_ENABLED;
    expect(await runMeetingsAutoJoinOnce(NOW, { start, readCalendars })).toBe('auto-join: meetings unavailable');
    expect(start).not.toHaveBeenCalled();
  });

  it('a refused start (already in a meeting) is skipped, not fatal', async () => {
    start.mockRejectedValueOnce(Object.assign(new Error('Note taker is already in a meeting.'), { statusCode: 409 }));
    expect(await runMeetingsAutoJoinOnce(NOW, { start, readCalendars })).toMatch(/0 joined, 1 skipped/);
  });
});

describe('upcomingAutoJoins', () => {
  it('lists linked events with whether and when the agent will join (and why not)', async () => {
    const readCalendars = jest.fn().mockResolvedValue({
      events: [ev(), ev({ eventId: 'x', title: 'Internal', start: new Date('2026-11-21T10:00:00Z') }), ev({ eventId: 'y', link: null })],
      ownerEmails: OWNER,
      sources: ['google'],
    });
    const r = await upcomingAutoJoins(ALICE, { ...ON, keyword: 'sync' }, new Date('2026-11-20T09:00:00Z'), { readCalendars });
    expect(r.events.map((e) => [e.title, e.willJoin, e.reason, e.joinAt])).toEqual([
      ['Weekly sync', true, null, '2026-11-20T14:59:00.000Z'],
      ['Internal', false, 'keyword', '2026-11-21T09:59:00.000Z'],
    ]);
    expect(r.events[0].urlRedacted).toBe('https://meet.google.com/abc-…-hij');
  });
});
