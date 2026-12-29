/**
 * Regression pins for unified queue, attachment-only sends, SSE routing
 * ordering, bounded persistChatUploads durability, and stream-parked-answer
 * attachment preservation.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));

const mockFindUser = jest.fn();
const mockChatFileFindMany = jest.fn();
jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    user: { findUnique: (...a: any[]) => mockFindUser(...a) },
    crossModelChat: { findUnique: jest.fn(async () => null) },
    crossModelMessage: { findMany: jest.fn(async () => []) },
    chatFile: { findMany: (...a: any[]) => mockChatFileFindMany(...a) },
  },
}));

const mockGetChatAccess = jest.fn(async (..._a: any[]) => ({ access: 'owner', exists: true }));
jest.mock('./digby.service', () => ({
  __esModule: true,
  default: { getChatAccess: (...a: any[]) => mockGetChatAccess(...a) },
}));
jest.mock('./platform/platform.service', () => ({ __esModule: true }));
jest.mock('./context.service', () => ({ __esModule: true, default: {} }));
jest.mock('./integrations/moonshot.integration', () => ({ __esModule: true, default: {} }));

const mockLoadAttachment = jest.fn();
const mockCombineAttachments = jest.fn((atts: any[]) => (atts.length ? atts[0] : undefined));
jest.mock('./upload.controller', () => ({
  __esModule: true,
  loadAttachment: (...a: any[]) => mockLoadAttachment(...a),
  combineAttachments: (...a: any[]) => mockCombineAttachments(...(a as [any[]])),
}));

const mockPersistChatUploads = jest.fn();
jest.mock('./chat-files.service', () => ({
  persistChatUploads: (...a: any[]) => mockPersistChatUploads(...a),
}));
jest.mock('./feedback/feedback.service', () => ({ FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('./langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('./integrations/qwen-kid.integration', () => ({ streamKidResponse: jest.fn(), generateKidStatus: jest.fn() }));
jest.mock('./mcp-search', () => ({ searchWithBrightData: jest.fn() }));
jest.mock('./browser-agent', () => ({ runBrowserAgentSession: jest.fn() }));
jest.mock('./org/org-quota.service', () => ({
  guardOrgSend: jest.fn(async () => {}),
}));

const mockDecideChatGate = jest.fn();
jest.mock('./chat-agent/chat-gate', () => ({
  decideChatGate: (...a: any[]) => mockDecideChatGate(...a),
  mapAttachmentForAgent: jest.fn(() => ({ userImages: [], documentText: '' })),
  chatWriteAccessGranted: jest.fn(() => true),
  chatReadAccessGranted: jest.fn(),
  streamAccessDeniedError: jest.fn(() => ({ message: 'Chat not found' })),
}));
const mockBuildIntegrationContext: jest.Mock = jest.fn(async () => ({ additionalContext: '', imessagePairedAgentId: null }));
jest.mock('./integration-context', () => ({
  buildIntegrationContext: (...a: any[]) => mockBuildIntegrationContext(...a),
  buildIntegrationContextBounded: jest.fn(async (build) => build()),
}));
const mockReserve = jest.fn(async (..._a: any[]): Promise<any> => ({ allowed: true, used: 1, limit: 5, remaining: 4 }));
const mockRefund = jest.fn(async (..._a: any[]) => {});
const mockAllowance = jest.fn(async (..._a: any[]): Promise<any> => ({ allowed: true, remaining: 4, limit: 5 }));
jest.mock('./rate-limit.service', () => ({
  checkDeepResearchQuota: jest.fn(),
  reserveDeepResearchQuota: (...a: any[]) => mockReserve(...a),
  deepResearchAllowance: (...a: any[]) => mockAllowance(...a),
  getDeepResearchDailyLimit: jest.fn(),
  getAllDeepResearchUsageToday: jest.fn(),
  invalidateLimitCache: jest.fn(),
  refundDeepResearchQuota: (...a: any[]) => mockRefund(...a),
  queuedCouncilQuotaDisabled: () => process.env.QUEUED_COUNCIL_QUOTA_DISABLED === '1',
}));
jest.mock('./coding/coding-data.service', () => ({ getChatCapability: jest.fn() }));

const mockIsChatBusy = jest.fn(async (..._a: any[]) => false);
jest.mock('./chat-agent/chat-busy', () => ({
  isChatBusy: (...a: any[]) => mockIsChatBusy(...a),
}));
jest.mock('./chat-agent/run-event-mirror', () => ({
  attachRemoteChatRun: jest.fn(),
  replayFinishedRemoteRun: jest.fn(async () => false),
}));
jest.mock('./coding/coding-stream.controller', () => ({
  __esModule: true,
  default: { streamRun: jest.fn() },
}));

const mockStartDetachedChatRun = jest.fn();
const mockPreemptMachineRun = jest.fn(async (..._a: any[]): Promise<{ preempted: boolean; freed: boolean }> => ({ preempted: false, freed: false }));
const mockNudgeQueueDrainSoon = jest.fn();
jest.mock('./chat-agent/chat-agent.service', () => ({
  startDetachedChatRun: (...a: any[]) => mockStartDetachedChatRun(...a),
  preemptMachineRunForUserMessage: (...a: any[]) => mockPreemptMachineRun(...a),
  nudgeQueueDrainSoon: (...a: any[]) => mockNudgeQueueDrainSoon(...a),
  chatAgentRunKey: jest.fn(() => 'agent-key'),
}));
const mockEnqueueChatMessage = jest.fn(async (..._a: any[]) => ({ id: 'pq-1', position: 1 }));
jest.mock('./chat-agent/message-queue.service', () => ({
  enqueueChatMessage: (...a: any[]) => mockEnqueueChatMessage(...a),
}));
jest.mock('./coding/live-runs', () => ({
  isRunActive: jest.fn(() => false),
  subscribeRun: jest.fn(() => () => {}),
}));

const mockResolveParkedQuestion = jest.fn();
jest.mock('./message-as-answer', () => ({
  resolveParkedQuestionWithOwnerText: (...a: any[]) => mockResolveParkedQuestion(...a),
}));

const mockPersistQuestionAnswerRow = jest.fn();
jest.mock('./question-answer-transcript', () => ({
  persistQuestionAnswerRow: (...a: any[]) => mockPersistQuestionAnswerRow(...a),
}));

const mockResolveSendMode = jest.fn();
jest.mock('./platform/send-mode', () => ({
  ...jest.requireActual('./platform/send-mode'),
  resolveSendMode: (...a: any[]) => mockResolveSendMode(...a),
}));
jest.mock('./platform/lane-depth', () => ({
  routeResearchLane: jest.fn(async (i: any) => ({ mode: i.mode, routing: i.routing, turnPlan: null, route: 'not_governed', why: 'test' })),
}));

import controller from './digby.controller';

const CHAT_ID = 'chat-q-1';

const mkReq = (over: any = {}): any => ({
  query: { message: 'follow-up question', mode: 'auto', chatId: CHAT_ID },
  user: { id: 'u1' },
  on: jest.fn(),
  ...over,
});
const mkRes = (): any => {
  const res: any = {
    statusCode: 200,
    frames: [] as string[],
    bodyJson: undefined as any,
    writableEnded: false,
    headersSent: false,
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((b: any) => { res.bodyJson = b; return res; }),
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    cookie: jest.fn(),
    write: jest.fn((chunk: string) => { res.frames.push(chunk); return true; }),
    end: jest.fn(() => { res.writableEnded = true; }),
  };
  return res;
};
const parsedEvents = (res: any): Array<{ type: string; data: any }> =>
  res.frames
    .map((f: string) => {
      try { return JSON.parse(f.replace(/^data:\s*/, '')); } catch { return null; }
    })
    .filter(Boolean);

