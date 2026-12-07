# Runtime Diagnostic & Rollback Switches

This reference documents optional runtime rollback flags read by the backend for serving-plan routing, seat resilience, web-pipe batching, quick-lane tuning, video generation, and worker drain safety. Operators do not need to set any of these in `selfhost.env` during normal operation; all default to enabled (`0`/unset).

| Environment variable | Subsystem | Effect when set to `1` |
| --- | --- | --- |
| `SERVING_PLANS_DISABLED` | Model Endpoints | Disables Serving Plans failover resolution and falls back to static seat overrides. |
| `PLAN_KEY_TEST_AUTH_PROBE_DISABLED` | Model Endpoints | Skips live key probing when testing Serving Plan credentials. |
| `PLAN_ROW_DIRECT_LEG_DISABLED` | Model Endpoints | Disables direct-leg escalation on Serving Plan rows. |
| `NONCHAT_PLAN_HOLD_SKIP_DISABLED` | Model Endpoints | Re-enables plan-hold waiting for non-chat background calls. |
| `CATALOG_PLAN_HOLD_DISABLED` | Model Endpoints | Disables catalog-level plan quota hold tracking. |
| `CAPABILITY_SEAT_CHAIN_DISABLED` | Model Roles | Disables capability-derived fallback seat chains. |
| `SEAT_QUOTA_HOLD_EXEMPT_DISABLED` | Model Roles | Removes quota-hold exemption on explicit fallback seats. |
| `CUSTOM_ENDPOINT_FIRST_BYTE_DISABLED` | Seat Call | Disables first-byte stall cutoff on custom OpenAI-compatible endpoints. |
| `REASONING_PASSBACK_THINKING_OFF_DISABLED` | Seat Call | Disables stripping reasoning passback on thinking-off seats. |
| `SEAT_FALLBACK_SAME_MODEL_HOP_DISABLED` | Seat Breaker | Disables skipping same-model fallback hops after a quarantine trip. |
| `WORKER_SEAT_FAILOVER_DISABLED` | Coding Worker | Disables worker-level automatic failover across quarantined seats. |
| `WEB_PIPE_BATCH` | Web Pipe | Explicit override (`0`/`1`) for programmatic `web_pipe` batching. |
| `WEB_PIPE_BATCH_DISABLED` | Web Pipe | Disables `web_pipe` batch execution. |
| `WEB_PIPE_BATCH_PARALLEL_DISABLED` | Web Pipe | Serializes `web_pipe` batch calls instead of running them in parallel. |
| `WEB_PIPE_DEADLINE_DISABLED` | Web Pipe | Disables per-batch wall-clock deadline enforcement. |
| `WEB_PIPE_PAGE_RECALL_DISABLED` | Web Pipe | Disables short-TTL page recall caching across `web_pipe` fetches. |
| `QUICK_LANE_NO_THINK_DISABLED` | Chat Agent | Disables fast no-think routing on quick-lane turns. |
| `VIDEO_GENERATION_DISABLED` | Media | Disables video generation tool and REST endpoint (`unconfigured`). |
| `WORKER_CLAIM_DRAIN_GUARD_DISABLED` | Coding Worker | Disables blue/green claim drain guard checks. |
