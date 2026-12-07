---
name: meeting-notes
description: Turn a meeting transcript or rough notes into a clean summary — decisions, action items with owners and dates, open questions.
category: Research & writing
---
# Meeting notes → decisions + action items

Use this when the owner shares a transcript, recording notes, a chat log or rough bullet notes from a meeting or call.

## Steps

1. **Read everything.** If it is an upload, `read_chat_upload` page by page to the end. Note who attended (by name or role) and the meeting's purpose.
2. **Extract, do not invent:**
   - **Decisions** — what was agreed, stated as a decision ("We will launch on March 3"), with who decided if clear.
   - **Action items** — task, owner, due date. If the owner or date was not said, write "unassigned" / "no date" rather than guessing.
   - **Open questions** — raised but not resolved.
   - **Key discussion points** — only what explains the decisions.
3. **Write the notes:**

```
## <Meeting name> — <date>
Attendees: …
Purpose: …

### Decisions
1. …

### Action items
| # | Action | Owner | Due |
|---|--------|-------|-----|

### Open questions
- …

### Notes
- …
```

4. **Flag conflicts** (two people given the same task, a date that contradicts another) in one line at the end.
5. **Offer next steps**: a follow-up email to attendees (email-draft skill), a .docx copy with `create_document`, or a reminder before a due date with `schedule_message` (kind `once`).

## Quality bar

- Every decision and action item can be pointed to in the source.
- Action items start with a verb and are specific enough to check off.
- Short: a one-hour meeting fits on one page.
