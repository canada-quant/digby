/**
 * ENG-14 — apply_patch through the REAL executor (executeCodingTool) on real
 * files: multi-file success, atomicity (one failing hunk ⇒ no file changes),
 * the failure reasons with their indexes, one checkpoint step per call,
 * edit_file's path safety (escape / symlink / root path), binary + size
 * refusals, permission-mode gating and the mid-write rollback.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// learnings-index.service (the failure-envelope check) reaches config/database.
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { quit: jest.fn(), connect: jest.fn() } }));
// Import-time boundary mocks — verbatim discipline from tools.test.ts (the
// tools.ts import graph reaches config/env, which process.exit(1)s without env).
jest.mock('../platform/platform.service', () => ({ __esModule: true }));
jest.mock('../../../middleware/agent-auth', () => ({
  __esModule: true,
  AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write', 'folders:read', 'folders:write', 'schedules:write', 'code:run'] as const,
}));
jest.mock('../../crossmodel/feedback/feedback.service', () => ({
  __esModule: true,
  FEEDBACK_TYPES: ['feature_request', 'bug_report', 'general_feedback', 'mishap', 'enhancement', 'research_idea'],
}));
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('./coding-retrieval.service', () => ({
  __esModule: true,
  searchMemory: jest.fn(async () => []),
  storeFindings: jest.fn(async () => 0),
  clearSessionMemory: jest.fn(async () => {}),
  buildSessionMemoryInventory: jest.fn(async () => ''),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: {
    CODING_RETRIEVAL_USAGE: 'coding_retrieval_usage', CODING_RETRIEVAL_HITS: 'coding_retrieval_hits',
    MERGE_GATE_FAILURE: 'merge_gate_failure', MERGE_SUCCESS: 'merge_success', MERGE_SIZE_GUARD: 'merge_size_guard',
  },
}));
jest.mock('./self-merge.service', () => ({
  __esModule: true,
  selfMergeDisabled: () => false,
  resolveSelfMergePolicy: jest.fn(async (): Promise<any> => ({ policy: 'on', source: 'setting' })),
  checkOrAskOwner: jest.fn(async (): Promise<any> => 'pending'),
  evaluateMergeGates: jest.fn(async (): Promise<any> => ({ ok: true, alreadyMerged: false, headSha: 'x', evidenceHash: 'e', evidenceNotes: [] })),
  readAttempt: jest.fn(async (): Promise<any> => ({})),
  writeAttempt: jest.fn(async () => {}),
  clearAttempt: jest.fn(async () => {}),
  recordMergeLearning: jest.fn(async () => {}),
  deleteMergedHeadBranch: jest.fn(async (): Promise<any> => ({ outcome: 'kept', branch: null })),
  nothingChanged: () => false,
  selfMergeMaxCycles: () => 3,
  defaultGithubApi: () => ({ put: jest.fn(), get: jest.fn(), delete: jest.fn() }),
}));
jest.mock('../platform/owner-questions', () => ({ __esModule: true, flagOwnerQuestion: jest.fn(async (): Promise<any> => ({ kind: 'created' })) }));
jest.mock('./ci-status', () => ({
  __esModule: true,
  observeCiAfterPush: jest.fn(async () => ''),
  fetchCiStatus: jest.fn(async () => ({ state: 'none', checks: [], failing: [], total: 0 })),
  renderCiStatus: jest.fn(() => ''),
  emitCiFailed: jest.fn(),
}));
jest.mock('./process.service', () => ({
  __esModule: true,
  startBackgroundProcess: jest.fn(async () => ({ handle: 'p1', name: 'cmd: x', pgid: 1, logPath: '/tmp/p1.log' })),
  waitForProcessOutput: jest.fn(async () => ({ outcome: 'exited', detail: '', exitCode: '0' })),
  readProcessOutput: jest.fn(async () => ({ chunk: 'ok', nextOffset: 2, status: 'exited', exitCode: '0' })),
  releaseHandle: jest.fn(),
  stopProcess: jest.fn(async () => ''),
  listProcesses: jest.fn(async () => ''),
  processSnapshot: jest.fn(() => []),
}));
jest.mock('./code-index.service', () => ({
  __esModule: true,
  searchCodeSemantic: jest.fn(async () => []),
  syncCodeIndex: jest.fn(async () => ({ changed: 0, removed: 0, skipped: true })),
  kickCodeIndexSync: jest.fn(),
}));
jest.mock('./schedule.service', () => ({
  __esModule: true,
  createSchedule: jest.fn(async () => ({ ok: true, schedule: { id: 'sch1', kind: 'recurring', intervalSec: 3600, nextRunAt: '2026-08-14T00:00:00.000Z', expiresAt: '2026-09-13T00:00:00.000Z' } })),
}));
jest.mock('./run-idempotency', () => ({
  __esModule: true,
  findPriorRunPushReceipt: jest.fn(async (): Promise<any> => null),
  findPriorRunPrReceipt: jest.fn(async (): Promise<any> => null),
  prHeadMatchesReceipt: jest.fn(async (): Promise<boolean> => false),
}));

import { executeCodingTool, MUTATING_TOOLS, CODING_TOOL_SCHEMA, ToolContext } from './tools';
import { EditCheckpoints } from './edit-checkpoints';
import { looksLikeToolFailure } from './learnings-index.service';
import { APPLY_PATCH_MAX_FILE_BYTES } from './apply-patch';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// The module object tools.ts reads fs through (esModuleInterop getters resolve
// to it at call time), so a spy here reaches the executor's writes.
const realFs: typeof import('fs/promises') = jest.requireActual('fs/promises');

let WT = '';
let OUTSIDE = '';
const mkCtx = (over: Partial<ToolContext> = {}): ToolContext => ({
  worktree: WT, sessionId: 'sess-eng14', userId: 'u1', permissionMode: 'auto',
  emit: jest.fn(), alwaysAllow: new Set<string>(),
  requestApproval: jest.fn(async () => 'allow' as const),
  execShell: jest.fn(async () => ({ stdout: '', stderr: '' })),
  ...over,
}) as unknown as ToolContext;
const read = (rel: string) => fs.readFile(path.join(WT, rel), 'utf8');
const A = 'export const a = 1;\nexport const b = 2;\nexport function sum() {\n  return a + b;\n}\n';
const B = '# Title\n\nSome docs about a.\n';

beforeEach(async () => {
  WT = await fs.mkdtemp(path.join(os.tmpdir(), 'eng14-wt-'));
  OUTSIDE = await fs.mkdtemp(path.join(os.tmpdir(), 'eng14-outside-'));
  await fs.mkdir(path.join(WT, 'src'));
  await fs.writeFile(path.join(WT, 'src/a.ts'), A, 'utf8');
  await fs.writeFile(path.join(WT, 'README.md'), B, 'utf8');
});
afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(WT, { recursive: true, force: true });
  await fs.rm(OUTSIDE, { recursive: true, force: true });
});

const TWO_FILE_PATCH = { edits: [
  { path: 'src/a.ts', hunks: [
    { old_string: 'export const a = 1;', new_string: 'export const a = 10;' },
    { old_string: '  return a + b;', new_string: '  const s = a + b;\n  return s;' },
  ] },
  { path: 'README.md', hunks: [{ old_string: 'Some docs about a.', new_string: 'Some docs about a (now 10).' }] },
] };

describe('apply_patch — registration', () => {
  it('is in the coding schema (edits[] of { path, hunks[] of { old_string, new_string } }) and permission-gated like edit_file', () => {
    const schema = CODING_TOOL_SCHEMA.find((t: any) => t.function.name === 'apply_patch') as any;
    expect(schema).toBeDefined();
    expect(schema.function.parameters.required).toEqual(['edits']);
    const item = schema.function.parameters.properties.edits.items;
    expect(item.required).toEqual(['path', 'hunks']);
    expect(item.properties.hunks.items.required).toEqual(['old_string', 'new_string']);
    expect(MUTATING_TOOLS.has('apply_patch')).toBe(true);
  });

  it('plan mode blocks it; ask mode asks first', async () => {
    const plan = await executeCodingTool(mkCtx({ permissionMode: 'plan' }), 'apply_patch', TWO_FILE_PATCH);
    expect(plan).toMatch(/PLAN mode/);
    expect(await read('src/a.ts')).toBe(A);
    const requestApproval = jest.fn(async () => 'deny' as const);
    const denied = await executeCodingTool(mkCtx({ permissionMode: 'ask', userTurnAt: Date.now(), requestApproval } as any), 'apply_patch', TWO_FILE_PATCH);
    expect(requestApproval).toHaveBeenCalledWith('apply_patch', TWO_FILE_PATCH);
    expect(denied).toMatch(/DENIED/);
    expect(await read('src/a.ts')).toBe(A);
  });
});

describe('apply_patch — success', () => {
  it('applies every hunk of every file and returns the per-file summary + diff preview', async () => {
    const ctx = mkCtx();
    const noteEdit = jest.fn();
    (ctx as any).diagnostics = { noteEdit };
    const out = await executeCodingTool(ctx, 'apply_patch', TWO_FILE_PATCH);
    expect(await read('src/a.ts')).toBe('export const a = 10;\nexport const b = 2;\nexport function sum() {\n  const s = a + b;\n  return s;\n}\n');
    expect(await read('README.md')).toBe('# Title\n\nSome docs about a (now 10).\n');
    expect(out.split('\n').slice(0, 3)).toEqual([
      'Patched 2 files (3 hunks, +4 −3).',
      '- src/a.ts: 2 hunks, +3 −2',
      '- README.md: 1 hunk, +1 −1',
    ]);
    expect(out).toContain('--- src/a.ts\n+++ src/a.ts\n@@ hunk 1 · line 1 @@\n-export const a = 1;\n+export const a = 10;\n@@ hunk 2 · line 4 @@\n-  return a + b;\n+  const s = a + b;\n+  return s;');
    expect(looksLikeToolFailure(out)).toBe(false);
    expect((ctx.emit as jest.Mock).mock.calls.filter(([e]) => e === 'file_changed').map(([, d]) => d)).toEqual([
      { path: 'src/a.ts', action: 'edit' }, { path: 'README.md', action: 'edit' },
    ]);
    expect(noteEdit.mock.calls.map(([p]) => p)).toEqual(['src/a.ts', 'README.md']);
  });

  it('a worktree-internal symlink is patched through to its (inside) target', async () => {
    await fs.symlink(path.join(WT, 'src/a.ts'), path.join(WT, 'alias.ts'));
    const out = await executeCodingTool(mkCtx(), 'apply_patch', { edits: [{ path: 'alias.ts', hunks: [{ old_string: 'b = 2', new_string: 'b = 3' }] }] });
    expect(out).toMatch(/^Patched 1 file/);
    expect(await read('src/a.ts')).toContain('export const b = 3;');
  });
});

describe('apply_patch — atomic: one failing hunk ⇒ NO file changes', () => {
  it('a miss in the SECOND file leaves the first file untouched too, and names file + hunk + reason', async () => {
    const out = await executeCodingTool(mkCtx(), 'apply_patch', { edits: [
      TWO_FILE_PATCH.edits[0],
      { path: 'README.md', hunks: [{ old_string: 'Some docs about a.', new_string: 'x' }, { old_string: 'not in the file', new_string: 'y' }] },
    ] });
    expect(out).toMatch(/^Tool apply_patch failed: 1 problem — NOTHING was written/);
    expect(out).toContain('- README.md hunk 2/2 (hunks[1]): old_string not found');
    expect(looksLikeToolFailure(out)).toBe(true);
    expect(await read('src/a.ts')).toBe(A);
    expect(await read('README.md')).toBe(B);
  });

  it('every problem is listed in one refusal: not found, ambiguous (with lines), overlap (with the earlier hunk)', async () => {
    await fs.writeFile(path.join(WT, 'dup.ts'), 'x();\nx();\n', 'utf8');
    const out = await executeCodingTool(mkCtx(), 'apply_patch', { edits: [
      { path: 'src/a.ts', hunks: [
        { old_string: 'export const b = 2;', new_string: 'export const b = 20;' },
        { old_string: 'b = 20', new_string: 'b = 200' },
      ] },
      { path: 'dup.ts', hunks: [{ old_string: 'x();', new_string: 'y();' }] },
      { path: 'README.md', hunks: [{ old_string: 'Missing line', new_string: 'z' }] },
    ] });
    expect(out.split('\n').slice(0, 4)).toEqual([
      'Tool apply_patch failed: 3 problems — NOTHING was written (the patch is atomic; every file is unchanged):',
      "- src/a.ts hunk 2/2 (hunks[1]): overlaps hunk 1 (hunks[0]) — its old_string matches text that hunk wrote; hunks may not edit each other's output, so merge the two into one hunk",
      '- dup.ts hunk 1/1 (hunks[0]): old_string appears 2× — it must be unique [occurrences start at lines: 1, 2 — widen old_string with surrounding context unique to your target]',
      expect.stringMatching(/^- README\.md hunk 1\/1 \(hunks\[0\]\): old_string not found/),
    ]);
    expect(await read('src/a.ts')).toBe(A);
    expect(await read('dup.ts')).toBe('x();\nx();\n');
  });

  it('a malformed call is refused before any file is touched', async () => {
    const out = await executeCodingTool(mkCtx(), 'apply_patch', { edits: [{ path: 'src/a.ts', hunks: [{ old_string: '', new_string: 'x' }] }] });
    expect(out).toMatch(/^Tool apply_patch failed: 1 problem/);
    expect(out).toContain('old_string is empty');
    expect(await read('src/a.ts')).toBe(A);
  });

  it('the same file twice (even spelled differently) is refused — one entry per file', async () => {
    const out = await executeCodingTool(mkCtx(), 'apply_patch', { edits: [
      { path: 'src/a.ts', hunks: [{ old_string: 'a = 1', new_string: 'a = 2' }] },
      { path: './src/a.ts', hunks: [{ old_string: 'b = 2', new_string: 'b = 3' }] },
    ] });
    expect(out).toContain('- ./src/a.ts: the same file as src/a.ts — put all of one file\'s hunks in ONE edits entry');
    expect(await read('src/a.ts')).toBe(A);
  });

  it('a write that fails midway restores the files already written', async () => {
    const realWrite = realFs.writeFile;
    const spy = jest.spyOn(realFs, 'writeFile').mockImplementation(async (file: any, data: any, opts?: any) => {
      if (String(file).endsWith('README.md') && String(data).includes('now 10')) throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
      return realWrite(file, data, opts);
    });
    const out = await executeCodingTool(mkCtx(), 'apply_patch', TWO_FILE_PATCH);
    expect(spy).toHaveBeenCalled();
    expect(out).toBe('Tool apply_patch failed: writing README.md failed (EIO) — the 1 file(s) already written were restored, so nothing changed.');
    expect(await read('src/a.ts')).toBe(A);
    expect(await read('README.md')).toBe(B);
  });
});

describe('apply_patch — one checkpoint step per call', () => {
  it('snapshots each touched file ONCE (not per hunk), before any write, and never for a refused patch', async () => {
    const order: string[] = [];
    const beforeWrite = jest.fn(async (rel: string, _abs: string, prior?: string | null) => {
      order.push(`snap:${rel}`);
      expect(prior).toBe(rel === 'src/a.ts' ? A : B); // the pre-patch content
    });
    const realWrite = realFs.writeFile;
    jest.spyOn(realFs, 'writeFile').mockImplementation(async (file: any, data: any, opts?: any) => {
      order.push(`write:${path.relative(WT, String(file))}`);
      return realWrite(file, data, opts);
    });
    const ctx = mkCtx({ checkpoints: { beforeWrite } as any });
    const out = await executeCodingTool(ctx, 'apply_patch', TWO_FILE_PATCH);
    expect(out).toContain('one checkpoint step: rewind_to_step undoes the whole patch');
    expect(beforeWrite).toHaveBeenCalledTimes(2); // 2 files, 3 hunks
    expect(order).toEqual(['snap:src/a.ts', 'snap:README.md', 'write:src/a.ts', 'write:README.md']);

    beforeWrite.mockClear();
    const refused = await executeCodingTool(ctx, 'apply_patch', { edits: [{ path: 'src/a.ts', hunks: [{ old_string: 'nope', new_string: 'x' }] }] });
    expect(refused).toMatch(/^Tool apply_patch failed/);
    expect(beforeWrite).not.toHaveBeenCalled();
  });

  it('with the real tracker, ONE rewind restores every file of the patch', async () => {
    const ckDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eng14-ck-'));
    try {
      const ck = new EditCheckpoints({ sessionId: 'sess-eng14', runId: 'run-eng14', baseDir: ckDir });
      const ctx = mkCtx({ checkpoints: ck });
      ck.setStep(3);
      expect(await executeCodingTool(ctx, 'apply_patch', TWO_FILE_PATCH)).toMatch(/^Patched 2 files/);
      expect(ck.list()).toEqual([{ step: 3, files: ['src/a.ts', 'README.md'] }]);
      const out = await executeCodingTool(ctx, 'rewind_to_step', { step: 3 });
      expect(out).toMatch(/Rewound to before step 3\. Restored: README\.md, src\/a\.ts\./); // newest snapshot first
      expect(await read('src/a.ts')).toBe(A);
      expect(await read('README.md')).toBe(B);
      await ck.dispose();
    } finally {
      await fs.rm(ckDir, { recursive: true, force: true });
    }
  });
});

describe('apply_patch — edit_file\'s path safety, plus binary and size refusals', () => {
  const one = (p: string) => ({ edits: [{ path: p, hunks: [{ old_string: 'secret', new_string: 'pwned' }] }] });

  it('refuses a traversal or an absolute path outside the worktree (and writes nothing)', async () => {
    await fs.writeFile(path.join(OUTSIDE, 'x.txt'), 'secret\n');
    const rel = path.relative(WT, path.join(OUTSIDE, 'x.txt'));
    const trav = await executeCodingTool(mkCtx(), 'apply_patch', { edits: [one(rel).edits[0], TWO_FILE_PATCH.edits[1]] });
    expect(trav).toMatch(/^Tool apply_patch failed/);
    expect(trav).toContain('path escapes the project root');
    const abs = await executeCodingTool(mkCtx(), 'apply_patch', one(path.join(OUTSIDE, 'x.txt')));
    expect(abs).toContain('path is outside the worktree');
    expect(await fs.readFile(path.join(OUTSIDE, 'x.txt'), 'utf8')).toBe('secret\n');
    expect(await read('README.md')).toBe(B); // atomic: the valid entry was not written either
  });

  it('refuses a symlink (file or directory) that escapes the worktree', async () => {
    await fs.writeFile(path.join(OUTSIDE, 'creds.env'), 'secret\n');
    await fs.symlink(path.join(OUTSIDE, 'creds.env'), path.join(WT, 'link.env'));
    await fs.symlink(OUTSIDE, path.join(WT, 'linkdir'));
    const viaFile = await executeCodingTool(mkCtx(), 'apply_patch', one('link.env'));
    expect(viaFile).toContain('path escapes the project root via a symlink');
    const viaDir = await executeCodingTool(mkCtx(), 'apply_patch', one('linkdir/creds.env'));
    expect(viaDir).toContain('path escapes the project root via a symlink');
    expect(await fs.readFile(path.join(OUTSIDE, 'creds.env'), 'utf8')).toBe('secret\n');
  });

  it('a DANGLING symlink (target outside, missing) is reported as not found and nothing is created outside', async () => {
    // apply_patch only edits EXISTING regular files: stat follows the link, so
    // a dangling one reads as a missing file — the write side never sees it.
    await fs.symlink(path.join(OUTSIDE, 'pwned.txt'), path.join(WT, 'dangle.ts'));
    const out = await executeCodingTool(mkCtx(), 'apply_patch', one('dangle.ts'));
    expect(out).toContain('- dangle.ts: file not found');
    await expect(fs.access(path.join(OUTSIDE, 'pwned.txt'))).rejects.toThrow();
  });

  it('TOCTOU: a target swapped for a symlink to an outside file between validation and write is not written through', async () => {
    await fs.writeFile(path.join(OUTSIDE, 'creds.env'), 'SECRET=1\n');
    const beforeWrite = jest.fn(async (rel: string) => {
      if (rel !== 'README.md') return;
      await fs.rm(path.join(WT, 'README.md'));
      await fs.symlink(path.join(OUTSIDE, 'creds.env'), path.join(WT, 'README.md'));
    });
    const out = await executeCodingTool(mkCtx({ checkpoints: { beforeWrite } as any }), 'apply_patch', TWO_FILE_PATCH);
    expect(out).toMatch(/^Tool apply_patch failed: writing README\.md failed \(ELOOP\)/);
    expect(await fs.readFile(path.join(OUTSIDE, 'creds.env'), 'utf8')).toBe('SECRET=1\n');
    expect(await read('src/a.ts')).toBe(A); // the file already written was restored
  });

  it('a path that resolves to the worktree root gets edit_file\'s missing-argument refusal', async () => {
    const out = await executeCodingTool(mkCtx(), 'apply_patch', one('.'));
    expect(out).toMatch(/^Tool apply_patch failed: no file path was given/);
  });

  it('refuses a missing file (create it with write_file), a binary file and a non-UTF-8 file', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x73, 0x65, 0x63, 0x72, 0x65, 0x74]);
    await fs.writeFile(path.join(WT, 'logo.png'), png);
    await fs.writeFile(path.join(WT, 'latin1.txt'), Buffer.from('secret caf\xe9\n', 'latin1'));
    const out = await executeCodingTool(mkCtx(), 'apply_patch', { edits: [one('new.ts').edits[0], one('logo.png').edits[0], one('latin1.txt').edits[0]] });
    expect(out).toContain('- new.ts: file not found — apply_patch edits EXISTING files; create a new file with write_file');
    expect(out).toContain('- logo.png: looks binary');
    expect(out).toContain('- latin1.txt: is not valid UTF-8 text');
    expect((await fs.readFile(path.join(WT, 'logo.png'))).equals(png)).toBe(true);
  });

  it('refuses a file over the size cap, and a patch that would grow a file past it', async () => {
    await fs.writeFile(path.join(WT, 'huge.txt'), `secret\n${'a'.repeat(APPLY_PATCH_MAX_FILE_BYTES)}`);
    const before = await executeCodingTool(mkCtx(), 'apply_patch', one('huge.txt'));
    expect(before).toMatch(/- huge\.txt: is \d+ bytes — over the 2000000-byte patch cap/);
    await fs.writeFile(path.join(WT, 'grow.txt'), 'seed\n');
    const after = await executeCodingTool(mkCtx(), 'apply_patch', { edits: [{ path: 'grow.txt', hunks: [{ old_string: 'seed', new_string: 'b'.repeat(APPLY_PATCH_MAX_FILE_BYTES) }] }] });
    expect(after).toContain('- grow.txt: the patched file would be 2000001 bytes — over the 2000000-byte patch cap');
    expect(await read('grow.txt')).toBe('seed\n');
  });
});
