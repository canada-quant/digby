---
name: pr-description
description: Write a pull request title and description from the actual diff — what changed and why, how it was tested, risks and rollout — then open it.
category: Coding
surface: coding
---
# Pull request description

Use this when the owner asks you to open a PR, or to write or improve a PR description, in this session's repository.

## Steps

1. **Read what actually changed**: `git_log` for the commits on the branch and `git_diff` against the base. Never describe changes from memory of the plan — describe the diff.
2. **Collect the evidence**: which tests and checks ran and passed (re-run `verify` if nothing ran since the last change), the issue or ticket it addresses.
3. **Title**: imperative, specific, under ~70 characters, with the repo's prefix convention if it has one ("fix(auth): refresh token rotates on reuse").
4. **Description** (Markdown):

```
## What
One paragraph: the change and its user-visible effect.

## Why
The problem or the request, with a link to the issue.

## How
The approach, and alternatives considered if non-obvious. Key files.

## Testing
Commands run and their results; manual checks; screenshots for UI.

## Risk and rollout
What could break, migrations, flags or switches, how to roll back.
```

5. **Keep it honest**: list known gaps and follow-ups instead of hiding them. Mention any change in behaviour existing users will notice.
6. **Open it** with `open_pull_request` (`title`, `body`) when the owner asked you to; otherwise give the text for them to paste. Report the PR link as returned.

## Quality bar

- A reviewer understands the change without opening the diff.
- Every "tested" claim matches a command that actually ran in this session.
