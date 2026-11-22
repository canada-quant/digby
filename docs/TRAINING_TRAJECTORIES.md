# Training trajectories

Digby can export every finished run on your instance as a **training
trajectory**: what the person asked, every step the model took (its messages,
tool calls and the results it got back), and every quality signal the
instance already records about that run — checks, guards, feedback,
approvals, budget and outcome — as typed **reward labels**. The export is a
JSONL file, one line per run, in the format `digby-trajectory/1`.

It is meant for fine-tuning and reinforcement learning of the open-weight
models your instance runs, per role (a coding lead, a delegated worker, a
chat lead, a supervisor). Everything happens on your instance:

- the export reads your database and writes **local files only** — it never
  calls a model, an API or any other server;
- nothing is exported until an admin turns it on;
- each person decides whether their own runs are included.

## Who is included

| | |
|---|---|
| **Instance switch** | Off by default. Account → Admin → Settings → **Training data**. While it is off nothing is exported or captured, and the CLI refuses too. |
| **Each person** | Account → Profile → **Training data** — *Include my runs* / *Leave my runs out* / *Use the instance default*. A person's own choice always wins. |
| **Default for people who have not chosen** | `auto` (the default): on a **single-person** instance (one adult account — a personal self-host) that person's runs are included once the admin turns the switch on, because the admin *is* that person. On a **multi-user** instance nobody's runs are included until they opt in. An admin can set the default to *include* or *exclude* explicitly; a person's own choice still wins. |
| **Never exported** | Digby Kids accounts · deleted or deactivated accounts · **ghost chats** (a ghost chat exports nothing, the same rule as [observability](OBSERVABILITY.md); a chat that ran in ghost mode earlier and was switched back is left out too wherever Digby recorded a ghost turn in it; every message written in ghost mode carries a ghost mark, so a turn written in ghost mode, and any later run whose included history reaches back to one, is never exported) · **meeting conversations** and meeting summaries (they hold what other people in the meeting said, see [Meetings](MEETINGS.md)) · **team agent conversations**, from the agent's first publish on, whoever's conversation it is (they carry the owner's responsibilities and learnings other people wrote, see [Team agents](AGENTS.md#team-agents)) · **note text** that only the model saw: notes attached to a chat are never exported, and what Digby's note tools read or wrote is replaced by a placeholder; only what appears in the chat itself is kept (see [Notes](NOTES.md)) · **skill drafts**: when Digby suggests a skill, only the skill's name is kept; the description, instructions and reason it drafted, and the result, are replaced by a placeholder (see [Skills Digby suggests](ASKING_BIGGER.md#skills-digby-suggests)) · **loaded skills**: when Digby loads a skill (one of your own, one installed from the skill registry or a repository's), only the skill's name is kept; its instructions are replaced by a placeholder, and so is the list of skills Digby gets when it asks for one that does not exist · any run that searched synced **work files**, or whose included history reaches back to one (other people's documents under their organization's sharing — see [Work files](WORK_SYNC.md)) · any run another excluded person wrote into (a shared project chat) · runs that contain a benchmark canary (training on benchmark data would contaminate the evals). |

Guest conversations have no stored transcript, so they cannot be exported.
See [ghost mode](GHOST_MODE.md) for what a ghost chat is.

## What is removed before anything is written

- **Secrets — always.** Every text and every tool argument goes through the
  same credential scrubber telemetry uses (API keys of every known shape,
  `Authorization` headers, JWTs, URL credentials, long opaque tokens). An
  argument whose *name* says it is a credential (`password`, `api_key`,
  `token`, `client_secret`, `cookie`, …) is replaced whatever its value looks
  like, and so is the value of `store_secret`. A long text is scrubbed before
  it is cut, with a margin, so a key that straddles the cut is removed whole.
- **Personal data — on by default.** E-mail addresses become `[email]` and
  phone numbers `[phone]`. An admin can turn this off (*PII redaction*).
- **Ids.** The person and the chat appear only as pseudonyms (`u_…`, `s_…`):
  an HMAC keyed off the instance's own secret — stable on this instance, not
  reversible without it, and different from the telemetry hashes.
