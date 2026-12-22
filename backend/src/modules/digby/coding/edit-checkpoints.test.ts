import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
  EditCheckpoints, ShadowGitCheckpoints, isMutatingShellCommand, renderCheckpointIndex, renderRewindResult,
  EDIT_CHECKPOINT_MAX_FILE_BYTES, EDIT_CHECKPOINT_MAX_RECORDS,
} from './edit-checkpoints';

let wt: string; let store: string;
beforeEach(async () => {
  wt = await fs.mkdtemp(path.join(os.tmpdir(), 'ckpt-wt-'));
  store = await fs.mkdtemp(path.join(os.tmpdir(), 'ckpt-store-'));
});
afterEach(async () => {
  await fs.rm(wt, { recursive: true, force: true });
  await fs.rm(store, { recursive: true, force: true });
});

const abs = (rel: string) => path.join(wt, rel);
const write = (rel: string, content: string) => fs.mkdir(path.dirname(abs(rel)), { recursive: true }).then(() => fs.writeFile(abs(rel), content, 'utf8'));
const read = (rel: string) => fs.readFile(abs(rel), 'utf8');

describe('EditCheckpoints', () => {
  it('records prior content (or absence) per step; rewinding restores newest-first so the earliest snapshot wins, removes created files, drops consumed records', async () => {
    const ck = new EditCheckpoints({ sessionId: 's1', runId: 'r1', baseDir: store });
    await write('a.ts', 'v0');
    ck.setStep(1); await ck.beforeWrite('./a.ts', abs('a.ts')); await write('a.ts', 'v1');
    ck.setStep(2); await ck.beforeWrite('b.ts', abs('b.ts')); await write('b.ts', 'new');
    ck.setStep(3); await ck.beforeWrite('a.ts', abs('a.ts'), 'v1'); await write('a.ts', 'v3');
    ck.setStep(3); await ck.beforeWrite('a.ts', abs('a.ts')); await write('a.ts', 'v3b');
    expect(ck.list()).toEqual([{ step: 1, files: ['a.ts'] }, { step: 2, files: ['b.ts'] }, { step: 3, files: ['a.ts'] }]);
    expect(ck.recordCount).toBe(4);

    const r = await ck.rewindTo(2);
    expect(r).toMatchObject({ step: 2, restored: ['a.ts'], deleted: ['b.ts'], skipped: [], nothing: false });
    expect(await read('a.ts')).toBe('v1'); // the step-3 snapshots unwind to the content before step 3
    await expect(fs.stat(abs('b.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(ck.list()).toEqual([{ step: 1, files: ['a.ts'] }]);

    const r1 = await ck.rewindTo(0);
    expect(r1.restored).toEqual(['a.ts']);
    expect(await read('a.ts')).toBe('v0');
    expect(ck.list()).toEqual([]);
    expect((await ck.rewindTo(0)).nothing).toBe(true);
    await ck.dispose();
  });

  it('a file over the size bound is indexed but not restorable (skipped); an unreadable-for-another-reason file records nothing; the record cap stops recording', async () => {
    const ck = new EditCheckpoints({ sessionId: 's1', runId: 'r1', baseDir: store });
    ck.setStep(1);
    await ck.beforeWrite('big.bin', abs('big.bin'), 'x'.repeat(EDIT_CHECKPOINT_MAX_FILE_BYTES + 1));
    await write('big.bin', 'replaced');
    const r = await ck.rewindTo(1);
    expect(r.skipped).toEqual(['big.bin']);
    expect(await read('big.bin')).toBe('replaced');
    // A directory path fails readFile with EISDIR → no record (we do not pretend it was absent).
    await fs.mkdir(abs('dir'));
    await ck.beforeWrite('dir', abs('dir'));
    expect(ck.recordCount).toBe(0);
    // Cap: recording stops, the index says so.
    for (let i = 0; i < EDIT_CHECKPOINT_MAX_RECORDS + 5; i += 1) await ck.beforeWrite(`f${i}.ts`, abs(`f${i}.ts`), `c${i}`);
    expect(ck.recordCount).toBe(EDIT_CHECKPOINT_MAX_RECORDS);
    expect(ck.isFull).toBe(true);
    expect(renderCheckpointIndex(ck.list(), 1, ck.isFull)).toMatch(/recording stopped at 400 snapshots/);
    await ck.dispose();
  });

  it('renders the index and the receipt in plain words', () => {
    expect(renderCheckpointIndex([], 4, false)).toMatch(/No checkpoints yet in this run \(current step 4\)/);
    const idx = renderCheckpointIndex([{ step: 2, files: Array.from({ length: 10 }, (_, i) => `f${i}.ts`) }], 5, false);
    expect(idx).toMatch(/step 2: f0.ts, .*f7.ts \(\+2 more\)/);
    expect(renderRewindResult({ step: 3, restored: ['a.ts'], deleted: ['b.ts'], skipped: [], nothing: false })).toMatch(/Rewound to before step 3\. Restored: a.ts\. Removed \(created by this run\): b.ts\. Only your own file edits were undone/);
    expect(renderRewindResult({ step: 9, restored: [], deleted: [], skipped: [], nothing: true })).toMatch(/Nothing to rewind/);
  });
});

describe('ShadowGitCheckpoints (content-addressable file edits + mutating run_command)', () => {
  it('snapshots and rewinds both file edits AND mutating run_command side effects while keeping .env and node_modules untouched', async () => {
    const ck = new ShadowGitCheckpoints({ worktreeDir: wt, sessionId: 'sess-sg-1', runId: 'run-sg-1', baseDir: store });
    await write('src/index.ts', 'export const v = 1;\n');
    await write('.env', 'TOP_SECRET=keep-me\n');
    await write('node_modules/pkg/index.js', 'module.exports = 1;\n');

    // Step 1: file edit
    ck.setStep(1);
    await ck.beforeWrite('src/index.ts', abs('src/index.ts'));
    await write('src/index.ts', 'export const v = 2;\n');
    await ck.recordAgentWrite('src/index.ts', 'export const v = 2;\n');

    // Step 2: mutating shell command creating generated artifact and editing src/index.ts
    ck.setStep(2);
    expect(isMutatingShellCommand('cat src/index.ts')).toBe(false);
    expect(isMutatingShellCommand('npm run generate > generated.txt')).toBe(true);
    const cmdEntry = await ck.beforeCommand('npm run generate > generated.txt', { onlyIfMutating: true });
    expect(cmdEntry).not.toBeNull();
    expect(cmdEntry!.kind).toBe('command');
    await write('generated.txt', 'generated output\n');
    await write('src/index.ts', 'export const v = 3;\n');
    await ck.recordAgentWrite('src/index.ts', 'export const v = 3;\n');

    // No .git leaked into the user's worktree!
    await expect(fs.stat(abs('.git'))).rejects.toMatchObject({ code: 'ENOENT' });

    // Rewind to before step 2: undoes command artifact & step-2 edit, preserves .env & node_modules
    const r2 = await ck.rewindTo(2);
    expect(r2.nothing).toBe(false);
    expect(r2.deleted).toContain('generated.txt');
    expect(r2.restored).toContain('src/index.ts');
    expect(await read('src/index.ts')).toBe('export const v = 2;\n');
    await expect(fs.stat(abs('generated.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await read('.env')).toBe('TOP_SECRET=keep-me\n');
    expect(await read('node_modules/pkg/index.js')).toBe('module.exports = 1;\n');

    // Simulate a HUMAN hand-edit to src/index.ts (not in agent SHA-256 ledger):
    await write('src/index.ts', 'export const v = 999; // human tweak\n');
    const rHuman = await ck.rewindTo(1);
    expect(rHuman.humanModified).toContain('src/index.ts');
    expect(await read('src/index.ts')).toBe('export const v = 999; // human tweak\n');

    // Force rewind overwrites even human edits when requested
    ck.setStep(3);
    await ck.beforeWrite('src/index.ts', abs('src/index.ts'));
    await write('src/index.ts', 'export const v = 1000; // another human edit\n');
    const rForce = await ck.rewindTo(3, { force: true });
    expect(rForce.restored).toContain('src/index.ts');
    expect(await read('src/index.ts')).toBe('export const v = 999; // human tweak\n');

    await ck.dispose();
  });
});
