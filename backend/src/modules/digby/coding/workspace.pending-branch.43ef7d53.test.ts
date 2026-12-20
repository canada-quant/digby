/**
 * Ticket 43ef7d53 — replay pin: creation-time placeholder branch 'pending'
 * must never reach `git worktree add`.
 *
 * Production incident (2026-12-20 04:23Z): sessions 583e3bf9 and dad1a5c4 both
 * carried `branch: 'pending'` (the placeholder createCodingChat persisted before
 * the real session branch was written). Session 1 provisioned first and checked
 * out a LITERAL branch named `pending` in the project mirror; session 2 then
 * failed at step 0 with:
 *   fatal: 'pending' is already used by worktree
 *
 * Fix under test:
 *  - session-branch.ts: resolveSessionBranch() maps 'pending'/empty to
 *    digby/session-<id8>; isPlaceholderSessionBranch() identifies the placeholder;
 *  - workspace.service.ts: ensureWorktree / reattachWorktree / ensureBlankWorktree
 *    normalize the branch before any git ref is used;
 *  - coding-data.service.ts: createCodingChat writes digby/session-<id8> in
 *    the same transaction as the chat row (never 'pending');
 *  - run-executor.ts ensureRunnable resolves+persists a legacy placeholder.
 *
 * CODING_WORKSPACE_ROOT is overridden BEFORE the module is required (it is read
 * at module load), so the mirror + worktrees land in the tmp dir.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-ws-pending-43ef7d53-'));
process.env.CODING_WORKSPACE_ROOT = ROOT;

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// project-lock pulls config/redis → config/env (process.exit at import) — same
// boundary mock as workspace-empty-repo.test.ts.
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), eval: jest.fn(async () => 1) },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ws = require('./workspace.service') as typeof import('./workspace.service');
import {
  sessionBranchName,
  resolveSessionBranch,
  isPlaceholderSessionBranch,
} from './session-branch';

const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Digby Test',
      GIT_AUTHOR_EMAIL: 'digby-test@example.invalid',
      GIT_COMMITTER_NAME: 'Digby Test',
      GIT_COMMITTER_EMAIL: 'digby-test@example.invalid',
    },
  }).trim();

const tryGit = (args: string[], cwd: string): string | null => {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
};

const PROJECT = 'proj-pending-43ef7d53';
let remote: string;

beforeAll(() => {
  // A NON-empty bare remote (main with one commit), matching the production
  // crossmodel repo shape where the collision happened.
  remote = path.join(ROOT, 'remote.git');
  git(['init', '--bare', '-b', 'main', remote], ROOT);
  const seed = path.join(ROOT, 'seed-work');
  git(['init', '-b', 'main', seed], ROOT);
  fs.writeFileSync(path.join(seed, 'README.md'), 'seed\n');
  git(['add', '.'], seed);
  git(['commit', '-m', 'seed commit'], seed);
  git(['remote', 'add', 'origin', remote], seed);
  git(['push', '-u', 'origin', 'main'], seed);
}, 60_000);

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('43ef7d53 — placeholder branch normalization helpers', () => {
  test('resolveSessionBranch maps pending/empty to digby/session-<id8>, real branches pass through', () => {
    const sid = '583e3bf9-7edb-4783-9da9-8ad43ef71a3c';
    expect(sessionBranchName(sid)).toBe('digby/session-583e3bf9');
    expect(resolveSessionBranch(sid, 'pending')).toBe('digby/session-583e3bf9');
    expect(resolveSessionBranch(sid, ' PENDING ')).toBe('digby/session-583e3bf9');
    expect(resolveSessionBranch(sid, '')).toBe('digby/session-583e3bf9');
    expect(resolveSessionBranch(sid, null)).toBe('digby/session-583e3bf9');
    expect(resolveSessionBranch(sid, undefined)).toBe('digby/session-583e3bf9');
    expect(resolveSessionBranch(sid, 'feature/real-branch')).toBe('feature/real-branch');
    expect(isPlaceholderSessionBranch('pending')).toBe(true);
    expect(isPlaceholderSessionBranch('')).toBe(true);
    expect(isPlaceholderSessionBranch('digby/session-583e3bf9')).toBe(false);
  });
});

describe('43ef7d53 — two sessions initialized with branch pending provision distinct branches (no collision)', () => {
  test('ensureWorktree normalizes pending to digby/session-<id8> for both sessions; no literal pending branch exists', async () => {
    const SESSION_A = '583e3bf9-7edb-4783-9da9-8ad43ef71a3c';
    const SESSION_B = 'dad1a5c4-48c9-4e7c-b6f2-e7ed2cefa58b';

    // Pre-fix, these two calls would both ask git for branch 'pending': the
    // first creates a literal 'pending' branch, the second fails with
    // fatal: 'pending' is already used by worktree.
    const wtA = await ws.ensureWorktree(PROJECT, SESSION_A, remote, 'main', 'pending', null);
    const wtB = await ws.ensureWorktree(PROJECT, SESSION_B, remote, 'main', 'pending', null);

    expect(git(['branch', '--show-current'], wtA)).toBe('digby/session-583e3bf9');
    expect(git(['branch', '--show-current'], wtB)).toBe('digby/session-dad1a5c4');
    expect(git(['branch', '--show-current'], wtA)).not.toBe(git(['branch', '--show-current'], wtB));
    expect(wtA).not.toBe(wtB);

    // No literal 'pending' branch was ever created in the project mirror.
    const mirror = ws.repoMirrorPath(PROJECT);
    expect(tryGit(['branch', '--list', 'pending'], mirror) ?? '').toBe('');
  }, 60_000);

  test('reattachWorktree resolves past a legacy literal pending branch already checked out by another worktree', async () => {
    const mirror = ws.repoMirrorPath(PROJECT);
    // Simulate the pre-fix incident residue: a literal branch named 'pending'
    // checked out in a worktree (this is what made session 2 explode).
    const baseRef = tryGit(['rev-parse', '--verify', 'main'], mirror) ? 'main' : 'origin/main';
    const legacyWt = path.join(ROOT, 'legacy-pending-worktree');
    git(['worktree', 'add', '-b', 'pending', legacyWt, baseRef], mirror);
    expect(git(['branch', '--show-current'], legacyWt)).toBe('pending');

    // Fresh session whose state still carries the placeholder: reattach MUST
    // resolve to its own digby/session-<id8> branch, not run
    // `git worktree add <wt> pending` (which git refuses: already checked out).
    const SESSION_C = 'cccccccc-1111-2222-3333-444444444444';
    const wt = await ws.reattachWorktree(PROJECT, SESSION_C, remote, 'main', 'pending', null, null);
    expect(git(['branch', '--show-current'], wt)).toBe('digby/session-cccccccc');
    expect(wt).not.toBe(legacyWt);

    // Duplicate placeholder on a SECOND fresh session also succeeds with its own branch.
    const SESSION_D = 'dddddddd-1111-2222-3333-444444444444';
    const wt2 = await ws.reattachWorktree(PROJECT, SESSION_D, remote, 'main', 'pending', null, null);
    expect(git(['branch', '--show-current'], wt2)).toBe('digby/session-dddddddd');
    expect(wt2).not.toBe(wt);
  }, 60_000);
});
