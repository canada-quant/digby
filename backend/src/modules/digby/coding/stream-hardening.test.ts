import * as http from 'http';
import { EventEmitter } from 'events';
import {
  RunawayStreamWatch,
  isRepetitionDominated,
  isRunawayRepetition,
  hasHighDistinctLineRatio,
  DISTINCT_LINE_RATIO,
  sweepDeadPoolSockets,
  createLivenessHttpAgents,
  RejectedThinkingTracker,
  fingerprintThinkingBlock,
  isAnthropicThinkingSignatureRejection,
  EmptyResponseGuard,
  emptyRetryBudget,
  DEFAULT_EMPTY_RETRY_BUDGET,
  REDUCED_EMPTY_RETRY_BUDGET,
} from './stream-hardening';

describe('RunawayStreamWatch & repetition guards', () => {
  it('detects periodic-run loops on both content and reasoning channels', () => {
    const contentWatch = new RunawayStreamWatch({ minChars: 2000, tailChars: 8000 });
    const reasoningWatch = new RunawayStreamWatch({ minChars: 2000, tailChars: 8000 });
    const loopUnit = 'Wait, let me double-check the exact schema constraint before calling the next tool so nothing breaks. ';

    let contentTripped = false;
    let reasoningTripped = false;
    for (let i = 0; i < 60; i++) {
      if (contentWatch.feed(loopUnit)) contentTripped = true;
      if (reasoningWatch.feed(loopUnit)) reasoningTripped = true;
    }
    expect(contentTripped).toBe(true);
    expect(contentWatch.tripped).toBe(true);
    expect(reasoningTripped).toBe(true);
    expect(reasoningWatch.tripped).toBe(true);
  });

  it('catches long-period multi-paragraph loops via anchor expansion', () => {
    const para =
      'Paragraph A: analyzing module boundary conditions and checking the serialization format for edge case #1.\n' +
      'Paragraph B: verifying database index cardinality and confirming query planner cost estimates stay linear.\n' +
      'Paragraph C: cross-checking test fixtures against production constraints before issuing the final edit.\n';
    const looped = para.repeat(8);
    expect(isRepetitionDominated(looped)).toBe(true);
    expect(isRunawayRepetition(looped)).toBe(true);
  });

  it('DISTINCT_LINE_RATIO = 0.5 false-positive guard allows distinct SQL INSERT / CSV / table batches', () => {
    expect(DISTINCT_LINE_RATIO).toBe(0.5);
    const sqlBatch = Array.from(
      { length: 250 },
      (_, i) =>
        `INSERT INTO analytics_events (tenant_id, region, category, status, payload_hash, seq) VALUES ('tenant-ca-01', 'ca-central-1', 'audit_log', 'verified', 'hash_${String(i).padStart(6, '0')}', ${i});`,
    ).join('\n');

    expect(hasHighDistinctLineRatio(sqlBatch)).toBe(true);
    expect(isRunawayRepetition(sqlBatch)).toBe(false);

    const watch = new RunawayStreamWatch();
    let tripped = false;
    for (const line of sqlBatch.split('\n')) {
      if (watch.feed(line + '\n')) tripped = true;
    }
    expect(tripped).toBe(false);

    const csvBatch = [
      'id,country,region,service_tier,currency,amount_cents,checksum',
      ...Array.from(
        { length: 300 },
        (_, i) => `row-${i},Canada,British-Columbia,enterprise-sovereign,CAD,${1000 + i},chk_${i * 17}`,
      ),
    ].join('\n');
    expect(hasHighDistinctLineRatio(csvBatch)).toBe(true);
    expect(isRunawayRepetition(csvBatch)).toBe(false);
  });
});

