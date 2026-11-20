/**
 * SUP-5 — what a pass may read and the bounded reads.
 *
 * Pins:
 *  - the google-mcp list formats (gmail.ts, calendar.ts, drive.ts) parse into
 *    items — multi-account sections keep their account label (the draft
 *    account), a Gmail conversation keys on subject + the other participants;
 *  - the Microsoft Graph shapes map to the same items (Outlook's
 *    conversationId; a cancelled event is dropped; folders are not documents);
 *  - gatherScanItems keeps every bound: per-read caps, the time windows, at
 *    most PROACTIVE_LIMITS.mailBodiesMax bodies (unread first) and
 *    docBodiesMax document texts, clipped; refs M#/E#/D# are assigned; a failed
 *    read is skipped and counted, never fatal, and logs no content.
 *  - sourceAvailability: connected ∩ the agent's tool groups.
 */

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: mockLogger }));
const mockGoogleConnected = jest.fn();
jest.mock('../../google/token-manager', () => ({ hasGoogleConnected: (...a: unknown[]) => mockGoogleConnected(...a) }));
const mockMsConnection = jest.fn();
jest.mock('../../microsoft/token-manager', () => ({ getMicrosoftConnection: (...a: unknown[]) => mockMsConnection(...a) }));
jest.mock('../../microsoft/microsoft-config', () => ({ microsoftGraphConfigured: () => true }));

import {
  gatherScanItems, graphDriveItemToItem, graphEventToItem, graphMessageToItem, normalizedSubject, parseDriveList, parseGmailList, parseGoogleEvents,
  sourceAvailability, type ReadWindow, type ScanReaders,
} from './proactive-sources';
import { PROACTIVE_LIMITS } from './proactive-limits';

const NOW = new Date('2026-11-20T15:00:00Z');
const H = 3_600_000;

const GMAIL = `[Gmail Messages]
--- Work (ana@corp.test) ---
Showing 1–2 message(s) for query: in:inbox after:1.

[COMPLETE — this page ends the result set: 2 match(es) shown, nothing beyond it.]

1. 🔵 **Contract renewal — due Friday**
   From: Dana Lee <dana@vendor.test>
   To: ana@corp.test
   Date: Thu, 19 Nov 2026 14:03:00 +0000
   ID: 18c1a
   Preview: Please sign the renewal by Friday…

2. **Re: Offsite budget**
   From: Sam <sam@corp.test>
   To: ana@corp.test, lee@corp.test
   Date: Wed, 18 Nov 2026 09:00:00 +0000
   ID: 18c1b
   Preview: Can you approve the 12k?…
   📎 Attachments (1): budget.xlsx [12.0KB] (attachmentId: x1)`;

const GCAL = `[Google Calendar Events]
Found 2 event(s):

📅 **Q4 review with Dana**
   Start: Fri, Nov 20, 2026, 07:00 PM UTC
   End:   Fri, Nov 20, 2026, 08:00 PM UTC
   📍 Room 4
   Organizer: Dana Lee
   Attendees: Dana Lee, Ana, Sam
   Note: Bring the numbers
📅 **Lunch**
   Start: Sat, Nov 21, 2026, 05:00 PM UTC
   End:   Sat, Nov 21, 2026, 06:00 PM UTC`;

const DRIVE = `[Google Drive Files]
Found 2 file(s):

📄 Doc **Launch plan**
   ID: doc1
   Modified: Nov 19, 2026
   Owner: Ana
   Link: https://docs.google.com/document/d/doc1

📊 Sheet **Budget**
   ID: sheet1
   Modified: Nov 18, 2026`;

describe('the google-mcp list formats', () => {
  it('Gmail: items with ids, headers, the unread flag, the account and a conversation key', () => {
    const items = parseGmailList(GMAIL, 'inbox', ['ana@corp.test']);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      messageId: '18c1a', subject: 'Contract renewal — due Friday', fromAddress: 'dana@vendor.test', toAddresses: ['ana@corp.test'],
      unread: true, account: 'Work', folder: 'inbox', provider: 'google', source: 'gmail', snippet: 'Please sign the renewal by Friday',
    });
    expect(items[0].date!.toISOString()).toBe('2026-11-19T14:03:00.000Z');
    expect(items[1].unread).toBe(false);
    // The same conversation, replied to → the same key; the owner's own address is not a "participant".
    const again = parseGmailList(GMAIL.replace('Re: Offsite budget', 'RE: Re: offsite  budget').replace('ana@corp.test, lee', 'lee'), 'inbox', ['ana@corp.test']);
    expect(again[1].threadKey).toBe(items[1].threadKey);
    expect(normalizedSubject('Fwd: RE: Hello')).toBe('hello');
  });

  it('Calendar: events with a stable key, a parsed start, attendees', () => {
    const events = parseGoogleEvents(GCAL);
    expect(events.map((e) => e.title)).toEqual(['Q4 review with Dana', 'Lunch']);
    expect(events[0].start!.toISOString()).toBe('2026-11-20T19:00:00.000Z');
    expect(events[0].attendees).toEqual(['Dana Lee', 'Ana', 'Sam']);
    expect(events[0]).toMatchObject({ organizer: 'Dana Lee', location: 'Room 4', note: 'Bring the numbers' });
    expect(parseGoogleEvents(GCAL)[0].eventId).toBe(events[0].eventId);
  });

  it('Drive: files; only a Google Doc is readable', () => {
    const docs = parseDriveList(DRIVE);
    expect(docs.map((d) => [d.fileId, d.name, d.kind, d.readable])).toEqual([['doc1', 'Launch plan', 'Doc', true], ['sheet1', 'Budget', 'Sheet', false]]);
    expect(docs[0].link).toBe('https://docs.google.com/document/d/doc1');
  });
});

