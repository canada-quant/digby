/**
 * Admin denylist ENDPOINTS + ledger mirroring (goal 6c5459d9, todo 055b00d4,
 * 2026-11-09).
 *
 * The service tests (auth/security-denylist.service.test.ts) pin the MECHANISM —
 * normalization, the expiry contract, snapshot enforcement. These pin the API
 * BOUNDARY and the AUDIT TRAIL, which are separate risks:
 *
 *  1. AUTHORIZATION IS PER HANDLER in this codebase (`isAdminViewer`), not route
 *     middleware. "A non-admin gets 403" has to be asserted PER ENDPOINT or a
 *     refactor can silently widen the surface — a ban endpoint reachable by a
 *     normal user is an outage primitive.
 *  2. DELETE IS A LIFT, NOT A DELETE. The row must survive with the actor and
 *     reason, because a hard delete lets an attacker's own unblock erase itself
 *     from the record — the exact row an incident review looks for. The test
 *     asserts the service is asked to REVOKE and that no `delete` exists/called.
 *  3. A SECOND LIFT IS 409, never a silent 200. Re-stamping the timestamp moves
 *     the evidence, and answering "done" to a no-op teaches an operator that the
 *     state they see is the state they set.
 *  4. THE LEDGER ROW IS PART OF THE DELIVERABLE. Ban and lift must both reach
 *     `recordAuditEvent` with the actor, the subject, the reason and the revoke
 *     metadata. It is best-effort (never fails the request), so these tests
 *     assert it was ATTEMPTED with the right shape.
 *  5. A GUEST ID IS A LIVE HANDLE, NOT A LABEL. The ledger is the one place this
 *     data leaves the instance (a SIEM sink receives every event), so a guest
 *     subject must be abbreviated there while the full value stays in the table.
 *  6. BARE-CALLBACK SAFETY (incident 9ea25082): Express invokes route handlers
 *     unbound, so no handler may reach a helper through `this`.
 *
 * Every identity here is DISPOSABLE — RFC 5737 documentation ranges, example
 * domains, synthetic ids. Nothing points at a real account or address.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));

const mockMembershipFindFirst: jest.Mock = jest.fn(async () => ({ organizationId: 'org-tenant-a' }) as any);
jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    membership: { findFirst: (...a: any[]) => mockMembershipFindFirst(...a) },
  },
}));

// The LEDGER WRITER is mocked: these tests assert WHAT the endpoint asks to
// record, not that the ledger's own insert machinery works (audit.test.ts owns
// that). A real call would need the whole AuditEvent model and a sink lookup.
//
// The rest of the module is REQUIRED ACTUAL, because the taxonomy assertions at
// the bottom of this file must read the REAL AUDIT_ACTIONS / severityForAction —
// mocking those would have made the test assert against its own stub and pass
// no matter what shipped.
const mockRecordAuditEvent: jest.Mock = jest.fn(async () => undefined as any);
jest.mock('./org/audit-log', () => ({
  __esModule: true,
  ...jest.requireActual('./org/audit-log'),
  recordAuditEvent: (...a: any[]) => mockRecordAuditEvent(...a),
}));

// Heavy transitive imports the controller pulls in. Same stand-ins the existing
// admin-security controller test uses; none of them is exercised here.
jest.mock('./crossmodel.service', () => ({ __esModule: true, default: {} }));
jest.mock('./model-endpoints/model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null) }));
jest.mock('../digby/platform/platform.service', () => ({ __esModule: true }));
jest.mock('./context.service', () => ({ __esModule: true, default: {} }));
jest.mock('./integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(), combineAttachments: jest.fn(() => null) }));
jest.mock('./feedback/feedback.service', () => ({ __esModule: true, FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('./langgraph/memory.graph', () => ({ __esModule: true, updateContextAsync: jest.fn() }));
jest.mock('./integrations/qwen-kid.integration', () => ({ __esModule: true, streamKidResponse: jest.fn(), generateKidStatus: jest.fn() }));
jest.mock('./mcp-search', () => ({ __esModule: true, searchWithBrightData: jest.fn() }));
jest.mock('./browser-agent', () => ({ __esModule: true, runBrowserAgentSession: jest.fn() }));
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
jest.mock('../auth/account-security.service', () => ({
  __esModule: true,
  deactivateUser: jest.fn(), reactivateUser: jest.fn(), adminResetUserPassword: jest.fn(),
  countRemainingAdmins: jest.fn(async () => 1), targetIsAdmin: jest.fn(() => false),
}));
jest.mock('../../utils/password', () => ({ __esModule: true, hashPassword: jest.fn(), comparePassword: jest.fn() }));

// The denylist service is mocked so these tests assert the BOUNDARY: which call
// the handler makes, with what arguments, and how the outcome maps to HTTP.
const mockListBans = jest.fn();
const mockCreateBan = jest.fn();
const mockRevokeBan = jest.fn();
jest.mock('../auth/security-denylist.service', () => ({
  __esModule: true,
  listBans: (...a: any[]) => mockListBans(...a),
  createBan: (...a: any[]) => mockCreateBan(...a),
  revokeBan: (...a: any[]) => mockRevokeBan(...a),
  isDenied: jest.fn(async () => ({ denied: false })),
  DENIED_403: { error: 'denied', code: 'ACCESS_DENIED' },
  SUBJECT_TYPES: ['account', 'guest', 'email', 'ip', 'cidr'],
  BAN_SOURCES: ['admin', 'confirmed_attack', 'system'],
}));

import controller from './crossmodel.controller';
import {
  adminCreateSecurityBanSchema,
  adminRevokeSecurityBanSchema,
  adminListSecurityDenylistSchema,
} from './crossmodel.validation';
import { AUDIT_ACTIONS, severityForAction } from './org/audit-log';

/** Let the fire-and-forget ledger write run before asserting on it. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

// The mock call history is GLOBAL to the file, so it has to be reset between
// tests — without this, `toHaveBeenCalledTimes(1)` counts calls from every
// earlier test and the ledger assertions read the wrong argument.
beforeEach(() => {
  jest.clearAllMocks();
  mockMembershipFindFirst.mockResolvedValue({ organizationId: 'org-tenant-a' });
});

const ADMIN = { id: 'u-admin', role: 'ADMIN', email: 'admin@digby.ai' };
const MORTAL = { id: 'u-user', role: 'USER', email: 'user@digby.ai' };

const mkRes = (): any => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn((b: any) => { res.body = b; return res; });
  return res;
};

const mkReq = (user: any, opts: { params?: any; body?: any; query?: any } = {}): any => ({
  user,
  params: opts.params ?? {},
  body: opts.body ?? {},
  query: opts.query ?? {},
  headers: { 'user-agent': 'jest' },
  ip: '203.0.113.9',
});

describe('POST /admin/security/denylist', () => {
  it('403s a non-admin and NEVER reaches the service', async () => {
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(MORTAL, { body: { subjectType: 'ip', subjectValue: '203.0.113.7', reason: 'x', permanent: true } }),
      res,
    );
    expect(res.statusCode).toBe(403);
    expect(mockCreateBan).not.toHaveBeenCalled();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it('201s and hands the service the normalized-shape input, with the ACTOR as createdBy', async () => {
    mockCreateBan.mockResolvedValue({
      ok: true,
      outcome: 'ok',
      message: 'banned',
      entry: {
        id: 'ban-1', subjectType: 'ip', subjectValue: '203.0.113.7', reason: 'abuse',
        source: 'admin', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0),
      },
    });
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'ip', subjectValue: '203.0.113.7', reason: 'abuse', permanent: true } }),
      res,
    );

    expect(res.statusCode).toBe(201);
    expect(mockCreateBan).toHaveBeenCalledWith({
      subjectType: 'ip',
      subjectValue: '203.0.113.7',
      reason: 'abuse',
      source: 'admin',
      permanent: true,
      expiresAt: null,
      createdBy: 'u-admin',
    });
    expect(res.body.data.id).toBe('ban-1');
  });

  it('parses an ISO expiresAt string into a Date (a string would break the expiry contract)', async () => {
    mockCreateBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'banned',
      entry: { id: 'ban-2', subjectType: 'ip', subjectValue: '203.0.113.8', reason: 'r', source: 'admin', permanent: false, expiresAt: new Date('2026-11-10T00:00:00Z'), createdBy: 'u-admin', createdAt: new Date(0) },
    });
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'ip', subjectValue: '203.0.113.8', reason: 'r', permanent: false, expiresAt: '2026-11-10T00:00:00Z' } }),
      res,
    );
    const passed = mockCreateBan.mock.calls[0][0];
    expect(passed.expiresAt).toBeInstanceOf(Date);
    expect(passed.expiresAt.toISOString()).toBe('2026-11-10T00:00:00.000Z');
  });

  it('refuses a permanent=false ban with no expiresAt — never defaults to forever', async () => {
    // The service owns this rule; the handler must PROPAGATE its refusal rather
    // than implementing a second, differently-worded copy.
    mockCreateBan.mockResolvedValue({ ok: false, outcome: 'invalid_expiry', message: 'a temporary ban needs an expiry date' });
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'ip', subjectValue: '203.0.113.9', reason: 'r', permanent: false } }),
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.outcome).toBe('invalid_expiry');
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it('maps already_banned to 409 (the unique-index race loser gets the true answer)', async () => {
    mockCreateBan.mockResolvedValue({ ok: false, outcome: 'already_banned', message: 'already has an active ban' });
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'ip', subjectValue: '203.0.113.10', reason: 'r', permanent: true } }),
      res,
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.outcome).toBe('already_banned');
  });

  it('maps an invalid subject to 400 and passes the outcome through', async () => {
    mockCreateBan.mockResolvedValue({ ok: false, outcome: 'invalid_subject', message: 'not a valid ip' });
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'ip', subjectValue: 'not-an-ip', reason: 'r', permanent: true } }),
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.outcome).toBe('invalid_subject');
  });

  it('mirrors the BAN into the tenant ledger with actor, subject, source and reason', async () => {
    mockCreateBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'banned',
      entry: {
        id: 'ban-3', subjectType: 'email', subjectValue: 'attacker@example.com', reason: 'credential stuffing',
        source: 'confirmed_attack', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0),
      },
    });
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'email', subjectValue: 'attacker@example.com', reason: 'credential stuffing', permanent: true, source: 'confirmed_attack' } }),
      res,
    );
    await flush();

    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    const evt = mockRecordAuditEvent.mock.calls[0][0];
    expect(evt.action).toBe('security.denylist.banned');
    expect(evt.category).toBe('authz');
    // Attribution is the ACTOR's default org — never an id from the request body.
    expect(evt.organizationId).toBe('org-tenant-a');
    expect(evt.actor).toEqual({ userId: 'u-admin', type: 'user' });
    expect(evt.target).toEqual({ type: 'security_email', id: 'attacker@example.com' });
    expect(evt.detail).toMatchObject({
      banId: 'ban-3',
      subjectType: 'email',
      source: 'confirmed_attack',
      permanent: true,
      reason: 'credential stuffing',
    });
  });

  it('an ACCOUNT ban names a real user target so it joins the other account events', async () => {
    mockCreateBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'banned',
      entry: {
        id: 'ban-4', subjectType: 'account', subjectValue: 'u-disposable', reason: 'abuse',
        source: 'admin', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0),
      },
    });
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'account', subjectValue: 'u-disposable', reason: 'abuse', permanent: true } }),
      res,
    );
    await flush();
    expect(mockRecordAuditEvent.mock.calls[0][0].target).toEqual({ type: 'user', id: 'u-disposable' });
  });

  it('ABBREVIATES a guest id in the ledger — the full value is a live session handle', async () => {
    mockCreateBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'banned',
      entry: {
        id: 'ban-5', subjectType: 'guest', subjectValue: 'guest-session-abcdef123456', reason: 'scraping',
        source: 'admin', permanent: false, expiresAt: new Date('2026-11-10T00:00:00Z'), createdBy: 'u-admin', createdAt: new Date(0),
      },
    });
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'guest', subjectValue: 'guest-session-abcdef123456', reason: 'scraping', permanent: false, expiresAt: '2026-11-10T00:00:00Z' } }),
      res,
    );
    await flush();

    const evt = mockRecordAuditEvent.mock.calls[0][0];
    expect(evt.target.id).toBe('guest:guest-se…');
    // The full handle must NOT reach the ledger (that is the data that leaves
    // the instance when a tenant has a SIEM sink configured).
    expect(JSON.stringify(evt)).not.toContain('guest-session-abcdef123456');
    // The response to the ADMIN still carries it — they need to know what they banned.
    expect(res.body.data.subjectValue).toBe('guest-session-abcdef123456');
  });

  it('a ledger failure does NOT fail the ban (the ban has already committed)', async () => {
    mockCreateBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'banned',
      entry: { id: 'ban-6', subjectType: 'ip', subjectValue: '203.0.113.11', reason: 'r', source: 'admin', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0) },
    });
    mockRecordAuditEvent.mockRejectedValueOnce(new Error('ledger down'));
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'ip', subjectValue: '203.0.113.11', reason: 'r', permanent: true } }),
      res,
    );
    await flush();
    expect(res.statusCode).toBe(201);
  });

  it('writes NO ledger row when the actor has no default org (and still 201s)', async () => {
    mockMembershipFindFirst.mockResolvedValueOnce(null);
    mockCreateBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'banned',
      entry: { id: 'ban-7', subjectType: 'ip', subjectValue: '203.0.113.12', reason: 'r', source: 'admin', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0) },
    });
    const res = mkRes();
    await controller.adminCreateSecurityBan(
      mkReq(ADMIN, { body: { subjectType: 'ip', subjectValue: '203.0.113.12', reason: 'r', permanent: true } }),
      res,
    );
    await flush();
    expect(res.statusCode).toBe(201);
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it('runs as a BARE callback (no `this`) — how Express actually invokes it', async () => {
    mockCreateBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'banned',
      entry: { id: 'ban-8', subjectType: 'ip', subjectValue: '203.0.113.13', reason: 'r', source: 'admin', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0) },
    });
    const res = mkRes();
    const bare = controller.adminCreateSecurityBan;
    await bare.call(undefined, mkReq(ADMIN, { body: { subjectType: 'ip', subjectValue: '203.0.113.13', reason: 'r', permanent: true } }), res);
    expect(res.statusCode).toBe(201);
  });
});

describe('DELETE /admin/security/denylist/:id', () => {
  it('403s a non-admin and never lifts anything', async () => {
    const res = mkRes();
    await controller.adminRevokeSecurityBan(mkReq(MORTAL, { params: { id: 'ban-1' } }), res);
    expect(res.statusCode).toBe(403);
    expect(mockRevokeBan).not.toHaveBeenCalled();
  });

  it('LIFTS (revokes) with the actor and reason — it never deletes the row', async () => {
    mockRevokeBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'lifted',
      entry: {
        id: 'ban-1', subjectType: 'ip', subjectValue: '203.0.113.7', reason: 'false positive',
        source: 'admin', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0),
      },
    });
    const res = mkRes();
    await controller.adminRevokeSecurityBan(
      mkReq(ADMIN, { params: { id: 'ban-1' }, body: { reason: 'false positive — shared NAT' } }),
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(mockRevokeBan).toHaveBeenCalledWith({
      id: 'ban-1',
      revokedBy: 'u-admin',
      reason: 'false positive — shared NAT',
    });
    // The soft-revoke is the ONLY removal path: the controller must not reach
    // for a hard delete, which would erase the history the row exists to keep.
    expect(mockRevokeBan).toHaveBeenCalledTimes(1);
  });

  it('maps not_found to 404 and already_revoked to 409 (never a silent 200)', async () => {
    for (const [outcome, code] of [['not_found', 404], ['already_revoked', 409]] as const) {
      mockRevokeBan.mockResolvedValue({ ok: false, outcome, message: 'nope' });
      const res = mkRes();
      await controller.adminRevokeSecurityBan(mkReq(ADMIN, { params: { id: 'ban-x' } }), res);
      expect(res.statusCode).toBe(code);
      expect(res.body.outcome).toBe(outcome);
    }
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it('mirrors the LIFT into the ledger with the revoke reason AND the original ban reason', async () => {
    mockRevokeBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'lifted',
      entry: {
        id: 'ban-9', subjectType: 'ip', subjectValue: '198.51.100.4', reason: 'brute force',
        source: 'confirmed_attack', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0),
      },
    });
    const res = mkRes();
    await controller.adminRevokeSecurityBan(
      mkReq(ADMIN, { params: { id: 'ban-9' }, body: { reason: 'verified owner travelling' } }),
      res,
    );
    await flush();

    const evt = mockRecordAuditEvent.mock.calls[0][0];
    expect(evt.action).toBe('security.denylist.unbanned');
    expect(evt.category).toBe('authz');
    expect(evt.actor).toEqual({ userId: 'u-admin', type: 'user' });
    expect(evt.target).toEqual({ type: 'security_ip', id: '198.51.100.4' });
    // Both halves of the story in ONE row: why it was on, and why it came off.
    expect(evt.detail).toMatchObject({
      banId: 'ban-9',
      reason: 'verified owner travelling',
      banReason: 'brute force',
      source: 'confirmed_attack',
    });
  });

  it('the LIFT RESPONSE carries the revoke metadata — an operator sees who/when/why it was lifted', async () => {
    const liftedAt = new Date('2026-11-09T02:00:00Z');
    mockRevokeBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'lifted',
      entry: {
        id: 'ban-11', subjectType: 'ip', subjectValue: '203.0.113.20', reason: 'brute force',
        source: 'admin', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0),
        revokedAt: liftedAt, revokedBy: 'u-admin', revokeReason: 'owner travelling',
      },
    });
    const res = mkRes();
    await controller.adminRevokeSecurityBan(
      mkReq(ADMIN, { params: { id: 'ban-11' }, body: { reason: 'owner travelling' } }),
      res,
    );

    expect(res.statusCode).toBe(200);
    // Without these the DELETE answers with a body that says nothing about the
    // lift the caller just performed. (revokedAt is a Date on the entry; JSON
    // serializes it to an ISO string over the wire.)
    expect(res.body.data.revokedAt).toEqual(liftedAt);
    expect(res.body.data.revokedBy).toBe('u-admin');
    expect(res.body.data.revokeReason).toBe('owner travelling');
    // The ORIGINAL ban reason survives alongside it — the two are distinct.
    expect(res.body.data.reason).toBe('brute force');
  });

  it('mirrors the LIFT into the ledger with the revoke metadata, not just a reason', async () => {
    const liftedAt = new Date('2026-11-09T02:05:00Z');
    mockRevokeBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'lifted',
      entry: {
        id: 'ban-12', subjectType: 'cidr', subjectValue: '198.51.100.0/24', reason: 'scraping farm',
        source: 'confirmed_attack', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0),
        revokedAt: liftedAt, revokedBy: 'u-other-admin', revokeReason: 'false positive — shared CDN range',
      },
    });
    const res = mkRes();
    await controller.adminRevokeSecurityBan(
      mkReq(ADMIN, { params: { id: 'ban-12' }, body: { reason: 'false positive' } }),
      res,
    );
    await flush();

    const evt = mockRecordAuditEvent.mock.calls[0][0];
    // The request names "revoke metadata" as part of the audit contract: the
    // ledger row must carry WHO lifted it, WHEN, and WHY — from the stored row,
    // not only from the request body.
    expect(evt.detail.revokedBy).toBe('u-other-admin');
    expect(evt.detail.revokedAt).toBe(liftedAt.toISOString());
    expect(evt.detail.revokeReason).toBe('false positive — shared CDN range');
    // The request's own words are preserved too, in case the stored column was
    // defaulted by the service.
    expect(evt.detail.reason).toBe('false positive');
    expect(evt.detail.banReason).toBe('scraping farm');
  });

  it('400s a missing id before calling the service', async () => {
    const res = mkRes();
    await controller.adminRevokeSecurityBan(mkReq(ADMIN, { params: {} }), res);
    expect(res.statusCode).toBe(400);
    expect(mockRevokeBan).not.toHaveBeenCalled();
  });

  it('runs as a BARE callback too', async () => {
    mockRevokeBan.mockResolvedValue({
      ok: true, outcome: 'ok', message: 'lifted',
      entry: { id: 'ban-10', subjectType: 'ip', subjectValue: '198.51.100.5', reason: 'r', source: 'admin', permanent: true, expiresAt: null, createdBy: 'u-admin', createdAt: new Date(0) },
    });
    const res = mkRes();
    const bare = controller.adminRevokeSecurityBan;
    await bare.call(undefined, mkReq(ADMIN, { params: { id: 'ban-10' } }), res);
    expect(res.statusCode).toBe(200);
  });
});

describe('GET /admin/security/denylist', () => {
  it('403s a non-admin and reads nothing', async () => {
    const res = mkRes();
    await controller.adminListSecurityDenylist(mkReq(MORTAL), res);
    expect(res.statusCode).toBe(403);
    expect(mockListBans).not.toHaveBeenCalled();
  });

  it('defaults to LIVE bans only — a list that cannot show history answers "no"', async () => {
    mockListBans.mockResolvedValue([]);
    const res = mkRes();
    await controller.adminListSecurityDenylist(mkReq(ADMIN), res);
    expect(res.statusCode).toBe(200);
    expect(mockListBans).toHaveBeenCalledWith({ includeRevoked: false, limit: 100 });
  });

  it('honours includeRevoked=true and clamps an absurd limit', async () => {
    mockListBans.mockResolvedValue([]);
    let res = mkRes();
    await controller.adminListSecurityDenylist(mkReq(ADMIN, { query: { includeRevoked: 'true', limit: '99999' } }), res);
    expect(mockListBans).toHaveBeenLastCalledWith({ includeRevoked: true, limit: 500 });

    res = mkRes();
    await controller.adminListSecurityDenylist(mkReq(ADMIN, { query: { limit: '0' } }), res);
    expect(mockListBans).toHaveBeenLastCalledWith({ includeRevoked: false, limit: 100 });
  });

  it('runs as a BARE callback too', async () => {
    mockListBans.mockResolvedValue([]);
    const res = mkRes();
    const bare = controller.adminListSecurityDenylist;
    await bare.call(undefined, mkReq(ADMIN), res);
    expect(res.statusCode).toBe(200);
  });
});

describe('request-shape validation (schemas)', () => {
  it('refuses an unknown subjectType before the service is ever reached', () => {
    const parsed = adminCreateSecurityBanSchema.safeParse({
      body: { subjectType: 'hostname', subjectValue: 'x', reason: 'r', permanent: true },
    });
    expect(parsed.success).toBe(false);
  });

  it('REQUIRES permanent — it is never inferred from a missing date', () => {
    const parsed = adminCreateSecurityBanSchema.safeParse({
      body: { subjectType: 'ip', subjectValue: '203.0.113.7', reason: 'r' },
    });
    expect(parsed.success).toBe(false);
  });

  it('requires a reason (an unexplained ban cannot be reviewed later)', () => {
    const parsed = adminCreateSecurityBanSchema.safeParse({
      body: { subjectType: 'ip', subjectValue: '203.0.113.7', reason: '   ', permanent: true },
    });
    expect(parsed.success).toBe(false);
  });

  it('accepts both well-formed shapes', () => {
    expect(adminCreateSecurityBanSchema.safeParse({
      body: { subjectType: 'ip', subjectValue: '203.0.113.7', reason: 'abuse', permanent: true },
    }).success).toBe(true);
    expect(adminCreateSecurityBanSchema.safeParse({
      body: { subjectType: 'cidr', subjectValue: '198.51.100.0/24', reason: 'abuse', permanent: false, expiresAt: '2026-11-10T00:00:00Z' },
    }).success).toBe(true);
  });

  it('refuses a non-ISO expiry string rather than letting it become an Invalid Date', () => {
    const parsed = adminCreateSecurityBanSchema.safeParse({
      body: { subjectType: 'ip', subjectValue: '203.0.113.7', reason: 'r', permanent: false, expiresAt: 'next tuesday' },
    });
    expect(parsed.success).toBe(false);
  });

  it('reserves source=system: only admin/confirmed_attack are writable over HTTP', () => {
    const parsed = adminCreateSecurityBanSchema.safeParse({
      body: { subjectType: 'ip', subjectValue: '203.0.113.7', reason: 'r', permanent: true, source: 'system' },
    });
    expect(parsed.success).toBe(false);
  });

  it('the revoke schema requires an id and keeps the reason optional', () => {
    expect(adminRevokeSecurityBanSchema.safeParse({ params: { id: 'ban-1' } }).success).toBe(true);
    expect(adminRevokeSecurityBanSchema.safeParse({ params: { id: '' } }).success).toBe(false);
  });

  it('the list schema accepts the query strings the route will pass', () => {
    expect(adminListSecurityDenylistSchema.safeParse({ query: { includeRevoked: 'true', limit: '50' } }).success).toBe(true);
  });
});

describe('audit taxonomy additions', () => {
  it('both denylist actions are in the published taxonomy', () => {
    expect(AUDIT_ACTIONS).toContain('security.denylist.banned' as never);
    expect(AUDIT_ACTIONS).toContain('security.denylist.unbanned' as never);
  });

  it('both are CRITICAL — a lift restores access a security decision removed', () => {
    expect(severityForAction('security.denylist.banned')).toBe('critical');
    expect(severityForAction('security.denylist.unbanned')).toBe('critical');
  });
});