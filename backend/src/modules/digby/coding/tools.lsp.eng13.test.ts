/**
 * ENG-13 — the language-server tools through the REAL executor
 * (executeCodingTool) on real files, with the session's servers backed by the
 * FAKE language server (lsp/__fixtures__/fake-lsp-server.js):
 *  - definition / references with excerpts, 1-based character columns over
 *    non-ASCII text, [external] locations outside the worktree;
 *  - diagnostics for a file and for the files edited this run;
 *  - lsp_rename: multi-file success, ONE checkpoint step (one rewind restores
 *    every file), atomic refusals (overlap, outside the worktree, a file
 *    operation, a stale version, a mid-write failure), plan / ask gating;
 *  - degradation: no server ⇒ "language server not available for <lang>";
 *  - the post-edit pass: edit_file / write_file / apply_patch results gain the
 *    NEW errors only when a server is already running — otherwise byte-identical.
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
import { withLanguageServerDiagnostics } from './edit-diagnostics';
import { looksLikeToolFailure } from './learnings-index.service';
import { isReadOnlyToolName } from './run-read-cache';
import { groupForTool } from './tool-groups';
import { LspSession, __resetLspSessionsForTests } from './lsp/session';
import { LSP_TOOL_SCHEMAS, LSP_TOOL_NAMES } from './lsp/lsp-tools';
import { fakeSpawner, type FakeLspEnv } from './lsp/__fixtures__/fake-lsp';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const realFs: typeof import('fs/promises') = jest.requireActual('fs/promises');

let WT = '';
let OUTSIDE = '';
let n = 0;
const sessions: LspSession[] = [];
function lspFor(env: FakeLspEnv = {}): LspSession & { spawns: number } {
  const spawn = fakeSpawner({ FAKE_LSP_EXTERNAL: path.join(OUTSIDE, 'lib.fake.d.ts'), ...env });
  const s = new LspSession({ sessionId: `sess-eng13-${++n}`, worktree: WT, spawn }) as LspSession & { spawns: number };
  Object.defineProperty(s, 'spawns', { get: () => spawn.calls.length });
  sessions.push(s);
  return s;
}
const mkCtx = (over: Partial<ToolContext> = {}): ToolContext => ({
  worktree: WT, sessionId: 'sess-eng13', userId: 'u1', permissionMode: 'auto',
  emit: jest.fn(), alwaysAllow: new Set<string>(),
  requestApproval: jest.fn(async () => 'allow' as const),
  execShell: jest.fn(async () => ({ stdout: '', stderr: '' })),
  ...over,
}) as unknown as ToolContext;
/** A ctx wired the way agent.ts wires a coding run: ctx.lsp + the folded diagnostics sink. */
const lspCtx = (lsp: LspSession, over: Partial<ToolContext> = {}) => mkCtx({ lsp, diagnostics: withLanguageServerDiagnostics(null, lsp), ...over });
const read = (rel: string) => fs.readFile(path.join(WT, rel), 'utf8');

const A = 'export function greet(name: string) {\n  return name;\n}\n';
const B = 'import { greet } from "./a";\ngreet("x");\nconst ok = greet("y");\n';
const E = 'const 😀 = greet("z"); // ✓\n';

beforeEach(async () => {
  WT = await fs.mkdtemp(path.join(os.tmpdir(), 'eng13-wt-'));
  OUTSIDE = await fs.mkdtemp(path.join(os.tmpdir(), 'eng13-outside-'));
  await fs.mkdir(path.join(WT, 'src'));
  await fs.writeFile(path.join(WT, 'src/a.ts'), A, 'utf8');
  await fs.writeFile(path.join(WT, 'src/b.ts'), B, 'utf8');
  await fs.writeFile(path.join(WT, 'src/emoji.ts'), E, 'utf8');
  await fs.writeFile(path.join(WT, 'README.md'), '# readme\n', 'utf8');
});
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  await __resetLspSessionsForTests();
  await fs.rm(WT, { recursive: true, force: true });
  await fs.rm(OUTSIDE, { recursive: true, force: true });
});

