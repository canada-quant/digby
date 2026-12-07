/**
 * 2026-11-23 — foreground-budget.ts: the pure rules of the plain-chat time limit and the research hand-off.
 * The chat-agent seams are pinned in foreground-budget.chat-agent.test.ts.
 */
import {
  chatForegroundBudgetDisabled, researchBackgroundHandoffDisabled, chatForegroundBudgetMs,
  CHAT_FOREGROUND_BUDGET_MS_DEFAULT, CHAT_FOREGROUND_BUDGET_MS_MIN, CHAT_FOREGROUND_BUDGET_MS_MAX,
  foregroundTurnEligible, researchHandoffApplies, foregroundBudgetApplies,
  chatBudgetDoctrineLine, chatBudgetSplitNotice, researchQuickTakeNote, researchQuickTakeSplitNotice,
  chatBudgetVerdict, chatBudgetContinuationLine, chatBudgetContinuationNote, foregroundBudgetMetricMeta,
  chatRoundFollowThroughApplies, chatRoundFollowThroughDisabled, chatBudgetRoundFinalNote, chatBudgetRoundVerdict,
  RESEARCH_HANDOFF_LINE, type ForegroundTurnFacts,
  chatForegroundAnswerReserveMs, chatForegroundLookupWindowMs, chatBudgetToolCutNote, chatBudgetToolWaitLimit,
  isToolCutNote, wholeHandoffApplies, skipCheckOnWholeHandoff, wholeHandoffCheckSkipDisabled, chatBudgetWholeHandoffNote, WHOLE_HANDOFF_LINE, wholeHandoffLine, friendlyLookupLabel, TOOL_CUT_PREFIX,
  CHAT_FOREGROUND_ANSWER_RESERVE_MS_DEFAULT, CHAT_FOREGROUND_LOOKUP_WINDOW_MS_MIN,
  chatForegroundAnswerBeatGraceMs, chatBudgetAnswerBeatLimit,
  CHAT_BUDGET_ANSWER_CUT_LINE, CHAT_BUDGET_QUICK_TAKE_CUT_LINE,
  CHAT_BUDGET_ANSWER_CUT_HELD_LINE, CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE, CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE, WHOLE_HANDOFF_STOPPED_LINE,
  CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_DEFAULT, CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_MAX,
  CHAT_FOREGROUND_MODEL_BEAT_DISABLED_ENV, chatForegroundModelBeatDisabled, chatBudgetModelBeatLimit,
  CHAT_FOREGROUND_FIRST_BYTE_FLOOR_MS, CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED_ENV,
  chatFirstByteClampDisabled, chatBudgetFirstByteDeadline, chatBudgetFirstByteClampMs,
} from './foreground-budget';
import { createAnswerFirstObserver, parseFollowThrough, answerFirstSplitNotice } from './owner-answer-first';
import {
  classifyRunEnd, continuationPrompt, parseContinuationRound, recoverContinuationFromPrompt, isContinuationPrompt,
  armTurnContinuation, nextContinuationRound, continuationCardCopy, CONTINUATION_LINE, CONTINUATION_TASK_TITLE, CONTINUATION_FAILED_LINE,
  RESEARCH_TASK_TITLE, RESEARCH_RUNNING_NOTE, RESEARCH_DONE_NOTE, RESEARCH_FAILED_LINE, BACKGROUND_RUNNING_NOTE, BACKGROUND_DONE_NOTE,
  RESEARCH_QUESTION_MAX_CHARS, type ContinuationRun, type RunEndVerdict,
} from './turn-continuation';

const FACTS: ForegroundTurnFacts = {
  hasChat: true, hasUser: true, supervisorChat: false, machine: false, escalation: false, continuation: false,
  sharedParticipant: false, ghost: false, singleReplyChannel: false, messageOrigin: null, continuationAvailable: true,
};

describe('switches', () => {
  it('the two kill switches read 1 / true / on (any case) and nothing else', () => {
    for (const v of ['1', 'true', 'TRUE', ' on ']) {
      expect(chatForegroundBudgetDisabled({ CHAT_FOREGROUND_BUDGET_DISABLED: v })).toBe(true);
      expect(researchBackgroundHandoffDisabled({ RESEARCH_BACKGROUND_HANDOFF_DISABLED: v })).toBe(true);
    }
    for (const v of [undefined, '', '0', 'false', 'off', 'yes']) {
      expect(chatForegroundBudgetDisabled({ CHAT_FOREGROUND_BUDGET_DISABLED: v })).toBe(false);
      expect(researchBackgroundHandoffDisabled({ RESEARCH_BACKGROUND_HANDOFF_DISABLED: v })).toBe(false);
    }
  });

  it('the limit defaults to 120 s and is clamped; blank / garbage reads as the default (the compose passthrough delivers blank)', () => {
    expect(CHAT_FOREGROUND_BUDGET_MS_DEFAULT).toBe(120_000);
    expect(chatForegroundBudgetMs({})).toBe(120_000);
    expect(chatForegroundBudgetMs({ CHAT_FOREGROUND_BUDGET_MS: '' })).toBe(120_000);
    expect(chatForegroundBudgetMs({ CHAT_FOREGROUND_BUDGET_MS: 'soon' })).toBe(120_000);
    expect(chatForegroundBudgetMs({ CHAT_FOREGROUND_BUDGET_MS: '30000' })).toBe(30_000);
    expect(chatForegroundBudgetMs({ CHAT_FOREGROUND_BUDGET_MS: '5' })).toBe(CHAT_FOREGROUND_BUDGET_MS_MIN);
    expect(chatForegroundBudgetMs({ CHAT_FOREGROUND_BUDGET_MS: '99999999' })).toBe(CHAT_FOREGROUND_BUDGET_MS_MAX);
  });
});

describe('eligibility — a human turn on a plain chat that somebody is waiting on', () => {
  it('the plain human turn is eligible', () => {
    expect(foregroundTurnEligible(FACTS)).toBe(true);
    expect(foregroundTurnEligible({ ...FACTS, messageOrigin: 'user' })).toBe(true);
  });

  it.each([
    ['a guest (no chat)', { hasChat: false }],
    ['no user', { hasUser: false }],
    ['a supervisor chat', { supervisorChat: true }],
    ['a machine wake', { machine: true }],
    ['a Dig-deeper rung', { escalation: true }],
    ['a continuation round', { continuation: true }],
    ["a shared-chat participant's turn", { sharedParticipant: true }],
    ['a ghost chat', { ghost: true }],
    ['a Telegram send', { singleReplyChannel: true }],
    ['an agent-origin send', { messageOrigin: 'agent' }],
    ['turn continuation off', { continuationAvailable: false }],
  ] as Array<[string, Partial<ForegroundTurnFacts>]>)('never %s', (_name, over) => {
    const f = { ...FACTS, ...over };
    expect(foregroundTurnEligible(f)).toBe(false);
    expect(researchHandoffApplies({ ...f, councilMode: true }, {})).toBe(false);
    expect(foregroundBudgetApplies({ ...f, councilMode: false }, {})).toBe(false);
  });

  it('the research hand-off applies only to a council-routed turn; the limit only to a turn that is not a council', () => {
    expect(researchHandoffApplies({ ...FACTS, councilMode: true }, {})).toBe(true);
    expect(researchHandoffApplies({ ...FACTS, councilMode: false }, {})).toBe(false);
    expect(foregroundBudgetApplies({ ...FACTS, councilMode: false }, {})).toBe(true);
    expect(foregroundBudgetApplies({ ...FACTS, councilMode: true }, {})).toBe(false); // a council on the stream is never limited
  });

  it('each kill switch turns off its own rule only', () => {
    const budgetOff = { CHAT_FOREGROUND_BUDGET_DISABLED: '1' };
    const researchOff = { RESEARCH_BACKGROUND_HANDOFF_DISABLED: '1' };
    expect(foregroundBudgetApplies({ ...FACTS, councilMode: false }, budgetOff)).toBe(false);
    expect(researchHandoffApplies({ ...FACTS, councilMode: true }, budgetOff)).toBe(true);
    expect(researchHandoffApplies({ ...FACTS, councilMode: true }, researchOff)).toBe(false);
    expect(foregroundBudgetApplies({ ...FACTS, councilMode: false }, researchOff)).toBe(true);
  });
});

