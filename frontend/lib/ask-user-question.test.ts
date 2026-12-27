import { describe, it, expect } from 'vitest';
import {
  pendingQuestionFromEvent,
  pendingQuestionFromConfirmation,
  composeMultiSelectAnswer,
  formatStructuredAnswers,
  recommendedDefaultsForQuestion,
} from './ask-user-question';

describe('pendingQuestionFromEvent', () => {
  it('reads a legacy labels-only question unchanged (no details, single pick)', () => {
    const q = pendingQuestionFromEvent({ questionId: 'q1', question: 'Which city?', options: ['Toronto', 'Montreal'], expiresAt: 5 }, 0);
    expect(q).toEqual({ questionId: 'q1', question: 'Which city?', options: ['Toronto', 'Montreal'], expiresAt: 5 });
  });

  it('aligns descriptions with the labels and keeps multiSelect', () => {
    const q = pendingQuestionFromEvent({
      questionId: 'q2', question: 'Which style?', options: ['Playful', 'Minimal', 'Retro'], multiSelect: true,
      optionDetails: [{ label: 'Minimal', description: 'one-colour line mark' }, { label: 'Playful', description: 'cartoon pup' }, { label: 'Retro' }],
    }, 1000);
    expect(q.optionDetails).toEqual([
      { label: 'Playful', description: 'cartoon pup' },
      { label: 'Minimal', description: 'one-colour line mark' },
      { label: 'Retro' },
    ]);
    expect(q.multiSelect).toBe(true);
    expect(q.expiresAt).toBe(1000 + 3_600_000);
  });

  it('drops multiSelect on a one-option question and tolerates junk', () => {
    expect(pendingQuestionFromEvent({ questionId: 'q3', question: 'Go?', options: ['Yes'], multiSelect: true }, 0).multiSelect).toBeUndefined();
    const q = pendingQuestionFromEvent(null, 0);
    expect(q.options).toEqual([]);
    expect(q.optionDetails).toBeUndefined();
  });

  it('preserves recommended flags and batched structured questions (1–5)', () => {
    const q = pendingQuestionFromEvent({
      questionId: 'q-batch',
      question: 'Poster style?',
      options: ['Editorial', 'Playful'],
      questions: [
        {
          id: 'style',
          header: 'Style',
          question: 'Poster style?',
          options: ['Editorial', 'Playful'],
          optionDetails: [
            { label: 'Editorial', description: 'Clean Swiss typography', recommended: true },
            { label: 'Playful', description: 'Illustrated & vibrant' },
          ],
        },
        {
          id: 'channels',
          header: 'Channels',
          question: 'Where will you publish?',
          options: ['Print', 'Instagram', 'Web'],
          multiSelect: true,
          recommendedIndex: 0,
        },
      ],
      expiresAt: 9999,
    }, 0);

    expect(q.questions).toHaveLength(2);
    expect(q.questions?.[0]).toEqual({
      id: 'style',
      header: 'Style',
      question: 'Poster style?',
      options: ['Editorial', 'Playful'],
      optionDetails: [
        { label: 'Editorial', description: 'Clean Swiss typography', recommended: true },
        { label: 'Playful', description: 'Illustrated & vibrant' },
      ],
    });
    expect(q.questions?.[1]?.multiSelect).toBe(true);
    expect(q.questions?.[1]?.optionDetails?.[0]).toEqual({ label: 'Print', recommended: true });

    const defaults = recommendedDefaultsForQuestion(q);
    expect(defaults).toEqual({
      answer: 'Style: Editorial\nChannels: Print',
      answers: { style: 'Editorial', channels: 'Print' },
    });
  });

  it('rehydrates structured pending questions from /confirmations/pending rows', () => {
    const q = pendingQuestionFromConfirmation({
      id: 'q-rehydrate',
      question: 'Which format?',
      options: ['PDF', 'Slides'],
      optionDetails: [{ label: 'PDF', recommended: true }, { label: 'Slides' }],
      questions: [
        {
          id: 'format',
          header: 'Format',
          question: 'Which format?',
          options: ['PDF', 'Slides'],
          optionDetails: [{ label: 'PDF', recommended: true }, { label: 'Slides' }],
        },
      ],
      expiresAt: 42_000,
    }, 0);
    expect(q.questionId).toBe('q-rehydrate');
    expect(q.optionDetails?.[0]?.recommended).toBe(true);
    expect(q.questions?.[0]?.header).toBe('Format');
  });

  it('parses the backend parseAskUserQuestions wire shape ({ labels, details, recommendedIndex }) verbatim', () => {
    const q = pendingQuestionFromEvent({
      questionId: 'q-wire',
      question: 'Style: Pick style | Channels: Pick channels',
      options: [],
      questions: [
        {
          id: 'style',
          header: 'Style',
          question: 'Pick style',
          labels: ['Editorial (Recommended)', 'Playful'],
          details: [
            { label: 'Editorial (Recommended)', description: 'Swiss grid', recommended: true },
            { label: 'Playful', description: 'Bold art' },
          ],
          multiSelect: false,
          recommendedIndex: 0,
        },
        {
          id: 'channels',
          header: 'Channels',
          question: 'Pick channels',
          labels: ['Print (Recommended)', 'Web'],
          details: [
            { label: 'Print (Recommended)', recommended: true },
            { label: 'Web' },
          ],
          multiSelect: true,
          recommendedIndex: 0,
        },
      ],
      expiresAt: 99_000,
    }, 0);

    expect(q.questions).toHaveLength(2);
    expect(q.questions?.[0]?.options).toEqual(['Editorial (Recommended)', 'Playful']);
    expect(q.questions?.[0]?.optionDetails?.[0]?.recommended).toBe(true);
    expect(q.questions?.[1]?.multiSelect).toBe(true);
    expect(recommendedDefaultsForQuestion(q)).toEqual({
      answer: 'Style: Editorial (Recommended)\nChannels: Print (Recommended)',
      answers: { style: 'Editorial (Recommended)', channels: 'Print (Recommended)' },
    });
  });

  it('returns null defaults when any batched question lacks a recommended option', () => {
    const q = pendingQuestionFromEvent({
      questionId: 'q-norec',
      questions: [
        { id: 'a', header: 'A', question: 'Pick A', options: ['1', '2'], recommendedIndex: 0 },
        { id: 'b', header: 'B', question: 'Pick B', options: ['X', 'Y'] },
      ],
    }, 0);
    expect(recommendedDefaultsForQuestion(q)).toBeNull();
  });
});

