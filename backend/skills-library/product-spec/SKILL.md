---
name: product-spec
description: Write a product or feature spec (PRD) — problem, users, goals and non-goals, requirements, success metrics, risks and open questions.
category: Research & writing
---
# Product / feature spec

Use this when the owner wants a PRD, feature brief, one-pager or requirements document for something to build.

## Steps

1. **Start from the problem, not the solution.** Who has the problem, how often, how they cope today, and the evidence (feedback, data, support tickets). Ask for the evidence if none was given; mark assumptions.
2. **Write the spec:**
   - **Summary** — 2–3 sentences: the problem, the proposed solution, why now.
   - **Users and use cases** — the main persona(s) and 3–5 user stories ("As a …, I want …, so that …").
   - **Goals** and **non-goals** — non-goals prevent scope creep; list at least two.
   - **Requirements** — numbered, each testable, tagged Must / Should / Could. Include edge cases, permissions, empty and error states, accessibility, and privacy (what data is collected, stored, shared).
   - **User experience** — the main flow step by step; a diagram helps (a mermaid flowchart via `create_canvas` with type `mermaid`).
   - **Success metrics** — the one primary metric and its target, plus guardrail metrics that must not get worse.
   - **Rollout** — phases, flags, who gets it first, how to roll back.
   - **Risks and mitigations.**
   - **Open questions** — each with who answers it and by when.
3. **Keep it short**: 2–4 pages. Link out to research instead of pasting it.
4. **Deliver** as a `.docx` with `create_document`, or as a document canvas (`create_canvas`) if the owner will iterate on it in Digby.

## Quality bar

- Every requirement can be verified by a test or a demo.
- The spec says what NOT to build.
- Metrics have a baseline and a target, or say that the baseline must be measured first.
