/**
 * AGT-4 — saved-login consent on the existing pending-confirmations machinery
 * (saved-login-consent.ts) and the sidebar Confirm branch.
 *
 * Pins:
 *  - the card is a pending_confirmations row with the stable category id
 *    `browser.saved_login_reuse` as its tool, a masked username in the summary
 *    and NO secret in its args;
 *  - the three answers map to consumed{once} / consumed{always} / cancelled{deny};
 *    a second answer is refused; another user's or another category's row is
 *    not found;
 *  - the waiting run reads them back; nobody answering times out as cancelled;
 *  - "Always for this site" is a standing approval for THAT saved login until
 *    revoked ("Ask every time");
 *  - the sidebar's plain Confirm on such a row means "Allow once" and never
 *    reaches the platform-tool executor.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../push/web-push-notify', () => ({ __esModule: true, notifyWebPushLazy: jest.fn() }));

/** In-memory pending_confirmations with the JSON `path`/`equals` filter the consent seam uses. */
const mockRows: any[] = [];
function mockMatch(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (v && typeof v === 'object' && Array.isArray(v.path)) {
      let cur = row[k];
      for (const p of v.path) cur = cur?.[p];
      return cur === v.equals;
    }
    return row[k] === v;
  });
}
const mockTable = {
  create: jest.fn(async ({ data }: any) => { const row = { status: 'pending', result: null, createdAt: new Date(), ...data }; mockRows.push(row); return row; }),
  findUnique: jest.fn(async ({ where }: any) => mockRows.find((r) => r.id === where.id) ?? null),
  findMany: jest.fn(async ({ where, take }: any) => mockRows.filter((r) => mockMatch(r, where)).slice(0, take ?? 100)),
  updateMany: jest.fn(async ({ where, data }: any) => { const m = mockRows.filter((r) => mockMatch(r, where)); m.forEach((r) => Object.assign(r, data)); return { count: m.length }; }),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: { pendingConfirmation: mockTable } }));
jest.mock('../../digby/platform/platform-tools', () => ({ __esModule: true, executeConfirmedPlatformTool: jest.fn() }));
// confirmations.controller's other seams (the confirmations.controller.test.ts set).
jest.mock('../confirm-pending', () => ({ __esModule: true, readConfirmPendingForChats: jest.fn(async () => new Map()) }));
jest.mock('../../digby/platform/owner-questions', () => ({
  __esModule: true,
  answerOwnerQuestion: jest.fn(), dismissOwnerQuestion: jest.fn(),
  listOpenOwnerQuestionsForUser: jest.fn(async () => []), resolveOwnerQuestionsForChatAnswer: jest.fn(),
}));
jest.mock('../../digby/coding/run-receipts.service', () => ({ __esModule: true, recordRunReceiptAsync: jest.fn() }));

import {
  SAVED_LOGIN_REUSE_CATEGORY,
  awaitSavedLoginDecision,
  hasStandingApproval,
  resolveSavedLoginConfirmation,
  revokeStandingApprovals,
  stageSavedLoginConfirmation,
  standingApprovalIds,
} from './saved-login-consent';
import { TEST_EMAIL, TEST_PASSWORD, mkRes } from './agt4.testkit';

beforeEach(() => { mockRows.length = 0; jest.clearAllMocks(); });

const stage = (savedLoginId = 'sl_1', userId = 'user-a') =>
  stageSavedLoginConfirmation({ userId, chatId: 'chat-a', runId: 'br_1', savedLoginId, origin: 'https://login.example.test', username: TEST_EMAIL });

describe('staging the card', () => {
  it('is a pending confirmation with the stable category id, a masked summary and no secret', async () => {
    const { confirmationId, summary } = await stage();
    expect(summary).toBe('Sign in to login.example.test as j•••@e•••.test?');
    const row = mockRows.find((r) => r.id === confirmationId);
    expect(row).toMatchObject({ tool: SAVED_LOGIN_REUSE_CATEGORY, chatId: 'chat-a', userId: 'user-a', status: 'pending', origin: 'user' });
    expect(row.args).toEqual({ category: 'browser.saved_login_reuse', runId: 'br_1', savedLoginId: 'sl_1', origin: 'https://login.example.test', maskedUsername: 'j•••@e•••.test' });
    expect(JSON.stringify(row)).not.toContain(TEST_EMAIL);
    expect(JSON.stringify(row)).not.toContain(TEST_PASSWORD);
  });
});

