---
name: project-plan
description: Turn a goal into a realistic project plan — milestones, tasks with owners and estimates, dependencies, risks, and a timeline.
category: Planning & everyday
---
# Project plan

Use this when the owner wants to plan a project, launch, event, move, migration or any multi-week effort.

## Steps

1. **Define done.** One sentence for the goal, the deadline (fixed or flexible), the budget, the people available, and what is explicitly out of scope.
2. **Work backwards into milestones** — 3–7 checkpoints, each a visible result ("venue booked", "beta in 20 customers' hands"), not an activity.
3. **Break milestones into tasks** small enough to finish in a few days, each with an owner (a name or role), an estimate, and its dependencies.
4. **Find the critical path**: the chain of dependent tasks that sets the end date. Add a buffer of 15–25% on it, and say where the buffer sits.
5. **List risks** — likelihood, impact, and a mitigation or early warning sign for each of the top 5.
6. **Present:**
   - **Summary** — goal, end date, the 3 biggest risks.
   - **Timeline** — a table by week or month (Milestone | Target date | Owner | Status). A Gantt-style view is clearest as a mermaid chart via `create_canvas` (type `mermaid`, a `gantt` diagram).
   - **Task list** — a table or an .xlsx (`create_document` with `sheets`) the owner can track.
   - **First three actions for this week.**
7. **Keep it alive (on request):** a weekly check-in with `schedule_message` (kind `recurring`, intervalMinutes 10080) that asks for status and updates the plan.

## Quality bar

- Every task has an owner and a size; unknown estimates are marked as guesses.
- Dates are real calendar dates (use today's date from your instructions), skipping weekends and the holidays the owner mentions.
- The plan says what will be cut first if time runs short.
