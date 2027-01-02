---
name: codebase-inspection
description: Map an unfamiliar codebase — languages, size, entry points, hot spots and risks — with read-only surveys.
category: Coding
surface: coding
---
# Codebase inspection

Use this when the owner asks to inspect, size or map an unfamiliar repository:
"what languages is this", "how big is it", "where do I start", or "which files
carry the most risk". This is a read-only survey before planning a change — do
not install tools or modify files.

## 1. Confirm scope and method

Confirm the repository path and what the owner wants to know. State the
exclusions you will apply up front: vendored code, generated output, dependency
folders, build artifacts and lockfiles are counted separately or skipped, never
silently mixed into the totals.

## 2. Inventory files and languages

- Use `glob` to find manifests, lockfiles, config and source roots.
- Use `list_dir` to see the top-level layout before descending.
- Use `run_command` for read-only listings and line counts (for example
  `git ls-files` and `wc -l`); prefer tracked files so ignored build output is
  excluded. Do not use shell globs or write anything.
- Group files by extension and compute: file count, total lines, largest
  files, and the test-to-source ratio.

State the measurement method and the excluded directories so every number is
reproducible.

## 3. Map the architecture

- Read the manifests and README (`read_file`) to learn the stack, entry points
  and workspace layout.
- Use `search_code_semantic` for meaning-level lookups ("where is auth
  handled"), `grep` for exact symbols, and `lsp_definition` /
  `lsp_references` to follow a symbol across files when a language server is
  available.
- Identify: entry points, routing, module boundaries, persistence, config,
  background workers, and where the tests live.

## 4. Find hot spots and risk

- Use `git_log` to see churn (frequently changed files and recent history) and
  `git_diff` for the shape of in-flight work.
- Use `lsp_references` on central symbols to find the most-coupled modules.
- Look for risk signals: very large files, deep nesting, duplicated logic,
  missing tests around the most-referenced code, and generated code checked in
  by mistake.

## 5. Report

Return a concise structured report:

1. Summary (stack, rough size, shape)
2. Languages and line counts (with method and exclusions)
3. Entry points and architecture map
4. Hot spots and risks
5. Recommended starting points for the owner's goal
6. What you did not inspect

## Pitfalls

- Counting vendored or generated code as first-party source.
- Mixing line-count definitions (physical vs code lines) between languages.
- Trusting a README over the manifests when they disagree — say so instead.
- Installing heavy analysis tools or editing files during a survey.
- Reporting a number you did not measure, or presenting an estimate as a count.
- Trying to read the whole repository — sample, follow structure, and say what
  was skipped.

## Verification

- [ ] Every measurement was produced by a tool call in this run, with its
      method stated.
- [ ] Excluded directories and skipped areas are named.
- [ ] The architecture map cites real files and entry points.
- [ ] The survey made no writes and installed nothing.
