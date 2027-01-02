---
name: simplify-code
description: "Parallel 4-agent cleanup of recent code changes."
category: Coding
surface: coding
---
# Simplify code — parallel review and cleanup

Use this when the owner asks to simplify or clean up recent changes in the
workspace repository. It is a cleanup pass, not a bug hunt: improve the quality
of the code that changed, without changing what it does.

**Core principle:** four narrow reviewers beat one broad reviewer — each one
looks for a different class of waste, and their findings are merged before
anything is edited.

## When to use

- "simplify" / "simplify my changes" / "clean up my changes".
- "review my recent changes" in the sense of tidying them.
- Narrowing words from the owner: "focus on efficiency" runs only that
  reviewer; "just report" runs the reviewers and applies nothing; "the last
  commit" or "staged" narrows the scope.

## Phase 1 — Identify the changes

Use `git_status` and `git_diff` (uncommitted changes). Scoped variants:
`git_diff` with a path, `git_show` for one commit, `git_log` to locate the
branch point and recent commits. If nothing changed, say so and stop.

## Phase 2 — Launch four reviewers in parallel

Call `delegate_parallel` with four reviewer-role tasks, each given the WHOLE
diff (splitting a diff across reviewers loses cross-file findings) and the same
instruction: search the codebase for evidence (do not reason from the diff
alone), apply Chesterton's Fence before proposing any removal, skip style-only
nits, and report structured findings with concrete cost and a confidence level.

1. **Code reuse** — does the change duplicate an existing helper, utility or
   pattern the repo already has? Name the existing symbol and where it lives.
2. **Code quality** — unnecessary complexity, deep nesting, poor names,
   redundant state, dead code, or error handling that silently swallows bugs.
3. **Efficiency** — repeated work, needless allocations or queries, blocking
   calls on hot paths, missing bounds.
4. **Altitude** — is this the right layer and abstraction? Small local patches
   stacked on a wrong shape, or a fix that belongs in one place instead of
   five.

If parallel delegation is unavailable on this run, run the same four passes
yourself one after another and say so in the summary.

## Phase 3 — Aggregate and apply

1. **Merge** the findings into one list and dedupe where reviewers overlap.
2. **Discard false positives** — you have the most context; say why if asked.
3. **Resolve conflicts** — when reviewers disagree, prefer the change that
   preserves behaviour and follows the repo's existing conventions.
4. **Apply in risk-tier order** — lowest-risk edits first (`apply_patch` for
   targeted rewrites, `edit_file` for surgical changes), re-reading the region
   before editing.
5. **Verify** after each tier with `verify`, or the repo's targeted tests via
   `run_command`; undo anything that breaks the build.
6. **Summarize** what changed as a short grouped list and note what was
   intentionally left alone.

## Pitfalls

- Do not fan out wider than four reviewers — cost without coverage.
- Give each reviewer the whole diff; never split hunks across reviewers.
- A reuse finding without a pointer to the existing code is a guess — drop it.
- This is cleanup, not a rewrite. Do not expand scope because a reviewer
  imagined a better design.
- Do not drift into bug hunting; if a reviewer finds a genuine bug, report it
  to the owner instead of folding it into the cleanup pass.
- Respect repo conventions (check `AGENTS.md`, `CLAUDE.md` or equivalent) and
  public contracts before renaming or removing exports.
- Do not remove error handling that looks redundant: an empty catch or ignored
  result may be deliberate.
- Not every special case is a band-aid — compatibility shims and staged
  migrations stay.


---
*Attribution:* Adapted from NousResearch/hermes-agent skills/software-development/simplify-code/SKILL.md @ d4e38ee1 (MIT). See `THIRD_PARTY_NOTICES.md` in this library.
