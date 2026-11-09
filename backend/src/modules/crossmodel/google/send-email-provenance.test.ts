/**
 * send-email provenance stamp — ticket ba5cee97.
 *
 * OWNER REPORT (in-chat feedback, 2026-11-08): "i clicked send and then it said
 * sent then when i went to a new chat and back here it doesn't show sent
 * anymore… also another duplicate chat spawned or it sent the message again in
 * a new session???"
 *
 * ROOT CAUSE (two independent defects, one report):
 *   1. The "Email sent!" state lived ONLY in `PlainEmailCard`'s useState
 *      (code-transcript.tsx) and this route persisted NOTHING, so every remount
 *      re-parsed the [SEND_EMAIL] draft out of the stored message and rendered
 *      "ready to send" again — with a live Send button over an email that had
 *      already gone out.
 *   2. There was no in-flight latch on the home composer, so a second click in
 *      the create window spawned a second chat from the same text.
 *
 * THIS FILE pins (1)'s server half: the send stamps `metadata.emailSent` on the
 * drafting row, ONLY when the row is genuinely that caller's row in that chat,
 * and never converts a delivered email into an error.
 *
 * Boundaries mocked per .digby/notes/learnings.md (config/database and
 * config/redis pull config/env, which exits the process at import).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  googleOAuthToken: { findFirst: jest.fn() },
  crossModelMessage: { findUnique: jest.fn(), update: jest.fn() },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), setEx: jest.fn(), del: jest.fn() },
}));

jest.mock('./crypto', () => ({ encrypt: jest.fn(), decrypt: jest.fn() }));
jest.mock('./google-mcp', () => ({ sendGmailEmail: jest.fn() }));
jest.mock('../langgraph/integration-status-cache', () => ({
  invalidateIntegrationStatusCache: jest.fn(async () => undefined),
}));

import { sendGmailEmail } from './google-mcp';
import controller from './google-oauth.controller';

const mockSend = sendGmailEmail as jest.Mock;

const mockRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const CHAT = '0c5c605d-353d-4247-a05a-73d52285d038';
const MSG = '76cf6def-1111-4111-8111-111111111111';
const CALLER = 'u1';

const req = (body: Record<string, unknown>) => ({ user: { id: CALLER }, body } as any);

const DRAFT = {
  to: 'example-user@example.com',
  subject: 'Birthday Dinner Reservation — Friday, December 4th (Party of 10)',
  body: 'Hi, I would like to reserve a table…',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockSend.mockResolvedValue({ success: true, messageId: 'gmail-1' });
  mockPrisma.crossModelMessage.update.mockResolvedValue({});
});

describe('sendEmail — durable provenance stamp (ticket ba5cee97)', () => {
  it('stamps metadata.emailSent on the drafting row when the caller owns it', async () => {
    mockPrisma.crossModelMessage.findUnique.mockResolvedValue({
      id: MSG, chatId: CHAT, metadata: { check: { state: 'checked' } },
      chat: { userId: CALLER },
    });
    const res = mockRes();
    await controller.sendEmail(req({ ...DRAFT, chatId: CHAT, messageId: MSG }), res, jest.fn());

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockPrisma.crossModelMessage.update).toHaveBeenCalledTimes(1);
    const arg = mockPrisma.crossModelMessage.update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: MSG });
    // Existing metadata is MERGED, never replaced — the row also carries the
    // depth/check/follow-up state the transcript renders.
    expect(arg.data.metadata.check).toEqual({ state: 'checked' });
    expect(arg.data.metadata.emailSent.to).toBe('example-user@example.com');
    expect(arg.data.metadata.emailSent.gmailMessageId).toBe('gmail-1');
    expect(typeof arg.data.metadata.emailSent.at).toBe('string');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('sends and stamps NOTHING when no provenance is supplied (legacy callers)', async () => {
    const res = mockRes();
    await controller.sendEmail(req(DRAFT), res, jest.fn());
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockPrisma.crossModelMessage.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.crossModelMessage.update).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('refuses to stamp ANOTHER user’s row — the email still sends, silently unstamped', async () => {
    mockPrisma.crossModelMessage.findUnique.mockResolvedValue({
      id: MSG, chatId: CHAT, metadata: null, chat: { userId: 'someone-else' },
    });
    const res = mockRes();
    await controller.sendEmail(req({ ...DRAFT, chatId: CHAT, messageId: MSG }), res, jest.fn());

    expect(mockPrisma.crossModelMessage.update).not.toHaveBeenCalled();
    // The mail already left — a provenance refusal must never read as a send
    // failure (the user would retry and send it twice).
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(res.status).not.toHaveBeenCalled();
  });

  it('refuses a row that belongs to a DIFFERENT chat of the same user', async () => {
    mockPrisma.crossModelMessage.findUnique.mockResolvedValue({
      id: MSG, chatId: 'some-other-chat', metadata: null, chat: { userId: CALLER },
    });
    const res = mockRes();
    await controller.sendEmail(req({ ...DRAFT, chatId: CHAT, messageId: MSG }), res, jest.fn());
    expect(mockPrisma.crossModelMessage.update).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('a stamp failure never turns a delivered email into an error (no double-send)', async () => {
    mockPrisma.crossModelMessage.findUnique.mockResolvedValue({
      id: MSG, chatId: CHAT, metadata: null, chat: { userId: CALLER },
    });
    mockPrisma.crossModelMessage.update.mockRejectedValue(new Error('db hiccup'));
    const res = mockRes();
    await controller.sendEmail(req({ ...DRAFT, chatId: CHAT, messageId: MSG }), res, jest.fn());

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, messageId: 'gmail-1' }));
    expect(res.status).not.toHaveBeenCalled();
  });

  it('an already-stamped row keeps its first stamp shape (re-send merges, never throws)', async () => {
    mockPrisma.crossModelMessage.findUnique.mockResolvedValue({
      id: MSG, chatId: CHAT,
      metadata: { emailSent: { at: '2026-11-08T07:10:16.000Z', to: 'old@example.com' }, chips: ['x'] },
      chat: { userId: CALLER },
    });
    const res = mockRes();
    await controller.sendEmail(req({ ...DRAFT, chatId: CHAT, messageId: MSG }), res, jest.fn());
    const meta = mockPrisma.crossModelMessage.update.mock.calls[0][0].data.metadata;
    expect(meta.chips).toEqual(['x']);
    expect(meta.emailSent.to).toBe('example-user@example.com');
  });

  it('a non-uuid messageId is ignored without a DB round trip', async () => {
    const res = mockRes();
    await controller.sendEmail(req({ ...DRAFT, chatId: CHAT, messageId: 'a-1759900000000' }), res, jest.fn());
    expect(mockPrisma.crossModelMessage.findUnique).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('a FAILED send stamps nothing and still returns 502', async () => {
    mockSend.mockResolvedValue({ success: false, error: 'no write scope' });
    const res = mockRes();
    await controller.sendEmail(req({ ...DRAFT, chatId: CHAT, messageId: MSG }), res, jest.fn());
    expect(mockPrisma.crossModelMessage.update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(502);
  });
});