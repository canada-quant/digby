---
name: safe-refactor
description: Refactor code without changing behaviour — tests as a safety net first, small verified steps, every caller updated, and a clean diff.
category: Coding
surface: coding
---
# Safe refactor

Use this when the owner asks to clean up, restructure, rename, extract, split or simplify code in this session's repository.

## Steps

1. **State the goal and the invariant**: what gets better (readability, duplication, a module boundary) and what must NOT change (public behaviour, API shapes, output formats, performance).
2. **Get a safety net.** Run the existing tests for the area with `run_command`. If the code you will touch is not covered, write characterization tests first (write-tests skill) that pin today's behaviour, including odd cases.
3. **Find every use** before changing a name or signature: `grep` for the symbol (including string references, dynamic imports, config files and docs), and `ast_search` where a structural match is safer than text.
4. **Plan small steps** with `update_plan`: each step leaves the code compiling and the tests green (rename → move → extract → simplify, one at a time).
5. **Make each step** with `edit_file`, `apply_patch` (several files at once) or `ast_rewrite` for a mechanical, structural change; then run the tests. If a step breaks something, undo that step rather than patching forward.
6. **Finish with the full checks** (`verify`), review your own `git_diff` for accidental behaviour changes, and remove dead code you made obsolete.
7. **Report**: what changed structurally, the evidence that behaviour did not (tests run, before/after), and anything you noticed but deliberately left alone.

## Rules

- Never mix a refactor with a behaviour change in the same step; if you find a bug, note it and fix it separately.
- Keep public interfaces stable unless the owner asked to change them; if you must, update every caller in the same change.
- Commit in logical steps (`git_commit`) when the owner wants a reviewable history.
