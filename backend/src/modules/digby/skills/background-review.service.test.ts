jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: jest.fn(async () => '{"actions":[]}'),
}));

import {
  BackgroundReviewScheduler,
  buildCombinedReviewPrompt,
  cancelForLiveTurn,
  enforceSingleHomeActions,
  hasActiveBackgroundReview,
  resetBackgroundReviewStateForTests,
  runPreemptibleBackgroundReview,
  shouldTriggerBackgroundReview,
} from './background-review.service';

afterEach(() => {
  resetBackgroundReviewStateForTests();
});

describe('shouldTriggerBackgroundReview', () => {
  it('fires on periodic turn interval, multi-step tool loops, and user corrections — never on ghost/child/unattended', () => {
    expect(shouldTriggerBackgroundReview({ turnCount: 5, turnInterval: 5 })).toEqual({
      trigger: true,
      reason: 'turn_interval',
    });
    expect(shouldTriggerBackgroundReview({ turnCount: 2, toolCallsInTurn: 4 })).toEqual({
      trigger: true,
      reason: 'multi_step_tool_loop',
    });
    expect(shouldTriggerBackgroundReview({ turnCount: 1, userCorrectionDetected: true })).toEqual({
      trigger: true,
      reason: 'user_correction',
    });
    expect(shouldTriggerBackgroundReview({ turnCount: 2, toolCallsInTurn: 1 })).toEqual({
      trigger: false,
      reason: 'too_early',
    });
    expect(shouldTriggerBackgroundReview({ turnCount: 5, lastReviewedTurn: 5 })).toEqual({
      trigger: false,
      reason: 'too_early',
    });
    expect(shouldTriggerBackgroundReview({ turnCount: 5, ghostMode: true })).toEqual({
      trigger: false,
      reason: 'ghost_chat',
    });
    expect(shouldTriggerBackgroundReview({ turnCount: 5, isChild: true })).toEqual({
      trigger: false,
      reason: 'child_account',
    });
    expect(shouldTriggerBackgroundReview({ turnCount: 5, unattended: true })).toEqual({
      trigger: false,
      reason: 'unattended',
    });
    expect(shouldTriggerBackgroundReview({ turnCount: 5, enabled: false })).toEqual({
      trigger: false,
      reason: 'disabled',
    });
  });

  it('allows ownerWatchTurn on unattended scheduled watch runs when toolCallsInTurn >= 2, while preserving ghost/child/unattended guards', () => {
    expect(
      shouldTriggerBackgroundReview({
        turnCount: 3,
        unattended: true,
        ownerWatchTurn: true,
        toolCallsInTurn: 2,
      }),
    ).toEqual({
      trigger: true,
      reason: 'multi_step_tool_loop',
    });
    expect(
      shouldTriggerBackgroundReview({
        turnCount: 3,
        unattended: true,
        ownerWatchTurn: true,
        toolCallsInTurn: 1,
      }),
    ).toEqual({
      trigger: false,
      reason: 'too_early',
    });
    expect(
      shouldTriggerBackgroundReview({
        turnCount: 3,
        lastReviewedTurn: 3,
        unattended: true,
        ownerWatchTurn: true,
        toolCallsInTurn: 4,
      }),
    ).toEqual({
      trigger: false,
      reason: 'too_early',
    });
    expect(
      shouldTriggerBackgroundReview({
        turnCount: 3,
        ghostMode: true,
        unattended: true,
        ownerWatchTurn: true,
        toolCallsInTurn: 4,
      }),
    ).toEqual({
      trigger: false,
      reason: 'ghost_chat',
    });
    expect(
      shouldTriggerBackgroundReview({
        turnCount: 3,
        isChild: true,
        unattended: true,
        ownerWatchTurn: true,
        toolCallsInTurn: 4,
      }),
    ).toEqual({
      trigger: false,
      reason: 'child_account',
    });
  });
});

