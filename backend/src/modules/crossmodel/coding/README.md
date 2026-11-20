# `coding/` — Digby Code backend

Agentic coding for Digby AI (rendered inline in the main chat page via CodeSessionView; the legacy /crossmodel/code page was retired in the Session UI Convergence C3 work). An orchestrator-worker
multi-agent that builds/fixes code in an isolated per-session git worktree +
Docker container and streams its work over SSE.

**Full docs:** [`docs/DIGBY_CODE.md`](../../../../../docs/DIGBY_CODE.md)

## Where to start

| I want to… | Look at |
|---|---|
| Understand the run loop | `agent.ts` (`agentLoop`) |
| Add/adjust an agent tool | `tools.ts` (`CODING_TOOL_SCHEMA` + `executeCodingTool`) |
| Add/adjust a worker role | `roles/builtin-roles.json` (definitions) + `roles/role-schema.ts` (schema, tool catalog, ceiling); admins override per instance (`roles/coding-roles.service.ts`) |
| Add a tool or behaviour WITHOUT editing core files | an instance plugin (`../plugins/`, docs/PLUGINS.md): hooks before/after tool and model calls + declarative tools, installed by the admin in `DIGBY_PLUGINS_DIR` |
| Change how runs stream / reattach | `coding-stream.controller.ts` + `live-runs.ts` |
| Change REST endpoints | `coding.controller.ts` + `coding.routes.ts` |
| Goals / todos | `plan.service.ts` |
| Verify loop / PR gate | `verify.service.ts` + `verify-state.ts` |
| Background processes | `process.service.ts` |
| Memory (3 tiers) | `coding-memory.service.ts` |
| Retrieval (`search_memory`) | `coding-retrieval.service.ts` |
| Context compaction | `compaction.ts` |
| Worktrees / containers | `workspace.service.ts` / `container.service.ts` |
| Local checkout via the Digby CLI (ENG-12) | `client-workspace.ts` (adapter + run gate), `client-workspace-tools.ts` (tools), `code-cli.controller.ts` / `code-cli.routes.ts` (API); docs/DIGBY_CODE_CLI.md |
| Where commands run (Docker / local / SSH / Kubernetes / remote runner), network-off, sandbox runtime | `workspace/` — the `Workspace` interface (`types.ts`), the factory (`index.ts`), one file per target; docs/WORKSPACES.md |
| Project scaffolding | `scaffolding.service.ts` |

## Invariants (don't break these)

- **Tool policy per role** (`roles/builtin-roles.json`, validated by `roles/role-schema.ts`): read-only roles never mutate the worktree;
  `git_push`/`open_pull_request`/`delegate` are orchestrator-only; workers are depth-1.
  The same ceiling binds admin overrides and custom roles (ENG-8) — the schema refuses a definition past it.
  A role-scoped worker's paired-device access is **camera-only** (ticket 8fe9429c):
  its `browser_task` COMPUTER handoff and any `computer_task` session can screenshot
  and read the screen but never click/type/press keys/quit apps — enforced at the
  computer-loop dispatch gate (`computerInputMode: 'observe'` on the worker's
  `ToolCache`), so an observation sub-agent can't kill a running transfer again.
- **Safety** (`tools.ts` `checkPermission` + the system prompt): stay in the worktree
  (`resolveInside`), no `rm -rf`/force-push/history-rewrite, never exfiltrate secrets.
- **Plugin hooks never loosen a guard** (ENG-9, `../plugins/plugin-hooks.ts`): a hook can deny or
  rewrite a call (re-validated against the tool schema, then judged by every guard with the new
  arguments) but has no "approve"; `afterToolCall` changes only the model-facing text (receipts and the
  evidence haystack keep the real result). No plugin ⇒ the run is byte-identical (`agent-plugins.eng9.test.ts`).
- **Reserve the run slot synchronously** (`startLiveRun` before any await) to avoid a
  double-start race.
- **Best-effort side-channels**: memory/retrieval/scaffolding failures are swallowed —
  a session must always reach `ready` and a run must never crash on them.
- **Everything degrades**: container off → in-process bash; embeddings off → keyword
  retrieval; no verify chain → no PR gate (don't gate what can't run).
- **A client-workspace session never touches a server workspace** (ENG-12): no worktree
  provisioning, no container, no harness shell on the user's machine; ops go only to the
  CLI that started the run, while it is connected; a lost client stops the run.

## Tests

`npx jest src/modules/crossmodel/coding` (from `backend/`).