describe('the limit is the whole turn: a lookup window plus an answer reserve', () => {
  it('defaults: 120 s limit = 100 s of lookups + 20 s to write the answer', () => {
    expect(CHAT_FOREGROUND_ANSWER_RESERVE_MS_DEFAULT).toBe(45_000);
    expect(chatForegroundAnswerReserveMs({})).toBe(45_000);
    expect(chatForegroundLookupWindowMs({})).toBe(75_000);
    expect(chatForegroundLookupWindowMs({}) + chatForegroundAnswerReserveMs({})).toBe(chatForegroundBudgetMs({}));
  });

  it('the reserve is tunable, never negative and never more than half the limit', () => {
    expect(chatForegroundAnswerReserveMs({ CHAT_FOREGROUND_ANSWER_RESERVE_MS: '10000' })).toBe(10_000);
    expect(chatForegroundAnswerReserveMs({ CHAT_FOREGROUND_ANSWER_RESERVE_MS: '0' })).toBe(0);
    expect(chatForegroundAnswerReserveMs({ CHAT_FOREGROUND_ANSWER_RESERVE_MS: '-5' })).toBe(0);
    expect(chatForegroundAnswerReserveMs({ CHAT_FOREGROUND_ANSWER_RESERVE_MS: '80000' })).toBe(60_000);
    expect(chatForegroundAnswerReserveMs({ CHAT_FOREGROUND_ANSWER_RESERVE_MS: 'junk' })).toBe(45_000);
    expect(chatForegroundAnswerReserveMs({ CHAT_FOREGROUND_ANSWER_RESERVE_MS: '   ' })).toBe(45_000);
  });

  it('the lookup window follows the limit and never drops under its floor or over the limit', () => {
    expect(chatForegroundLookupWindowMs({ CHAT_FOREGROUND_BUDGET_MS: '60000' })).toBe(30_000); // reserve 45 s caps at half (30 s)
    expect(chatForegroundLookupWindowMs({ CHAT_FOREGROUND_ANSWER_RESERVE_MS: '0' })).toBe(120_000);
    // the smallest limit (15 s): the default reserve is capped at half (7.5 s) and the window is floored at 10 s
    expect(chatForegroundLookupWindowMs({ CHAT_FOREGROUND_BUDGET_MS: '15000' })).toBe(CHAT_FOREGROUND_LOOKUP_WINDOW_MS_MIN);
    for (const limit of ['15000', '20000', '45000', '120000', '600000']) {
      const env = { CHAT_FOREGROUND_BUDGET_MS: limit };
      expect(chatForegroundLookupWindowMs(env)).toBeLessThanOrEqual(chatForegroundBudgetMs(env));
      expect(chatForegroundLookupWindowMs(env)).toBeGreaterThanOrEqual(CHAT_FOREGROUND_LOOKUP_WINDOW_MS_MIN);
    }
  });
});

