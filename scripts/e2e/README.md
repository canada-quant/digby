# Live Real-User UI Chaos & Queue API E2E Scripts

Zero-dependency end-to-end verification harnesses for real-user chat congestion,
mid-stream queueing, multi-image attachment durability, parked `ask_user` flows,
and run-scoped Stop isolation.

Both scripts create temporary `agy-test-*` chats/projects and automatically delete
them in `finally`.

## Prerequisites

- **API suite (`queue-attachments-api-e2e.py`):** Python 3.10+ (stdlib only, no pip packages).
- **UI chaos suite (`real-user-ui-chaos.mjs`):** Node 22+ (built-in `fetch` + `WebSocket`, no npm installs) and a Chromium/Chrome binary (auto-discovers `~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome` or system Chromium; override with `--chrome` / `CHROME_BIN`).
- **QA user credentials** (non-admin test account; resolved in order):
  1. `DIGBY_TEST_EMAIL` and `DIGBY_TEST_PASSWORD` environment variables
  2. `DIGBY_E2E_EMAIL` and `DIGBY_E2E_PASSWORD` environment variables
  3. `~/.config/digby-qa/digby-user.env` (or `--creds-file` / `DIGBY_QA_CREDS_FILE`)

---

## 1. Queue & Attachments API E2E (`queue-attachments-api-e2e.py`)

Runs 11 live API assertions against a single streaming chat session:

```bash
python3 scripts/e2e/queue-attachments-api-e2e.py \
  --base-url http://localhost:3000 \
  --api-prefix auto
```

### Flags & Environment Variables

| Flag | Env Var | Default | Description |
| --- | --- | --- | --- |
| `--base-url` | `DIGBY_E2E_BASE_URL` | `http://localhost:3000` | Target Digby instance origin |
| `--api-prefix` | `DIGBY_E2E_API_PREFIX` | `auto` | Chat API prefix (`auto` probes `/api/digby`, falls back to `/api/crossmodel`) |
| `--creds-file` | `DIGBY_QA_CREDS_FILE` | `~/.config/digby-qa/digby-user.env` | Fallback credentials file |
| `--keep` | — | `false` | Preserve the temporary `agy-test-` chat for post-run inspection |

### 11 Live Assertions

1. `q1_no_routing_before_queued` — Mid-stream Q1 emits `queued` without a preceding `routing` frame.
2. `pending_has_both_images_with_fileIds` — `GET /chats/:id` `pendingMessages` immediately includes Q1's 2 image attachments with resolved `fileId`s.
3. `queue_endpoint_has_both_images_with_fileIds` — `GET /chats/:id/queue` includes Q1's 2 image attachments with resolved `fileId`s.
4. `q2_image_only_queued_no_400` — Empty-text (`""`) + image-only Q2 queues cleanly with HTTP 200 (no HTTP 400).
5. `q2_cancelled_cleanly` — `POST /chats/:id/queue/:id/cancel` cancels Q2 with HTTP 200.
6. `turn1_complete_reported_queuedCount` — Turn 1's `complete` SSE frame reports `queuedCount >= 1`.
7. `q1_never_vanished_during_drain` — Polling `GET /chats/:id` across the drain handover never drops Q1 from both `pendingMessages` and `messages`.
8. `q1_persisted_has_both_fileIds` — Persisted Q1 user row carries both `metadata.attachments` with resolved `fileId`s.
9. `turn2_saw_red_and_blue_images` — Turn 2's assistant reply identifies both the red and blue swatch images and does NOT leak cancelled Q2's green swatch.
10. `q2_not_executed_after_cancel` — Cancelled Q2 never executes (exactly 2 user messages persisted).
11. `settled_pending_messages_empty_array` — Settled `GET /chats/:id` explicitly returns authoritative `"pendingMessages": []`.

---

## 2. Real-User UI Chaos Suite (`real-user-ui-chaos.mjs`)

