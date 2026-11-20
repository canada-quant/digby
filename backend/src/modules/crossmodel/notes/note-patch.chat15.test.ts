/**
 * CHAT-15 — edit_note's patch semantics (note-patch.ts over ENG-14's
 * planFilePatch). Pure.
 *
 * Pins:
 *  - an EXACT match is replaced, literally ($-patterns are not interpreted);
 *  - a quote that is missing, or that appears more than once (AMBIGUOUS), is
 *    refused with the hunk named — never guessed;
 *  - MULTI-HUNK edits are ATOMIC: one bad hunk and nothing changes, and every
 *    failing hunk is listed; hunks apply in order and may not edit each
 *    other's output;
 *  - append (also on an empty note) and title rename; the body cap; an edit
 *    that changes nothing is refused;
 *  - the argument parser reports every problem (empty quotes, identical
 *    sides, too many hunks, a multi-line title, nothing to change), and
 *    tolerates a JSON-stringified hunks array;
 *  - the diff preview has apply_patch's shape.
 */

import { NOTE_LIMITS } from './note-limits';
import { noteEditSummary, parseNoteEditArgs, planNoteEdit, renderNoteDiff, renderNoteEditFailure, type NoteEditInput } from './note-patch';

const BODY = '# Groceries\n\n- eggs\n- milk\n- bread\n\nNotes: buy milk on Friday.\n';
const h = (o: string, n: string) => ({ oldString: o, newString: n });
const edit = (over: Partial<NoteEditInput>): NoteEditInput => ({ hunks: [], ...over });

describe('planNoteEdit — exact-match hunks', () => {
  it('replaces an exact, unique quote and reports the change', () => {
    const plan = planNoteEdit(BODY, 'Groceries', edit({ hunks: [h('- bread\n', '- sourdough bread\n')] }));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.body).toBe(BODY.replace('- bread\n', '- sourdough bread\n'));
    expect(plan.changes).toBe(1);
    expect(plan.applied[0]).toMatchObject({ line: 5, removed: ['- bread'], added: ['- sourdough bread'] });
    expect(noteEditSummary(plan)).toBe('1 change, +1 −1');
  });

  it('is literal — a $& in new_string is written as-is', () => {
    const plan = planNoteEdit('price: 5', 't', edit({ hunks: [h('5', '$& USD')] }));
    expect(plan.ok && plan.body).toBe('price: $& USD');
  });

  it('refuses a quote that is not in the note, naming the hunk and pointing at read_note', () => {
    const plan = planNoteEdit(BODY, 'Groceries', edit({ hunks: [h('- cheese', '- brie')] }));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.problems).toHaveLength(1);
    expect(plan.problems[0]).toMatch(/^change 1\/1 \(hunks\[0\]\): old_string was not found in the note — call read_note/);
  });

  it('refuses an AMBIGUOUS quote (appears twice) instead of guessing which one', () => {
    const plan = planNoteEdit(BODY, 'Groceries', edit({ hunks: [h('milk', 'oat milk')] }));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.problems[0]).toMatch(/old_string appears 2× in the note — quote more of the surrounding text so it is unique/);
  });

  it('applies several hunks in order, atomically', () => {
    const plan = planNoteEdit(BODY, 'Groceries', edit({ hunks: [h('- eggs', '- 12 eggs'), h('- milk\n', '- oat milk\n'), h('on Friday', 'on Saturday')] }));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.body).toBe('# Groceries\n\n- 12 eggs\n- oat milk\n- bread\n\nNotes: buy milk on Saturday.\n');
    expect(plan.changes).toBe(3);
  });

  it('MULTI-HUNK ATOMIC: one bad hunk among good ones → nothing changes, and every failing hunk is listed', () => {
    const plan = planNoteEdit(BODY, 'Groceries', edit({ hunks: [h('- eggs', '- 12 eggs'), h('- cheese', '- brie'), h('milk', 'oat milk')] }));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.problems).toHaveLength(2);
    expect(plan.problems[0]).toMatch(/^change 2\/3/);
    expect(plan.problems[1]).toMatch(/^change 3\/3/);
    const msg = renderNoteEditFailure(plan.problems);
    expect(msg).toMatch(/^Tool edit_note failed: 2 problems — NOTHING was changed/);
    expect(msg).toContain('resend the WHOLE edit');
  });

  it('a hunk may not edit text an earlier hunk wrote (overlap)', () => {
    const plan = planNoteEdit('alpha beta', 't', edit({ hunks: [h('alpha', 'gamma'), h('gamma beta', 'delta')] }));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.problems[0]).toMatch(/overlaps hunk 1/);
  });

  it('append adds at the end (a newline is inserted when the body has none) — also on an empty note', () => {
    const a = planNoteEdit('line one', 't', edit({ append: '- new item' }));
    expect(a.ok && a.body).toBe('line one\n- new item');
    const b = planNoteEdit('', 't', edit({ append: 'first line' }));
    expect(b.ok && b.body).toBe('first line');
    const c = planNoteEdit(BODY, 't', edit({ hunks: [h('- eggs', '- 12 eggs')], append: '- jam\n' }));
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.body.endsWith('Friday.\n- jam\n')).toBe(true);
    expect(c.changes).toBe(2);
    expect(c.linesAdded).toBe(2);
  });

  it('renames with title, and a no-op edit is refused', () => {
    const r = planNoteEdit(BODY, 'Groceries', edit({ title: 'Shopping' }));
    expect(r.ok && r.title).toBe('Shopping');
    expect(r.ok && r.renamed).toBe(true);
    const noop = planNoteEdit(BODY, 'Groceries', edit({ title: 'Groceries' }));
    expect(noop.ok).toBe(false);
  });

  it('refuses an edit that would push the note past the body cap', () => {
    const plan = planNoteEdit('x', 't', edit({ append: 'y'.repeat(NOTE_LIMITS.bodyMax) }));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.problems[0]).toMatch(/at most 100000/);
  });

  it('renders apply_patch\'s diff shape', () => {
    const plan = planNoteEdit(BODY, 'Groceries', edit({ hunks: [h('- bread', '- rye')], append: '- jam' }));
    if (!plan.ok) throw new Error('expected ok');
    const diff = renderNoteDiff('Groceries', plan);
    expect(diff.split('\n')).toEqual(['--- Groceries', '+++ Groceries', '@@ change 1 · line 5 @@', '-- bread', '+- rye', '@@ appended at the end @@', '+- jam']);
  });
});

