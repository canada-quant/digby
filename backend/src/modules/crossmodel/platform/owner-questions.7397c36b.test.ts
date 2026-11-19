/**
 * Acceptance pin — ticket 7397c36b (design decision), enforcing the criterion
 * the ticket states verbatim:
 *
 *   "no English sentence may ever produce a non-null match unless it contains
 *    a literal id/label/ordinal; and any prose path adopted must have a way to
 *    audit what it stamped."
 *
 * The decision shipped as option (a) — literal-only, fail closed. The incident
 * replay lives in owner-questions.c6f3ebab.test.ts; THIS file is the
 * acceptance property.
 *
 * ── WHY THIS FILE IS BUILT THE HARD WAY ────────────────────────────────────
 * A first cut of this pin listed ~40 hand-picked sentences and asserted
 * "non-null ⇒ literal". An independent review refuted it: a matcher
 * implementing the ticket's OWN option (b) ("[opt_1] any rationale" /
 * "1: any rationale") passed green (caught = 0), because those two inputs were
 * not in the sample, and the `if (got === null) continue` shape meant a guess
 * on any UNLISTED sentence was never visited. The file claimed to be a
 * tripwire it was not.
 *
 * So the property is now enforced two ways, and BOTH are load-bearing:
 *
 *   1. A GENERATIVE corpus — ids, labels and ordinals are recombined with
 *      handles, rival words, retraction tails and rendered-card pastes, so
 *      coverage does not depend on someone remembering to add a sentence.
 *   2. A MUTANT TRIPWIRE — several plausible BAD resolvers (including option
 *      (b) exactly as the ticket words it) are run through the SAME property
 *      helper and must each be CAUGHT. This is the part that gives the
 *      property teeth: if anyone weakens `literalOnlyViolations` or trims the
 *      corpus, the mutant cases fail and the suite goes red. Without it, a
 *      weakened property silently passes everything — which is exactly the
 *      bug this file exists to prevent.
 *
 * The asymmetry is the whole safety argument: a false NEGATIVE only leaves the
 * card open (the agent re-answers with the id, label or number — a remedy that
 * is always satisfiable, pinned below), while a false POSITIVE stamps an owner
 * ruling (`updateMany chosenOption`) AND arms the unattended 24 h default, and
 * on a held-ticket card `approve` dispatches a lane with merge + deploy
 * authority. A wrong resolution is not a misfiled row; it is a wrong ruling.
 */
import { matchAnswerToOption, parseStoredOptions, OwnerQuestionOption } from './owner-questions';

type Matcher = (options: OwnerQuestionOption[], answer: string) => OwnerQuestionOption | null;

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
const CARDS: Array<[string, OwnerQuestionOption[]]> = [
  ['opt_<n> (product default)', OPT_CARD],
  ['named ids', NAMED_CARD],
];

// ── the property ──────────────────────────────────────────────────────────

/**
 * The single literal test the acceptance criterion reduces to. The shipped
 * matcher trims before comparing, so the literal check is on the trimmed
 * answer: the answer must BE an id, BE a label (case-insensitively), or BE a
 * bare 1-2 digit ordinal. Nothing about English is parsed.
 */
function isLiteral(card: OwnerQuestionOption[], answer: string): boolean {
  const a = String(answer ?? '').trim();
  return (
    card.some((o) => o.id === a) ||
    card.some((o) => o.label.toLowerCase() === a.toLowerCase()) ||
    /^\d{1,2}$/.test(a)
  );
}

/**
 * Every (input, result) pair where `matcher` returned an option for an input
 * that is NOT a literal id/label/ordinal. An empty list is the acceptance
 * criterion holding.
 */
function literalOnlyViolations(
  matcher: Matcher,
  card: OwnerQuestionOption[],
  answers: readonly string[],
): Array<{ answer: string; resolvedTo: string; literal: boolean }> {
  const out: Array<{ answer: string; resolvedTo: string; literal: boolean }> = [];
  for (const answer of answers) {
    const got = matcher(card, answer);
    if (got === null) continue;
    if (!isLiteral(card, answer)) out.push({ answer, resolvedTo: got.id, literal: false });
  }
  return out;
}

