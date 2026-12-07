---
name: learning-plan
description: Build a personal learning plan for a skill or subject — current level, a sequenced path with practice, real resources, milestones and check-ins.
category: Planning & everyday
---
# Learning plan

Use this when the owner wants to learn a skill, a language, a tool or a subject, or prepare for an exam or a new role.

## Steps

1. **Set the target.** What they want to be able to DO, by when, and how many hours a week they have. Find their starting point with 2–3 quick questions or a short diagnostic quiz.
2. **Sequence the path.** Break the subject into 4–8 stages, each building on the last. For each stage: what to learn, why it matters for their goal, and a concrete practice task (build, write, solve, speak) — practice beats reading.
3. **Pick resources that exist.** Check with `web_pipe` that each course, book or tool is real and current; prefer free and reputable ones, note cost and format, at most 2 per stage.
4. **Plan the weeks.** A table: Week | Focus | Practice task | Hours | Checkpoint. Build in review weeks (spaced repetition) and one buffer week.
5. **Define milestones** they can check themselves against ("hold a 10-minute conversation", "deploy a small app").
6. **Offer support on request:**
   - A weekly check-in with `schedule_message` (kind `recurring`, intervalMinutes 10080) that asks what they did and adjusts the next week.
   - Remember their goal and level with `remember_fact` so later chats pick up where they left off.
   - Practice: quiz them, explain with examples, review their work.
7. **Deliver** in the chat and, on request, as a .docx or .xlsx with `create_document`.

## Quality bar

- Fits the hours they actually have.
- Every stage ends in something they can do, not just something they read.
- Resources were verified in this run, with links.