describe('sweepDeadPoolSockets & createLivenessHttpAgents', () => {
  it('destroys and evicts destroyed, readableEnded (CLOSE-WAIT), and half-closed sockets while preserving healthy sockets', () => {
    const makeSock = (over: Record<string, any> = {}) => {
      const s: any = Object.assign(new EventEmitter(), {
        destroyed: false,
        closed: false,
        readableEnded: false,
        writableEnded: false,
        readyState: 'open',
        destroy: jest.fn(function (this: any) { this.destroyed = true; }),
        ...over,
      });
      return s;
    };

    const healthy = makeSock();
    const closeWait = makeSock({ readableEnded: true });
    const alreadyDestroyed = makeSock({ destroyed: true });
    const halfClosed = makeSock({ readyState: 'writeOnly' });

    const fakeAgent: any = {
      freeSockets: {
        'api.example.test:443:': [healthy, closeWait, alreadyDestroyed],
        'stale.example.test:443:': [halfClosed],
      },
    };

    const res = sweepDeadPoolSockets(fakeAgent);
    expect(res).toEqual({ swept: 3, inspected: 4 });
    expect(healthy.destroy).not.toHaveBeenCalled();
    expect(closeWait.destroy).toHaveBeenCalledTimes(1);
    expect(alreadyDestroyed.destroy).toHaveBeenCalledTimes(1);
    expect(halfClosed.destroy).toHaveBeenCalledTimes(1);
    expect(fakeAgent.freeSockets['api.example.test:443:']).toEqual([healthy]);
    expect(fakeAgent.freeSockets['stale.example.test:443:']).toBeUndefined();
  });

  it('createLivenessHttpAgents creates keep-alive http/https agents and sweeps cleanly', () => {
    const agents = createLivenessHttpAgents({ maxSockets: 16, maxFreeSockets: 4 });
    expect(agents.httpAgent).toBeInstanceOf(http.Agent);
    expect(agents.httpsAgent).toBeDefined();
    expect(agents.sweep()).toEqual({ swept: 0, inspected: 0 });
    agents.destroy();
  });
});

describe('RejectedThinkingTracker & Anthropic signature rejection detection', () => {
  it('fingerprints thinking & redacted_thinking blocks deterministically via SHA-256', () => {
    const fp1 = fingerprintThinkingBlock({ type: 'thinking', thinking: 'a', signature: 'sig-abc' });
    const fp2 = fingerprintThinkingBlock({ type: 'thinking', thinking: 'different', signature: 'sig-abc' });
    const fp3 = fingerprintThinkingBlock({ type: 'redacted_thinking', data: 'opaque-xyz' });
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
    expect(fp3).toMatch(/^[0-9a-f]{64}$/);
    expect(fp3).not.toBe(fp1);
    expect(fingerprintThinkingBlock({ type: 'text', text: 'hi' })).toBeNull();
    expect(fingerprintThinkingBlock({ type: 'thinking', thinking: 'no-sig' })).toBeNull();
  });

  it('detects Anthropic thinking-signature 400 errors accurately', () => {
    expect(isAnthropicThinkingSignatureRejection('messages.2.content.0: Invalid `signature` in `thinking` block')).toBe(true);
    expect(isAnthropicThinkingSignatureRejection('thinking blocks cannot be modified once generated')).toBe(true);
    expect(isAnthropicThinkingSignatureRejection('corrupted redacted_thinking signature')).toBe(true);
    expect(isAnthropicThinkingSignatureRejection('max_tokens must be <= 8192')).toBe(false);
  });

  it('strips rejected thinking blocks copy-on-write per session without mutating canonical transcript', () => {
    const tracker = new RejectedThinkingTracker();
    const canonicalContent = [
      { type: 'thinking', thinking: 'secret thought', signature: 'bad-sig-1' },
      { type: 'redacted_thinking', data: 'bad-redacted-1' },
      { type: 'text', text: 'Visible answer' },
    ];
    const canonicalMessages = [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: canonicalContent,
        reasoning_content: 'secret thought',
      },
    ];

    expect(tracker.rememberRejected('sess-A', canonicalMessages)).toBe(2);

    // Strip on replay for sess-A
    const stripped = tracker.stripRejected('sess-A', canonicalMessages);
    expect(stripped.removed).toBe(2);
    expect(stripped.messages[1].content).toEqual([{ type: 'text', text: 'Visible answer' }]);
    expect(stripped.messages[1].reasoning_content).toBeUndefined();

    // Canonical input is completely unmutated!
    expect(canonicalContent).toHaveLength(3);
    expect(canonicalMessages[1].content).toBe(canonicalContent);
    expect(canonicalMessages[1].reasoning_content).toBe('secret thought');

    // A NEW valid signed thinking block produced later in the same session still replays intact
    const withFreshBlock = [
      ...canonicalMessages,
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'fresh thought', signature: 'good-sig-2' },
          { type: 'text', text: 'Next answer' },
        ],
      },
    ];
    const strippedLater = tracker.stripRejected('sess-A', withFreshBlock);
    expect(strippedLater.removed).toBe(2);
    expect(strippedLater.messages[2].content).toHaveLength(2);
    expect(strippedLater.messages[2].content[0]).toMatchObject({ type: 'thinking', signature: 'good-sig-2' });

    // Other sessions are isolated
    expect(tracker.stripRejected('sess-B', canonicalMessages).removed).toBe(0);
  });
});