beforeEach(() => {
  jest.clearAllMocks();
  mockDecideChatGate.mockReturnValue({ action: 'agent', councilMode: false });
  mockFindUser.mockResolvedValue({ isChild: false });
  mockGetChatAccess.mockResolvedValue({ access: 'owner', exists: true });
  mockIsChatBusy.mockResolvedValue(false);
  mockPreemptMachineRun.mockResolvedValue({ preempted: false, freed: false });
  mockStartDetachedChatRun.mockResolvedValue('run-key-1');
  mockEnqueueChatMessage.mockResolvedValue({ id: 'pq-1', position: 1 });
  mockReserve.mockResolvedValue({ allowed: true, used: 1, limit: 5, remaining: 4 });
  mockResolveParkedQuestion.mockResolvedValue({ resolved: false });
  mockPersistQuestionAnswerRow.mockResolvedValue('qa-msg-1');
  mockPersistChatUploads.mockResolvedValue(undefined);
  mockChatFileFindMany.mockResolvedValue([]);
  mockLoadAttachment.mockResolvedValue(null);
  mockBuildIntegrationContext.mockReset().mockResolvedValue({ additionalContext: '', imessagePairedAgentId: null });
  mockRefund.mockClear();
  mockResolveSendMode.mockResolvedValue({
    mode: 'thinking',
    routing: { level: 'thinking', reasonKey: 'default_ensemble', source: 'heuristic', reason: 'default', suggestCode: false },
    routingSource: 'auto_heuristic',
    autoOnly: false,
    autoRouted: true,
    segment: 'user',
    allowDeepResearch: true,
  });
});

