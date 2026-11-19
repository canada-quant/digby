# Charts in chat — ask for a graph, get a graph

Digby draws charts **inline in the answer**. Ask for a graph, a chart, a plot or a
visualisation and the reply contains a real picture — bars, a line, an area, a
scatter, a pie or a donut — with labelled axes, values on hover, a responsive
layout that fits a phone, and a data table underneath for anyone who wants the
exact numbers (or reads with a screen reader).

## Why this exists

Before charts rendered inline, asking for "a bar graph of volumes per year" got
back a sentence saying *"Here's the graph"* followed by a Markdown table. A table
is data, not a visualisation: the trend, the outliers and the shape of the series
were left for you to reconstruct in your head. That was a real user report — the
renderer in this page is the fix.

## Using it — you don't have to do anything special

Just ask. "Chart the volumes released per year", "plot revenue by quarter as a
line", "show me the split as a donut". Digby emits a chart spec and the chat
renders it.

If you are writing the spec yourself (a prompt, an agent, an API call), the whole
schema is one fenced block:

````markdown
```chart
{
  "type": "bar",
  "title": "One Piece — volumes released per year",
  "xLabel": "Year",
  "yLabel": "Volumes",
  "data": [
    { "label": "1997", "value": 1 },
    { "label": "1998", "value": 3 },
    { "label": "1999", "value": 4 }
  ]
}
```
````

### The supported visual set

| `type`    | Draws                                        | Notes |
|-----------|----------------------------------------------|-------|
| `bar`     | vertical bars, grouped when several series   | the default for comparisons |
| `line`    | connected points over an ordered x axis      | trends over time |
| `area`    | a line with the area beneath it filled       | volume/magnitude trends |
| `scatter` | unconnected dots                             | correlation, outliers |
| `pie`     | slices sized by value                        | shares of a whole |
| `donut`   | a pie with a hollow centre                   | same, reads better small |

### Fields

| Field     | Required | Meaning |
|-----------|----------|---------|
| `type`    | yes      | one of the six above (`chartType` / `kind` / `chart` also accepted) |
| `data`    | yes*     | array of points: `{ "label": "1997", "value": 1 }` |
| `series`  | yes*     | multi-series form: `[{ "name": "2025", "data": [...] }, …]` |
| `title`   | no       | chart heading |
| `xLabel`  | no       | x-axis title (also used as the table's first column header) |
| `yLabel`  | no       | y-axis title |
| `unit`    | no       | appended to values, e.g. `"%"` or `" vol"` |

\* one of `data` or `series`. `labels` + `values` arrays and `{x, y}` /
`{name, value}` points are also accepted, so a slightly different shape from a
model still renders.

Every series in a multi-series chart must carry the **same labels in the same
order** — they share one x axis. A spec whose series disagree is refused (with
the data as a table) rather than drawn misaligned.

Multi-series (the same x labels, compared across series):

````markdown
```chart
{
  "type": "line",
  "title": "Quarterly revenue",
  "xLabel": "Quarter",
  "yLabel": "USD",
  "series": [
    { "name": "2025", "data": [{ "label": "Q1", "value": 120 }, { "label": "Q2", "value": 160 }] },
    { "name": "2026", "data": [{ "label": "Q1", "value": 180 }, { "label": "Q2", "value": 210 }] }
  ]
}
```
````

## When a chart can't be drawn

A chart that would be misleading is refused rather than drawn wrongly, and the
data still reaches you:

- **Unsupported `type`** (say `sankey`), **missing data**, or a **pie with
  negative values**: the answer renders a plain data table with a one-line note
  saying why the chart was not drawn. You still get every number.
- **Unparseable JSON** (a truncated block, a hand-typed spec with a typo): the
  fence falls back to an ordinary code block, exactly as code did before — never
  a broken message bubble and never raw markup in the prose.
- **Too much data** (more than 120 points in a series, more than 4 series): the
  chart is refused and the table shown. Past that size an inline chart is
  unreadable anyway; export the numbers and plot them properly.

Limits: 4 series, 120 points per series, 20,000 characters of spec.

This page is documentation and renders its examples as code — the live drawing
happens in a chat answer, which is where you ask for a chart.

## Safety

The renderer builds every element itself. A chart spec can only supply **text**
and **numbers** — there is no path from a spec to HTML, script, a URL or an
iframe, so a hostile or malformed spec cannot execute anything. Labels are
escaped as text, and the geometry is computed by Digby, never taken from the
spec. Charts are drawn as SVG with no external resources, so nothing loads from
a third party.

## Accessibility

Every chart carries three things besides the picture:

1. a `role="img"` label naming the chart and its title;
2. a **"View data table"** disclosure right under it with the exact values —
   screen readers, keyboard users and colour-blind readers get the same data;
3. a legend for multi-series and pie/donut charts, drawn from the same colours
   as the marks.

## Related

- **Documents and diagrams** you will edit or reopen belong in a **canvas**
  (Account → the chat's canvas panel): `[CANVAS:type=…]` blocks. Charts are for
  the answer itself; canvases are for artifacts you keep. Both render in the
  same chat and neither replaces the other.
- **Downloadable files** (md/docx/pdf/csv/xlsx, and **slide decks** as
  PowerPoint .pptx) are a different route — ask for "a file I can download",
  or for "slides" / "a deck" / "a presentation" (numbers you want on a slide
  go in as a table slide). See
  [Generated files](api-reference.md#generated-files) for what a deck holds.