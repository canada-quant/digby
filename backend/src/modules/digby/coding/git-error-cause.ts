/**
 * Git error shaping for the coding-workspace provisioning path.
 *
 * LIVES IN A LEAF MODULE ON PURPOSE (ticket 42d94f76 review): ten platform
 * suites do a PARTIAL `jest.mock('../coding/workspace.service', …)` listing
 * only the exports they need. A helper consumed on the provisioning FAILURE
 * path that lived in workspace.service.ts was therefore `undefined` in those
 * mocks, and an ordinary failing-provisioning assertion became a
 * `TypeError: leadWithGitCause is not a function` suite crash. A leaf module
 * with no imports of its own cannot be caught by a partial mock of a bigger
 * one.
 */

/**
 * Put git's CAUSE line first (ticket 42d94f76 part b). execFile builds
 * `err.message` as `Command failed: <argv>\n<progress chatter>\n<fatal: …>` —
 * the diagnosis is the LAST line. Downstream surfaces slice the FRONT
 * (platform.service keeps 440 chars), so a long `Preparing worktree (new
 * branch '…')` line pushed the real cause off the end: the first failure of
 * this incident reached the transcript as "Preparing worktree (new br…" and
 * cost an operator an extra retry. Reorder so every `fatal:`/`error:` line
 * leads, keeping the original text (and any progress lines) after it.
 * Idempotent; returns the input unchanged when there is nothing to reorder.
 */
export function leadWithGitCause(message: string): string {
  const text = String(message ?? '');
  if (!text) return text;
  const lines = text.split('\n');
  const cause = lines.filter(l => /^\s*(fatal|error):/i.test(l));
  if (!cause.length) return text;
  const rest = lines.filter(l => !cause.includes(l) && l.trim());
  return [...cause, ...rest].join('\n');
}
