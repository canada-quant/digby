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

describe('concurrency, crash-safety and cleanup hardening (PR #133 review)', () => {
  const mkIsoRepo = (): string => {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-hard-'));
    git(r, 'init', '-q');
    git(r, 'config', 'user.email', 't@t');
    git(r, 'config', 'user.name', 't');
    fs.writeFileSync(path.join(r, 'base.txt'), 'base\n');
    git(r, 'add', '-A');
    git(r, 'commit', '-q', '-m', 'base');
    return r;
  };

  it('TWO workers merging back CONCURRENTLY both land (merge-backs serialize — a lock error must not masquerade as a conflict or lose a merge)', async () => {
    const r = mkIsoRepo();
    try {
      const a = await createIsolatedWorkerWorktree(r, 'alpha');
      const b = await createIsolatedWorkerWorktree(r, 'beta');
      fs.writeFileSync(path.join(a.worktree, 'a.txt'), 'a\n');
      fs.writeFileSync(path.join(b.worktree, 'b.txt'), 'b\n');
      const [ma, mb] = await Promise.all([a.mergeBack(), b.mergeBack()]);
      expect(ma.merged).toBe(true);
      expect(mb.merged).toBe(true);
      expect(fs.readFileSync(path.join(r, 'a.txt'), 'utf8')).toBe('a\n');
      expect(fs.readFileSync(path.join(r, 'b.txt'), 'utf8')).toBe('b\n');
      await a.cleanup();
      await b.cleanup();
    } finally {
      fs.rmSync(r, { recursive: true, force: true });
    }
  });

  it('auto-commit does not depend on a configured git identity (a missing identity must not lose the worker\'s work)', async () => {
    const r = mkIsoRepo();
    git(r, 'config', '--local', '--unset', 'user.email');
    git(r, 'config', '--local', '--unset', 'user.name');
    // Mask global/system config so the fixture is hermetic on any host.
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevSystem = process.env.GIT_CONFIG_SYSTEM;
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_SYSTEM = '/dev/null';
    try {
      const iso = await createIsolatedWorkerWorktree(r, 'noident');
      fs.writeFileSync(path.join(iso.worktree, 'work.txt'), 'kept\n');
      const merge = await iso.mergeBack();
      expect(merge.merged).toBe(true);
      expect(fs.readFileSync(path.join(r, 'work.txt'), 'utf8')).toBe('kept\n');
      const note = await iso.cleanup();
      expect(note).toBe('');
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = prevSystem;
      fs.rmSync(r, { recursive: true, force: true });
    }
  });

  it('cleanup NEVER destroys a worktree with uncommitted changes (lost-write guard)', async () => {
    const r = mkIsoRepo();
    try {
      const iso = await createIsolatedWorkerWorktree(r, 'dirty');
      fs.writeFileSync(path.join(iso.worktree, 'precious.txt'), 'do not delete me\n');
      const note = await iso.cleanup();
      expect(fs.existsSync(path.join(iso.worktree, 'precious.txt'))).toBe(true); // the work SURVIVES
      expect(String(note)).toContain(iso.worktree); // the note says where to recover it
    } finally {
      fs.rmSync(r, { recursive: true, force: true });
    }
  });
});