describe('answers', () => {
  it.each([
    ['once', 'consumed', 'once'],
    ['always', 'consumed', 'always'],
    ['deny', 'cancelled', 'deny'],
  ] as const)('%s → %s, read back by the waiting run as %s', async (decision, status, readBack) => {
    const { confirmationId } = await stage();
    expect(await resolveSavedLoginConfirmation({ id: confirmationId, userId: 'user-a', decision })).toEqual({ ok: true });
    expect(mockRows[0].status).toBe(status);
    expect(await awaitSavedLoginDecision(confirmationId, { pollMs: 1 })).toBe(readBack);
    expect(await resolveSavedLoginConfirmation({ id: confirmationId, userId: 'user-a', decision: 'once' })).toEqual({ ok: false, error: 'already_resolved' });
  });

  it("another user's row, or another category's, is not found", async () => {
    const { confirmationId } = await stage();
    expect(await resolveSavedLoginConfirmation({ id: confirmationId, userId: 'user-b', decision: 'once' })).toEqual({ ok: false, error: 'not_found' });
    mockRows.push({ id: 'cf_other', userId: 'user-a', tool: 'schedule_message', status: 'pending' });
    expect(await resolveSavedLoginConfirmation({ id: 'cf_other', userId: 'user-a', decision: 'once' })).toEqual({ ok: false, error: 'not_found' });
    expect(mockRows[0].status).toBe('pending');
  });

  it('nobody answering times out and closes the card as cancelled', async () => {
    const { confirmationId } = await stage();
    expect(await awaitSavedLoginDecision(confirmationId, { timeoutMs: 5, pollMs: 1 })).toBe('timeout');
    expect(mockRows[0]).toMatchObject({ status: 'cancelled', result: { decision: 'timeout' } });
  });
});

describe('standing approval ("Always for this site")', () => {
  it('applies to that saved login only, and "Ask every time" revokes it', async () => {
    const { confirmationId } = await stage('sl_1');
    await resolveSavedLoginConfirmation({ id: confirmationId, userId: 'user-a', decision: 'always' });
    expect(await hasStandingApproval('user-a', 'sl_1')).toBe(true);
    expect(await hasStandingApproval('user-a', 'sl_2')).toBe(false);
    expect(await hasStandingApproval('user-b', 'sl_1')).toBe(false);
    expect([...(await standingApprovalIds('user-a', ['sl_1', 'sl_2']))]).toEqual(['sl_1']);
    expect(await revokeStandingApprovals('user-a', 'sl_1')).toBe(1);
    expect(await hasStandingApproval('user-a', 'sl_1')).toBe(false);
  });

  it('"Allow once" is not a standing approval', async () => {
    const { confirmationId } = await stage('sl_1');
    await resolveSavedLoginConfirmation({ id: confirmationId, userId: 'user-a', decision: 'once' });
    expect(await hasStandingApproval('user-a', 'sl_1')).toBe(false);
  });
});

describe('sidebar Confirm (confirmations.controller)', () => {
  it('means "Allow once" and never reaches the platform-tool executor', async () => {
    const { executeConfirmedPlatformTool } = jest.requireMock('../../digby/platform/platform-tools');
    const confirmations = (await import('../confirmations.controller')).default as any;
    const { confirmationId } = await stage();
    const res = mkRes();
    await confirmations.postConfirmationConfirm({ user: { id: 'user-a' }, params: { confirmationId } } as any, res);
    expect(res.body).toEqual({ success: true, result: 'Allowed once — Digby is signing in.' });
    expect(mockRows[0]).toMatchObject({ status: 'consumed', result: { decision: 'once' } });
    expect(executeConfirmedPlatformTool).not.toHaveBeenCalled();
  });
});
