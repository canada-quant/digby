/**
 * owner-gate-resolution — the pure affirmative-resolution classifier.
 *
 * Pins the contract the gate-unblock choke point relies on (see the module
 * header): option picks resolve unless the option declared resolves:false or
 * its label is itself a refusal; a closed-choice card is fail-closed against
 * unmapped free text (an explicit affirmative lead is the one carve-out); a
 * failure report never resolves; a card with no options keeps the classic
 * noun-phrase release. Also cross-checks matchGateOption against
 * owner-questions' matchAnswerToOption so the duplicated matcher cannot drift.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));

import {
  AFFIRMATIVE_RESOLUTIONS,
  classifyGateResolution,
  gateNonAffirmativeNote,
  hasFailureSignal,
  isAffirmativeResolution,
  isExplicitAffirmative,
  matchGateOption,
  type GateOption,
} from './owner-gate-resolution';
import { OWNER_WAIT_CLAIM_RE, matchAnswerToOption } from './owner-questions';

const ERROR_ANSWER = "Error — I'll paste the exact installer message";
const OPTIONS: GateOption[] = [
  { id: 'installed', label: 'Installed' },
  { id: 'not_yet', label: 'Not yet' },
  { id: 'dont_install', label: "Don't install" },
];

describe('classifyGateResolution', () => {
  it('an error report on a closed card is non_affirmative_failure', () => {
    const outcome = classifyGateResolution({ answer: ERROR_ANSWER, options: OPTIONS, chosenOption: null });
    expect(outcome).toBe('non_affirmative_failure');
    expect(isAffirmativeResolution(outcome)).toBe(false);
  });

  it('only the two affirmative outcomes release a gate', () => {
    expect([...AFFIRMATIVE_RESOLUTIONS].sort()).toEqual(['affirmative_free_text', 'affirmative_option']);
    for (const o of ['counter_question', 'hold', 'non_affirmative_option', 'non_affirmative_unmapped', 'non_affirmative_failure'] as const) {
      expect(isAffirmativeResolution(o)).toBe(false);
    }
  });

  it('enforces the four outcomes of the contract', () => {
    // An option declaring resolves:false.
    expect(classifyGateResolution({
      answer: 'Defer',
      options: [{ id: 'go', label: 'Go' }, { id: 'defer', label: 'Defer', resolves: false }],
    })).toBe('non_affirmative_option');
    // Free text mapping to no option on a closed card — fail CLOSED.
    expect(classifyGateResolution({ answer: 'let me think about it', options: OPTIONS })).toBe('non_affirmative_unmapped');
    // A resolving pick; option 2 ("Not yet") is a non-go-ahead branch by label.
    expect(classifyGateResolution({ answer: '1', options: OPTIONS })).toBe('affirmative_option');
    expect(classifyGateResolution({ answer: '2', options: OPTIONS })).toBe('non_affirmative_option');
    // A card with no options keeps the classic release.
    expect(classifyGateResolution({ answer: 'ca-central-1', options: null })).toBe('affirmative_free_text');
    // The caller's asked-back arm wins.
    expect(classifyGateResolution({ answer: 'why?', options: null, counterQuestion: true })).toBe('counter_question');
  });

  it('a recorded chosenOption decides the branch even when the answer text differs', () => {
    const opts: GateOption[] = [{ id: 'saved', label: 'Saved' }, { id: 'error', label: 'Error', resolves: false }];
    expect(classifyGateResolution({ answer: 'see the screenshot', options: opts, chosenOption: 'error' })).toBe('non_affirmative_option');
    expect(classifyGateResolution({ answer: 'see the screenshot', options: opts, chosenOption: 'saved' })).toBe('affirmative_option');
  });

  it('an option LABEL that is itself a refusal does not resolve — by label, id or number', () => {
    for (const a of ["Don't install", 'dont_install', '3']) {
      expect(classifyGateResolution({ answer: a, options: OPTIONS })).toBe('non_affirmative_option');
    }
    expect(classifyGateResolution({ answer: 'Installed', options: OPTIONS })).toBe('affirmative_option');
    for (const label of ['Skip', 'Defer', 'No thanks', 'Not ready', 'Later']) {
      expect(classifyGateResolution({ answer: label, options: [{ id: 'x', label }] })).toBe('non_affirmative_option');
    }
  });

  it('an explicit affirmative on a closed card resolves; a bare aside does not', () => {
    expect(classifyGateResolution({ answer: 'yes, installed', options: OPTIONS })).toBe('affirmative_free_text');
    expect(classifyGateResolution({ answer: 'yes', options: OPTIONS })).toBe('affirmative_free_text');
    expect(classifyGateResolution({ answer: 'hmm, maybe later tonight', options: OPTIONS })).toBe('non_affirmative_unmapped');
    expect(isExplicitAffirmative('go ahead')).toBe(true);
    expect(isExplicitAffirmative('maybe')).toBe(false);
  });

  it('affirmative decisions that mention no/zero/-free failures are NOT failure reports', () => {
    for (const a of ['Shipped, 0 errors', 'Done — error-free', 'no blockers, proceed', 'zero failures, go ahead']) {
      expect(classifyGateResolution({ answer: a, options: null })).toBe('affirmative_free_text');
    }
    expect(classifyGateResolution({ answer: 'shipped but 2 errors', options: null })).toBe('non_affirmative_failure');
  });
});

describe('hasFailureSignal', () => {
  it('detects failure phrasings', () => {
    for (const a of [
      ERROR_ANSWER,
      "couldn't install the helper",
      'there was an error about couldnt install the helper binaries',
      'install failed',
      'it is not working',
      'the agent is missing',
      'permission denied',
      'timed out — unable to reach the box',
    ]) expect(hasFailureSignal(a)).toBe(true);
  });

  it('ignores negated failures, benign "no …" leads and idioms', () => {
    for (const a of [
      'ca-central-1',
      'yes go — use the newer base',
      'no errors, everything is green',
      'zero failures',
      'without errors',
      'no problem, go ahead',
      'no rush',
      'shipped it — all tests pass',
      "can't wait to see it",
      '',
    ]) expect(hasFailureSignal(a)).toBe(false);
  });

  it('a mixed reply that also reports a failure still counts ("no errors, but the install failed")', () => {
    expect(hasFailureSignal('no errors in the log, but the install failed')).toBe(true);
  });
});

describe('matchGateOption mirrors owner-questions matchAnswerToOption', () => {
  const opts = [
    { id: 'go', label: 'Go ahead' },
    { id: 'wait', label: 'Wait a day' },
    { id: 'opt_3', label: 'Something else' },
  ];
  it.each(['go', 'wait', 'opt_3', 'Go ahead', 'go AHEAD', 'wait a day', '1', '2', '3', '0', '4', '12', 'nope', '', '  go  '])(
    'answer %p resolves to the same option in both matchers',
    (answer) => {
      expect(matchGateOption(opts, answer)?.id ?? null).toBe(matchAnswerToOption(opts, answer)?.id ?? null);
    },
  );
});

describe('gateNonAffirmativeNote', () => {
  it('quotes the answer, says it stays blocked and carries no owner-wait shape', () => {
    const note = gateNonAffirmativeNote({
      outcome: 'non_affirmative_failure',
      answer: ERROR_ANSWER,
      answeredBy: 'owner',
      question: 'did the install complete?',
      source: 'owner inbox answer',
    });
    expect(note).toContain(ERROR_ANSWER);
    expect(note).toContain('NOT resolved');
    expect(note).toContain('BLOCKED');
    expect(note).toContain('establish the missing fact');
    expect(note).not.toMatch(/unblocked/i);
    expect(OWNER_WAIT_CLAIM_RE.test(note)).toBe(false);
  });

  it('words each outcome and actor, and never claims an owner wait', () => {
    for (const outcome of ['non_affirmative_option', 'non_affirmative_unmapped'] as const) {
      for (const answeredBy of ['owner', 'supervisor', 'default'] as const) {
        const note = gateNonAffirmativeNote({ outcome, answer: 'Later', answeredBy, source: 'card answer' });
        expect(OWNER_WAIT_CLAIM_RE.test(note)).toBe(false);
        expect(note).toContain('re-file a question');
      }
    }
    expect(gateNonAffirmativeNote({ outcome: 'non_affirmative_option', answer: 'x', answeredBy: 'supervisor', source: 's' }))
      .toContain('supervisor ruling');
  });

  it('respects the storage cap', () => {
    const note = gateNonAffirmativeNote({ outcome: 'non_affirmative_unmapped', answer: 'x', source: 's', max: 50 });
    expect(note.length).toBeLessThanOrEqual(50);
    expect(note.endsWith('…')).toBe(true);
  });
});
