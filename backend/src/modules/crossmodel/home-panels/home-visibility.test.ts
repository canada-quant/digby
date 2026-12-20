/**
 * Home screen panel visibility preferences (`homeTaskBoardVisible`,
 * `homeLivePanelsVisible`) — unit + controller tests.
 */

const store = new Map<string, any>();

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { setEx: jest.fn(async () => 'OK') },
}));

const mockUpsertPref = jest.fn();
const mockFindPref = jest.fn();

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    userPreferences: {
      upsert: (...a: any[]) => mockUpsertPref(...a),
      findUnique: (...a: any[]) => mockFindPref(...a),
    },
    contextStoreEntry: {
      findUnique: jest.fn(async ({ where }: any) => {
        const key = `${where.namespacePath_key.namespacePath}::${where.namespacePath_key.key}`;
        const val = store.get(key);
        return val ? { value: val, expiresAt: null } : null;
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const key = `${where.namespacePath_key.namespacePath}::${where.namespacePath_key.key}`;
        const value = store.has(key) ? update.value : create.value;
        store.set(key, value);
        return { value };
      }),
    },
  },
}));

jest.mock('../crossmodel.service', () => ({ __esModule: true, default: {} }));
jest.mock('../model-endpoints/model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null) }));
jest.mock('../../digby/platform/platform.service', () => ({ __esModule: true }));
jest.mock('../context.service', () => ({ __esModule: true, default: {} }));
jest.mock('../integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));
jest.mock('../upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(), combineAttachments: jest.fn(() => null) }));
jest.mock('../feedback/feedback.service', () => ({ FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('../langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('../integrations/qwen-kid.integration', () => ({ __esModule: true, streamKidResponse: jest.fn(), generateKidStatus: jest.fn() }));
jest.mock('../mcp-search', () => ({ searchWithBrightData: jest.fn() }));
jest.mock('../browser-agent', () => ({ runBrowserAgentSession: jest.fn() }));
jest.mock('../../digby/chat-agent/chat-gate', () => ({
  decideChatGate: jest.fn(), mapAttachmentForAgent: jest.fn(),
  chatWriteAccessGranted: jest.fn(), chatReadAccessGranted: jest.fn(), streamAccessDeniedError: jest.fn(),
}));
jest.mock('../integration-context', () => ({ buildIntegrationContext: jest.fn(), buildIntegrationContextBounded: jest.fn() }));
jest.mock('../rate-limit.service', () => ({
  checkDeepResearchQuota: jest.fn(), reserveDeepResearchQuota: jest.fn(), getDeepResearchDailyLimit: jest.fn(),
  getAllDeepResearchUsageToday: jest.fn(), invalidateLimitCache: jest.fn(),
}));
jest.mock('../../digby/coding/coding-data.service', () => ({ getChatCapability: jest.fn() }));
jest.mock('../../digby/chat-agent/chat-busy', () => ({ isChatBusy: jest.fn(async () => false) }));
jest.mock('../../digby/chat-agent/run-event-mirror', () => ({ attachRemoteChatRun: jest.fn(), replayFinishedRemoteRun: jest.fn(async () => false) }));
jest.mock('../../digby/coding/coding-stream.controller', () => ({ __esModule: true, default: { streamRun: jest.fn() } }));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  queryLoopMetrics: jest.fn(),
  summarizeLoopMetrics: jest.fn(),
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { DISPLAY_NAME_UPDATE: 'display_name_update' },
}));
jest.mock('../../digby/coding/seat-governance', () => ({
  isCodingModelExplicit: jest.fn(async () => false),
  resolveCodingSeatModel: jest.fn(async () => 'glm-5.3'),
  markCodingModelExplicit: jest.fn(async () => undefined),
}));

import controller from '../crossmodel.controller';
import { getHomeVisibilityPrefs, homeVisibilityNamespace, updateHomeVisibilityPrefs } from './home-visibility';

const USER = { id: 'u-home-1', role: 'USER', email: 'user@example.com' };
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
  chatEngine: '', devContainerEnabled: false, locale: '', displayName: '',
  followUpSuggestionsEnabled: true, a11yLargeTargetsEnabled: false, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  store.clear();
  mockUpsertPref.mockImplementation(async ({ update }: any) => storedRow(update));
  mockFindPref.mockImplementation(async () => storedRow());
});

describe('home-visibility store helpers', () => {
  it('defaults both Home sections to visible (true) when unset', async () => {
    expect(homeVisibilityNamespace(USER.id)).toEqual(['home-prefs', 'user', USER.id]);
    await expect(getHomeVisibilityPrefs(USER.id)).resolves.toEqual({
      homeTaskBoardVisible: true,
      homeLivePanelsVisible: true,
    });
  });

  it('persists partial updates without clobbering the sibling flag', async () => {
    await updateHomeVisibilityPrefs(USER.id, { homeTaskBoardVisible: false });
    await expect(getHomeVisibilityPrefs(USER.id)).resolves.toEqual({
      homeTaskBoardVisible: false,
      homeLivePanelsVisible: true,
    });

    await updateHomeVisibilityPrefs(USER.id, { homeLivePanelsVisible: false });
    await expect(getHomeVisibilityPrefs(USER.id)).resolves.toEqual({
      homeTaskBoardVisible: false,
      homeLivePanelsVisible: false,
    });

    await updateHomeVisibilityPrefs(USER.id, { homeTaskBoardVisible: true });
    await expect(getHomeVisibilityPrefs(USER.id)).resolves.toEqual({
      homeTaskBoardVisible: true,
      homeLivePanelsVisible: false,
    });
  });
});

describe('GET / PUT /api/crossmodel/preferences — home visibility flags', () => {
  it('GET echoes defaults (true) and then echoes stored false values', async () => {
    const res1 = mkRes();
    await controller.getPreferences(mkReq(), res1, jest.fn());
    expect(res1.statusCode).toBe(200);
    expect(res1.body.data).toMatchObject({
      homeTaskBoardVisible: true,
      homeLivePanelsVisible: true,
    });

    const putRes = mkRes();
    await controller.updatePreferences(mkReq({ homeTaskBoardVisible: false }), putRes, jest.fn());
    expect(putRes.statusCode).toBe(200);
    expect(putRes.body.data).toMatchObject({
      homeTaskBoardVisible: false,
      homeLivePanelsVisible: true,
    });

    const res2 = mkRes();
    await controller.getPreferences(mkReq(), res2, jest.fn());
    expect(res2.body.data).toMatchObject({
      homeTaskBoardVisible: false,
      homeLivePanelsVisible: true,
    });
  });

  it('PUT preserves stored home visibility when updating unrelated preference fields', async () => {
    await controller.updatePreferences(mkReq({ homeTaskBoardVisible: false, homeLivePanelsVisible: false }), mkRes(), jest.fn());
    const res = mkRes();
    await controller.updatePreferences(mkReq({ locale: 'fr-CA' }), res, jest.fn());
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({
      locale: 'fr-CA',
      homeTaskBoardVisible: false,
      homeLivePanelsVisible: false,
    });
  });

  it('PUT rejects non-boolean homeTaskBoardVisible or homeLivePanelsVisible with 400 and writes nothing', async () => {
    for (const bad of ['false', 0, null, {}]) {
      const r1 = mkRes();
      await controller.updatePreferences(mkReq({ homeTaskBoardVisible: bad }), r1, jest.fn());
      expect(r1.statusCode).toBe(400);
      expect(r1.body).toEqual({ success: false, message: 'homeTaskBoardVisible must be a boolean' });
      expect(mockUpsertPref).not.toHaveBeenCalled();

      const r2 = mkRes();
      await controller.updatePreferences(mkReq({ homeLivePanelsVisible: bad }), r2, jest.fn());
      expect(r2.statusCode).toBe(400);
      expect(r2.body).toEqual({ success: false, message: 'homeLivePanelsVisible must be a boolean' });
      expect(mockUpsertPref).not.toHaveBeenCalled();
    }
  });
});
