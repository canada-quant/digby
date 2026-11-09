# Supervisor MAX-REASONING invariant

> Owner ask 2026-11-09 (fleet scope): *"Fleet Supervisor and Project Supervisor must
> ALWAYS use the maximum reasoning effort supported by whichever model is selected for
> those roles, including fallbacks. No decision-model or A/B path may reduce them."*
> Canonical code: `backend/src/modules/crossmodel/coding/supervisor-max-effort.ts`
> (tests: `supervisor-max-effort.test.ts`; probe contract:
> `model-endpoints/model-roles.probe-shape.test.ts`).

## Why a seam, not a setting

Four independent seams could each lower the reasoning effort of a supervisor lead
turn, and **three of them were live on a supervisor turn** before this change:

| Seam | Where | Reached a supervisor? | Before |
|---|---|---|---|
| `wake_effort` act | `platform/wake-effort.ts` → `effortProviderExtra` | yes (machine wake) | lowered built-in glm/deepseek to `high`; `chatKind` (`fleet_supervisor` / `project_supervisor`) rode the decision but **nothing consumed it** |
| `CHAT_HUMAN_TURN_EFFORT` (default `high`) | `chat-agent/human-turn-effort.ts` | yes (an owner turn IS a human turn) | lowered built-in glm/deepseek to `high` on the latency cut |
| lead-effort A/B cap | `human-turn-effort.ts leadEffortArm` → `coding/effort-cap.ts` | yes (armed for a supervisor owner turn — only an escalation/stakes plan excluded it) | ~half of supervisor owner turns reasoned at `high` by a stable hash; **the only path that reached a custom-endpoint seat** |
| machine-firing cap | `coding/machine-firing-effort.ts` | no (coding path only) | n/a |

Flipping `wake_effort` act→off by hand fixes **one** of them and leaves the other two
live — that is a settings write, not a safeguard. This module is the safeguard.

## What it does

One role-scoped guarantee applied at the single seam **every serving provider passes
through** — `applyRunProviderExtras` in `coding/agent.ts`, which all eight failover swap
sites call (pre-run 429 cooldown, invalid-request latch, per-turn 429/5xx/billing,
content-filter, deterministic invalid-request, unreachable host, coding transient chain).
It runs **after** every lower-only cap, so no cap — present or future — can win.

For the two supervisor roles it asks for each selected model's **highest SUPPORTED**
setting, from that model's documented capability:

| Selected model | Sent | Basis |
|---|---|---|
| `glm-5.3`, `glm-5.3-flash`, `deepseek-flash` | `reasoning_effort: 'max'` | vendor-documented `low\|high\|max` |
| `kimi-k3`, `kimi-k2.6` | `reasoning_effort: 'max'` **sent explicitly** | `platform.kimi.ai` accepts `low\|high\|max` (default max). The built-in entry OMITS it and leans on the server default — sending it is what makes the highest setting observable |
| `qwen3.*` (DashScope) | `enable_thinking: true` | this family documents **no** `reasoning_effort`; its documented reasoning switch is the thinking toggle. Highest supported = thinking ON — never an invented param |
| custom endpoint `label:model` | `reasoning_effort: 'max'` | the shape `customEndpointEffortExtra` already sends for `auto`/`supported` |
| endpoint flagged `reasoningEffort:'unsupported'` | **nothing** | an admin opt-out is a capability statement; sending there 400s the whole turn |
| a latched effort (provider's own 400 answer) | that rung | `xhigh`/`high`/`medium`/`low`; `none` when effort cannot ride with tools; nothing for `omit` |
| unknown built-in | **nothing** | never guess a parameter |

Unrelated keys of the extra (`max_tokens`, `thinking`, `temperature`, …) are preserved.

## What stays the same

- **Every other chat/agent role is byte-identical.** `mergeSupervisorMaxEffort` returns
  the *same object reference* for a non-supervisor role; the negative controls in the
  test suite pin this for `chat_orchestrator`, `chat_quick`, `coding_default`,
  `double_checker`, `helper` and for the admin probe on an ordinary seat.
- **The owner's safe-fallback ruling for non-supervisor chats stands.** No seat was
  re-pointed, no model id changed; only what the two supervisor seats *ask for*.
- **Model seats are untouched.** The fix is not a way to hide the effort bug by
  swapping models.

## Call-shape evidence

`test_model_role` (admin → Endpoints → Model roles → Test) now composes the same
mapping, so its `callShape` reports the request the RUN would send rather than the bare
seat default. A supervisor seat reads:

```
… request shape: 212 tool(s), reasoning_effort=max — supervisor max-reasoning invariant: reasoning_effort="max"
```

and an ordinary seat's line is unchanged. This closes the exact gap that opened the
ticket: a healthy `kimi-k3` supervisor used to read `reasoning_effort=omitted`.

## Kill switch

`SUPERVISOR_MAX_EFFORT_DISABLED=1` restores the pre-2026-11-09 shape byte-for-byte
(useful to A/B the cost of a max-effort supervisor fleet). It is a *diagnostic* switch;
leaving it on re-exposes the reductions this invariant exists to prevent.

## Known residuals

- A provider that **rejects** the value still steps down reactively through
  `nextReasoningEffortAfterRejection` (max → the rung the error names → …). That is the
  provider's own capability answer, not a framework reduction, and the latch keeps the
  learned rung for the process lifetime.
- The invariant covers the **lead seat** of a supervisor turn (the seat these chats
  run on). Checkers and council colleagues are separate seats with their own rules, and
  supervisors do not run a checker (`withoutSupervisorChecker`).