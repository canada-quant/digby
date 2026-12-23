/**
 * Profile interview POST SSE + history persistence pins.
 *
 * Root cause: GET /api/digby/profile/stream serialized the entire conversation
 * history + JWT into the URL query string, hitting proxy 8 KB request-line
 * ceilings (HTTP 414) around turn 12-14 (earlier in French due to
 * percent-encoded accents). Furthermore, Express already decoded req.query so
 * decodeURIComponent() threw URIError on literal '%', post-flush stream errors
 * called next(error), and transcripts were never persisted across reloads.
 */

const mockStoreGet = jest.fn();
const mockStorePut = jest.fn();
const mockStoreDelete = jest.fn();

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn() },
    crossModelChat: { findUnique: jest.fn() },
    crossModelMessage: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
  },
}));
jest.mock('./memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...a),
  storePut: (...a: any[]) => mockStorePut(...a),
  storeDelete: (...a: any[]) => mockStoreDelete(...a),
}));
jest.mock('./digby.service', () => ({
  __esModule: true,
  default: { getChatAccess: jest.fn(async () => ({ access: 'owner', exists: true })) },
}));
jest.mock('./platform/platform.service', () => ({ __esModule: true }));

const mockGetUserMemory = jest.fn();
const mockUpdateMemoryFact = jest.fn();
jest.mock('./context.service', () => ({
  __esModule: true,
  default: {
    getUserMemory: (...a: any[]) => mockGetUserMemory(...a),
    updateMemoryFact: (...a: any[]) => mockUpdateMemoryFact(...a),
  },
}));

const mockProfileStream = jest.fn();
const mockProfileStreamContinuation = jest.fn();
jest.mock('./integrations/moonshot.integration', () => ({
  __esModule: true,
  default: {
    profileStream: (...a: any[]) => mockProfileStream(...a),
    profileStreamContinuation: (...a: any[]) => mockProfileStreamContinuation(...a),
  },
}));
jest.mock('./upload.controller', () => ({
  __esModule: true,
  loadAttachment: jest.fn(),
  combineAttachments: jest.fn(() => null),
  persistChatUploads: jest.fn(async () => {}),
}));
jest.mock('./feedback/feedback.service', () => ({ FEEDBACK_TYPES: ['positive', 'negative'] }));
jest.mock('./langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('./integrations/qwen-kid.integration', () => ({
  streamKidResponse: jest.fn(async () => {}),
  generateKidStatus: jest.fn(async () => ''),
}));
jest.mock('./mcp-search', () => ({ searchWithBrightData: jest.fn(async () => []) }));
jest.mock('./browser-agent', () => ({ runBrowserAgentSession: jest.fn() }));
jest.mock('./chat-agent/chat-gate', () => ({
  decideChatGate: jest.fn(),
  mapAttachmentForAgent: jest.fn(() => ({ userImages: [], documentText: '' })),
  chatWriteAccessGranted: jest.fn(() => true),
  chatReadAccessGranted: jest.fn(),
  streamAccessDeniedError: jest.fn(),
}));
jest.mock('./guest-location', () => ({
  buildGuestLocationBlock: jest.fn(async () => undefined),
  buildSignedInLocationBlock: jest.fn(async () => undefined),
}));
jest.mock('./integration-context', () => ({
  buildIntegrationContext: jest.fn(async () => ({ additionalContext: '', imessagePairedAgentId: null })),
  buildIntegrationContextBounded: jest.fn(async (build: any) => build()),
}));

import controller from './digby.controller';
import {
  buildUpdatedProfileInterviewState,
  parseProfileHistoryQuery,
  sanitizeProfileHistory,
  windowProfileHistoryForModel,
} from './profile-interview';

function mkRes(): any {
  const listeners: Record<string, Function[]> = {};
  const res: any = {
    frames: [] as string[],
    bodyJson: null as any,
    statusCode: 200,
    writableEnded: false,
    status: jest.fn((c: number) => { res.statusCode = c; return res; }),
    json: jest.fn((obj: any) => { res.bodyJson = obj; res.writableEnded = true; return res; }),
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    write: jest.fn((chunk: string) => { res.frames.push(chunk); return true; }),
    end: jest.fn(() => { res.writableEnded = true; }),
    on: jest.fn((ev: string, fn: Function) => { (listeners[ev] = listeners[ev] || []).push(fn); }),
  };
  return res;
}

function parseSseFrames(res: any): Array<{ type: string; data: any }> {
  return res.frames
    .flatMap((f: string) => f.split('\n'))
    .filter((l: string) => l.startsWith('data: '))
    .map((l: string) => JSON.parse(l.slice(6)));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetUserMemory.mockResolvedValue({});
  mockUpdateMemoryFact.mockResolvedValue(undefined);
  mockStoreGet.mockResolvedValue(null);
  mockStorePut.mockResolvedValue(undefined);
  mockStoreDelete.mockResolvedValue(undefined);
});

