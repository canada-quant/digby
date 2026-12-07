---
name: write-tests
description: Write tests that catch real bugs — follow the repo's framework and style, cover behaviour, edge cases and failure paths, and prove they fail without the fix.
category: Coding
surface: coding
---
# Write tests

Use this when the owner asks for tests, more coverage, or a regression test for a bug.

## Steps

1. **Learn the house style.** Find existing tests near the code (`glob` for `*.test.*` / `*_test.*` / `test_*.py`), read two of them, and use the same framework, helpers, fixtures, naming and file location. Find the test command in the project config (package.json scripts, Makefile, pyproject, `.digby/config.json`).
2. **List behaviours, not lines.** For the unit under test write down: the main cases, boundaries (empty, one, many, maximum), invalid input, error and timeout paths, and permissions / ownership when relevant.
3. **One behaviour per test**, named as a sentence ("refuses a skill whose name has spaces"). Arrange → act → assert, with assertions on outcomes the caller can observe, not on private internals.
4. **Control the world.** Mock only the boundaries (network, clock, randomness, database when unit testing); keep the logic real. No sleeps — use fake timers or explicit waits.
5. **Prove the test bites.** For a regression test, run it against the broken code first (or temporarily revert the fix) and confirm it FAILS for the right reason, then passes with the fix. Use `run_command` with the narrowest test command.
6. **Run the related suite** and the project's checks (`verify`) before you report.
7. **Report** what is covered, what is deliberately not, and the commands with their results.

## Quality bar

- Tests are deterministic: they pass 10 runs in a row.
- A reader understands the expected behaviour from the test names alone.
- No test asserts on snapshots of huge objects when one field is what matters.
