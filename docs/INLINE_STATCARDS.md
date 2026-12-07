# Stat cards in chat

Run RPG combat — or any turn-by-turn character sheet — entirely in the chat transcript. A stat card is a real UI component rendered inline in the message: colour resource bars, stat tiles, and action buttons that send their label as your next message. No hand-built unicode bars, no pseudo-button chips, no side panel.

This is the same inline-render family as [inline charts](/help/charts-in-chat): you (or the model) put a fenced block in the message, and it draws.

## What it looks like

````markdown
```statcard
{
  "title": "Round 4 — the breached gate",
  "turn": "Ruby Rose",
  "combatants": [
    {
      "name": "Ruby Rose",
      "role": "Huntress",
      "level": 7,
      "hp": { "value": 20, "max": 100 },
      "resources": [ { "label": "Fullness", "value": 124, "max": 100 } ],
      "stats": [
        { "label": "Def", "value": 14 },
        { "label": "Spd", "value": 22 },
        { "label": "Dmg", "value": 31 }
      ],
      "numbers": [
        { "label": "Weight", "value": "62 kg" },
        { "label": "Fat gained", "value": 4 }
      ],
      "actions": [ { "label": "Crescent slash" } ]
    },
    {
      "name": "Weiss Schnee",
      "role": "Heiress",
      "level": 7,
      "hp": { "value": 64, "max": 100 }
    }
  ],
  "actions": [
    { "label": "Strike the alpha" },
    { "label": "Reload and retreat" }
  ]
}
```
````

Each combatant renders as a bordered block: name, role, level chip, an HP bar, labelled resource bars, a row of stat tiles, secondary numbers, and optional action buttons. The combatant whose name matches `turn` is highlighted, and a "Turn:" line sits under the title. Bars that are **past their cap** (Fullness 124/100) or **low** (a quarter of the pool or less) render in the alert tone with their true numbers — the fill is clamped, the readout never is.

Action buttons (per combatant and card-level) **send their label as your next message** — the same path a typed message takes. On a phone, that is one tap per turn.

## The schema

| Field | Where | What |
| --- | --- | --- |
| `title` | card | Optional card title |
| `turn` | card | Whose turn it is (case-insensitive match on a combatant name) |
| `combatants` | card | 1–12 combatants |
| `name` | combatant | **Required** |
| `role`, `level` | combatant | Optional subtitle + level chip |
| `hp` | combatant | `{ "value": 20, "max": 100 }`, `[20, 100]`, or a bare `20` (a 100 pool) |
| `resources` | combatant | Up to 4 labelled bars (Fullness, Aura, Stamina…) — `{ "label": "Fullness", "value": 124, "max": 100 }` |
| `stats` | combatant | Up to 6 stat tiles — `{ "label": "Def", "value": 14 }` or shorthand `{ "Def": 14, "Spd": 22 }` |
| `numbers` | combatant | Up to 8 secondary numbers — `{ "label": "Weight", "value": "62 kg" }` |
| `actions` | combatant or card | Up to 8 buttons each — `"Strike"` or `{ "label": "Strike" }` |

Common aliases are accepted on purpose: `units`/`characters`/`fighters`/`party` for `combatants`, `health` for `hp`, `bars`/`meters` for `resources`, `tiles` for `stats`, `secondary`/`details` for `numbers`, `buttons`/`options` for `actions`, `whoseTurn`/`active` for `turn`. A single combatant at the root (no `combatants` array) renders a one-combatant card.

## When a stat card can't be drawn

A block that won't parse (bad JSON, a combatant without a name, an empty roster, more than 12 combatants, a block over 20,000 characters) renders as a one-line reason — "Stat card not rendered — …" — **plus the raw source** in an ordinary code block. Nothing is dropped and nothing breaks the message. While the message is still streaming you may briefly see that fallback with the partial source; it flips to the card once the closing fence lands (the same live behaviour as a streaming chart).

The card only ever draws text and numbers you gave it: no HTML, no script, no colours from the payload. Bar fills are computed geometry; labels render as plain text. Action labels are stripped of control characters and capped at 160 characters — they become your next message, so they stay single-line and short.