describe('profile-interview pure helpers (ticket 04343d31)', () => {
  it('parseProfileHistoryQuery keeps history containing literal % signs (Express already decoded query)', () => {
    const raw = JSON.stringify([
      { role: 'user', content: 'Je veux 100% de réponses courtes à 50% de temps.' },
      { role: 'assistant', content: 'Parfait, 100% clair !' },
    ]);
    const parsed = parseProfileHistoryQuery(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].content).toContain('100%');
    // Also still handles double-encoded legacy callers
    expect(parseProfileHistoryQuery(encodeURIComponent(raw))).toHaveLength(2);
  });

  it('sanitizeProfileHistory strips NUL bytes, drops invalid entries, and caps stored turns', () => {
    const dirty = [
      { role: 'user', content: 'hello\u0000world' },
      { role: 'system', content: 'ignored' },
      { role: 'assistant', content: '   ' },
      null,
      { role: 'assistant', content: 'ok' },
    ];
    expect(sanitizeProfileHistory(dirty)).toEqual([
      { role: 'user', content: 'helloworld' },
      { role: 'assistant', content: 'ok' },
    ]);
  });

  it('windowProfileHistoryForModel bounds long histories to the most recent turns', () => {
    const turns = Array.from({ length: 60 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${i}: ${'é'.repeat(200)}`,
    }));
    const windowed = windowProfileHistoryForModel(turns, 10, 100_000);
    expect(windowed).toHaveLength(10);
    expect(windowed[0].content).toContain('Turn 50:');
    expect(windowed[9].content).toContain('Turn 59:');
  });

  it('buildUpdatedProfileInterviewState promotes completed setup interviews to continuation mode', () => {
    const state = buildUpdatedProfileInterviewState({
      history: [{ role: 'user', content: 'Salut' }],
      userMessage: 'Réponses courtes',
      assistantMessage: 'C’est noté !',
      mode: 'setup',
      profileComplete: true,
    });
    expect(state.mode).toBe('continuation');
    expect(state.profileComplete).toBe(true);
    expect(state.messages).toHaveLength(3);
  });
});

describe('POST /profile/stream & /profile/history (ticket 04343d31)', () => {
  it('handles a 20-turn French interview (>16 KB JSON body) over POST SSE, saves facts, and persists transcript', async () => {
    const longHistory = Array.from({ length: 20 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Échange #${i + 1} en français avec accents (éàèêçôîù) : ${'résumé détaillé de profil '.repeat(35)}`,
    }));
    expect(JSON.stringify(longHistory).length).toBeGreaterThan(16_000);

    mockProfileStream.mockImplementation(async function* () {
      yield 'Merci Alex, c’est très clair !';
      yield '\n\n[MEMORY:response_style=courte et directe]\n[PROFILE_COMPLETE]';
    });

    const req: any = {
      method: 'POST',
      user: { id: 'u-profile-1' },
      body: {
        message: 'Définitivement courte, claire et droit au but à 100%',
        mode: 'setup',
        history: longHistory,
      },
      query: {},
    };
    const res = mkRes();
    const next = jest.fn();

    await controller.profileStream(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.flushHeaders).toHaveBeenCalledTimes(1);
    expect(mockProfileStream).toHaveBeenCalledWith(
      'Définitivement courte, claire et droit au but à 100%',
      expect.arrayContaining([expect.objectContaining({ role: 'user' })]),
    );
    expect(mockUpdateMemoryFact).toHaveBeenCalledWith('u-profile-1', 'response_style', 'courte et directe');

    const frames = parseSseFrames(res);
    const complete = frames.find((f) => f.type === 'complete');
    expect(complete?.data).toEqual({
      message: 'Merci Alex, c’est très clair !',
      factsExtracted: { response_style: 'courte et directe' },
      profileComplete: true,
    });

    expect(mockStorePut).toHaveBeenCalledWith(
      ['u-profile-1', 'profile-interview'],
      'state',
      expect.objectContaining({
        mode: 'continuation',
        profileComplete: true,
        messages: expect.arrayContaining([
          { role: 'user', content: 'Définitivement courte, claire et droit au but à 100%' },
          { role: 'assistant', content: 'Merci Alex, c’est très clair !' },
        ]),
      }),
    );
  });

  it('returns JSON 400 before flushing SSE headers when message is blank', async () => {
    const req: any = { method: 'POST', user: { id: 'u-1' }, body: { message: '   ' }, query: {} };
    const res = mkRes();
    await controller.profileStream(req, res, jest.fn());
    expect(res.statusCode).toBe(400);
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(res.bodyJson).toEqual({ error: 'Message is required.' });
  });

  it('emits an SSE error event (never calls next) if an error occurs after headers are flushed', async () => {
    mockProfileStreamContinuation.mockImplementation(async function* () {
      yield 'Début…';
      throw new Error('upstream boom');
    });
    const req: any = {
      method: 'POST',
      user: { id: 'u-1' },
      body: { message: 'Mise à jour', mode: 'continuation', history: [] },
      query: {},
    };
    const res = mkRes();
    const next = jest.fn();

    await controller.profileStream(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.writableEnded).toBe(true);
    const frames = parseSseFrames(res);
    expect(frames.some((f) => f.type === 'error')).toBe(true);
  });

  it('GET/DELETE /profile/history round-trip persisted interview state', async () => {
    mockStoreGet.mockResolvedValueOnce({
      mode: 'continuation',
      messages: [
        { role: 'user', content: 'Français stp' },
        { role: 'assistant', content: 'Bien sûr !' },
      ],
      profileComplete: true,
      updatedAt: '2026-12-23T15:30:00.000Z',
    });

    const getRes = mkRes();
    await controller.getProfileHistory({ user: { id: 'u-profile-1' } } as any, getRes, jest.fn());
    expect(getRes.bodyJson).toEqual({
      success: true,
      data: {
        mode: 'continuation',
        messages: [
          { role: 'user', content: 'Français stp' },
          { role: 'assistant', content: 'Bien sûr !' },
        ],
        profileComplete: true,
        updatedAt: '2026-12-23T15:30:00.000Z',
      },
    });

    const delRes = mkRes();
    await controller.clearProfileHistory({ user: { id: 'u-profile-1' } } as any, delRes, jest.fn());
    expect(mockStoreDelete).toHaveBeenCalledWith(['u-profile-1', 'profile-interview'], 'state');
    expect(delRes.bodyJson).toEqual({ success: true });
  });
});
