/**
 * Shared-mirror worktree protection tests:
 *  1. Git-native admin locking (`ensureWorktreeLocked` / `unlockWorktreeInMirror`
 *     + `gc.worktreePruneExpire = never`) keeps concurrent session worktrees
 *     intact when a scoped container (which hides sibling worktrees) runs
 *     `git worktree prune` or `git gc --auto`, while still allowing host-side
 *     `removeWorktree` / `reattachWorktree` / orphan reap to clean up cleanly.
 *  2. Pre-exec command guard (`checkSharedMirrorWorktreeMutation`) blocks
 *     `git worktree prune` / `unlock` / foreign `remove` inside sessions and
 *     steers models to `git checkout --detach origin/<branch>` +
 *     `git push origin HEAD:<branch>` without false-positiving on read-only,
 *     prose/search, or isolated `/tmp` commands.
 */

import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = fsSync.mkdtempSync(path.join(os.tmpdir(), 'digby-wt-lock-'));
process.env.CODING_WORKSPACE_ROOT = path.join(ROOT, 'workspaces');

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), eval: jest.fn(async () => 1) },
}));

import {
  checkSharedMirrorWorktreeMutation,
  sharedMirrorWorktreeRefusalMessage,
  type SharedMirrorWorktreeScope,
} from './workspace-path-guard';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ws = require('./workspace.service') as typeof import('./workspace.service');

const gitSync = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Digby Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Digby Test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    },
  });

afterAll(async () => {
  delete process.env.CODING_WORKSPACE_ROOT;
  await fs.rm(ROOT, { recursive: true, force: true }).catch(() => {});
});

