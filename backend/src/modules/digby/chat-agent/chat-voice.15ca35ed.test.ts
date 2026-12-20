/**
 * Deterministic arm of the human-turn ID exception.
 *
 * Earlier changes wired scrubContinuationReplyIds to CONTINUATION rows
 * only, deliberately leaving non-continuation human replies unscrubbed so
 * the voice block's "unless the user explicitly asks for IDs" exception
 * stayed user-driven. Plain-chat replies and addenda could still carry raw
 * 36-char file UUIDs in visible prose. chat-agent.service.ts now scrubs
 * non-continuation human turns too — gated by userAskedForRawIds, the code
 * form of that same exception. This suite pins the guard's truth table and
 * the persist-boundary composition (normalize → scrub) for the measured
 * shapes.
 */
import { RECONCILE_VOICE_NOTE, scrubContinuationReplyIds, userAskedForRawIds } from './chat-voice';
import { normalizeAssistantMarkdown } from '../../crossmodel/markdown-normalize';

const UUID_A = '219e4605-9f25-40c8-9871-4e9c88553ce5';

describe('15ca35ed: userAskedForRawIds — the voice exception as code', () => {
  it('any id / uuid / identifier mention reads as an ask (bias to keep the ids verbatim)', () => {
    expect(userAskedForRawIds("what's the document id?")).toBe(true);
    expect(userAskedForRawIds('give me the full uuid please')).toBe(true);
    expect(userAskedForRawIds('paste the identifier for the file')).toBe(true);
    expect(userAskedForRawIds('what are the ids of both drafts?')).toBe(true);
  });

  it('log / debug / receipt asks (ask verb + context word) read as asks', () => {
    expect(userAskedForRawIds('show me the logs from that run')).toBe(true);
    expect(userAskedForRawIds('I need the debug details')).toBe(true);
    expect(userAskedForRawIds('what do the diagnostics say?')).toBe(true);
    expect(userAskedForRawIds('can you pass the receipts along?')).toBe(true);
    // review M4: the extended verb set covers the common log-ask phrasings.
    expect(userAskedForRawIds('get me the logs')).toBe(true);
    expect(userAskedForRawIds('can I see the logs?')).toBe(true);
    expect(userAskedForRawIds('I want the diagnostics')).toBe(true);
    expect(userAskedForRawIds('fetch the trace please')).toBe(true);
  });

  it('ordinary chat — the measured user-row shape — is NOT an ask', () => {
    expect(userAskedForRawIds('why not the first time?')).toBe(false);
    expect(userAskedForRawIds('what does this crop show?')).toBe(false);
    expect(userAskedForRawIds('did you log in to the site?')).toBe(false); // bare 'log' is not a raw-log ask
  });

  it('empty / null / undefined (machine turns pass no user text) is not an ask', () => {
    expect(userAskedForRawIds('')).toBe(false);
    expect(userAskedForRawIds(null)).toBe(false);
    expect(userAskedForRawIds(undefined)).toBe(false);
  });
});

describe('15ca35ed: persist-boundary composition (normalize → scrub)', () => {
  it('the 23:55Z shape: a raw <img src="/api/digby/files/<uuid>/inline"> tag becomes a markdown image whose UUID survives the scrub (link destination)', () => {
    const raw = `This crop answers the question I was guessing at.\n\n<img src="/api/digby/files/${UUID_A}/inline" alt="the crop">`;
    const normalized = normalizeAssistantMarkdown(raw);
    expect(normalized).toContain(`![the crop](/api/digby/files/${UUID_A}/inline)`);
    expect(normalized).not.toContain('<img');
    const scrubbed = scrubContinuationReplyIds(normalized);
    expect(scrubbed).toContain(UUID_A); // protected: markdown link destination
    expect(scrubbed).toContain(`![the crop](/api/digby/files/${UUID_A}/inline)`);
  });

  it('a bare PROSE uuid in a human reply (no id ask) is shortened — the 56c994b3 backstop, now on human turns', () => {
    const raw = `The file ${UUID_A} landed — the Double Checker confirms it.`;
    expect(scrubContinuationReplyIds(raw)).toBe(`The file ${UUID_A.slice(0, 8)} landed — the Double Checker confirms it.`);
  });

  it('code blocks and markdown link destinations keep their UUIDs verbatim (the 56c994b3 protections are untouched)', () => {
    const fenced = `\`\`\`\n${UUID_A}\n\`\`\``;
    expect(scrubContinuationReplyIds(fenced)).toBe(fenced);
    const linked = `![file](/api/digby/files/${UUID_A}/inline)`;
    expect(scrubContinuationReplyIds(linked)).toBe(linked);
  });
});

describe('15ca35ed: prompt-side plumbing ban on the reconcile pass', () => {
  it('RECONCILE_VOICE_NOTE forbids raw UUIDs / internal ids / tool jargon and keeps the user-ask exception', () => {
    expect(RECONCILE_VOICE_NOTE).toMatch(/raw 36-character UUIDs/);
    expect(RECONCILE_VOICE_NOTE).toMatch(/internal file\/upload ids/);
    expect(RECONCILE_VOICE_NOTE).toMatch(/tool-output jargon/);
    expect(RECONCILE_VOICE_NOTE).toMatch(/user explicitly asking for IDs, logs, or debugging details/);
  });
});