describe('buildCombinedReviewPrompt & enforceSingleHomeActions', () => {
  it('enforces single-home routing instructions, read-before-patch reminder, and redacts secrets from digest', () => {
    const fakeSecret = ['gh', 'p_', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4'].join('');
    const prompt = buildCombinedReviewPrompt({
      turns: [
        { role: 'user', content: `Stop putting H2 banners on casual replies. Also key=${fakeSecret}` },
        { role: 'assistant', content: 'Understood, keeping replies concise.', toolNames: ['load_skill', 'run_command'] },
      ],
      loadedSkills: ['release-notes'],
      availableSkills: ['release-notes', 'code-review'],
    });

    expect(prompt).toContain('Single-Home Routing');
    expect(prompt).toContain('skill_patch');
    expect(prompt).toContain('procedural_learning');
    expect(prompt).toContain('memory');
    expect(prompt).toContain('One lesson = ONE home');
    expect(prompt).toContain('load_skill');
    expect(prompt).toContain('Loaded skills in this turn: release-notes');
    expect(prompt).not.toContain(fakeSecret);
  });

  it('deduplicates a lesson emitted to both skill_patch and memory in favor of the procedural single home', () => {
    const res = enforceSingleHomeActions([
      { kind: 'memory', target: 'user', summary: 'Always run tsc --noEmit before committing backend edits.' },
      { kind: 'skill_patch', target: 'ts-workflow', summary: 'Always run tsc --noEmit before committing backend edits!' },
      { kind: 'memory', target: 'user', summary: 'Primary timezone is America/Vancouver.' },
    ]);
    expect(res.deduplicated).toBe(1);
    expect(res.actions).toHaveLength(2);
    expect(res.actions.map((a) => a.kind)).toEqual(['skill_patch', 'memory']);
  });
});

describe('runPreemptibleBackgroundReview & cancelForLiveTurn', () => {
  it('aborts an in-flight review promptly when cancelForLiveTurn(chatId) is called', async () => {
    let signalAborted = false;
    let resolveStarted!: () => void;
    const started = new Promise<void>((r) => { resolveStarted = r; });

    const runPromise = runPreemptibleBackgroundReview({
      chatId: 'chat-preempt',
      prompt: 'Review turn',
      maxIterations: 4,
      executeStep: ({ signal }) =>
        new Promise((resolve) => {
          resolveStarted();
          signal.addEventListener('abort', () => {
            signalAborted = true;
            resolve({ done: true, inputTokens: 100, outputTokens: 0, actions: [] });
          });
        }),
    });

    await started;
    expect(hasActiveBackgroundReview('chat-preempt')).toBe(true);

    const cancel = await cancelForLiveTurn('chat-preempt', { timeoutMs: 1_000 });
    expect(cancel).toEqual({ cancelled: true, acknowledged: true });
    expect(signalAborted).toBe(true);

    const result = await runPromise;
    expect(result.status).toBe('aborted');
    expect(result.reason).toContain('superseded by a new live turn');
    expect(hasActiveBackgroundReview('chat-preempt')).toBe(false);
  });

  it('enforces strict iteration and token caps and fails open on executor errors', async () => {
    const scheduler = new BackgroundReviewScheduler();

    // Iteration cap
    const iterCap = await scheduler.run({
      chatId: 'chat-iter',
      prompt: 'Review',
      maxIterations: 2,
      executeStep: async () => ({
        done: false,
        inputTokens: 500,
        outputTokens: 100,
        actions: [],
      }),
    });
    expect(iterCap.status).toBe('budget_exhausted');
    expect(iterCap.reason).toBe('max_iterations');
    expect(iterCap.iterations).toBe(2);

    // Input token cap
    const tokCap = await scheduler.run({
      chatId: 'chat-tok',
      prompt: 'Review',
      maxIterations: 5,
      maxInputTokens: 1_000,
      executeStep: async () => ({
        done: false,
        inputTokens: 1_200,
        outputTokens: 50,
        actions: [{ kind: 'memory', target: 'env', summary: 'Staging runs on port 4001.' }],
      }),
    });
    expect(tokCap.status).toBe('budget_exhausted');
    expect(tokCap.reason).toBe('max_input_tokens');
    expect(tokCap.iterations).toBe(1);
    expect(tokCap.actions).toHaveLength(1);

    // Fail-open on thrown error (never throws)
    const errRes = await scheduler.run({
      chatId: 'chat-err',
      prompt: 'Review',
      executeStep: async () => {
        throw new Error('upstream 503');
      },
    });
    expect(errRes.status).toBe('error');
    expect(errRes.error).toContain('upstream 503');
    expect(scheduler.hasActive('chat-err')).toBe(false);
  });
});
