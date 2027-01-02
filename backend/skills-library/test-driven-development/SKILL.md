---
name: test-driven-development
description: "TDD: enforce RED-GREEN-REFACTOR, tests before code."
category: Coding
surface: coding
---
# Test-driven development

Use this when implementing a new feature, fixing a bug, refactoring, or changing
behaviour in the workspace repository. Write the failing test first, watch it
fail, make the smallest change that passes it, then clean up while staying
green.

**The iron law:** no production code before a failing test that proves it is
needed. If you did not watch the test fail, you do not know that it tests the
right thing.

## The loop — RED → GREEN → REFACTOR

### RED — write one failing test

1. Read the code under change (`read_file`, `grep`, `glob`) and follow the
   repo's existing test framework, file layout and naming.
2. Write **one** test for **one** behaviour, with a clear name that describes
   the behaviour rather than the implementation.
3. Use real code, not mocks, unless the dependency is truly unavoidable
   (network, clock, filesystem).
4. Run only that test (`run_command` with the repo's test command filtered to
   the file or test name) and watch it fail.

**Verify RED is mandatory.** The failure must be the expected assertion or
missing-feature failure — not a typo, import error or wrong test command. If
the test passes immediately, it is pinning existing behaviour: rewrite it so it
fails for the right reason. If it errors, fix the error and re-run until it
fails correctly.

### GREEN — minimal code to pass

Write the smallest change that makes that test pass — `apply_patch` for a
targeted edit, `edit_file` or `write_file` when a whole file is new. Hardcoding,
copy-paste and skipping edge cases are allowed at this stage; the next test
will force them out. Run the single test, then the package suite via
`run_command` to confirm nothing else broke. If the new test fails, fix the
code — never the test. If other tests fail, fix the regression now.

### REFACTOR — clean up while green

Remove duplication, improve names, extract helpers, simplify expressions. Run
the tests after each small step; if anything fails, undo immediately and take
a smaller step. Do not add behaviour here.

### Repeat

Next behaviour → next failing test. Do not batch several tests before the
first implementation: avoid horizontal slicing (many tests, then one big
implementation). One test, one implementation, one green run at a time.

## Good and bad tests

Good — clear name, one behaviour, observable result:

```python
def test_retries_failed_operations_3_times():
    attempts = 0
    def operation():
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            raise Exception("fail")
        return "success"

    result = retry_operation(operation)

    assert result == "success"
    assert attempts == 3
```

Bad — vague name, many behaviours, asserts on internals:

```python
def test_stuff():
    assert call_internal_helper()["x"] == 1
```

## Why the order matters

Writing the test after the code tests the implementation you already wrote, not
the behaviour that is required: it may pin the wrong thing, miss the cases you
forgot, and you never saw it catch the bug. "I already checked it by hand" is
not a test — a reviewed, re-runnable test is.

## When to ask instead

Before skipping the loop for a throwaway prototype, generated code, or a pure
configuration change, confirm with the owner. Otherwise apply the loop —
including for "small" fixes and "obvious" changes.

## Finish

Run the project verify chain (`verify`), then commit with `git_commit` only
when the tests you watched fail now pass and the rest of the suite is green.
Report the failing-then-passing test by name.


---
*Attribution:* Adapted from NousResearch/hermes-agent skills/software-development/test-driven-development/SKILL.md @ d4e38ee1 (MIT). See `THIRD_PARTY_NOTICES.md` in this library.