describe('Microsoft Graph shapes', () => {
  it('a message, an event (cancelled dropped), a drive item (folders dropped)', () => {
    const m = graphMessageToItem({ id: 'AAM1', subject: 'Hello', conversationId: 'conv-1', from: { emailAddress: { name: 'Dana', address: 'Dana@Vendor.test' } }, toRecipients: [{ emailAddress: { address: 'ana@corp.test' } }], receivedDateTime: '2026-11-19T10:00:00Z', isRead: false, bodyPreview: 'hi' }, 'inbox')!;
    expect(m).toMatchObject({ messageId: 'AAM1', fromAddress: 'dana@vendor.test', from: 'Dana <dana@vendor.test>', unread: true, provider: 'microsoft', source: 'outlook' });
    expect(graphMessageToItem({ id: 'AAM2', subject: 'Re: Hello', conversationId: 'conv-1' }, 'inbox')!.threadKey).toBe(m.threadKey);
    const e = graphEventToItem({ id: 'EV1', subject: 'Standup', start: { dateTime: '2026-11-20T16:00:00.0000000' }, attendees: [{ emailAddress: { name: 'Sam' } }] })!;
    expect(e.start!.toISOString()).toBe('2026-11-20T16:00:00.000Z');
    expect(graphEventToItem({ id: 'EV2', isCancelled: true })).toBeNull();
    expect(graphDriveItemToItem({ id: 'F1', name: 'Plan.docx', lastModifiedDateTime: '2026-11-19T00:00:00Z' })).toMatchObject({ readable: true, source: 'onedrive' });
    expect(graphDriveItemToItem({ id: 'F2', name: 'Stuff', folder: { childCount: 3 } })).toBeNull();
  });
});

