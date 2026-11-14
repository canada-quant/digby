import { placeholderTitle, isStaleChatTitle } from './title-placeholder';

// ── Replay: ticket 17fb04cd ────────────────────────────────────────────────
// A generated title that differs from the first message only in CASE was
// classified stale by the ≥20-char fallback clauses (they compared
// case-insensitively), so the run-end repair regenerated it — and when the
// utility chain returned empty, generateTitle's local fallback handed back
// the RAW QUESTION, which the repair then wrote:
//
//   generateTitle (deepseek-flash): "Test Image Generator"
//   generateTitle: deepseek-flash returned empty content, using local fallback: "test image generator"
//   chat-agent: repaired stale chat title: "Test Image Generator" → "test image generator"
//
// These cases are the replay: the first two must NOT be stale (they are good
// titles), the rest are the shapes the repair legitimately exists for.
describe('ticket 17fb04cd — a case-only variant of the question is a REAL title', () => {
  it('does not flag the title-cased version of the question (the reported bug)', () => {
    expect(isStaleChatTitle('Test Image Generator', 'test image generator')).toBe(false);
  });

  it('does not flag a title-cased preference of a longer question', () => {
    expect(isStaleChatTitle(
      'Best Local Image Generator For A Self Hosted Box',
      'best local image generator for a self hosted box?',
    )).toBe(false);
  });

  it('still flags the raw question and its case-preserving truncations (the shapes the repair exists for)', () => {
    // exact raw question, all-lowercase — the actual local-fallback value
    expect(isStaleChatTitle('test image generator', 'test image generator')).toBe(true);
    // the frontend pre-seed formula
    expect(isStaleChatTitle(placeholderTitle('test image generator'), 'test image generator')).toBe(true);
    // cleanQuestionForTitle(message).substring(0, 60) — a case-preserving prefix
    expect(isStaleChatTitle(
      'what is the Investigators order',
      'what is the Investigators order of books?',
    )).toBe(true);
    expect(isStaleChatTitle(
      'can you get all newest trneding post',
      'can you get all newest trneding post on x.com about AI , new open source models, and agent frameworks this week',
    )).toBe(true);
  });

  it('a collapsed-whitespace message still matches its own fallback truncation', () => {
    const msg = 'summarise this   long   thread about   postgres pooling   and the connection errors we keep seeing';
    const fallback = msg.replace(/\s+/g, ' ').trim().substring(0, 60);
    expect(isStaleChatTitle(fallback, msg)).toBe(true);
    // … and the title-cased version of that same fallback is NOT the fallback
    expect(isStaleChatTitle(fallback.charAt(0).toUpperCase() + fallback.slice(1), msg)).toBe(false);
  });

  // ── Regression guard (independent review of PR #5, 2026-11-13) ───────────
  // cleanQuestionForTitle() strips attachment filenames, UUIDs and email
  // addresses ANYWHERE in the message, so a question-derived fallback is
  // frequently NOT a prefix of the message. A prefix-only test silently stops
  // convicting those — reinstating a permanent placeholder for exactly the
  // PII-bearing messages the cleaner exists for — and it also punches a hole
  // through the run-end stand-down guard, which asks this same question.
  // These cases are the evidence; they fail against a `startsWith` test.
  describe('a token-stripped fallback that is NOT a prefix is still stale', () => {
    it('strips a leading email address', () => {
      const msg = 'user@example.com what is the Investigators book reading order please';
      // cleanQuestionForTitle(msg) === 'what is the Investigators book reading order please'
      expect(isStaleChatTitle('what is the Investigators book reading order please', msg)).toBe(true);
    });

    it('strips a leading attachment filename', () => {
      const msg = 'report-2026-final.pdf, what are the key risks for the board meeting';
      // cleanQuestionForTitle(msg) === ', what are the key risks for the board meeting'
      expect(isStaleChatTitle(', what are the key risks for the board meeting', msg)).toBe(true);
    });

    it('strips a leading UUID', () => {
      const msg = ',627a12d9-1f2e-4a3b-8c4d-5e6f7a8b9c0d summarise the migration plan for the team';
      // cleanQuestionForTitle(msg) === 'summarise the migration plan for the team'
      expect(isStaleChatTitle('summarise the migration plan for the team', msg)).toBe(true);
    });

    it('the case-only fix still holds for those same messages', () => {
      const msg = 'user@example.com what is the Investigators book reading order please';
      expect(isStaleChatTitle('Investigators Book Reading Order', msg)).toBe(false);
    });
  });

  it('a SHORT fallback of a whitespace-run message is still caught (below the ≥20-char rule)', () => {
    // clearQuestionForTitle collapses the runs, so the fallback is "hi there" —
    // under 20 chars, and it never equals the raw 60-char `trimmedMsg` either.
    const msg = 'hi    there';
    expect(isStaleChatTitle('hi there', msg)).toBe(true);
    expect(isStaleChatTitle('Hi there', msg)).toBe(false); // generated casing survives
  });
});