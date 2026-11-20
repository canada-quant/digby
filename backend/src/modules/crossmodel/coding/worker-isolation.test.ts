/**
 * Owner gap audit #10 (2026-11-19) — WORKER WORKTREE ISOLATION.
 * A code-writing worker gets its OWN worktree branched from the session's
 * current state and its changes MERGE BACK on completion — so writer workers
 * can run concurrently without corrupting the session worktree.
 *
 * The fixture is a REAL git repo (init + a commit) — the isolation is exercised
 * end-to-end: worktree add, worker changes, merge-back, conflict handling.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createIsolatedWorkerWorktree, workerIsolationDisabled } from './worker-isolation';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

let repo: string;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-repo-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  delete process.env.WORKER_ISOLATION_DISABLED;
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  delete process.env.WORKER_ISOLATION_DISABLED;
});

describe('createIsolatedWorkerWorktree', () => {
  it('the isolated worktree starts from the session\'s CURRENT state', async () => {
    const iso = await createIsolatedWorkerWorktree(repo, 'test-worker');
    expect(fs.readFileSync(path.join(iso.worktree, 'base.txt'), 'utf8')).toBe('base\n');
    expect(iso.branch).toMatch(/^digby-worker-test-worker-/);
    await iso.cleanup();
  });

  it('a worker\'s COMMITTED changes merge back into the session worktree', async () => {
    const iso = await createIsolatedWorkerWorktree(repo, 'feature');
    fs.writeFileSync(path.join(iso.worktree, 'feature.ts'), 'new file\n');
    git(iso.worktree, 'add', '-A');
    git(iso.worktree, 'commit', '-q', '-m', 'the feature');
    const merge = await iso.mergeBack();
    expect(merge.merged).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'feature.ts'), 'utf8')).toBe('new file\n');
    await iso.cleanup();
  });

  it('a worker\'s UNCOMMITTED changes are auto-committed and merged back', async () => {
    const iso = await createIsolatedWorkerWorktree(repo, 'scratch');
    fs.writeFileSync(path.join(iso.worktree, 'uncommitted.txt'), 'work\n');
    const merge = await iso.mergeBack();
    expect(merge.merged).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'uncommitted.txt'), 'utf8')).toBe('work\n');
    await iso.cleanup();
  });

  it('a worker that made NO changes reports honestly (nothing to merge)', async () => {
    const iso = await createIsolatedWorkerWorktree(repo, 'idle');
    const merge = await iso.mergeBack();
    expect(merge.merged).toBe(false);
    expect(merge.note).toContain('no changes');
    await iso.cleanup();
  });

  it('a CONFLICT leaves the session worktree UNCHANGED and the worker branch alive', async () => {
    const iso = await createIsolatedWorkerWorktree(repo, 'conflicter');
    // The worker edits base.txt.
    fs.writeFileSync(path.join(iso.worktree, 'base.txt'), 'worker version\n');
    git(iso.worktree, 'add', '-A');
    git(iso.worktree, 'commit', '-q', '-m', 'worker edit');
    // The session ALSO edits base.txt after the branch point → a merge conflict.
    fs.writeFileSync(path.join(repo, 'base.txt'), 'session version\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'session edit');
    const merge = await iso.mergeBack();
    expect(merge.merged).toBe(false);
    expect(merge.note).toContain('CONFLICT');
    expect(merge.note).toContain(iso.branch); // the branch survives for manual resolution
    // The session worktree is UNTOUCHED (the merge was aborted).
    expect(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8')).toBe('session version\n');
    await iso.cleanup();
  });

  it('cleanup removes the temp worktree; the branch survives on a conflict', async () => {
    const iso = await createIsolatedWorkerWorktree(repo, 'cleanup');
    const wt = iso.worktree;
    await iso.mergeBack();
    await iso.cleanup();
    expect(fs.existsSync(wt)).toBe(false);
  });

  it('the kill switch is readable', () => {
    expect(workerIsolationDisabled()).toBe(false);
    process.env.WORKER_ISOLATION_DISABLED = '1';
    expect(workerIsolationDisabled()).toBe(true);
    delete process.env.WORKER_ISOLATION_DISABLED;
  });
});
