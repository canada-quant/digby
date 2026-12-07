---
name: resume-cover-letter
description: Tailor a résumé and write a cover letter for a specific job — matched to the posting, achievement-led, truthful, exported as .docx.
category: Research & writing
---
# Résumé + cover letter

Use this when the owner asks for help with a résumé / CV, a cover letter, or applying to a specific job.

## Inputs to collect

- Their current résumé (an upload: `read_chat_upload`) or the facts to build one.
- The job posting (pasted, uploaded, or a URL to read with `scrape_as_markdown`).
- Anything they want emphasised or left out. Never invent experience, titles, dates, degrees or numbers — ask.

## Résumé steps

1. **Map the posting**: list its 5–8 must-have requirements and keywords.
2. **Lead with fit**: a 2–3 line summary tied to this role.
3. **Rewrite experience as achievements**: action verb + what + measurable result ("Cut month-end close from 10 to 6 days by automating reconciliations"). Ask for numbers rather than making them up.
4. **Order by relevance**, most recent first within each section; keep 1 page for under ~10 years of experience, 2 pages otherwise.
5. **Canadian conventions** unless the owner says otherwise: no photo, no date of birth, no marital status; "References available on request" is optional; use the spelling of the target market.
6. **Keep it parser-friendly**: simple headings (Summary, Experience, Education, Skills), no tables for core content, dates in a consistent format.

## Cover letter steps

1. Three to four short paragraphs, under 350 words: why this role and organisation (something specific, researched with `web_pipe` if useful) → the 2–3 strongest matches with evidence → what they would bring in the first months → a confident close.
2. Address a named person when known; otherwise "Dear Hiring Team".
3. Match the language of the posting; for French postings see translate-en-fr-ca.

## Deliver

Create each as `.docx` with `create_document` (Markdown headings and bullets render styled) so the owner can edit, and list in the chat what you changed and why. Point out any requirement in the posting the résumé does not yet show.