describe('SSE routing ordering — NEVER emitted before queued / question_answered / lost-race', () => {
  it('busy chat → emits queued WITHOUT any preceding routing frame', async () => {
    mockIsChatBusy.mockResolvedValueOnce(true);
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    const evs = parsedEvents(res);
    expect(evs.map(e => e.type)).toEqual(['queued']);
    expect(evs[0].data).toEqual({ position: 1, id: 'pq-1' });
  });

  it('lost startDetachedChatRun race → emits queued WITHOUT any preceding routing frame', async () => {
    mockStartDetachedChatRun.mockResolvedValueOnce(null);
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    const evs = parsedEvents(res);
    expect(evs.map(e => e.type)).toEqual(['queued']);
  });

  it('auto-routed L3 demoted inside queueBusyMessage → emits queued WITHOUT any preceding routing frame', async () => {
    mockIsChatBusy.mockResolvedValueOnce(true);
    mockResolveSendMode.mockResolvedValueOnce({
      mode: 'deep_research',
      routing: { level: 'deep_research', reasonKey: 'research', source: 'heuristic', reason: 'deep', suggestCode: false },
      routingSource: 'auto_heuristic',
      autoOnly: false,
      autoRouted: true,
      segment: 'user',
      allowDeepResearch: true,
    });
    mockDecideChatGate.mockReturnValueOnce({ action: 'agent', councilMode: true });
    mockReserve.mockResolvedValueOnce({ allowed: false, used: 5, limit: 5, remaining: 0 });
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    const evs = parsedEvents(res);
    expect(evs.map(e => e.type)).toEqual(['queued']);
    expect(mockEnqueueChatMessage).toHaveBeenCalledWith(expect.objectContaining({ mode: 'thinking' }));
  });

  it('idle chat starting a run → emits routing ONCE after startDetachedChatRun succeeds', async () => {
    const res = mkRes();
    await controller.streamQuery(mkReq(), res, jest.fn());
    const evs = parsedEvents(res);
    expect(evs.filter(e => e.type === 'routing')).toHaveLength(1);
    expect(evs[0]).toMatchObject({ type: 'routing', data: { level: 'thinking' } });
  });
});