describe('registration', () => {
  it('the four tools are in the coding schema; only lsp_rename is mutating; the queries are concurrent-safe reads', () => {
    const names = CODING_TOOL_SCHEMA.map((t: any) => t.function.name);
    for (const t of LSP_TOOL_NAMES) expect(names).toContain(t);
    expect(MUTATING_TOOLS.has('lsp_rename')).toBe(true);
    for (const t of ['lsp_diagnostics', 'lsp_definition', 'lsp_references']) {
      expect(MUTATING_TOOLS.has(t)).toBe(false);
      expect(isReadOnlyToolName(t)).toBe(true);
    }
    expect(isReadOnlyToolName('lsp_rename')).toBe(false);
    for (const t of LSP_TOOL_NAMES) expect(groupForTool(t)).toBe('lsp'); // lazily loaded, never the core
  });

  it('descriptions fit the tool-description budget (800 chars, 400 per parameter)', () => {
    for (const s of LSP_TOOL_SCHEMAS) {
      expect(s.function.description.length).toBeLessThanOrEqual(800);
      for (const p of Object.values(s.function.parameters.properties) as Array<{ description: string }>) expect(p.description.length).toBeLessThanOrEqual(400);
    }
    const rename = LSP_TOOL_SCHEMAS.find((s) => s.function.name === 'lsp_rename')!;
    expect((rename.function.parameters as any).required).toEqual(['path', 'line', 'column', 'newName']);
  });
});

