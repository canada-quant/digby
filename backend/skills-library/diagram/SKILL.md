---
name: diagram
description: Draw a flowchart, sequence, architecture, timeline or org diagram as an editable Mermaid canvas — correct syntax, readable layout.
category: Documents & data
---
# Diagram (Mermaid canvas)

Use this when the owner asks for a flowchart, process map, decision tree, sequence diagram, system or architecture diagram, timeline / Gantt, mind map or org chart. For charts of numbers use the chart-from-data skill; for a picture or illustration use image-prompting.

## Steps

1. **Pick the diagram type:**
   - `flowchart TD` (top-down) or `flowchart LR` — processes, decision trees, architecture.
   - `sequenceDiagram` — who calls whom, in order (APIs, hand-offs).
   - `gantt` — schedules with dates and durations.
   - `timeline` — events in order.
   - `mindmap` — brainstorms and topic maps.
   - `erDiagram` — database tables and relations.
2. **Sketch the content first**: the nodes (5–20 is readable) and the edges with short labels. Group related nodes with `subgraph`.
3. **Write valid Mermaid:**
   - Node ids are simple words (`A`, `orderSvc`); put the display text in brackets: `A["Order received"]`.
   - Quote any label containing parentheses, commas, colons or other punctuation.
   - Decisions as `{"Paid?"}` with labelled edges: `B -->|yes| C`.
   - No HTML; keep labels under ~40 characters.
4. **Create the canvas** with `create_canvas`: `type` mermaid, a clear `title`, `content` = the Mermaid source (no ``` fences inside). The owner can open and edit it in the side panel.
5. **Explain it** in 2–3 lines and offer one change (e.g. "add the error path").

## Quality bar

- It renders: no unquoted punctuation in labels, every edge points to a defined node.
- The diagram answers one question; split it into two when it passes ~25 nodes.
- Changes later: `update_canvas` with the full new source.
