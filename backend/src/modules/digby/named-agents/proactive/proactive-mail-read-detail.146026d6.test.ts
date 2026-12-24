/**
 * Replay pin — tickets e68d9710 (google:mail_sent) / 146026d6 (google:mail_inbox):
 * `proactive: read failed (google:mail_inbox): gmail list`.
 *
 * The mail reader discarded the connector answer that tripped `looksLikeFailure`
 * — the guard logged only "gmail list" for seven consecutive passes and the
 * emitting cause was unrecoverable from the rows. The ReadFailed message now
 * carries a bounded, single-line excerpt of that answer (after the verbatim
 * "gmail list" prefix, so the log-signal fingerprint and the acceptance
 * messagePattern keep matching).
 */

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: mockLogger }));

const mockPrisma: any = {
  googleOAuthToken: { findMany: jest.fn() },
  microsoftOAuthToken: { findUnique: jest.fn() },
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
jest.mock('../../microsoft/microsoft-config', () => ({ __esModule: true, microsoftGraphConfigured: () => false }));

const mockGoogleMcp = {
  getGmailMessages: jest.fn(),
};
jest.mock('../../google/google-mcp', () => ({ __esModule: true, ...mockGoogleMcp }));

import { defaultScanReaders, gatherScanItems, gmailFailureDetail, type ReadWindow } from './proactive-sources';

const ORIG_SMTP_USER = process.env.DIGBY_SMTP_USER;
const ORIG_SMTP_FROM = process.env.DIGBY_SMTP_FROM;
const ORIG_IMAP_USER = process.env.DIGBY_IMAP_USER;

const WINDOW: ReadWindow = {
  inboxSince: new Date('2026-12-22T00:00:00Z'),
  sentSince: new Date('2026-12-01T00:00:00Z'),
  eventsFrom: new Date('2026-12-22T00:00:00Z'),
  eventsTo: new Date('2026-12-24T00:00:00Z'),
  docsSince: new Date('2026-12-01T00:00:00Z'),
  ownerAddresses: ['paul@example.test'],
};

const warns = () => mockLogger.warn.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  jest.clearAllMocks();
  process.env.DIGBY_SMTP_USER = 'system-bot@example.test';
  delete process.env.DIGBY_SMTP_FROM;
  delete process.env.DIGBY_IMAP_USER;
  mockHasGoogleConnected.mockResolvedValue(true);
  mockGetMicrosoftConnection.mockResolvedValue(null);
});

afterAll(() => {
  if (ORIG_SMTP_USER === undefined) delete process.env.DIGBY_SMTP_USER;
  else process.env.DIGBY_SMTP_USER = ORIG_SMTP_USER;
  if (ORIG_SMTP_FROM === undefined) delete process.env.DIGBY_SMTP_FROM;
  else process.env.DIGBY_SMTP_FROM = ORIG_SMTP_FROM;
  if (ORIG_IMAP_USER === undefined) delete process.env.DIGBY_IMAP_USER;
  else process.env.DIGBY_IMAP_USER = ORIG_IMAP_USER;
});

describe('e68d9710 / 146026d6 — the mail reader no longer discards the failure answer', () => {
  it('gmailFailureDetail: collapses to one line, bounds the length, names an empty answer', () => {
    expect(gmailFailureDetail(' line one\n  line two ')).toBe('line one line two');
    expect(gmailFailureDetail('')).toBe('(empty answer)');
    expect(gmailFailureDetail('x'.repeat(500), 20)).toBe(`${'x'.repeat(20)}…`);
  });

  it('plain fan-out branch: ReadFailed carries the answer snippet after the verbatim "gmail list" prefix', async () => {
    // Non-system rows only → no allowedLabels filter → the plain fan-out branch.
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([{ email: 'paul@example.test', label: 'Personal' }]);
    const answer = 'Google MCP gmail_list_messages failed: 429 quota exceeded\n(retry later)';
    mockGoogleMcp.getGmailMessages.mockResolvedValue(answer);

    await expect(defaultScanReaders.mail('u1', 'google', 'inbox', WINDOW, 36)).rejects.toThrow(/^gmail list: Google MCP gmail_list_messages failed: 429 quota exceeded \(retry later\)$/);
  });

  it('allowedLabels branch: the failing label names the account AND the answer snippet', async () => {
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([
      { email: 'paul@example.test', label: 'Personal' },
      { email: 'system-bot@example.test', label: 'SystemBot' },
    ]);
    // getGmailMessages(label) answering the unknown-label sentence (no success token).
    mockGoogleMcp.getGmailMessages.mockResolvedValue('No connected Google account matches "Personal" — this search was NOT run.');

    await expect(defaultScanReaders.mail('u1', 'google', 'sent', WINDOW, 12)).rejects.toThrow(
      /^gmail list: Personal: No connected Google account matches "Personal" — this search was NOT run\.$/,
    );
    expect(mockGoogleMcp.getGmailMessages).toHaveBeenCalledTimes(1);
    expect(mockGoogleMcp.getGmailMessages).toHaveBeenCalledWith('u1', expect.stringContaining('in:sent'), 12, undefined, 'Personal');
  });

  it('the gather guard logs the snippet on the SAME warn line, keeping the old fingerprint prefix', async () => {
    mockPrisma.googleOAuthToken.findMany.mockResolvedValue([{ email: 'paul@example.test', label: 'Personal' }]);
    mockGoogleMcp.getGmailMessages.mockResolvedValue('Google MCP gmail_list_messages timed out');

    const out = await gatherScanItems('u1', { providers: { mail: ['google'], calendar: [], documents: [] }, window: WINDOW });
    expect(out.errors).toEqual(['google:mail_inbox', 'google:mail_sent']);
    const lines = warns().filter((t) => t.includes('proactive: read failed (google:mail'));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toMatch(/^proactive: read failed \(google:mail_(inbox|sent)\): gmail list: Google MCP gmail_list_messages timed out$/);
    }
    // The old fingerprint text remains a substring of the new line.
    expect(lines.every((l) => l.includes('proactive: read failed (google:mail_'))).toBe(true);
  });
});
