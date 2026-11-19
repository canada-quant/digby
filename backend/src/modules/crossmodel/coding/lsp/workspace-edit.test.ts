/**
 * ENG-13 — WorkspaceEdit → atomic multi-file patch (lsp/workspace-edit.ts) and
 * the position conversions it relies on (lsp/positions.ts): several files,
 * overlapping edits refused, outside-worktree and resource operations refused,
 * a file named twice refused, UTF-16 columns over non-ASCII text, the success
 * receipt round-tripping into finish-run's change proof.
 */

import {
  applyTextEdits, confineEditTargets, parseWorkspaceEdit, pathToFileUri, fileUriToPath, relativeInside,
  renderRenameSuccess, lspRenameChangedPaths, renderRenameFailure,
} from './workspace-edit';
import { columnToUtf16, lineStarts, lineText, offsetAt, utf16ToColumn, wordAt } from './positions';

const WT = '/work/tree';
const uri = (rel: string) => pathToFileUri(`${WT}/${rel}`);
const r = (sl: number, sc: number, el: number, ec: number) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });

describe('positions: 1-based code-point columns ↔ 0-based UTF-16', () => {
  const line = 'const 😀 = "日本"; foo();';
  it('an astral character before the target shifts UTF-16 but not the column', () => {
    // 'f' of foo is the 17th character (1-based column 17) but UTF-16 offset 17, not 16 (the emoji is two code units)
    const cp = [...line].indexOf('f') + 1;
    expect(cp).toBe(17);
    const u16 = columnToUtf16(line, cp);
    expect(u16).toBe(line.indexOf('foo'));
    expect(u16).toBe(17);
    expect(utf16ToColumn(line, u16)).toBe(cp);
    expect(wordAt(line, u16)).toBe('foo');
  });
  it('CJK (BMP) characters are one unit each; columns past the end clamp', () => {
    expect(columnToUtf16(line, [...line].indexOf('日') + 1)).toBe(line.indexOf('日'));
    expect(columnToUtf16('abc', 99)).toBe(3);
    expect(utf16ToColumn('abc', 99)).toBe(4);
  });
  it('lineStarts / lineText / offsetAt honour \\n, \\r\\n and \\r', () => {
    const text = 'a\r\nbb\ncc\rdd';
    const starts = lineStarts(text);
    expect(starts).toEqual([0, 3, 6, 9]);
    expect([0, 1, 2, 3].map((i) => lineText(text, starts, i))).toEqual(['a', 'bb', 'cc', 'dd']);
    expect(lineText(text, starts, 4)).toBeNull();
    expect(offsetAt(text, starts, { line: 0, character: 50 })).toBe(1); // clamped before the \r\n
    expect(offsetAt(text, starts, { line: 9, character: 0 })).toBeNull();
  });
});

describe('parseWorkspaceEdit', () => {
  it('flattens `changes` (several files) and drops files with no edits', () => {
    const p = parseWorkspaceEdit({ changes: { [uri('a.ts')]: [{ range: r(0, 0, 0, 1), newText: 'x' }], [uri('b.ts')]: [], [uri('c.ts')]: [{ range: r(1, 0, 1, 0), newText: 'y' }] } });
    expect(p.ok && p.files.map((f) => f.uri)).toEqual([uri('a.ts'), uri('c.ts')]);
  });
  it('reads documentChanges TextDocumentEdits with their version', () => {
    const p = parseWorkspaceEdit({ documentChanges: [{ textDocument: { uri: uri('a.ts'), version: 3 }, edits: [{ range: r(0, 0, 0, 1), newText: 'x' }] }] });
    expect(p).toEqual({ ok: true, files: [{ uri: uri('a.ts'), version: 3, edits: [{ range: r(0, 0, 0, 1), newText: 'x' }] }] });
  });
  it('refuses resource operations, a file named twice, malformed edits and snippets', () => {
    const create = parseWorkspaceEdit({ documentChanges: [{ kind: 'create', uri: uri('new.ts') }] });
    expect(create.ok).toBe(false);
    expect(!create.ok && create.errors[0]).toMatch(/file create operation .* only applies text edits/);
    const twice = parseWorkspaceEdit({ documentChanges: [
      { textDocument: { uri: uri('a.ts'), version: null }, edits: [{ range: r(0, 0, 0, 1), newText: 'x' }] },
      { textDocument: { uri: uri('a.ts'), version: null }, edits: [{ range: r(1, 0, 1, 1), newText: 'y' }] },
    ] });
    expect(!twice.ok && twice.errors[0]).toMatch(/two separate steps/);
    const bad = parseWorkspaceEdit({ changes: { [uri('a.ts')]: [{ range: { start: { line: -1, character: 0 } }, newText: 'x' }, { range: r(0, 0, 0, 0), snippet: { value: '$1' } }] } });
    expect(!bad.ok && bad.errors).toEqual([`${uri('a.ts')}: edit 1 is malformed`, `${uri('a.ts')}: edit 2 is a snippet edit`]);
    expect(parseWorkspaceEdit(null).ok).toBe(false);
  });
});

