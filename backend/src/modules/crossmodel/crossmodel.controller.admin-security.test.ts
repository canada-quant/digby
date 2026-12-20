/**
 * Admin account security-control ENDPOINTS (goal 6c5459d9, todo 9ce0c73a).
 *
 * The service tests (account-security.service.test.ts) pin the MECHANISM; these
 * pin the API BOUNDARY, which is a separate risk:
 *
 *  - a bare Express handler must not depend on `this` (incident 9ea25082 — the
 *    controller's own structural guard covers `this.`, this covers that the
 *    handlers actually RUN when invoked as bare callbacks, which is how the
 *    router invokes them);
 *  - authorization is per-handler in this codebase (`isAdminViewer`), NOT route
 *    middleware — so "a non-admin gets 403" must be asserted per endpoint or a
 *    refactor can silently drop the gate;
 *  - the outcome→HTTP mapping is the difference between an operator seeing "you
 *    cannot deactivate the last admin" and a generic 500;
 *  - the password reset must reject a too-short password BEFORE hashing, and its
 *    response must never carry a password or a token.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));

const mockFindUnique = jest.fn();
const mockUpdate = jest.fn();
const mockFindMany: jest.Mock = jest.fn(async () => [{ id: 'u-other-admin' }]);
jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: (...a: any[]) => mockFindUnique(...a),
      update: (...a: any[]) => mockUpdate(...a),
      findMany: (...a: any[]) => mockFindMany(...a),
    },
    membership: { findFirst: jest.fn(async () => null) },
  },
}));

jest.mock('./crossmodel.service', () => ({ __esModule: true, default: {} }));
jest.mock('./model-endpoints/model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null) }));
jest.mock('../digby/platform/platform.service', () => ({ __esModule: true }));
jest.mock('./context.service', () => ({ __esModule: true, default: {} }));
jest.mock('./integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(), combineAttachments: jest.fn(() => null) }));
jest.mock('./feedback/feedback.service', () => ({ __esModule: true, FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('./langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('./integrations/qwen-kid.integration', () => ({ streamKidResponse: jest.fn(), generateKidStatus: jest.fn() }));
jest.mock('./mcp-search', () => ({ searchWithBrightData: jest.fn() }));
jest.mock('./browser-agent', () => ({ runBrowserAgentSession: jest.fn() }));
jest.mock('../digby/chat-agent/chat-gate', () => ({
  decideChatGate: jest.fn(), mapAttachmentForAgent: jest.fn(),
  chatWriteAccessGranted: jest.fn(), chatReadAccessGranted: jest.fn(), streamAccessDeniedError: jest.fn(),
}));
jest.mock('./integration-context', () => ({
  buildIntegrationContext: jest.fn(async () => ({ additionalContext: undefined, imessagePairedAgentId: null })),
  buildIntegrationContextBounded: jest.fn(async (build: any) => build()),
}));
jest.mock('./rate-limit.service', () => ({
  checkDeepResearchQuota: jest.fn(), reserveDeepResearchQuota: jest.fn(), getDeepResearchDailyLimit: jest.fn(),
  getAllDeepResearchUsageToday: jest.fn(), invalidateLimitCache: jest.fn(),
}));
jest.mock('../digby/coding/coding-data.service', () => ({ getChatCapability: jest.fn() }));
jest.mock('../digby/chat-agent/chat-busy', () => ({ isChatBusy: jest.fn(async () => false) }));
jest.mock('../digby/chat-agent/run-event-mirror', () => ({ attachRemoteChatRun: jest.fn(), replayFinishedRemoteRun: jest.fn(async () => false) }));
jest.mock('../digby/coding/coding-stream.controller', () => ({ __esModule: true, default: { streamRun: jest.fn() } }));
jest.mock('../auth/auth.service', () => ({ __esModule: true, default: {}, purgeUserAccount: jest.fn(async () => undefined) }));
jest.mock('../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  queryLoopMetrics: jest.fn(), summarizeLoopMetrics: jest.fn(), recordLoopMetric: jest.fn(), LOOP_METRIC_KINDS: {},
}));

// The service is mocked so these tests assert the BOUNDARY, not the mechanism.
const mockDeactivate = jest.fn();
const mockReactivate = jest.fn();
const mockResetPassword = jest.fn();
jest.mock('../auth/account-security.service', () => ({
  __esModule: true,
  deactivateUser: (...a: any[]) => mockDeactivate(...a),
  reactivateUser: (...a: any[]) => mockReactivate(...a),
  adminResetUserPassword: (...a: any[]) => mockResetPassword(...a),
  countRemainingAdmins: jest.fn(async () => 1),
  targetIsAdmin: jest.fn(() => false),
}));

const mockHashPassword = jest.fn(async (p: string) => `hashed:${p}`);
jest.mock('../../utils/password', () => ({
  __esModule: true,
  hashPassword: (p: string) => mockHashPassword(p),
  comparePassword: jest.fn(),
}));

import controller from './crossmodel.controller';

const ADMIN = { id: 'u-admin', role: 'ADMIN', email: 'admin@digby.ai' };
const MORTAL = { id: 'u-user', role: 'USER', email: 'user@digby.ai' };

const mkRes = (): any => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn((b: any) => { res.body = b; return res; });
  return res;
};
const mkReq = (user: any, id: string, body: any = {}): any => ({
  user, params: { id }, body, headers: { 'user-agent': 'jest' }, ip: '203.0.113.9',
});

beforeEach(() => {
  jest.clearAllMocks();
  mockHashPassword.mockImplementation(async (p: string) => `hashed:${p}`);
  mockFindUnique.mockResolvedValue({ id: 'u-t', email: 't@digby.ai', role: 'USER', isActive: true, isChild: false, deletedAt: null, deactivatedAt: null });
  mockFindMany.mockResolvedValue([{ id: 'u-other-admin' }]);
  mockUpdate.mockResolvedValue({});
});

describe('PATCH /admin/users/:id/status', () => {
  it('403s a non-admin and calls nothing', async () => {
    const res = mkRes();
    await controller.adminSetUserStatus(mkReq(MORTAL, 'u-t', { isActive: false }), res);
    expect(res.statusCode).toBe(403);
    expect(mockDeactivate).not.toHaveBeenCalled();
    expect(mockReactivate).not.toHaveBeenCalled();
  });

  it('400s when isActive is missing or not a boolean (never guesses the intent)', async () => {
    for (const body of [{}, { isActive: 'false' }, { isActive: 0 }, { isActive: null }]) {
      const res = mkRes();
      await controller.adminSetUserStatus(mkReq(ADMIN, 'u-t', body), res);
      expect(res.statusCode).toBe(400);
    }
    expect(mockDeactivate).not.toHaveBeenCalled();
  });

  it('deactivates on isActive:false and passes the reason through', async () => {
    mockDeactivate.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'off', isActive: false,
      refreshTokensRevoked: 2, accessTokensCutOff: true, runsCancelled: 1,
    });
    const res = mkRes();
    await controller.adminSetUserStatus(mkReq(ADMIN, 'u-t', { isActive: false, reason: 'abuse' }), res);

    expect(res.statusCode).toBe(200);
    expect(mockDeactivate).toHaveBeenCalledWith({ targetId: 'u-t', actorId: 'u-admin', reason: 'abuse' });
    expect(res.body.data.refreshTokensRevoked).toBe(2);
  });

  it('reactivates on isActive:true', async () => {
    mockReactivate.mockResolvedValue({ ok: true, outcome: 'ok', message: 'on', isActive: true });
    const res = mkRes();
    await controller.adminSetUserStatus(mkReq(ADMIN, 'u-t', { isActive: true }), res);
    expect(res.statusCode).toBe(200);
    expect(mockReactivate).toHaveBeenCalledWith({ targetId: 'u-t', actorId: 'u-admin' });
  });

  it('maps the LAST-ADMIN refusal to 409 with its outcome (not a generic 500)', async () => {
    mockDeactivate.mockResolvedValue({ ok: false, outcome: 'last_admin', message: 'last admin' });
    const res = mkRes();
    await controller.adminSetUserStatus(mkReq(ADMIN, 'u-t', { isActive: false }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.outcome).toBe('last_admin');
  });

  it('maps a protected / child refusal to 400 and an unknown user to 404', async () => {
    for (const [outcome, code] of [['protected_account', 400], ['child_account', 400], ['no_such_user', 404]] as const) {
      mockDeactivate.mockResolvedValue({ ok: false, outcome, message: 'nope' });
      const res = mkRes();
      await controller.adminSetUserStatus(mkReq(ADMIN, 'u-t', { isActive: false }), res);
      expect(res.statusCode).toBe(code);
    }
  });

  it('runs as a BARE callback (no `this`): Express invokes route handlers unbound', async () => {
    mockDeactivate.mockResolvedValue({ ok: true, outcome: 'ok', isActive: false });
    const res = mkRes();
    const bare = controller.adminSetUserStatus;
    // Detach from the instance entirely — this is the 9ea25082 shape.
    await bare.call(undefined, mkReq(ADMIN, 'u-t', { isActive: false }), res);
    expect(res.statusCode).toBe(200);
  });
});

describe('POST /admin/users/:id/password', () => {
  it('403s a non-admin', async () => {
    const res = mkRes();
    await controller.adminResetUserPassword(mkReq(MORTAL, 'u-t', { password: 'longenough' }), res);
    expect(res.statusCode).toBe(403);
    expect(mockHashPassword).not.toHaveBeenCalled();
  });

  it('400s a short password BEFORE hashing it (no needless bcrypt work)', async () => {
    for (const password of ['', 'short', '  1234567  ']) {
      const res = mkRes();
      await controller.adminResetUserPassword(mkReq(ADMIN, 'u-t', { password }), res);
      expect(res.statusCode).toBe(400);
    }
    expect(mockHashPassword).not.toHaveBeenCalled();
    expect(mockResetPassword).not.toHaveBeenCalled();
  });

  it('hashes the password and hands the service ONLY the hash', async () => {
    mockResetPassword.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'reset', refreshTokensRevoked: 1, accessTokensCutOff: true, runsCancelled: 0,
    });
    const res = mkRes();
    await controller.adminResetUserPassword(mkReq(ADMIN, 'u-t', { password: 'CorrectHorse1' }), res);

    expect(res.statusCode).toBe(200);
    expect(mockHashPassword).toHaveBeenCalledWith('CorrectHorse1');
    // The plaintext never reaches the service.
    expect(mockResetPassword).toHaveBeenCalledWith({
      targetId: 'u-t',
      actorId: 'u-admin',
      hashedPassword: 'hashed:CorrectHorse1',
    });
  });

  it('NEVER returns the password or the hash in the response', async () => {
    mockResetPassword.mockResolvedValue({ ok: true, outcome: 'ok', message: 'reset', refreshTokensRevoked: 1 });
    const res = mkRes();
    await controller.adminResetUserPassword(mkReq(ADMIN, 'u-t', { password: 'CorrectHorse1' }), res);

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('CorrectHorse1');
    expect(serialized).not.toContain('hashed:');
    expect(serialized).not.toContain('$2b$');
    expect(res.body.data).not.toHaveProperty('password');
  });

  it('maps a child-account refusal to 400 and an unknown user to 404', async () => {
    mockResetPassword.mockResolvedValue({ ok: false, outcome: 'child_account', message: 'parent owns it' });
    let res = mkRes();
    await controller.adminResetUserPassword(mkReq(ADMIN, 'u-t', { password: 'CorrectHorse1' }), res);
    expect(res.statusCode).toBe(400);

    mockResetPassword.mockResolvedValue({ ok: false, outcome: 'no_such_user', message: 'missing' });
    res = mkRes();
    await controller.adminResetUserPassword(mkReq(ADMIN, 'u-t', { password: 'CorrectHorse1' }), res);
    expect(res.statusCode).toBe(404);
  });

  it('runs as a BARE callback too', async () => {
    mockResetPassword.mockResolvedValue({ ok: true, outcome: 'ok', message: 'reset' });
    const res = mkRes();
    const bare = controller.adminResetUserPassword;
    await bare.call(undefined, mkReq(ADMIN, 'u-t', { password: 'CorrectHorse1' }), res);
    expect(res.statusCode).toBe(200);
  });
});