- **The system prompt** is exported as a SHA-256 hash only, unless the admin
  turns on *Include system prompt*. Note: Digby does not store the full
  assembled system prompt of a finished run; what is hashed (and, on opt-in,
  included) is the instruction text the person wrote — the chat's and the
  project's custom instructions (`system.source: custom_instructions`), or,
  for a run that was interrupted mid-way, the system message of its saved
  checkpoint (`system.source: checkpoint`).
- **Images and screenshots** become a placeholder line (`[image · image/png ·
  browser · final.png]`); bytes are never exported.
- **Size.** A tool result longer than the cap (8,000 characters by default)
  or a message longer than its cap (32,000) is cut and ends with
  `…[digby:truncated N chars]`; the step records `truncated.originalChars`.
  Tool arguments over 8,000 characters become truncated JSON text.

The line's `redaction` block counts what was removed: `secrets`, `pii`,
`truncated`, and whether PII redaction was on.

## Which runs are covered

| Kind | Source | Notes |
|---|---|---|
| `coding` | `agent_runs` (completed, failed, cancelled) with the 30-day `agent_events` log, the session's transcript rows, tool receipts, loop metrics, approvals and feedback | Rebuilt from the event log while it exists (delegated workers get their own steps, models and roles); older runs are rebuilt from the transcript. Up to 6 earlier turns of the session are included as context steps. Interrupted runs are skipped until they finish. |
| `chat` | One answer of a plain or supervisor chat, with the user turn(s) since the previous answer | Up to 6 earlier turns are included as context steps (`history: true`). |
| `browser` | Not stored as a run of its own | The browser agent runs inside a chat or coding run (`browser_task`); its click-by-click loop is never stored. The tool call and its result are steps of the parent run, and the parent's `run.uses` includes `browser`, so a `browser` filter selects it. |
| `computer` | Not stored as a run of its own | The same for the computer agent (`computer_task`). |

## The format: `digby-trajectory/1`

One JSON object per line:

| Field | |
|---|---|
| `schema` | `"digby-trajectory/1"` |
| `id` | `<kind>:<run id>` — stable across exports |
| `run` | `id`, `kind`, `sessionHash`, `userHash`, `trigger` (`user`, `schedule`, `hook`, `agent`, `webhook`), `status` (`completed` / `failed` / `cancelled` / `interrupted` / `unknown`), `startedAt`, `finishedAt`, `durationMs`, `models`, `roles`, `agents` (one row per agent: `agent`, `role`, `model`, tokens and cost when known), `tokens` (`input`, `output`, `cached`), `costUsd`, `tools`, `uses` (`browser` / `computer`), `attempts`, `budget` (`steps`, `stepBudget`, `compactions`) |
| `system` | `promptHash` (`sha256:…` or null), `source`, `prompt` (only on opt-in) |
| `steps` | the ordered steps, below |
| `labels` | the reward labels, below |
| `reward` | the scalar reward and its components, below |
| `redaction` | what was removed |
| `exportedAt` | when the line was written |

### Steps

Every step has `i` (its position), an optional `at` timestamp, and
`history: true` when it is earlier conversation rather than this run's work.

