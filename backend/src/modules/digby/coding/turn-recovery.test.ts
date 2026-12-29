/**
 * turn-recovery.ts — the truncated-thinking recovery decision (2026-09-11):
 * a thinking model that spent its whole per-turn budget reasoning and returned
 * no content must be retried with more budget / less thinking, not treated as
 * "the model answered nothing" (the glm-5.3 supervisor-seat failure).
 */

import {
  isEmptyTruncatedTurn,
  isTruncatedToolCallTurn,
  isTruncatedProseTurn,
  findContinuationOverlap,
  joinTruncatedParts,
  boostedOutputCap,
  shouldDisableThinkingOnRetry,
  recoveryExtras,
  truncationCapKey,
  TRUNCATION_RECOVERY_MIN_MAX_TOKENS,
  shouldEmitStepBudgetWrapUpNotice,
  buildStepBudgetWrapUpNotice,
} from './turn-recovery';

// The live kimi-k3 seat shape (coding-model.ts resolveProvider('kimi-k3'):
// extra + omitParams), mirrored here so this file stays pure — importing
// coding-model.ts pulls in env validation, which exits the jest process.
// Seat cap 16,384 → 65,536 on 2026-09-20 (ticket 22c309f4): K3's reasoning
// counts against max_completion_tokens; 65,536 = the recovery floor below.
const KIMI_K3_SEAT = {
  model: 'kimi-k3',
  extra: { max_completion_tokens: 65536 } as Record<string, any>,
  omitParams: ['max_tokens', 'stream_options'] as string[],
};

describe('isEmptyTruncatedTurn', () => {
  it('true for finish_reason length with no content (the GLM final-note failure)', () => {
    expect(isEmptyTruncatedTurn({ content: '', reasoning: 'x'.repeat(5000), finishReason: 'length', toolCalls: [] })).toBe(true);
    expect(isEmptyTruncatedTurn({ content: '   ', finishReason: 'length', toolCalls: [] })).toBe(true);
  });
  it('true for reasoning-only output even when the provider said stop', () => {
    expect(isEmptyTruncatedTurn({ content: '', reasoning: 'thinking…', finishReason: 'stop', toolCalls: [] })).toBe(true);
  });
  it('false when the model answered, called a tool, was cancelled, or errored', () => {
    expect(isEmptyTruncatedTurn({ content: 'Here is the ledger.', reasoning: 'r', finishReason: 'length', toolCalls: [] })).toBe(false);
    expect(isEmptyTruncatedTurn({ content: '', reasoning: 'r', finishReason: 'tool_calls', toolCalls: [{}] })).toBe(false);
    expect(isEmptyTruncatedTurn({ content: '', reasoning: 'r', finishReason: 'cancelled', toolCalls: [] })).toBe(false);
    expect(isEmptyTruncatedTurn({ content: '', reasoning: '', finishReason: 'error', toolCalls: [] })).toBe(false);
    // A plain empty 'stop' with no reasoning is a different (provider blip) class — not ours.
    expect(isEmptyTruncatedTurn({ content: '', reasoning: '', finishReason: 'stop', toolCalls: [] })).toBe(false);
  });
});

