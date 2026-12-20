/**
 * ANSWER RESTATEMENT DEDUP — the pure primitive (ticket f7c032a6, in-chat
 * feedback 2026-11-27: "you repeat yourself at first same paragraph twice").
 *
 * Replays the reported shape at the unit seam: the first-word doctrine invites
 * the model to open with the answer's first paragraph before its tool calls
 * (delivered as the opener) and then restate it verbatim in the final
 * message; restatementVerdict must convict the verbatim restatement (and only
 * it), and cutRestatedHeadInParts must cut the restated head from the row's
 * last text part so the reload render matches the wire.
 */

import { describe, expect, it } from '@jest/globals';

import {
  MIN_OPENING_CHARS,
  cutRestatedHeadInParts,
  normalizeForRestatement,
  restatementDedupDisabled,
  restatementVerdict,
} from './answer-restatement';

// The reported opener's shape: a bolded ~235-char lead paragraph.
const OPENING =
  '**Yes — you\u2019re right, with one refinement: reasoning doesn\u2019t have to sit inside every decision of every synthesized game. It sits at the top of a two-tier design, and that\u2019s what makes both the volume and the quality affordable.**';
const REST = '**Where you\u2019re right:** decision quality is bounded by the policy.';

describe('restatementVerdict (ticket f7c032a6)', () => {
  it('convicts a verbatim restatement at the head of the answer and returns a raw cut index', () => {
    const head = `${OPENING}\n\n${REST}`;
    const v = restatementVerdict(OPENING, head);
    expect(v.kind).toBe('match');
    if (v.kind === 'match') {
      // The model's own paragraph break survives the cut — the opener chunk
      // joins the continuation with the separator the model wrote.
      expect(v.cut).toBe(OPENING.length);
      expect(head.slice(v.cut)).toBe(`\n\n${REST}`);
    }
  });

  it('whitespace runs inside the restatement may differ (extra spaces, line breaks) — still one restatement', () => {
    const v = restatementVerdict(OPENING, `${OPENING.replace('every decision', 'every   decision')}\n\n${REST}`);
    expect(v.kind).toBe('match');
  });

  it('a reworded head is NEVER a restatement (an honest miss, not a false cut)', () => {
    const reworded = OPENING.replace('two-tier design', 'two-tier architecture');
    expect(restatementVerdict(OPENING, `${reworded}\n\n${REST}`).kind).toBe('no');
  });

  it('an answer that continues with different text is not a restatement', () => {
    expect(restatementVerdict(OPENING, REST).kind).toBe('no');
  });

  it('a head shorter than the opening that matches so far is UNDECIDED (hold, decide later)', () => {
    const v = restatementVerdict(OPENING, OPENING.slice(0, 100));
    expect(v.kind).toBe('undecided');
  });

  it('a head shorter than the opening that already diverged is NO (decide now, no hold)', () => {
    const diverging = `Something else entirely — ${'x'.repeat(80)}`;
    expect(restatementVerdict(OPENING, diverging).kind).toBe('no');
  });

  it('openings below MIN_OPENING_CHARS are never deduped (a short opener restated is minor; a false cut eats answer text)', () => {
    const short = 'Sure thing.';
    expect(restatementVerdict(short, `Sure thing. ${REST}`).kind).toBe('no');
    expect(MIN_OPENING_CHARS).toBeGreaterThan(40);
  });

  it('normalizeForRestatement collapses whitespace runs and trims ends', () => {
    expect(normalizeForRestatement('  a\n\n b   c \t')).toBe('a b c');
  });

  it('kill switch: ANSWER_RESTATEMENT_DEDUP_DISABLED=1', () => {
    expect(restatementDedupDisabled({ ANSWER_RESTATEMENT_DEDUP_DISABLED: '1' })).toBe(true);
    expect(restatementDedupDisabled({})).toBe(false);
  });
});

describe('cutRestatedHeadInParts (the persist seam, ticket f7c032a6)', () => {
  const parts = (opts?: { first?: string; last?: string; extraText?: boolean }) => [
    { type: 'text', text: opts?.first ?? OPENING },
    { type: 'tool_call', name: 'goal_get', args: {} },
    ...(opts?.extraText ? [{ type: 'text', text: 'interim turn text ' + 'x'.repeat(MIN_OPENING_CHARS) }] : []),
    { type: 'text', text: opts?.last ?? `${OPENING}\n\n${REST}` },
  ];

  it('cuts the restated head from the LAST text part — the reload render matches the wire', () => {
    const out = cutRestatedHeadInParts(parts(), OPENING);
    expect(out).not.toBe(parts()); // a new array — non-mutating
    expect(out![0]).toEqual({ type: 'text', text: OPENING }); // the opening part stands
    const texts = out!.filter(p => p.type === 'text');
    expect((texts[texts.length - 1] as any).text).toBe(`\n\n${REST}`); // the model's separator survives
  });

  it('drops a last text part the cut empties entirely (the answer only restated its opener)', () => {
    const out = cutRestatedHeadInParts(parts({ last: OPENING }), OPENING);
    const texts = out!.filter(p => p.type === 'text');
    expect(texts).toHaveLength(1);
    expect((texts[0] as any).text).toBe(OPENING);
  });

  it('keeps the last part untouched when the last text does not restate the opening', () => {
    const inParts = parts({ last: REST });
    expect(cutRestatedHeadInParts(inParts, OPENING)).toBe(inParts); // same reference: nothing changed
  });

  it('keeps parts untouched when the FIRST text part is not the delivered opening (wire/parts divergence guard)', () => {
    const inParts = parts({ first: 'Different first turn text entirely ' + 'y'.repeat(MIN_OPENING_CHARS) });
    expect(cutRestatedHeadInParts(inParts, OPENING)).toBe(inParts);
  });

  it('keeps parts untouched with a single text part, no opening, or the kill switch on', () => {
    const one = [{ type: 'text', text: `${OPENING}\n\n${REST}` }];
    expect(cutRestatedHeadInParts(one, OPENING)).toBe(one);
    const inParts = parts();
    expect(cutRestatedHeadInParts(inParts, null)).toBe(inParts);
    expect(cutRestatedHeadInParts(inParts, undefined)).toBe(inParts);
    expect(cutRestatedHeadInParts(inParts, OPENING, { ANSWER_RESTATEMENT_DEDUP_DISABLED: '1' })).toBe(inParts);
  });

  it('an interim turn between the opening and the final does not confuse the cut (first text = opening, last text = final)', () => {
    const out = cutRestatedHeadInParts(parts({ extraText: true }), OPENING);
    const texts = out!.filter(p => p.type === 'text');
    expect(texts).toHaveLength(3);
    expect((texts[texts.length - 1] as any).text).toBe(`\n\n${REST}`);
  });
});
