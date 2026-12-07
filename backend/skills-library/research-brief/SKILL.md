---
name: research-brief
description: Research a topic on the live web and write a sourced brief — current facts with dates, citations, agreements and disagreements, confidence.
category: Research & writing
---
# Research brief

Use this when the owner asks you to research, look into, investigate or get up to speed on a topic.

## Steps

1. **Frame it.** Write down the 2–5 sub-questions the brief must answer and what "current" means here (this week? this year?). Use today's date from your instructions to judge freshness.
2. **Search in parallel.** Call `web_pipe` with `queries` — one focused query per sub-question, specific and dated where relevant ("Bank of Canada policy rate decision 2026"). Use `search_engine` alone only to discover what exists. Read a page verbatim with `scrape_as_markdown` when exact wording or numbers matter. For talks and interviews, `youtube_pipe`.
3. **Prefer primary sources**: official sites, filings, statistics agencies, the original paper or announcement. Use news and blogs for context, and say when a claim rests only on them.
4. **Record for every fact**: the source title, URL and the publication or update date. Note conflicts between sources instead of silently picking one.
5. **Write the brief:**
   - **Bottom line** — 2–4 sentences answering the question.
   - **Key findings** — one short section per sub-question, each claim cited [1], [2].
   - **Where sources disagree / what is uncertain.**
   - **What to watch** — upcoming dates, pending decisions.
   - **Sources** — numbered: title, publisher, date, URL.
6. **State your confidence** (high / medium / low) and why, in one line.
7. **Offer** a downloadable version (written-report skill) or a recurring update (weekly-digest skill).

## Quality bar

- No claim newer than your training without a fetched source.
- Every number has a source and a date.
- Quotes are exact and short; everything else is in your own words.
