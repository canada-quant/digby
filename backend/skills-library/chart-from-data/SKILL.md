---
name: chart-from-data
description: Show data as an inline chart in the chat (bar, line, area, scatter, pie, donut) with a ```chart block — right type, honest axes.
category: Documents & data
---
# Chart from data

Use this when numbers would read better as a picture: a trend, a comparison, a ranking or a share of a whole. The chat renders a fenced ```chart block as a real chart, with a data table behind it.

## Pick the chart type

- **line** (or **area**) — change over time.
- **bar** — comparing categories or a ranking (sort largest first unless the order means something, like months).
- **scatter** — the relationship between two measures.
- **pie / donut** — parts of ONE whole, at most 6 slices; otherwise use bar.
- Several series (up to 4) work for bar, line and area, sharing the same labels.

## Format

````
```chart
{
  "type": "bar",
  "title": "Revenue by quarter (CAD thousands)",
  "xLabel": "Quarter",
  "yLabel": "Revenue",
  "unit": "k$",
  "data": [
    { "label": "Q1", "value": 120 },
    { "label": "Q2", "value": 145 }
  ]
}
```
````

Multi-series: replace `data` with `"series": [{ "name": "2025", "data": [...] }, { "name": "2026", "data": [...] }]`.

## Rules

1. The JSON must be valid: double quotes, no comments, no trailing commas, numbers as numbers.
2. At most 120 points per series. Aggregate (by week, month, category) before charting a long series.
3. The title says what is measured and the unit. Label both axes.
4. Never invent or smooth data to make a chart look better. If values are estimates, say so in the title or the text.
5. Put one sentence above the chart stating what it shows ("Q3 dipped 8% before recovering in Q4").
6. For a chart the owner wants to keep or present, also offer it in a deck or report (slide-deck or written-report skill).
