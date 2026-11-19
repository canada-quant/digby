/**
 * ENG-14 — apply_patch, the PURE half (apply-patch.ts) plus the registries the
 * new tool joins. The executor (real files, atomicity, safety, checkpoints)
 * is tools.apply-patch.eng14.test.ts; a worker using it through the real
 * agent loop is agent-apply-patch.eng14.test.ts.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  parseApplyPatchArgs, planFilePatch, loadPatchTarget, renderApplyPatchSuccess, renderApplyPatchFailure, formatHunkFailure,
  applyPatchTargetPaths, APPLY_PATCH_MAX_FILES, APPLY_PATCH_MAX_HUNKS, APPLY_PATCH_MAX_FILE_BYTES, APPLY_PATCH_PREVIEW_MAX_CHARS,
  type PatchHunk,
} from './apply-patch';
import { EDIT_CHECKPOINT_MAX_FILE_BYTES } from './edit-checkpoints';
import { looksLikeToolFailure } from './learnings-index.service';
import { parseRoleDefinition, TOOL_GROUPS, WORKER_TOOL_CAPABILITIES } from './roles/role-schema';
import { BUILTIN_ROLES } from './roles/role-registry';
import { isReadOnlyToolName } from './run-read-cache';
import { groupForTool } from './tool-groups';
import { TOOL_TRIM_PINNED } from './provider-limits';
import { MUTATING_FILE_TOOLS } from './continuation-guard';
import { NO_PROGRESS_RESET_TOOLS } from './no-progress-brake';
import { TOOL_WRITE_CODE } from './tool-profile';
import { FinishRunSession } from './finish-run';
import { readOnlyFileWriteRefusal } from './delegation';

const h = (oldString: string, newString: string): PatchHunk => ({ oldString, newString });

describe('parseApplyPatchArgs — the call shape', () => {
  it('accepts the canonical multi-file shape', () => {
    const p = parseApplyPatchArgs({ edits: [
      { path: 'a.ts', hunks: [{ old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: '' }] },
      { path: 'b.ts', hunks: [{ old_string: 'q', new_string: 'r' }] },
    ] });
    expect(p).toEqual({ ok: true, files: [
      { path: 'a.ts', hunks: [h('x', 'y'), h('p', '')] },
      { path: 'b.ts', hunks: [h('q', 'r')] },
    ] });
  });

  it('tolerates a top-level { path, hunks }, old/new keys and stringified arrays (never advertised)', () => {
    expect(parseApplyPatchArgs({ path: 'a.ts', hunks: [{ old: 'x', new: 'y' }] })).toEqual({ ok: true, files: [{ path: 'a.ts', hunks: [h('x', 'y')] }] });
    expect(parseApplyPatchArgs({ edits: JSON.stringify([{ path: 'a.ts', hunks: JSON.stringify([{ old_string: 'x', new_string: 'y' }]) }]) }))
      .toEqual({ ok: true, files: [{ path: 'a.ts', hunks: [h('x', 'y')] }] });
  });

  it('reports EVERY shape problem with its file + hunk index', () => {
    const p = parseApplyPatchArgs({ edits: [
      { path: 'a.ts', hunks: [{ old_string: '', new_string: 'y' }, { old_string: 'k', new_string: 'k' }, { old_string: 'z' }] },
      { path: '', hunks: [{ old_string: 'x', new_string: 'y' }] },
      { path: 'c.ts', hunks: [] },
    ] });
    expect(p.ok).toBe(false);
    const errors = (p as { errors: string[] }).errors;
    expect(errors).toEqual([
      'a.ts hunk 1/3 (hunks[0]): old_string is empty — every hunk must quote existing text (create or overwrite a file with write_file)',
      'a.ts hunk 2/3 (hunks[1]): old_string and new_string are identical — nothing to change; drop the hunk',
      'a.ts hunk 3/3 (hunks[2]): new_string is missing — use "" to delete the old text',
      "edits[1]: path is missing or empty — give the file's worktree-relative path",
      'c.ts: hunks must be a non-empty array of { old_string, new_string }',
    ]);
  });

  it('refuses an empty call and enforces the per-call caps', () => {
    expect(parseApplyPatchArgs({})).toMatchObject({ ok: false, errors: [expect.stringContaining('edits must be a non-empty array')] });
    expect(parseApplyPatchArgs({ edits: [] }).ok).toBe(false);
    const tooManyFiles = Array.from({ length: APPLY_PATCH_MAX_FILES + 1 }, (_, i) => ({ path: `f${i}.ts`, hunks: [{ old_string: 'a', new_string: 'b' }] }));
    expect(parseApplyPatchArgs({ edits: tooManyFiles })).toMatchObject({ ok: false, errors: [expect.stringContaining(`at most ${APPLY_PATCH_MAX_FILES} per call`)] });
    const tooManyHunks = [{ path: 'a.ts', hunks: Array.from({ length: APPLY_PATCH_MAX_HUNKS + 1 }, (_, i) => ({ old_string: `o${i}`, new_string: `n${i}` })) }];
    expect(parseApplyPatchArgs({ edits: tooManyHunks })).toMatchObject({ ok: false, errors: [expect.stringContaining(`at most ${APPLY_PATCH_MAX_HUNKS} per call`)] });
  });

  it('applyPatchTargetPaths names every file of a parseable call ([] otherwise)', () => {
    expect(applyPatchTargetPaths({ edits: [{ path: 'a.ts', hunks: [{ old_string: 'x', new_string: 'y' }] }, { path: 'b/c.ts', hunks: [{ old_string: 'x', new_string: 'y' }] }] })).toEqual(['a.ts', 'b/c.ts']);
    expect(applyPatchTargetPaths({ edits: 'nope' })).toEqual([]);
  });
});

describe('planFilePatch — ordered, exact, non-overlapping hunks', () => {
  const FILE = ['import { a } from "./a";', '', 'export function f() {', '  return a + 1;', '}', '', 'export const K = 1;', ''].join('\n');

  it('applies hunks in order and reports whole-line counts and final line numbers', () => {
    const plan = planFilePatch(FILE, [
      h('import { a } from "./a";', 'import { a, b } from "./a";'),
      h('  return a + 1;', '  const s = a + b;\n  return s + 1;'),
      h('export const K = 1;', 'export const K = 2;'),
    ]);
    expect(plan.failures).toEqual([]);
    expect(plan.next).toBe(['import { a, b } from "./a";', '', 'export function f() {', '  const s = a + b;', '  return s + 1;', '}', '', 'export const K = 2;', ''].join('\n'));
    expect(plan.applied.map((x) => [x.hunk, x.line, x.removed.length, x.added.length])).toEqual([[0, 1, 1, 1], [1, 4, 1, 2], [2, 8, 1, 1]]);
    expect([plan.linesAdded, plan.linesRemoved]).toEqual([4, 3]);
  });

  it('a partial-line hunk counts the whole line it changes; a pure insertion removes nothing', () => {
    const plan = planFilePatch('const total = a + b;\nnext();\n', [h('a + b', 'a + b + c'), h('next();\n', 'next();\nlast();\n')]);
    expect(plan.failures).toEqual([]);
    expect(plan.applied[0]).toMatchObject({ line: 1, removed: ['const total = a + b;'], added: ['const total = a + b + c;'] });
    expect(plan.applied[1]).toMatchObject({ line: 3, removed: [], added: ['last();'] });
  });

  it('uniqueness is judged on the file AS PATCHED by the earlier hunks', () => {
    // hunk 1 removes the second of two copies, so hunk 2's quote becomes unique
    const plan = planFilePatch('x = 1;\ny = 0;\nx = 1;\n', [h('y = 0;\nx = 1;\n', 'y = 0;\n'), h('x = 1;', 'x = 2;')]);
    expect(plan.failures).toEqual([]);
    expect(plan.next).toBe('x = 2;\ny = 0;\n');
    // …and quoting text an earlier hunk WROTE is an overlap, even when it is unique
    const own = planFilePatch('x = 1;\nx = 1;\n', [h('x = 1;\nx = 1;\n', 'x = 1;\n'), h('x = 1;', 'x = 2;')]);
    expect(own.failures).toEqual([expect.objectContaining({ hunk: 1, reason: 'overlap' })]);
    // …and a hunk that CREATES a second copy makes a later quote ambiguous
    const amb = planFilePatch('a();\nb();\n', [h('b();', 'a();'), h('a();', 'c();')]);
    expect(amb.failures).toEqual([expect.objectContaining({ hunk: 1, reason: 'ambiguous' })]);
  });

  it('not found / ambiguous / overlap are named with the hunk index, and later hunks are still checked', () => {
    const plan = planFilePatch('alpha\nbeta\nbeta\ngamma\n', [
      h('delta', 'DELTA'),          // 0: not found
      h('beta', 'BETA'),            // 1: ambiguous (2×)
      h('gamma', 'GAMMA\nomega'),   // 2: applies
      h('GAMMA', 'G'),              // 3: overlaps hunk 2's output
      h('alpha', 'ALPHA'),          // 4: applies
    ]);
    expect(plan.failures.map((f) => [f.hunk, f.reason])).toEqual([[0, 'not_found'], [1, 'ambiguous'], [3, 'overlap']]);
    expect(plan.failures[1].detail).toContain('appears 2×');
    expect(plan.failures[1].detail).toContain('occurrences start at lines: 2, 3');
    expect(plan.failures[2].detail).toContain('overlaps hunk 3 (hunks[2])');
    expect(plan.applied.map((a) => a.hunk)).toEqual([2, 4]);
  });

  it('the miss hint is edit_file\'s own diagnostic (here: the indentation probe)', () => {
    const plan = planFilePatch('function f() {\n    return 1;\n}\n', [h('function f() {\n  return 1;', 'function f() {\n  return 2;')]);
    expect(plan.failures[0].detail).toMatch(/^old_string not found — read the file and match exactly \[hint: old_string matches at DIFFERENT INDENTATION/);
  });

  it('a match spanning a deletion point (text joined by an earlier hunk) is an overlap; touching it is not', () => {
    const joined = planFilePatch('ab-XX-cd', [h('-XX-', ''), h('bc', 'BC')]);
    expect(joined.failures).toEqual([expect.objectContaining({ hunk: 1, reason: 'overlap' })]);
    const adjacent = planFilePatch('ab-XX-cd', [h('-XX-', '+'), h('ab', 'AB'), h('cd', 'CD')]);
    expect(adjacent.failures).toEqual([]);
    expect(adjacent.next).toBe('AB+CD');
  });

  it('replacement is literal: $-patterns in new_string are never interpreted', () => {
    const plan = planFilePatch('line 1\nline 2\nline 3', [h('line 2', "cost $100, $' and $& and $`")]);
    expect(plan.next).toBe("line 1\ncost $100, $' and $& and $`\nline 3");
  });
});

describe('rendering', () => {
  it('the success receipt: summary line, one line per file, a +/- preview', () => {
    const plan = planFilePatch('a\nb\nc\n', [h('b', 'B'), h('c\n', 'c\nd\n')]);
    const out = renderApplyPatchSuccess([{ path: 'x.txt', plan }], { checkpointed: true });
    expect(out.split('\n')).toEqual([
      'Patched 1 file (2 hunks, +2 −1) — one checkpoint step: rewind_to_step undoes the whole patch.',
      '- x.txt: 2 hunks, +2 −1',
      '--- x.txt', '+++ x.txt',
      '@@ hunk 1 · line 2 @@', '-b', '+B',
      '@@ hunk 2 · line 4 @@', '+d',
    ]);
    expect(renderApplyPatchSuccess([{ path: 'x.txt', plan }], { checkpointed: false }).split('\n')[0]).toBe('Patched 1 file (2 hunks, +2 −1).');
  });

  it('the preview is capped (per hunk side and in total)', () => {
    const big = Array.from({ length: 400 }, (_, i) => `const v${i} = ${'x'.repeat(40)};`).join('\n');
    const plan = planFilePatch(big, [h(big, big.replace(/x/g, 'y'))]);
    const out = renderApplyPatchSuccess([{ path: 'big.ts', plan }], { checkpointed: false });
    expect(out).toContain('… (+389 more lines)');
    const huge = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}.ts`, plan: planFilePatch(`${'a'.repeat(100)}${i}\n`, [h(`a${i}`, `b${i}`)]) }));
    const capped = renderApplyPatchSuccess(huge, { checkpointed: false });
    expect(capped).toContain(`diff preview clipped at ${APPLY_PATCH_PREVIEW_MAX_CHARS} chars`);
    expect(capped.length).toBeLessThan(APPLY_PATCH_PREVIEW_MAX_CHARS + 3000);
  });

  it('the refusal is a harness failure envelope that says nothing was written', () => {
    const plan = planFilePatch('a\n', [h('zz', 'y')]);
    const out = renderApplyPatchFailure([formatHunkFailure('src/a.ts', 1, plan.failures[0]), 'src/b.ts: file not found — apply_patch edits EXISTING files; create a new file with write_file']);
    expect(out.split('\n')[0]).toBe('Tool apply_patch failed: 2 problems — NOTHING was written (the patch is atomic; every file is unchanged):');
    expect(out).toContain('- src/a.ts hunk 1/1 (hunks[0]): old_string not found');
    expect(looksLikeToolFailure(out)).toBe(true);
    expect(looksLikeToolFailure(renderApplyPatchSuccess([{ path: 'a', plan: planFilePatch('a\n', [h('a', 'b')]) }], { checkpointed: false }))).toBe(false);
  });
});

describe('loadPatchTarget — the target checks edit_file never had', () => {
  let dir = '';
  beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eng14-target-')); });
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('reads a text file; refuses missing, directory, binary, non-UTF-8 and oversize targets', async () => {
    await fs.writeFile(path.join(dir, 'ok.ts'), 'é ok\n', 'utf8');
    expect(await loadPatchTarget(path.join(dir, 'ok.ts'))).toEqual({ ok: true, text: 'é ok\n' });
    expect(await loadPatchTarget(path.join(dir, 'nope.ts'))).toMatchObject({ ok: false, reason: expect.stringContaining('create a new file with write_file') });
    expect(await loadPatchTarget(dir)).toMatchObject({ ok: false, reason: 'is a directory, not a file' });
    await fs.writeFile(path.join(dir, 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    expect(await loadPatchTarget(path.join(dir, 'img.png'))).toMatchObject({ ok: false, reason: expect.stringContaining('looks binary') });
    await fs.writeFile(path.join(dir, 'latin1.txt'), Buffer.from('caf\xe9 au lait\n', 'latin1'));
    expect(await loadPatchTarget(path.join(dir, 'latin1.txt'))).toMatchObject({ ok: false, reason: expect.stringContaining('not valid UTF-8') });
    await fs.writeFile(path.join(dir, 'big.txt'), 'a'.repeat(APPLY_PATCH_MAX_FILE_BYTES + 1));
    expect(await loadPatchTarget(path.join(dir, 'big.txt'))).toMatchObject({ ok: false, reason: expect.stringContaining('over the') });
  });

  it('the size cap IS the checkpoint bound (a patch must stay undoable)', () => {
    expect(APPLY_PATCH_MAX_FILE_BYTES).toBe(EDIT_CHECKPOINT_MAX_FILE_BYTES);
  });
});

describe('registries — apply_patch is a worktree WRITE everywhere', () => {
  it('role catalog: in @write after edit_file, capability "write" (writesWorktree)', () => {
    expect(TOOL_GROUPS.write.slice(0, 3)).toEqual(['write_file', 'edit_file', 'apply_patch']);
    expect(WORKER_TOOL_CAPABILITIES.get('apply_patch')).toBe('write');
  });

  it('a role without writesWorktree cannot be granted it (by name or via @write); a writer can', () => {
    const role = (tools: string[], writesWorktree: boolean) => parseRoleDefinition({
      name: 'patcher', label: 'Patcher', description: 'd', prompt: 'p', tools, modelRole: 'coding_default',
      permissions: { writesWorktree, runCommands: false, web: 'none', connectors: 'none', editPlan: false, chatLane: false },
      limits: { maxSteps: 5 }, offloadToMemory: false,
    });
    const byName = role(['@read', 'apply_patch'], false);
    expect(byName.ok).toBe(false);
    expect((byName as { errors: string[] }).errors).toContain('tools: "apply_patch" needs permissions.writesWorktree: true');
    expect(role(['@read', '@write'], false).ok).toBe(false);
    const ok = role(['@read', 'apply_patch'], true);
    expect(ok.ok && ok.role.tools).toContain('apply_patch');
  });

  it('built-ins: exactly the writesWorktree roles (coder, editor) carry it', () => {
    const carriers = BUILTIN_ROLES.filter((r) => r.tools.includes('apply_patch')).map((r) => r.name);
    expect(carriers).toEqual(['coder', 'editor']);
    for (const r of BUILTIN_ROLES) expect(r.tools.includes('apply_patch')).toBe(r.permissions.writesWorktree);
    for (const name of ['coder', 'editor']) {
      const t = BUILTIN_ROLES.find((r) => r.name === name)!.tools;
      expect(t.indexOf('apply_patch')).toBe(t.indexOf('edit_file') + 1);
    }
  });

  it('it WRITES: never run in parallel with reads, invalidates the read cache, counts as a code edit', () => {
    expect(isReadOnlyToolName('apply_patch')).toBe(false);
    expect(isReadOnlyToolName('edit_file')).toBe(false);
    expect(MUTATING_FILE_TOOLS.has('apply_patch')).toBe(true);
    expect(NO_PROGRESS_RESET_TOOLS.has('apply_patch')).toBe(true);
    expect(TOOL_WRITE_CODE.has('apply_patch')).toBe(true);
  });

  it('a brief telling a read-only worker to USE apply_patch is refused at dispatch; a writer is never gated', () => {
    expect(readOnlyFileWriteRefusal('explorer', 'Use apply_patch to fix the three call sites.')).not.toBeNull();
    expect(readOnlyFileWriteRefusal('explorer', 'Explain how the apply_patch tool validates hunks.')).toBeNull();
    expect(readOnlyFileWriteRefusal('coder', 'Use apply_patch to fix the three call sites.')).toBeNull();
  });

  it('same tool group as edit_file (the always-on core) and pinned against provider trims', () => {
    expect(groupForTool('apply_patch')).toBe(groupForTool('edit_file'));
    expect(groupForTool('apply_patch')).toBe('core');
    expect(TOOL_TRIM_PINNED).toContain('apply_patch');
  });

  it('finish-run: a "Patched" receipt proves a file_change on EVERY path the call named; a refusal proves none', async () => {
    const args = { edits: [{ path: 'src/a.ts', hunks: [{ old_string: 'x', new_string: 'y' }] }, { path: 'src/b.ts', hunks: [{ old_string: 'x', new_string: 'y' }] }] };
    const s = new FinishRunSession();
    s.observeToolResult('apply_patch', args, 'Patched 2 files (2 hunks, +2 −2).\n- src/a.ts: 1 hunk, +1 −1\n- src/b.ts: 1 hunk, +1 −1', true);
    s.observeToolResult('apply_patch', { edits: [{ path: 'src/c.ts', hunks: [{ old_string: 'x', new_string: 'y' }] }] }, 'Tool apply_patch failed: 1 problem — NOTHING was written', false);
    s.onCall({ status: 'done', summary: 's', claims: [{ type: 'file_change', ref: 'src/a.ts' }, { type: 'file_change', ref: 'src/b.ts' }, { type: 'file_change', ref: 'src/c.ts' }] }, 0, 1);
    const rec = await s.finalize({ receipts: [], nudge: { outcome: 'not_needed' }, finalText: 'f' });
    expect(rec).toMatchObject({ verified: 2, unverified: 1, rejected: [expect.objectContaining({ type: 'file_change', ref: 'src/c.ts' })] });
  });
});
