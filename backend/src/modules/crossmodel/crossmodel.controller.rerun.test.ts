/**
 * CHAT-2 — a Regenerate / Edit-and-resend token consumed by streamQuery: the
 * re-run rides the COMPOSER'S OWN pipeline (GET /stream → streamQuery →
 * startDetachedChatRun), never a parallel path.
 *
 * Pins:
 *  - a rerun token reaches startDetachedChatRun — the SAME entry function an
 *    ordinary composer send calls — with the rerun descriptor, the question
 *    text, a fresh user-turn anchor and the policies' resolved mode;
 *  - an edit carries the FINAL message text onto the kept row;
 *  - a busy chat REFUSES the rerun (no queue, no preemption, no parked-question
 *    answer) and a lost claim / stale transcript (startDetachedChatRun → null)
 *    refuses too — a rerun is never enqueued as a duplicate user turn;
 *  - owner-only at consume time (a project editor gets an error frame);
 *  - a malformed descriptor and a kid account are refused before anything runs;
 *  - a rerun never routes to the coding harness;
 *  - the kept row's images are re-read for the re-run (vision input).
 *
 * Harness mirrors crossmodel.controller.preemption.test.ts (mock req/res
 * driving the REAL controller; every heavy boundary mocked).
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));

const mockFindUser = jest.fn();
const mockChatFindUnique = jest.fn(async (..._a: any[]): Promise<any> => null);
jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    user: { findUnique: (...a: any[]) => mockFindUser(...a) },
    crossModelChat: { findUnique: (...a: any[]) => mockChatFindUnique(...a) },
    crossModelMessage: { findMany: jest.fn(async () => []) },
  },
}));

const mockGetChatAccess = jest.fn(async (..._a: any[]) => ({ access: 'owner', exists: true }));
jest.mock('./crossmodel.service', () => ({
  __esModule: true,
  default: { getChatAccess: (...a: any[]) => mockGetChatAccess(...a) },
}));
jest.mock('../digby/platform/platform.service', () => ({ __esModule: true }));
jest.mock('./context.service', () => ({ __esModule: true, default: {} }));
jest.mock('./integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));
const mockCombineAttachments = jest.fn((..._a: any[]): any => undefined);
jest.mock('./upload.controller', () => ({
  __esModule: true,
  loadAttachment: jest.fn(),
  combineAttachments: (...a: any[]) => mockCombineAttachments(...a),
}));
jest.mock('./chat-files.service', () => ({ persistChatUploads: jest.fn() }));
jest.mock('./feedback/feedback.service', () => ({ FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('./langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('./integrations/qwen-kid.integration', () => ({ streamKidResponse: jest.fn(), generateKidStatus: jest.fn() }));
jest.mock('./mcp-search', () => ({ searchWithBrightData: jest.fn() }));
jest.mock('./browser-agent', () => ({ runBrowserAgentSession: jest.fn() }));

const mockDecideChatGate = jest.fn();
const mockMapAttachment = jest.fn((..._a: any[]) => ({ userImages: [] as any[], documentText: '' }));
jest.mock('../digby/chat-agent/chat-gate', () => ({
  decideChatGate: (...a: any[]) => mockDecideChatGate(...a),
  mapAttachmentForAgent: (...a: any[]) => mockMapAttachment(...a),
  // The REAL write-access rule (owner or project editor/admin).
  chatWriteAccessGranted: ({ userId, access, exists }: any) => !!userId && exists && (access === 'owner' || access === 'write'),
  chatReadAccessGranted: jest.fn(),
  streamAccessDeniedError: jest.fn(() => ({ message: 'Chat not found' })),
}));
jest.mock('./integration-context', () => ({
  buildIntegrationContext: jest.fn(async () => ({ additionalContext: '', imessagePairedAgentId: null })),
  buildIntegrationContextBounded: jest.fn(async (build) => build()),
}));
const mockReserve = jest.fn(async (..._a: any[]) => ({ allowed: true, used: 1, limit: 5, remaining: 4 }));
const mockRefund = jest.fn(async (..._a: any[]) => {});
jest.mock('./rate-limit.service', () => ({
  checkDeepResearchQuota: jest.fn(), reserveDeepResearchQuota: (...a: any[]) => mockReserve(...a), getDeepResearchDailyLimit: jest.fn(),
  getAllDeepResearchUsageToday: jest.fn(), invalidateLimitCache: jest.fn(), refundDeepResearchQuota: (...a: any[]) => mockRefund(...a),
  queuedCouncilQuotaDisabled: () => false,
}));
jest.mock('../digby/coding/coding-data.service', () => ({ getChatCapability: jest.fn() }));

const mockIsChatBusy = jest.fn(async (..._a: any[]) => false);
jest.mock('../digby/chat-agent/chat-busy', () => ({ isChatBusy: (...a: any[]) => mockIsChatBusy(...a) }));
jest.mock('../digby/chat-agent/run-event-mirror', () => ({
  attachRemoteChatRun: jest.fn(),
  replayFinishedRemoteRun: jest.fn(async () => false),
}));
const mockStreamCapabilityRun = jest.fn();
jest.mock('../digby/coding/coding-stream.controller', () => ({
  __esModule: true,
  default: { streamRun: jest.fn(), streamCapabilityRun: (...a: any[]) => mockStreamCapabilityRun(...a) },
}));
const mockResolveSendProfile = jest.fn(async (..._a: any[]) => ({ profile: 'coding', attached: true }));
jest.mock('../digby/platform/send-profile', () => ({ resolveSendProfile: (...a: any[]) => mockResolveSendProfile(...a) }));

const mockStartDetachedChatRun = jest.fn();
const mockPreemptMachineRun = jest.fn(async (..._a: any[]) => ({ preempted: true, freed: true }));
const mockNudgeQueueDrainSoon = jest.fn();
jest.mock('../digby/chat-agent/chat-agent.service', () => ({
  startDetachedChatRun: (...a: any[]) => mockStartDetachedChatRun(...a),
  preemptMachineRunForUserMessage: (...a: any[]) => mockPreemptMachineRun(...a),
  nudgeQueueDrainSoon: (...a: any[]) => mockNudgeQueueDrainSoon(...a),
  chatAgentRunKey: jest.fn(() => 'agent-key'),
}));
const mockEnqueueChatMessage = jest.fn(async (..._a: any[]) => ({ id: 'p1', position: 1 }));
jest.mock('../digby/chat-agent/message-queue.service', () => ({
  enqueueChatMessage: (...a: any[]) => mockEnqueueChatMessage(...a),
}));
const mockResolveParkedQuestion = jest.fn(async (..._a: any[]) => ({ resolved: true }));
jest.mock('./message-as-answer', () => ({ resolveParkedQuestionWithOwnerText: (...a: any[]) => mockResolveParkedQuestion(...a) }));
jest.mock('../digby/coding/live-runs', () => ({
  isRunActive: jest.fn(() => false),
  subscribeRun: jest.fn(() => false),
}));
const mockConsumeRegistration = jest.fn(async (..._a: any[]): Promise<any> => null);
jest.mock('./stream-registration', () => ({
  ...jest.requireActual('./stream-registration'),
  consumeRegistration: (...a: any[]) => mockConsumeRegistration(...a),
  releaseRegistrationSlot: jest.fn(async () => {}),
}));
const mockLoadRerunImages = jest.fn(async (..._a: any[]): Promise<any[]> => []);
jest.mock('../digby/chat-agent/chat-rerun', () => ({
  ...jest.requireActual('../digby/chat-agent/chat-rerun'),
  loadRerunImageAttachments: (...a: any[]) => mockLoadRerunImages(...a),
}));

import controller from './crossmodel.controller';

const CHAT_ID = 'cccccccc-0000-4000-8000-000000000003';
const U3 = '00000000-0000-4000-8000-000000000005';
const A3 = '00000000-0000-4000-8000-000000000007';

const regen = { kind: 'regenerate', userMessageId: U3, expectLastMessageId: A3 };
const registration = (over: any = {}) => ({
  message: 'Where should we eat?', chatId: CHAT_ID, mode: 'single_thinking', webSearch: true, uploadIds: [], userId: 'u1',
  rerun: regen, ...over,
});

const mkReq = (over: any = {}): any => ({
  query: { streamToken: 'tok-1' },
  user: { id: 'u1' },
  on: jest.fn(),
  headers: {},
  ...over,
});
const mkRes = (): any => {
  const res: any = {
    statusCode: 200,
    frames: [] as string[],
    writableEnded: false,
    headersSent: false,
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((b: any) => { res.body = b; return res; }),
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    cookie: jest.fn(),
    write: jest.fn((chunk: string) => { res.frames.push(chunk); return true; }),
    end: jest.fn(() => { res.writableEnded = true; }),
  };
  return res;
};
const events = (res: any): Array<{ type: string; data: any }> =>
  res.frames.map((f: string) => { try { return JSON.parse(f.replace(/^data: /, '')); } catch { return { type: '' }; } });
const errorCode = (res: any) => events(res).find((e) => e.type === 'error')?.data?.code;

beforeEach(() => {
  jest.clearAllMocks();
  mockDecideChatGate.mockReturnValue({ action: 'agent' });
  mockFindUser.mockResolvedValue({ isChild: false });
  mockGetChatAccess.mockResolvedValue({ access: 'owner', exists: true });
  mockIsChatBusy.mockResolvedValue(false);
  mockStartDetachedChatRun.mockResolvedValue('run-key-1');
  mockConsumeRegistration.mockResolvedValue(registration());
  mockChatFindUnique.mockResolvedValue(null);
  mockLoadRerunImages.mockResolvedValue([]);
});

describe('streamQuery — a CHAT-2 rerun rides the composer pipeline', () => {
  it('regenerate reaches startDetachedChatRun (the composer\'s entry function) with the rerun, the question and a fresh anchor', async () => {
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    expect(mockStartDetachedChatRun).toHaveBeenCalledTimes(1);
    const args = mockStartDetachedChatRun.mock.calls[0][0];
    expect(args).toMatchObject({ userId: 'u1', chatId: CHAT_ID, message: 'Where should we eat?', mode: 'single_thinking', rerun: regen });
    expect(args.userTurnAt).toBeInstanceOf(Date);
    expect(args.escalation).toBeUndefined();
    expect(mockEnqueueChatMessage).not.toHaveBeenCalled();
  });

  it('an ordinary composer send calls the very same entry function (no rerun on it)', async () => {
    const res = mkRes();
    await controller.streamQuery(mkReq({ query: { message: 'hello', mode: 'single_thinking', chatId: CHAT_ID } }), res, jest.fn());
    expect(mockStartDetachedChatRun).toHaveBeenCalledTimes(1);
    expect(mockStartDetachedChatRun.mock.calls[0][0].rerun).toBeUndefined();
  });

  it('an edit carries the FINAL message text onto the kept row', async () => {
    mockConsumeRegistration.mockResolvedValue(registration({
      message: 'Somewhere cheap?',
      rerun: { kind: 'edit', userMessageId: U3, expectLastMessageId: A3, content: 'Somewhere cheap?' },
    }));
    await controller.streamQuery(mkReq(), mkRes(), jest.fn());
    const args = mockStartDetachedChatRun.mock.calls[0][0];
    expect(args.message).toBe('Somewhere cheap?');
    expect(args.rerun).toEqual({ kind: 'edit', userMessageId: U3, expectLastMessageId: A3, content: 'Somewhere cheap?' });
  });

  it('a BUSY chat refuses the rerun: no queue, no preemption, no parked-question answer, no run', async () => {
    mockIsChatBusy.mockResolvedValueOnce(true);
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    expect(errorCode(res)).toBe('RERUN_BUSY');
    expect(mockEnqueueChatMessage).not.toHaveBeenCalled();
    expect(mockPreemptMachineRun).not.toHaveBeenCalled();
    expect(mockResolveParkedQuestion).not.toHaveBeenCalled();
    expect(mockStartDetachedChatRun).not.toHaveBeenCalled();
    expect(res.writableEnded).toBe(true);
  });

  it('a lost claim / stale transcript (startDetachedChatRun → null) refuses — never enqueued as a duplicate turn', async () => {
    mockStartDetachedChatRun.mockResolvedValueOnce(null);
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    expect(errorCode(res)).toBe('RERUN_STALE');
    expect(mockEnqueueChatMessage).not.toHaveBeenCalled();
    expect(mockNudgeQueueDrainSoon).not.toHaveBeenCalled();
  });

  it('a council-level rerun that turns out stale gives its deep-research slot back (nothing ran)', async () => {
    mockDecideChatGate.mockReturnValue({ action: 'agent', councilMode: true });
    mockConsumeRegistration.mockResolvedValue(registration({ mode: 'deep_research' }));
    mockStartDetachedChatRun.mockResolvedValueOnce(null);
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    expect(mockReserve).toHaveBeenCalledWith('u1');
    expect(errorCode(res)).toBe('RERUN_STALE');
    expect(mockRefund).toHaveBeenCalledWith('u1');
    expect(mockEnqueueChatMessage).not.toHaveBeenCalled();
  });

  it('owner-only at consume time: a project editor (write access) gets an error frame and nothing runs', async () => {
    mockGetChatAccess.mockResolvedValue({ access: 'write', exists: true });
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    expect(errorCode(res)).toBe('RERUN_FORBIDDEN');
    expect(mockStartDetachedChatRun).not.toHaveBeenCalled();
  });

  it('a rerun never takes the browser-agent path (backstop for a token carrying that mode)', async () => {
    mockConsumeRegistration.mockResolvedValue(registration({ mode: 'browser_agent' }));
    mockDecideChatGate.mockReturnValue({ action: 'browser_agent' });
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    expect(errorCode(res)).toBe('RERUN_INVALID');
    expect(mockStartDetachedChatRun).not.toHaveBeenCalled();
  });

  it('a malformed rerun descriptor is refused (400) before anything runs', async () => {
    mockConsumeRegistration.mockResolvedValue(registration({ rerun: { kind: 'regenerate', userMessageId: 'nope', expectLastMessageId: A3 } }));
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('RERUN_INVALID');
    expect(mockStartDetachedChatRun).not.toHaveBeenCalled();
  });

  it('a token bound to another user is still refused by the existing owner check (403)', async () => {
    mockConsumeRegistration.mockResolvedValue(registration({ userId: 'someone-else' }));
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    expect(res.statusCode).toBe(403);
    expect(mockStartDetachedChatRun).not.toHaveBeenCalled();
  });

  it('a kid account (DB truth) is refused before anything runs', async () => {
    mockFindUser.mockResolvedValue({ isChild: true, childAge: 9 });
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    expect(res.statusCode).toBe(403);
    expect(mockStartDetachedChatRun).not.toHaveBeenCalled();
  });

  it('never routes to the coding harness (the send-profile router is skipped for a rerun)', async () => {
    mockChatFindUnique.mockResolvedValue({ id: CHAT_ID, userId: 'u1', projectId: 'p1', title: 't', isSupervisor: false, isProjectSupervisor: false, ghostMode: false });
    await controller.streamQuery(mkReq(), mkRes(), jest.fn());
    expect(mockResolveSendProfile).not.toHaveBeenCalled();
    expect(mockStreamCapabilityRun).not.toHaveBeenCalled();
    expect(mockStartDetachedChatRun).toHaveBeenCalledTimes(1);
    // Control: the SAME chat on an ordinary composer send does consult the router.
    await controller.streamQuery(mkReq({ query: { message: 'fix the repo', mode: 'single_thinking', chatId: CHAT_ID } }), mkRes(), jest.fn());
    expect(mockResolveSendProfile).toHaveBeenCalledTimes(1);
    expect(mockStreamCapabilityRun).toHaveBeenCalledTimes(1);
  });

  it('re-sends the kept row\'s images (re-read from the chat\'s files) through the normal attachment mapping', async () => {
    const img = { type: 'image', filename: 'map.png', mimeType: 'image/png', base64: 'QUJD' };
    mockLoadRerunImages.mockResolvedValue([img]);
    mockCombineAttachments.mockImplementation((atts: any[]) => (atts.length ? atts[0] : undefined));
    mockMapAttachment.mockReturnValue({ userImages: [{ mediaType: 'image/png', data: 'QUJD', name: 'map.png' }], documentText: '' });
    await controller.streamQuery(mkReq(), mkRes(), jest.fn());
    expect(mockLoadRerunImages).toHaveBeenCalledWith(CHAT_ID, U3);
    expect(mockCombineAttachments).toHaveBeenCalledWith([img]);
    expect(mockStartDetachedChatRun.mock.calls[0][0].userImages).toEqual([{ mediaType: 'image/png', data: 'QUJD', name: 'map.png' }]);
    mockCombineAttachments.mockReset().mockImplementation(() => undefined);
    mockMapAttachment.mockReset().mockImplementation(() => ({ userImages: [], documentText: '' }));
  });
});