describe('attachment-only sends in streamQuery', () => {
  it('allows empty message when uploadIds are present (defaults prompt instead of HTTP 400)', async () => {
    mockLoadAttachment.mockResolvedValueOnce({
      type: 'image',
      filename: 'device-photo.jpg',
      mimeType: 'image/jpeg',
      base64: Buffer.from('fakejpg').toString('base64'),
    });
    const res = mkRes();
    await controller.streamQuery(
      mkReq({ query: { message: '', mode: 'auto', chatId: CHAT_ID, uploadId: 'up-img-1' } }),
      res,
      jest.fn(),
    );
    expect(res.statusCode).toBe(200);
    expect(mockStartDetachedChatRun).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Describe and analyze the attached file(s).',
        attachmentMeta: [{ filename: 'device-photo.jpg', type: 'image', uploadId: 'up-img-1' }],
      }),
    );
  });

  it('still rejects empty message with HTTP 400 when no uploadIds are attached', async () => {
    const res = mkRes();
    await controller.streamQuery(
      mkReq({ query: { message: '   ', mode: 'auto', chatId: CHAT_ID } }),
      res,
      jest.fn(),
    );
    expect(res.statusCode).toBe(400);
    expect(res.bodyJson).toEqual({ error: 'Message is required.' });
  });
});

describe('stream-parked-answer attachment preservation & persistChatUploads durability', () => {
  it('bound-awaits persistChatUploads BEFORE resolving parked question, passes grounded fileId note, persists metadata.attachments, and emits question_answered without routing', async () => {
    const callOrder: string[] = [];
    mockIsChatBusy.mockResolvedValueOnce(true);
    mockLoadAttachment.mockResolvedValueOnce({
      type: 'image',
      filename: 'battery-label.jpg',
      mimeType: 'image/jpeg',
      base64: Buffer.from('fakejpg').toString('base64'),
    });
    mockPersistChatUploads.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 15));
      callOrder.push('persistChatUploads:done');
    });
    mockChatFileFindMany.mockImplementationOnce(async () => {
      callOrder.push('chatFile.findMany');
      return [{ id: 'cf-label-1', filename: 'battery-label.jpg', mimeType: 'image/jpeg', uploadId: 'up-label-1' }];
    });
    mockResolveParkedQuestion.mockImplementationOnce(async () => {
      callOrder.push('resolveParkedQuestion');
      return { resolved: true, questionId: 'q-label-1', question: 'Please upload a photo of the battery label', via: 'local' };
    });
    mockPersistQuestionAnswerRow.mockResolvedValueOnce('msg-qa-99');

    const res = mkRes();
    await controller.streamQuery(
      mkReq({ query: { message: 'Here is the label photo', mode: 'auto', chatId: CHAT_ID, uploadId: 'up-label-1' } }),
      res,
      jest.fn(),
    );

    // 1. persistChatUploads finished BEFORE chatFile lookup and parked-question resolve
    expect(callOrder).toEqual(['persistChatUploads:done', 'chatFile.findMany', 'resolveParkedQuestion']);

    // 2. Resumed agent received grounded note naming the fileId + mimeType + fetch_image instruction
    const resolvedText = mockResolveParkedQuestion.mock.calls[0][0].text as string;
    expect(resolvedText).toContain('Here is the label photo');
    expect(resolvedText).toContain('battery-label.jpg');
    expect(resolvedText).toContain('fileId=cf-label-1');
    expect(resolvedText).toContain('image/jpeg');
    expect(resolvedText).toContain('fetch_image');

    // 3. Transcript row persisted with metadata.attachments so photos render on the user bubble
    expect(mockPersistQuestionAnswerRow).toHaveBeenCalledWith(expect.objectContaining({
      chatId: CHAT_ID,
      userId: 'u1',
      questionId: 'q-label-1',
      answer: 'Here is the label photo',
      origin: 'stream-parked-answer',
      attachments: [{ type: 'image', filename: 'battery-label.jpg', uploadId: 'up-label-1', mimeType: 'image/jpeg' }],
    }));

    // 4. Emitted question_answered with messageId + questionId and ZERO preceding routing frame
    const evs = parsedEvents(res);
    expect(evs).toEqual([
      { type: 'question_answered', data: { messageId: 'msg-qa-99', questionId: 'q-label-1' } },
    ]);
  });
});

