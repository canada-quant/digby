/**
 * Recorded-shape Microsoft Graph v1.0 responses for the AGT-3 tests.
 *
 * Shapes follow the documented v1.0 resources (message, event, team, channel,
 * chat, chatMessage, driveItem, searchResponse, token responses). Every id,
 * token, tenant and address is OBVIOUSLY FAKE — nothing here came from a real
 * tenant, and none of it is verified against a live one.
 */

export const FAKE_ACCESS_TOKEN = 'test-access-token';
export const FAKE_REFRESH_TOKEN = 'test-refresh-token';
export const FAKE_CODE = 'test-auth-code';

export const tokenResponse = (over: Record<string, unknown> = {}) => ({
  token_type: 'Bearer',
  scope: 'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/Team.ReadBasic.All https://graph.microsoft.com/Channel.ReadBasic.All https://graph.microsoft.com/ChannelMessage.Send https://graph.microsoft.com/Chat.ReadWrite https://graph.microsoft.com/Files.ReadWrite.All https://graph.microsoft.com/Sites.Read.All https://graph.microsoft.com/User.Read offline_access',
  expires_in: 3599,
  ext_expires_in: 3599,
  access_token: FAKE_ACCESS_TOKEN,
  refresh_token: FAKE_REFRESH_TOKEN,
  ...over,
});

export const ALL_GRANTED = [
  'offline_access', 'user.read', 'mail.readwrite', 'mail.send', 'calendars.readwrite',
  'team.readbasic.all', 'channel.readbasic.all', 'channelmessage.send', 'chat.readwrite',
  'files.readwrite.all', 'sites.read.all',
];

export const me = {
  '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#users(id,displayName,mail,userPrincipalName)/$entity',
  id: '00000000-0000-0000-0000-00000000a11c',
  displayName: 'Test User',
  mail: 'test.user@contoso.example',
  userPrincipalName: 'test.user@contoso.example',
};

export const messagesPage1 = {
  '@odata.context': "https://graph.microsoft.com/v1.0/$metadata#users('me')/messages(id,subject,from,receivedDateTime,bodyPreview,hasAttachments,isRead,webLink)",
  '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$select=id&$top=2&$skiptoken=FAKE-SKIP-1',
  value: [
    {
      '@odata.etag': 'W/"FAKE-ETAG-1"',
      id: 'AAMkFAKE-MSG-1',
      subject: 'Q3 invoice',
      receivedDateTime: '2026-11-18T09:12:00Z',
      bodyPreview: 'Hi — attached is the Q3 invoice for review.',
      hasAttachments: true,
      isRead: false,
      webLink: 'https://outlook.office365.com/owa/?ItemID=AAMkFAKE-MSG-1',
      from: { emailAddress: { name: 'Ann Example', address: 'ann@fabrikam.example' } },
    },
    {
      '@odata.etag': 'W/"FAKE-ETAG-2"',
      id: 'AAMkFAKE-MSG-2',
      subject: 'Re: lunch',
      receivedDateTime: '2026-11-17T16:40:00Z',
      bodyPreview: 'Thursday works.',
      hasAttachments: false,
      isRead: true,
      webLink: 'https://outlook.office365.com/owa/?ItemID=AAMkFAKE-MSG-2',
      from: { emailAddress: { name: 'Bob Example', address: 'bob@fabrikam.example' } },
    },
  ],
};

export const messagesPage2 = {
  value: [
    {
      id: 'AAMkFAKE-MSG-3',
      subject: 'Weekly digest',
      receivedDateTime: '2026-11-16T07:00:00Z',
      bodyPreview: 'This week…',
      hasAttachments: false,
      isRead: true,
      from: { emailAddress: { name: 'Digest', address: 'digest@contoso.example' } },
    },
  ],
};