describe('degradation: no server ⇒ "language server not available for <lang>", and the run goes on', () => {
  it('a run with no language-server wiring answers every tool with the sentence', async () => {
    const ctx = mkCtx();
    const pos = { path: 'src/b.ts', line: 2, column: 1 };
    for (const [tool, args] of [['lsp_definition', pos], ['lsp_references', pos], ['lsp_diagnostics', { path: 'src/a.ts' }], ['lsp_rename', { ...pos, newName: 'x' }]] as const) {
      expect(await executeCodingTool(ctx, tool, args)).toBe('language server not available for typescript (no language server in this run) — continue with grep / read_file / verify.');
    }
    expect(await executeCodingTool(ctx, 'lsp_diagnostics', {})).toMatch(/^language server not available/);
    expect(await read('src/a.ts')).toBe(A);
    expect(await executeCodingTool(ctx, 'read_file', { path: 'src/a.ts' })).toBe(A); // the run continues
  });

  it('a missing server binary, and a file no server covers', async () => {
    const lsp = lspFor({ FAKE_LSP_BEHAVIOR: 'exit-127' });
    const ctx = lspCtx(lsp);
    await fs.writeFile(path.join(WT, 'm.py'), 'def f():\n    pass\n', 'utf8');
    const out = await executeCodingTool(ctx, 'lsp_references', { path: 'm.py', line: 1, column: 5 });
    expect(out).toBe('language server not available for python (pyright-langserver is not installed in this session\'s sandbox) — continue with grep / read_file / verify.');
    expect(await executeCodingTool(ctx, 'lsp_definition', { path: 'm.py', line: 1, column: 5 })).toBe(out); // cached: no second spawn
    expect(lsp.spawns).toBe(1);
    const md = await executeCodingTool(ctx, 'lsp_definition', { path: 'README.md', line: 1, column: 1 });
    expect(md).toMatch(/^Tool lsp_definition failed: no language server covers \.md files \(supported: \.ts /);
  });

  it('bad arguments are refused before any server starts', async () => {
    const lsp = lspFor();
    const ctx = lspCtx(lsp);
    expect(await executeCodingTool(ctx, 'lsp_definition', { path: 'src/a.ts', line: 0, column: 1 })).toBe('Tool lsp_definition failed: line and column must be positive integers (1-based).');
    expect(await executeCodingTool(ctx, 'lsp_definition', { path: 'src/a.ts', line: 99, column: 1 })).toBe('Tool lsp_definition failed: line 99 is past the end of src/a.ts (4 lines).');
    expect(await executeCodingTool(ctx, 'lsp_definition', { path: '../x.ts', line: 1, column: 1 })).toMatch(/^Tool lsp_definition failed: path escapes the project root/);
    expect(await executeCodingTool(ctx, 'lsp_definition', { path: '.', line: 1, column: 1 })).toMatch(/^Tool lsp_definition failed: no file path was given/);
    expect(await executeCodingTool(ctx, 'lsp_rename', { path: 'src/a.ts', line: 1, column: 17, newName: 'two words' })).toMatch(/newName must be a single identifier/);
    expect(lsp.spawns).toBe(0);
  });
});

describe('lsp_definition / lsp_references', () => {
  it('definition: the location with a one-line excerpt, 1-based', async () => {
    const ctx = lspCtx(lspFor());
    const out = await executeCodingTool(ctx, 'lsp_definition', { path: 'src/b.ts', line: 2, column: 3 });
    expect(out).toBe('Definition of `greet` (from src/b.ts:2:3):\nsrc/a.ts:1:17  export function greet(name: string) {');
    expect(looksLikeToolFailure(out)).toBe(false);
  });

  it('LocationLink answers work too; a location outside the worktree is [external] with its file name only', async () => {
    const ctx = lspCtx(lspFor({ FAKE_LSP_BEHAVIOR: 'links' }));
    expect(await executeCodingTool(ctx, 'lsp_definition', { path: 'src/b.ts', line: 2, column: 1 })).toContain('src/a.ts:1:17  export function greet');
    await fs.writeFile(path.join(WT, 'src/c.ts'), 'let v: ExternalThing;\n', 'utf8');
    const ext = await executeCodingTool(ctx, 'lsp_definition', { path: 'src/c.ts', line: 1, column: 8 });
    expect(ext).toBe('Definition of `ExternalThing` (from src/c.ts:1:8):\n[external] lib.fake.d.ts:5:3');
    expect(ext).not.toContain(OUTSIDE); // never the host path
  });

  it('references: every use, sorted, excerpts; columns count characters (an emoji before the symbol is ONE column)', async () => {
    const ctx = lspCtx(lspFor());
    // `greet` in emoji.ts is character 11 (UTF-16 offset 11 — the emoji is two code units)
    const out = await executeCodingTool(ctx, 'lsp_references', { path: 'src/emoji.ts', line: 1, column: 11 });
    expect(out.split('\n')).toEqual([
      '5 references to `greet` in 3 files:',
      'src/a.ts:1:17  export function greet(name: string) {',
      'src/b.ts:1:10  import { greet } from "./a";',
      'src/b.ts:2:1  greet("x");',
      'src/b.ts:3:12  const ok = greet("y");',
      'src/emoji.ts:1:11  const 😀 = greet("z"); // ✓',
    ]);
    const limited = await executeCodingTool(ctx, 'lsp_references', { path: 'src/a.ts', line: 1, column: 18, limit: 2 });
    expect(limited.split('\n')).toHaveLength(3);
    expect(limited.split('\n')[0]).toBe('5 references to `greet` in 3 files (first 2 listed — raise limit for more):');
  });

  it('opens the file on the server (didOpen) and keeps reads in sync once it runs', async () => {
    const logFile = path.join(OUTSIDE, 'fake.log');
    const lsp = lspFor({ FAKE_LSP_LOG: logFile });
    const ctx = lspCtx(lsp);
    await executeCodingTool(ctx, 'lsp_definition', { path: 'src/b.ts', line: 2, column: 1 });
    await executeCodingTool(ctx, 'read_file', { path: 'src/a.ts' });
    await new Promise((r) => setTimeout(r, 100));
    const log = (await fs.readFile(logFile, 'utf8')).split('\n');
    expect(log.some((l) => /^textDocument\/didOpen .*\/src\/b\.ts v1$/.test(l))).toBe(true);
    expect(log.some((l) => /^textDocument\/didOpen .*\/src\/a\.ts v1$/.test(l))).toBe(true);
  });
});

describe('lsp_diagnostics', () => {
  it('a file: `path:line:col severity message`, errors first; a clean file says so', async () => {
    await fs.writeFile(path.join(WT, 'src/bad.ts'), 'WARN_HERE\nconst x = 1; ERROR_HERE:boom\n', 'utf8');
    const ctx = lspCtx(lspFor());
    expect(await executeCodingTool(ctx, 'lsp_diagnostics', { path: 'src/bad.ts' })).toBe([
      '1 error, 1 warning in src/bad.ts:',
      'src/bad.ts:2:14 error fake error: boom [fake E1]',
      'src/bad.ts:1:1 warning fake warning [fake W1]',
    ].join('\n'));
    expect(await executeCodingTool(ctx, 'lsp_diagnostics', { path: 'src/a.ts' })).toBe('No errors or warnings in src/a.ts.');
  });

  it('without a path: the files edited this run (none yet ⇒ ask for a path)', async () => {
    const lsp = lspFor();
    const ctx = lspCtx(lsp);
    expect(await executeCodingTool(ctx, 'lsp_diagnostics', {})).toBe('No supported files (TypeScript/JavaScript, Python) were edited this run — pass a path to check one.');
    await executeCodingTool(ctx, 'edit_file', { path: 'src/a.ts', old_string: '  return name;', new_string: '  return name; // ERROR_HERE:typo' });
    await executeCodingTool(ctx, 'write_file', { path: 'notes.md', content: 'not code\n' });
    const out = await executeCodingTool(ctx, 'lsp_diagnostics', {});
    expect(out).toBe('1 error, 0 warnings in 1 file edited this run:\nsrc/a.ts:2:19 error fake error: typo [fake E1]');
  });
});

describe('lsp_rename', () => {
  const RENAME = { path: 'src/b.ts', line: 2, column: 1, newName: 'welcome' };

  it('renames across files atomically and reports "Renamed X → Y in N files (M edits)"', async () => {
    const lsp = lspFor();
    const noteEdit = jest.fn();
    const ctx = mkCtx({ lsp, diagnostics: { noteEdit } as any });
    const out = await executeCodingTool(ctx, 'lsp_rename', RENAME);
    expect(out.split('\n')).toEqual([
      'Renamed greet → welcome in 3 files (5 edits).',
      '- src/a.ts: 1 edit',
      '- src/b.ts: 3 edits',
      '- src/emoji.ts: 1 edit',
    ]);
    expect(await read('src/a.ts')).toBe(A.replace('greet', 'welcome'));
    expect(await read('src/b.ts')).toBe(B.replace(/greet/g, 'welcome'));
    expect(await read('src/emoji.ts')).toBe('const 😀 = welcome("z"); // ✓\n');
    expect(looksLikeToolFailure(out)).toBe(false);
    expect((ctx.emit as jest.Mock).mock.calls.filter(([e]) => e === 'file_changed').map(([, d]) => d.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/emoji.ts']);
    expect(noteEdit.mock.calls.map(([p]) => p)).toEqual(['src/a.ts', 'src/b.ts', 'src/emoji.ts']);
  });

  it('documentChanges answers apply the same way', async () => {
    const ctx = lspCtx(lspFor({ FAKE_LSP_RENAME_MODE: 'documentChanges' }));
    expect(await executeCodingTool(ctx, 'lsp_rename', RENAME)).toMatch(/^Renamed greet → welcome in 3 files \(5 edits\)/);
    expect(await read('src/b.ts')).toBe(B.replace(/greet/g, 'welcome'));
  });

  it('ONE checkpoint step: one rewind restores every renamed file', async () => {
    const ckDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eng13-ck-'));
    try {
      const ck = new EditCheckpoints({ sessionId: 'sess-eng13', runId: 'run-eng13', baseDir: ckDir });
      const ctx = lspCtx(lspFor(), { checkpoints: ck });
      ck.setStep(4);
      const out = await executeCodingTool(ctx, 'lsp_rename', RENAME);
      expect(out.split('\n')[0]).toBe('Renamed greet → welcome in 3 files (5 edits) — one checkpoint step: rewind_to_step undoes the whole rename.');
      expect(ck.list()).toEqual([{ step: 4, files: ['src/a.ts', 'src/b.ts', 'src/emoji.ts'] }]);
      expect(await executeCodingTool(ctx, 'rewind_to_step', { step: 4 })).toMatch(/Rewound to before step 4\./);
      expect(await read('src/a.ts')).toBe(A);
      expect(await read('src/b.ts')).toBe(B);
      expect(await read('src/emoji.ts')).toBe(E);
      await ck.dispose();
    } finally {
      await fs.rm(ckDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['overlap', /- src\/a\.ts: edits 1 and 2 overlap/],
    ['outside', /- lib\.fake\.d\.ts: outside the worktree — refusing to edit files the session does not own/],
    ['create', /- change 4 is a file create operation .* lsp_rename only applies text edits/],
    ['stale-version', /- src\/b\.ts: the server's edit is for version 42, but version 1 is open — retry the rename/],
  ])('atomic refusal (%s): nothing is written and nothing is checkpointed', async (mode, why) => {
    const beforeWrite = jest.fn(async () => undefined);
    const ctx = lspCtx(lspFor({ FAKE_LSP_RENAME_MODE: mode }), { checkpoints: { beforeWrite } as any });
    const out = await executeCodingTool(ctx, 'lsp_rename', RENAME);
    expect(out).toMatch(/^Tool lsp_rename failed: \d+ problems? — NOTHING was written/);
    expect(out).toMatch(why);
    expect(looksLikeToolFailure(out)).toBe(true);
    expect(beforeWrite).not.toHaveBeenCalled();
    expect(await read('src/a.ts')).toBe(A);
    expect(await read('src/b.ts')).toBe(B);
    expect(await read('src/emoji.ts')).toBe(E);
  });

  it('a write that fails midway restores the files already written (apply_patch\'s write phase)', async () => {
    const realWrite = realFs.writeFile;
    jest.spyOn(realFs, 'writeFile').mockImplementation(async (file: any, data: any, opts?: any) => {
      if (String(file).endsWith('emoji.ts') && String(data).includes('welcome')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return realWrite(file, data, opts);
    });
    const out = await executeCodingTool(lspCtx(lspFor()), 'lsp_rename', RENAME);
    expect(out).toBe('Tool lsp_rename failed: writing src/emoji.ts failed (EIO) — the 2 file(s) already written were restored, so nothing changed.');
    expect(await read('src/a.ts')).toBe(A);
    expect(await read('src/b.ts')).toBe(B);
  });

  it('a file changed on disk after the server read it is refused as stale', async () => {
    const lsp = lspFor();
    const ctx = lspCtx(lsp);
    await executeCodingTool(ctx, 'lsp_definition', { path: 'src/a.ts', line: 1, column: 17 }); // the server opens a.ts
    await fs.writeFile(path.join(WT, 'src/a.ts'), `${A}// changed behind the server's back\n`, 'utf8'); // e.g. a run_command
    const out = await executeCodingTool(ctx, 'lsp_rename', RENAME);
    expect(out).toContain('- src/a.ts: changed on disk after the language server read it — retry the rename');
    expect(await read('src/b.ts')).toBe(B);
  });

  it('nothing renameable at the position', async () => {
    const out = await executeCodingTool(lspCtx(lspFor()), 'lsp_rename', { path: 'src/b.ts', line: 2, column: 7, newName: 'x' }); // the '"' of greet("x")
    expect(out).toBe('Tool lsp_rename failed: nothing renameable at src/b.ts:2:7 (the server says it is not a symbol it can rename).');
  });

  it('plan mode blocks the rename (queries still work); ask mode asks first and a denial writes nothing', async () => {
    const lsp = lspFor();
    const plan = await executeCodingTool(lspCtx(lsp, { permissionMode: 'plan' }), 'lsp_rename', RENAME);
    expect(plan).toMatch(/^Blocked in PLAN mode: lsp_rename makes changes/);
    expect(lsp.spawns).toBe(0);
    expect(await executeCodingTool(lspCtx(lsp, { permissionMode: 'plan' }), 'lsp_references', { path: 'src/b.ts', line: 2, column: 1 })).toMatch(/^5 references to `greet`/);
    const requestApproval = jest.fn(async () => 'deny' as const);
    const denied = await executeCodingTool(lspCtx(lsp, { permissionMode: 'ask', userTurnAt: new Date(), requestApproval } as any), 'lsp_rename', RENAME);
    expect(requestApproval).toHaveBeenCalledWith('lsp_rename', RENAME);
    expect(denied).toMatch(/DENIED/);
    expect(await read('src/b.ts')).toBe(B);
    const allow = jest.fn(async () => 'allow' as const);
    expect(await executeCodingTool(lspCtx(lsp, { permissionMode: 'ask', userTurnAt: new Date(), requestApproval: allow } as any), 'lsp_rename', RENAME)).toMatch(/^Renamed greet → welcome/);
  });
});

describe('in the loop: edits gain the server\'s NEW errors only when a server already runs', () => {
  it('no server running ⇒ edit_file / write_file results are byte-identical to a run without language servers', async () => {
    const lsp = lspFor();
    const edit = { path: 'src/a.ts', old_string: '  return name;', new_string: '  return name; // ERROR_HERE' };
    const withLsp = await executeCodingTool(lspCtx(lsp), 'edit_file', edit);
    await fs.writeFile(path.join(WT, 'src/a.ts'), A, 'utf8');
    const without = await executeCodingTool(mkCtx(), 'edit_file', edit);
    expect(withLsp).toBe(without);
    expect(withLsp).not.toContain('[language server]');
    const w = await executeCodingTool(lspCtx(lsp), 'write_file', { path: 'src/new.ts', content: 'ERROR_HERE\n' });
    expect(w).toBe('Wrote src/new.ts (11 bytes, 2 lines).\n+++ src/new.ts\n+ERROR_HERE\n+');
    expect(lsp.spawns).toBe(0); // an edit never starts a server
  });

  it('with a server running: the new error is appended (warnings are not), for edit_file, write_file and apply_patch', async () => {
    const lsp = lspFor();
    const ctx = lspCtx(lsp);
    await executeCodingTool(ctx, 'lsp_definition', { path: 'src/b.ts', line: 2, column: 1 }); // the server is now running
    const edited = await executeCodingTool(ctx, 'edit_file', { path: 'src/a.ts', old_string: '  return name;', new_string: '  return nme; // ERROR_HERE:nme' });
    expect(edited.split('\n')[0]).toBe('Edited src/a.ts');
    expect(edited.endsWith('[language server] 1 new error after this edit:\n  src/a.ts:2:18 error fake error: nme [fake E1]')).toBe(true);
    const warnOnly = await executeCodingTool(ctx, 'edit_file', { path: 'src/b.ts', old_string: 'greet("x");', new_string: 'greet("x"); // WARN_HERE' });
    expect(warnOnly).not.toContain('[language server]');
    const wrote = await executeCodingTool(ctx, 'write_file', { path: 'src/w.ts', content: 'const a = 1; ERROR_HERE:w\n' });
    expect(wrote).toMatch(/\n\[language server\] 1 new error after this edit:\n {2}src\/w\.ts:1:14 error fake error: w \[fake E1\]$/);
    const patched = await executeCodingTool(ctx, 'apply_patch', { edits: [{ path: 'src/emoji.ts', hunks: [{ old_string: '// ✓', new_string: '// ERROR_HERE:p' }] }] });
    expect(patched.split('\n')[0]).toBe('Patched 1 file (1 hunk, +1 −1).');
    expect(patched).toMatch(/\[language server\] 1 new error after this edit:\n {2}src\/emoji\.ts:1:26 error fake error: p \[fake E1\]$/);
  });
});
