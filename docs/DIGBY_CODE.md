# Digby Code — Agentic Coding

> The authoritative developer reference for **Digby Code**, Digby AI's agentic
> coding surface (rendered inline in the main chat page via
> `frontend/app/digby/components/CodeSessionView.tsx`; the legacy
> `/digby/code` page was retired).

Digby Code lets a user point an open-source model (GLM-5.2 by default) at a
repository and have it build features, fix bugs, and open PRs — autonomously,
in an isolated per-session git worktree + Docker container, streaming its work
in real time. It is an **orchestrator-worker multi-agent** system with goal/todo
tracking, a verify loop, background-process monitoring, three tiers of memory, a
session-scoped retrieval store, and a hard "green-before-PR" gate.

> **From a terminal, and on a local checkout (ENG-12):** the `digby` CLI
> (`packages/digby-cli`) streams the same sessions to a terminal, and
> `digby code --local` runs one against the user's own checkout. The agent loop
> stays on the server, and workspace operations ride the run stream to the CLI.
> A client-workspace session never provisions a server worktree or container
> (`coding/client-workspace.ts` gate in run-executor). Its tools route through
> `coding/client-workspace-tools.ts` after the permission gate, and server-only
> tools are refused. See [DIGBY_CODE_CLI.md](DIGBY_CODE_CLI.md).

---

## Table of contents