| `type` | Fields |
|---|---|
| `user` | `content` |
| `assistant` | `agent` (`lead` or a worker's name), `model`, `role`, `content`, `reasoning` (when the run kept it), `toolCalls` (`id`, `name`, `args`), `struck` |
| `tool_result` | `agent`, `toolCallId` (the call it answers), `name`, `content` |
| `harness` | `kind`: `guard_marker`, `subagent_start`, `subagent_end`, `media`, `note` — the harness's own messages, which the model saw |
| `error` | `content` |

`struck: true` marks a draft the harness **rejected before it was delivered**
(the evidence guard found unproven claims, or the zero-tool gate discarded
it). It is kept as a negative example; drop it for supervised fine-tuning.

The assistant step uses the same fields as an eval recording's turns
(`backend/src/modules/crossmodel/evals/trajectory/types.ts`), so an exported
run can be frozen into a trajectory-eval case (`toRecordedTurns`).

### Reward labels

Each signal is a label `{ source, name, value, at, stepIndex?, detail? }`.
`value` is in [-1, 1] (+1 good, -1 bad, 0 recorded but neutral); `stepIndex`
points at the step the signal is about, when it is about one step; `detail`
is short, scrubbed context (a verify stage, a guard seam, a feedback reason,
a tool name).

| Source | Name | Value |
|---|---|---|
| `outcome` | `completed` | +1 |
| | `failed` | -1 |
| | `cancelled` | -0.5 |
| | `interrupted` | 0 (a deploy or crash stopped it) |
| | `provider_error` | -1 (chat: the model provider gave up) |
| | `preempted` | 0 (chat: a machine wake the person pre-empted) |
| | `empty_final` | -1 (chat: no answer text) |
| `check` | `verify` | +1 the verify chain passed, -1 it failed, 0 unverified, deferred or an environmental (out-of-memory) failure |
| | `verify.<stage>` | one label per stage — `verify.typecheck`, `verify.lint`, `verify.test`, … — +1 / -1, 0 when skipped |
| | `merge` | +1 a pull request merged, -1 a merge gate refused it (CI red, …) |
| `guard` | `evidence_reject_back` | -1 the evidence guard rejected a final draft (anchored to its marker) |
| | `harness_run_ended` | -1 the harness ended a looping run |
| | `re_anchor` | -1 a wrong-tool derail was intercepted |
| | `draft_discarded` | -1 the zero-tool gate discarded a draft |
| | `guard_marker` | -1 any other harness guard marker |
| | `guard_strike` | -1 a loop guard struck |
| | `guard_pass` | +1 the final-answer guard evaluated the run and let it through |
| | `degenerate_final` | -1 a degenerate final answer was caught |
| | `stale_final` | -0.5 a stale final was superseded by the run's own receipts |
| | `receipt_mismatch` | -1 a claim named the wrong tool receipt |
| | `phantom_web_claim` | -1 a claim about the web with no web tool call |
| | `artifact_attribution_mismatch` | -1 a claimed artifact belongs to another work item |
| | `no_progress` | -0.5 the no-progress brake fired |
| | `answer_key_blocked` | -1 a benchmark answer-key fetch was refused |
| | `cross_check` | +1 the Double Checker found nothing material, -1 it found a material issue |
| `feedback` | `thumbs_up` | +1 |
| | `thumbs_down` | -1 (detail: the reason the person picked) |
| | `report` | -1 |
| `approval` | `allowed` | +1 the person allowed the action (a confirmation card, or an in-run permission prompt) |
| | `denied` | -1 |
| | `expired` | 0 nobody answered |
| | `failed` | -0.5 allowed, but the action failed |
| `budget` | `step_budget_exhausted` | -1 the run used its whole step budget |
| | `run_budget_overrun` | -1 an unattended run outlived the run budget |
| | `context_overflow` | -0.5 the prompt outgrew the model's context window |
| `eval` | `final_nonempty` | +1 / -1 the run delivered an answer |
| | `ids_grounded` | +1 / -1 every id in the answer was seen in the run (person-started runs only) |
| | `call_ids_grounded` | +1 / -1 every id the run passed to a tool was seen in the run (person-started runs only) |

The `eval` labels are the generic graders of the trajectory-eval suite run
on the stored run. They only see what is stored: a context block the model
saw but no row keeps can make `ids_grounded` fail wrongly, which is why they
carry the smallest weight and are not computed for machine wakes or
supervisor turns.

### The scalar reward: `digby-reward/1`

```
component(source) =
  check:   the mean of the LATEST label per check name (a red typecheck the run then fixed counts as green)
  outcome: the latest outcome label
  others:  the mean of the source's labels
reward = Σ weight(s) · component(s) / Σ weight(s), over the sources that have a component
```

| Source | Weight |
|---|---|
| `feedback` | 0.30 |
| `check` | 0.25 |
| `guard` | 0.20 |
| `outcome` | 0.15 |
| `approval` | 0.05 |
| `budget` | 0.03 |
| `eval` | 0.02 |

A source with no label neither helps nor hurts (the weights are
renormalised); a run with no label at all has `reward.value: null`. The value
is clamped to [-1, 1] and rounded to 4 decimals. `reward.components` keeps
each source's component, and the raw labels are always kept — re-weight them
for your own training run rather than relying on the default.

### Signals Digby does not record yet

These would make good labels but are not stored today, so they are not
exported: *Regenerate* (the replaced answer is deleted), *Edit and resend*
(only the edit time is kept), copy / share actions, whether a person read an
answer, the full assembled system prompt, the chat agent's reasoning text and
per-step model, and the inner steps of a browser or computer run.

## Exporting

### Account → Admin → Settings → Training data

Turn the instance switch on, pick the default for people who have not chosen,
and leave PII redaction on unless you have a reason. The export form takes a
date range, the run kinds, and optional filters (*minimum reward*, *only runs
with checks*, *model contains*, *role*). **Preview** shows what an export
with those filters would hold (counts, what was left out and why, how many
runs carry each kind of label); **Export** writes a `.jsonl.gz` file you can
download from the list.

### API (admin only)

| | |
|---|---|
| `GET /api/crossmodel/admin/training-data` | settings, the consent picture, capture state, recent exports |
| `PUT /api/crossmodel/admin/training-data/config` | the settings |
| `POST /api/crossmodel/admin/training-data/exports` | start an export: `{ since, until?, kinds?, minReward?, hasChecks?, model?, role?, limit? }` (202; poll the record) |
| `GET /api/crossmodel/admin/training-data/exports[/:id]` | the export records with their stats |
| `GET /api/crossmodel/admin/training-data/exports/:id/download` | the `.jsonl.gz` file |
| `DELETE /api/crossmodel/admin/training-data/exports/:id` | delete an export |
| `GET /api/crossmodel/admin/training-data/stream?since=…&kinds=coding,chat&gzip=1` | JSONL streamed as it is built, no file (at most 10,000 lines) |
| `POST /api/crossmodel/admin/training-data/stats` | the preview: counts, exclusions, label coverage |
| `GET` / `PUT /api/crossmodel/training-data/me` | a person's own choice: `{ choice: "in" \| "out" \| null }` |

Child accounts are refused on every route.

### Command line

```bash
cd backend
npm run trajectories:export -- --since 2026-11-01 --kind coding --out trajectories.jsonl.gz
# more: --until <date> --kind chat,browser --min-reward 0.2 --has-checks --model glm --role coding --limit 5000
# count only:           --dry-run
# offline schema check: --fixtures runs.json --dry-run   (no database)
```

The CLI reads `DATABASE_URL`, applies the same privacy rules as the admin
screen, and prints its stats as JSON on stderr. Inside the production image:
`node dist/scripts/trajectories-export.js --since …`.

### Continuous capture

With *Continuous capture* on, the worker appends every finished, included run
to a rolling dataset once an hour (runs younger than five minutes wait for
the next pass): `trajectories-YYYY-MM-DD.jsonl.gz` files, one gzip member per
pass. Files older than the retention (30 days by default) are deleted, then
the oldest go until the set fits the size cap (2 GB by default). The capture
is a snapshot: feedback given after a run was captured is in the next full
export, not in the rolling file.

### Where files go

Everything is written under `TRAINING_DATA_DIR` (default `training-data/`
in the backend's working directory, i.e. `/app/training-data` in Docker):
`exports/<id>.jsonl.gz` (the newest 20 are kept) and `rolling/`. In Docker,
mount one volume at that path on **both** the backend and the worker, so
admin exports and the worker's rolling capture land in the same place and
survive a redeploy; an export lives on the server that wrote it, and a
download from another server says so.

## Example line

A chat turn (fake data, pretty-printed — the file has one line per run): the
model first claimed a booking it had not made (`struck`, rejected by the
evidence guard), then drove the browser agent and sent an e-mail the person
approved; the Double Checker found a material issue and the person gave a
thumbs down.

```json
{
  "schema": "digby-trajectory/1",
  "id": "chat:msg-chat-1",
  "run": {
    "id": "msg-chat-1", "kind": "chat",
    "sessionHash": "s_be664b4ed2da4edab01d038c", "userHash": "u_960daeba5a2dc191a19445a1",
    "trigger": "user", "status": "completed",
    "startedAt": "2026-11-10T10:33:20.000Z", "finishedAt": "2026-11-10T10:34:20.000Z", "durationMs": 60000,
    "models": ["deepseek-flash", "glm-5.3"], "roles": ["chat", "checker"],
    "agents": [
      { "agent": "lead", "role": "chat", "model": "deepseek-flash" },
      { "agent": "double_checker", "role": "checker", "model": "glm-5.3" }
    ],
    "tokens": null, "costUsd": 0.004, "tools": ["browser_task", "send_email"], "uses": ["browser"]
  },
  "system": { "promptHash": null, "source": null },
  "steps": [
    { "i": 0, "type": "user", "content": "Book the table and email [email] or call [phone]", "at": "2026-11-10T10:33:20.000Z" },
    { "i": 1, "type": "assistant", "agent": "lead", "role": "chat", "model": "deepseek-flash", "at": "2026-11-10T10:33:22.000Z", "struck": true, "content": "I booked it already!" },
    { "i": 2, "type": "harness", "kind": "guard_marker", "content": "⚠︎ Final answer rejected by the evidence guard (unproven claims).", "at": "2026-11-10T10:33:23.000Z" },
    { "i": 3, "type": "assistant", "agent": "lead", "role": "chat", "model": "deepseek-flash", "at": "2026-11-10T10:33:24.000Z",
      "toolCalls": [{ "id": "c1", "name": "browser_task", "args": { "task": "book a table", "api_key": "[redacted]" } }] },
    { "i": 4, "type": "tool_result", "agent": "lead", "name": "browser_task", "content": "Booked. Confirmation sent to [email]", "toolCallId": "c1", "at": "2026-11-10T10:34:00.000Z" },
    { "i": 5, "type": "assistant", "agent": "lead", "role": "chat", "model": "deepseek-flash", "at": "2026-11-10T10:34:02.000Z",
      "toolCalls": [{ "id": "c2", "name": "send_email", "args": { "to": "[email]", "body": "Booked" } }] },
    { "i": 6, "type": "tool_result", "agent": "lead", "name": "send_email", "content": "sent", "toolCallId": "c2", "at": "2026-11-10T10:34:10.000Z" },
    { "i": 7, "type": "assistant", "agent": "lead", "role": "chat", "model": "deepseek-flash", "at": "2026-11-10T10:34:15.000Z", "content": "Booked for 7pm." }
  ],
  "labels": [
    { "source": "outcome", "name": "completed", "value": 1, "at": "2026-11-10T10:34:20.000Z" },
    { "source": "guard", "name": "evidence_reject_back", "value": -1, "at": "2026-11-10T10:33:23.000Z", "stepIndex": 2 },
    { "source": "guard", "name": "phantom_web_claim", "value": -1, "at": "2026-11-10T10:33:23.000Z" },
    { "source": "guard", "name": "cross_check", "value": -1, "at": "2026-11-10T10:34:20.000Z", "stepIndex": 7, "detail": "material" },
    { "source": "feedback", "name": "thumbs_down", "value": -1, "at": "2026-11-10T10:35:00.000Z", "stepIndex": 7, "detail": "wrong" },
    { "source": "approval", "name": "allowed", "value": 1, "at": "2026-11-10T10:34:08.000Z", "stepIndex": 5, "detail": "send_email" },
    { "source": "eval", "name": "final_nonempty", "value": 1, "at": "2026-11-10T10:34:20.000Z", "stepIndex": 7 },
    { "source": "eval", "name": "ids_grounded", "value": 1, "at": "2026-11-10T10:34:20.000Z", "stepIndex": 7 },
    { "source": "eval", "name": "call_ids_grounded", "value": 1, "at": "2026-11-10T10:34:20.000Z", "stepIndex": 7 }
  ],
  "reward": {
    "formula": "digby-reward/1", "value": -0.3889,
    "components": { "outcome": 1, "check": null, "guard": -1, "feedback": -1, "approval": 1, "budget": null, "eval": 1 }
  },
  "redaction": { "secrets": 1, "pii": 4, "truncated": 0, "piiRedaction": true },
  "exportedAt": "2026-11-20T09:00:00.000Z"
}
```

The machine-readable schema is the zod definition in
`backend/src/modules/crossmodel/training/trajectory-schema.ts`
(`TRAJECTORY_LINE_SCHEMA`); every exported line is validated against it in
the test suite.
