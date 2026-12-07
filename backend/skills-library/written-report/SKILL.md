---
name: written-report
description: Write a structured report or memo as a downloadable .docx or .pdf — executive summary first, clear sections, sourced claims.
category: Documents & data
---
# Written report

Use this when the owner wants a report, memo, briefing note, white paper or any long-form document to keep or share.

## Steps

1. **Fix the purpose and reader.** Who reads it, what decision or understanding it should produce, and the length (default 2–4 pages). State assumptions in one line instead of asking, unless the purpose is unclear.
2. **Gather material.** Use what the owner gave you first (`read_chat_upload`, `read_document`). If the report needs current facts, research with `web_pipe` (pass several `queries` at once for independent threads) and keep each source's title, URL and date.
3. **Outline, then write.** Standard shape:
   - **Executive summary** — 3–5 sentences: the conclusion, the key numbers, the recommendation.
   - **Background** — only what the reader needs.
   - **Findings / analysis** — one section per question, each opening with its takeaway.
   - **Options or recommendations** — with trade-offs.
   - **Next steps** — owner, action, date when known.
   - **Sources** — numbered list with dates.
4. **Write plainly.** Short paragraphs, active voice, one idea per paragraph. Use a pipe table for comparisons. Cite inline as [1], [2] matching the Sources list.
5. **Create the file** with `create_document`: `.docx` when the owner will edit it (Markdown headings, bold, lists and pipe tables render styled), `.pdf` when it is final. Put the title in `title`.
6. **Hand it over** with the download link exactly as returned and the executive summary in the chat.

## Quality bar

- The executive summary stands alone.
- Every factual claim that is not common knowledge has a source and its date.
- Facts, estimates and opinions are labelled as such.

## Revisions

Use `update_document` with the file id and the full revised content.
