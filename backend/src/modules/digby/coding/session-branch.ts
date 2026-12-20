/**
 * Session branch naming + placeholder normalization (ticket 43ef7d53).
 *
 * `createCodingChat` used to persist the placeholder `'pending'` as the session
 * branch and relied on a follow-up `updateSessionState` write to replace it
 * with the real `digby/session-<short>` branch. A spawn interrupted between
 * the two writes (or any code path that skipped the follow-up) left a session
 * row whose branch was literally `pending`; provisioning then ran
 * `git worktree add <wt> pending` — the first session checked out a literal
 * branch named `pending` in the project mirror, and every later session in
 * that project died with `fatal: 'pending' is already used by worktree`.
 *
 * This module is the ONE place that decides what branch a session's worktree
 * may use: real branches pass through untouched, and the placeholder (or an
 * empty value) resolves to the deterministic per-session branch. Provisioning
 * paths normalize through resolveSessionBranch before any ref reaches git;
 * creation paths write sessionBranchName(id) directly.
 */

/** The placeholder persisted at chat-creation time before the real branch existed. */
export const PLACEHOLDER_SESSION_BRANCH = 'pending';

/** A short, filesystem/branch-safe session slug for branch names. */
export function sessionBranchName(sessionId: string): string {
  return `digby/session-${sessionId.slice(0, 8)}`;
}

/** True when `branch` is empty or the creation-time placeholder `'pending'`. */
export function isPlaceholderSessionBranch(branch: unknown): boolean {
  const b = typeof branch === 'string' ? branch.trim() : '';
  return !b || b.toLowerCase() === PLACEHOLDER_SESSION_BRANCH;
}

/**
 * The branch a session's worktree must actually use: the persisted branch when
 * it is a real ref, else `digby/session-<sessionId.slice(0,8)>`. Never returns
 * the placeholder.
 */
export function resolveSessionBranch(sessionId: string, branch: unknown): string {
  if (isPlaceholderSessionBranch(branch)) return sessionBranchName(sessionId);
  return String(branch).trim();
}
