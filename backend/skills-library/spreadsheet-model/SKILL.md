---
name: spreadsheet-model
description: Build a spreadsheet model (budget, forecast, pricing, unit economics) as an .xlsx with clear inputs, calculations and outputs.
category: Documents & data
---
# Spreadsheet model

Use this for budgets, forecasts, pricing, break-even, loan or savings schedules, unit economics and similar models.

## Important: cells hold values, not live formulas

`create_document` writes each cell as a value. A string like `=SUM(B2:B9)` is stored as text and will NOT calculate. So compute every number yourself, carefully, and document how each one is derived.

## Steps

1. **Agree the question the model answers** (e.g. "monthly cash position for the next 12 months") and the time grain (months, quarters, years).
2. **List the inputs** with units and sources: prices, volumes, growth rates, costs, dates. Ask for the 1–3 that truly matter if missing; otherwise use clearly labelled assumptions.
3. **Design the sheets:**
   - **Inputs** — one row per assumption: name, value, unit, source or "assumption".
   - **Model** — one row per line item, one column per period. Compute row by row.
   - **Summary** — the answer: totals, break-even point, key ratios.
   - **How it works** — one row per calculated line: the formula in words (e.g. "Revenue = Units × Price"), so the owner can rebuild it with live formulas if they want.
4. **Calculate carefully.** Work period by period, keep full precision while computing and round only for display. Re-add totals to check them. If the owner wants a scenario, add a second Model sheet rather than overwriting.
5. **Create the file** with `create_document`: `filename` ending `.xlsx` and `sheets` = an array of `{name, rows}`; the first row of each sheet is the header. Numbers go in as numbers, not formatted strings ("1250.5", not "$1,250.50"); put the unit in the header.
6. **Summarise in the chat:** the answer, the 2–3 assumptions it is most sensitive to, and how a change in each moves the result. A small ```chart block can show the trend.

## Quality bar

- Someone can trace any output back to inputs using the How it works sheet.
- No hidden assumptions; every input has a unit.
- Totals reconcile (sum of parts = total).