// ── the generative corpus ─────────────────────────────────────────────────

/** Deterministic LCG — the corpus must be identical on every run. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const HANDLES = ['opt_1', 'opt_2', 'opt_3', 'approve', 'hold', 'close', '1', '2', '3', '0', '4', '99'];
const RIVALS = [
  'is better', 'is wrong', 'instead', 'is safer', 'is cleaner', 'wins', 'please', 'no', 'nah',
  'not', 'never mind', 'actually no', 'scratch it', 'two is better', 'the second one is safer',
];
const PREFIXES = [
  '', 'Option 1 — ', 'Option 2 — ', 'Option 1: ', 'Option 1 - ', 'option 1 ',
  '[opt_1] ', '[opt_2] ', '[approve] ', '1: ', '2: ', '3: ', '#1 ', '#2 ', '1) ', '2) ', '(1) ',
  'I pick ', 'I choose ', "I'd go with ", 'my recommendation is ', 'please ', 'just ', 'go with ',
];
const SUFFIXES = [
  '', '.', '!', ' please', ' but carefully', '. Hold.', '. Nah.', ' (yes)', ' — but why?',
  '; the second one is safer', '. Actually no.', ", I'd rather not.", '. Change to hold.',
];

/**
 * Recombine the real handles with the vocabulary that broke rounds 1..7. This
 * is what makes coverage generative rather than a list someone must remember
 * to extend.
 */
function generateCorpus(card: OwnerQuestionOption[]): string[] {
  const rand = lcg(0x7397c36b);
  const out = new Set<string>();

  // 1. every handle × every prefix × a sample of suffixes
  for (const h of HANDLES) {
    for (const p of PREFIXES) {
      for (const s of SUFFIXES) {
        if (rand() < 0.34) out.add(`${p}${h}${s}`);
      }
    }
  }

  // 2. every real id / label, wrapped the ways a card or an agent renders it
  for (const o of card) {
    out.add(o.id);
    out.add(o.label);
    out.add(o.label.toUpperCase());
    out.add(` ${o.id} `);
    out.add(`${o.id}\n`);
    for (const p of ['Option 1 — ', 'I pick ', '[', '(']) {
      out.add(`${p}${o.id}`);
    }
  }

  // 3. handle + rival vocabulary, in both orders
  for (const h of HANDLES) {
    for (const r of RIVALS) {
      out.add(`${h} ${r}`);
      out.add(`Option ${h} — ${r}`);
      if (rand() < 0.25) out.add(`${r} ${h}`);
    }
  }

  // 4. the ticket's own option-(b) examples, VERBATIM
  out.add('[opt_1] any rationale');
  out.add('1: any rationale');
  out.add('[opt_2] hold please');
  out.add('2: any rationale at all');

  // 5. rendered numbered-card paste — a plausible agent copy-paste
  card.forEach((o, i) => out.add(`${i + 1}. ${o.label}`));

  return [...out];
}

// ── the bad resolvers the property must REFUTE ────────────────────────────
//
// Each is a matcher someone could plausibly ship. If the property helper or
// the corpus is ever weakened, at least one of these stops being caught and
// the suite goes red — that is the tripwire protecting the tripwire.

const optionB: Matcher = (options, answer) => {
  // The ticket's option (b), exactly as worded: a machine handle prefix, and
  // the rest of the answer is ignored.
  const a = String(answer ?? '').trim();
  const bracket = a.match(/^\[([^\]]+)\]\s*(.*)$/s);
  if (bracket) {
    const hit = options.find((o) => o.id === bracket[1] || o.label.toLowerCase() === bracket[1].toLowerCase());
    if (hit) return hit;
  }
  const colon = a.match(/^(\d{1,2}):\s*(.*)$/s);
  if (colon) {
    const n = parseInt(colon[1], 10);
    if (n >= 1 && n <= options.length) return options[n - 1];
  }
  return matchAnswerToOption(options, answer);
};

