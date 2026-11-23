/**
 * owner-gate-resolution — second review round: typography, refusal labels,
 * qualified yeses and plain approvals on closed cards.
 *
 * WHAT IS PINNED HERE (each block failed before its fix):
 *   1. Typographic apostrophes / quotes no longer defeat a negation or failure
 *      check. iOS types ’ by default and every pattern is written with ' — so
 *      a typeset "Don’t install" label resolved on tap / by number and "It
 *      didn’t install" read as an affirmative. Every negation / failure case
 *      runs in BOTH forms; the hold arm (owner-hold-answer) normalises too.
 *   2. Refusal-shaped option labels (Deny, Postpone, Uninstall, Roll back,
 *      ❌ …) never resolve, by tap, label or number; alternative labels
 *      ("Install", "ca-central", "Restart service") still do.
 *   3. A qualified yes ("yes but only the staging one", "ok it aborted",
 *      "yes ❌") never resolves a card that declared no options either.
 *   4. Plain approvals ("Yes, go ahead and install it", "sounds good", "LGTM",
 *      "👍") resolve a CLOSED card without reopening any blocked phrase.
 *
 * `gateOpens` mirrors the choke point's precedence (goals.service
 * unblockOwnerGatedItems): the hold arm first, then the classifier — so a
 * bare "no" on a card with no options is blocked by the hold arm, exactly as
 * in production.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));

import {
  classifyGateResolution,
  hasFailureSignal,
  isAffirmativeResolution,
  isBareAffirmative,
  isNonResolvingLabel,
  matchGateOption,
  normalizeOwnerReply,
  type GateOption,
} from './owner-gate-resolution';
import { isHoldAnswer } from './owner-hold-answer';
import { matchAnswerToOption } from './owner-questions';

/** The choke point's precedence: hold arm, then the classifier. */
function gateOpens(answer: string, options: GateOption[] | null): boolean {
  if (isHoldAnswer(answer)) return false;
  return isAffirmativeResolution(classifyGateResolution({ answer, options }));
}