describe('parseNoteEditArgs', () => {
  it('accepts the canonical shape, tolerating old / new keys and a stringified array', () => {
    const a = parseNoteEditArgs({ noteId: 'n', hunks: [{ old_string: 'a', new_string: 'b' }, { old: 'c', new: '' }] });
    expect(a).toEqual({ ok: true, edit: { hunks: [h('a', 'b'), h('c', '')] } });
    const b = parseNoteEditArgs({ hunks: JSON.stringify([{ old_string: 'a', new_string: 'b' }]) });
    expect(b.ok).toBe(true);
  });

  it('reports every problem at once', () => {
    const r = parseNoteEditArgs({ hunks: [{ old_string: '', new_string: 'x' }, { old_string: 'same', new_string: 'same' }, { old_string: 'a' }], title: 'two\nlines' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toEqual([
      expect.stringMatching(/hunks\[0\]\): old_string is empty — quote existing text \(use append to add at the end\)/),
      expect.stringMatching(/hunks\[1\]\): old_string and new_string are identical/),
      expect.stringMatching(/hunks\[2\]\): new_string is missing/),
      'title must be a single line',
    ]);
  });

  it('refuses an empty edit and an oversized one', () => {
    expect(parseNoteEditArgs({ noteId: 'n' })).toEqual({ ok: false, errors: ['nothing to change — pass hunks (find / replace), append, or title'] });
    const many = Array.from({ length: NOTE_LIMITS.hunksMax + 1 }, (_, i) => ({ old_string: `a${i}`, new_string: `b${i}` }));
    const r = parseNoteEditArgs({ hunks: many });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]).toMatch(/at most 50 per call/);
  });
});
