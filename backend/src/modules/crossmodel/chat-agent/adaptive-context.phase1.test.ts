/**
 * Memory & Context Upgrade — Phase 1 Regression Pins:
 *   1. Model-window-adaptive history sizing (1M vs 256k vs standard seats)
 *      + pull-back pointer when earlier messages sit outside the active window
 *   2. Trivial acknowledgement / confirmation fast-path (`isTrivialAckMessage`)
 *   3. KV-cache-stable prefix vs per-turn volatile context split (`buildCacheTieredContext`)
 */

import {
  computeAdaptiveHistoryBudget,
  applyAdaptiveHistoryWindow,
  isActiveSessionHistory,
  ACTIVE_SESSION_PRESERVE_MS,
  isTrivialAckMessage,
  buildCacheTieredContext,
  type SimpleConversationMessage,
} from './adaptive-context';

describe('Phase 1 — Model-window-adaptive history budgets', () => {
  it('scales history capacity cleanly across 1M, 256k, and standard context windows', () => {
    const b1m = computeAdaptiveHistoryBudget(4_000_000);
    expect(b1m.tier).toBe('1m');
    expect(b1m.maxMessages).toBe(24);
    expect(b1m.maxAssistantChars).toBe(8_000);
    expect(b1m.maxLastAssistantChars).toBe(16_000);
    expect(b1m.totalHistoryCharBudget).toBe(140_000);

    const b256k = computeAdaptiveHistoryBudget(800_000);
    expect(b256k.tier).toBe('256k');
    expect(b256k.maxMessages).toBe(16);
    expect(b256k.maxAssistantChars).toBe(5_500);
    expect(b256k.maxLastAssistantChars).toBe(11_000);

    const bStd = computeAdaptiveHistoryBudget(120_000);
    expect(bStd.tier).toBe('standard');
    expect(bStd.maxMessages).toBe(8);
    expect(bStd.maxAssistantChars).toBe(2_400);
    expect(bStd.maxLastAssistantChars).toBe(3_500);

    // Unknown/null falls back to conservative standard defaults (backwards compatible)
    expect(computeAdaptiveHistoryBudget(null)).toEqual(bStd);
    expect(computeAdaptiveHistoryBudget(null, { machineWake: true }).maxMessages).toBe(24);
  });

  it('preserves long deep-research synthesis intact on 1M models and emits pull-back pointer when older turns are omitted', () => {
    const history: SimpleConversationMessage[] = [];
    for (let i = 1; i <= 18; i++) {
      history.push({ role: 'user', content: `Turn ${i} question` });
      history.push({ role: 'assistant', content: i === 18 ? 'R'.repeat(12_000) : `Answer ${i} ` + 'x'.repeat(4_000) });
    }
    // 36 messages total
    const res1m = applyAdaptiveHistoryWindow(history, { modelContextChars: 4_000_000, chatId: 'chat-a9c8' });
    expect(res1m.history.length).toBe(24);
    // Last assistant message (12,000 chars) stays 100% intact under 16,000 cap (no truncation!)
    expect(res1m.history[res1m.history.length - 1].content).toBe('R'.repeat(12_000));
    expect(res1m.omittedCount).toBe(12);
    expect(res1m.omittedNotice).toContain('12 earlier message(s)');
    expect(res1m.omittedNotice).toContain('get_chat_messages');
    expect(res1m.omittedNotice).toContain('chat-a9c8');

    // On a standard small model, last assistant is truncated at 3,500 and only 8 messages kept
    const resStd = applyAdaptiveHistoryWindow(history, { modelContextChars: 120_000, chatId: 'chat-a9c8' });
    expect(resStd.history.length).toBe(8);
    expect(resStd.history[resStd.history.length - 1].content).toContain('truncated for brevity — 12000 chars total');
    expect(resStd.omittedCount).toBe(28);
  });

  it('enforces totalHistoryCharBudget while keeping at least the newest 4 messages', () => {
    const huge: SimpleConversationMessage[] = Array.from({ length: 24 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: i % 2 === 0 ? 'u'.repeat(15_000) : 'a'.repeat(8_000),
    }));
    const res = applyAdaptiveHistoryWindow(huge, { modelContextChars: 4_000_000, chatId: 'c1' });
    expect(res.history.length).toBeGreaterThanOrEqual(4);
    expect(res.history.length).toBeLessThan(24);
    expect(res.omittedCount).toBeGreaterThan(0);
  });

  it('preserves recent active-session user turns even when surface topic shifts (cross-turn constraint carryover)', () => {
    const t0 = Date.UTC(2026, 11, 3, 15, 0, 0);
    const medicalHistory: SimpleConversationMessage[] = [
      {
        role: 'user',
        content: 'For background, I take a strong immunosuppressant and have a heart condition.',
        createdAt: new Date(t0),
      },
      {
        role: 'assistant',
        content: 'Got it — I will keep your medication and cardiac history in mind.',
        createdAt: new Date(t0 + 5_000),
      },
    ];
    // 2 minutes later in the SAME live session, topic shifts to Colombia travel:
    const liveNow = t0 + 120_000;
    expect(isActiveSessionHistory(medicalHistory, liveNow)).toBe(true);
    const liveRes = applyAdaptiveHistoryWindow(medicalHistory, {
      modelContextChars: 4_000_000,
      chatId: 'chat-med-travel',
      currentMessage: 'What travel guidance and vaccines should I prepare for Ibague, Colombia?',
      nowMs: liveNow,
      precomputedTopicShifted: true,
    });
    expect(liveRes.topicShifted).toBe(false);
    expect(liveRes.history).toHaveLength(2);
    expect(liveRes.history[0].content).toContain('immunosuppressant');

    // Beyond the active-session grace window (e.g. hours later), topic-shift isolation still applies cleanly:
    const laterNow = t0 + ACTIVE_SESSION_PRESERVE_MS + 60_000;
    expect(isActiveSessionHistory(medicalHistory, laterNow)).toBe(false);
    const laterRes = applyAdaptiveHistoryWindow(medicalHistory, {
      modelContextChars: 4_000_000,
      chatId: 'chat-med-travel',
      currentMessage: 'Best desk lamps at IKEA right now',
      nowMs: laterNow,
      precomputedTopicShifted: true,
    });
    expect(laterRes.topicShifted).toBe(true);
    expect(laterRes.history).toEqual([]);
  });
});