describe('gatherScanItems keeps every bound', () => {
  const window: ReadWindow = {
    inboxSince: new Date(NOW.getTime() - 24 * H), sentSince: new Date(NOW.getTime() - 14 * 24 * H),
    eventsFrom: NOW, eventsTo: new Date(NOW.getTime() + 48 * H), docsSince: new Date(NOW.getTime() - 7 * 24 * H), ownerAddresses: ['ana@corp.test'],
  };
  const mail = (i: number, folder: 'inbox' | 'sent', hoursAgo: number, unread = false) => ({
    type: 'mail' as const, provider: 'google' as const, source: 'gmail' as const, messageId: `${folder}-${i}`, threadKey: `t${folder}${i}`, folder,
    subject: `S${i}`, from: 'x@y.test', fromAddress: 'x@y.test', toAddresses: ['ana@corp.test'], date: new Date(NOW.getTime() - hoursAgo * H), snippet: 'p', unread,
  });

  function readers(over: Partial<ScanReaders> = {}): ScanReaders & { calls: Record<string, number> } {
    const calls: Record<string, number> = { mail: 0, mailBody: 0, events: 0, docs: 0, docText: 0 };
    return {
      calls,
      mail: jest.fn(async (_o, _p, folder) => { calls.mail += 1; return folder === 'inbox'
        ? [...Array.from({ length: 30 }, (_, i) => mail(i, 'inbox', i, i % 3 === 0)), mail(99, 'inbox', 40)] // 40 h ago: outside the window
        : Array.from({ length: 20 }, (_, i) => mail(i, 'sent', 24 * (i + 1))); }),
      mailBody: jest.fn(async () => { calls.mailBody += 1; return 'B'.repeat(5_000); }),
      events: jest.fn(async () => { calls.events += 1; return Array.from({ length: 25 }, (_, i) => ({ type: 'event' as const, provider: 'google' as const, source: 'google_calendar' as const, eventId: `e${i}`, title: `E${i}`, start: new Date(NOW.getTime() + i * H), startText: '', end: '', attendees: [], organizer: '', location: '', note: '' })); }),
      docs: jest.fn(async () => { calls.docs += 1; return Array.from({ length: 12 }, (_, i) => ({ type: 'doc' as const, provider: 'google' as const, source: 'google_drive' as const, fileId: `d${i}`, name: `D${i}`, kind: 'Doc', modified: new Date(NOW.getTime() - i * H), owner: '', readable: true })); }),
      docText: jest.fn(async () => { calls.docText += 1; return 'T'.repeat(9_000); }),
      ...over,
    };
  }

  it('caps every list, windows the mail, reads only a few bodies (unread first) and clips them', async () => {
    const r = readers();
    const out = await gatherScanItems('owner', { providers: { mail: ['google'], calendar: ['google'], documents: ['google'] }, window }, r);
    const mailItems = out.items.filter((i) => i.type === 'mail') as any[];
    const inbox = mailItems.filter((m) => m.folder === 'inbox');
    const sent = mailItems.filter((m) => m.folder === 'sent');
    expect(inbox.length).toBeLessThanOrEqual(PROACTIVE_LIMITS.inboxMax);
    expect(inbox.every((m) => m.date.getTime() >= window.inboxSince.getTime())).toBe(true);
    expect(sent.length).toBe(PROACTIVE_LIMITS.sentMax);
    expect(sent.every((m) => m.date.getTime() >= window.sentSince.getTime())).toBe(true);
    expect(out.items.filter((i) => i.type === 'event')).toHaveLength(PROACTIVE_LIMITS.eventsMax);
    expect(out.items.filter((i) => i.type === 'doc')).toHaveLength(PROACTIVE_LIMITS.docsMax);
    expect(r.calls.mailBody).toBe(PROACTIVE_LIMITS.mailBodiesMax);
    expect(r.calls.docText).toBe(PROACTIVE_LIMITS.docBodiesMax);
    const withBody = inbox.filter((m) => m.body);
    expect(withBody).toHaveLength(PROACTIVE_LIMITS.mailBodiesMax);
    expect(withBody.every((m) => m.unread && m.body.length === PROACTIVE_LIMITS.mailBodyChars)).toBe(true);
    expect((out.items.find((i) => i.type === 'doc' && (i as any).text) as any).text).toHaveLength(PROACTIVE_LIMITS.docBodyChars);
    // Refs are assigned per type, in order.
    expect(mailItems[0].ref).toBe('M1');
    expect(out.items.find((i) => i.type === 'event')!.ref).toBe('E1');
    expect(out.items.find((i) => i.type === 'doc')!.ref).toBe('D1');
    expect(out.read).toMatchObject({ events: PROACTIVE_LIMITS.eventsMax, docs: PROACTIVE_LIMITS.docsMax, bodies: PROACTIVE_LIMITS.mailBodiesMax + PROACTIVE_LIMITS.docBodiesMax });
  });

  it('a failed read is skipped and counted — never fatal, and never logs content', async () => {
    const r = readers({ events: jest.fn(async () => { throw new Error('secret subject line: Merger with Acme'); }) });
    const out = await gatherScanItems('owner', { providers: { mail: ['google'], calendar: ['google'], documents: [] }, window }, r);
    expect(out.errors).toEqual(['google:events']);
    expect(out.items.some((i) => i.type === 'mail')).toBe(true);
    expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toMatch(/Merger|Acme/);
  });

  it('reads only what the plan names', async () => {
    const r = readers();
    await gatherScanItems('owner', { providers: { mail: [], calendar: ['google'], documents: [] }, window }, r);
    expect(r.calls).toMatchObject({ mail: 0, events: 1, docs: 0, mailBody: 0, docText: 0 });
  });
});

describe('sourceAvailability', () => {
  beforeEach(() => {
    mockGoogleConnected.mockReset();
    mockMsConnection.mockReset();
  });

  it('connected providers, narrowed by the agent’s tool groups', async () => {
    mockGoogleConnected.mockResolvedValue(true);
    // Mail granted; calendar granted but switched off by the owner; files not granted.
    mockMsConnection.mockResolvedValue({ scopes: ['Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite'], disabledFeatures: ['calendar'] });
    expect(await sourceAvailability('owner', null)).toEqual({ mail: ['google', 'microsoft'], calendar: ['google'], documents: ['google'] });
    expect(await sourceAvailability('owner', ['connector_microsoft'])).toEqual({ mail: ['microsoft'], calendar: [], documents: [] });
    expect(await sourceAvailability('owner', ['web'])).toEqual({ mail: [], calendar: [], documents: [] });
  });

  it('nothing connected → nothing offered', async () => {
    mockGoogleConnected.mockResolvedValue(false);
    mockMsConnection.mockResolvedValue(null);
    expect(await sourceAvailability('owner', null)).toEqual({ mail: [], calendar: [], documents: [] });
  });
});
