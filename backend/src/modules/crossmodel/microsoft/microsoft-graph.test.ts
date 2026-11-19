/**
 * AGT-3 — every Microsoft 365 tool against recorded-shape Graph responses
 * (__fixtures__/graph-fixtures.ts): the exact requests ($select, paging,
 * headers), the formatted answers, the resolution refusals, the CHAT-8 text
 * extraction routing, and the read-path health recording.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockGetToken = jest.fn();
jest.mock('./token-manager', () => ({ getValidMicrosoftToken: (...a: any[]) => mockGetToken(...a) }));
const mockRecord = jest.fn(async () => undefined);
jest.mock('../integration-health', () => ({ recordReadOutcome: (...a: any[]) => (mockRecord as any)(...a), getReadHealth: jest.fn() }));
const mockExtract = {
  extractDocxText: jest.fn(async () => 'DOCX TEXT: the plan'),
  extractXlsxText: jest.fn(async () => '[Sheet: Q3]\nrev\t42'),
  extractPptxText: jest.fn(async () => '--- Slide 1 ---\nRoadmap'),
  extractPdfUploadText: jest.fn(async () => 'PDF TEXT'),
  extractPlainText: jest.fn((b: Buffer) => b.toString('utf8')),
};
jest.mock('../text-extract', () => mockExtract);

import { __setGraphDepsForTests } from './graph-client';
import * as ms from './microsoft-graph';
import { makeFakeFetch, type FakeRoute } from './__fixtures__/fake-fetch';
import * as F from './__fixtures__/graph-fixtures';

const row = (over: any = {}) => ({ id: 'ms-row-1', userId: 'u1', scopes: F.ALL_GRANTED, disabledFeatures: [], email: 'test.user@contoso.example', displayName: 'Test User', ...over });
let calls: ReturnType<typeof makeFakeFetch>['calls'];
const routes = (r: FakeRoute[]) => {
  const fake = makeFakeFetch(r);
  calls = fake.calls;
  __setGraphDepsForTests({ fetch: fake.fetch, sleep: async () => undefined });
};
const url = (i = 0) => decodeURIComponent(calls[i].url);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
  delete process.env.MS_GRAPH_FEATURES;
  delete process.env.MS_GRAPH_EXTRA_SCOPES;
  mockGetToken.mockResolvedValue({ ok: true, token: F.FAKE_ACCESS_TOKEN, row: row() });
});
afterAll(() => { __setGraphDepsForTests(null); delete process.env.MS_GRAPH_CLIENT_ID; });

describe('resolution refusals (no Graph call)', () => {
  it('not configured / admin feature off / not connected / user switched off / scope missing — each its own line', async () => {
    routes([]);
    delete process.env.MS_GRAPH_CLIENT_ID;
    expect(await ms.searchMail('u1', {})).toMatch(/not set up on this Digby instance/);
    process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
    process.env.MS_GRAPH_FEATURES = 'calendar';
    expect(await ms.searchMail('u1', {})).toMatch(/Outlook mail is turned off on this Digby instance by its administrator/);
    delete process.env.MS_GRAPH_FEATURES;
    mockGetToken.mockResolvedValueOnce({ ok: false, reason: 'not_connected', message: 'Microsoft 365 is not connected — the user connects it in Account → Integrations → Microsoft 365.' });
    expect(await ms.searchMail('u1', {})).toMatch(/not connected/);
    mockGetToken.mockResolvedValueOnce({ ok: true, token: F.FAKE_ACCESS_TOKEN, row: row({ disabledFeatures: ['mail'] }) });
    expect(await ms.searchMail('u1', {})).toMatch(/switched Outlook mail off/);
    mockGetToken.mockResolvedValueOnce({ ok: true, token: F.FAKE_ACCESS_TOKEN, row: row({ scopes: ['user.read', 'calendars.readwrite'] }) });
    expect(await ms.searchMail('u1', {})).toMatch(/was not granted Mail\.ReadWrite.*turns Outlook mail on/);
    expect(calls).toHaveLength(0);
  });
  it('channel messages without the admin-consented scope says exactly that', async () => {
    routes([]);
    expect(await ms.channelMessages('u1', { teamId: 't', channelId: 'c' })).toMatch(/ChannelMessage\.Read\.All.*tenant-admin consent.*MS_GRAPH_EXTRA_SCOPES/);
  });
});

describe('Outlook mail', () => {
  it('search: newest first with $select, follows a nextLink up to the limit, lists attachments + unread', async () => {
    routes([{ match: /\/me\/messages\?/, json: F.messagesPage1 }, { match: /skiptoken=FAKE-SKIP-1/, json: F.messagesPage2 }]);
    const out = await ms.searchMail('u1', { limit: 3 });
    expect(url(0)).toContain('$select=id,subject,from,receivedDateTime,bodyPreview,hasAttachments,isRead,webLink');
    expect(url(0)).toContain('$orderby=receivedDateTime desc');
    expect(calls[0].headers.authorization).toBe(`Bearer ${F.FAKE_ACCESS_TOKEN}`);
    expect(out).toContain('[Outlook Mail — Test User <test.user@contoso.example> — 3 message(s)]');
    expect(out).toContain('id: AAMkFAKE-MSG-1');
    expect(out).toContain('from: Ann Example <ann@fabrikam.example> · 2026-11-18T09:12:00Z · unread · has attachments');
    expect(mockRecord).toHaveBeenCalledWith('microsoft', true, undefined);
  });
  it('search with a query uses $search (quoted, no $orderby) in the chosen folder and marks a capped page', async () => {
    routes([{ match: /mailFolders\/inbox\/messages/, json: F.messagesPage1 }]);
    const out = await ms.searchMail('u1', { query: 'invoice "q3"', folder: 'inbox', limit: 2 });
    expect(url(0)).toContain('$search="invoice q3"');
    expect(url(0)).not.toContain('$orderby');
    expect(out).toMatch(/MORE exist beyond this page.*not a complete list/);
    expect(await ms.searchMail('u1', { folder: '../../users' })).toMatch(/folder must be one of/);
  });
  it('read: text body via Prefer, attachments expanded and listed', async () => {
    routes([{ match: /\/me\/messages\/AAMkFAKE-MSG-1\?/, json: F.messageFull }]);
    const out = await ms.readMail('u1', { messageId: 'AAMkFAKE-MSG-1' });
    expect(calls[0].headers.prefer).toBe('outlook.body-content-type="text"');
    expect(url(0)).toContain('$expand=attachments($select=id,name,contentType,size,isInline)');
    expect(out).toContain('Subject: Q3 invoice');
    expect(out).toContain('Cc: Finance <finance@contoso.example>');
    expect(out).toContain('Attachments (2):\n- invoice-q3.pdf (application/pdf, 180 KB) id: AAMkFAKE-ATT-1');
    expect(out).toContain('- logo.png (image/png, 2 KB, inline)');
    expect(out).toContain('Total 4,200 EUR');
  });
  it('a Graph 404 becomes one readable line and is NOT a platform health failure', async () => {
    routes([{ match: /messages\/nope/, status: 404, json: F.graphError('ErrorItemNotFound', 'The specified object was not found in the store.') }]);
    expect(await ms.readMail('u1', { messageId: 'nope' })).toMatch(/Microsoft 365 mail read: not found \(HTTP 404/);
    expect(mockRecord).not.toHaveBeenCalled();
  });
  it('a Graph outage is recorded on the shared read-path health row', async () => {
    routes([{ match: /messages/, status: 502, json: F.graphError('BadGateway', 'upstream') }]);
    expect(await ms.searchMail('u1', {})).toMatch(/failed on Microsoft 365's side \(HTTP 502\)/);
    expect(mockRecord).toHaveBeenCalledWith('microsoft', false, expect.stringContaining('HTTP 502'));
  });
});

describe('Outlook calendar', () => {
  it('lists calendarView in UTC with start/end, $orderby and the window in the header', async () => {
    routes([{ match: /\/me\/calendarView\?/, json: F.calendarView }]);
    const out = await ms.listEvents('u1', { startDateTime: '2026-11-19T00:00:00Z', daysAhead: 7 });
    expect(url(0)).toContain('startDateTime=2026-11-19T00:00:00Z');
    expect(url(0)).toContain('endDateTime=2026-11-26T00:00:00.000Z');
    expect(url(0)).toContain('$orderby=start/dateTime');
    expect(calls[0].headers.prefer).toBe('outlook.timezone="UTC"');
    expect(out).toContain('1. Design review');
    expect(out).toContain('2026-11-20T10:00:00 UTC → 2026-11-20T11:00:00 UTC · Room 4');
    expect(out).toContain('join: https://teams.microsoft.com/l/meetup-join/FAKE-MEETING');
    expect(out).toContain('all day 2026-11-21');
    expect(await ms.listEvents('u1', { startDateTime: 'next tuesday' })).toBe('outlook_list_events: startDateTime must be ISO 8601.');
    expect(calls).toHaveLength(1);
  });
  it('get: attendees with responses and the text body', async () => {
    routes([{ match: /\/me\/events\/AAMkFAKE-EVT-1\?/, json: F.eventFull }]);
    const out = await ms.getEvent('u1', { eventId: 'AAMkFAKE-EVT-1' });
    expect(out).toContain('Attendees (2): Bob Example <bob@fabrikam.example> [accepted], Cara Example <cara@fabrikam.example>');
    expect(out).toContain('Agenda: walk through');
  });
});

describe('Teams', () => {
  it('teams, channels, chats and chat messages', async () => {
    routes([
      { match: /\/me\/joinedTeams/, json: F.joinedTeams },
      { match: /\/teams\/FAKE-TEAM-1\/channels\?/, json: F.channels },
      { match: /\/me\/chats\?/, json: F.chats },
      { match: /\/chats\/19%3AFAKE-CHAT-1%40unq\.gbl\.spaces\/messages/, json: F.chatMessages },
    ]);
    expect(await ms.listTeams('u1')).toContain('1. Product · teamId: FAKE-TEAM-1');
    expect(await ms.listChannels('u1', { teamId: 'FAKE-TEAM-1' })).toContain('2. Launch (private) · channelId: 19:FAKE-CHANNEL-2@thread.tacv2');
    const chats = await ms.listChats('u1', { limit: 5 });
    expect(url(2)).toContain('$expand=members');
    expect(chats).toContain('1. Test User, Ann Example (oneOnOne)');
    expect(chats).toContain('2. Launch crew (group)');
    expect(await ms.chatMessages('u1', { chatId: '19:FAKE-CHAT-1@unq.gbl.spaces' })).toContain('Ann Example · 2026-11-19T09:00:00Z · id: 1700000000101\n   Can you send the deck?');
  });
  it('channel messages (scope granted): HTML bodies flattened, the nextLink reported as older messages', async () => {
    mockGetToken.mockResolvedValue({ ok: true, token: F.FAKE_ACCESS_TOKEN, row: row({ scopes: [...F.ALL_GRANTED, 'channelmessage.read.all'] }) });
    routes([{ match: /\/channels\/19%3AFAKE-CHANNEL-1%40thread\.tacv2\/messages/, json: F.channelMessages }]);
    const out = await ms.channelMessages('u1', { teamId: 'FAKE-TEAM-1', channelId: '19:FAKE-CHANNEL-1@thread.tacv2', limit: 2 });
    expect(out).toContain('Ship it today & tell QA');
    expect(out).toMatch(/older messages exist/);
  });
});

describe('OneDrive / SharePoint', () => {
  it('OneDrive search escapes quotes in the search() path and lists driveId + itemId', async () => {
    routes([{ match: /\/me\/drive\/root\/search\(q='plan''s'\)/, json: F.driveSearch }]);
    const out = await ms.searchOneDrive('u1', { query: "plan's" });
    expect(out).toContain('1. Plan.docx — application/vnd.openxmlformats-officedocument.wordprocessingml.document, 20 KB');
    expect(out).toContain('itemId: FAKE-ITEM-1 · driveId: b!FAKE-DRIVE-1');
    expect(out).toContain('2. Archive — folder (3 items)');
  });
  it('SharePoint search posts a driveItem /search/query and renders hits with summaries', async () => {
    routes([{ method: 'POST', match: /\/search\/query$/, json: F.searchQuery }]);
    const out = await ms.searchSharePoint('u1', { query: 'roadmap', limit: 5 });
    expect(calls[0].body).toEqual({ requests: [{ entityTypes: ['driveItem'], query: { queryString: 'roadmap' }, from: 0, size: 5 }] });
    expect(out).toContain('Roadmap 2027.pptx');
    expect(out).toContain('driveId: b!FAKE-SP-DRIVE');
    expect(out).toContain('The roadmap for 2027');
  });
  it('reads a .docx through the CHAT-8 docx extractor (download without the bearer token)', async () => {
    routes([
      { match: /\/me\/drive\/items\/FAKE-ITEM-1\?/, json: F.driveItemDocx },
      { match: /\/me\/drive\/items\/FAKE-ITEM-1\/content$/, status: 302, headers: { Location: 'https://contoso-my.sharepoint.example/download.aspx?tempauth=FAKE' } },
      { match: /tempauth=FAKE/, bytes: Buffer.from('PK-fake-docx') },
    ]);
    const out = await ms.readOneDriveFile('u1', { itemId: 'FAKE-ITEM-1' });
    expect(mockExtract.extractDocxText).toHaveBeenCalledWith(Buffer.from('PK-fake-docx'));
    expect(out).toContain('[OneDrive file — Plan.docx');
    expect(out).toContain('DOCX TEXT: the plan');
    expect(calls[2].headers.authorization).toBeUndefined();
  });
  it('routes xlsx / pptx / pdf / markdown to their extractors; unknown types say so', async () => {
    const meta = (name: string, mime: string) => ({ id: 'I', name, size: 10, file: { mimeType: mime } });
    for (const [name, mime, fn] of [
      ['Q3.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'extractXlsxText'],
      ['Deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'extractPptxText'],
      ['Scan.pdf', 'application/pdf', 'extractPdfUploadText'],
      ['notes.md', 'text/markdown', 'extractPlainText'],
    ] as const) {
      routes([{ match: /items\/I\?/, json: meta(name, mime) }, { match: /items\/I\/content$/, bytes: Buffer.from('bytes') }]);
      await ms.readSharePointFile('u1', { driveId: 'D', itemId: 'I' });
      expect((mockExtract as any)[fn]).toHaveBeenCalled();
    }
    routes([{ match: /items\/I\?/, json: meta('photo.heic', 'image/heic') }, { match: /items\/I\/content$/, bytes: Buffer.from('x') }]);
    expect(await ms.readSharePointFile('u1', { driveId: 'D', itemId: 'I' })).toMatch(/No text extraction for this file type/);
  });
  it('a folder lists its children; an oversized file is not downloaded; a path cannot climb', async () => {
    routes([
      { match: /root:\/Documents\/Archive:\?/, json: { id: 'F', name: 'Archive', folder: { childCount: 1 } } },
      { match: /root:\/Documents\/Archive:\/children/, json: { value: [F.driveItemText] } },
    ]);
    expect(await ms.readOneDriveFile('u1', { path: '/Documents/Archive' })).toContain('notes.md');
    routes([{ match: /items\/BIG\?/, json: { id: 'BIG', name: 'video.pdf', size: 50 * 1024 * 1024, file: { mimeType: 'application/pdf' } } }]);
    expect(await ms.readOneDriveFile('u1', { itemId: 'BIG' })).toMatch(/Too large to read here/);
    expect(calls).toHaveLength(1);
    expect(await ms.readOneDriveFile('u1', { path: 'Documents/../../other' })).toMatch(/may not contain/);
  });
});

describe('writes', () => {
  it('send mail posts /me/sendMail with recipients and saveToSentItems; bad addresses refuse before Graph', async () => {
    routes([{ method: 'POST', match: /\/me\/sendMail$/, status: 202 }]);
    const r = await ms.runMicrosoftWrite('u1', 'outlook_send_mail', { to: 'ann@fabrikam.example, Bob <bob@fabrikam.example>', subject: 'Q3', body: 'Numbers attached.', cc: 'finance@contoso.example' });
    expect(r).toMatchObject({ ok: true, account: 'Test User <test.user@contoso.example>' });
    expect(calls[0].body).toEqual({
      message: { subject: 'Q3', body: { contentType: 'Text', content: 'Numbers attached.' }, toRecipients: [{ emailAddress: { address: 'ann@fabrikam.example' } }, { emailAddress: { address: 'bob@fabrikam.example' } }], ccRecipients: [{ emailAddress: { address: 'finance@contoso.example' } }] },
      saveToSentItems: true,
    });
    const bad = await ms.runMicrosoftWrite('u1', 'outlook_send_mail', { to: 'not-an-address', subject: 's', body: 'b' });
    expect(bad).toMatchObject({ ok: false, reason: 'invalid' });
    expect(calls).toHaveLength(1);
  });
  it('reply / reply all post the comment to the message', async () => {
    routes([{ method: 'POST', match: /\/me\/messages\/AAMkFAKE-MSG-1\/replyAll$/, status: 202 }]);
    const r = await ms.runMicrosoftWrite('u1', 'outlook_reply', { messageId: 'AAMkFAKE-MSG-1', body: 'Thanks!', replyAll: true });
    expect(r).toMatchObject({ ok: true, ids: { messageId: 'AAMkFAKE-MSG-1' } });
    expect(calls[0].body).toEqual({ comment: 'Thanks!' });
  });
  it('a draft returns its id and link', async () => {
    routes([{ method: 'POST', match: /\/me\/messages$/, status: 201, json: F.createdDraft }]);
    expect(await ms.runMicrosoftWrite('u1', 'outlook_create_draft', { to: 'ann@fabrikam.example', subject: 'Hello', body: 'Draft body' })).toMatchObject({ ok: true, ids: { draftId: 'AAMkFAKE-DRAFT-1', link: F.createdDraft.webLink } });
  });
  it('create event: offsets folded to UTC, attendees required, Teams meeting flag; all-day dates; update patches only what changed', async () => {
    routes([{ method: 'POST', match: /\/me\/events$/, status: 201, json: F.createdEvent }]);
    const r = await ms.runMicrosoftWrite('u1', 'outlook_create_event', { subject: 'Kickoff', start: '2026-11-20T10:00:00+02:00', end: '2026-11-20T11:00:00+02:00', attendees: ['ann@fabrikam.example'], onlineMeeting: true });
    expect(r).toMatchObject({ ok: true, ids: { eventId: 'AAMkFAKE-EVT-NEW' } });
    expect(r.text).toMatch(/attendees receive the invitation/);
    expect(calls[0].body).toMatchObject({
      subject: 'Kickoff', isAllDay: false, isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness',
      start: { dateTime: '2026-11-20T08:00:00', timeZone: 'UTC' }, end: { dateTime: '2026-11-20T09:00:00', timeZone: 'UTC' },
      attendees: [{ emailAddress: { address: 'ann@fabrikam.example' }, type: 'required' }],
    });
    routes([{ method: 'POST', match: /\/me\/events$/, status: 201, json: F.createdEvent }]);
    await ms.runMicrosoftWrite('u1', 'outlook_create_event', { subject: 'Offsite', start: '2026-12-01', end: '2026-12-01', timeZone: 'Europe/Berlin' });
    expect(calls[0].body).toMatchObject({ isAllDay: true, start: { dateTime: '2026-12-01T00:00:00', timeZone: 'Europe/Berlin' }, end: { dateTime: '2026-12-02T00:00:00' } });
    routes([{ method: 'PATCH', match: /\/me\/events\/AAMkFAKE-EVT-1$/, json: { ...F.createdEvent, id: 'AAMkFAKE-EVT-1' } }]);
    await ms.runMicrosoftWrite('u1', 'outlook_update_event', { eventId: 'AAMkFAKE-EVT-1', location: 'Room 9' });
    expect(calls[0].body).toEqual({ location: { displayName: 'Room 9' } });
    expect(await ms.runMicrosoftWrite('u1', 'outlook_update_event', { eventId: 'x' })).toMatchObject({ ok: false, reason: 'invalid' });
  });
  it('Teams channel post (and thread reply) and chat send', async () => {
    routes([
      { method: 'POST', match: /\/channels\/19%3AFAKE-CHANNEL-1%40thread\.tacv2\/messages\/1700000000001\/replies$/, status: 201, json: F.postedChannelMessage },
      { method: 'POST', match: /\/chats\/19%3AFAKE-CHAT-1%40unq\.gbl\.spaces\/messages$/, status: 201, json: F.sentChatMessage },
    ]);
    const post = await ms.runMicrosoftWrite('u1', 'teams_post_channel_message', { teamId: 'FAKE-TEAM-1', channelId: '19:FAKE-CHANNEL-1@thread.tacv2', text: 'Deployed.', replyToMessageId: '1700000000001' });
    expect(post).toMatchObject({ ok: true, ids: { messageId: '1700000000999' } });
    expect(calls[0].body).toEqual({ body: { contentType: 'text', content: 'Deployed.' } });
    expect(await ms.runMicrosoftWrite('u1', 'teams_send_chat_message', { chatId: '19:FAKE-CHAT-1@unq.gbl.spaces', text: 'On it' })).toMatchObject({ ok: true, ids: { messageId: '1700000000888' } });
  });
  it('OneDrive upload PUTs the bytes to root:/folder/name:/content with the conflict behaviour; unsafe names refuse', async () => {
    routes([{ method: 'PUT', match: /\/me\/drive\/root:\/Reports\/2026\/summary\.md:\/content\?@microsoft\.graph\.conflictBehavior=rename$/, status: 201, json: F.uploadedItem }]);
    const r = await ms.runMicrosoftWrite('u1', 'onedrive_upload_file', { name: 'summary.md', content: '# Summary', folderPath: '/Reports/2026/', mimeType: 'text/markdown' });
    expect(r).toMatchObject({ ok: true, ids: { fileId: 'FAKE-UPLOAD-1' } });
    expect(calls[0].headers['content-type']).toBe('text/markdown');
    expect(await ms.runMicrosoftWrite('u1', 'onedrive_upload_file', { name: '../x', content: 'y' })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await ms.runMicrosoftWrite('u1', 'onedrive_upload_file', { name: 'x.txt', content: 'y', folderPath: 'a/../../b' })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await ms.runMicrosoftWrite('u1', 'onedrive_upload_file', { name: 'big.txt', content: 'x'.repeat(4 * 1024 * 1024 + 1) })).toMatchObject({ ok: false, reason: 'too_large' });
  });
  it('a write refusal from resolution and a Graph 403 are ok:false with a reason', async () => {
    routes([]);
    mockGetToken.mockResolvedValueOnce({ ok: true, token: F.FAKE_ACCESS_TOKEN, row: row({ scopes: ['mail.readwrite'] }) });
    expect(await ms.runMicrosoftWrite('u1', 'outlook_send_mail', { to: 'a@b.example', subject: 's', body: 'b' })).toMatchObject({ ok: false, reason: 'missing_scopes' });
    routes([{ method: 'POST', match: /sendMail/, status: 403, json: F.graphError('ErrorAccessDenied', 'Access is denied. Check credentials and try again.') }]);
    const r = await ms.runMicrosoftWrite('u1', 'outlook_send_mail', { to: 'a@b.example', subject: 's', body: 'b' });
    expect(r).toMatchObject({ ok: false, reason: 'http_403' });
    expect(r.text).toMatch(/HTTP 403.*Do not retry/);
  });
});

describe('helpers', () => {
  it('toGraphDateTime: offsets → UTC, local datetimes keep the zone, dates are all-day, junk is null', () => {
    expect(ms.toGraphDateTime('2026-11-20T10:00:00Z')).toEqual({ dateTime: '2026-11-20T10:00:00', timeZone: 'UTC', allDay: false });
    expect(ms.toGraphDateTime('2026-11-20T10:00:00', 'Pacific Standard Time')).toEqual({ dateTime: '2026-11-20T10:00:00', timeZone: 'Pacific Standard Time', allDay: false });
    expect(ms.toGraphDateTime('2026-11-20')).toEqual({ dateTime: '2026-11-20T00:00:00', timeZone: 'UTC', allDay: true });
    expect(ms.toGraphDateTime('tomorrow')).toBeNull();
  });
  it('htmlToPlain flattens Teams HTML', () => {
    expect(ms.htmlToPlain('<div>Hi<br>there &amp; <at>Ann</at></div>')).toBe('Hi\nthere & Ann');
  });
});