describe('checkSharedMirrorWorktreeMutation', () => {
  const SCOPE: SharedMirrorWorktreeScope = {
    worktree: '/app/coding-workspaces/worktrees/sess-a',
    root: '/app/coding-workspaces',
    mirror: '/app/coding-workspaces/repos/proj-1.git',
  };

  it('refuses chained git worktree prune -v inside a scoped container', () => {
    const cmd = `git config --list | grep -iE 'merge|pull|rebase' ; echo "---"; git worktree prune -v; echo "prune exit: $?"; git checkout feat/my-pr 2>&1`;
    const v = checkSharedMirrorWorktreeMutation(cmd, SCOPE);
    expect(v).toMatchObject({ refused: true, action: 'prune', matched: 'git worktree prune' });
    const msg = sharedMirrorWorktreeRefusalMessage(v);
    expect(msg.startsWith('[command REFUSED')).toBe(true);
    expect(msg).toContain('git checkout --detach origin/<branch>');
    expect(msg).toContain('git push origin HEAD:<branch>');
  });

  it.each([
    ['bare prune', 'git worktree prune', 'prune'],
    ['prune --expire=now', 'git worktree prune --expire=now -v', 'prune'],
    ['prune with global -C .', 'git -C . worktree prune', 'prune'],
    ['prune inside bash -c', `bash -c 'git worktree prune -v'`, 'prune'],
    ['prune inside sh -lc', `sh -lc "git status && git worktree prune"`, 'prune'],
    ['prune inside eval', `eval "git worktree prune"`, 'prune'],
    ['prune inside command substitution', `echo "$(git worktree prune -v)"`, 'prune'],
    ['prune inside unquoted heredoc subst', `cat <<EOF\n$(git worktree prune)\nEOF`, 'prune'],
    ['prune against project mirror via --git-dir', 'git --git-dir=/app/coding-workspaces/repos/proj-1.git worktree prune', 'prune'],
    ['unlock sibling worktree', 'git worktree unlock /app/coding-workspaces/worktrees/sess-b', 'unlock'],
    ['unlock relative sibling', 'git worktree unlock ../sess-b', 'unlock'],
    ['remove sibling worktree', 'git worktree remove --force /app/coding-workspaces/worktrees/sess-b', 'remove'],
    ['remove double-force sibling', 'git worktree remove -f -f ../sess-b', 'remove'],
    ['remove opaque variable path', 'git worktree remove "$OTHER_WT"', 'remove'],
  ])('refuses %s', (_label, cmd, expectedAction) => {
    const v = checkSharedMirrorWorktreeMutation(cmd, SCOPE);
    expect(v.refused).toBe(true);
    expect(v.action).toBe(expectedAction);
  });

  it.each([
    ['worktree list', 'git worktree list --porcelain'],
    ['prune --dry-run', 'git worktree prune --dry-run'],
    ['prune -n', 'git worktree prune -n'],
    ['prune -vn', 'git worktree prune -vn'],
    ['prune --help', 'git worktree prune --help'],
    ['git grep prose', 'git grep "git worktree prune" backend/'],
    ['grep prose', 'grep -rn "worktree prune" backend/src/'],
    ['echo prose', 'echo "never run git worktree prune in a scoped container"'],
    ['commit message prose', 'git commit -m "guard against git worktree prune in scoped containers"'],
    ['quoted heredoc prose', `cat <<'EOF'\ngit worktree prune -v\nEOF`],
    ['remote ssh command', `ssh remote-host 'git worktree prune'`],
    ['isolated /tmp repo via -C', 'git -C /tmp/isolated-test-repo worktree prune'],
    ['isolated /var/tmp repo via cd', 'cd /var/tmp/isolated-test-repo && git worktree prune -v'],
    ['remove scratch worktree inside own worktree', 'git worktree remove .scratch-wt'],
    ['remove isolated /tmp worktree', 'git worktree remove /tmp/isolated-scratch-wt'],
  ])('allows safe command: %s', (_label, cmd) => {
    expect(checkSharedMirrorWorktreeMutation(cmd, SCOPE).refused).toBe(false);
  });

  it('does not misclassify a /tmp-rooted test workspace as an isolated temp repo', () => {
    const tmpScope: SharedMirrorWorktreeScope = {
      worktree: '/tmp/ws-test-root/worktrees/sess-a',
      root: '/tmp/ws-test-root',
      mirror: '/tmp/ws-test-root/repos/proj-1.git',
    };
    expect(checkSharedMirrorWorktreeMutation('git worktree prune', tmpScope).refused).toBe(true);
    expect(checkSharedMirrorWorktreeMutation('git -C /tmp/ws-test-root/worktrees/sess-a worktree prune', tmpScope).refused).toBe(true);
    expect(checkSharedMirrorWorktreeMutation('git -C /tmp/other-unrelated-repo worktree prune', tmpScope).refused).toBe(false);
  });
});

