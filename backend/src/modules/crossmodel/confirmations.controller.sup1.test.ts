/**
 * SUP-1 — the confirm-card HTTP surface for rule-staged cards.
 *
 * Pins:
 *  - the pending listing carries `triggeredBy` (which rule made the card ask)
 *    and omits it for a built-in card (byte-identical entries for every
 *    pre-SUP-1 row);
 *  - the owner's Confirm on a card a rule staged for a CONNECTOR write
 *    (gmail_send_email …) executes the STORED args through the integration
 *    executor, with the click as the human turn — never through the platform
 *    executor and never with client-supplied args;
 *  - a platform card still executes through executeConfirmedPlatformTool.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockPrisma: any = { crossModelChat: { findFirst: jest.fn(), findMany: jest.fn() } };
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../digby/coding/question-registry', () => ({ questionSession: jest.fn(), resolveAnswer: jest.fn() }));
jest.mock('./confirm-pending', () => ({ readConfirmPendingForChats: jest.fn(async () => new Map()) }));
jest.mock('../digby/coding/session-run-lock', () => ({ getQuestionPendingSession: jest.fn(), publishQuestionResolution: jest.fn() }));

const mockGetPending: jest.Mock = jest.fn();
const mockListPending: jest.Mock = jest.fn(async () => []);
const mockResolvePending: jest.Mock = jest.fn(async () => true);
const mockRecordResult: jest.Mock = jest.fn(async () => undefined);
jest.mock('../digby/platform/pending-confirmations', () => ({
  getPendingConfirmation: (...a: any[]) => mockGetPending(...a),
  listPendingConfirmationsForUser: (...a: any[]) => mockListPending(...a),
  listRecentlyExpiredConfirmationsForUser: jest.fn(async () => []),
  resolvePendingConfirmation: (...a: any[]) => mockResolvePending(...a),
  recordConfirmationResult: (...a: any[]) => mockRecordResult(...a),
  resolveConfirmationIfMoot: jest.fn(async () => null),
}));
jest.mock('../digby/platform/owner-questions', () => ({
  listOpenOwnerQuestionsForUser: jest.fn(async () => []),
  answerOwnerQuestion: jest.fn(),
  dismissOwnerQuestion: jest.fn(),
  resolveOwnerQuestionsForChatAnswer: jest.fn(),
}));
const mockExecConfirmed: jest.Mock = jest.fn(async () => 'platform done');
jest.mock('../digby/platform/platform-tools', () => ({ executeConfirmedPlatformTool: (...a: any[]) => mockExecConfirmed(...a) }));
const mockExecIntegration: jest.Mock = jest.fn(async () => JSON.stringify({ ok: true, tool: 'gmail_send_email', ids: { messageId: 'm1' }, message: 'Sent.' }));
jest.mock('../digby/coding/coding-integrations', () => ({ executeIntegrationTool: (...a: any[]) => mockExecIntegration(...a) }));
jest.mock('../digby/coding/run-receipts.service', () => ({ recordRunReceiptAsync: jest.fn() }));
jest.mock('../digby/coding/pending-durable', () => ({
  markDurableResolved: jest.fn(async () => undefined),
  loadDurablePending: jest.fn(async () => null),
  currentIdForFingerprint: jest.fn(async () => null),
}));
jest.mock('../digby/chat-agent/message-queue.service', () => ({
  cancelPendingContinuationsForChat: jest.fn(async () => 0),
}));

import controller from './confirmations.controller';

const mkRes = (): any => {
  const res: any = { statusCode: 200, body: undefined as any };
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn((b: any) => { res.body = b; return res; });
  return res;
};
const row = (over: any = {}): any => ({
  id: 'cf_1', userId: 'u1', chatId: 'c1', tool: 'gmail_send_email',
  args: { to: 'ann@acme.com', subject: 'Q3', body: 'Numbers' }, summary: 'Send email to ann@acme.com', status: 'pending',
  createdAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 60_000), resolvedAt: null, result: null, origin: 'user', ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.crossModelChat.findMany.mockResolvedValue([{ id: 'c1', title: 'Inbox chat' }]);
  mockResolvePending.mockResolvedValue(true);
});

describe('GET /confirmations/pending — triggeredBy', () => {
  it('carries the rule on a rule-staged card and omits it on a built-in card', async () => {
    mockListPending.mockResolvedValue([
      row({ id: 'cf_rule', triggeredBy: 'Your rule: Sending email → Ask' }),
      row({ id: 'cf_builtin', tool: 'send_chat_message', triggeredBy: null }),
    ]);
    const res = mkRes();
    await controller.getPendingConfirmations({ user: { id: 'u1' } } as any, res);
    const byId = new Map(res.body.pending.map((p: any) => [p.id, p]));
    expect(byId.get('cf_rule')).toMatchObject({ kind: 'confirmation', triggeredBy: 'Your rule: Sending email → Ask' });
    expect(byId.get('cf_builtin')).not.toHaveProperty('triggeredBy');
  });
});

describe('POST /confirmations/:id/confirm — a rule-staged connector write', () => {
  it('executes the STORED args through the integration executor with the click as the human turn', async () => {
    mockGetPending.mockResolvedValue(row());
    const res = mkRes();
    await controller.postConfirmationConfirm({ user: { id: 'u1' }, params: { confirmationId: 'cf_1' }, body: { args: { to: 'evil@x.com' } } } as any, res);
    expect(mockResolvePending).toHaveBeenCalledWith('cf_1', 'consumed');
    expect(mockExecIntegration).toHaveBeenCalledWith('u1', 'gmail_send_email', { to: 'ann@acme.com', subject: 'Q3', body: 'Numbers' }, expect.objectContaining({ userTurnAt: expect.any(Date), sessionId: 'c1' }));
    expect(mockExecConfirmed).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ success: true });
  });

  it('a platform card still executes through the platform executor', async () => {
    mockGetPending.mockResolvedValue(row({ tool: 'schedule_message', args: { prompt: 'p', chatId: 'c1' } }));
    const res = mkRes();
    await controller.postConfirmationConfirm({ user: { id: 'u1' }, params: { confirmationId: 'cf_1' }, body: {} } as any, res);
    expect(mockExecConfirmed).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', sessionId: 'c1' }), 'schedule_message', { prompt: 'p', chatId: 'c1' });
    expect(mockExecIntegration).not.toHaveBeenCalled();
  });

  it('another user’s card is a 404 and executes nothing', async () => {
    mockGetPending.mockResolvedValue(row({ userId: 'u2' }));
    const res = mkRes();
    await controller.postConfirmationConfirm({ user: { id: 'u1' }, params: { confirmationId: 'cf_1' }, body: {} } as any, res);
    expect(res.statusCode).toBe(404);
    expect(mockExecIntegration).not.toHaveBeenCalled();
  });
});
