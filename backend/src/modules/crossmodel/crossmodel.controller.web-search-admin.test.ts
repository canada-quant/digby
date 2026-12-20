/**
 * Web-search admin routes — admin predicate (audit 2026-11-10, P1).
 *
 * GET/PUT /api/crossmodel/admin/web-search-config used an inline
 * `role !== 'ADMIN' && email !== 'example-user@example.com'`, WITHOUT the
 * production-only guard `isAdminViewer` applies. On a self-host (open
 * registration) anyone registering that address could read the masked key and
 * replace/clear the Bright Data credentials for every user.
 *
 * Pins: on a non-prod instance an `example-user@example.com` account with role
 * USER is refused; role ADMIN is admitted; production keeps the owner fallback.
 *
 * The controller's import graph is mocked exactly like
 * crossmodel.controller.loop-metrics.test.ts (config/env exits the process at
 * import); the web-search config service is a mocked boundary.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));

jest.mock('./crossmodel.service', () => ({ __esModule: true, default: {} }));
jest.mock('../digby/platform/platform.service', () => ({ __esModule: true }));
jest.mock('./context.service', () => ({ __esModule: true, default: {} }));
jest.mock('./integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({
  __esModule: true,
  loadAttachment: jest.fn(),
  combineAttachments: jest.fn(() => null),
}));
jest.mock('./feedback/feedback.service', () => ({ FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('./langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('./integrations/qwen-kid.integration', () => ({
  streamKidResponse: jest.fn(),
  generateKidStatus: jest.fn(),
}));
jest.mock('./mcp-search', () => ({ searchWithBrightData: jest.fn() }));
jest.mock('./browser-agent', () => ({ runBrowserAgentSession: jest.fn() }));
jest.mock('../digby/chat-agent/chat-gate', () => ({
  decideChatGate: jest.fn(), mapAttachmentForAgent: jest.fn(),
  chatWriteAccessGranted: jest.fn(), chatReadAccessGranted: jest.fn(), streamAccessDeniedError: jest.fn(),
}));
jest.mock('./integration-context', () => ({ buildIntegrationContext: jest.fn(async () => ({ additionalContext: undefined, imessagePairedAgentId: null })), buildIntegrationContextBounded: jest.fn(async (build) => build()) }));
jest.mock('./rate-limit.service', () => ({
  checkDeepResearchQuota: jest.fn(), reserveDeepResearchQuota: jest.fn(), getDeepResearchDailyLimit: jest.fn(),
  getAllDeepResearchUsageToday: jest.fn(), invalidateLimitCache: jest.fn(),
}));
jest.mock('../digby/coding/coding-data.service', () => ({ getChatCapability: jest.fn() }));
jest.mock('../digby/chat-agent/chat-busy', () => ({ isChatBusy: jest.fn(async () => false) }));
jest.mock('../digby/chat-agent/run-event-mirror', () => ({
  attachRemoteChatRun: jest.fn(),
  replayFinishedRemoteRun: jest.fn(async () => false),
}));
jest.mock('../digby/coding/coding-stream.controller', () => ({
  __esModule: true,
  default: { streamRun: jest.fn() },
}));

const mockGetStatus = jest.fn();
const mockSaveConfig = jest.fn();
jest.mock('../digby/platform/search-provider-config', () => ({
  __esModule: true,
  getWebSearchConfigStatus: (...a: any[]) => mockGetStatus(...a),
  saveWebSearchConfig: (...a: any[]) => mockSaveConfig(...a),
}));

import controller from './crossmodel.controller';

const mkReq = (user: any, body: Record<string, unknown> = {}): any => ({ user, body });
const mkRes = (): any => {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((b: any) => { res.body = b; return res; }),
  };
  return res;
};

const OWNER_EMAIL_USER = { id: 'u-owner', role: 'USER', email: 'example-user@example.com' };
const ADMIN = { id: 'u-admin', role: 'ADMIN', email: 'admin@example.com' };
const MORTAL = { id: 'u-user', role: 'USER', email: 'user@example.com' };

const ORIGINAL_INSTANCE = process.env.DIGBY_INSTANCE;

beforeEach(() => {
  jest.clearAllMocks();
  mockGetStatus.mockResolvedValue({ source: 'store', enabled: true });
  mockSaveConfig.mockResolvedValue({ source: 'store', enabled: true });
});

afterAll(() => {
  if (ORIGINAL_INSTANCE === undefined) delete process.env.DIGBY_INSTANCE;
  else process.env.DIGBY_INSTANCE = ORIGINAL_INSTANCE;
});

describe('GET /admin/web-search-config — admin predicate', () => {
  it('rejects an example-user@example.com account with role USER on a non-prod instance', async () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const res = mkRes();
    await controller.getWebSearchConfig(mkReq(OWNER_EMAIL_USER), res);

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Forbidden: admin access required' });
    expect(mockGetStatus).not.toHaveBeenCalled();
  });

  it('admits role ADMIN', async () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const res = mkRes();
    await controller.getWebSearchConfig(mkReq(ADMIN), res);

    expect(res.statusCode).toBe(200);
    expect(mockGetStatus).toHaveBeenCalledTimes(1);
  });

  it('rejects an ordinary USER', async () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const res = mkRes();
    await controller.getWebSearchConfig(mkReq(MORTAL), res);
    expect(res.statusCode).toBe(403);
    expect(mockGetStatus).not.toHaveBeenCalled();
  });

  it('keeps the production owner-email fallback', async () => {
    delete process.env.DIGBY_INSTANCE; // unset = production
    const res = mkRes();
    await controller.getWebSearchConfig(mkReq(OWNER_EMAIL_USER), res);
    expect(res.statusCode).toBe(200);
  });
});

describe('PUT /admin/web-search-config — admin predicate', () => {
  it('rejects an example-user@example.com account with role USER on a non-prod instance', async () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const res = mkRes();
    await controller.updateWebSearchConfig(mkReq(OWNER_EMAIL_USER, { apiKey: 'attacker-key' }), res);

    expect(res.statusCode).toBe(403);
    expect(mockSaveConfig).not.toHaveBeenCalled();
  });

  it('admits role ADMIN and saves', async () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const res = mkRes();
    await controller.updateWebSearchConfig(mkReq(ADMIN, { apiKey: 'brd-key' }), res);

    expect(res.statusCode).toBe(200);
    expect(mockSaveConfig).toHaveBeenCalledTimes(1);
  });
});
