/**
 * Ticket da34be57 — the read-only allowlist struck two pure reads:
 *   - `printf "--- TASK DIFF IS DOCS-ONLY ---"` (a section divider; an earlier fix handled `echo`, not `printf`);
 *   - `git hash-object <file>` without `-w` (prints the object name, writes nothing).
 *
 * DETECTOR-RECALL REPLAY (the doctrine for a detector change): the prior true
 * positives of these two programs — `printf -v VAR …` (assigns a shell variable),
 * `git hash-object -w` / `--literally`, and an unknown option on either — still refuse.
 */
import { classifyReadOnlyCommand } from './run-command-readonly-allow';

const readOnly = (command: string) => classifyReadOnlyCommand(command);
const refused = (command: string) => {
  const verdict = readOnly(command);
  expect(verdict.ok).toBe(false);
  if (verdict.ok) throw new Error('unreachable');
  return verdict;
};

describe('ticket da34be57 — printf divider operands are a pure stdout write', () => {
  it.each([
    'printf "--- TASK DIFF IS DOCS-ONLY ---"',
    "printf '--- %s ---' done",
    'printf "----\\n"',
    'printf -- "--- x ---"',
    'printf "%s\\n" a b c',
    'printf -- "%s" --help',
  ])('read-only: %s', (command) => {
    expect(readOnly(command)).toEqual({ ok: true });
  });

  it('reads no option after the format string (stopAtNonOption): a later word is text', () => {
    expect(readOnly("printf '%s' --version")).toEqual({ ok: true });
    expect(readOnly("printf '%s' -v")).toEqual({ ok: true });
  });
});

describe('ticket da34be57 — git hash-object with --no-filters is a read', () => {
  it.each([
    'git hash-object --no-filters package.json',
    'git hash-object --no-filters -t blob src/a.ts',
    'git hash-object --no-filters --path=src/a.ts src/a.ts',
    'git hash-object --no-filters --stdin',
    'git hash-object --no-filters --stdin-paths',
    'git -C backend hash-object --no-filters package.json',
  ])('read-only: %s', (command) => {
    expect(readOnly(command)).toEqual({ ok: true });
  });

  // Review finding: without --no-filters git runs the clean filter configured for the path (git-lfs or a
  // custom one) — a program, and a stateful filter writes under .git/. Those forms stay refused.
  it.each([
    'git hash-object package.json',
    'git hash-object -t blob src/a.ts',
    'git hash-object --path=assets/model.bin --stdin',
    'git hash-object --stdin',
    'git hash-object --stdin-paths',
    'git -C backend hash-object package.json',
    "printf 'x' | git hash-object --stdin",
  ])('refused (a clean filter may run): %s', (command) => {
    const verdict = refused(command);
    expect(verdict.reason).toBe('git');
    expect(verdict.detail).toContain('--no-filters');
  });
});

describe('DETECTOR-RECALL REPLAY — the prior true positives of printf and git hash-object still refuse', () => {
  it.each([
    ['printf -v OUT "%s" x', 'flag'],
    ['printf -vOUT "%s" x', 'flag'],
    ['printf "%s" "$(git push origin HEAD)"', 'shell_expansion'],
    ['printf "%s" a > out.txt', 'redirection'],
    ['git hash-object -w package.json', 'git'],
    ['git hash-object -wt package.json', 'git'], // a cluster reads left to right: -w comes first here (unlike -tw, which is -t w)
    ['git hash-object --literally package.json', 'git'],
    ['git hash-object --stdin-w package.json', 'git'],
    ['git hash-object -t', 'git'],
  ])('refused: %s', (command, reason) => {
    const verdict = refused(command);
    expect(verdict.reason).toBe(reason);
  });

  it('names the refusing word for the two write flags', () => {
    expect(refused('git hash-object -w package.json').detail).toContain('-w');
    expect(refused('git hash-object --literally package.json').detail).toContain('--literally');
    expect(refused('printf -v OUT "%s" x').detail).toContain('"-v"');
  });
});