describe('a lookup the turn did not wait for', () => {
  it('the note says what happened, tells the model not to retry, and points at the Follow-through line', () => {
    const running = chatBudgetToolCutNote('web_pipe', 30_000, true);
    expect(running).toBe('[TIME LIMIT — not a tool error] "web_pipe" was still running when this turn\'s lookup time (30 s) ran out, so its result is not part of this turn. You hold NO result from it: do not say or imply it was done, and give no figures, quotes or links it was meant to fetch — not from memory and not from earlier conversations. Do not call it again in this turn. Answer only what your other results support, and name this lookup on the Follow-through line so it runs in the background and its result is posted in this chat.');
    expect(isToolCutNote(running)).toBe(true);
    expect(running.startsWith(TOOL_CUT_PREFIX)).toBe(true);
    expect(isToolCutNote('SOURCES: a real digest')).toBe(false);
    expect(isToolCutNote(undefined)).toBe(false);
    const notRun = chatBudgetToolCutNote('search_engine', 30_000, false);
    expect(notRun).toContain('"search_engine" was not run — this turn\'s lookup time (30 s) had already run out');
    expect(notRun).toContain('Follow-through line');
  });

  it('on a research quick take it points at the research run instead (that turn writes no Follow-through line)', () => {
    const n = chatBudgetToolCutNote('web_pipe', 30_000, true, true);
    expect(n).toContain('The background research run that follows this quick take makes this lookup itself');
    expect(n).not.toContain('Follow-through');
  });

  // (the real failure classifier is asserted on the loop: coding/agent-tool-wait-bound.test.ts)
  it('reads as a time limit, never as a tool failure, and carries no hygiene-banned token', () => {
    for (const n of [chatBudgetToolCutNote('web_pipe', 30_000, true), chatBudgetToolCutNote('web_pipe', 30_000, false), chatBudgetToolCutNote('youtube_pipe', 30_000, true, true)]) {
      expect(n).not.toMatch(/20\d\d-\d\d-\d\d|\b[A-Z][A-Z0-9_]{6,}=[01]\b|ticket [0-9a-f]{8}|kimi|glm-|deepseek|qwen/i);
      expect(n).not.toMatch(/exceeded \d+s and was aborted|failed|error:/i);
    }
  });

  it('the whole request moves to the background only when a lookup was cut AND nothing else came back', () => {
    expect(wholeHandoffApplies({ lookupsCut: 1, toolResults: 0 })).toBe(true);
    expect(wholeHandoffApplies({ lookupsCut: 3, toolResults: 0 })).toBe(true);
    expect(wholeHandoffApplies({ lookupsCut: 1, toolResults: 1 })).toBe(false); // something real is in hand — the model writes the partial
    expect(wholeHandoffApplies({ lookupsCut: 0, toolResults: 0 })).toBe(false); // no lookups at all — an ordinary answer
    expect(wholeHandoffApplies({ lookupsCut: 0, toolResults: 4 })).toBe(false);
  });

  // 2026-11-24 — production: the Double Checker's late pass REPLACED the hand-off line with its own full answer and
  // the background round then posted the answer again. A harness line is not an answer; there is nothing to check.
  it('a whole hand-off or cut stub turn is not cross-checked — only when a checker was started, and never under the switch', () => {
    expect(skipCheckOnWholeHandoff({ wholeHandoff: true, checkerStarted: true }, {})).toBe(true);
    expect(skipCheckOnWholeHandoff({ wholeHandoff: false, answerBeatCut: true, checkerStarted: true }, {})).toBe(true);
    expect(skipCheckOnWholeHandoff({ wholeHandoff: true, checkerStarted: false }, {})).toBe(false); // no checker — nothing to skip
    expect(skipCheckOnWholeHandoff({ wholeHandoff: false, checkerStarted: true }, {})).toBe(false); // a split answer IS an answer: still checked
    expect(skipCheckOnWholeHandoff({ wholeHandoff: true, checkerStarted: true }, { WHOLE_HANDOFF_CHECK_SKIP_DISABLED: '1' })).toBe(false);
    expect(skipCheckOnWholeHandoff({ wholeHandoff: false, answerBeatCut: true, checkerStarted: true }, { WHOLE_HANDOFF_CHECK_SKIP_DISABLED: '1' })).toBe(false);
    expect(wholeHandoffCheckSkipDisabled({ WHOLE_HANDOFF_CHECK_SKIP_DISABLED: '0' })).toBe(false);
    expect(wholeHandoffCheckSkipDisabled({ WHOLE_HANDOFF_CHECK_SKIP_DISABLED: ' 1 ' })).toBe(true);
    expect(wholeHandoffCheckSkipDisabled({})).toBe(false);
  });

  it('the harness line is a statement (never a question or an offer) and the round is told the user has no answer yet', () => {
    expect(WHOLE_HANDOFF_LINE).not.toMatch(/\?|want me|shall i|say the word|let me know/i);
    expect(WHOLE_HANDOFF_LINE).toContain('the full answer will be posted here');
    expect(classifyRunEnd({ finalText: WHOLE_HANDOFF_LINE })).toEqual({ kind: 'done' });
    const note = chatBudgetWholeHandoffNote();
    expect(note).toMatch(/^BACKGROUND RUN OF THE WHOLE REQUEST/);
    expect(note).toContain('the user has NO answer yet');
    expect(note).toContain('nothing may be reported as looked up unless its tool result is in THIS run');
    for (const t of [WHOLE_HANDOFF_LINE, note]) expect(t).not.toMatch(/20\d\d-\d\d-\d\d|\b[A-Z][A-Z0-9_]{6,}=[01]\b|ticket [0-9a-f]{8}|kimi|glm-|deepseek|qwen/i);
  });

  // 2026-11-30 — ticket 59a7f33a (uxFriction empty-spillover storm, 35/24 h, 19 chats): the whole hand-off line
  // now NAMES the cut lookups and says WHEN the answer lands. The static constant stays the no-names fallback.
  describe('wholeHandoffLine — the hand-off names its lookups and the ETA (59a7f33a)', () => {
    it('with no cut-lookup names it is exactly WHOLE_HANDOFF_LINE (the pre-59a7f33a behaviour)', () => {
      expect(wholeHandoffLine([])).toBe(WHOLE_HANDOFF_LINE);
      expect(wholeHandoffLine()).toBe(WHOLE_HANDOFF_LINE);
      expect(wholeHandoffLine(['', '   '])).toBe(WHOLE_HANDOFF_LINE);
    });

    it('names the cut lookups in user words and says the answer lands in the next few minutes', () => {
      const line = wholeHandoffLine(['web_pipe', 'scrape_as_markdown', 'web_pipe']);
      expect(line).toContain('web research');
      expect(line).toContain('page read');
      expect(line).not.toContain('web_pipe'); // never a raw tool identifier
      expect(line).toContain('in the next few minutes'); // WHEN the answer lands
      expect(line).toContain('the full answer will be posted here');
    });

    it('dedupes by label, folds many lookups to "N more", and keeps unknown tools readable', () => {
      expect(wholeHandoffLine(['web_pipe', 'scrape_as_markdown', 'gmail_search', 'x_search', 'a_custom_reader']))
        .toContain('3 more lookups');
      expect(wholeHandoffLine(['web_pipe', 'scrape_as_markdown', 'gmail_search'])).toContain('1 more lookup');
      expect(wholeHandoffLine(['some_custom_reader'])).toContain('some custom reader');
      expect(friendlyLookupLabel('')).toBe('');
    });

    it('keeps the harness voice, the verdict contract and the 260-char sensor bound on every shape', () => {
      // the TRUE worst case for the 260-char bound: labels that stay DISTINCT after the 24-char clamp
      const worst = wholeHandoffLine(['aaa_custom_lookup_one', 'bbb_custom_lookup_two', 'ccc_custom_lookup_three', 'ddd_custom_lookup_four']);
      expect(worst).toContain('2 more lookups'); // two named + the fold
      const shapes = [
        WHOLE_HANDOFF_LINE,
        wholeHandoffLine([]),
        wholeHandoffLine(['web_pipe']),
        wholeHandoffLine(['web_pipe', 'scrape_as_markdown']),
        wholeHandoffLine(['web_pipe', 'scrape_as_markdown', 'gmail_search', 'x_search', 'discord_channel_history']),
        worst,
        wholeHandoffLine(Array.from({ length: 12 }, (_, i) => `very_long_custom_tool_number_${i}`)),
      ];
      for (const line of shapes) {
        expect(line).not.toMatch(/\?|want me|shall i|say the word|let me know/i);
        expect(line).toContain('the full answer will be posted here');
        expect(line.length).toBeLessThan(260); // the uxFriction empty-spillover classifier only reads messages under 260 chars
        expect(classifyRunEnd({ finalText: line })).toEqual({ kind: 'done' });
        expect(line).not.toMatch(/20\d\d-\d\d-\d\d|\b[A-Z][A-Z0-9_]{6,}=[01]\b|ticket [0-9a-f]{8}|kimi|glm-|deepseek|qwen/i);
      }
    });
  });

  it('a round that will be handed the earlier turn\'s lookups is told so — and told to make only what is missing', () => {
    const whole = chatBudgetWholeHandoffNote({ lateLookups: true });
    expect(whole).toContain('"[LOOKUP RESULTS FROM THE EARLIER TURN]" block');
    expect(whole).toContain('Make only the lookups that are still missing');
    expect(whole).toContain('unless its tool result is in THIS run or in that block');
    expect(whole).not.toContain('make every lookup it needs');
    const part = chatBudgetContinuationNote({ items: 'check transit', done: [], lateLookups: true });
    expect(part).toContain('"[LOOKUP RESULTS FROM THE EARLIER TURN]" block');
    expect(chatBudgetContinuationNote({ items: 'check transit', done: [] })).not.toContain('LOOKUP RESULTS');
    expect(chatBudgetWholeHandoffNote()).not.toContain('LOOKUP RESULTS');
  });

  it('the split notice says a cut lookup returned nothing', () => {
    expect(chatBudgetSplitNotice(31_000)).toContain('a lookup marked [TIME LIMIT] returned NOTHING, so give no figures for what it was meant to find and say it is still running');
  });

  it('the wait limit ends every web read at the end of the lookup window, counted from the turn start', () => {
    const limit = chatBudgetToolWaitLimit({ turnStartedAt: 1_000_000, lookupMs: 30_000 });
    const a = limit('web_pipe');
    const b = limit('scrape_as_markdown');
    expect(a.cutAt).toBe(1_030_050); // the window, plus the 50 ms that keeps the next step-boundary poll strictly past it
    expect(b.cutAt).toBe(a.cutAt);   // ONE deadline for the turn — not a fresh allowance per call
    expect(a.note(true)).toBe(chatBudgetToolCutNote('web_pipe', 30_000, true));
    expect(b.note(false)).toBe(chatBudgetToolCutNote('scrape_as_markdown', 30_000, false));
    expect(chatBudgetToolWaitLimit({ turnStartedAt: 0, lookupMs: 30_000, research: true })('web_pipe').note(true)).toBe(chatBudgetToolCutNote('web_pipe', 30_000, true, true));
  });
});

