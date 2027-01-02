---
name: systematic-debugging
description: "4-phase root cause debugging: understand bugs before fixing."
category: Coding
surface: coding
---
# Systematic debugging

Random fixes waste time and create new bugs; quick patches mask the underlying
cause. **Core principle:** find the root cause before attempting any fix.
Violating the letter of this process is violating its spirit.

## When to use

Any technical problem: a failing test or build, a bug in production, unexpected
behaviour, a performance regression, an integration failure. Use it especially
under time pressure, when the issue looks simple, after a fix that did not
work, or when you do not fully understand the system.

## The feedback loop rule

The feedback loop is the debugging work. Before building a theory from the
code, create or find a **tight** command that goes red on the exact symptom and
green once the bug is fixed. A tight loop is fast, deterministic,
agent-runnable and specific enough to catch this bug — not merely "does not
crash". When a clean reproduction is hard, spend effort building the loop;
guessing without a red-capable loop is the failure mode this skill prevents.

## Phase 1 — Root cause investigation

Do all of this before editing anything.

1. **Read the errors literally.** `read_file` the failing code and the whole
   stack trace; use `grep` to find the exact error string. Note paths,
   line numbers and codes.
2. **Build a tight loop.** In order of preference: a failing focused test at
   the seam that reaches the bug; an HTTP request or `run_command` call against a
   running dev server; a CLI invocation with fixture input; a headless browser
   check; replaying a captured payload, event log, queue message or webhook
   body; a throwaway harness that boots the smallest useful slice; a fuzz or
   stress loop for intermittent wrong output; a bisection harness; a
   differential comparison of old versus new or of two configurations. Run the
   loop at least once and confirm it fails for the right reason.
3. **Tighten the loop.** Cache setup, narrow scope, assert the exact symptom,
   pin time and randomness, isolate the filesystem. For a flaky bug raise the
   reproduction rate (repeat the trigger, add load, narrow timing windows)
   until the failure is observable.
4. **Check recent changes.** `git_log` and `git_diff` for what changed; use
   `git_show` on a suspicious commit.
5. **Instrument component boundaries.** In a multi-component system, add
   logging at each boundary (what enters, what exits, config propagation), run
   once, and let the evidence identify the failing component.
6. **Trace the data.** Follow a bad value upstream with `grep` until
   you find where it originates; fix the source, not the symptom.

**Stop:** do not enter Phase 2 until you can state why the bug happens.

## Phase 2 — Pattern analysis

1. **Minimise the reproduction.** Once the loop is red, cut inputs, callers and
   configuration one at a time, re-running the loop after each cut. Stop when
   removing any remaining element makes the loop green — that minimal
   reproduction is usually the cleanest regression test.
2. **Find working examples.** Search this repository with `grep` and
   `glob` for similar working code; read it completely before reusing a
   pattern.
3. **List every difference** between the working and broken cases, however
   small.

## Phase 3 — Hypothesis and fix

1. State one hypothesis and the observation that would falsify it; test it
   with the cheapest experiment and record what it ruled out.
2. Change one thing at a time.
3. Fix the root cause with `edit_file` or `apply_patch`, keeping the change
   minimal.
4. If the loop's result does not change, discard the attempted fix and test
   the next hypothesis. After three failed hypotheses, stop and re-examine the
   Phase 1 assumptions instead of stacking more changes.

## Phase 4 — Verify

1. Re-run the tight loop until it is green.
2. Run the related tests, then the project's check chain with `verify`.
3. Add a regression test that fails without the fix (see the
   test-driven-development skill).
4. Confirm the original symptom — not just a nearby assertion — is gone, and
   check the other callers of what you changed.
5. Report the root cause in one or two sentences, the fix, and the evidence
   (the command and its output).

## Pitfalls

- Applying a fix before you can reproduce the bug.
- Treating the last line of a stack trace as the cause without reading the
  frames above it.
- Changing several things at once and losing track of which one worked.
- Swallowing an error with a broad catch or a retry instead of finding its
  source.


---
*Attribution:* Adapted from NousResearch/hermes-agent skills/software-development/systematic-debugging/SKILL.md @ d4e38ee1 (MIT). See `THIRD_PARTY_NOTICES.md` in this library.