export const messageFull = {
  id: 'AAMkFAKE-MSG-1',
  subject: 'Q3 invoice',
  receivedDateTime: '2026-11-18T09:12:00Z',
  hasAttachments: true,
  webLink: 'https://outlook.office365.com/owa/?ItemID=AAMkFAKE-MSG-1',
  conversationId: 'AAQkFAKE-CONV-1',
  body: { contentType: 'text', content: 'Hi,\n\nAttached is the Q3 invoice. Total 4,200 EUR.\n\nAnn' },
  from: { emailAddress: { name: 'Ann Example', address: 'ann@fabrikam.example' } },
  toRecipients: [{ emailAddress: { name: 'Test User', address: 'test.user@contoso.example' } }],
  ccRecipients: [{ emailAddress: { name: 'Finance', address: 'finance@contoso.example' } }],
  attachments: [
    { '@odata.type': '#microsoft.graph.fileAttachment', id: 'AAMkFAKE-ATT-1', name: 'invoice-q3.pdf', contentType: 'application/pdf', size: 184320, isInline: false },
    { '@odata.type': '#microsoft.graph.fileAttachment', id: 'AAMkFAKE-ATT-2', name: 'logo.png', contentType: 'image/png', size: 2048, isInline: true },
  ],
};

export const calendarView = {
  value: [
    {
      id: 'AAMkFAKE-EVT-1',
      subject: 'Design review',
      isAllDay: false,
      isCancelled: false,
      start: { dateTime: '2026-11-20T10:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-11-20T11:00:00.0000000', timeZone: 'UTC' },
      location: { displayName: 'Room 4' },
      organizer: { emailAddress: { name: 'Ann Example', address: 'ann@fabrikam.example' } },
      webLink: 'https://outlook.office365.com/owa/?itemid=AAMkFAKE-EVT-1',
      onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/FAKE-MEETING' },
    },
    {
      id: 'AAMkFAKE-EVT-2',
      subject: 'Company holiday',
      isAllDay: true,
      isCancelled: false,
      start: { dateTime: '2026-11-21T00:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-11-22T00:00:00.0000000', timeZone: 'UTC' },
      location: { displayName: '' },
      organizer: { emailAddress: { name: 'HR', address: 'hr@contoso.example' } },
      onlineMeeting: null,
    },
  ],
};

export const eventFull = {
  ...calendarView.value[0],
  body: { contentType: 'text', content: 'Agenda: walk through the new onboarding screens.' },
  attendees: [
    { type: 'required', status: { response: 'accepted' }, emailAddress: { name: 'Bob Example', address: 'bob@fabrikam.example' } },
    { type: 'required', status: { response: 'none' }, emailAddress: { name: 'Cara Example', address: 'cara@fabrikam.example' } },
  ],
  recurrence: null,
};

export const joinedTeams = {
  value: [
    { id: 'FAKE-TEAM-1', displayName: 'Product', description: 'Product team' },
    { id: 'FAKE-TEAM-2', displayName: 'Ops', description: null },
  ],
};

export const channels = {
  value: [
    { id: '19:FAKE-CHANNEL-1@thread.tacv2', displayName: 'General', description: null, membershipType: 'standard' },
    { id: '19:FAKE-CHANNEL-2@thread.tacv2', displayName: 'Launch', description: 'Launch prep', membershipType: 'private' },
  ],
};

export const channelMessages = {
  '@odata.nextLink': 'https://graph.microsoft.com/v1.0/teams/FAKE-TEAM-1/channels/19:FAKE-CHANNEL-1@thread.tacv2/messages?$skiptoken=FAKE',
  value: [
    { id: '1700000000001', messageType: 'message', createdDateTime: '2026-11-19T08:00:00Z', from: { user: { id: 'u-1', displayName: 'Ann Example' } }, body: { contentType: 'html', content: '<p>Ship it <b>today</b> &amp; tell QA</p>' } },
    { id: '1700000000002', messageType: 'message', createdDateTime: '2026-11-19T07:30:00Z', from: { user: { id: 'u-2', displayName: 'Bob Example' } }, body: { contentType: 'text', content: 'Build is green.' } },
  ],
};

