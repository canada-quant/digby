---
name: weekly-review-planning
description: "Weekly reset: commitments, stalled work, next-week plan."
category: Planning & everyday
requires_capabilities: [google_connected]
---
# Weekly review and planning

Use this when the owner asks to run their weekly review, find out what they
committed to and what is slipping, plan next week from calendar, tasks and
notes, or find stale projects and waiting items.

This skill needs the owner's Google connector (Calendar and Gmail) to be
connected. When it is not, the run reports setup needed naming the missing
capability — use the tools that are available (for example `goal_list`,
`todo_list`, `list_projects` and `list_schedules`) and tell the owner to
connect Google in Account → Integrations.

## Procedure

### 1. Set systems and window

Confirm the window (default: the week just finished and the week ahead) and
which systems to review. Gather from the sources actually available:
`calendar_list_events` and `calendar_free_busy` for time, `gmail_search` for
threads, `drive_search` for documents, `goal_list`, project-level views via
`list_projects` and `todo_list` for commitments and open loops, and
`list_schedules` for standing cadences.

### 2. Review calendar evidence

List the completed week's events and note which commitments actually happened,
which were cancelled, and where the time went. Then look at the week ahead:
list its events and compute free blocks with `calendar_free_busy` before
proposing any plan.

### 3. Clear capture inboxes

Review each capture point in scope and turn every item into one of: next
action, project, waiting, scheduled, someday, reference, archive, or a proposal
to delete. Count and state anything left unprocessed. Do not mutate anything
until the scope is approved.

### 4. Reconcile active projects

For each active project from `list_projects` / `goal_list`, check whether it
has a clear next action, whether its last update is current, and whether it is
stalled or ambiguous. Flag projects with no next action instead of silently
marking them active.

### 5. Review waiting and commitments

Use `todo_list`, `list_projects` and the email threads from `gmail_search` to
surface overdue items, unanswered asks, and commitments the owner made.
Check whether silence from another party has been wrongly treated as
completion.

### 6. Build a capacity-aware plan

Propose next week's outcomes against the calendar's real free capacity — not
against an empty calendar. Name what is deferred as explicitly as what is
chosen. Give each proposed outcome a concrete next action and a realistic time
block.

### 7. Apply approved updates

Present every proposed change first and apply only what the owner approves.
Then use the matching tools: `calendar_update_event` for moves, `todo_create` /
`todo_update` for tasks, `goal_update` for goal state, `schedule_message` for a
follow-up reminder, `remember_fact` for durable decisions and
`create_document` for the written review. Read approved writes back and report
what changed.

## Output shape

1. Wins and completed commitments
2. Overdue or at risk
3. Waiting and follow-ups
4. Stalled or ambiguous projects
5. Next week's outcomes and calendar constraints
6. Proposed updates awaiting approval
7. Coverage gaps

## Pitfalls

- Planning from tasks without checking calendar capacity.
- Carrying every unfinished item forward as high priority.
- Marking a project active when it has no next action.
- Silently deleting or rescheduling personal commitments.
- Treating silence from others as completion.
- Claiming the whole week was reviewed when a system or window was skipped.

## Verification

- [ ] Both the completed week and the planning horizon were covered, or gaps
      are stated.
- [ ] Every stalled or waiting flag traces to a specific record, event or
      thread.
- [ ] No task, event or note was mutated without approval; approved writes were
      read back.
- [ ] The plan names what was deferred, not just what was chosen.


---
*Attribution:* Adapted from NousResearch/hermes-agent skills/productivity/weekly-review-planning/SKILL.md @ d4e38ee1 (MIT). See `THIRD_PARTY_NOTICES.md` in this library.
