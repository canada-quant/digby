/**
 * Replay pin — ticket c6f3ebab (mishap, auto-filed at breaker trip
 * 2026-11-12T20:51:13Z; session ae22e500 "Fleet Supervisor · hook: lane
 * 4b6bd769"; tool answer_owner_question; first streak this run).
 *
 * THE INCIDENT: three consecutive answer_owner_question calls returned
 * {ok:false, reason:'reply_recorded'} on the SAME answer prose —
 *   "Option 1 — Approve: dispatch it to a fresh framework ticket lane." +
 * a standing-directive citation — while the IDENTICAL decision sent as "1"
 * resolved fine. The 3x refusal tripped the tool-failure breaker.
 *
 * SIX adversarial review rounds then tried to make a prose resolver safe, and
 * every round found a fresh unbounded class — while two found the previous
 * round's fix had REGRESSED a class it was meant to close:
 *   R3  `\b` inside a template literal is U+0008 (BACKSPACE) — the rival guard
 *       never fired, so "Option 1 — hold is better" stamped `approve`;
 *   R4  the redesign dropped the tail-retraction veto and `byToken` returned
 *       BEFORE the rival guard — the wrong-option class was fully open on the
 *       id branch;
 *   R5  rival handles enumerated only label word #1 and digits — not word #2+
 *       or spelled ordinals ("two is better", "the second one is safer");
 *   R6  the R5 fix introduced a 35% over-fire on GENUINE rationales AND
 *       regressed contraction retractions ("I'd rather not." → approve);
 *   R7  the pin suite passed only because its fixture ids HAPPENED to equal the
 *       label heads; on the product-default `opt_<n>` ids the rival veto
 *       vanished entirely.
 *
 * That is the empirical case for stop-tuning: each fix moved the failure, it
 * did not remove it. Every input below was a merge blocker in the round named.
 *
 * SCOPE OF THIS FILE — incident replay only. Every wrong-option input from
 * rounds 1..7 must stay `null` on BOTH card shapes, and the documented remedy
 * must remain satisfiable. The ACCEPTANCE PROPERTY (that no generated English
 * sentence can ever resolve, proven by firing on deliberately-broken matchers)
 * lives in owner-questions.7397c36b.test.ts — the two files are split by
 * concern so each claim is enforced where it belongs.
 *
 * WHY BOTH CARD SHAPES, ALWAYS: R7 proved a pin built only on ids that spell
 * their label head cannot certify the id branch. The product default is
 * `opt_<n>`; explicitly named ids are the other shape. Every assertion here
 * runs against both.
 */
import { matchAnswerToOption, parseStoredOptions } from './owner-questions';

// The incident's card, in both shapes.
const OPT_CARD = parseStoredOptions([
  { label: 'Approve — dispatch it to a fresh framework ticket lane' },
  { label: 'Hold — leave it with the wedged lanes for another cycle' },
  { label: 'Close — declare it out of scope for the lab repo' },
]);
const NAMED_CARD = parseStoredOptions([
  { id: 'approve', label: 'Approve — dispatch it to a fresh framework ticket lane' },
  { id: 'hold', label: 'Hold — leave it with the wedged lanes for another cycle' },
  { id: 'close', label: 'Close — declare it out of scope for the lab repo' },
]);
const CARDS: Array<[string, ReturnType<typeof parseStoredOptions>]> = [
  ['opt_<n> (product default)', OPT_CARD],
  ['named ids', NAMED_CARD],
];

const FILED_ANSWER =
  'Option 1 — Approve: dispatch it to a fresh framework ticket lane. ' +
  'Standing directive: autonomy within the pre-approved budget.';

/**
 * Every input that resolved to a WRONG option in some round 1..7 — each one
 * was a merge blocker when it did. They must all stay null on both cards.
 * Keep this list append-only: it is the incident's memory.
 */
