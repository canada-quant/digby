/**
 * ENG-14: the coding transcript labels apply_patch (the multi-hunk patch tool)
 * in plain English with the file-edit icon. The raw tool name never reaches the UI.
 */
import { describe, it, expect } from 'vitest';
import { toolIcon, toolSummary } from './code-transcript';

describe('apply_patch transcript label (ENG-14)', () => {
  it('one file: names the file and the change count', () => {
    expect(toolSummary('apply_patch', { edits: [{ path: 'src/a.ts', hunks: [{}, {}, {}] }] })).toBe('Edited src/a.ts · 3 changes');
    expect(toolSummary('apply_patch', { edits: [{ path: 'src/a.ts', hunks: [{}] }] })).toBe('Edited src/a.ts · 1 change');
  });

  it('several files: counts files and changes', () => {
    expect(toolSummary('apply_patch', { edits: [{ path: 'a.ts', hunks: [{}, {}] }, { path: 'b.ts', hunks: [{}] }] })).toBe('Edited 2 files · 3 changes');
  });

  it('accepts the shapes the backend accepts: a JSON-string array and a bare { path, hunks }', () => {
    expect(toolSummary('apply_patch', { edits: JSON.stringify([{ path: 'x.md', hunks: [{}] }]) })).toBe('Edited x.md · 1 change');
    expect(toolSummary('apply_patch', { path: 'y.md', hunks: [{}, {}] })).toBe('Edited y.md · 2 changes');
  });

  it('degrades without crashing on missing or malformed args', () => {
    expect(toolSummary('apply_patch', undefined)).toBe('Edited files');
    expect(toolSummary('apply_patch', { edits: '{not json' })).toBe('Edited files');
    expect(toolSummary('apply_patch', { edits: [] })).toBe('Edited files');
    expect(toolSummary('apply_patch', {})).not.toContain('apply_patch');
  });

  it('uses the same file-edit icon as edit_file', () => {
    expect(toolIcon('apply_patch')).toBe(toolIcon('edit_file'));
  });
});
