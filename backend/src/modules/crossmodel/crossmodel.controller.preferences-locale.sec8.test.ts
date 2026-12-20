/**
 * SEC-8 — the UI language on GET / PUT /api/crossmodel/preferences.
 *
 *  - PUT stores `locale` when it is a supported UI locale (en-CA / fr-CA);
 *  - anything else (fr, fr-FR, the dev pseudo-locale en-XA, '', a number) is a
 *    400 and NOTHING is written;
 *  - a PUT without `locale` leaves it untouched (it is not in the upsert data);
 *  - GET echoes the saved locale, '' when the user never chose one.
 *
 * The controller's import graph is mocked like crossmodel.controller.api-costs.test.ts;
 * prisma is a scripted boundary.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: { setEx: jest.fn(async () => 'OK') } }));

const mockUpsert = jest.fn();
const mockFindUnique = jest.fn();
jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    userPreferences: {
      upsert: (...a: any[]) => mockUpsert(...a),
      findUnique: (...a: any[]) => mockFindUnique(...a),
    },
  },
}));

jest.mock('./crossmodel.service', () => ({ __esModule: true, default: {} }));
jest.mock('./model-endpoints/model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null) }));
jest.mock('../digby/platform/platform.service', () => ({ __esModule: true }));
jest.mock('./context.service', () => ({ __esModule: true, default: {} }));
jest.mock('./integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(), combineAttachments: jest.fn(() => null) }));
jest.mock('./feedback/feedback.service', () => ({ FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('./langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('./integrations/qwen-kid.integration', () => ({ streamKidResponse: jest.fn(), generateKidStatus: jest.fn() }));
jest.mock('./mcp-search', () => ({ searchWithBrightData: jest.fn() }));
jest.mock('./browser-agent', () => ({ runBrowserAgentSession: jest.fn() }));
jest.mock('../digby/chat-agent/chat-gate', () => ({
  decideChatGate: jest.fn(), mapAttachmentForAgent: jest.fn(),
  chatWriteAccessGranted: jest.fn(), chatReadAccessGranted: jest.fn(), streamAccessDeniedError: jest.fn(),
}));
jest.mock('./integration-context', () => ({ buildIntegrationContext: jest.fn(), buildIntegrationContextBounded: jest.fn() }));
jest.mock('./rate-limit.service', () => ({
  checkDeepResearchQuota: jest.fn(), reserveDeepResearchQuota: jest.fn(), getDeepResearchDailyLimit: jest.fn(),
  getAllDeepResearchUsageToday: jest.fn(), invalidateLimitCache: jest.fn(),
}));
jest.mock('../digby/coding/coding-data.service', () => ({ getChatCapability: jest.fn() }));
jest.mock('../digby/chat-agent/chat-busy', () => ({ isChatBusy: jest.fn(async () => false) }));
jest.mock('../digby/chat-agent/run-event-mirror', () => ({ attachRemoteChatRun: jest.fn(), replayFinishedRemoteRun: jest.fn(async () => false) }));
jest.mock('../digby/coding/coding-stream.controller', () => ({ __esModule: true, default: { streamRun: jest.fn() } }));
jest.mock('../digby/platform/loop-metrics.service', () => ({ __esModule: true, queryLoopMetrics: jest.fn(), summarizeLoopMetrics: jest.fn() }));
// GET's seat-governance read is dynamic; keep it deterministic and offline.
jest.mock('../digby/coding/seat-governance', () => ({
  isCodingModelExplicit: jest.fn(async () => false),
  resolveCodingSeatModel: jest.fn(async () => 'glm-5.3'),
  markCodingModelExplicit: jest.fn(async () => undefined),
}));

import controller from './crossmodel.controller';

const USER = { id: 'u-1', role: 'USER', email: 'user@example.com' };
const mkReq = (body: any = {}): any => ({ user: USER, body, query: {} });
const mkRes = (): any => {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((b: any) => { res.body = b; return res; }),
  };
  return res;
};
const storedRow = (over: Record<string, unknown> = {}) => ({
  userId: USER.id, modelSet: 'open_source', codingModel: '', codingPermissionMode: 'auto',
  chatEngine: '', devContainerEnabled: false, locale: '', ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUpsert.mockImplementation(async ({ update }: any) => storedRow(update));
});

describe('PUT /api/crossmodel/preferences — locale', () => {
  it.each(['en-CA', 'fr-CA'])('stores the supported locale %s and echoes it', async (locale) => {
    const res = mkRes();
    const next = jest.fn();
    await controller.updatePreferences(mkReq({ locale }), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { userId: USER.id },
      update: { locale },
      create: { userId: USER.id, locale },
    });
    expect(res.body).toMatchObject({ success: true, data: { locale } });
  });

  it.each([['fr'], ['fr-FR'], ['en'], ['en-XA'], [''], ['FR-ca'], [42], [null], [{ locale: 'fr-CA' }]])(
    'refuses %p with a 400 and writes nothing',
    async (locale) => {
      const res = mkRes();
      await controller.updatePreferences(mkReq({ locale }), res, jest.fn());
      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ success: false, message: 'locale must be one of en-CA, fr-CA' });
      expect(mockUpsert).not.toHaveBeenCalled();
    },
  );

  it('a PUT without locale leaves the saved locale untouched', async () => {
    const res = mkRes();
    await controller.updatePreferences(mkReq({ modelSet: 'frontier' }), res, jest.fn());
    expect(res.statusCode).toBe(200);
    const { update, create } = mockUpsert.mock.calls[0][0];
    expect(update).not.toHaveProperty('locale');
    expect(create).not.toHaveProperty('locale');
  });

  it('a bad locale refuses the WHOLE request, even next to valid fields', async () => {
    const res = mkRes();
    await controller.updatePreferences(mkReq({ modelSet: 'frontier', locale: 'de-DE' }), res, jest.fn());
    expect(res.statusCode).toBe(400);
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});

describe('GET /api/crossmodel/preferences — locale', () => {
  it('echoes the saved locale', async () => {
    mockFindUnique.mockResolvedValue(storedRow({ locale: 'fr-CA' }));
    const res = mkRes();
    await controller.getPreferences(mkReq(), res, jest.fn());
    expect(res.body).toMatchObject({ success: true, data: { locale: 'fr-CA' } });
  });

  it("is '' when the user never chose (no row, or the column default)", async () => {
    mockFindUnique.mockResolvedValue(null);
    const res = mkRes();
    await controller.getPreferences(mkReq(), res, jest.fn());
    expect(res.body.data.locale).toBe('');
    mockFindUnique.mockResolvedValue(storedRow());
    const res2 = mkRes();
    await controller.getPreferences(mkReq(), res2, jest.fn());
    expect(res2.body.data.locale).toBe('');
  });
});

describe('PUT/GET /api/crossmodel/preferences — followUpSuggestionsEnabled & a11yLargeTargetsEnabled (B2)', () => {
  it('validates, persists, and echoes both boolean toggles end-to-end', async () => {
    const badRes = mkRes();
    await controller.updatePreferences(mkReq({ followUpSuggestionsEnabled: 'yes' }), badRes, jest.fn());
    expect(badRes.statusCode).toBe(400);
    expect(mockUpsert).not.toHaveBeenCalled();

    const badRes2 = mkRes();
    await controller.updatePreferences(mkReq({ a11yLargeTargetsEnabled: 1 }), badRes2, jest.fn());
    expect(badRes2.statusCode).toBe(400);
    expect(mockUpsert).not.toHaveBeenCalled();

    mockUpsert.mockResolvedValueOnce(
      storedRow({ followUpSuggestionsEnabled: false, a11yLargeTargetsEnabled: true } as any),
    );
    const putRes = mkRes();
    await controller.updatePreferences(
      mkReq({ followUpSuggestionsEnabled: false, a11yLargeTargetsEnabled: true }),
      putRes,
      jest.fn(),
    );
    expect(putRes.statusCode).toBe(200);
    expect(mockUpsert.mock.calls[0][0].update).toMatchObject({
      followUpSuggestionsEnabled: false,
      a11yLargeTargetsEnabled: true,
    });
    expect(putRes.body.data).toMatchObject({
      followUpSuggestionsEnabled: false,
      a11yLargeTargetsEnabled: true,
    });

    mockFindUnique.mockResolvedValueOnce(
      storedRow({ followUpSuggestionsEnabled: false, a11yLargeTargetsEnabled: true } as any),
    );
    const getRes = mkRes();
    await controller.getPreferences(mkReq(), getRes, jest.fn());
    expect(getRes.body.data).toMatchObject({
      followUpSuggestionsEnabled: false,
      a11yLargeTargetsEnabled: true,
    });

    // Defaults when no row exists: followUpSuggestionsEnabled=true, a11yLargeTargetsEnabled=false
    mockFindUnique.mockResolvedValueOnce(null);
    const defRes = mkRes();
    await controller.getPreferences(mkReq(), defRes, jest.fn());
    expect(defRes.body.data).toMatchObject({
      followUpSuggestionsEnabled: true,
      a11yLargeTargetsEnabled: false,
    });
  });
});
