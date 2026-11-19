import { describe, it, expect } from 'vitest';
import { isPlaceholderChatTitle } from './chat-title';

const MSG = 'can you get all newest trneding post on x.com about AI , new open source models, and agent frameworks this week';

describe('isPlaceholderChatTitle (owner 2026-09-22: the sidebar kept the raw first message)', () => {
  it('the raw question, its 60-char prefix, a truncated "…" title and the stock placeholders are placeholders', () => {
    expect(isPlaceholderChatTitle(MSG.slice(0, 60), MSG)).toBe(true);
    expect(isPlaceholderChatTitle('can you get all newest trneding post on x.com about AI , new…', MSG)).toBe(true);
    expect(isPlaceholderChatTitle('New Chat', MSG)).toBe(true);
    expect(isPlaceholderChatTitle('', MSG)).toBe(true);
    expect(isPlaceholderChatTitle('can you get all newest trneding post', MSG)).toBe(true); // ≥20-char substring of the question
  });
  it('a generated title is not a placeholder', () => {
    expect(isPlaceholderChatTitle('Latest AI Trends and Releases on X', MSG)).toBe(false);
    expect(isPlaceholderChatTitle('Missed CDW Equinox Conference Call Transcript', 'i missed an important conference call at 9am today')).toBe(false);
  });
  it('without a first message only the stock shapes count', () => {
    expect(isPlaceholderChatTitle('Some Real Title', null)).toBe(false);
    expect(isPlaceholderChatTitle('New Conversation', null)).toBe(true);
  });

  // ── Ticket 17fb04cd: mirrors the server's case-sensitivity fix ───────────
  // The real fallbacks PRESERVE the question's capitalisation, so a case-only
  // variant is a generated title. Flagging it sent the client back to the
  // server for a "real" title that never came (the server had already
  // downgraded it to the raw question).
  it('a title-cased variant of the question is NOT a placeholder (ticket 17fb04cd)', () => {
    expect(isPlaceholderChatTitle('Test Image Generator', 'test image generator')).toBe(false);
    expect(isPlaceholderChatTitle(
      'Best Local Image Generator For A Self Hosted Box',
      'best local image generator for a self hosted box?',
    )).toBe(false);
  });

  // ── Regression guard (independent review of PR #5, 2026-11-13) ───────────
  // The server's cleanQuestionForTitle() strips filenames, UUIDs and email
  // addresses ANYWHERE in the message, so a question-derived fallback is often a
  // mid-message span, not a prefix. A prefix-only test stops flagging those —
  // the client would then never ask the server for the real title.
  it('flags a token-stripped fallback that is NOT a prefix of the message', () => {
    expect(isPlaceholderChatTitle(
      'what is the Investigators book reading order please',
      'user@example.com what is the Investigators book reading order please',
    )).toBe(true);
    expect(isPlaceholderChatTitle(
      ', what are the key risks for the board meeting',
      'report-2026-final.pdf, what are the key risks for the board meeting',
    )).toBe(true);
  });

  it('still flags the case-preserving fallback shapes (ticket 17fb04cd)', () => {
    // the exact raw question, and its 60-char prefix — the local fallback shape
    expect(isPlaceholderChatTitle('test image generator', 'test image generator')).toBe(true);
    expect(isPlaceholderChatTitle(MSG.slice(0, 60), MSG)).toBe(true);
    // the reverse shape: a title that opens with the question's first 20 chars
    expect(isPlaceholderChatTitle(MSG.slice(0, 30), MSG)).toBe(true);
  });
});