describe('workspace.service worktree admin locking (real git)', () => {
  let upstream: string;

  beforeAll(async () => {
    upstream = path.join(ROOT, 'upstream.git');
    const seed = path.join(ROOT, 'seed');
    await fs.mkdir(upstream, { recursive: true });
    await fs.mkdir(seed, { recursive: true });
    gitSync(upstream, 'init', '--bare');
    gitSync(seed, 'init', '-b', 'main');
    await fs.writeFile(path.join(seed, 'README.md'), 'hello\n');
    gitSync(seed, 'add', '.');
    gitSync(seed, 'commit', '-m', 'init');
    gitSync(seed, 'push', upstream, 'HEAD:refs/heads/main');
    gitSync(upstream, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  });

  it('locks created worktrees, configures gc.worktreePruneExpire=never, and survives sibling git worktree prune', async () => {
    const wt1 = await ws.ensureWorktree('proj-lock', 'sess-1', upstream, 'main', 'digby/session-sess-1', null);
    const wt2 = await ws.ensureWorktree('proj-lock', 'sess-2', upstream, 'main', 'digby/session-sess-2', null);
    const mirror = ws.repoMirrorPath('proj-lock');

    expect(gitSync(mirror, 'config', '--get', 'gc.worktreePruneExpire').trim()).toBe('never');

    const admin1 = await ws.readLinkedWorktreeGitDir(wt1);
    const admin2 = await ws.readLinkedWorktreeGitDir(wt2);
    expect(admin1).toBeTruthy();
    expect(admin2).toBeTruthy();
    expect(await fs.readFile(path.join(admin1!, 'locked'), 'utf8')).toContain(ws.WORKTREE_LOCK_REASON);
    expect(await fs.readFile(path.join(admin2!, 'locked'), 'utf8')).toContain(ws.WORKTREE_LOCK_REASON);

    const wt1Hidden = `${wt1}.hidden`;
    await fs.rename(wt1, wt1Hidden);
    try {
      const listOut = gitSync(wt2, 'worktree', 'list');
      expect(listOut).toContain('locked');
      expect(listOut).not.toContain('prunable');

      gitSync(wt2, 'worktree', 'prune', '--expire=now');
      expect((await fs.stat(admin1!)).isDirectory()).toBe(true);
    } finally {
      await fs.rename(wt1Hidden, wt1);
    }

    expect(await ws.isUsableWorktree(wt1)).toBe(true);
    expect(gitSync(wt1, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('digby/session-sess-1');

    await ws.removeWorktree('proj-lock', 'sess-1');
    await expect(fs.stat(wt1)).rejects.toThrow();
    await expect(fs.stat(admin1!)).rejects.toThrow();
    expect((await fs.stat(path.join(admin2!, 'locked'))).isFile()).toBe(true);
    expect(await ws.isUsableWorktree(wt2)).toBe(true);
  });

  it('reattachWorktree re-locks reused worktrees and cleanly rebuilds+locks deleted worktrees', async () => {
    const wt = await ws.ensureWorktree('proj-reattach', 'sess-re', upstream, 'main', 'digby/session-sess-re', null);
    const admin = (await ws.readLinkedWorktreeGitDir(wt))!;

    await fs.unlink(path.join(admin, 'locked'));
    await ws.reattachWorktree('proj-reattach', 'sess-re', upstream, 'main', 'digby/session-sess-re', null);
    expect((await fs.stat(path.join(admin, 'locked'))).isFile()).toBe(true);

    await fs.rm(wt, { recursive: true, force: true });
    const rebuilt = await ws.reattachWorktree('proj-reattach', 'sess-re', upstream, 'main', 'digby/session-sess-re', null);
    const rebuiltAdmin = (await ws.readLinkedWorktreeGitDir(rebuilt))!;
    expect((await fs.stat(path.join(rebuiltAdmin, 'locked'))).isFile()).toBe(true);
    expect(await ws.isUsableWorktree(rebuilt)).toBe(true);
  });

  it('unlockWorktreeInMirror unlocks even when the worktree dir was already deleted on disk', async () => {
    const wt1 = await ws.ensureWorktree('proj-orphan', 'sess-orphan', upstream, 'main', 'digby/session-orphan', null);
    const wt2 = await ws.ensureWorktree('proj-orphan', 'sess-live', upstream, 'main', 'digby/session-live', null);
    const mirror = ws.repoMirrorPath('proj-orphan');
    const admin1 = (await ws.readLinkedWorktreeGitDir(wt1))!;
    const admin2 = (await ws.readLinkedWorktreeGitDir(wt2))!;

    await fs.rm(wt1, { recursive: true, force: true });
    await ws.unlockWorktreeInMirror(mirror, wt1);
    await expect(fs.stat(path.join(admin1, 'locked'))).rejects.toThrow();
    expect((await fs.stat(path.join(admin2, 'locked'))).isFile()).toBe(true);

    gitSync(mirror, 'worktree', 'prune', '--expire=now');
    await expect(fs.stat(admin1)).rejects.toThrow();
    expect((await fs.stat(admin2)).isDirectory()).toBe(true);
  });
});