describe('recoveryExtras', () => {
  it('doubles the output budget with a 65,536 floor and steps max reasoning down to high, preserving other extras', () => {
    const glm = { thinking: { type: 'enabled' }, reasoning_effort: 'max', temperature: 0.6, max_tokens: 65536 };
    const out = recoveryExtras(glm);
    expect(out).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high', temperature: 0.6, max_tokens: 131072 });
    expect(glm.reasoning_effort).toBe('max'); // pure — input untouched
  });
  it('uses the 16k runModelTurn default when the seat carries no max_tokens and leaves non-max effort alone', () => {
    expect(recoveryExtras({ reasoning_effort: 'high' })).toEqual({ reasoning_effort: 'high', max_tokens: TRUNCATION_RECOVERY_MIN_MAX_TOKENS });
    expect(recoveryExtras(undefined)).toEqual({ max_tokens: TRUNCATION_RECOVERY_MIN_MAX_TOKENS });
  });

  // Review 2026-09-13 issue 6: Kimi K3 strips max_tokens via omitParams, so the
  // recovery must raise max_completion_tokens — the old shape re-rolled 16,384.
  describe('provider-aware cap key (review 2026-09-13 issue 6)', () => {
    it('raises max_completion_tokens (not max_tokens) when the seat carries that key', () => {
      const out = recoveryExtras({ max_completion_tokens: 16384 }, ['max_tokens', 'stream_options']);
      expect(out).toEqual({ max_completion_tokens: TRUNCATION_RECOVERY_MIN_MAX_TOKENS });
      expect(out).not.toHaveProperty('max_tokens');
    });
    it('doubles an already-raised max_completion_tokens above the floor', () => {
      expect(recoveryExtras({ max_completion_tokens: 65536 }, ['max_tokens'])).toEqual({ max_completion_tokens: 131072 });
    });
    it('uses max_completion_tokens when max_tokens is omitted even if no cap is set yet', () => {
      expect(recoveryExtras({}, ['max_tokens'])).toEqual({ max_completion_tokens: TRUNCATION_RECOVERY_MIN_MAX_TOKENS });
      expect(truncationCapKey({}, ['max_tokens'])).toBe('max_completion_tokens');
    });
    it('keeps max_tokens for seats that honour it (GLM/DeepSeek/custom endpoints)', () => {
      expect(truncationCapKey({ max_tokens: 65536 }, ['stream_options'])).toBe('max_tokens');
      expect(truncationCapKey(undefined, undefined)).toBe('max_tokens');
      expect(recoveryExtras({ max_tokens: 65536, reasoning_effort: 'max' }, ['stream_options']))
        .toEqual({ max_tokens: 131072, reasoning_effort: 'high' });
    });
    it('survives the real payload assembly for the live kimi-k3 seat: the raised cap is not the stripped key', () => {
      const kimi = KIMI_K3_SEAT;
      const recovered = { ...kimi, extra: recoveryExtras(kimi.extra, kimi.omitParams) };
      // Mirror runModelTurn's assembly: default max_tokens, spread extras, then strip omitParams.
      const payload: any = { max_tokens: 16384, ...recovered.extra };
      for (const k of recovered.omitParams ?? []) delete payload[k];
      expect(payload.max_tokens).toBeUndefined();
      // Seat cap 65,536 (22c309f4) doubles to 131,072 — K3's documented default.
      expect(payload.max_completion_tokens).toBe(131_072);
      expect(payload.max_completion_tokens).toBeGreaterThan(kimi.extra.max_completion_tokens);
      // Kimi K3's documented max_completion_tokens ceiling (platform.kimi.ai, 2026-09-13) — the raise must stay inside it.
      expect(payload.max_completion_tokens).toBeLessThanOrEqual(1_048_576);
      expect(kimi.extra.max_completion_tokens).toBe(65536); // pure — the resolved config is untouched
    });
  });

  describe('shouldEmitStepBudgetWrapUpNotice / buildStepBudgetWrapUpNotice', () => {
    it('fires once near stepBudget ceiling on >=10-step chat & coding runs', () => {
      const base60 = {
        profileKind: 'chat',
        step: 54,
        stepBudget: 60,
        alreadyEmitted: false,
        wrapUpNoticeEmitted: false,
        lastStep: false,
        deadlineHit: false,
        hasTools: true,
      };
      expect(shouldEmitStepBudgetWrapUpNotice(base60)).toEqual({ emit: true, remainingToolSteps: 5 });
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, step: 53 })).toEqual({ emit: false, remainingToolSteps: 6 });

      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, stepBudget: 20, step: 15 }).emit).toBe(false);
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, stepBudget: 20, step: 16 })).toEqual({ emit: true, remainingToolSteps: 3 });

      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, profileKind: 'coding', stepBudget: 200, step: 193 }).emit).toBe(false);
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, profileKind: 'coding', stepBudget: 200, step: 194 })).toEqual({ emit: true, remainingToolSteps: 5 });

      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, stepBudget: 9, step: 6 }).emit).toBe(false);
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, step: 0 }).emit).toBe(false);
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, lastStep: true, step: 59 }).emit).toBe(false);
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, alreadyEmitted: true }).emit).toBe(false);
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, wrapUpNoticeEmitted: true }).emit).toBe(false);
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, deadlineHit: true }).emit).toBe(false);
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, hasTools: false }).emit).toBe(false);
      expect(shouldEmitStepBudgetWrapUpNotice({ ...base60, profileKind: 'utility' }).emit).toBe(false);

      const chatNotice = buildStepBudgetWrapUpNotice('chat', 5);
      expect(chatNotice).toContain('[HARNESS STEP BUDGET');
      expect(chatNotice).toContain('Only 5 tool-calling steps remain');
      expect(chatNotice).toContain('Stop redundant read/search/pagination loops');

      const codingNotice = buildStepBudgetWrapUpNotice('coding', 1);
      expect(codingNotice).toContain('Only 1 tool-calling step remains');
      expect(codingNotice).toContain('write, verify, and finalize your requested deliverables');
    });
  });
});

