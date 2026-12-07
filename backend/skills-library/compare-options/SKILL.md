---
name: compare-options
description: Compare options and recommend one — criteria that matter to the owner, a weighted decision matrix, trade-offs and a clear pick.
category: Research & writing
---
# Compare options (decision matrix)

Use this when the owner is choosing between products, vendors, plans, job offers, tools, approaches or places.

## Steps

1. **Name the decision and the options.** If the owner gave only a category ("a CRM for 5 people"), propose 3–5 realistic candidates and say why.
2. **Choose 4–7 criteria that matter to THEM** (cost, fit, risk, time, quality, lock-in…). Ask which matter most only if you cannot infer it; otherwise propose weights that add up to 100% and say they can change them.
3. **Gather facts per option.** Prices, limits and features change: check them live with `web_pipe` (`queries`, one per option) and keep the source and date. Mark anything you could not confirm.
4. **Score 1–5 per criterion** with a one-line reason for each score. Multiply by the weights and total.
5. **Present:**
   - **Recommendation** — the pick, in one sentence, and who it is NOT right for.
   - **Decision matrix** — a table: options as columns, criteria (with weight) as rows, scores, weighted total.
   - **Key trade-offs** — what you give up with the pick.
   - **What would change the answer** — e.g. "if the budget drops below $X, choose B".
6. **Offer** an .xlsx of the matrix (`create_document` with `sheets`) so they can change the weights, or a short deck.

## Quality bar

- Prices and features carry a date and a source.
- The recommendation follows from the stated weights; if your judgement differs from the arithmetic, say so and why.
- Deal-breakers (a hard requirement an option fails) are flagged, not averaged away.