describe('the texts the model reads', () => {
  it('the doctrine line names the limit and the tool rounds and never asks the user to confirm', () => {
    const line = chatBudgetDoctrineLine(45_000, 8, 30_000);
    expect(line).toMatch(/^- ANSWER WITHIN ABOUT 45 s — the user is waiting on this reply\./);
    expect(line).toContain('at most 8 tool rounds');
    // the tool rounds end at the LOOKUP window, and a lookup still running then is not waited for
    expect(line).toContain('About 30 s into this turn the harness ends your tool rounds — a lookup still running then (a web page or a connector read like gmail_search) is not waited for');
    expect(line).toContain('Start with the quickest lookup that could answer (a search before a multi-page read), so you hold something when that moment comes.');
    // with no window given, the window is the limit itself
    expect(chatBudgetDoctrineLine(45_000, 8)).toContain('About 45 s into this turn the harness ends your tool rounds');
    expect(line).toContain('background follow-through on this chat');
    expect(line).not.toMatch(/owner|supervisor|\[BOARD\]/i);
  });

  it('the split notice starts with the FINAL TURN prefix (a correction round splices it) and gives the exact line format', () => {
    const n = chatBudgetSplitNotice(52_400);
    expect(n.startsWith('[HARNESS NOTICE — not typed by the user] FINAL TURN:')).toBe(true);
    expect(n).toContain('the user has waited 52 s');
    expect(n).toContain('"Follow-through: <the remaining work, separated by \';\'>"');
    expect(n).toContain('"Follow-through: none"');
    expect(n).not.toMatch(/\bowner\b/);
  });

  it('the quick-take block and its notice promise the research run and ask for no follow-through line', () => {
    const note = researchQuickTakeNote();
    expect(note).toMatch(/^## Quick take first \(this turn\)/);
    expect(note).toContain('A full background research run on this question starts automatically right after this answer');
    expect(note).toContain('Do not start a sub-session');
    const n = researchQuickTakeSplitNotice(47_000);
    expect(n.startsWith('[HARNESS NOTICE — not typed by the user] FINAL TURN:')).toBe(true);
    expect(n).toContain('the user has waited 47 s');
    expect(n).not.toContain('Follow-through');
  });

  it('none of the model-facing texts carries a date, a ticket id, an env toggle or a model id (prompt hygiene)', () => {
    for (const t of [chatBudgetDoctrineLine(45_000, 8), chatBudgetSplitNotice(50_000), researchQuickTakeNote(), researchQuickTakeSplitNotice(50_000), chatBudgetContinuationNote({ items: 'x', done: [] }), RESEARCH_HANDOFF_LINE]) {
      expect(t).not.toMatch(/20\d\d-\d\d-\d\d|\b[A-Z][A-Z0-9_]{6,}=[01]\b|ticket [0-9a-f]{8}|kimi|glm-|deepseek|qwen/i);
    }
  });

  it('the hand-off line is a statement — never a question, never an offer', () => {
    expect(RESEARCH_HANDOFF_LINE).not.toMatch(/\?|want me|shall i|say the word|let me know/i);
    expect(classifyRunEnd({ finalText: `Short version: X.\n\n${RESEARCH_HANDOFF_LINE}` })).toEqual({ kind: 'done' });
  });
});

describe('the observer carries a caller notice (the supervisor default is untouched)', () => {
  it('an acting observer returns the caller notice at the first step boundary past the limit; the first poll never splits', () => {
    let t = 0;
    const o = createAnswerFirstObserver({ act: true, turnStartedAt: 0, deadlineMs: 45_000, now: () => t, notice: chatBudgetSplitNotice });
    const hook = o.hook();
    t = 60_000;
    expect(hook()).toBeNull(); // every invocation keeps its first tool round
    o.observe('tool_call', { name: 'search_engine' });
    expect(hook()).toBe(chatBudgetSplitNotice(60_000));
    expect(o.split()).toMatchObject({ atMs: 60_000, toolsBefore: 1 });
  });

  it('with no notice passed, the supervisor owner-turn notice is returned exactly as before', () => {
    let t = 0;
    const o = createAnswerFirstObserver({ act: true, turnStartedAt: 0, now: () => t });
    const hook = o.hook();
    hook();
    t = 50_000;
    expect(hook()).toBe(answerFirstSplitNotice(50_000));
  });

  it('inside the limit the hook stays quiet', () => {
    let t = 0;
    const o = createAnswerFirstObserver({ act: true, turnStartedAt: 0, deadlineMs: 45_000, now: () => t, notice: chatBudgetSplitNotice });
    const hook = o.hook();
    hook();
    t = 44_000;
    expect(hook()).toBeNull();
    expect(o.split()).toBeNull();
  });
});

// ── FB-1 lever 3 (2026-11-30): the MID-LOOP MODEL BEAT bound — the pure rules (the loop seam is pinned in
// coding/agent-tool-wait-bound.test.ts; the service wiring in foreground-budget.chat-agent.test.ts) ──
describe('FB-1 lever 3 — the mid-loop model beat bound and its kill switch', () => {
  it('cutAt = turn start + lookup window + 50 — the SAME convention as the per-call wait bound (the beat gets its whole window; the boundary poll after the cut is strictly past it)', () => {
    expect(chatBudgetModelBeatLimit({ turnStartedAt: 1_000_000, lookupMs: 30_000 })).toEqual({ cutAt: 1_030_050 });
    expect(chatBudgetModelBeatLimit({ turnStartedAt: 0, lookupMs: 30_000 }).cutAt).toBe(30_050);
    // zero window stays exact — the +50 is a convention, never implicit
    expect(chatBudgetModelBeatLimit({ turnStartedAt: 10, lookupMs: 0 }).cutAt).toBe(60);
    // ONE clock: for the same inputs the model-beat cut and the wait bound's cut are the SAME instant
    expect(chatBudgetModelBeatLimit({ turnStartedAt: 1_000_000, lookupMs: 30_000 }).cutAt)
      .toBe(chatBudgetToolWaitLimit({ turnStartedAt: 1_000_000, lookupMs: 30_000 })('web_pipe').cutAt);
  });

  it('CHAT_FOREGROUND_MODEL_BEAT_DISABLED reads 1 / true / on (any case) and nothing else; unset / blank / 0 / false / off leave the bound armed', () => {
    for (const v of ['1', 'true', 'TRUE', ' on ']) {
      expect(chatForegroundModelBeatDisabled({ CHAT_FOREGROUND_MODEL_BEAT_DISABLED: v })).toBe(true);
    }
    for (const v of [undefined, '', '0', 'false', 'off', 'yes']) {
      expect(chatForegroundModelBeatDisabled({ CHAT_FOREGROUND_MODEL_BEAT_DISABLED: v })).toBe(false);
    }
    expect(chatForegroundModelBeatDisabled({})).toBe(false);
    expect(CHAT_FOREGROUND_MODEL_BEAT_DISABLED_ENV).toBe('CHAT_FOREGROUND_MODEL_BEAT_DISABLED');
  });

  it('a switch read that throws reads as DISABLED — fail-open: the bound is simply never handed to the loop (never a new failure mode)', () => {
    const throwing: Record<string, string> = {};
    Object.defineProperty(throwing, 'CHAT_FOREGROUND_MODEL_BEAT_DISABLED', { get() { throw new Error('boom'); } });
    expect(chatForegroundModelBeatDisabled(throwing)).toBe(true);
  });

  it('the metric meta stamps modelBeatCut next to answerBeatCut — and neither when unset', () => {
    const base = { chatId: 'c1', deadlineMs: 45_000, observer: null, ttftMs: null, settleMs: 12_000, followThrough: null, verdict: 'none', handoff: null, armed: false, researchTurn: false, limited: true, mode: 'thinking' };
    const both = foregroundBudgetMetricMeta({ ...base, modelBeatCut: true, answerBeatCut: true });
    expect(both.modelBeatCut).toBe(true);
    expect(both.answerBeatCut).toBe(true);
    const beatOnly = foregroundBudgetMetricMeta({ ...base, modelBeatCut: true });
    expect(beatOnly.modelBeatCut).toBe(true);
    expect(beatOnly.answerBeatCut).toBeUndefined();
    const plain = foregroundBudgetMetricMeta({ ...base });
    expect(plain).not.toHaveProperty('modelBeatCut');
    expect(plain).not.toHaveProperty('answerBeatCut');
  });
});

describe('chatBudgetVerdict', () => {
  const ft = (text: string) => parseFollowThrough(text);
  const base = (text: string, over: Record<string, unknown> = {}) => classifyRunEnd({ finalText: parseFollowThrough(text).stripped, ...over });

  it('no split ⇒ the plain-chat verdict is returned unchanged (offers beside evidence, open plans — exactly as before)', () => {
    const done = { kind: 'done' as const };
    expect(chatBudgetVerdict({ split: false, followThrough: ft(''), base: done })).toBe(done);
    const cont = { kind: 'continue' as const, reason: 'unfinished_plan' as const };
    expect(chatBudgetVerdict({ split: false, followThrough: ft(''), base: cont })).toBe(cont);
  });

  it('split + "Follow-through: none" ⇒ done', () => {
    const t = 'Book the Harbour Room.\n\nFollow-through: none';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t) })).toEqual({ kind: 'done' });
  });

  it('split + named items ⇒ continue answer_first_split with the items', () => {
    const t = 'The Harbour Room is cheapest.\n\nFollow-through: check transit for the Loft; confirm weekend availability';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t) })).toEqual({ kind: 'continue', reason: 'answer_first_split', matched: 'check transit for the Loft; confirm weekend availability' });
  });

  it('split + NO line ⇒ the base verdict — a complete answer is never armed by construction', () => {
    const t = 'Book the Harbour Room: cheapest, seats 80, five minutes from the station.';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t) })).toEqual({ kind: 'done' });
    // …and the ordinary rules still apply: an open plan written this run continues
    const planned = base(t, { unfinishedSteps: 2, planTouchedThisRun: true });
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: planned })).toEqual({ kind: 'continue', reason: 'unfinished_plan' });
  });

  it('split + the answer needs the user (credentials) ⇒ waiting_user, no round — even with items named', () => {
    const t = 'I could not open the portal. Could you share the login details for it?\n\nFollow-through: read the portal figures';
    const v = chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t) });
    expect(v).toMatchObject({ kind: 'waiting_user', reason: 'credentials' });
  });

  it('split + "none" + a genuine question stays the user\'s (waiting_user)', () => {
    const t = 'Two rooms fit. Do you mean the downtown Annex or the airport one?\n\nFollow-through: none';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t) })).toMatchObject({ kind: 'waiting_user' });
  });
});

