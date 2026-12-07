# Wave 4 Runtime Diagnostic & Rollback Switches

Optional runtime switches and tuning parameters for Wave 4 productivity, Google Workspace, approval, foreground-budget, and research-handoff modules. Operators do not need to set any of these during normal operation.

| Environment variable | Subsystem | Description |
| --- | --- | --- |
| `ACTION_RULES_DISABLED` | Action Rules | Disables user action-rule gating when set to `1`. |
| `ANSWER_RESTATEMENT_DEDUP_DISABLED` | Chat Agent | Disables answer-restatement deduplication when set to `1`. |
| `CAPTURE_PAGE_PDF_DISABLED` | Document Tools | Disables the `capture_page_pdf` tool when set to `1`. |
| `CHAT_FOREGROUND_ANSWER_BEAT_GRACE_MS` | Foreground Budget | Extra grace window (ms) for final answer beats before splitting. |
| `CHAT_FOREGROUND_ANSWER_RESERVE_MS` | Foreground Budget | Reserved wall-clock budget (ms) for composing the foreground answer. |
| `CHAT_FOREGROUND_BUDGET_DISABLED` | Foreground Budget | Disables foreground wall-clock budget splitting when set to `1`. |
| `CHAT_FOREGROUND_BUDGET_MS` | Foreground Budget | Default foreground turn wall-clock budget (ms). |
| `CHAT_FOREGROUND_FIRST_BYTE_CLAMP_DISABLED` | Foreground Budget | Disables first-byte timeout clamping under foreground budgets. |
| `CHAT_FOREGROUND_MODEL_BEAT_DISABLED` | Foreground Budget | Disables per-beat foreground budget probes. |
| `CHAT_FOREGROUND_TOOL_ARG_GRACE_MS` | Foreground Budget | Extra grace window (ms) for in-flight tool argument streaming. |
| `CHAT_ROUND_FOLLOW_THROUGH_DISABLED` | Foreground Budget | Disables follow-through continuation after foreground splits. |
| `CHAT_RUN_CHECKPOINT_DISABLED` | Chat Agent | Disables periodic long-run checkpoint persistence. |
| `CHAT_RUN_CHECKPOINT_FIRST_AFTER_MS` | Chat Agent | Delay (ms) before the first long-run checkpoint. |
| `CHAT_RUN_CHECKPOINT_INTERVAL_MS` | Chat Agent | Minimum interval (ms) between subsequent run checkpoints. |
| `FOREGROUND_BUDGET_RAN_LANE_DISABLED` | Foreground Budget | Disables foreground-budget tracking on spawned background lanes. |
| `GHOST_UNDESIGNATED_WARN_LATCH_DISABLED` | Chat Agent | Disables undesignated ghost-mode warning latch. |
| `GMAIL_ATTACHMENT_SAVE_DISABLED` | Google Workspace | Disables `gmail_get_attachment` `saveTo: "file"` persistence. |
| `GMAIL_QUOTA_RETRY_DISABLED` | Google Workspace | Disables automatic `Retry-After` backoff on Gmail 429 responses. |
| `LATE_LOOKUP_MAX_WAIT_MS` | Chat Agent | Maximum wait (ms) to reuse an in-flight late lookup result. |
| `LATE_LOOKUP_REUSE_DISABLED` | Chat Agent | Disables reusing late lookup results across sibling steps. |
| `RESEARCH_BACKGROUND_HANDOFF_DISABLED` | Foreground Budget | Disables automatic background research handoff on budget split. |
| `RESEARCH_CHILD_CHAT_DISABLED` | Research Child | Disables spawning child chats for long-running research handoffs. |
| `RESEARCH_REARM_DISABLED` | Research Rearm | Disables automatic re-arming of stalled research continuations. |
| `RESEARCH_REARM_GRACE_MS` | Research Rearm | Grace period (ms) before re-arming a stalled research handoff. |
| `RESEARCH_REARM_MAX` | Research Rearm | Maximum re-arm attempts for a single research handoff. |
| `TOOL_WAIT_BOUND_DISABLED` | Coding Agent | Disables bounded per-tool wait cutoffs. |
| `TOOL_WAIT_CONNECTOR_READS_DISABLED` | Coding Agent | Disables wait-bound enforcement on read-only connector tools. |
| `WHOLE_HANDOFF_CHECK_SKIP_DISABLED` | Foreground Budget | Disables skipping whole-handoff checks on already-complete answers. |