1. [Architecture at a glance](#architecture-at-a-glance)
2. [Data model](#data-model)
3. [Session lifecycle](#session-lifecycle)
4. [Run lifecycle & streaming](#run-lifecycle--streaming)
5. [The agent (orchestrator loop)](#the-agent-orchestrator-loop)
6. [Harness primitives — GOAL / LOOP / MONITOR](#harness-primitives--goal--loop--monitor)
7. [Memory (3 tiers + retrieval RAG)](#memory-3-tiers--retrieval-rag)
8. [Multi-agent system (roles / delegation / PR gate)](#multi-agent-system)
   - [Worker roles (definitions, admin overrides)](#worker-roles-definitions-admin-overrides)
9. [Scaffolding](#scaffolding)
10. [Frontend](#frontend)
11. [REST + SSE API reference](#rest--sse-api-reference)
12. [Agent tool reference](#agent-tool-reference)
   - [Language server](#language-server)
13. [Configuration](#configuration)
14. [Extending Digby Code](#extending-digby-code)
15. [Testing](#testing)
16. [File map](#file-map)

---

## Architecture at a glance

```
Frontend  /crossmodel  (Next.js — app/digby/page.tsx → components/CodeSessionView.tsx)
   │  REST (projects/sessions/plan/…)     SSE (run stream)
   ▼                                        ▼
Express routes                          digby-open.routes.ts  (query-token SSE)
  coding.routes.ts (header-auth, adult-only)   GET /chats/:id/stream
   │                                       (/coding/sessions/:id/stream → 308)
   ▼                                            ▼
coding.controller.ts                    coding-stream.controller.ts
  projects / sessions / plan / stop        starts a run (detached) → live-runs registry
   │                                            │
   ▼                                            ▼
workspace.service (git worktree)        agent.ts  agentLoop()  ── ORCHESTRATOR
container.service (per-session Docker)     │ delegates → WORKER subagents (roles/)
   │                                        │ tools: tools.ts + web tool-executor
   ▼                                        ▼
PostgreSQL (Prisma)  +  pgvector      GLM-5.3 / DeepSeek V4.1 Flash / Kimi K3 (coding-model.ts)
  crossmodel_chats + coding_sessions (ChatCodingState satellite)
  digby_memory (retrieval; legacy coding_memory_chunks read-fallback)
  store (plan / memory tiers / verify state)
```

A run is **decoupled from the HTTP request**: the agent writes events into an
in-memory registry (`live-runs.ts`); the SSE response subscribes. This is what
makes runs **reattachable** and survivable across a navigation.

---

## Data model

Prisma models (`backend/prisma/schema.prisma`):

| Model / table | Purpose | Key fields |
|---|---|---|
| `DigbyChat` (`crossmodel_chats`) | The session itself — a coding session IS a chat (`mode='code'`) | `id`, `mode`, `title`, `projectId` |
| `ChatCodingState` (`coding_sessions`) | Worktree/run satellite of the chat (SAME id — the chat id) | `branch`, `baseBranch`, `worktreePath`, `permissionMode`, `model`, `status` |
| `CodingMessage` (`coding_messages`) | User + assistant turns (`chatId` column physically named `sessionId`) | `role`, `content`, `parts Json[]` |
| `CodingProject` (`coding_projects`) | **@deprecated (One-Digby merge)** — projects merged into `crossmodel_projects`; retained for rollback, UNREAD by current code | — |
| `coding_memory_chunks` | **Legacy** session retrieval table — read-fallback only (see below) | `session_id`, `source`, `ref`, `content`, `embedding` |

Session retrieval is a facade over the unified `digby_memory` store
(`memory/unified-memory.service.ts`): new writes land in `digby_memory` (scope
`session`, per-scope cap 800); reads query the unified store first and fall back
to the legacy `coding_memory_chunks` table for pre-migration sessions
(`coding-retrieval.service.ts`).

Session `status`: `provisioning` → `ready` → `running` → `ready` (or `error`,
`archived`).

Non-relational state lives in the namespaced `store` table (via
`memory/context-store.ts`):

| Namespace | Key | Value |
|---|---|---|
| `[userId, 'coding-user']` | `memory` | `UserCodingMemory` (tier 1) |
| `[projectId, 'coding-project']` | `memory` | `ProjectCodingMemory` (tier 2) |
| `[sessionId, 'coding-session']` | `memory` | `SessionCodingMemory` (tier 3) |
| `[sessionId, 'coding-plan']` | `plan` | `CodingPlan` (goal + todos) |
| `[sessionId, 'coding-verify']` | `state` | `VerifyState` (PR gate) |

---

## Session lifecycle

1. **Import a project** (`POST /coding/projects`): github repo, any https git URL,
   or a `blank` project (empty git repo). No worktree yet.
2. **Create a session** (`POST /coding/projects/:id/sessions`): a row is created
   with a generated branch name, `status: provisioning`; `provisionWorktree` runs
   in the background.
3. **Provision worktree** (`workspace.service.ts`): a per-session git worktree off
   a fresh branch from the project's default branch (N sessions share one mirror
   clone). Blank projects get an initialized empty repo.
4. **Scaffold** (`scaffolding.service.ts` → `scaffoldProjectDocs`): if absent,
   writes `AGENTS.md` + `.digby/` from detected ground truth (see [Scaffolding](#scaffolding)).
4b. **Install dependencies** (imported projects only): runs the scaffolded
   `commands.install` (npm/pnpm/yarn install, uv sync, bundle install, cargo
   fetch, …) in the session so the real toolchain (tsc/ruff/jest) exists and
   `verify` runs for real. The session stays `provisioning` until this finishes;
   best-effort + capped (a failed/absent install never blocks `ready`).
5. **Container** (`container.service.ts`, if `CODING_CONTAINER_MODE=1`): a
   per-session Docker container (`--init`, memory/cpu-capped, mounts the workspace
   volume) runs shell tools via `docker exec`. Falls back to in-process bash.
6. Session → `ready`. The 24h idle reaper stops+removes idle containers.

---

## Run lifecycle & streaming

The SSE endpoint is `GET /api/digby/chats/:id/stream` (query-token auth;
`digby-open.routes.ts`, mounted before auth-bearing routers). The legacy
`GET /coding/sessions/:id/stream` is a 308 redirect that preserves the query
string (`token` / back-compat `message`) onto the canonical mount
(`coding-public.routes.ts`).

- **Start** (message present): `coding-stream.controller.ts` reserves a live-run
  slot (`startLiveRun`, synchronous — prevents a double-start race), persists the
  user message, sets `status: running`, and kicks off `executeRun` **detached**.
  This HTTP request then just subscribes to the run.
- **Attach** (empty message): if a run is active for the session, the request
  subscribes and **replays the buffered events** then streams live — this is how a
  client that navigated away rejoins. The frontend opens this automatically when a
  reopened session has `status: running`.
- **Orphan recovery**: empty message, no live run, but `status: running` (killed by
  a deploy/restart) → the row is reset to `ready` and a synthetic
  `complete{interrupted:true}` is emitted, so a session is never stuck blank.
- **Durability**: `executeRun` throttle-upserts the assistant transcript to one
  `CodingMessage` every ~8s (text coalesced + tool/subagent parts; reasoning
  omitted), reusing that row for the final write. A run killed mid-flight leaves
  its partial work on reopen.
- **Stop** (`POST /chats/:id/stop`; `/coding/sessions/:id/stop` alias): live run →
  `cancelRun` flag (the agent bails at its next step/tool checkpoint, finalizes,
  emits `complete{stopped}`); orphaned row → reset to `ready`.
- **Tool timeout**: each tool call is raced against a 4-min backstop so one wedged
  tool can't freeze the run.
- **Compaction** (`compaction.ts`): when the running message array exceeds 70% of
  the run's context budget over the ≤200-step run, the oldest part is summarized
  into a recap and the most-recent turns are kept verbatim — without orphaning a
  tool result from its assistant tool_call. The budget is sized to the seat the
  run (or worker) resolved (`agent-profiles.codingContextCharBudget`, ENG-4): the
  built-in model's own budget (e.g. glm-5.3 4M chars, kimi-k3 800k), or — when a
  custom endpoint's context window is known (probed by Detect capabilities,
  declared by the admin, or read from the gateway's /model/info) — half that
  window, minus room for the output cap and the run's tool schema, inside a 32k
  floor / 4M ceiling. A seat with no budget at all falls back to 90k chars.
  `CODING_CONTEXT_MODEL_SIZED_DISABLED=1` restores the pre-ENG-4 sizing. Each run
  logs one `context budget … chars` line naming the budget and its source.

### SSE events

`init` · `progress{stage}` · `reasoning{delta}` · `text{delta}` · `tool_call{name,args}` ·
`tool_result{name,result}` · `plan_update{plan}` · `verify_start` / `verify_result` ·
`process_start` / `process_stop` · `subagent_start{role,title}` / `subagent_end{role,title,summary}` ·
`permission_request` / `permission_resolved` · `ask_user{questionId,question,options,expiresAt}` ·
`loop_update{kind,round,max,detail}` · `stopped` · `git_committed` / `pr_opened` ·
`complete{finalText,parts,stopped?,interrupted?}` · `error{message}`.
Worker (subagent) events are prefixed `subagent:` **except** permission prompts,
which use the un-prefixed channel so ask-mode approvals from workers reach the UI.

---

## The agent (orchestrator loop)

`agent.ts` `agentLoop()` drives the model turn-by-turn: build context → stream a
turn → execute tool calls → repeat → final answer. `MAX_STEPS = 200` top-level
(`CODING_PROFILE.maxSteps`).

- **System prompt** = Digby defaults (explore → plan → change → verify → commit;
  read-before-edit; prefer `edit_file`, or one `apply_patch` for several edits;
  permission modes; all-mode safety) +
  `AGENTS.md`/`.digby` guide + the 3 memory tiers + the role roster (orchestrator)
  or the worker's role prompt.
- **Permission modes**: `auto` (no prompts), `plan` (read-only — mutating +
  code-executing tools blocked), `ask` (approve each mutation via
  `approval-registry.ts`, 5-min auto-deny).
- **Model layer** (`coding-model.ts`): resolves GLM-5.3 / DeepSeek V4.1 Flash
  (`deepseek-flash`) / Kimi K3 (glm-5.2, kimi-k2.6, deepseek-v4-pro and
  deepseek-v4-flash are legacy aliases; qwen3.6-27b is the helper tier), streams
  reasoning + content, assembles tool calls from fragments.

---

## Harness primitives — GOAL / LOOP / MONITOR

In brief:

- **GOAL** (`plan.service.ts`): `update_plan({goal, acceptance_criteria, steps})`
  — one full-array-rewrite tool, server-enforced single `in_progress`, mirrored to
  git-ignored `.digby/session/todo.md`. A compact `<plan>` reminder is re-injected
  **every turn** (the anti-drift lever). User-editable from the Overview sidebar
  via the plan REST endpoints (same `applyPlan` normalization).
- **LOOP** (`verify.service.ts`): `verify({only?})` runs the cheapest-first chain
  (typecheck → lint → test) from `.digby/config.json`, fail-fast. In **auto** mode
  the harness auto-verifies on a clean finish and feeds failures back, bounded by
  no-progress / oscillation / repeated-failure guards.
- **MONITOR** (`process.service.ts`): `start_background_process` / `read_process_output`
  / `list_processes` / `stop_process` — detached `setsid` processes with byte-offset
  cursors and ground-truth status; enables dev servers/watchers.

---

## Memory (3 tiers + retrieval RAG)

**Three durable tiers** (`coding-memory.service.ts`), injected into every run's
system prompt and updated fire-and-forget after each run (cheap utility LLM):

1. **User** (`[userId,'coding-user']`) — cross-project developer preferences
   (tooling, style, commit conventions).
2. **Project** (`[projectId,'coding-project']`) — codebase overview, commands, notes.
3. **Session** (`[sessionId,'coding-session']`) — rolling summary of this session.

**Retrieval RAG** (`coding-retrieval.service.ts`) — the multi-agent leg:
explorer/web-researcher/architect workers **offload** the full content they gather
(files read, pages scraped, search results, their digest) into the session scope of
the unified `digby_memory` store (`memory/unified-memory.service.ts`; pgvector 1536,
DashScope `text-embedding-v4`; keyword tsvector fallback — long queries reduce to
OR-ed distinctive tokens via `ftsQueryFor` so the keyword leg survives them). Reads
query `digby_memory` first and fall back to the legacy `coding_memory_chunks` table
for pre-migration sessions. EVERY role can retrieve via the `search_memory({query,
scope?, source?})` and `search_code_semantic({query})` tools. Cleared on session
delete; per-scope cap 800 (the shared project scope is source-scoped: the code
index sweeps only its own 'code' rows).

**Retrieval is pushed, not just pulled** (owner 2026-09-04 — "doesn't read memory
or embeds very often"): the run-start assembly injects, beside the 3-tier memory
block and run journal, `[RELEVANT LEARNINGS]` (learnings.md entries semantically
matched to the task), `[CODE INDEX MATCHES]` (files the repo embedding index
matches to the task — `buildCodeMatchesBlock`), and `[SESSION MEMORY INVENTORY]`
(per-source counts of what `search_memory` holds — a model that believes memory is
empty never searches it). The doctrine carries a "Memory first" bullet + an Explore
bullet that leads with `search_code_semantic`; every role prompt names its
retrieval tools; worker offloads append a model-facing `[HARNESS: … search_memory
…]` pointer to the delegate return (they used to be UI-only progress events); the
repeat-failure nudge suggests `search_memory(source:'learning')`. Usage is
telemetered: `coding_retrieval_usage` (per terminal run: retrieval vs raw-read
counts) + `coding_retrieval_hits` (per call, value = hits; 0 charts the
empty-result rate) in `loop_metrics`.

---

## Multi-agent system

Orchestrator-worker. The main agent is the **orchestrator** (owns goal + todos,
all tools + `delegate`/`delegate_parallel`). It delegates scoped work to bounded,
depth-1 **worker** subagents, each with a role prompt + a tool policy. The roles
are data — see [Worker roles](#worker-roles-definitions-admin-overrides) for the format and how an admin
customizes them.

| Role | Writes? | Model seat | Purpose |
|---|---|---|---|
| `planner` | no | Architect | decompose the goal → todos (read + `update_plan`) |
| `architect` | no | Architect | propose a design/approach before coding |
| `explorer` | no | Explorer | map a large codebase → digest + offload to RAG |
| `web_researcher` | no | Explorer | gather external facts via web search/scrape → RAG (also delegable from chat) |
| `cross_checker` | no | Reviewer | answer the user's question independently (the chat lane's Double Checker; also delegable from chat) |
| `coder` | yes | coding model | implement a scoped task, verify as it goes |
| `editor` | yes | coding model | surgical refactor/cleanup/docs on named files |
| `verifier` | no | Helper | run the verify chain + inspect the diff; report issues |
| `reviewer` | no | Reviewer | adversarial correctness/security review of the change set |

**Guarantees**: read-only roles can't mutate the worktree; `git_push` /
`open_pull_request` / `delegate` are orchestrator-only; `update_plan` is
orchestrator + planner only; workers can't delegate further (depth-1).
A delegate brief demanding a **file artifact** from a **read-only role**
("write the annotations to `tmp/out.json`", ticket 68a36304) is refused at
dispatch — before a worker runs or budget is charged — with the re-route
(coder/editor, or keep the analysis role and the orchestrator writes the file
itself); the refusal also covers `delegate_parallel` legs.

- **`delegate({role, task, title?, todo_id?, model?, isolate?})`** — runs one worker;
  `todo_id` links it to a plan step, marked completed/blocked with the worker's
  summary as its note on return (emits `plan_update`). `isolate: true` runs a
  writer role in its OWN worktree branched from the session HEAD (committed state
  only) and merges its changes back on completion — fail-closed: if isolation is
  unavailable (`WORKER_ISOLATION_DISABLED` set, or worktree creation failed) the
  worker is never started in the shared worktree.
- **`delegate_parallel({tasks:[{role, task, title?, todo_id?, model?, isolate?}]})`** —
  runs up to 6 workers concurrently. Read-only roles always qualify; a writer role
  (coder/editor) qualifies **only with `isolate: true`** (its own worktree, merged
  back serialized) — a writer in the shared worktree is rejected because
  concurrent worktree writes corrupt state, and it is rejected again under
  `WORKER_ISOLATION_DISABLED` (the switch must never reopen the concurrent-writes
  hole).
- **Budgets**: per-run delegation budget `CODING_PROFILE.maxDelegations = 100`
  (the old `MAX_DELEGATIONS = 20` const was removed — the profile budget is the
  only enforcement); per-role step budgets (each definition's `limits.maxSteps`).
- **PR gate** (`verify-state.ts`): the agent's autonomous `open_pull_request` is
  hard-blocked unless the verify chain passed this session (enforced when a chain
  exists **and** `loop.gatePullRequest`, default true). The human "Open PR" button
  bypasses it (`ctx.prGateBypass`).

### Worker roles (definitions, admin overrides)

Each worker role is a **definition**: the nine built-ins are checked in as
`backend/src/modules/digby/coding/roles/builtin-roles.json` and validated
at load by `roles/role-schema.ts` (zod). An invalid built-in fails boot and every
test that imports `roles.ts`. `roles.parity.test.ts` pins the built-ins to the
values that were hard-coded before ENG-8; a deliberate change to a built-in
updates its fixture in the same commit and is listed under the fixture's
`deliberateChanges` (so far: ENG-14 added `apply_patch` to coder / editor;
ENG-13 added the three language-server queries to every role on `@read` and
`lsp_rename` to coder / editor).

| Field | Meaning |
|---|---|
| `name` | stable id (`^[a-z][a-z0-9_]{1,39}$`); what `delegate({role})` takes |
| `label`, `description` | UI label; the one-liner the delegate tool and the orchestrator roster show |
| `prompt` | the worker's system-prompt addendum |
| `tools` | allow list: tool names or groups (`@read`, `@write`, `@web`, `@web_read`, `@process`, `@retrieve`, `@connectors_read`, `@feedback`) |
| `modelRole` | the model-roles seat it runs on: `coding_default` (the lane's own coding model), `coding_helper` (the fast Helper), `coding_reviewer`, `coding_architect`, `coding_explorer` (a worker seat that is unset or not servable falls back to the tier rule) |
| `permissions` | the posture: `writesWorktree`, `runCommands`, `web` (`none`/`read`/`full`), `connectors` (`none`/`read`), `editPlan`, `chatLane`, and `publish` / `delegate` / `deviceInput`, which are fixed at `false` / `false` / `"observe"` |
| `limits.maxSteps` | the worker's step budget (at most 80, the coder's) |
| `offloadToMemory` | store what the worker reads in session retrieval memory |
| `notes` | maintainer notes; never sent to a model |

Example (the built-in verifier):

```json
{
  "name": "verifier",
  "label": "Verifier",
  "description": "run the verify chain + inspect the diff, report pass/fail and concrete issues (no writes)",
  "modelRole": "coding_helper",
  "permissions": { "writesWorktree": false, "runCommands": true, "web": "none", "connectors": "none",
                   "editPlan": false, "chatLane": false, "publish": false, "delegate": false, "deviceInput": "observe" },
  "limits": { "maxSteps": 30 },
  "offloadToMemory": false,
  "tools": ["@read", "run_command", "verify", "check_ci", "@retrieve", "@feedback"],
  "prompt": "You are the VERIFIER. Run the verify chain (typecheck → lint → test) …"
}
```

**Customizing (admin).** Account → Admin → Settings → **Worker roles** lists the
effective roles (Built-in / Overridden / Custom). **Edit** saves a full JSON
definition under the same name: overriding a built-in replaces it, any other
name adds a custom role (at most 12). **Restore** puts one built-in back,
**Restore built-ins** drops every override in one step (custom roles stay). The
same operations are `GET/PUT/DELETE /api/digby/admin/coding-roles[/:name]`
and `POST /api/digby/admin/coding-roles/restore-builtins` (admin only). Overrides live in
the instance context store (`['instance','coding-roles']` / `config`), so there
is no migration and no env var. A save applies at once on the box that took it
and within 30 s elsewhere; a worker already running keeps the definition it was
dispatched with.

**Safety rails.** A saved definition goes through the same schema as the
built-ins, plus a fixed ceiling:

- workers never publish (`git_push` / `open_pull_request`), never delegate,
  drive a paired device camera-only, and get connector **reads** only. These tools
  are refused by name, and so is any tool or model seat the schema does not know;
- every tool must be covered by the posture: `write_file` / `edit_file` /
  `apply_patch` / `lsp_rename` need `writesWorktree`, `run_command` needs `runCommands`,
  `search_engine` needs `web: "full"`, `update_plan` needs `editPlan`, and so on;
- a chat-lane role may not write or run commands, and an override cannot move a
  built-in into or out of the chat lane;
- `writesWorktree` roles never run in `delegate_parallel` or in the background
  **in the shared worktree** — admitted only with `isolate: true` (own worktree,
  merged back; never while `WORKER_ISOLATION_DISABLED` is set, which fails closed
  by not starting the worker);
- the session's permission mode (ask / auto) still applies to every worker call.

A row saved under an older, looser rule is ignored at run time and listed under
"Ignored" in the panel; it never breaks a run. The nine built-in names cannot be
removed: prompts, the chat lane and the harness's independent review refer to
them.

---

## Scaffolding

On the first worktree provision, if the repo has no `AGENTS.md`/`.digby`,
`scaffolding.service.ts` detects the stack from **ground truth** (manifests /
lockfiles only, no execution) and writes a lean project-specific `AGENTS.md`,
`.digby/config.json` (commands + verify chain + `loop` block, plus a starter
repo-owned `hooks` section when the detected tooling supports one), `.digbyignore`,
`.digby/notes/learnings.md`, `.digby/README.md`, then commits on the session
branch. An existing `AGENTS.md` is respected, never clobbered.

---

## Frontend

`frontend/app/digby/components/CodeSessionView.tsx` (client component, mounted
inline by `app/digby/page.tsx` — the legacy `code/page.tsx` was retired) +
`frontend/lib/api/coding.ts`.

- **Layout**: resizable left rail (projects + sessions, drag handle, width persisted
  to localStorage) · main chat · right **Overview** panel (persistent at xl, drawer
  below).
- **Overview panel**: Project info · Goal (editable) · Todos linked to the goal
  (add / cycle status / delete, progress bar). Live from `plan_update`; editable
  when idle (locked while running).
- **Chat rendering**: chronological live stream (text/reasoning/tool cards coalesced
  in arrival order), Claude-Code-style borderless tool cards, `+/-` git diff colors
  (`DiffText`), collapsible "Thinking" blocks, a "Working · Xs" elapsed timer, live
  **worker chips** (from `subagent_start`/`subagent_end`), and permission-approval
  prompts. Message list is **windowed** (last 20 + "Load earlier") to keep the DOM small.
- **Composer**: auto-growing textarea; a red **Stop** button while running.
- **Preview**: a Preview section renders the session's dev server in a sandboxed
  iframe. The backend proxies via `curl http://localhost:<port>` **inside** the
  session (`docker exec`; base64 for binary), rewriting HTML (`<base>` +
  root-absolute paths) so it loads. Iframe auth = `?token=` → path-scoped httpOnly
  cookie for sub-resources; a port denylist blocks loopback infra
  (`coding-preview.controller.ts`). The sandbox omits `allow-same-origin` by
  default (so a previewed app's JS can't read the user's token), which keeps
  SSR / plain-HTML / relative-asset apps rendering well while SPA dev servers with
  absolute JS-built asset URLs don't fully load. Set `CODING_PREVIEW_HOST` (see
  [Configuration](#configuration)) to serve previews cross-origin and unlock full
  SPA previews.
- **Sessions**: archive / unarchive (collapsible "Archived (N)" group).
- **Runs**: started via `POST /chats/:id/run` (canonical mount; `/coding/sessions/:id/run`
  remains a working alias) — prompt in the body → no URL-length limit; the client
  then opens the SSE stream in attach mode.
- **Reconnect**: reopening a `running` session attaches to the live run; a transient
  SSE drop re-attaches with backoff; terminal events reconcile from the DB.

---

## REST + SSE API reference

All under `/api/digby`. REST routes are header-auth + adult-only
(`coding.routes.ts`); the SSE stream + preview are query-token
(`digby-open.routes.ts` / `coding-public.routes.ts`).

Run control and the stream have canonical CHAT mounts — `POST /chats/:id/run` ·
`POST /chats/:id/stop` · `POST /chats/:id/steer` (`digby.routes.ts`) and
`GET /chats/:id/stream` (`digby-open.routes.ts`). The `/coding/sessions/:id/*`
forms below are compat aliases (the stream is a 308 redirect preserving the query
string). Core set:

| Method | Path | Purpose |
|---|---|---|
| GET | `/coding/github-repos` | list importable GitHub repos |
| GET | `/coding/projects` | list projects |
| POST | `/coding/projects` | import a project (`{provider, repoUrl?, name?, defaultBranch?}`) |
| DELETE | `/coding/projects/:id` | delete a project (+ worktrees) |
| POST | `/coding/projects/:id/knowledge` | "Save canvas to project" → knowledge branch commit |
| GET | `/coding/projects/:projectId/sessions` | list sessions |
| POST | `/coding/projects/:projectId/sessions` | create a session |
| GET | `/coding/sessions/running` | ids of the caller's currently-running sessions |
| GET | `/coding/sessions/:id` | get a session (+ messages, project) |
| PUT | `/coding/sessions/:id` | update `{title?, permissionMode?, archived?}` |
| DELETE | `/coding/sessions/:id` | delete a session (+ worktree, retrieval memory) |
| GET | `/coding/sessions/:id/diff` | git status + diffstat |
| POST | `/coding/sessions/:id/push` | push the branch |
| POST | `/coding/sessions/:id/pr` | open a PR (human — bypasses the verify gate) |
| POST | `/coding/sessions/:id/run` | **start a run** (`{message}` in the body; alias of `POST /chats/:id/run`) |
| POST | `/coding/sessions/:id/stop` | stop / unstick a run (alias of `POST /chats/:id/stop`) |
| POST | `/coding/sessions/:id/steer` | steer a live run (alias of `POST /chats/:id/steer`) |
| GET | `/coding/sessions/:id/plan` | get the plan (goal + todos) |
| PUT | `/coding/sessions/:id/plan/goal` | set goal (`{goal, acceptanceCriteria?}`) |
| POST | `/coding/sessions/:id/plan/todos` | add a todo (`{text}`) |
| PATCH | `/coding/sessions/:id/plan/todos/:stepId` | set todo status |
| DELETE | `/coding/sessions/:id/plan/todos/:stepId` | remove a todo |
| POST | `/coding/approvals/:approvalId` | resolve an ask-mode prompt (`{decision}`) |
| POST | `/coding/questions/:questionId` | answer an `ask_user` question |
| GET | `/chats/:id/stream?token=[&message=]` | **SSE run stream** (canonical; attach; message= starts a run, back-compat) |
| GET | `/coding/sessions/:id/stream?…` | 308 redirect to the canonical stream |
| GET | `/coding/sessions/:id/preview/:port(/*)?token=` | **live app preview** proxy (iframe) |

Newer route families (full source of truth: `coding.routes.ts`):

| Method | Path | Purpose |
|---|---|---|
| GET/PUT/DELETE | `/coding/credentials` (`/:id`) | coding CLI/API credentials (write-only values, masked list) |
| GET/POST | `/coding/dev-container/status` · `/restart` · `/tailnet/restart` | shared tailnet dev container |
| GET/PUT | `/coding/dev-container/egress` + PUT `/coding/sessions/:id/tailnet-egress` | tailnet egress policy (per-user default + per-session override) |
| GET | `/coding/cron-status` | durable cron supervision (cron_jobs + agent_runs queue counts) |
| POST | `/chats/:chatId/messages/:messageId/vault` | **one-tap "Vault this"** on the owner's own credential paste (ticket f95e1e30) — no body, no client value: the route lifts the value server-side from that persisted row (owner-only; 404 on a foreign row) |

---

## Agent tool reference

Defined in `tools.ts` (`CODING_TOOL_SCHEMA` = `BASE_CODING_TOOL_SCHEMA` +
`PLATFORM_TOOL_SCHEMA`) + the shared web tools (`tool-executor.ts`) +
`delegate`/`delegate_parallel` (`agent.ts`). "Roles" = which workers may call it
(orchestrator has all). Core set below — the full source of truth is `tools.ts` +
`roles/builtin-roles.json` (`ROLE_TOOLS` in `roles.ts`).

| Tool | Mutating | Roles |
|---|---|---|
| `read_file`, `list_dir`, `glob`, `grep`, `git_status`, `git_diff`, `git_log`, `git_show` | no | all |
| `write_file`, `edit_file`, `apply_patch`, `lsp_rename` | yes | coder, editor |
| `lsp_diagnostics`, `lsp_definition`, `lsp_references` | no | every role with `@read` (all but cross_checker) |
| `run_command` | yes | coder, editor, verifier, reviewer |
| `git_commit` | yes | coder, editor |
| `git_push`, `open_pull_request` | yes | orchestrator only |
| `update_plan` | no | orchestrator, planner |
| `verify` | executes code | coder, verifier, reviewer |
| `start_background_process`, `read_process_output`, `wait_for_process_output`, `list_processes`, `stop_process` | proc | coder |
| `search_memory`, `search_code_semantic` | no | planner, architect, explorer, web_researcher, coder, reviewer (+ orchestrator) |
| `search_engine`, `scrape_as_markdown`, `browser_task`, `web_pipe`, `youtube_pipe` | web | web_researcher (+ orchestrator; architect/explorer also get `scrape_as_markdown` + `web_pipe`) — note: a **worker's** `browser_task` runs the COMPUTER destination **camera-only** (ticket 8fe9429c: screenshots/reads allowed, click/type/key/scroll/open refused at the harness gate); the orchestrator keeps full computer use |
| `session_browser` | hosted browser (raw single-action) | orchestrator only — Digby's own pinned-Chromium container, ONE persistent context per session (cookies/localStorage survive between runs; ticket ea3ad8a8). Schema present only when `BROWSER_SERVICE_ENABLED=1`; `browser_task` (the agentic loop) routes to the same hosted browser for app-less users |
| `ask_user`, `schedule_self` | no | orchestrator only |
| `github_search_code`, `github_list_issues`, `github_get_issue`, `github_list_prs`, `gmail_search`, `drive_search`, `slack_search`, `asana_search` | no (read-only connectors) | planner, architect, explorer, web_researcher, coder, reviewer (+ orchestrator) |
| `delegate`, `delegate_parallel` | — | orchestrator only |
| `file_feedback` | platform (low-risk: dedup'd + rate-capped) | every role (+ orchestrator) |

The **platform tool set** ("Digby can use Digby" — chat/project/schedule/goal/todo/
hook management, `send_chat_message`, `start_coding_session`, `send_to_instance`,
feedback triage; `platform/platform-tools.ts` — plus, since 2026-09-08, the
**account-tool group** in `platform/account-tools.ts`: memory (`list_memory` /
`remember_fact` / `forget_fact`),
knowledge base (`list_knowledge_documents` / `add_knowledge_url` /
`add_knowledge_note`), canvases (`list_canvases` / `get_canvas` / `update_canvas`),
share links (`create_share_link` / `revoke_share_link`), Telegram (`notify_user`
push + the read-only `telegram_connect_link`, which returns the in-app
Integrations connect page — never the bearer token), per-chat standing
instructions (`set_chat_instructions`) and `get_account_overview`) is appended to
`CODING_TOOL_SCHEMA`, so the orchestrator gets it too; workers get only
`file_feedback`. Gating matches chat: reads are never gated, non-consequential
mutations follow the session's permission mode like every other mutating tool
(`remember_fact`, `forget_fact`, `set_chat_instructions` and `add_knowledge_url`
additionally require a REAL user turn — a machine-fired run on injected text may
not plant memory, prompts or RAG; knowledge ingestion is capped 10/hour per chat
+ 50/day per user), and the consequential ones (`create_share_link`
— like `schedule_message`) need a user-turn-anchored
confirmation. The **never-autonomous set** (`set_chat_autonomy`,
`create_share_link`; `NEVER_AUTONOMOUS_TOOLS` in platform-tools.ts) additionally
takes NO auto-mode bypass, no ChatAutonomy grant and no implicit parent→child
path: a coding session ingests untrusted ticket text, and those tools change the
account's security posture — with TWO authority-neutral exceptions for
`set_chat_autonomy` (both fail-closed): the 9341e862 non-widening SELF-request,
and the eb4337fe scoped supervisor DELEGATION (a supervisor-class granter
granting a same-owner supervised lane within its own effective tools/cap;
source 'machine_delegated'; kill switch `AUTONOMY_DELEGATION_DISABLED=1`).
`notify_user` is the one push that works unattended
(Redis-capped 30/day per user + 5/hour per chat; the user's OWN linked Telegram
only). The user-wide `list_schedules` /
`cancel_schedule` / `update_schedule` are platform-owned (the coding schema's
per-session `schedule_self` is the coding-side counterpart; `schedule_message`'s
`chatId` is optional since 2026-09-08 and defaults to the current chat).

**User approval rules** (SUP-1, `action-rules/`; user guide:
[APPROVALS.md](APPROVALS.md)). Every consequential call above, every connector
write below, every user-MCP write and the ask-only destructive tools pass the
person's rules (Account → Approvals) at their dispatch seam:
`action-rules/action-gate.ts` resolves today's decision (`builtin`) against the
person's per-category / per-tool rule, their plain-language custom rules
(deterministic matcher, then the Utility seat as judge; fail-closed, never on
a ghost chat), the admin's `action_rules_policy` floors and — before a public
post — the content check (`content-check.ts`: the shared secret scanner + a
PII set + a fail-open review call). Allow lowers a card only on a fresh human
turn in chat / Auto mode and never for payments, deletes, public sharing or
access/security (`NEVER_AUTO_APPROVABLE_CATEGORIES`); Ask stages a
`pending_confirmations` row carrying `triggeredBy`; Hand off answers with the
draft and a link and executes nothing. No rules → the built-in decision,
byte-identical (`action-policy.test.ts`).

**Connector tools** (`coding-integrations.ts`) give the agent the same
integrations as chat Digby (GitHub / Google / Slack / Asana) — but as *callable
tools* rather than chat's intent-injection. They wrap the existing per-user MCP
clients (`github/`, `google/`, `slack/`, `asana/`), are read-only, and degrade
gracefully to a "not connected" message.

`edit_file` / `write_file` return a compact `+/-` hunk so the UI shows diff colors.

**Writes never follow a symlink out of the worktree.** `write_file` resolves
the target (or its nearest existing parent) to a real path inside the
worktree, then checks every not-yet-existing segment below it with `lstat`: a
symlink there, dangling or looping, is refused, even when it would point
inside ("write the target path directly"). The write itself creates the parent
directories, re-checks the path, and opens the file with `O_NOFOLLOW`, so a
link planted by a background process between the check and the write is
refused too. `edit_file`, `apply_patch` and `lsp_rename` edit existing files
through their real path and write with `O_NOFOLLOW` as well. The one residual:
an intermediate directory link planted before the parent directories are
created can leave an empty directory outside the worktree, never file bytes.

**`run_command` results lead with a verdict** (`[command OK]` or
`[command FAILED — exit N]`) and end with the exit marker. Every exec backend
(the session container, the host, ssh / kubernetes / remote runner, a local
checkout) appends `[exit: N]` as the last line of stderr when a command did
not exit 0: a command killed at its timeout is `124` (`[exit: 124 — timed
out]`), one that never ran is `126`. The verdict reads that last marker, not
an earlier one the command printed itself, and fails closed: only an exact
`[exit: 0]`, or no marker at all, is OK. A non-numeric marker or a lost exit
code (a background-rail exit file read empty, a remote target that never
returned its result) is FAILED (`exit-marker.ts`).

**`apply_patch`** (ENG-14, `apply-patch.ts`) is the multi-hunk sibling of
`edit_file`: several exact-match replacements in one call, in one file or
across files.

```json
{ "edits": [
  { "path": "src/a.ts", "hunks": [ { "old_string": "const a = 1;", "new_string": "const a = 2;" },
                                   { "old_string": "return a;",    "new_string": "return a * 2;" } ] },
  { "path": "src/b.ts", "hunks": [ { "old_string": "import { a }", "new_string": "import { a, b }" } ] }
] }
```

- **Format:** exact-match hunks (`old_string` / `new_string`, the same contract
  and miss diagnostics as `edit_file`), not a unified diff — a diff makes the
  model reproduce line numbers and hunk headers exactly, and a fuzzy applier
  then guesses where to land.
- **Order:** hunks apply in order; each `old_string` must occur exactly once in
  the file *as it stands after the earlier hunks*, and may not touch text an
  earlier hunk wrote (`overlaps hunk N` — hunks never edit each other's output).
- **Atomic:** every hunk of every file is checked before anything is written.
  Any failure means nothing is written, and the error lists each failing file +
  hunk (`hunk 2/3 (hunks[1])`) + reason: not found (with `edit_file`'s miss
  hint), not unique (with the occurrence lines) or overlap. A write that still
  fails midway restores the files already written.
- **Safety:** the same helpers as `edit_file`: worktree confinement, symlink
  escape refusal, the root-path guard, permission-mode gating, the root-owned
  file heal. On top of that, the target must be an existing regular text file
  (binary and non-UTF-8 files are refused), at most 2 MB before and after (the
  checkpoint bound, so the patch stays undoable). At most 20 files and 100 hunks
  per call; one file per `edits` entry.
- **Checkpoint:** every touched file is snapshotted before the first write, all
  at the call's step, so one `rewind_to_step` undoes the whole patch.
- **Result:** `Patched N files (M hunks, +A −R)`, one line per file, and a
  `+/-` preview capped at 4,000 chars (`git_diff` shows the whole change).
  Post-edit hooks and diagnostics run per file, as for `edit_file`.
- **Who gets it:** it is in the `@write` group, so only roles with
  `writesWorktree` (built-in coder and editor) can be granted it.

### Language server

The coding agent asks a real language server about code (ENG-13,
`backend/src/modules/digby/coding/lsp/`) instead of only searching text and
running lint / typecheck after edits.

| Tool | Mutating | What it returns |
|---|---|---|
| `lsp_diagnostics {path?}` | no | errors + warnings for one file, or (no path) for the files edited this run: `path:line:col severity message [source code]`, errors first, at most 50 lines |
| `lsp_definition {path, line, column}` | no | where the symbol is defined, each location with a one-line excerpt |
| `lsp_references {path, line, column, limit?}` | no | every reference (declaration included), sorted, one-line excerpt each; `limit` 50 by default, 200 at most |
| `lsp_rename {path, line, column, newName}` | yes | `Renamed X → Y in N files (M edits)`, then one `- path: k edits` line per file |

- **Positions** are 1-based lines and 1-based *character* columns (what a person
  counts in the line `read_file` shows); the client converts them to the
  protocol's 0-based UTF-16 offsets, so an emoji before a symbol is one column.
- **Locations** are confined to the worktree. A location outside it (a bundled
  `lib.d.ts`, a site-packages stub) is listed as `[external] <file name>:line:col`,
  never with its host path. A symlink inside the worktree that resolves outside it
  counts as external.
- **Languages**, by file extension: TypeScript / JavaScript (`.ts .tsx .mts .cts
  .js .jsx .mjs .cjs`) through `typescript-language-server --stdio`, and Python
  (`.py .pyi`) through `pyright-langserver --stdio`. The server binary is always
  the sandbox's own (on `PATH`), never one from the repository.
- **TypeScript library.** typescript-language-server prefers the repository's
  own `node_modules/typescript` and falls back to the TypeScript bundled next to
  it in the runner image. Running the repository's TypeScript means running the
  repository's code, so a **plan-mode** run pins the bundled TypeScript (and
  restarts a server that was using the repository's). Automatic type acquisition
  is always off (it would run npm installs).
- **Degradation.** When no server is available (the default `node:20` runner has
  none, the binary is missing, the server crashes at startup or times out, or
  `LSP_DISABLED=1`), every tool answers
  `language server not available for <lang> (<why>) — continue with grep / read_file / verify.`
  The answer is cached for 5 minutes per session and language, so a missing
  binary is not re-spawned on every call, and the run carries on.

**`lsp_rename` and `apply_patch`'s guarantees.** The server answers a rename with
a WorkspaceEdit. `lsp/workspace-edit.ts` turns it into a plan before anything is
written: only `file://` targets inside the worktree, no file create / rename /
delete operations, no file named twice, no overlapping ranges, every range inside
its file. Each target then goes through `edit_file`'s `resolveRealInside`
(worktree and symlink confinement) and `apply_patch`'s target loader (an existing
regular UTF-8 text file of at most 2 MB, before and after). A file open on the
server whose disk content changed since (a `run_command` edit, say), or whose
version differs from the edit's, is refused as stale. Then the rename goes to
the **same write phase as `apply_patch`** (`tools.ts commitStagedTextWrites`):
every file is snapshotted at the call's step (one `rewind_to_step` undoes the
whole rename), written all-or-nothing (a mid-write failure restores the files
already written), and gets the `file_changed` event, the diagnostics sink and the
repo's post-edit hooks. Any refusal reads `Tool lsp_rename failed: … — NOTHING
was written`. `lsp_rename` is in `MUTATING_TOOLS`, so plan mode blocks it and ask
mode asks first; the three queries are reads and run in plan mode.

**In the loop.** After `edit_file`, `write_file`, `apply_patch` or `lsp_rename`
on a supported file, when a server is **already running** for that language, the
edit's result gains the server's **new errors** for the edited file (not
warnings, and not errors the file already had before the edit):

```
[language server] 1 new error after this edit:
  src/a.ts:12:7 error Type 'string' is not assignable to type 'number'. [typescript 2322]
```

At most 5 errors are shown (the rest are counted), and the edit waits at most
about 1.5 s for fresh diagnostics. An edit never starts a server. With no server
running, the result and the existing typecheck / lint pass
(`edit-diagnostics.ts`) are exactly what they were. When a server runs,
`read_file` also sends it the file it read.

**Protocol and lifecycle** (`lsp/framing.ts`, `lsp/client.ts`, `lsp/session.ts`,
`lsp/transport.ts`; no npm dependency):

- JSON-RPC 2.0 with `Content-Length` framing over the server's stdio, decoded
  incrementally (split chunks, several messages per chunk). Bytes before a header
  (a shell banner) are skipped; a body over 16 MB is discarded without being
  buffered. Requests time out (30 s; `$/cancelRequest` is sent). The client
  answers the server's own requests (`workspace/configuration`,
  `client/registerCapability`, …) and refuses `workspace/applyEdit`: edits only
  reach the worktree through `lsp_rename`'s checked path.
- **One server per (session, language)**, started by the first `lsp_*` call that
  needs it, shared by the run and its workers. `initialize` carries the worktree
  as the root and must answer within 20 s; `initialized` follows. Files are opened
  (`didOpen`) when a tool needs them and updated with full text (`didChange`)
  when they change; at most 100 open documents per server (the oldest is closed),
  and only a hash of each is kept. `publishDiagnostics` is kept for at most 500
  files and 200 diagnostics per file; stderr keeps an 8 KB tail.
- **Shutdown**: after 10 minutes idle; when the last run holding the session ends
  (the orchestrator's run end); when the process-wide cap (`LSP_MAX_SERVERS`,
  default 6) needs the slot (least recently used first); and when the backend
  exits. Each is `shutdown` → `exit`, then a kill after a 1.5 s grace. A crashed
  server is forgotten and the next call starts a fresh one.
- **Where it runs.** In container mode: `docker exec -i -w <worktree> <session
  container> bash -c <start script>` — the same container and uid as
  `run_command`, with no credential env. The start script puts the session's
  user-bin dirs on `PATH`, exits 127 with a marker when the binary is missing
  (read as "not installed"), and prints the server's in-container pid so a hung
  server can be killed inside the container. `initialize.processId` is null
  there (our pid means nothing across the container boundary). In local mode the
  same script runs on the host in the worktree, with a scrubbed env and its own
  process group; `processId` is the backend's pid, so a server exits if the
  backend dies. Container mode with no container refuses, like the session shell.
- **Tool groups.** The four tools are the lazily loaded `lsp` group
  (`tool-groups.ts`), not the always-on core; a by-name call loads the group.

**Who gets them.** The three queries close the `@read` role group, so every
role with `@read` (all built-ins except cross_checker) can use them; `lsp_rename`
is in `@write`, so only `writesWorktree` roles (built-in coder and editor) get it.

**Runner image.** `docker/images/coding-runner` installs typescript-language-server
5.3.0, TypeScript 6.0.3 (the bundled library) and pyright 1.1.414 from
sha512-pinned npm registry tarballs; see `docker/images/README.md`.

---

## Configuration

Env (backend):

| Var | Default | Effect |
|---|---|---|
| `CODING_CONTAINER_MODE` | off | `1` → per-session Docker container for shell tools (else in-process bash) |
| `CODING_RUNNER_IMAGE` | `node:20` | container image |
| `CODING_DEV_CONTAINER_MEMORY` | `12g` | memory ceiling for the shared per-user dev container (raised from `4g` — tickets db25c401/5a4e47ce; main shipped the `12g` raise, this knob makes it tunable). Running legacy containers are live-GROWN to this via `docker update` on ensure (never shrunk). Per-session containers stay `2g` (host oversubscription at worker concurrency). |
| `CODING_WORKSPACE_VOLUME` | `crossmodel_coding_workspaces` | shared workspace volume |
| `DASHSCOPE_API_KEY` | — | embeddings for `search_memory` (keyword fallback if unset) |
| `CODING_PREVIEW_HOST` | — | dedicated cross-origin preview host (see below); unset → same-origin preview |
| `LSP_DISABLED` | off | `1` → no language servers: every `lsp_*` tool answers "not available", edits never consult a server |
| `LSP_MAX_SERVERS` | `6` | process-wide cap on running language servers (least recently used is stopped first) |
| `LSP_TSSERVER_MAX_MEMORY_MB` | `3072` | tsserver heap cap handed to typescript-language-server |

Frontend: `NEXT_PUBLIC_CODING_PREVIEW_HOST` must match `CODING_PREVIEW_HOST` (it's baked into the client build).

Per-user (`user_preferences`): `codingModel` (stored default `glm-5.2` — a legacy
alias that `normalizeCodingModel` resolves to **`glm-5.3`**, today's effective
coding default), `codingPermissionMode`.
Per-project (`.digby/config.json`): `commands`, `verify` chain, `loop.*` (incl.
`gatePullRequest`), and an optional `hooks` section (repo-level `postEdit` /
`preCommand` rules — `coding/repo-hooks.ts`; a starter `postEdit` section is
scaffolded only when the repo root declares *and* resolves the formatter/linter
it names).

`verify[]` entry shapes (the tt-rd defect, dispatched 2026-10-01 23:49Z — a
hand-authored object-form chain was silently emptied before #1202): each entry
is either a bare **string** — the key into `commands.*` (`"verify": ["typecheck", "test"]`) — or an **object** `{name?, command?}`. Resolution order
per entry: `commands[name]` wins (a matching name re-points every surface with
one edit to `commands.*`); else the entry's own inline `command` runs (a
nameless inline command is reverse-mapped to its `commands.*` key when the
exact command text matches one, so `only:['test']` still selects it); else the
entry is skipped. Unknown keys and null-valued commands do not error — the
entry is just not runnable. `config.verify` absent or empty falls back to
`['typecheck','lint','test']` — but only when the config *parses*: a config
`readDigbyConfig` cannot parse resolves to an EMPTY chain instead
(`resolveVerifyChain` returns `[]` at :121 before the :123 fallback fires, so
the tool answers "No verify chain configured" — see FRAMEWORK_BACKLOG DW-2).
There is **no** `verified` or `docsHash` input:
`unverified` is only a *result* flag (`stages.some(s => s.skipped)`), never a
discovery gate.

### Dedicated cross-origin preview host (optional — full SPA previews)

By default the live preview is served **same-origin** and the iframe sandbox omits
`allow-same-origin`, so a previewed (possibly third-party) dev server's JS cannot
read the user's token from `localStorage`. The tradeoff: SPA dev servers that build
absolute asset URLs or use `localStorage` don't fully render.

To unlock full SPA previews, serve previews from a **dedicated origin** so the frame
is structurally isolated from the app (its JS runs on a different origin and can't
reach the app's `localStorage`), which lets the iframe safely use `allow-same-origin`:

1. **DNS**: add `preview.digby.ai` (an A/CNAME to the same EC2).
2. **TLS**: issue a cert covering it (or a wildcard `*.digby.ai`).
3. **nginx**: a server block for `preview.digby.ai` that proxies **only** the preview
   path to the backend, preserving the path:
   ```nginx
   server {
     server_name preview.digby.ai;
     # … TLS …
     location /api/digby/coding/ { proxy_pass http://127.0.0.1:<active-backend-port>; }
     location / { return 404; }
   }
   ```
4. **Env**: set `CODING_PREVIEW_HOST=preview.digby.ai` (backend) **and**
   `NEXT_PUBLIC_CODING_PREVIEW_HOST=preview.digby.ai` (frontend build), then redeploy.

With it set, the backend swaps `X-Frame-Options: SAMEORIGIN` for
`Content-Security-Policy: frame-ancestors <app origin>` (so only the app may frame it),
issues the `dcp` auth cookie as `SameSite=None; Secure` (embedded cross-origin
sub-resources), and the frontend points the iframe at the preview host with
`allow-same-origin`. HMR websockets still need the dev server to accept the proxied
host; that remains best-effort.

### Harness git subprocess hardening (`harness-git.ts`)

Worker-process `git` invocations (`workspace.service.ts`, `tools.ts`, `code-index.service.ts`,
`deliverable-handoff.ts`, `unpushed-commits.ts`, `secret-path-guard.ts`, `worktree-files.ts`,
and `worktree-snapshot.service.ts`) operate on repositories writable by the coding session.
Every harness call runs with a minimal scrubbed environment via `harnessGitEnv` / `harnessGitConfigEnv`:

- Repository hooks, fsmonitor, custom ssh commands, credential helpers, signing, external diff/textconv
  drivers, `.gitattributes` filters, merge drivers, proxies, and `ext::` protocols are disabled last via
  `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*` (and `--no-ext-diff --no-textconv` on
  diff-family commands).
- Repository discovery ceiling respects `GIT_CEILING_DIRECTORIES` so probes never ascend out of the
  workspace or test fixture root.
- Remote pushes and fetches (`harnessGitRemoteInvocation` / `gitRemote`) keep credentials out of URLs
  and `.git/config`, passing them exclusively via host-scoped `http.<origin>.extraHeader` while
  blocking hostile `url.*.insteadOf` / `pushInsteadOf` rewrites.

---

## Extending Digby Code

**Add a worker role** — for one instance, an admin adds a custom role (see
[Worker roles](#worker-roles-definitions-admin-overrides)); no code change. To ship a new built-in: add the
definition to `roles/builtin-roles.json`, its name to `BUILTIN_ROLE_NAMES`
(`roles/role-registry.ts`), and the role to the parity fixture
(`roles/__fixtures__/pre-eng8-roles.snapshot.json`). It is listed in
`orchestratorRoleGuidance()` and the `delegate` enum automatically. Add a test in
`roles.test.ts` asserting its tool policy.

**Add an agent tool** — add a schema to `CODING_TOOL_SCHEMA` (`tools.ts`), a `case`
in `executeCodingTool`, and (if mutating) add it to `MUTATING_TOOLS`. To grant it to
workers, first add it to the worker catalog (`WORKER_TOOL_CAPABILITIES` in
`roles/role-schema.ts`, with the posture it needs), then list it in
`roles/builtin-roles.json`; a definition naming a tool outside the catalog fails
validation. Give it a frontend icon/summary in
`components/code-transcript.tsx` (`toolIcon`/`toolSummary`).

**Add an SSE event** — `emit('my_event', data)` in `agent.ts`/`tools.ts`; handle
`type === 'my_event'` in `connectStream` (`components/CodeSessionView.tsx`). Worker
emits are `subagent:`-prefixed.

**Add a REST endpoint** — controller method in `coding.controller.ts` + route in
`coding.routes.ts` (auth) or `coding-public.routes.ts` (query-token). Add a client
method in `lib/api/coding.ts`.

**Persist per-session state** — use `memory/context-store.ts` (`storeGet`/`storePut`)
with a `[sessionId, 'your-namespace']` key; no migration needed.

---

## Testing

Jest (ts-jest). Coding suite: `npx jest src/modules/digby/coding` (from
`backend/`). Notable specs: `roles.test.ts` (tool policies), `roles/roles.parity.test.ts`
(built-ins identical to the pre-ENG-8 values), `roles/role-schema.test.ts` +
`roles/coding-roles.routes.test.ts` (definition schema, ceiling, overrides),
`agent-roles.eng8.test.ts` (delegation resolves every role), `live-runs.test.ts`
(reattach/cancel), `apply-patch.test.ts` / `tools.apply-patch.eng14.test.ts` /
`agent-apply-patch.eng14.test.ts` (the patch tool: atomicity, safety, checkpoints,
role gating, a worker using it), `lsp/*.test.ts` / `tools.lsp.eng13.test.ts` /
`agent-lsp.eng13.test.ts` / `agent-lsp-wiring.eng13.test.ts` (the language-server
client against a fake server in `lsp/__fixtures__/fake-lsp-server.js`: framing,
lifecycle, degradation, rename atomicity and checkpoints, post-edit errors, role
gating; `lsp/lsp.integration.eng13.test.ts` runs against real servers and skips
when they are not installed), `compaction.test.ts` (safe cut), `coding-memory.test.ts`
(3-tier format), `loop-goal-monitor.test.ts`, `tools.test.ts` (path-escape +
mutating classification), `scaffolding.service.test.ts`. Tests that transitively
import env-touching modules mock `../memory/context-store`, `./coding-retrieval.service`,
and `../../../utils/utility-llm`.

---

## File map

```
backend/src/modules/digby/coding/
  agent.ts                    orchestrator + worker loop, delegate(_parallel), compaction hook
  roles.ts                    worker-role facade (ROLES / ROLE_TOOLS / roster)
  roles/builtin-roles.json    the nine built-in worker role definitions
  roles/role-schema.ts        definition schema, tool groups + catalog, posture ceiling
  roles/role-registry.ts      built-ins + admin overrides → the active registry
  roles/coding-roles.*        admin store, routes and controller (/admin/coding-roles)
  coding-model.ts             model resolution + streaming turn
  tools.ts                    coding tool schemas + executor + permission gate
  apply-patch.ts              apply_patch parse / plan / render + target checks (I/O in tools.ts)
  binary-sniff.ts             text-vs-binary test (Files tab viewer + apply_patch)
  lsp/                        language-server client (ENG-13): framing, client, session lifecycle,
                              transport, WorkspaceEdit → patch, the lsp_* tools
  plan.service.ts             GOAL: plan/todos
  verify.service.ts           LOOP: verify chain
  verify-state.ts             per-session verify pass (PR gate)
  process.service.ts          MONITOR: background processes
  live-runs.ts                in-memory run registry (reattach + cancel)
  coding-memory.service.ts    3-tier memory
  coding-retrieval.service.ts session RAG (offload + search_memory)
  scaffolding.service.ts      AGENTS.md + .digby scaffolding
  workspace.service.ts        git worktrees
  container.service.ts        per-session Docker + idle reaper
  approval-registry.ts        ask-mode approvals
  coding.controller.ts        REST (projects/sessions/plan/stop)
  coding-stream.controller.ts SSE run (start/attach/orphan) + executeRun
  coding.routes.ts / coding-public.routes.ts   routes
  *.test.ts                   unit tests
frontend/
  app/digby/components/CodeSessionView.tsx   the Code UI (mounted by app/digby/page.tsx)
  app/digby/components/code-transcript.tsx   tool cards (toolIcon/toolSummary)
  lib/api/coding.ts                               API client
  components/ui/custom/resize-handle.tsx          resizable-rail handle
```

See also: [`ARCHITECTURE.md`](./ARCHITECTURE.md),
[`SELF_HOST.md`](./SELF_HOST.md).