describe('the follow-through copy', () => {
  it('the continuation line names what is still running, else the stock line', () => {
    expect(chatBudgetContinuationLine('check transit; confirm availability.')).toBe('Still working on this in the background — check transit; confirm availability. I will post the result here.');
    expect(chatBudgetContinuationLine(null)).toBe(CONTINUATION_LINE);
    expect(chatBudgetContinuationLine('   ')).toBe(CONTINUATION_LINE);
  });

  it('ticket 8df7c3ec (reply_clutter_drift): raw internal follow-through items never render in the user line — the stock clean line replaces them, while the internal round brief keeps the raw items', () => {
    // Production 12-03: chat 5c3f302e msg 74f436d9 leaked the raw tool name + 36-char UUID; chat c0e22e36
    // msg 8c1393c7 the raw UUID + internal deploy run id — both straight through chatBudgetContinuationLine.
    expect(chatBudgetContinuationLine('send_chat_message to lane 442e4aea-d33a-4fe0-a866-89edc4b7e58a with the exact-oplaytcg-layout brief')).toBe(CONTINUATION_LINE);
    expect(chatBudgetContinuationLine('Wake Framework Operator (chat ed2795e4-ec81-41aa-a796-b2c168721fe5) for deploy wave 47177467187')).toBe(CONTINUATION_LINE);
    expect(chatBudgetContinuationLine('save_supervisor_state banking the directive and new goal')).toBe(CONTINUATION_LINE);
    // plain-English items keep naming the work (pre-ticket behaviour, unchanged)
    expect(chatBudgetContinuationLine('check transit; confirm availability.')).toBe('Still working on this in the background — check transit; confirm availability. I will post the result here.');
    // the internal brief (the background round's prompt, never user-visible) keeps the FULL raw items
    const note = chatBudgetContinuationNote({ items: 'send_chat_message to lane 442e4aea-d33a-4fe0-a866-89edc4b7e58a with the brief', done: [] });
    expect(note).toContain('It named: send_chat_message to lane 442e4aea-d33a-4fe0-a866-89edc4b7e58a');
  });

  it('the round brief says what is done, what remains and that the newest user message governs — with no supervisor wording', () => {
    const n = chatBudgetContinuationNote({ items: 'check transit', done: ['create_canvas→"venues"'] });
    expect(n).toContain('BACKGROUND FOLLOW-THROUGH: the user already has your answer');
    expect(n).toContain('It named: check transit.');
    expect(n).toContain('do NOT repeat: create_canvas→"venues"');
    expect(n).toContain('their newest message governs');
    expect(n).not.toMatch(/\bowner\b|WAKE|dispatch/);
    expect(chatBudgetContinuationNote({ items: null, done: [] })).toContain('do NOT repeat: nothing that changes state');
  });
});

describe('the research round rides the continuation machinery', () => {
  const stash: ContinuationRun = {
    taskId: 'task-1', round: 1, maxRounds: 1, reason: 'research_handoff', ofMessageId: 'row-1',
    startedAt: '2026-11-23T10:00:00.000Z', askText: 'compare the venues', answerFirst: { resumes: 0 },
  };

  it('its prompt keeps the marker (cap regex + stash recovery) and carries the research brief, never "your previous turn ended"', () => {
    const p = continuationPrompt({ round: 1, maxRounds: 1, reason: 'research_handoff', askText: 'compare the venues', previousAnswer: 'a quick take', stash });
    expect(isContinuationPrompt(p)).toBe(true);
    expect(p).toMatch(/^\[HARNESS CONTINUATION r1\/1 task=task-1 of=row-1 reason=research_handoff since=2026-11-23T10:00:00\.000Z af=0\]/);
    expect(p).toContain('This is the BACKGROUND RESEARCH run for the question below.');
    expect(p).toContain('Original ask: "compare the venues"');
    expect(p).not.toContain('ended before the task was finished');
    expect(p).not.toContain('Where you stopped');
    expect(parseContinuationRound(p)).toMatchObject({ round: 1, max: 1, taskId: 'task-1', ofMessageId: 'row-1', reason: 'research_handoff', answerFirstResumes: 0 });
  });

  it('a lost Redis stash is rebuilt from the marker as a research round', () => {
    const p = continuationPrompt({ round: 1, maxRounds: 1, reason: 'research_handoff', askText: 'compare the venues', previousAnswer: 'x', stash });
    const back = recoverContinuationFromPrompt(p, { startedAt: new Date('2026-11-23T11:00:00Z') });
    expect(back).toMatchObject({ taskId: 'task-1', round: 1, maxRounds: 1, reason: 'research_handoff', ofMessageId: 'row-1', askText: 'compare the venues', answerFirst: { resumes: 0 } });
  });

  it('a long question rides whole in "Full question:" (capped), the "Original ask" head stays single-line for recovery', () => {
    const long = `line one of the brief\n${'detail '.repeat(300)}`.trim();
    const p = continuationPrompt({ round: 1, maxRounds: 1, reason: 'research_handoff', askText: long.slice(0, 600), previousAnswer: 'x', stash, fullAsk: long });
    expect(p).toContain(`Full question:\n${long}`);
    const head = /Original ask: "([^"\n]*)"/.exec(p)?.[1] ?? '';
    expect(head.startsWith('line one of the brief detail detail')).toBe(true);
    expect(head.length).toBeLessThanOrEqual(600);
    const huge = 'x'.repeat(RESEARCH_QUESTION_MAX_CHARS + 500);
    const capped = continuationPrompt({ round: 1, maxRounds: 1, reason: 'research_handoff', askText: 'x', previousAnswer: 'x', stash, fullAsk: huge });
    expect(capped).toContain(`Full question:\n${'x'.repeat(RESEARCH_QUESTION_MAX_CHARS)}`);
    expect(capped).not.toContain('x'.repeat(RESEARCH_QUESTION_MAX_CHARS + 1));
  });

  it('a short question is not repeated in a "Full question" block', () => {
    const p = continuationPrompt({ round: 1, maxRounds: 1, reason: 'research_handoff', askText: 'compare the venues', previousAnswer: 'x', stash, fullAsk: 'compare the venues' });
    expect(p).not.toContain('Full question:');
  });

  it('armTurnContinuation: a per-task cap of 1 makes the research ONE round; the global cap 0 still kills it', async () => {
    const enqueue = jest.fn(async () => ({ id: 'pend-1' }));
    const armed = await armTurnContinuation({ chatId: 'c', userId: 'u', mode: 'deep_research', reason: 'research_handoff', askText: 'q', previousAnswer: 'take', ofMessageId: 'row-1', maxRounds: 1, fullAsk: 'q', answerFirst: { resumes: 0 } }, { enqueue });
    expect(armed).toMatchObject({ round: 1, maxRounds: 1, reason: 'research_handoff', answerFirst: { resumes: 0 } });
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ mode: 'deep_research', source: 'schedule', origin: { kind: 'schedule', continuation: armed } }));
    // a research round that somehow reads "continue" can never arm a second one
    expect(nextContinuationRound(armed!, { kind: 'continue', reason: 'offer_to_continue' })).toEqual({ stop: 'cap' });
    process.env.CONTINUATION_MAX_ROUNDS = '0';
    try {
      expect(await armTurnContinuation({ chatId: 'c', userId: 'u', mode: 'deep_research', reason: 'research_handoff', askText: 'q', previousAnswer: 'take', ofMessageId: 'row-1', maxRounds: 1 }, { enqueue })).toBeNull();
    } finally { delete process.env.CONTINUATION_MAX_ROUNDS; }
  });

  it('armTurnContinuation without a per-task cap keeps the global cap (the existing behaviour)', async () => {
    const enqueue = jest.fn(async () => ({ id: 'pend-1' }));
    const armed = await armTurnContinuation({ chatId: 'c', userId: 'u', mode: 'thinking', reason: 'unfinished_plan', askText: 'q', previousAnswer: 'a', ofMessageId: 'row-1' }, { enqueue });
    expect(armed).toMatchObject({ round: 1, maxRounds: 3 });
  });
});

