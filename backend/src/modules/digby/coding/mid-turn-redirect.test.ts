/**
 * Tests for MidTurnRedirectController, buildSafeRedirectCheckpoint,
 * foreground command yield registry, and session controller registry.
 */
import {
  MidTurnRedirectController,
  buildSafeRedirectCheckpoint,
  getMidTurnRedirectController,
  hasYieldableCommand,
  listYieldableCommands,
  registerMidTurnRedirectController,
  registerYieldableCommand,
  requestForegroundYield,
  requestSessionMidTurnRedirect,
  resetMidTurnRedirectRegistriesForTests,
} from './mid-turn-redirect';

beforeEach(() => {
  resetMidTurnRedirectRegistriesForTests();
});

afterAll(() => {
  resetMidTurnRedirectRegistriesForTests();
});

describe('MidTurnRedirectController', () => {
  it('aborts ONLY the active LLM stream signal (generation-fenced) without cancelling subsequent streams', () => {
    const ctrl = new MidTurnRedirectController('sess-1');
    const s1 = ctrl.beginStream();
    expect(s1.generation).toBe(1);
    expect(s1.signal.aborted).toBe(false);
    expect(ctrl.streamActive).toBe(true);

    // Stale generation fence is rejected
    const stale = ctrl.requestRedirect('ignore me', { requireGeneration: 99 });
    expect(stale).toMatchObject({ accepted: false, mode: 'rejected', reason: 'stale_generation' });
    expect(s1.signal.aborted).toBe(false);

    // Matching generation aborts stream 1 cleanly
    const r1 = ctrl.requestRedirect('Focus on tests only.', { requireGeneration: 1 });
    expect(r1).toMatchObject({ accepted: true, mode: 'stream_aborted', generation: 1 });
    expect(s1.signal.aborted).toBe(true);
    expect(s1.signal.reason).toBe('mid_turn_redirect');
    expect(ctrl.isStreamRedirected(1)).toBe(true);
    expect(ctrl.hasPendingRedirect()).toBe(true);

    // Second rapid correction appends cleanly
    const r2 = ctrl.requestRedirect('Also skip slow e2e.');
    expect(r2.accepted).toBe(true);

    const drained = ctrl.drainRedirect();
    expect(drained).toBe('Focus on tests only.\n\n[Additional user correction]\nAlso skip slow e2e.');
    expect(ctrl.hasPendingRedirect()).toBe(false);
    expect(ctrl.drainRedirect()).toBeNull();

    ctrl.endStream(1);

    // Next generation stream starts fresh and unaborted!
    const s2 = ctrl.beginStream();
    expect(s2.generation).toBe(2);
    expect(s2.signal.aborted).toBe(false);
    expect(ctrl.isStreamRedirected(2)).toBe(false);
  });

  it('rejects empty redirects and closed controllers', () => {
    const ctrl = new MidTurnRedirectController('sess-2');
    expect(ctrl.requestRedirect('   ')).toMatchObject({ accepted: false, reason: 'empty_text' });
    ctrl.clear();
    expect(ctrl.requestRedirect('too late')).toMatchObject({ accepted: false, reason: 'controller_closed' });
  });

  it('routes redirects through the session registry and triggers foreground command yield', async () => {
    const ctrl = new MidTurnRedirectController('sess-3');
    const unregCtrl = registerMidTurnRedirectController('sess-3', ctrl);
    expect(getMidTurnRedirectController('sess-3')).toBe(ctrl);

    const yieldedFn = jest.fn(async () => ({ backgroundId: 'proc-42', partialOutput: 'building...' }));
    const unregCmd = registerYieldableCommand('sess-3', {
      id: 'cmd-1',
      command: 'npm run build',
      onYield: yieldedFn,
    });
    expect(hasYieldableCommand('sess-3')).toBe(true);
    expect(listYieldableCommands('sess-3')).toEqual([{ id: 'cmd-1', command: 'npm run build' }]);

    const res = requestSessionMidTurnRedirect('sess-3', 'Stop waiting for build and fix lint first.');
    expect(res).toMatchObject({ accepted: true, mode: 'foreground_yielded' });
    await Promise.resolve();
    expect(yieldedFn).toHaveBeenCalledTimes(1);
    expect(hasYieldableCommand('sess-3')).toBe(false);

    unregCmd();
    unregCtrl();
    expect(getMidTurnRedirectController('sess-3')).toBeUndefined();
    expect(requestSessionMidTurnRedirect('sess-3', 'after exit')).toMatchObject({
      accepted: false,
      reason: 'no_active_controller',
    });
  });
});

describe('buildSafeRedirectCheckpoint', () => {
  it('strips complete <think> blocks and truncates unclosed <think> CoT tails', () => {
    expect(buildSafeRedirectCheckpoint('<think>internal plan</think>\nI inspected auth.ts.\n<think>now considering')).toBe(
      'I inspected auth.ts.',
    );
    expect(buildSafeRedirectCheckpoint('<thinking>only unfinished CoT')).toBe('');
  });

  it('strips partial tool-call XML fragments and closes unclosed markdown code fences', () => {
    const raw = 'Draft patch:\n```ts\nexport const ok = true;\n<tool_call name="edit_file"';
    const clean = buildSafeRedirectCheckpoint(raw);
    expect(clean).not.toContain('<tool_call');
    expect(clean).toBe('Draft patch:\n```ts\nexport const ok = true;\n```');
  });

  it('collapses trailing line and phrase repetition loops', () => {
    const lineLoop = 'Found 2 issues.\nChecking file...\nChecking file...\nChecking file...\nChecking file...';
    expect(buildSafeRedirectCheckpoint(lineLoop)).toBe('Found 2 issues.\nChecking file...');

    const inlineLoop = 'Result: retrying now, retrying now, retrying now, retrying now, ';
    expect(buildSafeRedirectCheckpoint(inlineLoop)).toBe('Result: retrying now,');
  });

  it('strips NUL bytes and caps cleanly at maxChars', () => {
    const clean = buildSafeRedirectCheckpoint('hello\u0000world ' + 'x'.repeat(200), { maxChars: 80 });
    expect(clean).not.toContain('\u0000');
    expect(clean.length).toBeLessThanOrEqual(80);
  });
});

describe('requestForegroundYield error isolation', () => {
  it('returns per-command outcomes even when one yield callback throws', async () => {
    registerYieldableCommand('sess-y', {
      id: 'c1',
      command: 'sleep 300',
      onYield: async () => ({ backgroundId: 'bg-p1', partialOutput: 'tick 1' }),
    });
    registerYieldableCommand('sess-y', {
      id: 'c2',
      command: 'broken',
      onYield: async () => { throw new Error('already exited'); },
    });

    const outcomes = await requestForegroundYield('sess-y');
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({ id: 'c1', yielded: true, backgroundId: 'bg-p1' });
    expect(outcomes[1]).toMatchObject({ id: 'c2', yielded: false, error: 'already exited' });
    expect(await requestForegroundYield('sess-y')).toEqual([]);
  });
});
