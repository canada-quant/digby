import {
  parseAskUserOptions, parseAskUserQuestions, formatAskUserBatchAnswers, ASK_USER_MAX_QUESTIONS,
} from './ask-user-options';

/** ask_user quick picks (2026-10-20): labels + optional one-line descriptions for creative-direction asks. */
describe('parseAskUserOptions', () => {
  it('keeps plain labels as they are', () => {
    expect(parseAskUserOptions(['Toronto', 'Montreal'])).toEqual({ labels: ['Toronto', 'Montreal'], details: [{ label: 'Toronto' }, { label: 'Montreal' }] });
  });

  it('splits "Label — description" on an em or en dash only; a plain " - " stays part of the label', () => {
    const r = parseAskUserOptions(['Playful — cartoon pup, bright colours', 'Minimal – one-colour line mark', 'Retro - 70s badge', '9 am - 5 pm', '2-3 days']);
    expect(r.labels).toEqual(['Playful', 'Minimal', 'Retro - 70s badge', '9 am - 5 pm', '2-3 days']);
    expect(r.details[0]).toEqual({ label: 'Playful', description: 'cartoon pup, bright colours' });
    expect(r.details[2]).toEqual({ label: 'Retro - 70s badge' });
  });

  it('accepts {label, description} objects; drops blanks and EXACT duplicates only; caps at 6; never cuts a label', () => {
    const long = 'Refactor the payment module into three services and migrate the ledger tables in one release window';
    const r = parseAskUserOptions([{ label: 'A', description: 'first' }, '', null, 'A', 'a', 'Toronto - Montreal', 'Toronto - Ottawa', long, 'G']);
    expect(r.labels).toEqual(['A', 'a', 'Toronto - Montreal', 'Toronto - Ottawa', long, 'G']);
    expect(r.details[0]).toEqual({ label: 'A', description: 'first' });
  });

  it('returns nothing for a missing / non-array value', () => {
    expect(parseAskUserOptions(undefined)).toEqual({ labels: [], details: [] });
    expect(parseAskUserOptions('Yes')).toEqual({ labels: [], details: [] });
  });
});

describe('parseAskUserQuestions — multi-question batches, (Recommended) tagging & collision-safe labels', () => {
  it('keeps single-question calls backward-compatible', () => {
    const res = parseAskUserQuestions({ question: 'Deploy target?', options: ['Staging', 'Prod'], multiSelect: false });
    expect('error' in res).toBe(false);
    if (!('error' in res)) {
      expect(res.mode).toBe('single');
      expect(res.questions).toHaveLength(1);
      expect(res.questions[0].labels).toEqual(['Staging', 'Prod']);
    }
  });

  it('parses 1–5 batched questions with automatic (Recommended) tagging (no double-tag) and collision-safe option labels', () => {
    const res = parseAskUserQuestions({
      questions: [
        {
          id: 'db',
          header: 'Database',
          question: 'Which DB?',
          options: [
            { label: 'Postgres (Recommended)', description: 'Primary relational store' },
            { label: 'SQLite', description: 'Embedded local DB' },
          ],
        },
        {
          id: 'cache',
          header: 'Cache',
          question: 'Caching strategy?',
          recommendedIndex: 1,
          options: [
            { label: 'Redis', description: 'Cluster mode' },
            { label: 'redis', description: 'Single-node managed' },
            { label: 'Redis', description: 'Sentinel HA' },
          ],
        },
      ],
    });
    expect('error' in res).toBe(false);
    if (!('error' in res)) {
      expect(res.mode).toBe('batch');
      expect(res.questions).toHaveLength(2);
      // Already tagged "(Recommended)" is normalized without double-tagging!
      expect(res.questions[0].labels).toEqual(['Postgres (Recommended)', 'SQLite']);
      expect(res.questions[0].recommendedIndex).toBe(0);
      // Case-insensitive collision disambiguated cleanly and index 1 tagged (Recommended)!
      expect(res.questions[1].labels).toEqual(['Redis', 'redis (Recommended)', 'Redis (2)']);
      expect(res.questions[1].recommendedIndex).toBe(1);

      const formatted = formatAskUserBatchAnswers(res.questions, { db: 'Postgres (Recommended)', cache: ['redis (Recommended)'] });
      expect(formatted).toContain('Database (Which DB?): Postgres (Recommended)');
      expect(formatted).toContain('Cache (Caching strategy?): redis (Recommended)');
    }
  });

  it('rejects empty or >5 question batches cleanly', () => {
    expect(parseAskUserQuestions({ questions: [] })).toHaveProperty('error');
    const tooMany = Array.from({ length: ASK_USER_MAX_QUESTIONS + 1 }, (_, i) => ({ question: `Q${i}?` }));
    expect(parseAskUserQuestions({ questions: tooMany })).toHaveProperty('error');
  });

  it('formatAskUserBatchAnswers ignores Object.prototype keys and treats whitespace-only arrays as (no answer)', () => {
    const formatted = formatAskUserBatchAnswers(
      [
        { id: 'toString', header: 'Proto', question: 'Inherited key?', labels: ['A'], details: [{ label: 'A' }], multiSelect: false },
        { id: 'blankArr', header: 'Spaces', question: 'Multi picks?', labels: ['X', 'Y'], details: [{ label: 'X' }, { label: 'Y' }], multiSelect: true },
        { id: 'mixedArr', header: 'Mixed', question: 'Trimmed picks?', labels: ['X', 'Y'], details: [{ label: 'X' }, { label: 'Y' }], multiSelect: true },
      ],
      { blankArr: ['   ', '', '\t'], mixedArr: ['  X  ', '   ', 'Y'] },
    );
    expect(formatted).toContain('- Proto (Inherited key?): (no answer)');
    expect(formatted).not.toContain('function toString');
    expect(formatted).toContain('- Spaces (Multi picks?): (no answer)');
    expect(formatted).toContain('- Mixed (Trimmed picks?): X, Y');
  });
});