describe('finish_reason=length recovery: truncated tool calls, KMP prose continuation, cap escalation', () => {
  it('isTruncatedToolCallTurn detects incomplete or unparseable tool calls on finish_reason=length', () => {
    expect(isTruncatedToolCallTurn({
      finishReason: 'length',
      toolCalls: [{ id: 'c1', name: 'write_file', arguments: '{"path":"a.ts","content":"unterminated' }],
    })).toBe(true);
    expect(isTruncatedToolCallTurn({
      finishReason: 'length',
      toolCalls: [{ id: 'c1', name: 'write_file', arguments: '' }],
    })).toBe(true);
    expect(isTruncatedToolCallTurn({
      finishReason: 'length',
      toolCalls: [{ id: 'c1', name: '', arguments: '{}' }],
    })).toBe(true);
    // Complete JSON object arguments are executable, not truncated
    expect(isTruncatedToolCallTurn({
      finishReason: 'length',
      toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' }],
    })).toBe(false);
    // Non-length finish reasons or 0 tool calls return false
    expect(isTruncatedToolCallTurn({
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'c1', name: 'write_file', arguments: '{"broken' }],
    })).toBe(false);
    expect(isTruncatedToolCallTurn({
      finishReason: 'length',
      toolCalls: [],
    })).toBe(false);
  });

  it('isTruncatedProseTurn requires finish_reason=length, non-empty content, 0 tool calls, and >= 512 token headroom', () => {
    expect(isTruncatedProseTurn({ content: 'Partial analysis...', finishReason: 'length', toolCalls: [] }, 1024)).toBe(true);
    expect(isTruncatedProseTurn({ content: 'Partial analysis...', finishReason: 'length', toolCalls: [] }, 512)).toBe(true);
    expect(isTruncatedProseTurn({ content: 'Partial analysis...', finishReason: 'length', toolCalls: [] }, 511)).toBe(false);
    expect(isTruncatedProseTurn({ content: 'Partial analysis...', finishReason: 'length', toolCalls: [], promptHeadroomTokens: 200 })).toBe(false);
    expect(isTruncatedProseTurn({ content: 'Partial analysis...', finishReason: 'length', toolCalls: [], promptHeadroomTokens: 800 })).toBe(true);
    expect(isTruncatedProseTurn({ content: '   ', finishReason: 'length', toolCalls: [] }, 2048)).toBe(false);
    expect(isTruncatedProseTurn({ content: 'Done.', finishReason: 'stop', toolCalls: [] }, 2048)).toBe(false);
    expect(isTruncatedProseTurn({ content: 'Calling tool', finishReason: 'length', toolCalls: [{ name: 'x', arguments: '{}' }] }, 2048)).toBe(false);
  });

  it('findContinuationOverlap uses KMP prefix function to find exact seam overlap >= minOverlap', () => {
    const seam = 'verifying that every database migration applies idempotently';
    const prev = `Step 1 complete. Next, we proceed by ${seam}`;
    const next = `${seam} across staging and production.`;
    expect(findContinuationOverlap(prev, next)).toBe(seam.length);
    // Below default minOverlap (32) returns 0
    expect(findContinuationOverlap('hello world short overlap', 'short overlap tail')).toBe(0);
    // Custom minOverlap works
    expect(findContinuationOverlap('hello world short overlap', 'short overlap tail', 10)).toBe('short overlap'.length);
    // Full duplicate continuation returns entire length of next
    const dup = 'This entire paragraph was emitted identically at the seam boundary.';
    expect(findContinuationOverlap(`Prefix. ${dup}`, dup)).toBe(dup.length);
  });

  it('joinTruncatedParts stitches prose seamlessly without duplicating seam text', () => {
    const seam = 'the benchmark harness isolates every container cleanly';
    const prev = `Summary: ${seam}`;
    const next = `${seam} before recording final scores.`;
    expect(joinTruncatedParts(prev, next)).toBe(
      'Summary: the benchmark harness isolates every container cleanly before recording final scores.',
    );
    // Mid-word split with no overlap stitches directly
    expect(joinTruncatedParts('The implement', 'ation finished cleanly.')).toBe('The implementation finished cleanly.');
    // Sentence boundary with no overlap adds clean newline
    expect(joinTruncatedParts('First section complete.', 'Second section begins.')).toBe(
      'First section complete.\nSecond section begins.',
    );
  });

  it('boostedOutputCap escalates exponentially (2^attempt) up to ceiling with max 3 retries', () => {
    expect(boostedOutputCap(8_192, 0, 131_072)).toBe(8_192);
    expect(boostedOutputCap(8_192, 1, 131_072)).toBe(16_384);
    expect(boostedOutputCap(8_192, 2, 131_072)).toBe(32_768);
    expect(boostedOutputCap(8_192, 3, 131_072)).toBe(65_536);
    expect(boostedOutputCap(8_192, 4, 131_072)).toBe(65_536); // bounded at max 3 retries
    expect(boostedOutputCap(65_536, 2, 131_072)).toBe(131_072); // clamped to model ceiling
    expect(boostedOutputCap(131_072, 1, 131_072)).toBe(131_072);
  });

  it('shouldDisableThinkingOnRetry activates once cap is exhausted at ceiling (attempt >= 2) or on final attempt >= 3', () => {
    expect(shouldDisableThinkingOnRetry(1, 16_384, 131_072)).toBe(false);
    expect(shouldDisableThinkingOnRetry(2, 65_536, 131_072)).toBe(false);
    expect(shouldDisableThinkingOnRetry(2, 131_072, 131_072)).toBe(true);
    expect(shouldDisableThinkingOnRetry(3, 65_536, 131_072)).toBe(true);
    expect(shouldDisableThinkingOnRetry(0, 131_072, 131_072)).toBe(false);
  });

  it('chat tool-round wind-down & delivery-only tool filter protect 6..8-step plain & scheduled chats', () => {
    const tr = jest.requireActual('./turn-recovery') as typeof import('./turn-recovery');
    expect(tr.STEP_BUDGET_WRAPUP_MIN_BUDGET).toBe(10);
    expect(tr.CHAT_FINAL_ROUND_MIN_BUDGET).toBe(4);
    expect(tr.shouldEmitChatFinalToolRoundNotice({ profileKind: 'chat', step: 4, stepBudget: 8, lastStep: false, deadlineHit: false, hasTools: true }))
      .toEqual({ emit: false, remainingToolSteps: 3, isFinalToolRound: false });
    expect(tr.shouldEmitChatFinalToolRoundNotice({ profileKind: 'chat', step: 5, stepBudget: 8, lastStep: false, deadlineHit: false, hasTools: true }))
      .toEqual({ emit: true, remainingToolSteps: 2, isFinalToolRound: false });
    expect(tr.shouldEmitChatFinalToolRoundNotice({ profileKind: 'chat', step: 6, stepBudget: 8, lastStep: false, deadlineHit: false, hasTools: true, emittedAtRemaining: 2 }))
      .toEqual({ emit: true, remainingToolSteps: 1, isFinalToolRound: true });
    expect(tr.shouldEmitChatFinalToolRoundNotice({ profileKind: 'coding', step: 6, stepBudget: 8, lastStep: false, deadlineHit: false, hasTools: true }))
      .toEqual({ emit: false, remainingToolSteps: 0, isFinalToolRound: false });
    expect(tr.buildChatFinalToolRoundNotice(1)).toMatch(/FINAL tool-calling round/i);
    expect(tr.buildChatFinalToolRoundNotice(2)).toMatch(/Only 2 tool-calling rounds remain/i);

    const schemas = [
      'search_engine', 'web_pipe', 'scrape_as_markdown', 'gmail_search', 'slack_list_channels', 'read_file',
      'get_post_details', 'read_reply', 'list_send_history', 'search_post_comments', 'fetch_reply_thread',
      'slack_get_reply_thread', 'x_get_post_metrics', 'describe_post_history', 'query_send_metrics',
      'send_telegram', 'notify_user', 'gmail_send_email', 'gmail_create_draft', 'slack_post_message',
      'create_canvas', 'update_document', 'write_file', 'ask_user',
    ].map((name) => ({ function: { name } }));
    const deliveryNames = tr.filterDeliveryOnlyTools(schemas).map((t) => t.function.name);
    expect(deliveryNames).toEqual([
      'send_telegram', 'notify_user', 'gmail_send_email', 'gmail_create_draft', 'slack_post_message',
      'create_canvas', 'update_document', 'write_file', 'ask_user',
    ]);
  });
});