describe('Wave 9A P1 #7 & P2 #11 — surviving uploadIds enqueue, buffered pre-run progress & Dig deeper quota refund', () => {
  it('P1 #7: partially expired uploads enqueue ONLY loadedOk ids (no duplicate drop annotation at drain)', async () => {
    mockIsChatBusy.mockResolvedValueOnce(true);
    mockLoadAttachment.mockImplementation(async (id: string) =>
      id === 'up-good'
        ? { type: 'image', filename: 'ok.jpg', mimeType: 'image/jpeg', base64: Buffer.from('ok').toString('base64') }
        : null);
    const res = mkRes();
    await controller.streamQuery(
      mkReq({ query: { message: 'look at both', mode: 'auto', chatId: CHAT_ID, uploadId: ['up-good', 'up-expired'] } }),
      res,
      jest.fn(),
    );
    expect(mockEnqueueChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      uploadIds: ['up-good'],
    }));
    const enqueuedContent = mockEnqueueChatMessage.mock.calls[0][0].content as string;
    expect(enqueuedContent).toContain('1 attachment(s) expired');
  });

  it('P2 #11: lost start race DISCARDS buffered integration progress before queued; admitted run flushes it AFTER routing', async () => {
    mockBuildIntegrationContext.mockImplementation(async ({ sendEvent }: any) => {
      sendEvent('progress', { stage: 'integrations', message: 'Checking Gmail...' });
      return { additionalContext: 'gmail ctx', imessagePairedAgentId: null };
    });
    mockStartDetachedChatRun.mockResolvedValueOnce(null);
    const resQueued = mkRes();
    await controller.streamQuery(
      mkReq({ query: { message: 'check my inbox', mode: 'auto', chatId: CHAT_ID } }),
      resQueued,
      jest.fn(),
    );
    expect(parsedEvents(resQueued).map((e) => e.type)).toEqual(['queued']);

    mockStartDetachedChatRun.mockResolvedValueOnce('run-key-ok');
    const resAdmitted = mkRes();
    await controller.streamQuery(
      mkReq({ query: { message: 'check my inbox', mode: 'auto', chatId: CHAT_ID } }),
      resAdmitted,
      jest.fn(),
    );
    const types = parsedEvents(resAdmitted).map((e) => e.type);
    expect(types[0]).toBe('routing');
    expect(types[1]).toBe('progress');
  });

  it('P2 #11: Dig deeper (escalation) losing start race REFUNDS reserved deep research quota before emitting ESCALATION_BUSY', async () => {
    const ESC_MSG_ID = '11111111-2222-4333-8444-555555555555';
    const prismaMod = require('../../config/database').default;
    prismaMod.crossModelMessage.findUnique = jest.fn(async () => ({
      id: ESC_MSG_ID,
      chatId: CHAT_ID,
      role: 'assistant',
      content: 'initial answer',
      createdAt: new Date(),
      metadata: { mode: 'thinking' },
    }));
    prismaMod.crossModelMessage.findFirst = jest.fn(async () => ({
      id: 'user-msg-1',
      chatId: CHAT_ID,
      role: 'user',
      content: 'original question',
      createdAt: new Date(Date.now() - 1000),
    }));
    mockDecideChatGate.mockReturnValueOnce({ action: 'agent', councilMode: true });
    mockReserve.mockResolvedValueOnce({ allowed: true, used: 1, limit: 5, remaining: 4 });
    mockStartDetachedChatRun.mockResolvedValueOnce(null);

    const res = mkRes();
    await controller.streamQuery(
      mkReq({ query: { message: 'original question', mode: 'deep_research', chatId: CHAT_ID, escalationOf: ESC_MSG_ID } }),
      res,
      jest.fn(),
    );
    expect(mockReserve).toHaveBeenCalledWith('u1');
    expect(mockRefund).toHaveBeenCalledWith('u1');
    const evs = parsedEvents(res);
    expect(evs).toEqual([
      expect.objectContaining({ type: 'error', data: expect.objectContaining({ code: 'ESCALATION_BUSY' }) }),
    ]);
  });
});