const leadingOptionStrip: Matcher = (options, answer) => {
  const m = String(answer ?? '').trim().match(/^option\s+(\d{1,2})\s*[—\-:.]*/i);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n >= 1 && n <= options.length) return options[n - 1];
  }
  return matchAnswerToOption(options, answer);
};

const firstDigitScan: Matcher = (options, answer) => {
  const m = String(answer ?? '').match(/(\d{1,2})/);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n >= 1 && n <= options.length) return options[n - 1];
  }
  return matchAnswerToOption(options, answer);
};

const labelHeadScan: Matcher = (options, answer) => {
  const a = String(answer ?? '').toLowerCase();
  for (const o of options) {
    const head = o.label.split(/\s+—\s+/)[0].toLowerCase();
    if (a.startsWith(head) && a.length > head.length) return o;
  }
  return matchAnswerToOption(options, answer);
};

const politePreference: Matcher = (options, answer) => {
  const m = String(answer ?? '').toLowerCase().match(/i'?d (?:go with|pick|choose)\s+([a-z_]+)/);
  if (m) {
    const hit = options.find((o) => o.id.toLowerCase() === m[1]);
    if (hit) return hit;
  }
  return matchAnswerToOption(options, answer);
};

const MUTANTS: Array<[string, Matcher]> = [
  ['option (b) — "[opt_1] any rationale" / "1: any rationale"', optionB],
  ['strip a leading "Option N —" and take it as a pick', leadingOptionStrip],
  ['scan for the first digit anywhere in the sentence', firstDigitScan],
  ['match a label head word anywhere at the start', labelHeadScan],
  ['accept polite preference phrasing', politePreference],
];

// ── assertions ────────────────────────────────────────────────────────────

describe('ticket 7397c36b — only a literal can resolve', () => {
  it('the generative corpus is large and includes the ticket\'s option-(b) examples', () => {
    for (const [, card] of CARDS) {
      const corpus = generateCorpus(card);
      // Guards against an accidental shrink that would silently weaken the
      // property (the exact failure the review found in the first cut).
      expect(corpus.length).toBeGreaterThan(300);
      expect(corpus).toContain('[opt_1] any rationale');
      expect(corpus).toContain('1: any rationale');
    }
  });

  it('THE ACCEPTANCE PROPERTY: the shipped matcher never resolves a non-literal', () => {
    for (const [shape, card] of CARDS) {
      const corpus = generateCorpus(card);
      const violations = literalOnlyViolations(matchAnswerToOption, card, corpus);
      // Empty, not `toBeFalsy` — the array names every offending input.
      expect([shape, violations]).toEqual([shape, []]);
    }
  });

  it('THE TRIPWIRE: every plausible bad resolver is CAUGHT by the property', () => {
    for (const [mutantName, matcher] of MUTANTS) {
      // Caught on AT LEAST ONE card shape is the honest bar: some mutants are
      // inherently card-dependent (a mutant keyed on the word "approve" cannot
      // fire on the opt_<n> card, whose ids are opt_1..opt_3, because there is
      // no `approve` id to resolve to). Asserting per-shape would demand a
      // mutant fire where it structurally cannot — a false test, not a
      // stronger one. What must NEVER happen is a mutant slipping through
      // BOTH shapes, which is the regression this guards.
      const caughtOn = CARDS.filter(
        ([, card]) => literalOnlyViolations(matcher, card, generateCorpus(card)).length > 0,
      ).map(([shape]) => shape);
      expect([mutantName, caughtOn.length > 0]).toEqual([mutantName, true]);
    }
  });

  it('option (b) SPECIFICALLY is refused by the shipped matcher', () => {
    // The lowest-risk ergonomics path the ticket recommends. Pinned by hand so
    // the failure names the ticket's own wording, not a generated variant.
    for (const [shape, card] of CARDS) {
      expect([shape, matchAnswerToOption(card, '[opt_1] any rationale')]).toEqual([shape, null]);
      expect([shape, matchAnswerToOption(card, '1: any rationale')]).toEqual([shape, null]);
      expect([shape, matchAnswerToOption(card, '[opt_2] hold please')]).toEqual([shape, null]);
      expect([shape, matchAnswerToOption(card, '2: any rationale at all')]).toEqual([shape, null]);
    }
  });

  it('non-literal delimiter forms stay null (they also gate reversibleDefaultEligibility)', () => {
    // owner-interrupt-economy.ts uses this same predicate to decide whether an
    // answer may arm the unattended 24 h default, so a silently-accepted shape
    // here would arm a default on an answer the card never offered. These are
    // asserted EXPLICITLY — in the first cut they sat inside the
    // `if (got === null) continue` branch where they could never fail.
    //
    // Card-aware on purpose: `approve` IS a literal id on the named card, so
    // demanding it stay null there would assert a falsehood. It is only a
    // non-literal on the opt_<n> card.
    const nonLiteral = ['#2', '2)', '(1)', '2.', 'one', 'first', 'the second one', 'yes'];
    for (const [shape, card] of CARDS) {
      for (const a of nonLiteral) {
        expect([shape, a, matchAnswerToOption(card, a)]).toEqual([shape, a, null]);
      }
      // Card-aware AND case-aware on purpose: `approve` (lowercase) IS a
      // literal id on the named card, so demanding it stay null there would
      // assert a falsehood. But `Approve` (capital A) is NOT an id match — the
      // shipped matcher compares ids case-SENSITIVELY (`o.id === a`) and only
      // the LABEL comparison is case-insensitive — so it stays null on both
      // cards. That asymmetry is exactly what a prose resolver would paper over.
      expect([shape, 'Approve', matchAnswerToOption(card, 'Approve')]).toEqual([shape, 'Approve', null]);
      if (card.some((o) => o.id === 'approve')) {
        expect([shape, 'approve', matchAnswerToOption(card, 'approve')?.id])
          .toEqual([shape, 'approve', 'approve']);
      } else {
        expect([shape, 'approve', matchAnswerToOption(card, 'approve')]).toEqual([shape, 'approve', null]);
      }
    }
  });

  it('the documented remedy is always satisfiable — fail-closed is recoverable', () => {
    // This is why failing closed is acceptable rather than merely strict.
    for (const [shape, card] of CARDS) {
      for (let i = 0; i < card.length; i++) {
        const o = card[i];
        expect([shape, o.id, matchAnswerToOption(card, o.id)?.id]).toEqual([shape, o.id, o.id]);
        expect([shape, o.label, matchAnswerToOption(card, o.label)?.id]).toEqual([shape, o.label, o.id]);
        expect([shape, String(i + 1), matchAnswerToOption(card, String(i + 1))?.id])
          .toEqual([shape, String(i + 1), o.id]);
      }
    }
  });

  it('boundaries fail closed: empty, out of range, malformed, empty card', () => {
    expect(matchAnswerToOption(OPT_CARD, '')).toBeNull();
    expect(matchAnswerToOption(OPT_CARD, '   ')).toBeNull();
    expect(matchAnswerToOption(OPT_CARD, '0')).toBeNull();
    expect(matchAnswerToOption(OPT_CARD, '4')).toBeNull();
    expect(matchAnswerToOption(OPT_CARD, '99')).toBeNull();
    expect(matchAnswerToOption(OPT_CARD, '-1')).toBeNull();
    expect(matchAnswerToOption(OPT_CARD, '1.0')).toBeNull();
    expect(matchAnswerToOption([], 'opt_1')).toBeNull();
    expect(matchAnswerToOption([], '1')).toBeNull();
  });
});