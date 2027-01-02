---
name: agent-builder
description: Build, test and maintain a Named Agent — clarify the job, pin skills, design tools, test, schedule and hand off.
category: Planning & everyday
---
# Build and maintain a Named Agent

Use this when the owner wants a dedicated, persistent agent (a "Named Agent") —
one with its own home conversation, standing instructions, tool scope, private
memory, skills, custom tools, schedules and optional proactive watch. Also use
it to update, test, schedule, pause, archive or copy an existing agent.

Named Agents are managed in a live owner conversation with `manage_agent` and
`list_agents`. Start by checking what exists with `list_agents` so you update
the right agent instead of creating a duplicate.

## 1. Clarify the job, then create

Before calling `manage_agent` with action create, pin down:

- the job in one sentence — what the agent owns and what "done" looks like;
- its sources (mail, calendar, documents, connected tools, knowledge);
- when it runs (on demand, recurring, or a proactive watch);
- its output format and where results go;
- hard guardrails — what it must never do or send without approval.

Ask only the questions that materially change the design (`ask_user`). Then
create the agent: give it a short name, a one-line description, and full
instructions that spell out responsibilities, workflow steps, sources, output
format and guardrails. Narrow its tool groups when it should only see part of
the toolkit; leave them open when unsure. You may attach a schedule, a
proactive watch and an initial task directly at create time.

## 2. Author and pin skills for the agent

- Read an existing skill in full with `load_skill` (or `read_skill_file` for a
  repository skill's supporting file) before recommending it.
- When the agent needs a capability no skill covers, draft a new one from the
  conversation with `propose_skill`; the owner reviews and approves it.
- Pin the skills the agent should always start with, and unpin ones it no
  longer needs, through `manage_agent` — the pin_skill and unpin_skill actions
  set the agent's per-agent skill set. Keep the set small and purposeful: a
  long skill list dilutes the agent's focus.

## 3. Design and test custom tools

Check what already exists with `list_custom_tools` before inventing anything.
Design or adjust a tool with `manage_custom_tool` — a clear name, a precise
description, typed inputs and a safe action. Test it with a real call before
handing it to an agent.

Keep secrets out of chat text: credentials are stored as vaulted placeholders,
never pasted into the conversation. Tell the owner the agent's instructions
and tool definitions reference the credential by its placeholder name, and the
value itself stays in the credential vault.

## 4. Verify with a real handoff

Write a verification prompt before calling the agent "ready": a concrete test
task with the expected output and the checks that prove it worked. Hand it to
the agent with `manage_agent` action handoff and read the result carefully —
did it use the right sources, follow the format, respect the guardrails? Fix
the instructions, skills or tools and hand off again until the test passes.
Report the verification prompt and its result to the owner.

## 5. Add a perpetual schedule (and explain it)

When the agent should run on its own, attach a recurring schedule with
`manage_agent` action add_schedule, or use `schedule_message` for a reminder on
this chat. Explain the cadence in plain words before creating it: how often it
fires (minimum every 15 minutes), the timezone for fixed clock times, and that
it repeats until paused or stopped. Confirm the result with `list_schedules`
(or the agent's schedule view), and show the owner how to pause, resume or
remove a schedule. Prefer a clear daily or weekly cadence over a dense one.

## 6. Hand off cleanly

Finish with:

- a clean link to the agent's dedicated conversation;
- a short summary of what the agent owns, when it runs, and what the owner
  should watch (first few runs, approvals);
- how to pause, resume, stop or archive it — pause and resume are immediate;
  stop and archive stage a confirmation card for the owner.

## 7. Maintain and share

- Update the agent with `manage_agent` action update as its job changes.
- Pause, resume, stop or archive it (actions pause, resume, stop, archive);
  toggle or remove its schedules (actions toggle_schedule, remove_schedule);
  turn its proactive watch on or off and run a pass on demand (actions
  configure_proactive, run_proactive).
- Share or copy an agent as an **agent pack**: `manage_agent` actions
  export_pack (export a pack for backup or sharing), import_pack (import a pack
  into a new agent) and clone (copy an existing agent). Packs carry
  configuration, instructions and skills — never secrets.

## Pitfalls

- Creating a duplicate agent without checking `list_agents` first.
- Vague instructions ("keep the owner organized") instead of concrete steps
  and output formats.
- Asking for a password or API key in chat — vault it as a placeholder.
- Scheduling an agent without explaining the cadence or timezone.
- Calling an agent done without a verification handoff and a read-back of the
  result.
- Leaving an old agent running after replacing it — pause or archive it.