Drives headless Chromium over raw CDP through 7 real-user congestion and multi-device UI scenarios, asserting `0` uncaught JS exceptions and saving PNG screenshots:

```bash
node scripts/e2e/real-user-ui-chaos.mjs \
  --base-url http://localhost:3000 \
  --screenshots-dir /var/tmp/digby-e2e-shots

# Run a targeted subset of scenarios:
node scripts/e2e/real-user-ui-chaos.mjs --only=s6,s7
```

### Flags & Environment Variables

| Flag | Env Var | Default | Description |
| --- | --- | --- | --- |
| `--base-url` | `DIGBY_E2E_BASE_URL` | `http://localhost:3000` | Target Digby instance origin |
| `--api-prefix` | `DIGBY_E2E_API_PREFIX` | `auto` | Chat API prefix (`auto`, `/api/digby`, or `/api/crossmodel`) |
| `--screenshots-dir` | `DIGBY_E2E_SHOTS_DIR` | `/var/tmp/digby-e2e-shots-<ts>` | Directory for captured PNG screenshots |
| `--only` | `ONLY_SCENARIO` | *(all 7)* | Comma-separated scenario filter (e.g. `s1,s6,s7`) |
| `--creds-file` | `DIGBY_QA_CREDS_FILE` | `~/.config/digby-qa/digby-user.env` | Fallback credentials file |
| `--chrome` | `CHROME_BIN` | *(auto-discovered)* | Explicit Chromium/Chrome executable path |

### 7 Real-User UI Scenarios

| ID | Key | What It Verifies | Screenshots |
| --- | --- | --- | --- |
| `s1` | `s1_burst_cancel_promote` | Mid-stream burst queueing of 2-photo Q1 + empty-text image-only Q2 + Q3, UI Remove (`X`) on Q2, UI Run-Now (`[data-queued-run-now]`) promotion of Q3, continuous handover without vanishing/duplicating, and 2 persisted `fileId`s on Q1. | `s1_mid_burst_queue_1440.png`, `s1_after_promote_and_drain_1440.png` |
| `s2` | `s2_chat_switch_isolation` | Staging a PNG in Chat A, switching to Chat B via sidebar (verifying zero leak excluding Sonner toasts), and switching back to Chat A (verifying preservation). | `s2_chat_b_no_leak_1440.png` |
| `s3` | `s3_midstream_reload` | Hard reload (`F5`) mid-Turn 1 with a queued orange swatch photo; verifies the queued prompt survives reload without duplication and Turn 2 identifies orange. | `s3_after_midstream_reload_1440.png` |
| `s4` | `s4_dual_tab_multidevice` | Two simultaneous tabs on the same chat: Tab B starts Turn 1, Tab A queues a follow-up and loads Tab B's prompt, Device B cancels Tab A's queued item via API, and Tab A clears the cancelled ghost cleanly. | `s4_dual_tab_sync_1440.png` |
| `s5` | `s5_mobile_390` | Mobile viewport (`390x844`) unified project folder page with `0px` horizontal overflow and zero legacy `"Start coding"` copy. | `s5_mobile_390.png` |
| `s6` | `s6_parked_ask_user_photos` | Triggers a parked `ask_user` prompt (`ClarifyingQaCard` + `GET /confirmations/pending` `kind === 'question'`), replies via the main composer with 2 PNG swatches (red + blue), and asserts card clears promptly, thumbnails stay visible and render loaded, resumed turn names both red and blue, and persisted answer carries 2 resolved `fileId`s. | `s6_parked_ask_user_card.png`, `s6_after_photo_answer.png` |
| `s7` | `s7_stop_and_next_run` | Starts a long Turn 1, clicks the real composer Stop button while actively streaming, waits for clean stop, immediately sends Turn 2 (`CLEAN_AFTER_STOP`), and asserts Turn 2 completes cleanly with zero stop-flag bleed and zero stuck spinner. | `s7_after_stop_next_run.png` |
