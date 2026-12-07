---
name: fact-check
description: Check whether a claim is true — split it into checkable parts, find primary sources, and give a clear verdict with evidence and dates.
category: Research & writing
---
# Fact-check a claim

Use this when the owner asks "is this true?", shares a quote, statistic, headline or viral post, or wants a draft checked for accuracy.

## Steps

1. **Quote the claim exactly** and split it into atomic, checkable parts (who, what, how much, when, where). Note anything vague ("record high", "most") that needs a definition before it can be checked.
2. **Find the origin.** Search for the earliest and most authoritative source: `web_pipe` with `queries` for each part, `scrape_as_markdown` to read the key page verbatim. Prefer primary sources (the dataset, the official release, the study itself, the full speech transcript).
3. **Check context.** Is a real number being compared to the wrong baseline? A quote cut short? An old fact presented as new? A study's finding overstated?
4. **Give a verdict per part and overall**, using one of: **True**, **Mostly true** (minor error), **Misleading** (accurate pieces, false impression), **False**, **Unverifiable** (no reliable source either way). Never guess: unverifiable is a valid answer.
5. **Show the evidence**: for each part, the source, its date, and the exact sentence or figure it rests on.
6. **Give the corrected version** of the claim in one sentence when it is not fully true.

## Format

- **Claim:** "…"
- **Verdict:** Misleading
- **Why:** 2–4 sentences.
- **Evidence:** numbered list with source, date and quote or figure.

## Quality bar

- The verdict rests on sources you actually fetched in this run, not on memory, for anything that can change.
- Disagreeing reliable sources are both shown.
- Tone is neutral: check the claim, not the person.
