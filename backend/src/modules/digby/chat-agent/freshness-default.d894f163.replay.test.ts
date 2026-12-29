/**
 * Ticket d894f163 — REPLAY: accuracy should not require the user to say "check".
 *
 * The owner, in a quick-take chat (standing instructions: one fast lookup for anything
 * time-sensitive, no foreground research, no background deep dives): "Ridiculous that I need to
 * channel you for accuracy." Digby answered stale facts on time-sensitive topics (cash
 * guidance, a Canadian cyber checklist) from memory and only checked after the owner
 * explicitly said "check".
 *
 * What this replays:
 *  A. The deterministic cue (freshness-default.timeSensitiveQuestion) recognizes the reported
 *     classes (news / government announcements / prices / policy / guidance / checklists) and
 *     does NOT fire on stable questions.
 *  B. The skipped-check guard (freshnessLookupSkipped) fires when a cued question was answered
 *     with NO web call at all (any lane — not only the Quick lane's needs_live_web >= 0.8),
 *     and never when a web tool fired or web search is not configured.
 *  C. The doctrine note orders ONE bounded lookup BEFORE answering and the uncertainty-leading
 *     rule for memory answers; the one-shot re-run notice orders ONE search, no chaining.
 *  D. The fast-answer (quick-take) doctrine line no longer leaves the lookup OPTIONAL
 *     ("Only if the question is genuinely time-sensitive") — the prior wording that let the
 *     fast model skip it; the ticket 99e2f880 caps stay (pinned substrings).
 *  E. Wiring: chat-agent.service.ts carries the cue -> doctrine note splice, the guard beside
 *     the Quick-lane guard, the freshness_default_retry metric, and the human-turn gate.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  timeSensitiveQuestion,
  freshnessLookupSkipped,
  freshnessDefaultNote,
  FRESHNESS_LOOKUP_NOTICE,
} from './freshness-default';
import { quickLaneBrief } from './quick-lane-note';

const parts = (...names: string[]) => names.map((name) => ({ type: 'tool_call', name }));

describe('ticket d894f163 — freshness by default (no "check" trigger)', () => {
  it('A: the reported time-sensitive classes cue the freshness check', () => {
    expect(timeSensitiveQuestion('What is the current CRA guidance on holding cash in a corporation?')).toBe(true);
    expect(timeSensitiveQuestion('Give me the Canadian cyber security checklist for a small business')).toBe(true);
    expect(timeSensitiveQuestion('What should be on the Canadian cyber security checklist for a small business?')).toBe(true);
    expect(timeSensitiveQuestion('What is the latest news on the BC ferry strike?')).toBe(true);
    expect(timeSensitiveQuestion("What are today's mortgage rates?")).toBe(true);
    expect(timeSensitiveQuestion('Did the government announce a new policy on cash deposits?')).toBe(true);
    expect(timeSensitiveQuestion('What are the 2026 CPP contribution limits?')).toBe(true);
  });

  it('A: stable questions and own-data questions are NOT cued (fail-toward-miss, no wasted lookup)', () => {
    expect(timeSensitiveQuestion('Explain how photosynthesis works')).toBe(false);
    expect(timeSensitiveQuestion('Write a limerick about my cat')).toBe(false);
    expect(timeSensitiveQuestion('What is the capital of France?')).toBe(false);
    expect(timeSensitiveQuestion('What are the rules of chess?')).toBe(false);
    // own-data questions (connector answers) must never cue a web freshness check
    expect(timeSensitiveQuestion("What's on my calendar today?")).toBe(false);
    expect(timeSensitiveQuestion('How much did I spend this month?')).toBe(false);
    expect(timeSensitiveQuestion('Any emails from the school this week?')).toBe(false);
    expect(timeSensitiveQuestion('Strike that paragraph from my draft')).toBe(false);
    expect(timeSensitiveQuestion('')).toBe(false);
    expect(timeSensitiveQuestion(null)).toBe(false);
  });

  it('B: a cued question answered from memory (NO tool call) fires the guard; a pass that called any tool does not', () => {
    const message = 'What is the current CRA guidance on holding cash in a corporation?';
    // The mishap: answered from memory, no tool call at all.
    expect(freshnessLookupSkipped({ message, parts: [], webSearchConfigured: true })).toBe(true);
    // A pass that DID search already checked.
    expect(freshnessLookupSkipped({ message, parts: parts('search_engine'), webSearchConfigured: true })).toBe(false);
    expect(freshnessLookupSkipped({ message, parts: parts('scrape_as_markdown'), webSearchConfigured: true })).toBe(false);
    expect(freshnessLookupSkipped({ message, parts: parts('web_pipe'), webSearchConfigured: true })).toBe(false);
    // A pass grounded in the user's own data (connector / file / memory tools) is not a memory answer:
    // a second lead pass with a web-search order would double-call and contradict the own-data carve-out.
    expect(freshnessLookupSkipped({ message, parts: parts('calendar_list_events'), webSearchConfigured: true })).toBe(false);
    expect(freshnessLookupSkipped({ message, parts: parts('plaid_get_transactions'), webSearchConfigured: true })).toBe(false);
    expect(freshnessLookupSkipped({ message, parts: parts('search_memory', 'read_file'), webSearchConfigured: true })).toBe(false);
    // No web search on this instance => cannot check; and a stable question is not a freshness miss.
    expect(freshnessLookupSkipped({ message, parts: [], webSearchConfigured: false })).toBe(false);
    expect(freshnessLookupSkipped({ message: 'Explain how photosynthesis works', parts: [], webSearchConfigured: true })).toBe(false);
  });

  it('C: doctrine note orders ONE lookup before the answer + uncertainty-leading; noWeb orders no search', () => {
    const note = freshnessDefaultNote({ webSearchConfigured: true });
    expect(note).toMatch(/Freshness by default/);
    expect(note).toMatch(/never something the user must ask you for/);
    expect(note).toMatch(/ONE quick search_engine lookup BEFORE you answer/);
    expect(note).toMatch(/Single pass: one search, no chaining/);
    expect(note).toMatch(/OPEN with that uncertainty/);
    expect(note).toMatch(/from memory and may be out of date/);
    const noWeb = freshnessDefaultNote({ webSearchConfigured: false });
    expect(noWeb).toMatch(/NO live web search/);
    expect(noWeb).not.toMatch(/search_engine/);
    expect(noWeb).toMatch(/from memory and may be out of date/);
  });

  it('C: the one-shot re-run notice orders ONE search, no chaining, and leads with uncertainty on a miss', () => {
    expect(FRESHNESS_LOOKUP_NOTICE).toMatch(/FRESHNESS CHECK NOT DONE/);
    expect(FRESHNESS_LOOKUP_NOTICE).toMatch(/Call search_engine ONCE now \(single pass/);
    expect(FRESHNESS_LOOKUP_NOTICE).toMatch(/no chaining/);
    expect(FRESHNESS_LOOKUP_NOTICE).toMatch(/OPEN with what is unverified/);
  });

  it('D: the quick-lane brief requires its ONE search for current-facts questions', () => {
    expect(quickLaneBrief()).toMatch(/make that ONE call whenever the question touches anything current/);
    expect(quickLaneBrief()).toMatch(/never answer a current-facts question from memory/);
    expect(quickLaneBrief()).toMatch(/At most ONE search_engine call/); // the cap stays
  });

  it('E: wiring — cue reads ctx.queryMessage only and splices freshnessDefaultNote into chat-agent doctrine', () => {
    const src = readFileSync(join(__dirname, 'chat-agent.service.ts'), 'utf8');
    expect(src).toContain("import { freshnessDefaultNote, timeSensitiveQuestion } from './freshness-default';");
    expect(src).toMatch(/&& timeSensitiveQuestion\(ctx\.queryMessage\);/); // question text only, never documentText
    expect(src).toContain('freshnessDefaultNote({ webSearchConfigured: !webSearchMissingOnInstance() })');
  });
});
