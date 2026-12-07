---
name: translate-en-fr-ca
description: Translate between English and Canadian French (Québec usage) — natural, register-matched, with Canadian vocabulary and typography.
category: Research & writing
---
# English ↔ Canadian French translation

Use this when the owner asks to translate to or from French for a Canadian audience, or to write bilingual (EN/FR) content.

## Principles

1. **Translate meaning, not words.** Keep the tone and register: formal "vous" by default for business, government and customers; "tu" only when the source is clearly casual or the owner asks.
2. **Use Canadian French vocabulary**, not France French: courriel (not e-mail/mail), magasiner, fin de semaine (not week-end), stationnement (not parking), cellulaire, téléphone intelligent, clavardage, souper (evening meal) / dîner (midday meal) when the context is everyday Québec usage. Prefer official Québec terminology (Office québécois de la langue française) for technical and administrative terms.
3. **Canadian conventions:**
   - Numbers: 1 234,56 (space for thousands, comma for decimals); money: 25,99 $ (symbol after, with a space).
   - Dates: le 3 mars 2026; times: 14 h 30.
   - Space before « : », and inside « guillemets » (a non-breaking space where the format allows). In Canadian usage, no space before ; ! ? is also accepted — be consistent with the owner's existing text.
   - Titles and headings: capital only on the first word and proper nouns.
4. **Inclusive writing:** follow the owner's style; when none, prefer neutral wording (« le personnel », « la clientèle ») over doubled forms.
5. **Proper nouns, product names, legal names and quotes** stay as they are; translate a quote only with a note.

## Steps

1. Identify the direction, the audience and the format (UI strings, letter, legal, marketing, subtitles).
2. Translate, then reread the target text alone: it must read as if written in that language.
3. List any term with a real choice in a short "Translator's notes" section (e.g. term options, untranslatable puns, legal terms that need a professional check).
4. For legal, medical or official documents, add one line suggesting review by a certified translator (OTTIAQ in Québec, ATIO in Ontario).
5. For a file, return it with `create_document` in the same format as the source.

## Quality bar

- No anglicisms the reader would notice (« appliquer pour » → « postuler », « en charge de » → « responsable de »).
- Consistent terminology from start to finish.
- Length and formatting preserved (bullets, headings, placeholders like {name} untouched).
