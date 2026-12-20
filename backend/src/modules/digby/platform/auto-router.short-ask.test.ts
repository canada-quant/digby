/**
 * L1b — a VERY short single-clause ask skips the ensemble (2026-11-18).
 *
 * Measured on a live trivial turn: `mode=thinking` cost ~22 s of lead
 * inference for "reply with one short sentence" (upstream #67). A ≤40-char
 * ask with no code intent and no multi-part shape is answered by one model
 * faster than the fan-out can brief one.
 *
 * The boundaries are the point: code intent, a multi-part shape, a longer
 * sentence and a question-word lookup keep their existing lanes.
 */
import { routeMessageHeuristic } from './auto-router';

const noWs = { hasWorkspace: false };

describe('routeMessageHeuristic — short-ask lane', () => {
  it('routes a very short single-clause ask to single_thinking', () => {
    const d = routeMessageHeuristic({ content: 'Probe: reply with one short sentence.', ...noWs });
    expect(d.level).toBe('single_thinking');
    expect(d.reasonKey).toBe('short_ask');
  });

  it('leaves a 41+ char request on the ensemble lane', () => {
    const d = routeMessageHeuristic({ content: 'Tell me a story about a robot who learns to paint', ...noWs });
    expect(d.level).toBe('thinking');
    expect(d.reasonKey).toBe('default_ensemble');
  });

  it('keeps the ensemble when the short ask carries code intent', () => {
    const d = routeMessageHeuristic({ content: 'fix the login bug', ...noWs });
    expect(d.level).toBe('thinking');
  });

  it('keeps the ensemble for a multi-part short ask', () => {
    const d = routeMessageHeuristic({ content: 'summarize this and also compare it', ...noWs });
    expect(d.level).toBe('thinking');
  });

  it('a question-word lookup keeps its own lane', () => {
    const d = routeMessageHeuristic({ content: 'what is a monad?', ...noWs });
    expect(d.level).toBe('single_thinking');
    expect(d.reasonKey).toBe('simple_lookup');
  });
});
