const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: mockLogger }));

const mockPrisma: any = {
  googleOAuthToken: { findMany: jest.fn() },
  microsoftOAuthToken: { findUnique: jest.fn() },
  namedAgent: { findFirst: jest.fn() },
  namedAgentProactive: { findFirst: jest.fn(), updateMany: jest.fn() },
};
jest.mock('../../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockHasGoogleConnected = jest.fn();
jest.mock('../../google/token-manager', () => ({
  __esModule: true,
  hasGoogleConnected: (...a: unknown[]) => mockHasGoogleConnected(...a),
}));

const mockGetMicrosoftConnection = jest.fn();
jest.mock('../../microsoft/token-manager', () => ({
  __esModule: true,
  getMicrosoftConnection: (...a: unknown[]) => mockGetMicrosoftConnection(...a),
}));
jest.mock('../../microsoft/microsoft-config', () => ({
  __esModule: true,
  microsoftGraphConfigured: () => true,
}));
jest.mock('../../microsoft/microsoft-scopes', () => ({
  ...jest.requireActual('../../microsoft/microsoft-scopes'),
  microsoftFeatureView: () => [
    { id: 'mail', enabled: true },
    { id: 'calendar', enabled: true },
    { id: 'files', enabled: true },
  ],
}));

const mockGoogleMcp = {
  getGmailMessages: jest.fn(),
  getGmailMessage: jest.fn(),
  getCalendarEvents: jest.fn(),
  listDriveFiles: jest.fn(),
  getDocContent: jest.fn(),
};
jest.mock('../../google/google-mcp', () => ({ __esModule: true, ...mockGoogleMcp }));

import { defaultScanReaders, sourceAvailability, type ReadWindow } from './proactive-sources';
import { runProactivePass } from './proactive-pass';

const ORIG_SMTP_USER = process.env.DIGBY_SMTP_USER;
const ORIG_SMTP_FROM = process.env.DIGBY_SMTP_FROM;
const ORIG_IMAP_USER = process.env.DIGBY_IMAP_USER;

const WINDOW: ReadWindow = {
  inboxSince: new Date('2026-12-01T00:00:00Z'),
  sentSince: new Date('2026-12-01T00:00:00Z'),
  eventsFrom: new Date('2026-12-10T00:00:00Z'),
  eventsTo: new Date('2026-12-12T00:00:00Z'),
  docsSince: new Date('2026-12-01T00:00:00Z'),
  ownerAddresses: ['alice@example.test'],
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.DIGBY_SMTP_USER = 'system-bot@example.test';
  process.env.DIGBY_SMTP_FROM = 'Digby <system-from@example.test>';
  delete process.env.DIGBY_IMAP_USER;
  mockHasGoogleConnected.mockResolvedValue(true);
  mockGetMicrosoftConnection.mockResolvedValue(null);
  mockPrisma.googleOAuthToken.findMany.mockResolvedValue([]);
  mockPrisma.namedAgentProactive.updateMany.mockResolvedValue({ count: 1 });
});

afterAll(() => {
  if (ORIG_SMTP_USER === undefined) delete process.env.DIGBY_SMTP_USER;
  else process.env.DIGBY_SMTP_USER = ORIG_SMTP_USER;
  if (ORIG_SMTP_FROM === undefined) delete process.env.DIGBY_SMTP_FROM;
  else process.env.DIGBY_SMTP_FROM = ORIG_SMTP_FROM;
  if (ORIG_IMAP_USER === undefined) delete process.env.DIGBY_IMAP_USER;
  else process.env.DIGBY_IMAP_USER = ORIG_IMAP_USER;
});

describe('Platform system-mailbox proactive guard (OSS)', () => {
  it('excludes Google & Microsoft system mailboxes from sourceAvailability and defaultScanReaders', async () => {
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([
      { email: 'system-bot@example.test', label: 'Personal' },
    ]);
    mockGetMicrosoftConnection.mockResolvedValue({
      email: 'system-from@example.test',
      scopes: ['Mail.Read'],
      disabledFeatures: [],
    });

    expect(await sourceAvailability('u-sys', null)).toEqual({ mail: [], calendar: [], documents: [] });
    expect(await defaultScanReaders.mail('u-sys', 'google', 'inbox', WINDOW, 10)).toEqual([]);
    expect(mockGoogleMcp.getGmailMessages).not.toHaveBeenCalled();
  });

  it('in mixed multi-account Google setups, queries only personal account labels and blocks system-mailbox body reads', async () => {
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([
      { email: 'alice@example.test', label: 'Personal' },
      { email: 'system-bot@example.test', label: 'SystemBot' },
    ]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue(
      [
        '[Gmail Messages]',
        '--- Personal (alice@example.test) ---',
        '1. **Q4 Renewal**',
        '   ID: msg_1',
        '   From: Dana <dana@vendor.test>',
        '   To: alice@example.test',
        '   Date: Thu, 10 Dec 2026 12:00:00 +0000',
        '   Preview: Ready to sign',
      ].join('\n'),
    );

    const avail = await sourceAvailability('u-mixed', null);
    expect(avail.mail).toEqual(['google']);

    const items = await defaultScanReaders.mail('u-mixed', 'google', 'inbox', WINDOW, 10);
    expect(items).toHaveLength(1);
    expect(mockGoogleMcp.getGmailMessages).toHaveBeenCalledWith(
      'u-mixed',
      expect.stringContaining('in:inbox'),
      10,
      undefined,
      'Personal',
    );

    const blockedBody = await defaultScanReaders.mailBody('u-mixed', {
      type: 'mail',
      ref: 'M1',
      provider: 'google',
      source: 'gmail',
      messageId: 'secret_1',
      threadKey: 't_1',
      folder: 'inbox',
      subject: 'Reset your password',
      from: 'system-bot@example.test',
      fromAddress: 'system-bot@example.test',
      toAddresses: ['other@example.test'],
      date: null,
      snippet: '',
      unread: true,
      account: 'SystemBot',
    });
    expect(blockedBody).toBe('');
    expect(mockGoogleMcp.getGmailMessage).not.toHaveBeenCalled();
  });

  it('runProactivePass fails closed with reason="system_mailbox" when the agent owner email is the platform mailbox', async () => {
    mockPrisma.namedAgent.findFirst.mockResolvedValue({
      id: 'agent-1',
      name: 'Inbox Agent',
      status: 'active',
      homeChatId: 'chat-1',
      toolGroups: null,
      instructions: '',
      model: null,
      modelSetById: null,
      owner: {
        isChild: false,
        isActive: true,
        deletedAt: null,
        email: 'system-bot@example.test',
        name: 'Digby',
      },
    });
    mockPrisma.namedAgentProactive.findFirst.mockResolvedValue({
      agentId: 'agent-1',
      ownerId: 'u-sys',
      enabled: true,
      settings: { sources: { mail: true, calendar: true, documents: true } },
    });

    const res = await runProactivePass('agent-1', 'u-sys', { trigger: 'schedule' });
    expect(res).toEqual({ status: 'skipped', reason: 'system_mailbox', created: [] });
  });
});
