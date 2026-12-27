/**
 * Question-answer transcript persistence unit tests:
 *  - persistQuestionAnswerRow: writes user-role row carrying Q&A pair metadata
 *    and optional attachments (including attachment-only parked answers),
 *    idempotent per questionId, best-effort (never throws).
 *  - questionAnswerHistoryPrefix: model-context note derived from metadata.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  crossModelMessage: { findFirst: jest.fn(), create: jest.fn() },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import { persistQuestionAnswerRow, questionAnswerHistoryPrefix, QUESTION_ANSWER_ROW_KIND, type QuestionAnswerOrigin } from './question-answer-transcript';

const row = (over: Partial<Parameters<typeof persistQuestionAnswerRow>[0]> = {}): Parameters<typeof persistQuestionAnswerRow>[0] => ({
  chatId: 'chat-1',
  questionId: 'q-1',
  question: 'Proceed with the release now?',
  answer: 'yes — go ahead',
  origin: 'chat-card' as QuestionAnswerOrigin,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.crossModelMessage.findFirst.mockResolvedValue(null);
  mockPrisma.crossModelMessage.create.mockImplementation(async () => ({ id: 'row-1' }));
});

describe('persistQuestionAnswerRow', () => {
  it('writes a user-role row carrying the Q&A pair metadata', async () => {
    const id = await persistQuestionAnswerRow(row());
    expect(id).toBe('row-1');
    expect(mockPrisma.crossModelMessage.create).toHaveBeenCalledTimes(1);
    const { data } = mockPrisma.crossModelMessage.create.mock.calls[0][0];
    expect(data.chatId).toBe('chat-1');
    expect(data.role).toBe('user');
    expect(data.content).toBe('yes — go ahead');
    expect(data.metadata.kind).toBe(QUESTION_ANSWER_ROW_KIND);
    expect(data.metadata.questionId).toBe('q-1');
    expect(data.metadata.question).toBe('Proceed with the release now?');
    expect(data.metadata.origin).toBe('chat-card');
    expect(data.metadata.userId).toBe(undefined);
  });

  it('is idempotent per questionId — an existing row means no second write', async () => {
    mockPrisma.crossModelMessage.findFirst.mockResolvedValueOnce({ id: 'already-there' });
    const id = await persistQuestionAnswerRow(row());
    expect(id).toBeNull();
    expect(mockPrisma.crossModelMessage.create).not.toHaveBeenCalled();
    const where = mockPrisma.crossModelMessage.findFirst.mock.calls[0][0].where;
    expect(where.chatId).toBe('chat-1');
    expect(where.role).toBe('user');
    expect(where.AND).toEqual([
      { metadata: { path: ['kind'], equals: QUESTION_ANSWER_ROW_KIND } },
      { metadata: { path: ['questionId'], equals: 'q-1' } },
    ]);
  });

  it('caps the answer at 8000 chars and the question at 400', async () => {
    await persistQuestionAnswerRow(row({ answer: 'a'.repeat(9000), question: 'q'.repeat(900) }));
    const { data } = mockPrisma.crossModelMessage.create.mock.calls[0][0];
    expect(data.content.length).toBe(8000);
    expect((data.metadata.question as string).length).toBe(400);
  });

  it('skips invalid input (no chatId / questionId / blank answer without attachments) without a DB read', async () => {
    expect(await persistQuestionAnswerRow(row({ chatId: '' }))).toBeNull();
    expect(await persistQuestionAnswerRow(row({ questionId: '' }))).toBeNull();
    expect(await persistQuestionAnswerRow(row({ answer: '   ' }))).toBeNull();
    expect(mockPrisma.crossModelMessage.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.crossModelMessage.create).not.toHaveBeenCalled();
  });

  it('persists metadata.attachments when provided (stream-parked-answer photos/files) and supports attachment-only answers', async () => {
    const attachments = [
      { type: 'image', filename: 'label-photo.jpg', uploadId: 'up-d1', mimeType: 'image/jpeg' },
    ];
    const id = await persistQuestionAnswerRow(row({ answer: '', attachments, origin: 'stream-parked-answer' }));
    expect(id).toBe('row-1');
    const { data } = mockPrisma.crossModelMessage.create.mock.calls[0][0];
    expect(data.metadata.attachments).toEqual(attachments);
    expect(data.metadata.origin).toBe('stream-parked-answer');
  });

  it('a prisma failure is best-effort: null, never a throw', async () => {
    mockPrisma.crossModelMessage.findFirst.mockRejectedValueOnce(new Error('db down'));
    await expect(persistQuestionAnswerRow(row())).resolves.toBeNull();
    mockPrisma.crossModelMessage.create.mockRejectedValueOnce(new Error('insert failed'));
    await expect(persistQuestionAnswerRow(row())).resolves.toBeNull();
  });
});

describe('questionAnswerHistoryPrefix', () => {
  it('returns the note naming the question for a question-answer row', () => {
    const note = questionAnswerHistoryPrefix({ kind: QUESTION_ANSWER_ROW_KIND, questionId: 'q-1', question: 'Deploy now?' });
    expect(note).toContain('Deploy now?');
    expect(note).toContain('answer to the question you asked');
    expect(note!.startsWith('[System note')).toBe(true);
  });

  it('generic form when the row carries no question text', () => {
    const note = questionAnswerHistoryPrefix({ kind: QUESTION_ANSWER_ROW_KIND, questionId: 'q-1', question: '' });
    expect(note).toContain('a question you asked in a previous turn');
    expect(note).not.toContain(': "');
  });

  it('null for non-question-answer metadata, null/undefined, and non-objects', () => {
    expect(questionAnswerHistoryPrefix(null)).toBeNull();
    expect(questionAnswerHistoryPrefix(undefined)).toBeNull();
    expect(questionAnswerHistoryPrefix('nope')).toBeNull();
    expect(questionAnswerHistoryPrefix({ kind: 'other_kind' })).toBeNull();
    expect(questionAnswerHistoryPrefix({ origin: 'agent' })).toBeNull();
  });
});
