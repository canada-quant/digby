# Runtime Diagnostic & Rollback Switches

This reference documents optional runtime rollback flags read by the backend for serving-plan routing, seat resilience, web-pipe batching, quick-lane tuning, video generation, and worker drain safety. Operators do not need to set any of these in `selfhost.env` during normal operation; all default to enabled (`0`/unset).

> **Compose forwarding status (PR #183 review, finding 2):** none of the flags below are forwarded by any shipped `docker-compose*.yml` — every shipped compose is an explicit env allowlist with no `env_file:`, so a name a compose does not list never reaches a container. Setting any of these in `selfhost.env` therefore has **no effect** on the shipped stacks until the composes forward them. Each flag is registered in [`switch-registry.ts`](../backend/src/modules/crossmodel/platform/switch-registry.ts) with a `notForwarded` marker saying exactly this; forwarding the selfhost stack composes (`docker-compose.selfhost.yml` / `.published.yml` / airgap) is the tracked follow-up and is deliberately outside the review follow-up itself (compose files are a security-sensitive path there).

| Environment variable | Subsystem | Effect when set to `1` |
| --- | --- | --- |
| `SERVING_PLANS_DISABLED` | Model Endpoints | Disables Serving Plans failover resolution and falls back to static seat overrides. |
| `PLAN_KEY_TEST_AUTH_PROBE_DISABLED` | Model Endpoints | Leg-test path: the probe request still runs, but its verdict is no longer consulted. Register path: the probe is skipped entirely. |
| `PLAN_ROW_DIRECT_LEG_DISABLED` | Model Endpoints | Disables direct-leg escalation on Serving Plan rows. |
| `NONCHAT_PLAN_HOLD_SKIP_DISABLED` | Model Endpoints | Re-enables plan-hold waiting for non-chat background calls. |
| `CATALOG_PLAN_HOLD_DISABLED` | Model Endpoints | Disables catalog-level plan quota hold tracking. |
| `CAPABILITY_SEAT_CHAIN_DISABLED` | Model Roles | Disables capability-derived fallback seat chains. |
| `SEAT_QUOTA_HOLD_EXEMPT_DISABLED` | Model Roles | Removes quota-hold exemption on explicit fallback seats. |
| `CUSTOM_ENDPOINT_FIRST_BYTE_DISABLED` | Seat Call | Disables first-byte stall cutoff on custom OpenAI-compatible endpoints. |
| `REASONING_PASSBACK_THINKING_OFF_DISABLED` | Seat Call | Disables stripping reasoning passback on thinking-off seats. |
| `SEAT_FALLBACK_SAME_MODEL_HOP_DISABLED` | Seat Breaker | Disables skipping same-model fallback hops after a quarantine trip. |
| `WORKER_SEAT_FAILOVER_DISABLED` | Coding Worker | Disables worker-level automatic failover across quarantined seats. |
| `WEB_PIPE_BATCH` | Web Pipe | Mode override for programmatic `web_pipe` batching: `observe` or `serial` serializes the batch; anything else — including unset — keeps the default parallel `apply` mode. It is a mode string, not a `0`/`1` flag. |
| `WEB_PIPE_BATCH_DISABLED` | Web Pipe | Disables `web_pipe` batch execution. |
| `WEB_PIPE_BATCH_PARALLEL_DISABLED` | Web Pipe | Serializes `web_pipe` batch calls instead of running them in parallel. |
| `WEB_PIPE_DEADLINE_DISABLED` | Web Pipe | Disables per-batch wall-clock deadline enforcement. |
| `WEB_PIPE_PAGE_RECALL_DISABLED` | Web Pipe | Disables short-TTL page recall caching across `web_pipe` fetches. |
| `QUICK_LANE_NO_THINK_DISABLED` | Chat Agent | Disables fast no-think routing on quick-lane turns. |
| `VIDEO_GENERATION_DISABLED` | Media | Ops kill switch (withdraws a capability, restores nothing): turns off the video generation tool and REST endpoint (default `unconfigured`). |
| `WORKER_CLAIM_DRAIN_GUARD_DISABLED` | Coding Worker | Disables blue/green claim drain guard checks. |

## Related still-live rollback switches (not introduced by this wave)

The review of PR #183 noted this file omits still-live rollback switches in subsystems the wave touched. Recoverable names (the reviewer's list of seven was abbreviated; the rest were not recoverable from the squash history):

- `IMAGE_PROBE_TIMEOUT_DISABLED` — restores the legacy 55 s image-seat probe budget (release row, area model-endpoints).
- `MARKDOWN_WALL_REPAIR_DISABLED` (plus its `NEXT_PUBLIC_` frontend twin) — the markdown wall-of-text repair pass.
- `RUN_READ_CACHE_DISABLED` — the tool-result run-read cache.

The full live set is [`switch-registry.ts`](../backend/src/modules/crossmodel/platform/switch-registry.ts); `npm run switches:check` (from `backend/`) reports the registry state. (These three have live readers but their registry rows sit in the expired backlog — the preservation tranche owns that disposition.)