describe('composeMultiSelectAnswer & formatStructuredAnswers', () => {
  it('joins picks in option order, with the typed note after them', () => {
    expect(composeMultiSelectAnswer(['A', 'B', 'C'], new Set(['C', 'A']), '')).toBe('A, C');
    expect(composeMultiSelectAnswer(['A', 'B'], new Set(['B']), ' keep it teal ')).toBe('B — keep it teal');
    expect(composeMultiSelectAnswer(['A'], new Set(), 'just type')).toBe('just type');
    expect(composeMultiSelectAnswer(['A'], new Set(), '  ')).toBe('');
  });

  it('formats multi-question batch answers deterministically by header/question order', () => {
    const formatted = formatStructuredAnswers(
      [
        { id: 'tone', header: 'Tone', question: 'What tone?', options: ['Formal', 'Warm'] },
        { id: 'extras', question: 'Include sections?', options: ['Budget', 'Timeline'], multiSelect: true },
      ],
      { tone: 'Warm', extras: ['Budget', 'Timeline'] },
    );
    expect(formatted).toBe('Tone: Warm\nInclude sections?: Budget, Timeline');
  });

  it('deduplicates colliding question IDs strictly with suffix loops (never produces ["q2", "q2"])', () => {
    const q1 = pendingQuestionFromEvent({
      questionId: 'q-dup-1',
      questions: [
        { id: 'q2', question: 'First?', options: ['A', 'B'] },
        { id: 'q2', question: 'Second?', options: ['C', 'D'] },
        { question: 'Third?', options: ['E', 'F'] },
      ],
    }, 0);
    expect(q1.questions?.map((item) => item.id)).toEqual(['q2', 'q2_2', 'q3']);

    const q2 = pendingQuestionFromEvent({
      questionId: 'q-dup-2',
      questions: [
        { id: 'q2', question: 'First?', options: ['A', 'B'] },
        { question: 'Second (missing id collides with q2)?', options: ['C', 'D'] },
      ],
    }, 0);
    const ids = q2.questions?.map((item) => item.id) ?? [];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(['q2', 'q2_2']);
  });

  it('rehydrates 1-question structured confirmations with empty/missing top-level options while preserving multiSelect', () => {
    const qEmpty = pendingQuestionFromConfirmation({
      id: 'q-single-struct-1',
      question: 'Pick modules',
      options: [],
      questions: [
        {
          id: 'mods',
          header: 'Modules',
          question: 'Pick modules',
          options: ['Auth', 'Billing', 'Analytics'],
          multiSelect: true,
        },
      ],
      expiresAt: 12_345,
    }, 0);
    expect(qEmpty.options).toEqual(['Auth', 'Billing', 'Analytics']);
    expect(qEmpty.multiSelect).toBe(true);

    const qMissing = pendingQuestionFromConfirmation({
      id: 'q-single-struct-2',
      question: 'Pick channels',
      questions: [
        {
          id: 'ch',
          question: 'Pick channels',
          labels: ['Email', 'Slack'],
          multiSelect: true,
        } as any,
      ],
    }, 0);
    expect(qMissing.options).toEqual(['Email', 'Slack']);
    expect(qMissing.multiSelect).toBe(true);
  });

  it('formatStructuredAnswers ignores inherited Object.prototype keys', () => {
    const formatted = formatStructuredAnswers(
      [{ id: 'toString', header: 'Proto', question: 'Inherited?', options: ['A'] }],
      {},
    );
    expect(formatted).toBe('');
  });
});
