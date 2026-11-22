/**
 * WORKER WORKTREE ISOLATION (owner gap audit #10, 2026-11-19) — a code-writing
 * worker gets its OWN worktree branched from the session worktree's HEAD (its
 * COMMITTED state), runs there, and its changes MERGE BACK into the session
 * worktree on completion.
 *
 * THE GAP: delegate() shares the session's worktree, so writing work through it
 * is serial (concurrent writes corrupt the worktree) — the parallel-delegate
 * tool refuses writer roles outright. With isolation, N writer workers can run
 * CONCURRENTLY, each in its own worktree, and the results merge back.
 *
 * THE MECHANISM (all git, no new state):
 *   1. `git worktree add <iso> -b digby-worker-<n> <session HEAD>` — the worker
 *      starts from the session's last commit. The session's UNCOMMITTED edits,
 *      untracked files and dependencies (node_modules, .env) are NOT visible
 *      to the worker — by design: they cannot corrupt the merge, and they
 *      cannot leak into it either. Commit before delegating work that builds
 *      on uncommitted changes.
 *   2. The worker runs with input.worktree = <iso> (its file tools and shell
 *      are jailed there — the existing worktree jail does the isolation).
 *   3. On completion the worker's changes merge back (merge-backs are
 *      SERIALIZED per process — concurrent workers cannot race the session
 *      worktree's index):
 *        - commits: `git merge <worker-branch>` (fast-forward when possible);
 *        - uncommitted changes: committed on the worker branch first (with an
 *          inline identity, so a repo without a configured git identity never
 *          loses the worker's work), then merged.
 *      A CONFLICT is reported honestly: the session worktree is left untouched,
 *      the worker branch survives, and the orchestrator is told to resolve.
 *   4. The temp worktree is removed after a clean merge; on a conflict (or a
 *      failed merge-back) it is KEPT if it still holds uncommitted work —
 *      cleanup never destroys uncommitted changes.
 *
 * Kill switch WORKER_ISOLATION_DISABLED=1: isolation OFF (the caller refuses
 * the delegation fail-closed rather than silently sharing the worktree).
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
  /**
   * Remove the temp worktree (after a clean merge, or on abandon). NEVER
   * destroys a worktree that still holds uncommitted changes — returns a note
   * saying where they can be recovered instead ('' when fully removed).
   */
  cleanup: () => Promise<string>;
}

let counter = 0;

/**
 * Merge-backs are SERIALIZED per process: two isolated workers finishing at
 * once would otherwise race the SESSION worktree's index (index.lock), with
 * one merge failing and being misreported as a conflict. Every mergeBack()
 * runs through this chain, so the second merge simply lands on top of the
 * first.
 */
let mergeBackChain: Promise<unknown> = Promise.resolve();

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
  // Branch from the session worktree's HEAD (not origin) — the worker builds
  // on the session's COMMITTED state; uncommitted/untracked session files do
  // not propagate (by design — see the module doc).
  await git(sessionWorktree, ['worktree', 'add', '--detach', wt, 'HEAD']);
  await git(wt, ['checkout', '-b', branch]);
  return {
    worktree: wt,
    branch,
    async mergeBack(): Promise<{ merged: boolean; note: string }> {
      const run = async (): Promise<{ merged: boolean; note: string }> => {
        // Commit any uncommitted worker changes onto its branch first (a worker
        // that edited but did not commit still has its work merged). Inline
        // identity: a repo without a configured git identity must not LOSE the
        // worker's work to a failed auto-commit.
        const status = await git(wt, ['status', '--porcelain']).catch(() => '');
        if (status.trim()) {
          await git(wt, ['add', '-A']);
          await git(wt, ['-c', 'user.email=digby-worker@localhost', '-c', 'user.name=Digby isolated worker', 'commit', '-m', `worker changes (${safeLabel}) — auto-committed for merge-back`, '--no-verify']).catch(async (e) => {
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
          return { merged: true, note: `the worker's changes merged into the session worktree (${branch})` };
        } catch (err: any) {
          // A CONFLICT: abort the merge — the session worktree stays untouched,
          // the worker branch survives for the orchestrator to resolve.
          await git(sessionWorktree, ['merge', '--abort']).catch(() => {});
          return { merged: false, note: `MERGE CONFLICT — the session worktree is UNCHANGED and the worker's branch ${branch} survives. Resolve manually: git merge ${branch} in the session worktree (${String(err?.message ?? err).slice(0, 200)})` };
        }
      };
      // Serialized (see mergeBackChain): concurrent workers cannot race the
      // session worktree's index; the second merge lands on top of the first.
      const result = mergeBackChain.then(run, run);
      mergeBackChain = result.catch(() => { /* the chain never breaks on a failed merge */ });
      return result;
    },
    async cleanup(): Promise<string> {
      // LOST-WRITE GUARD: never destroy a worktree that still holds uncommitted
      // changes (a failed or conflicted merge-back leaves them there) — keep it
      // and say where to recover them. The worker BRANCH always survives a
      // worktree removal regardless (branches live in the shared object store).
      const dirty = await git(wt, ['status', '--porcelain']).then((s: string) => s.trim().length > 0, () => true);
      if (dirty) {
        return `note: the temp worktree was KEPT — it still has uncommitted changes; recover them at ${wt} (the branch ${branch} survives)`;
      }
      const removed = await git(sessionWorktree, ['worktree', 'remove', wt]).then(() => true, () => false);
      return removed ? '' : `note: the temp worktree could not be removed automatically; it is left at ${wt} (the branch ${branch} survives)`;
    },
  };
}
