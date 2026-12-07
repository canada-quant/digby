---
name: slide-deck
description: Build a presentation as a real .pptx deck — outline first, one point per slide, speaker notes, optional generated images.
category: Documents & data
---
# Slide deck

Use this when the owner asks for slides, a deck, a presentation or a pitch.

## Steps

1. **Pin down the brief in one pass.** Audience, goal (inform, persuade, decide), length (default 8–12 slides) and tone. If the owner gave a document or upload, read it first (`read_chat_upload` for a chat upload, `read_document` for a saved file). Ask one short question only if the audience or purpose is genuinely unclear; otherwise state your assumptions and go.
2. **Write the outline before any slide.** One point per slide, and the slide title states that point as a short sentence ("Churn fell 18% after onboarding v2"), not a topic label ("Churn"). Order: title → the answer or recommendation → supporting evidence → risks or options → next steps.
3. **Fill each slide.** 3–6 short bullets, no paragraphs. Put the talk track in `notes` (speaker notes): what to say, the numbers behind the bullets, sources.
4. **Pick layouts on purpose.** `section` to open a part, `two-column` for before/after or pros/cons, `table` for a small comparison (at most 8 columns × 15 rows of short cells; full data belongs in an .xlsx), `quote` for a customer or expert line, `image` for a visual.
5. **Images (optional).** Make each with `generate_image` first, then pass its File id as the slide's `image` with a `caption`. Never put a URL in `image`. Skip images rather than decorate with filler.
6. **Create the file** with `create_document`: `filename` ending in `.pptx`, `title` (+ `subtitle`) for the opening slide, `slides` = the outline, and a `theme` (light, dark, ocean or forest) that suits the audience.
7. **Hand it over.** Give the download link exactly as returned, then a 3–5 line summary of the storyline. Offer one specific revision (e.g. "shorter 5-slide version for executives").

## Quality bar

- A reader who only reads the slide titles gets the whole argument.
- Every number on a slide is in the source or the notes; mark estimates as estimates.
- No slide has more than 6 bullets or a bullet longer than about 15 words.

## Revisions

To change a deck you made, use `update_document` with the file's id and the FULL new outline (not a diff); `read_document` shows the current text.
