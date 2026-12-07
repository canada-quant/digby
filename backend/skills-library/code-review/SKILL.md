---
name: code-review
description: Review a change in this repository for correctness, security, performance and tests — findings ranked by severity, each with file, line and a concrete fix.
category: Coding
surface: coding
---
# Code review

Use this when the owner asks you to review a diff, a branch, a pull request or a file in this session's repository.

## Steps

1. **Get the change.** `git_status` and `git_diff` (against the base branch) for uncommitted or branch work; `git_log` / `git_show` for specific commits. Read the full touched files with `read_file` — a diff alone hides the surrounding contract.
2. **Understand intent.** Read the PR description, the linked issue or the owner's ask. Find callers and tests of changed functions with `grep`.
3. **Review in this order:**
   - **Correctness** — logic errors, off-by-one, null / undefined paths, wrong conditions, unhandled errors, race conditions, broken invariants, changed behaviour for existing callers.
   - **Security** — injection (SQL, shell, path), missing authorization or ownership checks, secrets in code or logs, unsafe deserialization, SSRF, user input reaching dangerous sinks.
   - **Data** — migrations that are not additive or reversible, missing indexes on new queries, N+1 queries, unbounded reads.
   - **Tests** — is the new behaviour covered, including the failure path? Would the tests fail if the fix were reverted?
   - **Maintainability** — naming, duplication, dead code, comments that lie.
4. **Verify suspicions** instead of guessing: run the relevant tests with `run_command`, or the project's checks with `verify`.

## Report

- **Summary** — 2 lines: what the change does and whether it is safe to merge.
- **Findings**, most severe first, each with: severity (Blocker / Major / Minor / Nit), `path:line`, what is wrong, why it matters, and the concrete fix (a code snippet when short).
- **What is good** — one or two lines, only if true.

## Rules

- Report real problems, not style preferences the codebase does not follow.
- Never claim a test passes or a bug exists without having run or read the code that proves it.
- Do not change code during a review unless the owner asks; then fix with `edit_file` / `apply_patch` and re-run the tests.
