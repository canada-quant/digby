/**
 * Reviewer r11 (round 4 at fd4fbfbc5b) MEDIUM: `hydrateFindingSource` must never
 * read a Gmail message singly when its Google account cannot be determined — the
 * read would otherwise guess across every connected account (the same isolation
 * proactive-sources `mailBody` applies to its batch bodies).
 */
const gmailMocks = {
  getGmailMessage: jest.fn(),
  getGmailMessages: jest.fn(),
  listGoogleAccountKeys: jest.fn(async () => ['work@example.com']),
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../google/google-mcp', () => gmailMocks);

import { hydrateFindingSource } from './finding-chat.service';

const USER = 'user-1';
const finding = (sourceMeta: Record<string, unknown>): any => ({
  id: 'f-1',
  kind: 'email_action',
  source: 'gmail',
  title: 'Invoice due',
  summary: 'An invoice is due',
  action: { type: 'read_email', sourceMeta },
});

describe('reviewer r11 MEDIUM: hydrateFindingSource never reads an account-less Gmail message', () => {
  beforeEach(() => {
    gmailMocks.getGmailMessage.mockReset().mockResolvedValue('[Gmail Message]\nBody of the mail');
    gmailMocks.getGmailMessages.mockReset().mockResolvedValue('No messages found.');
  });

  it('an item whose meta carries a messageId but NO account skips getGmailMessage', async () => {
    const out = await hydrateFindingSource(USER, finding({ messageId: 'm-1', subject: 'Invoice due' }));
    expect(gmailMocks.getGmailMessage).not.toHaveBeenCalled();
    expect(out).toBeNull();
  });

  it('an item whose meta names an account hydrates normally', async () => {
    const out = await hydrateFindingSource(USER, finding({ messageId: 'm-1', account: 'work@example.com' }));
    expect(gmailMocks.getGmailMessage).toHaveBeenCalledTimes(1);
    expect(gmailMocks.getGmailMessage).toHaveBeenCalledWith(USER, 'm-1', 'work@example.com');
    expect(out).toMatchObject({ source: 'gmail', messageId: 'm-1' });
    expect(out?.excerpt).toContain('Body of the mail');
  });

  it('a fallback list hit with NO account is not read singly', async () => {
    // parseGmailList only yields an account for a line that names one; a bare id yields none.
    gmailMocks.getGmailMessages.mockResolvedValue('[Gmail Messages]\n- Invoice due | id: m-2\n');
    const out = await hydrateFindingSource(USER, finding({}));
    expect(gmailMocks.getGmailMessages).toHaveBeenCalled();
    expect(gmailMocks.getGmailMessage).not.toHaveBeenCalled();
    expect(out).toBeNull();
  });
});