describe('EmptyResponseGuard & emptyRetryBudget', () => {
  it('reduces retry budget from 3 to 1 when estimated input cost >= $0.25 and fails open otherwise', () => {
    expect(emptyRetryBudget(null)).toBe(DEFAULT_EMPTY_RETRY_BUDGET);
    expect(emptyRetryBudget(undefined)).toBe(DEFAULT_EMPTY_RETRY_BUDGET);
    expect(emptyRetryBudget(Number.NaN)).toBe(DEFAULT_EMPTY_RETRY_BUDGET);
    expect(emptyRetryBudget(0.10)).toBe(DEFAULT_EMPTY_RETRY_BUDGET);
    expect(emptyRetryBudget(0.249)).toBe(DEFAULT_EMPTY_RETRY_BUDGET);
    expect(emptyRetryBudget(0.25)).toBe(REDUCED_EMPTY_RETRY_BUDGET);
    expect(emptyRetryBudget(1.40)).toBe(REDUCED_EMPTY_RETRY_BUDGET);
  });

  it('fast-failovers after 2 consecutive proven 0-output + 0-reasoning empties for the same (model, endpoint, finishReason)', () => {
    const guard = new EmptyResponseGuard();
    const first = guard.record({
      model: 'glm-5.3',
      endpoint: 'https://api.example.test/v1',
      finishReason: 'stop',
      usagePresent: true,
      promptTokens: 12_000,
      completionTokens: 0,
      reasoningTokens: 0,
      estimatedInputCostUsd: 0.05,
    });
    expect(first.deterministicFailover).toBe(false);
    expect(first.retryBudget).toBe(3);

    const second = guard.record({
      model: 'glm-5.3',
      endpoint: 'https://api.example.test/v1',
      finishReason: 'stop',
      usagePresent: true,
      promptTokens: 12_000,
      completionTokens: 0,
      reasoningTokens: 0,
      estimatedInputCostUsd: 0.30,
    });
    expect(second.deterministicFailover).toBe(true);
    expect(second.retryBudget).toBe(1);
    expect(second.streakCount).toBe(2);
    expect(second.streakCostUsd).toBeCloseTo(0.35, 5);
  });

  it('fails open when signature differs or any attempt produced reasoning/output tokens', () => {
    const guard1 = new EmptyResponseGuard();
    guard1.record({
      model: 'glm-5.3',
      endpoint: 'https://ep-a.test',
      finishReason: 'stop',
      usagePresent: true,
      promptTokens: 1000,
      completionTokens: 0,
      reasoningTokens: 50,
    });
    const res1 = guard1.record({
      model: 'glm-5.3',
      endpoint: 'https://ep-a.test',
      finishReason: 'stop',
      usagePresent: true,
      promptTokens: 1000,
      completionTokens: 0,
      reasoningTokens: 0,
    });
    expect(res1.deterministicFailover).toBe(false);

    const guard2 = new EmptyResponseGuard();
    guard2.record({
      model: 'glm-5.3',
      endpoint: 'https://ep-a.test',
      finishReason: 'stop',
      usagePresent: false,
      observedContent: false,
      observedReasoning: false,
    });
    const res2 = guard2.record({
      model: 'glm-5.3',
      endpoint: 'https://ep-b.test',
      finishReason: 'stop',
      usagePresent: false,
      observedContent: false,
      observedReasoning: false,
    });
    expect(res2.deterministicFailover).toBe(false);
  });
});
