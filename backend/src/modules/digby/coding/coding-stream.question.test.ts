/**
 * Direct unit tests for POST /coding/questions/:questionId structured `{ answers }`
 * support (live pending and durable-fallback paths) + lazy confirm-pending import.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));

const mockGetSessionForUser = jest.fn();
jest.mock('./coding-data.service', () => ({
  getSessionForUser: (...a: any[]) => mockGetSessionForUser(...a),
  updateSessionState: jest.fn(async () => {}),
  ensureChatWorkspaceState: jest.fn(async () => null),
  appendCodingMessage: jest.fn(async () => ({ id: 'msg-1' })),
  CLAIMABLE_ROW_FRESH_MS: 15 * 60 * 1000,
}));

const mockGetQuestionPendingSession = jest.fn();
const mockPublishQuestionResolution = jest.fn();
jest.mock('./session-run-lock', () => ({
  isSessionRunLocked: jest.fn(async () => false),
  requestRunCancel: jest.fn(async () => {}),
  pushSteerMessage: jest.fn(async () => {}),
  getApprovalPendingSession: jest.fn(async () => null),
  publishApprovalResolution: jest.fn(async () => {}),
  getQuestionPendingSession: (...a: any[]) => mockGetQuestionPendingSession(...a),
  publishQuestionResolution: (...a: any[]) => mockPublishQuestionResolution(...a),
}));

const mockLoadDurablePending = jest.fn();
const mockMarkDurableResolved = jest.fn();
const mockCurrentIdForFingerprint = jest.fn();
jest.mock('./pending-durable', () => ({
  loadDurablePending: (...a: any[]) => mockLoadDurablePending(...a),
  markDurableResolved: (...a: any[]) => mockMarkDurableResolved(...a),
  currentIdForFingerprint: (...a: any[]) => mockCurrentIdForFingerprint(...a),
}));

const mockReadConfirmPendingForChats = jest.fn();
jest.mock('../confirm-pending', () => ({
  readConfirmPendingForChats: (...a: any[]) => mockReadConfirmPendingForChats(...a),
}));

const mockPersistQuestionAnswerRow = jest.fn();
jest.mock('../question-answer-transcript', () => ({
  persistQuestionAnswerRow: (...a: any[]) => mockPersistQuestionAnswerRow(...a),
}));

jest.mock('./run-state', () => ({
  queueAgentRun: jest.fn(),
  getActiveRunForSession: jest.fn(async () => null),
  getLatestRunForSession: jest.fn(async () => null),
  getAgentEventsAfter: jest.fn(async () => []),
  SessionBusyError: class SessionBusyError extends Error {},
}));

jest.mock('./schedule.service', () => ({
  __esModule: true,
  consumeCapSkipNotice: jest.fn(async () => 0),
  restoreCapSkipNotice: jest.fn(async () => {}),
}));

import streamController from './coding-stream.controller';

function makeRes() {
  const res: any = { statusCode: 200, body: undefined as any };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((payload: any) => {
    res.body = payload;
    return res;
  });
  return res;
}

describe('POST /coding/questions/:questionId — structured { answers } support', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSessionForUser.mockResolvedValue({ id: 'sess-1', userId: 'u-1' });
    mockPersistQuestionAnswerRow.mockResolvedValue(undefined);
    mockCurrentIdForFingerprint.mockResolvedValue(null);
  });

  it('resolves a live batched question from structured { answers } and persists transcript row', async () => {
    mockGetQuestionPendingSession.mockResolvedValue('sess-1');
    const questions = [
      {
        id: 'db',
        header: 'Database',
        question: 'Which DB?',
        labels: ['Postgres (Recommended)', 'SQLite'],
        details: [{ label: 'Postgres (Recommended)', recommended: true }, { label: 'SQLite' }],
        multiSelect: false,
        recommendedIndex: 0,
      },
      {
        id: 'features',
        header: 'Features',
        question: 'Which modules?',
        labels: ['Auth', 'Billing'],
        details: [{ label: 'Auth' }, { label: 'Billing' }],
        multiSelect: true,
      },
    ];
    mockReadConfirmPendingForChats.mockResolvedValue(
      new Map([
        [
          'sess-1',
          {
            kind: 'question',
            id: 'q-live-1',
            question: 'Database: Which DB? | Features: Which modules?',
            options: [],
            questions,
            ts: 100,
          },
        ],
      ]),
    );

    const req: any = {
      user: { id: 'u-1' },
      params: { questionId: 'q-live-1' },
      body: { answers: { db: 'Postgres (Recommended)', features: ['Auth', 'Billing'] } },
    };
    const res = makeRes();
    await streamController.postQuestion(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(mockPublishQuestionResolution).toHaveBeenCalledWith(
      'sess-1',
      'q-live-1',
      '- Database (Which DB?): Postgres (Recommended)\n- Features (Which modules?): Auth, Billing',
    );
    expect(mockPersistQuestionAnswerRow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'sess-1',
        userId: 'u-1',
        questionId: 'q-live-1',
        answers: { db: 'Postgres (Recommended)', features: ['Auth', 'Billing'] },
      }),
    );
  });

  it('resolves a durable-fallback question from structured { answers }', async () => {
    mockGetQuestionPendingSession.mockResolvedValue(null);
    mockLoadDurablePending.mockResolvedValue({
      sessionId: 'sess-2',
      status: 'pending',
      fingerprint: 'fp-1',
    });
    mockReadConfirmPendingForChats.mockResolvedValue(new Map());

    const req: any = {
      user: { id: 'u-1' },
      params: { questionId: 'q-durable-1' },
      body: { answers: { style: 'Minimalist' } },
    };
    const res = makeRes();
    await streamController.postQuestion(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(mockMarkDurableResolved).toHaveBeenCalledWith('question', 'q-durable-1', 'answered', '- style: Minimalist');
    expect(mockPublishQuestionResolution).toHaveBeenCalledWith('sess-2', 'q-durable-1', '- style: Minimalist');
    expect(mockPersistQuestionAnswerRow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'sess-2',
        questionId: 'q-durable-1',
        answers: { style: 'Minimalist' },
      }),
    );
  });

  it('rejects empty { answers: {} } without answer text with HTTP 400', async () => {
    const req: any = {
      user: { id: 'u-1' },
      params: { questionId: 'q-empty' },
      body: { answers: {} },
    };
    const res = makeRes();
    await streamController.postQuestion(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'answer is required' });
    expect(mockPublishQuestionResolution).not.toHaveBeenCalled();
  });
});
