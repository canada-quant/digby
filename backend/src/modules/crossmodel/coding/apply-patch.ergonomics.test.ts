/**
 * apply_patch ergonomics tests:
 *   1. Accept `file_path` / `file` / `filePath` aliases and single-hunk
 *      `{ path, old_string, new_string }` entries in `edits`.
 *   2. Support opt-in per-hunk `replace_all: true` for symmetric multi-block
 *      files while preserving exact-once uniqueness as the default.
 */

import { parseApplyPatchArgs, planFilePatch } from './apply-patch';

describe('apply_patch path aliases & single-hunk shorthand', () => {
  it('accepts file_path / file / filePath inside edits entries', () => {
    const r = parseApplyPatchArgs({
      edits: [
        { file_path: 'backend/a.ts', hunks: [{ old_string: 'a', new_string: 'b' }] },
        { file: 'backend/b.ts', hunks: [{ old_string: 'x', new_string: 'y' }] },
        { filePath: 'backend/c.ts', hunks: [{ old_string: '1', new_string: '2' }] },
      ],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.files.map((f) => f.path)).toEqual(['backend/a.ts', 'backend/b.ts', 'backend/c.ts']);
    }
  });

  it('accepts single-hunk shorthand inside edits and at top level', () => {
    const r1 = parseApplyPatchArgs({
      edits: [{ file_path: 'backend/a.ts', old_string: 'foo', new_string: 'bar', replace_all: true }],
    });
    expect(r1).toEqual({
      ok: true,
      files: [{ path: 'backend/a.ts', hunks: [{ oldString: 'foo', newString: 'bar', replaceAll: true }] }],
    });

    const r2 = parseApplyPatchArgs({ file_path: 'backend/a.ts', old_string: 'foo', new_string: 'bar' });
    expect(r2).toEqual({
      ok: true,
      files: [{ path: 'backend/a.ts', hunks: [{ oldString: 'foo', newString: 'bar' }] }],
    });
  });

  it('still rejects genuinely missing path', () => {
    const r = parseApplyPatchArgs({ edits: [{ hunks: [{ old_string: 'a', new_string: 'b' }] }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain('path is missing or empty');
  });
});

describe('apply_patch replace_all per hunk', () => {
  const DUAL_COMPOSE = [
    'services:',
    '  backend:',
    '    environment:',
    '      - FOO=1',
    '      - BAR=2',
    '  worker:',
    '    environment:',
    '      - FOO=1',
    '      - BAR=2',
    '',
  ].join('\n');

  it('refuses duplicate matches by default (replace_all omitted)', () => {
    const plan = planFilePatch(DUAL_COMPOSE, [{ oldString: '      - FOO=1', newString: '      - FOO=1\n      - BAZ=3' }]);
    expect(plan.failures).toHaveLength(1);
    expect(plan.failures[0].reason).toBe('ambiguous');
    expect(plan.failures[0].detail).toContain('appears 2×');
  });

  it('replaces both occurrences atomically when replace_all: true is passed', () => {
    const plan = planFilePatch(DUAL_COMPOSE, [
      { oldString: '      - FOO=1', newString: '      - FOO=1\n      - BAZ=3', replaceAll: true },
    ]);
    expect(plan.failures).toEqual([]);
    expect(plan.applied).toHaveLength(2);
    expect(plan.applied[0].line).toBe(5);
    expect(plan.applied[1].line).toBe(10);
    expect(plan.next.match(/BAZ=3/g)).toHaveLength(2);
    expect(plan.linesAdded).toBe(2);
    expect(plan.linesRemoved).toBe(0);
  });

  it('preserves overlap protection when a replace_all hunk touches an earlier hunk output', () => {
    const plan = planFilePatch('alpha beta alpha', [
      { oldString: 'beta', newString: 'alpha' },
      { oldString: 'alpha', newString: 'gamma', replaceAll: true },
    ]);
    expect(plan.failures).toHaveLength(1);
    expect(plan.failures[0].reason).toBe('overlap');
  });

  it('uses non-overlapping matches for self-overlapping needles and keeps interleaved hunk regions accurate', () => {
    const p1 = planFilePatch('aaa\n', [{ oldString: 'aa', newString: 'X', replaceAll: true }]);
    expect(p1.failures).toEqual([]);
    expect(p1.next).toBe('Xa\n');

    const src = ['line1: FOO', 'line2: keep', 'line3: MID', 'line4: FOO', 'line5: TAIL', ''].join('\n');
    const p2 = planFilePatch(src, [
      { oldString: 'line3: MID', newString: 'line3: MIDDLE_EDITED' },
      { oldString: 'FOO', newString: 'BAR_EXPANDED', replaceAll: true },
      { oldString: 'line5: TAIL', newString: 'line5: TAIL_DONE' },
    ]);
    expect(p2.failures).toEqual([]);
    expect(p2.next).toBe(['line1: BAR_EXPANDED', 'line2: keep', 'line3: MIDDLE_EDITED', 'line4: BAR_EXPANDED', 'line5: TAIL_DONE', ''].join('\n'));
    // Interleaved overlap check still catches a later hunk trying to edit the earlier hunk's output.
    const p3 = planFilePatch(src, [
      { oldString: 'line3: MID', newString: 'line3: MIDDLE_EDITED' },
      { oldString: 'FOO', newString: 'BAR_EXPANDED', replaceAll: true },
      { oldString: 'MIDDLE_EDITED', newString: 'CORRUPT' },
    ]);
    expect(p3.failures).toHaveLength(1);
    expect(p3.failures[0].reason).toBe('overlap');
  });

  it('tolerates camelCase oldString / newString aliases in both hunks and top-level single-hunk calls (Wave B3)', () => {
    const { parseApplyPatchArgs } = require('./apply-patch');
    const nested = parseApplyPatchArgs({
      edits: [{ path: 'src/a.ts', hunks: [{ oldString: 'foo', newString: 'bar' }] }],
    });
    expect(nested).toEqual({ ok: true, files: [{ path: 'src/a.ts', hunks: [{ oldString: 'foo', newString: 'bar' }] }] });

    const flat = parseApplyPatchArgs({ path: 'src/b.ts', oldString: 'alpha', newString: 'beta' });
    expect(flat).toEqual({ ok: true, files: [{ path: 'src/b.ts', hunks: [{ oldString: 'alpha', newString: 'beta' }] }] });
  });
});
