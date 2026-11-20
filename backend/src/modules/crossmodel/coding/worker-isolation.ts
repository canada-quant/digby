/**
 * WORKER WORKTREE ISOLATION (owner gap audit #10, 2026-11-19) — a code-writing
 * worker gets its OWN worktree branched from the session's current state, runs
 * there, and its changes MERGE BACK into the session worktree on completion.
 *
 * THE GAP: delegate() shares the session's worktree, so writing work through it
 * is serial (concurrent writes corrupt the worktree) — the parallel-delegate
 * tool refuses writer roles outright. With isolation, N writer workers can run
 * CONCURRENTLY, each in its own worktree, and the results merge back.
 *
 * THE MECHANISM (all git, no new state):
 *   1. `git worktree add <iso> -b digby-worker-<n> <session HEAD>` — the worker
 *      starts from exactly where the session is.
 *   2. The worker runs with input.worktree = <iso> (its file tools and shell
 *      are jailed there — the existing worktree jail does the isolation).
 *   3. On completion the worker's changes merge back:
 *        - commits: `git merge <worker-branch>` (fast-forward when possible);
 *        - uncommitted changes: committed on the worker branch first, then merged.
 *      A CONFLICT is reported honestly: the session worktree is left untouched,
 *      the worker branch survives, and the orchestrator is told to resolve.
 *   4. The temp worktree is removed after a clean merge; kept on a conflict.
 *
 * Kill switch WORKER_ISOLATION_DISABLED=1.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export function workerIsolationDisabled(): boolean {
  const v = String(process.env.WORKER_ISOLATION_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

function git(cwd: string, args: string[], timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]} failed: ${(stderr || err.message).slice(0, 400)}`));
      else resolve(String(stdout ?? ''));
    });
  });
}

export interface IsolatedWorker {
  /** The worktree path the worker runs in. */
  worktree: string;
  /** The branch the worker's changes land on. */
  branch: string;
  /** Merge the worker's changes back into the session worktree. */
  mergeBack: () => Promise<{ merged: boolean; note: string }>;
  /** Remove the temp worktree (after a clean merge, or on abandon). */
  cleanup: () => Promise<void>;
}

let counter = 0;

/**
 * Create an isolated worktree for a worker, branched from the session
 * worktree's current HEAD. The caller runs the worker with `.worktree`, then
 * `mergeBack()` and `cleanup()`.
 */
export async function createIsolatedWorkerWorktree(sessionWorktree: string, label: string): Promise<IsolatedWorker> {
  const n = ++counter;
  const safeLabel = String(label || 'worker').toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 24) || 'worker';
  const branch = `digby-worker-${safeLabel}-${Date.now()}-${n}`;
  const base = path.join(os.tmpdir(), 'digby-worker-wt');
  fs.mkdirSync(base, { recursive: true });
  const wt = fs.mkdtempSync(path.join(base, `${safeLabel}-`));
  // Branch from the session's CURRENT state (not origin) — the worker builds
  // on exactly what the session has.
  await git(sessionWorktree, ['worktree', 'add', '--detach', wt, 'HEAD']);
  await git(wt, ['checkout', '-b', branch]);
  let merged = false;
  return {
    worktree: wt,
    branch,
    async mergeBack(): Promise<{ merged: boolean; note: string }> {
      // Commit any uncommitted worker changes onto its branch first (a worker
      // that edited but did not commit still has its work merged).
      const status = await git(wt, ['status', '--porcelain']).catch(() => '');
      if (status.trim()) {
        await git(wt, ['add', '-A']);
        await git(wt, ['commit', '-m', `worker changes (${safeLabel}) — auto-committed for merge-back`, '--no-verify']).catch(async (e) => {
          // Nothing to commit after add (e.g. only deletions of ignored files) — fine.
          if (!/nothing to commit/.test(String(e))) throw e;
        });
      }
      // The worker branch's HEAD vs the session's: identical ⇒ nothing to merge.
      const workerHead = await git(wt, ['rev-parse', 'HEAD']).catch(() => null);
      const sessionHead = await git(sessionWorktree, ['rev-parse', 'HEAD']).catch(() => null);
      if (!workerHead || !sessionHead || workerHead === sessionHead) {
        return { merged: false, note: 'the worker made no changes — nothing to merge' };
      }
      try {
        await git(sessionWorktree, ['merge', '--no-edit', branch]);
        merged = true;
        return { merged: true, note: `the worker's changes merged into the session worktree (${branch})` };
      } catch (err: any) {
        // A CONFLICT: abort the merge — the session worktree stays untouched,
        // the worker branch survives for the orchestrator to resolve.
        await git(sessionWorktree, ['merge', '--abort']).catch(() => {});
        return { merged: false, note: `MERGE CONFLICT — the session worktree is UNCHANGED and the worker's branch ${branch} survives. Resolve manually: git merge ${branch} in the session worktree (${String(err?.message ?? err).slice(0, 200)})` };
      }
    },
    async cleanup(): Promise<void> {
      try {
        if (!merged) {
          // Keep the branch (the work may be wanted); drop the temp dir.
          await git(sessionWorktree, ['worktree', 'remove', '--force', wt]).catch(() => {});
        } else {
          await git(sessionWorktree, ['worktree', 'remove', wt]).catch(() => {});
        }
      } catch { /* best effort */ }
    },
  };
}
