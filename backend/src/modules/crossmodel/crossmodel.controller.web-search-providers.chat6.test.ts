/**
 * CHAT-6 — the web-search admin routes carry the provider selection.
 *
 * Pins: PUT /admin/web-search-config forwards { activeProvider, searxng,
 * brave, kagi } to the service (strings coerced, unknown keys dropped, the
 * pre-CHAT-6 Bright Data body unchanged); a service validation error is a 400
 * with its text; POST /admin/web-search-config/test is admin-only and returns
 * the probe result. Same mocked import graph as
 * crossmodel.controller.web-search-admin.test.ts.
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

const mockSaveConfig = jest.fn();
const mockTest = jest.fn();
jest.mock('../digby/platform/search-provider-config', () => ({
  __esModule: true,
  getWebSearchConfigStatus: jest.fn(),
  saveWebSearchConfig: (...a: any[]) => mockSaveConfig(...a),
  testWebSearchProvider: (...a: any[]) => mockTest(...a),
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

const ADMIN = { id: 'u-admin', role: 'ADMIN', email: 'admin@example.com' };
const MORTAL = { id: 'u-user', role: 'USER', email: 'user@example.com' };
const ORIGINAL_INSTANCE = process.env.DIGBY_INSTANCE;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.DIGBY_INSTANCE = 'selfhost';
  mockSaveConfig.mockResolvedValue({ activeProvider: 'searxng' });
  mockTest.mockResolvedValue({ provider: 'searxng', ok: true, count: 3, sample: [], error: null, code: null, ms: 12 });
});

afterAll(() => {
  if (ORIGINAL_INSTANCE === undefined) delete process.env.DIGBY_INSTANCE;
  else process.env.DIGBY_INSTANCE = ORIGINAL_INSTANCE;
});

describe('PUT /admin/web-search-config — CHAT-6 provider fields', () => {
  it('forwards activeProvider + the per-provider blocks (coerced, unknown keys dropped)', async () => {
    const res = mkRes();
    await controller.updateWebSearchConfig(mkReq(ADMIN, {
      activeProvider: 'searxng',
      searxng: { baseUrl: 'http://searxng:8080', junk: 'dropped' },
      brave: { apiKey: 12345 },
      kagi: { clear: 1 },
    }), res);
    expect(res.statusCode).toBe(200);
    expect(mockSaveConfig).toHaveBeenCalledWith(
      { activeProvider: 'searxng', searxng: { baseUrl: 'http://searxng:8080' }, brave: { apiKey: '12345' }, kagi: { clear: true } },
      'admin@example.com',
    );
  });

  it('a pre-CHAT-6 Bright Data body is forwarded exactly as before', async () => {
    const res = mkRes();
    await controller.updateWebSearchConfig(mkReq(ADMIN, { apiKey: 'brd', zone: 'z1' }), res);
    expect(mockSaveConfig).toHaveBeenCalledWith({ apiKey: 'brd', zone: 'z1' }, 'admin@example.com');
  });

  it('a service validation error is a 400 carrying its operator-facing text', async () => {
    mockSaveConfig.mockRejectedValue(new Error('Brave Search cannot be selected yet — save an API key for it first.'));
    const res = mkRes();
    await controller.updateWebSearchConfig(mkReq(ADMIN, { activeProvider: 'brave' }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/cannot be selected yet/);
  });
});

describe('POST /admin/web-search-config/test', () => {
  it('is admin-only', async () => {
    const res = mkRes();
    await controller.testWebSearchConfig(mkReq(MORTAL, { provider: 'brave' }), res);
    expect(res.statusCode).toBe(403);
    expect(mockTest).not.toHaveBeenCalled();
  });

  it('runs the probe for the named provider (or the active one) and returns its result', async () => {
    const res = mkRes();
    await controller.testWebSearchConfig(mkReq(ADMIN, { provider: 'searxng' }), res);
    expect(mockTest).toHaveBeenCalledWith('searxng');
    expect(res.body).toEqual({ success: true, data: expect.objectContaining({ ok: true, count: 3 }) });
    const res2 = mkRes();
    await controller.testWebSearchConfig(mkReq(ADMIN, {}), res2);
    expect(mockTest).toHaveBeenLastCalledWith(undefined);
  });

  it('an invalid provider is a 400', async () => {
    mockTest.mockRejectedValue(new Error('provider must be one of brightdata, searxng, brave, kagi (got "bing").'));
    const res = mkRes();
    await controller.testWebSearchConfig(mkReq(ADMIN, { provider: 'bing' }), res);
    expect(res.statusCode).toBe(400);
  });
});