export const chats = {
  value: [
    { id: '19:FAKE-CHAT-1@unq.gbl.spaces', topic: null, chatType: 'oneOnOne', lastUpdatedDateTime: '2026-11-19T09:00:00Z', members: [{ displayName: 'Test User' }, { displayName: 'Ann Example' }] },
    { id: '19:FAKE-CHAT-2@thread.v2', topic: 'Launch crew', chatType: 'group', lastUpdatedDateTime: '2026-11-18T12:00:00Z', members: [] },
  ],
};

export const chatMessages = {
  value: [
    { id: '1700000000101', messageType: 'message', createdDateTime: '2026-11-19T09:00:00Z', from: { user: { displayName: 'Ann Example' } }, body: { contentType: 'text', content: 'Can you send the deck?' } },
  ],
};

export const driveSearch = {
  value: [
    { id: 'FAKE-ITEM-1', name: 'Plan.docx', size: 20480, webUrl: 'https://contoso-my.sharepoint.example/personal/test/Documents/Plan.docx', lastModifiedDateTime: '2026-11-10T10:00:00Z', parentReference: { driveId: 'b!FAKE-DRIVE-1', id: 'FAKE-PARENT' }, file: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } },
    { id: 'FAKE-ITEM-2', name: 'Archive', size: 0, webUrl: 'https://contoso-my.sharepoint.example/personal/test/Documents/Archive', lastModifiedDateTime: '2026-10-01T10:00:00Z', parentReference: { driveId: 'b!FAKE-DRIVE-1' }, folder: { childCount: 3 } },
  ],
};

export const driveItemText = {
  id: 'FAKE-ITEM-3', name: 'notes.md', size: 42, webUrl: 'https://contoso-my.sharepoint.example/personal/test/Documents/notes.md',
  file: { mimeType: 'text/markdown' }, parentReference: { driveId: 'b!FAKE-DRIVE-1' },
};

export const driveItemDocx = {
  id: 'FAKE-ITEM-1', name: 'Plan.docx', size: 20480, webUrl: 'https://contoso-my.sharepoint.example/personal/test/Documents/Plan.docx',
  file: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, parentReference: { driveId: 'b!FAKE-DRIVE-1' },
};

export const searchQuery = {
  value: [
    {
      searchTerms: ['roadmap'],
      hitsContainers: [
        {
          total: 2,
          moreResultsAvailable: false,
          hits: [
            {
              hitId: 'FAKE-HIT-1',
              rank: 1,
              summary: 'The <c0>roadmap</c0> for 2027…',
              resource: { '@odata.type': '#microsoft.graph.driveItem', id: 'FAKE-SP-ITEM-1', name: 'Roadmap 2027.pptx', size: 102400, webUrl: 'https://contoso.sharepoint.example/sites/product/Shared%20Documents/Roadmap%202027.pptx', lastModifiedDateTime: '2026-11-12T10:00:00Z', parentReference: { driveId: 'b!FAKE-SP-DRIVE', siteId: 'FAKE-SITE' }, file: { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' } },
            },
          ],
        },
      ],
    },
  ],
};

export const createdDraft = { id: 'AAMkFAKE-DRAFT-1', subject: 'Hello', webLink: 'https://outlook.office365.com/owa/?ItemID=AAMkFAKE-DRAFT-1&exvsurl=1' };
export const createdEvent = { id: 'AAMkFAKE-EVT-NEW', subject: 'Kickoff', webLink: 'https://outlook.office365.com/owa/?itemid=AAMkFAKE-EVT-NEW' };
export const postedChannelMessage = { id: '1700000000999', webUrl: 'https://teams.microsoft.com/l/message/19%3AFAKE-CHANNEL-1/1700000000999' };
export const sentChatMessage = { id: '1700000000888' };
export const uploadedItem = { id: 'FAKE-UPLOAD-1', name: 'summary.md', webUrl: 'https://contoso-my.sharepoint.example/personal/test/Documents/summary.md' };

export const graphError = (code: string, message: string) => ({ error: { code, message, innerError: { date: '2026-11-19T10:00:00', 'request-id': '00000000-0000-0000-0000-000000000000' } } });
