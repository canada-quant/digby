/**
 * A one-sentence lead answer must not pay the cross-check late-wait
 * (2026-11-18, upstream #67).
 *
 * Live measurement: a trivial new-chat turn held the reply for 13 s between
 * "drafts in" and "draft in" — the finalize awaiting the checker draft — so
 * the user waited 25 s for one sentence. The reconcile still lands into the
 * persisted row, so skipping the WAIT does not skip the check.
 */
import { isTrivialAnswer, TRIVIAL_ANSWER_MAX_CHARS } from './compute-policy-wiring';

describe('isTrivialAnswer', () => {
  it('treats a one-sentence answer as trivial', () => {
    expect(isTrivialAnswer('Sure — here is the sentence you asked for.')).toBe(true);
  });

  it('does not treat a long answer as trivial', () => {
    expect(isTrivialAnswer('x'.repeat(TRIVIAL_ANSWER_MAX_CHARS + 1))).toBe(false);
  });

  it('keeps the wait for a code block', () => {
    expect(isTrivialAnswer('Run this:\n```bash\nls\n```')).toBe(false);
  });

  it('keeps the wait for a list or table shape', () => {
    expect(isTrivialAnswer('1. one\n2. two\n3. three\n4. four\n5. five\n6. six\n7. seven')).toBe(false);
  });

  it('empty text is not trivial (nothing to ship yet)', () => {
    expect(isTrivialAnswer('')).toBe(false);
    expect(isTrivialAnswer('   ')).toBe(false);
  });
});