describe('continuationCardCopy — one title per task on every path', () => {
  it('a research round reads as research', () => {
    expect(continuationCardCopy({ reason: 'research_handoff', round: 1, maxRounds: 1 })).toEqual({ title: RESEARCH_TASK_TITLE, running: RESEARCH_RUNNING_NOTE, done: RESEARCH_DONE_NOTE, failed: RESEARCH_FAILED_LINE });
  });

  it('every other round keeps the continuation title with plain notes (round numbers only past the first)', () => {
    expect(continuationCardCopy({ reason: 'answer_first_split', round: 1, maxRounds: 3 })).toEqual({ title: CONTINUATION_TASK_TITLE, running: BACKGROUND_RUNNING_NOTE, done: BACKGROUND_DONE_NOTE, failed: CONTINUATION_FAILED_LINE });
    expect(continuationCardCopy({ reason: 'unfinished_plan', round: 2, maxRounds: 3 }).running).toBe('Still working in the background (round 2 of 3) — the result will be posted in this chat.');
    expect(continuationCardCopy(null).title).toBe(CONTINUATION_TASK_TITLE);
    expect(continuationCardCopy({}).running).toBe(BACKGROUND_RUNNING_NOTE);
  });

  it('no card note is a question or machinery-speak', () => {
    for (const c of [continuationCardCopy({ reason: 'research_handoff' }), continuationCardCopy({ reason: 'answer_first_split' })]) {
      for (const line of [c.running, c.done]) expect(line).not.toMatch(/\?|harness|round 1 of/i);
    }
  });
});

describe('the metric row', () => {
  it('carries the two bars: first word against 3 s, answer-or-hand-off against the limit', () => {
    let t = 0;
    const o = createAnswerFirstObserver({ act: true, turnStartedAt: 0, deadlineMs: 45_000, now: () => t, notice: chatBudgetSplitNotice });
    const hook = o.hook();
    hook();
    o.observe('tool_call', { name: 'search_engine' });
    o.observe('tool_call', { name: 'scrape_as_markdown' });
    t = 51_000;
    hook();
    const meta = foregroundBudgetMetricMeta({
      chatId: 'c1', deadlineMs: 45_000, observer: o, ttftMs: 2_400, settleMs: 58_000, followThrough: parseFollowThrough('x\n\nFollow-through: check y'),
      verdict: 'continue:answer_first_split', handoff: 'follow_through', armed: true, researchTurn: false, limited: true, mode: 'thinking', lane: 'standard', leadModel: 'lead-1',
    });
    expect(meta).toEqual({
      chatId: 'c1', deadlineMs: 45_000, lookupMs: null, split: true, splitAtMs: 51_000, toolsBeforeSplit: 2, totalTools: 2,
      ttftMs: 2_400, firstWordInTarget: true, settleMs: 58_000, settleInBudget: false, followThrough: 'items',
      verdict: 'continue:answer_first_split', handoff: 'follow_through', armed: true, researchTurn: false, limited: true, mode: 'thinking', lane: 'standard', leadModel: 'lead-1',
    });
  });

  it('a turn with no first word and no observer still writes an honest row', () => {
    const meta = foregroundBudgetMetricMeta({ chatId: 'c1', deadlineMs: 45_000, observer: null, ttftMs: null, settleMs: 12_000, followThrough: null, verdict: 'none', handoff: null, armed: false, researchTurn: false, limited: false, mode: 'thinking', synthetic: true });
    expect(meta).toMatchObject({ split: false, splitAtMs: null, toolsBeforeSplit: 0, totalTools: 0, ttftMs: null, firstWordInTarget: null, settleInBudget: true, followThrough: null, limited: false, synthetic: true });
    expect(meta).not.toHaveProperty('lane');
  });

  it('77ab2033 — keys `lane` on the EXECUTED lane and carries planLane + the pre-token split', () => {
    // The recorded chat-ca0 row: planned quick, ran standard on the lead seat, 2905 ms pre-model / 4453 ms model.
    const meta = foregroundBudgetMetricMeta({
      chatId: 'c1', deadlineMs: 45_000, observer: null, ttftMs: 7_358, settleMs: 53_974, followThrough: null,
      verdict: 'done', handoff: null, armed: false, researchTurn: false, limited: true, mode: 'single_thinking',
      lane: 'quick', planLane: 'quick', ranLane: 'standard', preModelMs: 2_905, modelMs: 4_453, leadModel: 'lead-1',
    });
    expect(meta).toMatchObject({ lane: 'standard', planLane: 'quick', ttftMs: 7_358, preModelMs: 2_905, modelMs: 4_453 });
  });

  it("77ab2033 — a genuine Quick-lane execution keeps lane:'quick'", () => {
    // The recorded chat-4b3 row: ran the Quick lane (qwen3.8-flash), 5912 ms pre-model / 1800 ms model.
    const meta = foregroundBudgetMetricMeta({
      chatId: 'c1', deadlineMs: 45_000, observer: null, ttftMs: 7_712, settleMs: 48_075, followThrough: null,
      verdict: 'continue:answer_first_split', handoff: 'follow_through', armed: true, researchTurn: false, limited: true, mode: 'single_thinking',
      lane: 'quick', planLane: 'quick', ranLane: 'quick', preModelMs: 5_912, modelMs: 1_800, leadModel: 'qwen-1',
    });
    expect(meta).toMatchObject({ lane: 'quick', planLane: 'quick', preModelMs: 5_912, modelMs: 1_800 });
  });

  it('77ab2033 — FOREGROUND_BUDGET_RAN_LANE_DISABLED=1 restores the pre-fix row byte-for-byte', () => {
    const input: Parameters<typeof foregroundBudgetMetricMeta>[0] = {
      chatId: 'c1', deadlineMs: 45_000, observer: null, ttftMs: 7_358, settleMs: 53_974, followThrough: null,
      verdict: 'done', handoff: null, armed: false, researchTurn: false, limited: true, mode: 'single_thinking',
      lane: 'quick', planLane: 'quick', ranLane: 'standard', preModelMs: 2_905, modelMs: 4_453, leadModel: 'lead-1',
    };
    const disabled = foregroundBudgetMetricMeta(input, { FOREGROUND_BUDGET_RAN_LANE_DISABLED: '1' });
    const preFix = foregroundBudgetMetricMeta({ ...input, planLane: undefined, ranLane: undefined, preModelMs: undefined, modelMs: undefined }, {});
    expect(disabled).toEqual(preFix);
    expect(disabled).toMatchObject({ lane: 'quick' });
    expect(disabled).not.toHaveProperty('planLane');
    expect(disabled).not.toHaveProperty('preModelMs');
    expect(disabled).not.toHaveProperty('modelMs');
  });
});

