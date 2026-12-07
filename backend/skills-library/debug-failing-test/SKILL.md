---
name: debug-failing-test
description: Debug a failing test or build systematically — reproduce, read the real error, isolate the cause, fix the code (not the test), and prove it with a re-run.
category: Coding
surface: coding
---
# Debug a failing test

Use this when a test, a build, CI or a command fails in this session's repository.

## Steps

1. **Reproduce first.** Run the narrowest command that fails with `run_command` (one test file or one test name, not the whole suite). Copy the exact error and stack trace. If it does not fail locally, compare the environment with CI: versions, env vars, test order, time zone, network.
2. **Read the error literally.** The first real error line and the first stack frame in this repository's code usually point at the cause; later errors are often consequences.
3. **Read the code under test and the test** (`read_file`), and what changed recently: `git_log` and `git_diff` on the involved files.
4. **Form one hypothesis at a time** and test it with the cheapest experiment: a focused assertion, a log line, a smaller input. Write down what each experiment ruled out.
5. **Fix the cause in the code**, with `edit_file` or `apply_patch`. Change the test only when the test itself is wrong (a wrong expectation, a flaky timing, a missing fixture) — and say why.
6. **Prove it:** re-run the failing test, then the related tests, then the project's checks with `verify`. Remove temporary logging.
7. **Report:** root cause in one or two sentences, the fix, the evidence (the passing command and its output), and anything else the cause might affect.

## Common causes worth checking

- Shared state between tests (order-dependent), unmocked time or randomness, time zones and DST.
- Async code not awaited; unhandled promise rejections.
- Stale build output, generated code or snapshots; a dependency version change.
- Environment differences: missing env var, path case-sensitivity, line endings.

## Rules

- Never skip, delete or loosen a test just to get green.
- Never claim it passes without a run that shows it passing.
