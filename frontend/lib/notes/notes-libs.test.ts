/**
 * CHAT-15 — the pure note helpers: the revision history's line diff, and the
 * parser for edit_note's result (the chat card's contract with the backend).
 */
import { describe, expect, it } from 'vitest';
import { collapseDiff, diffStats, lineDiff } from './line-diff';
import { noteHref, parseNoteEditResult } from '../note-edit';
import { activityKindOf } from '../minimal-activity';
import { toolKindNoun } from '../tool-activity-grouping';

describe('lineDiff', () => {
  it('marks added, removed and unchanged lines', () => {
    const d = lineDiff('a\nb\nc', 'a\nB\nc\nd');
    expect(d).toEqual([
      { type: 'same', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'B' },
      { type: 'same', text: 'c' },
      { type: 'add', text: 'd' },
    ]);
    expect(diffStats(d)).toEqual({ added: 2, removed: 1 });
  });

  it('an unchanged text has no changes', () => {
    expect(diffStats(lineDiff('x\ny', 'x\ny'))).toEqual({ added: 0, removed: 0 });
  });

  it('collapses long unchanged runs around the changes', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l10', 'L10');
    const rows = collapseDiff(lineDiff(before, after), 1);
    expect(rows[0]).toEqual({ type: 'gap', count: 9 });
    expect(rows.slice(1, 5)).toEqual([{ type: 'same', text: 'l9' }, { type: 'del', text: 'l10' }, { type: 'add', text: 'L10' }, { type: 'same', text: 'l11' }]);
    expect(rows[5]).toEqual({ type: 'gap', count: 8 });
  });

  it('degrades to a replaced middle on a huge rewrite instead of stalling', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n');
    const t0 = Date.now();
    const d = lineDiff(a, b);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(diffStats(d)).toEqual({ added: 3000, removed: 3000 });
  });
});

describe('note tools in the activity views', () => {
  it('fold into their own "Notes" row (never "Files"), and the edit card is never folded into a pill', () => {
    for (const n of ['list_notes', 'read_note', 'create_note', 'edit_note']) expect(activityKindOf(n)).toBe('notes');
    expect(toolKindNoun('create_note')).toEqual(['note saved', 'notes saved']);
    expect(toolKindNoun('read_note')).toEqual(['note read', 'notes read']);
  });
});

describe('parseNoteEditResult', () => {
  const ID = '0a0a0a0a-0000-4000-8000-000000000001';
  const RESULT = [
    `Edited note "Groceries" · id ${ID} · now version 4 (2 changes, +2 −1). Saved as a revision — the user can undo it from this chat or the note's history.`,
    '--- Groceries',
    '+++ Groceries',
    '@@ change 1 · line 2 @@',
    '-- milk',
    '+- oat milk',
    '@@ appended at the end @@',
    '+- jam',
  ].join('\n');

  it('reads the header and the diff', () => {
    expect(parseNoteEditResult(RESULT)).toEqual({
      title: 'Groceries', noteId: ID, version: 4, summary: '2 changes, +2 −1',
      diff: [
        { type: 'hunk', text: 'change 1 · line 2' },
        { type: 'del', text: '- milk' },
        { type: 'add', text: '- oat milk' },
        { type: 'hunk', text: 'appended at the end' },
        { type: 'add', text: '- jam' },
      ],
    });
  });

  it('anything else (a refusal, a confirm card, a non-string) is null', () => {
    expect(parseNoteEditResult('Tool edit_note failed: 1 problem — NOTHING was changed')).toBeNull();
    expect(parseNoteEditResult('{"ok":false,"needsConfirmation":true}')).toBeNull();
    expect(parseNoteEditResult(undefined)).toBeNull();
  });

  it('links to the note on the Notes page', () => {
    expect(noteHref(ID)).toBe(`/notes?note=${ID}`);
  });
});
