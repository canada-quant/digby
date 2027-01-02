---
name: grounded-citations
description: "Ground answers and documents in cited, verifiable sources."
category: Research & writing
---
# Grounded citations

Every claim taken from an outside source gets an inline numbered citation
(`[1]`) and a `Sources:` list. You keep a numbered source ledger that you
populate from retrieval — the numbers and URLs come from what you actually
fetched, never from memory; you only ever emit integers you recorded.

Use this whenever an answer or artifact rests on information you fetched rather
than knew: research, comparisons, news summaries, any deliverable that quotes or
reports outside facts, fact-finding the owner will want to check, or a
multi-source synthesis where conflicting views must be attributed. Skip inline
citations when retrieval is incidental (a quick syntax/version lookup
mid-coding, casual conversation, creative writing).

## The numbered source ledger

At the start of a task that will produce a grounded answer or document, start a
fresh source list. Keep it as you go — in your working notes or as a running
list under the draft — one line per source: number, title, URL.

- Add each URL at retrieval time, right after `search_engine`, `scrape_as_markdown` or
  `browser_task` returns it, BEFORE you write any prose. Registering later,
  from memory, is the failure mode this skill exists to prevent.
- A page keeps the same number for the whole task (`add` is idempotent). Never
  renumber mid-task and never hand-edit a number in a draft: if a draft cites
  `[4]`, `[4]` stays that source. Start a fresh list only between tasks.
- A source that turns out unreadable stays in the list with a note; if the
  draft already cites it, fix the claim instead of silently dropping it.

## Procedure

1. **Register first.** After every `search_engine`, `scrape_as_markdown` or
   `browser_task`, add the URL and its title to the ledger before drafting.
2. **Cite while drafting.** Put the bracketed number immediately after each
   sentence the source supports:

   ```
   Ice floats because it is less dense than liquid water.[1][2]
   ```

   No space before the bracket; each number in its own brackets; at most three
   numbers per sentence; cite per sentence, never one dump at the end. Only
   numbers you registered. Claims from your own knowledge get no citation.
   Conflicting sources get both readings, each with its own number. Quote exact
   figures, dates and names as the source states them; flag gaps explicitly
   ("no source found for X") instead of smoothing them over.
3. **Append the Sources block mechanically** from the ledger — copy the
   recorded titles and URLs, never retype them. Use a `Sources:` heading (or
   `## Sources` in a document), one numbered entry per cited source.
4. **Verify before delivering.** Re-read the draft against the ledger: every
   `[n]` exists, the Sources block lists exactly the cited numbers with the
   recorded URLs, no number is orphaned, and every source-bearing sentence
   carries its citation. Fix and check again.
5. **Chat answers** follow the same steps inline: register sources, cite
   inline, end with the `Sources:` list.

## Fact-checking mode

For work where the reader must be able to check the chain — medical, legal,
financial, safety, disputed claims, or when the owner asks for fact-checking —
upgrade from citations to evidence:

- **Attach an exact supporting quote per source.** Copy the sentence from the
  extracted page text — never from a search snippet and never retyped from
  memory. The quote must appear verbatim in the page text you read.
- **Flag unsourced load-bearing claims with `[unverified]`** instead of
  inventing a citation. The goal is declared provenance for every claim, not a
  citation on every sentence; `[unverified]` is for what genuinely cannot be
  sourced. A fact-check deliverable dominated by `[unverified]` markers should
  say so in its summary.
- **Cross-check disputed facts against a second independent source.** When two
  sources disagree, cite both readings with their own numbers and quotes, and
  say which you weight and why. Three copies of one press release are one
  origin, not three sources.
- **Show the evidence** in the deliverable: beneath each source URL, list its
  verbatim quote(s), so the reader sees claim → source → exact supporting text.

## Multi-source sweeps

"What are people saying about X" is not one `search_engine`. Fan out across source
types, collect in parallel, and attribute every claim to the platform it came
from:

| Source type | Route | What it adds |
|---|---|---|
| Official web | `search_engine` → `scrape_as_markdown` | docs, articles, announcements |
| Video | `youtube_pipe` | walkthroughs, demos, talks |
| Code | `github_search_code` | implementations, open bugs |
| Social | `x_search` | announcements, developer chatter |
| Uploaded / local files | `read_chat_upload`, `read_document` | figures and text the owner supplied |

Keep opinion and measurement apart: a forum thread is evidence that users
*report* something, not that it is true; pair it with a primary source or label
it as sentiment. Report coverage gaps ("search returned nothing newer than
March") rather than silently narrowing to what worked.

## Read state and limitations

- Record what you actually read: a search snippet is `discovered`, a truncated
  page is `partial`, a fully fetched page is `retrieved`, a failed or blocked
  fetch is `unavailable`. A search snippet supports only what it literally
  says — fetch the page with `scrape_as_markdown` when the claim needs the body.
- When a cited source was only partly read or blocked, say so in a short
  limitations note instead of implying full review.
- Local inputs you relied on appear by name (not by absolute path), and
  secret-looking query values never appear in the copy.

## Pitfalls

- **Registering after writing.** Populate the ledger from tool output, not
  reconstructed from the draft.
- **Renumbering or hand-editing numbers.** Numbers are ledger identities.
- **Retyping URLs into Sources.** Copy them from the ledger.
- **Citing a snippet as if you read the page.** `scrape_as_markdown` it first.
- **Over-citing.** Three numbers per sentence is the ceiling; a citation on
  every clause hides which source carries the load.
- **Quoting a snippet.** Evidence quotes come from extracted page text.
- **Paraphrasing into a quote.** Find the actual sentence.
- **`[unverified]` as an escape hatch.** If most sentences carry it, the task
  needed more retrieval, not more markers.


---
*Attribution:* Adapted from NousResearch/hermes-agent skills/research/grounded-citations/SKILL.md @ d4e38ee1 (MIT). See `THIRD_PARTY_NOTICES.md` in this library.