const WRONG_OPTION = [
  // R3 — rival named by a label head, and the \b-as-BACKSPACE class
  'Option 1 — hold is better',
  'Option 1 — approve is wrong',
  'Option 1 — 3 is better',
  'Option 1 is wrong',
  'Option 1 — take 3 instead',
  'Option 1 — go 3',
  'Option 1 — rather 3',
  // R4 — tail retraction dropped in the redesign
  'Option 1 — approve? no',
  'Option 1 — approve. Actually no.',
  'Option 1 — approve, no',
  // R5 — label word #2+, spelled ordinals, unlisted retractions
  'Option approve — leave it with the wedged lanes instead',
  'Option 1 — approve; two is better',
  'Option approve — the second one is safer',
  'Option 1 — approve. The latter is cleaner.',
  'Option 1 — approve. No thanks.',
  'Option 1 — approve. Nah.',
  'Option 1 — approve. Never mind.',
  'Option approve — scratch it.',
  // R6 — discourse word before the handle; contraction retractions
  "Option 1 — approve; I'd rather leave it with the wedged lanes.",
  'Option 1 — approve; but leave it with the wedged lanes instead.',
  "Option 1 — approve. I've changed my mind.",
  "Option 1 — approve. I'd rather not.",
  'Option 1 — approve. Let us not.',
  "Option 1 — approve. That's a no.",
  'Option 1 — approve\n\nNah.',
  // R7 — one-word imperative override on an opt_<n> card
  'Option 1 — approve. Hold.',
  'Option 1 — approve. Change to hold.',
  'Option 1 — approve. Leave it with the lanes.',
  "Option 1 — approve. It's out of scope.",
  // pre-existing gate (tickets ad4fae90 / 5267ebfc) — prose is not a pick
  'Leave those routes on metered pricing',
  'proceed but carefully',
  'whichever is cheaper?',
  'Approve the plan conceptually but hold the dispatch until the review lands',
  'Close, but why did it wedge?',
  'Hold on, what changed?',
  // the incident's own prose form
  FILED_ANSWER,
];

describe('ticket c6f3ebab — the incident replay', () => {
  it('has the full wrong-option corpus', () => {
    // Guards against an accidental deletion silently shrinking the replay.
    // 7 (R3) + 3 (R4) + 8 (R5) + 7 (R6) + 4 (R7) + 6 (pre-existing) + 1 (filed prose)
    expect(WRONG_OPTION).toHaveLength(36);
    expect(new Set(WRONG_OPTION).size).toBe(WRONG_OPTION.length); // no dupes
  });

  it('THE INCIDENT: the filed prose answer fails CLOSED on both card shapes', () => {
    // The incident's own text does not resolve — that is the deliberate
    // trade-off. What matters is that it never resolves to a GUESSED option.
    for (const [shape, card] of CARDS) {
      expect([shape, matchAnswerToOption(card, FILED_ANSWER)]).toEqual([shape, null]);
    }
  });

  it('every round-1..7 wrong-option input stays null on BOTH card shapes', () => {
    for (const [shape, card] of CARDS) {
      for (const a of WRONG_OPTION) {
        // The shape and the input are both in the message, so a regression
        // names exactly which pair broke.
        expect([shape, a, matchAnswerToOption(card, a)]).toEqual([shape, a, null]);
      }
    }
  });

  it('the documented remedy ("re-answer with the id/label/number") is always satisfiable', () => {
    // This is what makes fail-closed acceptable rather than merely strict: for
    // EVERY option three literal answers resolve, so a bounced prose answer is
    // always recoverable without the matcher ever guessing.
    for (const [shape, card] of CARDS) {
      for (let i = 0; i < card.length; i++) {
        const o = card[i];
        expect([shape, o.id, matchAnswerToOption(card, o.id)?.id]).toEqual([shape, o.id, o.id]);
        expect([shape, o.label, matchAnswerToOption(card, o.label)?.id]).toEqual([shape, o.label, o.id]);
        expect([shape, o.label.toUpperCase(), matchAnswerToOption(card, o.label.toUpperCase())?.id])
          .toEqual([shape, o.label.toUpperCase(), o.id]);
        expect([shape, String(i + 1), matchAnswerToOption(card, String(i + 1))?.id])
          .toEqual([shape, String(i + 1), o.id]);
      }
    }
  });

  it('the three accepted literal forms resolve on both card shapes', () => {
    expect(matchAnswerToOption(OPT_CARD, 'opt_1')?.label).toContain('dispatch it');
    expect(matchAnswerToOption(OPT_CARD, 'hold — leave it with the wedged lanes for another cycle')?.label)
      .toContain('leave it with the wedged lanes');
    expect(matchAnswerToOption(OPT_CARD, '3')?.label).toContain('declare it out of scope');
    expect(matchAnswerToOption(NAMED_CARD, 'hold')?.label).toContain('leave it with the wedged lanes');
    expect(matchAnswerToOption(NAMED_CARD, 'CLOSE — declare it out of scope for the lab repo')?.id).toBe('close');
    expect(matchAnswerToOption(NAMED_CARD, '2')?.id).toBe('hold');
  });
});