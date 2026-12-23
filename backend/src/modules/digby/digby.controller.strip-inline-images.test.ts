/**
 * Plain-chat inline image stripping + lazy binary route (RSS hardening).
 *
 * Pins:
 *   1. `stripChatInlineImageData` rewrites inline base64 `image` parts to lazy
 *      same-origin URLs while leaving already-URL-backed parts untouched.
 *   2. `controller.getChatMessageImage` enforces chat read access (404 on
 *      denied/missing), validates `partIndex` (400), verifies `row.chatId === id`,
 *      and streams the decoded image bytes with private caching.
 */
const mockGetChatAccess = jest.fn();
const mockMsgFindUnique = jest.fn();

jest.mock('../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    crossModelMessage: { findUnique: (...a: any[]) => mockMsgFindUnique(...a) },
  },
}));
jest.mock('../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('./digby.service', () => ({
  __esModule: true,
  default: {
    getChatAccess: (...a: any[]) => mockGetChatAccess(...a),
  },
}));
jest.mock('./platform/platform.service', () => ({ __esModule: true }));
jest.mock('./context.service', () => ({ __esModule: true, default: {} }));
jest.mock('./integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn() }));
jest.mock('./feedback/feedback.service', () => ({ FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('./langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('./view/view-mode', () => ({ resolveViewMode: jest.fn(async () => 'full'), resolveViewModeForRequest: jest.fn(async () => 'full'), isAdminViewer: jest.fn(async () => false) }));
jest.mock('./integrations/qwen-kid.integration', () => ({ streamKidResponse: jest.fn(), generateKidStatus: jest.fn() }));
jest.mock('./mcp-search', () => ({ searchWithBrightData: jest.fn() }));
jest.mock('./browser-agent', () => ({ runBrowserAgentSession: jest.fn() }));
jest.mock('./integration-context', () => ({ buildIntegrationContext: jest.fn(), buildIntegrationContextBounded: jest.fn() }));
jest.mock('./rate-limit.service', () => ({
  checkDeepResearchQuota: jest.fn(), reserveDeepResearchQuota: jest.fn(), getDeepResearchDailyLimit: jest.fn(),
  getAllDeepResearchUsageToday: jest.fn(), invalidateLimitCache: jest.fn(),
}));
jest.mock('./coding/coding-data.service', () => ({ getChatCapability: jest.fn(async () => ({ codeCapable: false, hasWorkspaceState: false, workspaceReady: false })) }));
jest.mock('./chat-agent/chat-busy', () => ({ isChatBusy: jest.fn(async () => false) }));
jest.mock('./chat-agent/run-event-mirror', () => ({ attachRemoteChatRun: jest.fn(), replayFinishedRemoteRun: jest.fn(async () => false) }));
jest.mock('./coding/schedule.service', () => ({ listSchedules: jest.fn(async () => []) }));
jest.mock('./chat-agent/queue-controls', () => ({ listUserQueue: jest.fn(async () => []) }));
jest.mock('./platform/chat-events', () => ({ publishChatListEvent: jest.fn() }));
jest.mock('./push/web-push-notify', () => ({ notifyWebPushLazy: jest.fn() }));

import controller, { stripChatInlineImageData } from './digby.controller';

const OWNER = 'owner-img-1';
const OTHER = 'other-img-2';
const CHAT = 'chat-img-1';
const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64');

const mkRes = () => {
  const headers: Record<string, string | number> = {};
  const res: any = {
    statusCode: 200,
    body: undefined,
    headers,
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((b: any) => { res.body = b; return res; }),
    send: jest.fn((b: any) => { res.body = b; return res; }),
    setHeader: jest.fn((k: string, v: any) => { headers[k] = v; }),
  };
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetChatAccess.mockImplementation(async (chatId: string, userId: string) => {
    if (chatId !== CHAT) return { access: 'none', exists: false };
    return userId === OWNER ? { access: 'owner', exists: true } : { access: 'none', exists: true };
  });
});

describe('stripChatInlineImageData', () => {
  it('rewrites inline base64 image parts to lazy same-origin URLs and leaves URL-backed parts intact', () => {
    const msgs: any[] = [
      {
        id: 'msg-1',
        parts: [
          { type: 'text', text: 'hello' },
          { type: 'image', mediaType: 'image/png', data: PNG_B64, name: 'inline.png', source: 'fetched' },
          { type: 'image', mediaType: 'image/png', url: '/api/digby/generated-files/gf-1/inline', name: 'gen.png', source: 'generated' },
        ],
      },
    ];
    stripChatInlineImageData(CHAT, msgs);
    expect(msgs[0].parts[0]).toEqual({ type: 'text', text: 'hello' });
    expect(msgs[0].parts[1].data).toBeUndefined();
    expect(msgs[0].parts[1].url).toBe(`/api/digby/chats/${CHAT}/messages/msg-1/image/1`);
    expect(msgs[0].parts[2].url).toBe('/api/digby/generated-files/gf-1/inline');
  });
});

describe('controller.getChatMessageImage', () => {
  it('streams decoded image bytes for an authorized reader and denies unauthorized callers with 404', async () => {
    mockMsgFindUnique.mockResolvedValue({
      chatId: CHAT,
      parts: [
        { type: 'text', text: 'caption' },
        { type: 'image', mediaType: 'image/png', data: PNG_B64, name: 'shot.png' },
      ],
    });

    // Authorized owner
    const okRes = mkRes();
    await controller.getChatMessageImage.call(
      controller,
      { params: { id: CHAT, messageId: 'msg-1', partIndex: '1' }, user: { id: OWNER } } as any,
      okRes,
      jest.fn(),
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.headers['Content-Type']).toBe('image/png');
    expect(okRes.headers['Cache-Control']).toBe('private, max-age=3600');
    expect(Buffer.isBuffer(okRes.body)).toBe(true);
    expect((okRes.body as Buffer).toString('base64')).toBe(PNG_B64);

    // Unauthorized user → 404 (no existence leak)
    const deniedRes = mkRes();
    await controller.getChatMessageImage.call(
      controller,
      { params: { id: CHAT, messageId: 'msg-1', partIndex: '1' }, user: { id: OTHER } } as any,
      deniedRes,
      jest.fn(),
    );
    expect(deniedRes.statusCode).toBe(404);

    // Invalid partIndex → 400
    const badIdxRes = mkRes();
    await controller.getChatMessageImage.call(
      controller,
      { params: { id: CHAT, messageId: 'msg-1', partIndex: '-1' }, user: { id: OWNER } } as any,
      badIdxRes,
      jest.fn(),
    );
    expect(badIdxRes.statusCode).toBe(400);
  });
});