describe('Phase 1 — Trivial acknowledgement fast-path', () => {
  it.each([
    'yes', 'Yes!', 'go ahead', 'Looks good.', 'ok, proceed!', 'confirmed',
    'ship it', 'thanks!', 'LGTM', 'do it', 'sure thing', 'no', 'cancel',
  ])('matches pure ack %j', (msg) => {
    expect(isTrivialAckMessage(msg)).toBe(true);
  });

  it.each([
    'yes?',
    'go ahead and check https://equinix.com/ka1',
    'yes, change the price to CAD 4.80 and add Kamloops',
    'proceed with chat a9c888d0',
    'what did we decide on CQL?',
    'ok `npm test`',
    '',
  ])('does NOT skip retrieval on substantive message %j', (msg) => {
    expect(isTrivialAckMessage(msg)).toBe(false);
  });
});

describe('Phase 1 — KV-cache-stable vs turn-volatile context split', () => {
  it('keeps static blocks byte-identical across turns when volatile clock and RAG change', () => {
    const turn1 = buildCacheTieredContext({
      staticBlocks: ['SHARED RULES', 'PLATFORM IDENTITY', 'PROJECT: CQL'],
      volatileBlocks: ['[CURRENT DATE & TIME] 10:00Z', 'RAG hit A', 'User memory fact 1'],
    });
    const turn2 = buildCacheTieredContext({
      staticBlocks: ['SHARED RULES', 'PLATFORM IDENTITY', 'PROJECT: CQL'],
      volatileBlocks: ['[CURRENT DATE & TIME] 10:05Z', 'RAG hit B', 'User memory fact 2'],
    });
    expect(turn1.cacheStableContext).toBe(turn2.cacheStableContext);
    expect(turn1.cacheStableContext).not.toContain('10:00Z');
    expect(turn1.turnVolatileContext).toContain('10:00Z');
    expect(turn2.turnVolatileContext).toContain('10:05Z');
    expect(turn1.turnVolatileContext).not.toBe(turn2.turnVolatileContext);
  });
});
