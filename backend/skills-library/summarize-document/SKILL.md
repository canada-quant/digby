---
name: summarize-document
description: Summarize a long upload or saved document (PDF, Word, slides, spreadsheet) faithfully — read all of it, then layer the summary.
category: Documents & data
---
# Summarize a long document

Use this when the owner asks for a summary, key points, a TL;DR or "what does this say about X" for a long file.

## Steps

1. **Locate the file.** A chat upload: `list_chat_uploads` then `read_chat_upload`. A saved file or knowledge document: `list_files` then `read_document`.
2. **Read ALL of it.** Long texts come back in pages: keep calling with the next `offset` until the end. If you cannot read everything, say exactly which part you covered — never summarize unread pages.
3. **Note the structure** while reading: sections, the main claim of each, every number, date, name, obligation and deadline that matters.
4. **Write a layered summary:**
   - **One line** — what the document is and its main point.
   - **Key points** — 5–8 bullets in the document's own order, each with the section or page it came from.
   - **Numbers, dates and obligations** — a short table when there are several.
   - **What is missing or unclear** — gaps, contradictions, things the owner should check.
5. **Answer the owner's actual question** if they had one, quoting the exact passage it rests on.
6. **Offer a next step**: a shorter version for a specific reader, a comparison with another document, or an export with `create_document`.

## Quality bar

- Nothing in the summary that the document does not say. Your own view, if useful, is clearly labelled.
- Quotes are exact; paraphrases keep the meaning (including "may", "must", "not").
- Length fits the request: a TL;DR is under 100 words.
