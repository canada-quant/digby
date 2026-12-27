/**
 * CHAT-14 — approvals in a shared conversation always go to the OWNER; a
 * participant can never approve an owner-scoped action.
 *
 * The run a participant starts executes AS THE OWNER, so whatever it stages
 * (a SUP-1 rule card, a built-in confirmation) lands in the OWNER's queue
 * (pending_confirmations.userId = the run user). What must never happen is
 * the participant confirming it. Three fences, each pinned here:
 *
 *  1. the run carries NO user-turn anchor (chat-agent.service:
 *     `if (sharedParticipantTurn) userTurnAt = undefined;`) — so the in-chat
 *     re-call path (consumePendingConfirmation / consumeRuleConfirmation)
 *     refuses with 'no_user_turn', even when the participant types "yes";
 *  2. the REST confirm / cancel and the ask_user answer routes are owner-only
 *     (a participant's id never matches the row / the chat owner → 404);
 *  3. a participant's message never answers the owner's parked card
 *     (message-as-answer is skipped for participant sends) and never preempts
 *     the owner's machine run.
 *
 * Plus the memory fences and the billing stamp, pinned at their seams.
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockPrisma: any = {
  pendingConfirmation: { findUnique: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })) },
  crossModelChat: { findFirst: jest.fn(), findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../coding/question-registry', () => ({ questionSession: jest.fn(() => 'chat-1'), resolveAnswer: jest.fn(() => true) }));
jest.mock('../confirm-pending', () => ({ readConfirmPendingForChats: jest.fn(async () => new Map()) }));
jest.mock('../coding/session-run-lock', () => ({ getQuestionPendingSession: jest.fn(), publishQuestionResolution: jest.fn() }));
jest.mock('../platform/owner-questions', () => ({
  listOpenOwnerQuestionsForUser: jest.fn(async () => []), answerOwnerQuestion: jest.fn(), dismissOwnerQuestion: jest.fn(), resolveOwnerQuestionsForChatAnswer: jest.fn(),
}));
const mockExecConfirmed: jest.Mock = jest.fn(async () => 'done');
jest.mock('../platform/platform-tools', () => ({ executeConfirmedPlatformTool: (...a: any[]) => mockExecConfirmed(...a) }));
jest.mock('../coding/coding-integrations', () => ({ executeIntegrationTool: jest.fn(async () => 'sent') }));
jest.mock('../coding/run-receipts.service', () => ({ recordRunReceiptAsync: jest.fn() }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { consumePendingConfirmation } from '../platform/pending-confirmations';
import { consumeRuleConfirmation } from '../action-rules/action-gate';
import controller from '../confirmations.controller';

const OWNER = 'olivia';
const ANA = 'ana';
const staged = (over: any = {}) => ({
  id: 'cf_1', userId: OWNER, chatId: 'chat-1', tool: 'gmail_send_email', args: { to: 'boss@acme.com' }, summary: 'Send email', status: 'pending',
  createdAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 3_600_000), resolvedAt: null, result: null, origin: 'machine', ...over,
});
const mkRes = (): any => {
  const res: any = { statusCode: 200, body: undefined as any };
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn((b: any) => { res.body = b; return res; });
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.pendingConfirmation.findUnique.mockResolvedValue(staged());
});

describe('fence 1 — a participant turn carries no user-turn anchor', () => {
  it('an owner-staged confirmation cannot be consumed from an unanchored (participant) run', async () => {
    const r = await consumePendingConfirmation({ confirmationId: 'cf_1', sessionId: 'chat-1', tool: 'gmail_send_email', userTurnAt: undefined });
    expect(r).toEqual({ ok: false, reason: 'no_user_turn' });
    expect(mockPrisma.pendingConfirmation.updateMany).not.toHaveBeenCalled();
  });

  it('the SUP-1 rule card re-call refuses and points at the owner\'s card', async () => {
    const r = await consumeRuleConfirmation({ userId: OWNER, sessionId: 'chat-1' }, 'gmail_send_email', 'cf_1');
    expect(r.ok).toBe(false);
    expect((r as any).message).toContain('cannot confirm');
  });

  it('the same row IS consumable from the owner\'s own later turn (the anchor is the only difference)', async () => {
    const r = await consumePendingConfirmation({ confirmationId: 'cf_1', sessionId: 'chat-1', tool: 'gmail_send_email', userTurnAt: new Date() });
    expect(r.ok).toBe(true);
  });

  it('the run seam drops the anchor for a participant turn (pinned at its source)', () => {
    const src = readFileSync(join(__dirname, '..', 'chat-agent', 'chat-agent.service.ts'), 'utf8');
    expect(src).toContain('if (sharedParticipantTurn) userTurnAt = undefined;');
    // …and the participant's run is the owner's: started with userId = the owner, authorUserId = the participant.
    // SEC-10 (2026-11-20): streamQuery moved (a pure move) to digby-controller.stream-query.ts.
    const ctrl = readFileSync(join(__dirname, '..', 'digby-controller.stream-query.ts'), 'utf8');
    expect(ctrl).toContain('userId: runUserId,');
    expect(ctrl).toContain("...(participantSend && userId ? { authorUserId: userId } : {}),");
  });
});

describe('fence 2 — the approval routes are owner-only', () => {
  it('a participant\'s Confirm / Cancel on the owner\'s card is 404 and executes nothing', async () => {
    for (const handler of [controller.postConfirmationConfirm, controller.postConfirmationCancel]) {
      const res = mkRes();
      await handler.call(controller, { user: { id: ANA }, params: { confirmationId: 'cf_1' } } as any, res);
      expect(res.statusCode).toBe(404);
    }
    expect(mockExecConfirmed).not.toHaveBeenCalled();
    expect(mockPrisma.pendingConfirmation.updateMany).not.toHaveBeenCalled();
  });

  it('a participant cannot answer the owner\'s ask_user card through the question route', async () => {
    mockPrisma.crossModelChat.findFirst.mockImplementation(async ({ where }: any) => (where.userId === OWNER ? { id: 'chat-1' } : null));
    const res = mkRes();
    await controller.postChatQuestion({ user: { id: ANA }, params: { chatId: 'chat-1', questionId: 'q1' }, body: { answer: 'yes, send it' } } as any, res);
    expect(res.statusCode).toBe(404);
    const ok = mkRes();
    await controller.postChatQuestion({ user: { id: OWNER }, params: { chatId: 'chat-1', questionId: 'q1' }, body: { answer: 'yes' } } as any, ok);
    expect(ok.body).toEqual({ success: true });
  });
});

describe('fence 3 — a participant\'s message is never the owner\'s decision (pinned at the send seam)', () => {
  // SEC-10 (2026-11-20): streamQuery moved (a pure move) to digby-controller.stream-query.ts.
  const ctrl = readFileSync(join(__dirname, '..', 'digby-controller.stream-query.ts'), 'utf8');
  it('skips message-as-answer and machine-run preemption for a participant send', () => {
    // Builds parkedAnswerText (with any grounded attachment context note) before
    // resolving — the resolve call stays INSIDE the owner-only `!participantSend` guard.
    expect(ctrl).toMatch(/if \(chatId && userId && !participantSend\) \{\s*let parkedAnswerText = message;[\s\S]*?resolveParkedQuestionWithOwnerText\(\{ chatId, userId, text: parkedAnswerText \}\)/);
    expect(ctrl).toMatch(/if \(chatId && userId && !participantSend\) \{\s*const p = await preemptMachineRunForUserMessage/);
  });
  it('never pre-fetches the owner\'s connected-app data for a participant send', () => {
    expect(ctrl).toContain('const { additionalContext: integrationContext, imessagePairedAgentId } = participantSend');
  });
});

describe('memory and billing fences at the run seam (source pins)', () => {
  const src = readFileSync(join(__dirname, '..', 'chat-agent', 'chat-agent.service.ts'), 'utf8');
  it('a participant turn writes nothing to the owner\'s memory', () => {
    expect(src).toMatch(/\} else if \(sharedParticipantTurn\) \{[\s\S]{0,400}memory\/learning extraction skipped/);
  });
  it('a participant turn carries the shared-safe policy into every loop and bills to the participant', () => {
    expect(src).toContain('...(sharedParticipantTurn && sharedTurn?.toolPolicy ? { sharedToolPolicy: sharedTurn.toolPolicy } : {}),');
    expect(src).toContain('if (sharedParticipantTurn && sharedTurn?.authorId) turnSpendStamp = { ...chatMetricStamp, billUserId: sharedTurn.authorId };');
  });
});