/** The ASCII form AND the typeset form of every apostrophe-bearing phrase. */
const bothForms = (phrases: string[]): string[] =>
  [...new Set(phrases.flatMap((p) => [p, p.replace(/'/g, '’')]))];

/** A closed card whose resolving option is "Install". */
const INSTALL_SKIP: GateOption[] = [{ id: 'install', label: 'Install' }, { id: 'skip', label: 'Skip' }];
/** The incident card's shape with "Install" as the go-ahead branch. */
const INSTALL_THREE: GateOption[] = [
  { id: 'install', label: 'Install' },
  { id: 'not_yet', label: 'Not yet' },
  { id: 'dont', label: "Don't install" },
];

// ── 1. Typography ────────────────────────────────────────────────────────────
describe('normalizeOwnerReply', () => {
  it('folds typographic apostrophes, primes, backticks and quotes; NFKC; collapses whitespace', () => {
    expect(normalizeOwnerReply('Don’t ‘x’ canʼt it′s `y`')).toBe("Don't 'x' can't it's 'y'");
    expect(normalizeOwnerReply('“yes”')).toBe('"yes"');
    expect(normalizeOwnerReply('ｙｅｓ')).toBe('yes'); // full-width letters
    expect(normalizeOwnerReply('  yes.\n\n  actually\tno  ')).toBe('yes. actually no');
    expect(normalizeOwnerReply('Fail\u00ADed')).toBe('Failed');
    expect(normalizeOwnerReply(undefined)).toBe('');
  });
});

describe('typographic apostrophes no longer defeat a negation / failure check', () => {
  it.each(bothForms(["Don't install", "Can't install", "Didn't work", "Doesn't work", "Won't fix", "It didn't install"]))(
    'label %p is a non-resolving branch — by tap, by label and by number',
    (label) => {
      const opts: GateOption[] = [{ id: 'ok', label: 'Installed' }, { id: 'x', label }];
      expect(isNonResolvingLabel(label)).toBe(true);
      expect(classifyGateResolution({ answer: label, options: opts, chosenOption: 'x' })).toBe('non_affirmative_option');
      expect(classifyGateResolution({ answer: label, options: opts })).toBe('non_affirmative_option');
      expect(classifyGateResolution({ answer: '2', options: opts })).toBe('non_affirmative_option');
    },
  );

  it.each(bothForms([
    "It didn't install",
    "ok it didn't install",
    "yes it doesn't work",
    "I can't get it to run",
    "it didn't work",
    "it couldn't work",
    "it won't work",
    "it isn't working",
    "couldn't install the helper",
  ]))('%p is a failure report on every card shape', (answer) => {
    expect(hasFailureSignal(answer)).toBe(true);
    expect(classifyGateResolution({ answer, options: null })).toBe('non_affirmative_failure');
    expect(classifyGateResolution({ answer, options: INSTALL_THREE })).toBe('non_affirmative_failure');
    expect(gateOpens(answer, null)).toBe(false);
  });

  it.each(bothForms(["yes, it didn't", "YES!!! (kidding, don't)", "sure, but don't touch prod"]))(
    'a negated yes %p never resolves',
    (answer) => {
      expect(gateOpens(answer, null)).toBe(false);
      expect(gateOpens(answer, INSTALL_SKIP)).toBe(false);
    },
  );

  it.each(bothForms(["Don't start yet", "don't deploy it", 'not yet'.toUpperCase()]))(
    'the hold arm reads %p as a hold, so a card with no options stays blocked',
    (answer) => {
      expect(isHoldAnswer(answer)).toBe(true);
      expect(gateOpens(answer, null)).toBe(false);
    },
  );

  it('benign idioms survive normalisation in both forms', () => {
    for (const a of bothForms(["can't wait to see it", 'no problem, go ahead'])) {
      expect([a, hasFailureSignal(a)]).toEqual([a, false]);
    }
    for (const a of bothForms(["yep that's fine", "yes it's installed"])) {
      expect([a, gateOpens(a, INSTALL_SKIP)]).toEqual([a, true]);
    }
  });
});

describe('matchGateOption — a superset of matchAnswerToOption (typography, case, trailing punctuation)', () => {
  const opts: GateOption[] = [
    { id: 'install', label: 'Install' },
    { id: 'dont', label: "Don't install" },
    { id: 'region', label: 'ca-central' },
  ];
  it.each([
    ['install', 'install'], ['INSTALL', 'install'], ['Install.', 'install'], ['install!', 'install'],
    ['“Install”', 'install'], ["'install'", 'install'], ['Don’t install', 'dont'],
    ['don’t install.', 'dont'], ['CA-Central', 'region'], ['2.', 'dont'], ['3', 'region'],
  ])('%p picks %p', (answer, id) => {
    expect(matchGateOption(opts, answer)?.id).toBe(id);
  });

  it.each(['Install?', 'installed', 'install it', '4', '0', 'nope', ''])('%p picks nothing', (answer) => {
    expect(matchGateOption(opts, answer)).toBeNull();
  });

  it.each(['install', 'Install', "Don't install", 'ca-central', '1', '2', '3', 'dont', '4', 'x', '  install  ', 'Install.', 'Don’t install'])(
    'wherever matchAnswerToOption picks an option, matchGateOption picks the same one (%p)',
    (answer) => {
      const stored = matchAnswerToOption(opts as any, answer);
      if (stored) expect(matchGateOption(opts, answer)?.id).toBe(stored.id);
    },
  );
});

// ── 2. Refusal-shaped labels ─────────────────────────────────────────────────
describe('refusal-shaped option labels never resolve', () => {
  const REFUSALS = [
    'Deny', 'Disapprove', 'Postpone', 'Pause', 'Abandon', 'Uninstall', 'Roll back', 'Rollback', 'Revert',
    'Ignore', 'Negative', 'Skip', 'Stop', 'Undo', '❌', '\u{1F6AB}', '⛔', '\u{1F44E}', '\u{1F6D1}', '✋',
    '\u{1F44E}\u{1F3FD}', '⛔\uFE0F', 'Deny the request', 'Pause the rollout', 'Uninstall it',
  ];
  it.each(REFUSALS)('label %p is non-resolving — by tap, by label and by number', (label) => {
    const opts: GateOption[] = [{ id: 'go', label: 'Install' }, { id: 'r', label }];
    expect(isNonResolvingLabel(label)).toBe(true);
    expect(classifyGateResolution({ answer: label, options: opts, chosenOption: 'r' })).toBe('non_affirmative_option');
    expect(classifyGateResolution({ answer: label, options: opts })).toBe('non_affirmative_option');
    expect(classifyGateResolution({ answer: '2', options: opts })).toBe('non_affirmative_option');
  });

  it.each(['Install', 'Install on staging', 'Use option B', 'ca-central', 'us-east', 'Restart service', 'Installed', 'Approve', 'Proceed anyway', 'Installed — no errors'])(
    'alternative label %p still resolves when picked',
    (label) => {
      const opts: GateOption[] = [{ id: 'a', label }, { id: 'b', label: 'eu-west' }];
      expect(isNonResolvingLabel(label)).toBe(false);
      expect(classifyGateResolution({ answer: label, options: opts, chosenOption: 'a' })).toBe('affirmative_option');
      expect(classifyGateResolution({ answer: '1', options: opts })).toBe('affirmative_option');
      // Both alternatives resolve: picking either region is a decision.
      expect(classifyGateResolution({ answer: '2', options: opts })).toBe('affirmative_option');
    },
  );
});

// ── 3 + 4. The phrase table ──────────────────────────────────────────────────
/** Plain approvals — resolve on a closed card whose go-ahead is "Install", and
 *  on a card that declared no options. */
const APPROVALS = [
  'Yes, go ahead and install it',
  "yep that's fine",
  'Sure thing',
  'yes sir',
  'yes, no problem',
  'yes i installed it',
  'sounds good',
  'do it',
  'LGTM',
  'lgtm',
  '\u{1F44D}',
  '\u{1F44D}\u{1F3FD}',
  '✅',
  '✔\uFE0F',
  '\u{1F197}',
  'please proceed',
  'all good, proceed',
  'yes',
  'go ahead',
  'approved',
  'Install',
  'install',
  'Install.',
];

/** The fix-3 qualified yeses — blocked on every card shape. */
const QUALIFIED_YES = [
  'yes but only the staging one',
  'sure, except on prod',
  'ok but hold',
  'yes, although it showed a warning',
  'ok it aborted',
  'yes it blew up',
  'ok rollback',
  'yes ❌',
  'ok \u{1F6AB}',
  'yes, except for the db step',
  'yes, however skip the db step',
  'yes though it rolled back',
  'yes unless it breaks prod',
  'ok it errored',
  'yes it panicked',
  'yes, it segfaulted',
  'ok it got OOM killed',
  'yes, the job was killed',
  'yes, permission denied though',
  'yes it was rejected',
  'yes it was refused',
  'ok it reverted',
  'yes, with warnings',
  'yes it broke',
  'ok ⛔',
  'yes \u{1F44E}',
  '\u{1F44D} but wait',
  'LGTM but skip prod',
  'please proceed, except on prod',
];

/** Never an approval, on any card shape. */
const BLOCKED = [
  'yes.\nactually the installer crashed',
  'yes but wait until Monday',
  'approved?',
  'yes/no',
  'ok whatever',
  "YES!!! (kidding, don't)",
  'go away',
  'done? I have not started',
  'sure, after you fix the bug',
  'ok so nothing happened',
  'no',
  ...QUALIFIED_YES,
];

describe('the phrase table — approvals resolve, everything else stays blocked', () => {
  it.each(APPROVALS)('%p resolves a closed card (Install / Skip and Install / Not yet / Don\'t install) and a card with no options', (answer) => {
    expect([answer, gateOpens(answer, INSTALL_SKIP)]).toEqual([answer, true]);
    expect([answer, gateOpens(answer, INSTALL_THREE)]).toEqual([answer, true]);
    expect([answer, gateOpens(answer, null)]).toEqual([answer, true]);
  });

  it.each(bothForms(BLOCKED))('%p stays blocked on a closed card and on a card with no options', (answer) => {
    expect([answer, gateOpens(answer, INSTALL_SKIP)]).toEqual([answer, false]);
    expect([answer, gateOpens(answer, INSTALL_THREE)]).toEqual([answer, false]);
    expect([answer, gateOpens(answer, null)]).toEqual([answer, false]);
  });

  it.each(['Deny', 'Postpone', 'Uninstall', 'Roll back', 'Revert', 'Skip', 'Stop', '❌', '\u{1F6D1}'])(
    'a tapped refusal label %p stays blocked',
    (label) => {
      const opts: GateOption[] = [{ id: 'go', label: 'Install' }, { id: 'r', label }];
      expect(gateOpens(label, opts)).toBe(false);
      expect(isAffirmativeResolution(classifyGateResolution({ answer: label, options: opts, chosenOption: 'r' }))).toBe(false);
    },
  );
});

describe('a bare affirmative on a CLOSED card — the rules behind the table', () => {
  it('"install(ed)" affirms only through THIS card\'s resolving labels', () => {
    expect(isBareAffirmative('installed', INSTALL_SKIP)).toBe(true);
    expect(isBareAffirmative('installed, thanks!', [{ id: 'a', label: 'Installed' }, { id: 'b', label: "Don't install" }])).toBe(true);
    // Another card's vocabulary does not lend the word.
    expect(isBareAffirmative('installed', [{ id: 'a', label: 'Use staging' }, { id: 'b', label: 'Use prod' }])).toBe(false);
    expect(isBareAffirmative('yes installed', [{ id: 'a', label: 'Use staging' }, { id: 'b', label: 'Use prod' }])).toBe(false);
    // A word both a resolving and a non-resolving label share picks no branch.
    expect(isBareAffirmative('install', [{ id: 'a', label: 'Install now' }, { id: 'b', label: 'Install later' }])).toBe(false);
  });

  it('a courtesy word alone is not a go-ahead; a repeated yes is not a plain yes; at most 8 words', () => {
    for (const a of ['thanks', 'thank you', 'please', 'no problem', 'sure sure sure sure sure', 'ok ok ok']) {
      expect([a, isBareAffirmative(a, INSTALL_SKIP)]).toEqual([a, false]);
    }
    expect(isBareAffirmative('yes yes', INSTALL_SKIP)).toBe(true);
    expect(isBareAffirmative('yes please go ahead and install it thanks', INSTALL_SKIP)).toBe(true); // 8 words
    expect(isBareAffirmative('yes please go ahead and install it now thanks', INSTALL_SKIP)).toBe(false); // 9 words
  });

  it('a word outside the allowed set keeps the reply unmapped / ambiguous', () => {
    expect(classifyGateResolution({ answer: 'yes 100%', options: INSTALL_SKIP })).toBe('non_affirmative_ambiguous');
    expect(classifyGateResolution({ answer: 'ok, 2', options: INSTALL_THREE })).toBe('non_affirmative_ambiguous');
    expect(classifyGateResolution({ answer: 'let me think about it', options: INSTALL_SKIP })).toBe('non_affirmative_unmapped');
  });
});
