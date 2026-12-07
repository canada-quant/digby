/**
 * B7b — 10-Minute Pre-Call Relationship Dossier unit tests:
 *  - [5, 20] minute pre-call window + non-solo / cancelled / declined / all-day filtering;
 *  - strict idempotent dedupe per (userId, eventId) across repeated cron ticks;
 *  - zero empty spam when no real context matches (or loaders fail);
 *  - parallel context merge (commitments + recent meetings + bi-temporal KG facts)
 *    with per-source failure isolation;
 *  - UUID / internal ID / secret scrubbing from 30-second scannable brief;
 *  - push gating via run-finished-push.ts + quiet hours enforcement;
 *  - periodic cron wrapper (`runPreCallDossiersOnce`) and `meetings.cron.ts` hook pin.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { DEFAULT_PROACTIVE_SETTINGS } from '../named-agents/proactive/proactive-limits';
import type { CalendarMeeting } from './meeting-calendar';
import {
  buildPreCallBrief,
  extractAttendeeSearchTokens,
  isEligibleForPreCallDossier,
  preCallDossierFindingKey,
  processPreCallDossierForEvent,
  runPreCallDossiersOnce,
  scrubPreCallText,
  type PreCallDossierDeps,
} from './pre-call-dossier';

const NOW = new Date('2026-12-03T15:00:00Z'); // 10:00 AM America/Toronto (outside quiet hours 21..7)
const OWNER_EMAILS = ['alice@acme.test'];
const ALICE_ID = 'u-alice-1';
const AGENT_ID = 'a-ea-1';
const HOME_CHAT_ID = 'c-home-1';

const makeEvent = (over: Partial<CalendarMeeting> = {}): CalendarMeeting => ({
  provider: 'google',
  eventId: 'evt-renewal-001',
  title: 'Q4 Renewal Call with Dana',
  description: 'Review enterprise pricing and timeline.',
  start: new Date(NOW.getTime() + 12 * 60_000), // 12 min from NOW
  end: new Date(NOW.getTime() + 42 * 60_000),
  allDay: false,
  cancelled: false,
  declined: false,
  organizerIsSelf: true,
  attendeeEmails: ['alice@acme.test', 'dana.lee@vendorco.test'],
  link: { platform: 'meet', url: 'https://meet.google.com/abc-defg-hij', redacted: 'https://meet.google.com/abc-…-hij', meetingId: 'abc-defg-hij' },
  ...over,
});

describe('B7b pure eligibility & attendee extraction', () => {
  it('accepts events starting within [5, 20] minutes and rejects outside window or non-eligible events', () => {
    expect(isEligibleForPreCallDossier(makeEvent({ start: new Date(NOW.getTime() + 5 * 60_000) }), { now: NOW, ownerEmails: OWNER_EMAILS }).eligible).toBe(true);
    expect(isEligibleForPreCallDossier(makeEvent({ start: new Date(NOW.getTime() + 12 * 60_000) }), { now: NOW, ownerEmails: OWNER_EMAILS }).eligible).toBe(true);
    expect(isEligibleForPreCallDossier(makeEvent({ start: new Date(NOW.getTime() + 20 * 60_000) }), { now: NOW, ownerEmails: OWNER_EMAILS }).eligible).toBe(true);

    expect(isEligibleForPreCallDossier(makeEvent({ start: new Date(NOW.getTime() + 4 * 60_000) }), { now: NOW, ownerEmails: OWNER_EMAILS })).toMatchObject({ eligible: false, reason: 'too_soon' });
    expect(isEligibleForPreCallDossier(makeEvent({ start: new Date(NOW.getTime() + 21 * 60_000) }), { now: NOW, ownerEmails: OWNER_EMAILS })).toMatchObject({ eligible: false, reason: 'too_far' });
    expect(isEligibleForPreCallDossier(makeEvent({ cancelled: true }), { now: NOW, ownerEmails: OWNER_EMAILS })).toMatchObject({ eligible: false, reason: 'cancelled' });
    expect(isEligibleForPreCallDossier(makeEvent({ declined: true }), { now: NOW, ownerEmails: OWNER_EMAILS })).toMatchObject({ eligible: false, reason: 'declined' });
    expect(isEligibleForPreCallDossier(makeEvent({ allDay: true }), { now: NOW, ownerEmails: OWNER_EMAILS })).toMatchObject({ eligible: false, reason: 'all_day' });

    // Solo / owner-only or resource-only events are skipped.
    expect(isEligibleForPreCallDossier(makeEvent({ attendeeEmails: ['alice@acme.test'] }), { now: NOW, ownerEmails: OWNER_EMAILS })).toMatchObject({ eligible: false, reason: 'solo' });
    expect(
      isEligibleForPreCallDossier(
        makeEvent({ attendeeEmails: ['alice@acme.test', 'boardroom@resource.calendar.google.com'] }),
        { now: NOW, ownerEmails: OWNER_EMAILS },
      ),
    ).toMatchObject({ eligible: false, reason: 'solo' });

    // Non-solo internal colleague calls are still eligible.
    expect(
      isEligibleForPreCallDossier(
        makeEvent({ attendeeEmails: ['alice@acme.test', 'bo.patel@acme.test'] }),
        { now: NOW, ownerEmails: OWNER_EMAILS },
      ),
    ).toMatchObject({ eligible: true, hasExternal: false, nonOwnerAttendees: ['bo.patel@acme.test'] });
  });

  it('extracts attendee emails, display names, tokens, and non-generic org names', () => {
    const tokens = extractAttendeeSearchTokens(
      ['alice@acme.test', 'dana.lee@vendorco.test', 'sam_chen@gmail.com'],
      OWNER_EMAILS,
    );
    expect(tokens.emails).toEqual(['dana.lee@vendorco.test', 'sam_chen@gmail.com']);
    expect(tokens.displayNames).toEqual(['Dana Lee', 'Sam Chen']);
    expect(tokens.nameTokens).toEqual(expect.arrayContaining(['dana lee', 'dana', 'lee', 'sam chen', 'sam', 'chen']));
    expect(tokens.orgNames).toEqual(['vendorco']); // gmail.com excluded as generic free-mail
  });

  it('scrubs 36-char UUIDs, internal IDs, and outbound secrets from pre-call brief text', () => {
    const dirtyUuid = '123e4567-e89b-12d3-a456-426614174000';
    const secret = ['sk', 'proj', '1234567890abcdefghijklmnop1234567890'].join('-');
    const cleaned = scrubPreCallText(
      `[PROACTIVE PASS] Follow up with Dana ref ${dirtyUuid} card cf_abc12345 token ${secret}`,
      300,
    );
    expect(cleaned).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(cleaned).not.toContain('cf_abc12345');
    expect(cleaned).not.toContain(secret);
    expect(cleaned).not.toContain('[PROACTIVE PASS]');
    expect(cleaned).toContain('Follow up with Dana');

    const brief = buildPreCallBrief({
      event: makeEvent({ title: `Renewal Sync ${dirtyUuid}` }),
      minutesUntilStart: 10,
      attendees: extractAttendeeSearchTokens(['dana.lee@vendorco.test'], OWNER_EMAILS),
      commitments: [{ id: 'c1', title: `Send revised deck ${dirtyUuid}`, dueAt: '2026-12-05T17:00:00Z' }],
      recentMeetings: [{ id: 'm1', title: 'Kickoff', summary: `Agreed on pricing ref ${dirtyUuid}` }],
      graphFacts: [{ subject: 'Dana Lee', predicate: 'role', object: 'VP Procurement', factText: `Dana Lee is VP Procurement at VendorCo (${dirtyUuid})` }],
    });

    const combined = `${brief.title}\n${brief.summary}\n${brief.prep}\n${brief.checklist.join('\n')}`;
    expect(combined).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(brief.title).toBe('Pre-call brief: Renewal Sync');
    expect(brief.summary).toContain('Starts in 10 min with Dana Lee');
    expect(brief.prep).toContain('Open loops:');
    expect(brief.prep).toContain('Recent meetings:');
    expect(brief.prep).toContain('Key context:');
  });
});

describe('B7b processPreCallDossierForEvent — dedupe, zero spam, parallel merge, push & quiet hours', () => {
  it('merges all 3 parallel context sources into a meeting finding and dedupes per (userId, eventId)', async () => {
    const emittedKeys = new Set<string>();
    const upsertFinding = jest.fn(async (_args: any) => ({ id: 'finding-1' }));
    const sendPush = jest.fn();

    const deps: PreCallDossierDeps = {
      hasEmitted: async (u, evId) => emittedKeys.has(`${u}:${evId}`),
      markEmitted: async (u, evId) => { emittedKeys.add(`${u}:${evId}`); },
      loadOpenCommitments: jest.fn(async () => [
        { id: 'f-1', title: 'Send revised Q4 renewal deck to Dana', dueAt: '2026-12-05T17:00:00Z' },
      ]),
      loadRecentMeetings: jest.fn(async () => [
        { id: 'm-1', title: 'Q3 Vendor Review', summary: 'Aligned on multi-year volume discount.' },
      ]),
      loadGraphFacts: jest.fn(async () => [
        { subject: 'Dana Lee', predicate: 'role', object: 'VP Procurement', factText: 'Dana Lee leads procurement at VendorCo' },
      ]),
      upsertFinding,
      sendPush,
    };

    const input = {
      ownerId: ALICE_ID,
      agentId: AGENT_ID,
      homeChatId: HOME_CHAT_ID,
      ownerEmails: OWNER_EMAILS,
      event: makeEvent(),
      ownerSubscribed: true,
      proactiveSettings: DEFAULT_PROACTIVE_SETTINGS,
      timeZone: 'America/Toronto',
      now: NOW,
    };

    const r1 = await processPreCallDossierForEvent(input, deps);
    expect(r1).toMatchObject({
      status: 'emitted',
      findingId: 'finding-1',
      pushed: true,
      quietSuppressed: false,
      counts: { commitments: 1, recentMeetings: 1, graphFacts: 1 },
    });
    expect(upsertFinding).toHaveBeenCalledTimes(1);
    expect(upsertFinding.mock.calls[0][0]).toMatchObject({
      ownerId: ALICE_ID,
      agentId: AGENT_ID,
      key: preCallDossierFindingKey(input.event),
      source: 'google_calendar',
      sourceId: 'evt-renewal-001',
    });
    expect(sendPush).toHaveBeenCalledTimes(1);

    // Second tick inside the same [5, 20] window: deduped immediately!
    const r2 = await processPreCallDossierForEvent({ ...input, now: new Date(NOW.getTime() + 60_000) }, deps);
    expect(r2).toEqual({ status: 'skipped', reason: 'already_emitted' });
    expect(upsertFinding).toHaveBeenCalledTimes(1);
    expect(sendPush).toHaveBeenCalledTimes(1);
  });

  it('never spams an empty dossier when no real context matches (or all loaders fail)', async () => {
    const upsertFinding = jest.fn();
    const markEmitted = jest.fn();
    const sendPush = jest.fn();

    const r = await processPreCallDossierForEvent(
      {
        ownerId: ALICE_ID,
        agentId: AGENT_ID,
        homeChatId: HOME_CHAT_ID,
        ownerEmails: OWNER_EMAILS,
        event: makeEvent(),
        ownerSubscribed: true,
        timeZone: 'America/Toronto',
        now: NOW,
      },
      {
        hasEmitted: async () => false,
        markEmitted,
        loadOpenCommitments: async () => [],
        loadRecentMeetings: async () => { throw new Error('db timeout'); },
        loadGraphFacts: async () => [],
        upsertFinding,
        sendPush,
      },
    );

    expect(r).toEqual({ status: 'skipped', reason: 'no_context' });
    expect(upsertFinding).not.toHaveBeenCalled();
    expect(markEmitted).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('isolates a failing context source while still merging healthy parallel sources', async () => {
    const upsertFinding = jest.fn(async () => ({ id: 'finding-partial' }));
    const r = await processPreCallDossierForEvent(
      {
        ownerId: ALICE_ID,
        agentId: AGENT_ID,
        homeChatId: HOME_CHAT_ID,
        ownerEmails: OWNER_EMAILS,
        event: makeEvent(),
        ownerSubscribed: false,
        timeZone: 'America/Toronto',
        now: NOW,
      },
      {
        hasEmitted: async () => false,
        markEmitted: async () => {},
        loadOpenCommitments: async () => { throw new Error('prisma timeout'); },
        loadRecentMeetings: async () => [],
        loadGraphFacts: async () => [
          { subject: 'VendorCo', predicate: 'renewal_date', object: '2026-12-31', factText: 'VendorCo contract renews Dec 31, 2026' },
        ],
        upsertFinding,
        sendPush: jest.fn(),
      },
    );

    expect(r).toMatchObject({
      status: 'emitted',
      findingId: 'finding-partial',
      pushed: false, // ownerSubscribed === false
      counts: { commitments: 0, recentMeetings: 0, graphFacts: 1 },
    });
  });

  it('honors quiet hours and ownerSubscribed via run-finished-push.ts', async () => {
    const sendPush = jest.fn();
    const deps: PreCallDossierDeps = {
      hasEmitted: async () => false,
      markEmitted: async () => {},
      loadOpenCommitments: async () => [{ id: 'f1', title: 'Review Dana proposal' }],
      loadRecentMeetings: async () => [],
      loadGraphFacts: async () => [],
      upsertFinding: async () => ({ id: 'finding-quiet' }),
      sendPush,
    };

    // 23:00 local Toronto time (04:00Z) falls inside default quiet hours [21, 7).
    const lateUtc = new Date('2026-12-04T04:00:00Z');
    const quietRes = await processPreCallDossierForEvent(
      {
        ownerId: ALICE_ID,
        agentId: AGENT_ID,
        homeChatId: HOME_CHAT_ID,
        ownerEmails: OWNER_EMAILS,
        event: makeEvent({ start: new Date(lateUtc.getTime() + 10 * 60_000) }),
        ownerSubscribed: true,
        proactiveSettings: DEFAULT_PROACTIVE_SETTINGS,
        timeZone: 'America/Toronto',
        now: lateUtc,
      },
      deps,
    );
    expect(quietRes).toMatchObject({ status: 'emitted', pushed: false, quietSuppressed: true });
    expect(sendPush).not.toHaveBeenCalled();

    // Outside quiet hours but ownerSubscribed: false → no push.
    const unsubRes = await processPreCallDossierForEvent(
      {
        ownerId: ALICE_ID,
        agentId: AGENT_ID,
        homeChatId: HOME_CHAT_ID,
        ownerEmails: OWNER_EMAILS,
        event: makeEvent(),
        ownerSubscribed: false,
        proactiveSettings: DEFAULT_PROACTIVE_SETTINGS,
        timeZone: 'America/Toronto',
        now: NOW,
      },
      deps,
    );
    expect(unsubRes).toMatchObject({ status: 'emitted', pushed: false, quietSuppressed: false });
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('runPreCallDossiersOnce processes candidates and meetings.cron.ts hooks it', async () => {
    const emitted = new Set<string>();
    const status = await runPreCallDossiersOnce(NOW, {
      loadCandidates: async () => [
        {
          ownerId: ALICE_ID,
          agentId: AGENT_ID,
          homeChatId: HOME_CHAT_ID,
          ownerSubscribed: true,
          proactiveSettings: DEFAULT_PROACTIVE_SETTINGS,
          timeZone: 'America/Toronto',
        },
      ],
      readCalendars: async () => ({
        events: [makeEvent(), makeEvent({ eventId: 'evt-far', start: new Date(NOW.getTime() + 90 * 60_000) })],
        ownerEmails: OWNER_EMAILS,
        sources: ['google'],
      }),
      hasEmitted: async (u, e) => emitted.has(`${u}:${e}`),
      markEmitted: async (u, e) => { emitted.add(`${u}:${e}`); },
      loadOpenCommitments: async () => [{ id: 'f1', title: 'Confirm pricing with Dana' }],
      loadRecentMeetings: async () => [],
      loadGraphFacts: async () => [],
      upsertFinding: async () => ({ id: 'f-cron-1' }),
      sendPush: jest.fn(),
    });
    expect(status).toBe('pre-call: 1 owner(s), 2 event(s), 1 emitted');

    // Pin that meetings.cron.ts invokes runPreCallDossiersOnce on its 60s tick.
    const cronSrc = readFileSync(join(__dirname, 'meetings.cron.ts'), 'utf8');
    expect(cronSrc).toContain('runPreCallDossiersOnce');
  });
});
