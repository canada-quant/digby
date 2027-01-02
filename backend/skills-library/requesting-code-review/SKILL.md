---
name: requesting-code-review
description: "Pre-commit review: security scan, quality gates, auto-fix."
category: Coding
surface: coding
---
# Pre-commit code review

Use this before committing or pushing a non-trivial change in the workspace
repository: review your own diff from a fresh, skeptical angle, scan for
security problems, confirm the baseline tests, then hand the diff to an
independent reviewer.

**Core principle:** no agent should be the only reviewer of its own work.
Fresh context finds what the author misses.

## When to use

- After implementing a feature or bug fix, before `git_commit` or `git_push`.
- When the owner says "commit", "push", "ship", "done", "verify", or "review
  before merge".
- After a task that touched two or more files in a git repository.

Skip it for documentation-only or pure configuration edits, or when the owner
explicitly says to skip verification.

## Step 1 — Get the diff

Use `git_status` to see the working tree, then `git_diff` for the uncommitted
change (working tree and staged), optionally scoped to one path. Use `git_log`
and `git_show` for "the last commit" or "this branch" scopes. If the diff is
empty, say so and stop — there is nothing to verify.

## Step 2 — Static security scan

Search the added lines with `grep` for common hazards before reading on:

- hardcoded secrets, tokens, API keys or passwords;
- shell or command injection built from untrusted input;
- dangerous dynamic evaluation (`eval`, `exec` on user data);
- unsafe deserialization of untrusted bytes;
- SQL built by string formatting instead of parameterised statements;
- path handling that could escape the intended directory.

Flag every hit in the review output with file and line, even if you believe it
is intentional.

## Step 3 — Baseline tests and lint

Detect the repo's own commands from its manifest or docs, then run them with
`run_command`: the test suite, the linter and the type checker (only if the
project has them). When the repo has a verify configuration, `verify` runs the
chain in one call. Compare against the baseline: a failure that existed before
your change is noted, not hidden, and a failure you introduced blocks the
commit.

## Step 4 — Self-review checklist

Read the diff line by line and confirm:

- no hardcoded secrets, keys or credentials;
- input validation on user-provided data;
- parameterised queries, not string-built SQL;
- file operations validate paths (no traversal);
- external calls handle errors;
- no leftover debug output or commented-out code;
- new code has tests where the repo has a test suite;
- public contracts (exports, routes, schemas) stay compatible or are called out.

## Step 5 — Independent reviewer

Delegate the diff to a fresh reviewer with `delegate` using the reviewer role —
give it the diff, the repo context and the acceptance criteria, and ask for
structured findings: correctness issues, security concerns and logic errors,
each with file, line and a concrete fix. Never ask it to edit files; it reports
only. If the delegation tool is unavailable on this run, say so in the review
output and rely on the checklist.

Treat the reviewer's verdict as strict: any security finding or logic error
means the change is not passed.

## Step 6 — Evaluate

- All clear: continue to Step 8.
- Any failure: report exactly what failed and where, then run the fix loop.

## Step 7 — Fix loop

Fix the reported issues yourself (`apply_patch`, `edit_file`), re-run the
affected tests and the verify chain, then ask the reviewer to re-check. Allow
at most two fix-and-recheck cycles; after that, stop and escalate to the owner
with the remaining issues and your recommendation.

## Step 8 — Commit

Commit with `git_commit` and a clear message (what changed and why). Push,
open the pull request or check CI only when the task asks for it, using
`git_push`, `open_pull_request` and `check_ci`.

## Pitfalls

- **Empty diff** — check `git_status`; tell the owner there is nothing to verify.
- **Not a git repository** — skip the diff steps and say so.
- **Large diff** — split the review by file; review each part separately.
- **Reviewer returns unusable text** — retry once with a stricter request, then
  treat it as a failed review.
- **False positives** — if a finding targets something intentionally done, note
  why in your response instead of silently ignoring it.
- **No test framework** — say so; the checklist and independent review still run.


---
*Attribution:* Adapted from NousResearch/hermes-agent skills/software-development/requesting-code-review/SKILL.md @ d4e38ee1 (MIT). See `THIRD_PARTY_NOTICES.md` in this library.
