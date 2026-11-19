/**
 * ENG-13: the coding transcript labels the language-server tools in plain
 * English with fitting icons. The raw tool names never reach the UI.
 */
import { describe, it, expect } from 'vitest';
import { Crosshair, FileEdit, Search, Stethoscope } from 'lucide-react';
import { toolIcon, toolSummary } from './code-transcript';

describe('language-server transcript labels (ENG-13)', () => {
  it('definition and references name the place they started from', () => {
    expect(toolSummary('lsp_definition', { path: 'src/b.ts', line: 12, column: 4 })).toBe('Found where it is defined · src/b.ts:12');
    expect(toolSummary('lsp_references', { path: 'src/a.ts', line: 3, column: 17, limit: 20 })).toBe('Found every use · src/a.ts:3');
  });

  it('diagnostics name the file, or the files edited this run', () => {
    expect(toolSummary('lsp_diagnostics', { path: 'app/main.py' })).toBe('Checked for type errors · app/main.py');
    expect(toolSummary('lsp_diagnostics', {})).toBe('Checked for type errors · files edited this run');
  });

  it('rename names the new name and the place', () => {
    expect(toolSummary('lsp_rename', { path: 'src/a.ts', line: 1, column: 17, newName: 'welcome' })).toBe('Renamed a symbol to welcome · src/a.ts:1');
  });

  it('degrades without crashing on missing or malformed args, and never shows the raw name', () => {
    for (const name of ['lsp_definition', 'lsp_references', 'lsp_diagnostics', 'lsp_rename']) {
      for (const args of [undefined, {}, { path: 7, line: 'x' }, { path: 'a.ts', line: -1 }]) {
        const label = toolSummary(name, args);
        expect(label).not.toContain('lsp');
        expect(label.length).toBeGreaterThan(5);
      }
    }
    expect(toolSummary('lsp_rename', undefined)).toBe('Renamed a symbol');
    expect(toolSummary('lsp_definition', { path: 'a.ts', line: 0 })).toBe('Found where it is defined · a.ts');
  });

  it('icons: rename edits files (the file-edit icon), references search, definition targets, diagnostics examine', () => {
    expect(toolIcon('lsp_rename')).toBe(toolIcon('edit_file'));
    expect(toolIcon('lsp_rename')).toBe(FileEdit);
    expect(toolIcon('lsp_references')).toBe(Search);
    expect(toolIcon('lsp_definition')).toBe(Crosshair);
    expect(toolIcon('lsp_diagnostics')).toBe(Stethoscope);
  });
});