// 2026-11-24 — a background pass that runs out of steps: production twice, a card "Finished" over missing lookups.
describe('a background pass says what is left and that arms the next pass', () => {
  const ft = (text: string) => parseFollowThrough(text);
  const DONE: RunEndVerdict = { kind: 'done' };
  it('applies to a plain chat\'s follow-through pass only', () => {
    expect(chatRoundFollowThroughApplies({ supervisorChat: false, hasStash: true, reason: 'answer_first_split' }, {})).toBe(true);
    expect(chatRoundFollowThroughApplies({ supervisorChat: false, hasStash: true, reason: 'research_handoff' }, {})).toBe(false);
    expect(chatRoundFollowThroughApplies({ supervisorChat: true, hasStash: true, reason: 'answer_first_split' }, {})).toBe(false);
    expect(chatRoundFollowThroughApplies({ supervisorChat: false, hasStash: false, reason: 'deadline_mid_task' }, {})).toBe(false);
    expect(chatRoundFollowThroughApplies({ supervisorChat: false, hasStash: true, reason: 'answer_first_split' }, { CHAT_ROUND_FOLLOW_THROUGH_DISABLED: '1' })).toBe(false);
    expect(chatRoundFollowThroughDisabled({ CHAT_ROUND_FOLLOW_THROUGH_DISABLED: 'true' })).toBe(false); // only '1'
  });
  it('the last-turn note asks for exactly the line the parser reads, both ways', () => {
    const n = chatBudgetRoundFinalNote();
    expect(n).toContain('Follow-through: <what is still left');
    expect(n).toContain('Follow-through: none');
    expect(n).toContain('do not ask the user whether to continue');
    expect(ft('Partial.\n\nFollow-through: weather for Hanoi')).toMatchObject({ found: true, none: false, items: 'weather for Hanoi' });
    expect(ft('Complete.\n\nFollow-through: none')).toMatchObject({ found: true, none: true });
  });
  it('no line ⇒ the base verdict, unchanged', () => {
    expect(chatBudgetRoundVerdict({ followThrough: ft('All done.'), base: DONE })).toBe(DONE);
    const cont: RunEndVerdict = { kind: 'continue', reason: 'unfinished_plan' };
    expect(chatBudgetRoundVerdict({ followThrough: ft('Partial.'), base: cont })).toBe(cont);
  });
  it('named items ⇒ another pass; "none" ⇒ done', () => {
    expect(chatBudgetRoundVerdict({ followThrough: ft('Partial.\n\nFollow-through: weather for Hanoi'), base: DONE })).toEqual({ kind: 'continue', reason: 'answer_first_split', matched: 'weather for Hanoi' });
    expect(chatBudgetRoundVerdict({ followThrough: ft('Complete.\n\nFollow-through: none'), base: { kind: 'continue', reason: 'unfinished_plan' } })).toEqual({ kind: 'done' });
  });
  it('a pass that needs the user first is never re-armed — except by a plain trailing question', () => {
    const creds: RunEndVerdict = { kind: 'waiting_user', reason: 'credentials', matched: 'password' };
    expect(chatBudgetRoundVerdict({ followThrough: ft('Need your password.\n\nFollow-through: check the booking'), base: creds })).toBe(creds);
    expect(chatBudgetRoundVerdict({ followThrough: ft('Need your password.\n\nFollow-through: none'), base: creds })).toBe(creds);
    const q: RunEndVerdict = { kind: 'waiting_user', reason: 'clarifying_question', matched: 'anything else' };
    expect(chatBudgetRoundVerdict({ followThrough: ft('Partial. Anything else?\n\nFollow-through: weather for Hanoi'), base: q }).kind).toBe('continue');
  });
});

// ── Answer-beat grace helper (pure rules; live mid-answer cut retired 2026-11-30) ──
describe('answer-beat grace helper', () => {
  it('the grace defaults to 2 s and is clamped to [0, 30 s]; blank / garbage reads as the default', () => {
    expect(chatForegroundAnswerBeatGraceMs({})).toBe(CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_DEFAULT);
    expect(chatForegroundAnswerBeatGraceMs({ CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS: '  ' })).toBe(CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_DEFAULT);
    expect(chatForegroundAnswerBeatGraceMs({ CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS: 'junk' })).toBe(CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_DEFAULT);
    expect(chatForegroundAnswerBeatGraceMs({ CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS: '0' })).toBe(0);
    expect(chatForegroundAnswerBeatGraceMs({ CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS: '999999' })).toBe(CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS_MAX);
    expect(chatForegroundAnswerBeatGraceMs({ CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS: '1234' })).toBe(1234);
  });
});

describe('FB-1 — the bound itself (chatBudgetAnswerBeatLimit)', () => {
  it('cutAt = turn start + limit + grace; the closing line follows the turn kind (plain split vs research quick take)', () => {
    const plain = chatBudgetAnswerBeatLimit({ turnStartedAt: 1_000, limitMs: 45_000, graceMs: 2_000, research: false });
    expect(plain.cutAt).toBe(48_000);
    expect(plain.closingLine).toBe(CHAT_BUDGET_ANSWER_CUT_LINE);
    const quick = chatBudgetAnswerBeatLimit({ turnStartedAt: 1_000, limitMs: 45_000, graceMs: 0, research: true });
    expect(quick.cutAt).toBe(46_000);
    expect(quick.closingLine).toBe(CHAT_BUDGET_QUICK_TAKE_CUT_LINE);
    // zero grace stays exact — the grace is a caller choice, never implicit
    expect(chatBudgetAnswerBeatLimit({ turnStartedAt: 10, limitMs: 15_000, graceMs: 0, research: false }).cutAt).toBe(15_010);
  });

  it('the closing lines are statements — never a question, never an offer — and carry no hygiene-banned token', () => {
    for (const line of [CHAT_BUDGET_ANSWER_CUT_LINE, CHAT_BUDGET_QUICK_TAKE_CUT_LINE, CHAT_BUDGET_ANSWER_CUT_HELD_LINE, CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE, CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE]) {
      expect(line.trim()).not.toMatch(/\?\s*$/);
      expect(line).not.toMatch(/\b(shall|should|want me|would you like|let me know|happy to)\b/i);
      expect(line).toContain('chat time limit');
      // prompt hygiene (the doctrine-line rule): no date, ticket id, env toggle or model id
      expect(line).not.toMatch(/\b(20\d\d-\d\d-\d\d|FB-1|todo [0-9a-f]+|CHAT_FOREGROUND|kimi|deepseek|glm)\b/i);
    }
    // the quick-take line points at the research run; the plain one at the follow-through
    expect(CHAT_BUDGET_QUICK_TAKE_CUT_LINE).toContain('research run');
    expect(CHAT_BUDGET_ANSWER_CUT_LINE).not.toContain('research');
    // the held/stopped variants make NO background promise — that is their whole point
    expect(CHAT_BUDGET_ANSWER_CUT_HELD_LINE).not.toContain('background and');
    expect(CHAT_BUDGET_QUICK_TAKE_CUT_HELD_LINE).not.toContain('background and');
    expect(CHAT_BUDGET_ANSWER_CUT_STOPPED_LINE).toContain('could not start');
  });

  it('931216c4 — WHOLE_HANDOFF_STOPPED_LINE: same family opening (the empty-spillover classifier must still see its own retraction), bounded, an honest terminal', () => {
    // a whole hand-off whose arm failed/never ran replaces its promise with this line: the opening stays in the
    // family (the uxFriction classifier anchors on it) so a retracted promise still counts as an unanswered turn —
    // the metric is the monitor on this class, and hiding the terminal state from it would blind the storm metric.
    expect(WHOLE_HANDOFF_STOPPED_LINE).toMatch(/^This is taking a bit longer to look up/);
    expect(WHOLE_HANDOFF_STOPPED_LINE.length).toBeLessThan(260); // wholeHandoffLine's BY-CONSTRUCTION convention
    expect(WHOLE_HANDOFF_STOPPED_LINE).toContain('could not start');
    expect(WHOLE_HANDOFF_STOPPED_LINE).toContain('will not be posted here');
    expect(WHOLE_HANDOFF_STOPPED_LINE).not.toMatch(/\?\s*$/);
    expect(WHOLE_HANDOFF_STOPPED_LINE).not.toMatch(/\b(shall|should|want me|would you like|let me know|happy to)\b/i);
    // no background promise survives — that is the line's whole point (same rule as the held/stopped family)
    expect(WHOLE_HANDOFF_STOPPED_LINE).not.toMatch(/background and will post|posted here in the next few minutes/);
    // prompt hygiene: no date, ticket id, env toggle or model id
    expect(WHOLE_HANDOFF_STOPPED_LINE).not.toMatch(/\b(20\d\d-\d\d-\d\d|FB-1|todo [0-9a-f]+|CHAT_FOREGROUND|kimi|deepseek|glm)\b/i);
  });
});