describe('confineEditTargets', () => {
  it('maps file URIs into the worktree (percent-encoded names included)', () => {
    const c = confineEditTargets([{ uri: uri('src/my file.ts'), edits: [{ range: r(0, 0, 0, 1), newText: 'x' }] }], WT);
    expect(c.ok && c.targets.map((t) => [t.rel, t.abs])).toEqual([['src/my file.ts', '/work/tree/src/my file.ts']]);
    expect(uri('src/my file.ts')).toContain('my%20file.ts');
  });
  it('refuses anything outside the worktree (a sibling-prefix dir too) and non-file URIs — naming only the base name', () => {
    const c = confineEditTargets([
      { uri: pathToFileUri('/etc/passwd'), edits: [] },
      { uri: pathToFileUri('/work/tree-evil/x.ts'), edits: [] },
      { uri: 'untitled:Untitled-1', edits: [] },
      { uri: uri('ok.ts'), edits: [] },
    ], WT);
    expect(c.ok).toBe(false);
    expect(!c.ok && c.errors).toEqual([
      'passwd: outside the worktree — refusing to edit files the session does not own',
      'x.ts: outside the worktree — refusing to edit files the session does not own',
      'untitled:Untitled-1: not a local file URI',
    ]);
  });
  it('uri helpers round-trip and relativeInside guards the boundary', () => {
    expect(fileUriToPath(pathToFileUri('/a/b c/ü.ts'))).toBe('/a/b c/ü.ts');
    expect(fileUriToPath('https://x/y')).toBeNull();
    expect(relativeInside(WT, '/work/tree')).toBeNull();
    expect(relativeInside(WT, '/work/treehouse/a')).toBeNull();
    expect(relativeInside(WT, '/work/tree/a/b')).toBe('a/b');
  });
});

describe('applyTextEdits', () => {
  const text = 'import { foo } from "./a";\nfoo();\nconst x = foo;\n';
  it('applies every edit against the ORIGINAL text, in any input order', () => {
    const res = applyTextEdits(text, [
      { range: r(2, 10, 2, 13), newText: 'bar' },
      { range: r(0, 9, 0, 12), newText: 'bar' },
      { range: r(1, 0, 1, 3), newText: 'bar' },
    ]);
    expect(res).toEqual({ ok: true, edits: 3, text: 'import { bar } from "./a";\nbar();\nconst x = bar;\n' });
  });
  it('refuses overlapping ranges — the whole file, not just the clash', () => {
    const res = applyTextEdits(text, [{ range: r(1, 0, 1, 3), newText: 'bar' }, { range: r(1, 2, 1, 5), newText: 'zz' }]);
    expect(res).toEqual({ ok: false, error: 'edits 1 and 2 overlap' });
  });
  it('touching ranges and same-position inserts are fine (inserts keep array order)', () => {
    expect(applyTextEdits('abcd', [{ range: r(0, 0, 0, 2), newText: 'X' }, { range: r(0, 2, 0, 4), newText: 'Y' }])).toEqual({ ok: true, edits: 2, text: 'XY' });
    expect(applyTextEdits('ab', [{ range: r(0, 1, 0, 1), newText: '1' }, { range: r(0, 1, 0, 1), newText: '2' }])).toEqual({ ok: true, edits: 2, text: 'a12b' });
  });
  it('lands on the right code units after astral / non-ASCII characters', () => {
    const src = 'const ✓ = 1; // 😀😀 foo\nlet 名前 = foo;\n';
    const l0 = src.split('\n')[0];
    const l1 = src.split('\n')[1];
    const res = applyTextEdits(src, [
      { range: r(0, l0.indexOf('foo'), 0, l0.indexOf('foo') + 3), newText: 'bär' },
      { range: r(1, l1.indexOf('foo'), 1, l1.indexOf('foo') + 3), newText: 'bär' },
    ]);
    expect(res).toEqual({ ok: true, edits: 2, text: 'const ✓ = 1; // 😀😀 bär\nlet 名前 = bär;\n' });
  });
  it('refuses a range past the last line; clamps a character past a line end', () => {
    expect(applyTextEdits('a\nb', [{ range: r(5, 0, 5, 1), newText: 'x' }])).toMatchObject({ ok: false, error: expect.stringMatching(/past the end of the file/) });
    expect(applyTextEdits('ab\ncd', [{ range: r(0, 1, 0, 99), newText: 'Z' }])).toEqual({ ok: true, edits: 1, text: 'aZ\ncd' });
    expect(applyTextEdits('ab', [{ range: r(0, 2, 0, 1), newText: 'Z' }])).toMatchObject({ ok: false, error: 'edit 1 ends before it starts' });
  });
});

describe('receipts', () => {
  it('"Renamed X → Y in N files (M edits)" and its file lines round-trip into the change proof', () => {
    const out = renderRenameSuccess('foo', 'bar', [{ rel: 'src/a.ts', edits: 2 }, { rel: 'src/b c.ts', edits: 1 }], { checkpointed: true });
    expect(out.split('\n')).toEqual([
      'Renamed foo → bar in 2 files (3 edits) — one checkpoint step: rewind_to_step undoes the whole rename.',
      '- src/a.ts: 2 edits',
      '- src/b c.ts: 1 edit',
    ]);
    expect(lspRenameChangedPaths(`${out}\nformatted by prettier`)).toEqual(['src/a.ts', 'src/b c.ts']);
    expect(lspRenameChangedPaths('Tool lsp_rename failed: x')).toEqual([]);
    expect(renderRenameSuccess('foo', 'bar', [{ rel: 'a.py', edits: 1 }], { checkpointed: false }).split('\n')[0]).toBe('Renamed foo → bar in 1 file (1 edit).');
  });
  it('the refusal says nothing was written and lists the problems', () => {
    expect(renderRenameFailure(['a.ts: edits 1 and 2 overlap'])).toBe('Tool lsp_rename failed: 1 problem — NOTHING was written (the rename is atomic; every file is unchanged):\n- a.ts: edits 1 and 2 overlap');
  });
});