describe('FB-1 — chatBudgetVerdict with the answer beat cut', () => {
  const ft = (text: string) => parseFollowThrough(text);
  const base = (text: string, over: Record<string, unknown> = {}) => classifyRunEnd({ finalText: parseFollowThrough(text).stripped, ...over });

  it('cut + NO line ⇒ continue answer_first_split by construction — the harness line already promised the follow-through', () => {
    const t = 'The Harbour Room is cheapest at $2,400 and seats 80, but I have not checked tran'; // mid-sentence partial
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t), answerBeatCut: true }))
      .toEqual({ kind: 'continue', reason: 'answer_first_split', matched: 'the reply hit its chat time limit before finishing' });
  });

  it('cut + "none" ⇒ still armed — a cut partial that closed with "none" inside the ~250 ms race window does not strand the promised follow-through (ONE bounded round, waiting_user still wins)', () => {
    const t = 'Book the Harbour Room.\n\nFollow-through: none';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t), answerBeatCut: true }).kind).toBe('continue');
    const q = 'Two rooms fit. Do you mean the downtown Annex or the airport one?\n\nFollow-through: none';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(q), base: base(q), answerBeatCut: true })).toMatchObject({ kind: 'waiting_user' });
  });

  it('cut + the answer needs the user ⇒ waiting_user, no round — the user\'s reply unblocks the rest', () => {
    const t = 'I could not open the portal. Could you share the login details for it?';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t), answerBeatCut: true })).toMatchObject({ kind: 'waiting_user', reason: 'credentials' });
  });

  it('cut + named items ⇒ the normal items path, unchanged (the model named what remains before the cut)', () => {
    const t = 'The Harbour Room is cheapest.\n\nFollow-through: check transit for the Loft; confirm weekend availability';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t), answerBeatCut: true }))
      .toEqual({ kind: 'continue', reason: 'answer_first_split', matched: 'check transit for the Loft; confirm weekend availability' });
  });

  it('NO cut ⇒ every pre-FB-1 rule byte-for-byte (a missing line is still not evidence of unfinished work)', () => {
    const t = 'Book the Harbour Room: cheapest, seats 80, five minutes from the station.';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t), base: base(t) })).toEqual({ kind: 'done' });
    const t2 = 'Book the Harbour Room.\n\nFollow-through: none';
    expect(chatBudgetVerdict({ split: true, followThrough: ft(t2), base: base(t2) })).toEqual({ kind: 'done' });
  });
});

// ── 8e81002f (2026-12-04): the FIRST-BYTE budget of a limited turn ───────────────────────────
// Pure rules: the clamp math for one model turn's PRE-HEADER wait. The chat-agent wiring is pinned
// in foreground-budget.chat-agent.test.ts; the in-flight EFIRSTBYTE replay (a stalled provider cut
// at the clamp, a started stream never touched) is pinned in foreground-budget.8e81002f.replay.test.ts.

describe('8e81002f — the first-byte clamp of a limited turn (pure)', () => {
  const ENV = { [CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED_ENV]: undefined } as Record<string, string | undefined>;
  const deadline = chatBudgetFirstByteDeadline({ turnStartedAt: 1_000, limitMs: 120_000 });

  it('the deadline is post-context turn start + the FULL limit (the reserve is the wrap-up beat\'s room, not the clamp\'s)', () => {
    expect(deadline).toEqual({ deadlineAt: 121_000 });
  });

  it('clamps a custom-endpoint turn to what remains: 20 s left of a 120 s limit ⇒ a 20 s pre-header wait, not the 90 s default', () => {
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 101_000, defaultMs: 90_000, env: ENV })).toBe(20_000);
  });

  it('only ever TIGHTENS: plenty of budget (110 s left vs the 90 s default) ⇒ undefined — the provider default governs byte-for-byte, and an operator-tuned lower default is never loosened', () => {
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 11_000, defaultMs: 90_000, env: ENV })).toBeUndefined();
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 95_000, defaultMs: 30_000, env: ENV })).toBe(26_000); // 26 s left tightens a 30 s operator-tuned default
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 11_000, defaultMs: 30_000, env: ENV })).toBeUndefined(); // 110 s left would LOOSEN it — the 30 s default governs
  });

  it('a built-in (no default bound) is bounded by the budget: 110 s left ⇒ 110 s, past the deadline ⇒ the floor', () => {
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 11_000, env: ENV })).toBe(110_000);
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 125_000, env: ENV })).toBe(CHAT_FOREGROUND_FIRST_BYTE_FLOOR_MS);
    expect(CHAT_FOREGROUND_FIRST_BYTE_FLOOR_MS).toBe(10_000);
  });

  it('never below the floor: 3 s left (and past-deadline) ⇒ the 10 s floor — a late failover still gets one real chance instead of insta-failing', () => {
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 118_000, defaultMs: 90_000, env: ENV })).toBe(10_000);
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 200_000, defaultMs: 90_000, env: ENV })).toBe(10_000);
  });

  it('the frontier 180 s default is tightened only when the budget is actually tighter than it', () => {
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 11_000, defaultMs: 180_000, env: ENV })).toBe(110_000);
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 95_000, defaultMs: 180_000, env: ENV })).toBe(26_000);
  });

  it('kill switch: CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED=1|true|on ⇒ undefined (the provider defaults again); fail-open: a throwing env read reads as disabled', () => {
    expect(chatFirstByteClampDisabled({ [CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED_ENV]: '1' })).toBe(true);
    expect(chatFirstByteClampDisabled({ [CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED_ENV]: 'true' })).toBe(true);
    expect(chatFirstByteClampDisabled({ [CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED_ENV]: 'on' })).toBe(true);
    expect(chatFirstByteClampDisabled(ENV)).toBe(false);
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 101_000, defaultMs: 90_000, env: { [CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED_ENV]: '1' } })).toBeUndefined();
    // fail-open, exercised (8e81002f review NIT-2: the throw path was asserted by
    // title only before): an env whose read THROWS reads as disabled — the clamp
    // is simply absent (pre-lever behaviour), never a new failure mode.
    const throwing: Record<string, string> = {};
    Object.defineProperty(throwing, CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED_ENV, { get() { throw new Error('boom'); } });
    expect(chatFirstByteClampDisabled(throwing)).toBe(true);
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 101_000, defaultMs: 90_000, env: throwing })).toBeUndefined();
  });

  it('the operator-level first-byte kill governs: CUSTOM_ENDPOINT_FIRST_BYTE_DISABLED=1 ⇒ no clamp either (the budget never reintroduces EFIRSTBYTE behind the operator\'s back)', () => {
    expect(chatBudgetFirstByteClampMs({ deadlineAt: 121_000, now: 101_000, defaultMs: 90_000, env: { ...ENV, CUSTOM_ENDPOINT_FIRST_BYTE_DISABLED: '1' } })).toBeUndefined();
  });
});
