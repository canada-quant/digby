# UI Verification Doctrine — rendered evidence before closure

Standing bar for every Web, mobile, and desktop UI change in Digby. It backs the
UI closure bar in [`.agents/rules/00-agent-guide.md`](../.agents/rules/00-agent-guide.md)
(invariant 7) and the "What 'done' means here" list in
[`CONTRIBUTING.md`](../CONTRIBUTING.md).

## The closure bar

No Web, mobile, or desktop UI PR, issue, or QA report closes as **verified**
without ALL of:

1. **Fresh rendered screenshots** of every affected screen and state, captured
   from the running build (a local self-host or a deployed instance) — a real
   Chromium, mobile simulator or emulator, or native app window, never a mock, a
   DOM dump, or a code read.
2. **A `view_image` audit of each screenshot** — the actual pixels are inspected
   by vision before the verdict (layout, styling, text, overflow, and the
   loading / empty / error states).
3. **Zero console/crash errors** — `Runtime.exceptionThrown` count `0` on Web,
   zero unhandled JS/native crash lines in the mobile log, zero crash entries in
   the desktop log.
4. **The artifact cited** — PNG and log paths (or the capture command output)
   recorded in the PR body or the issue closure note. A claim without an
   artifact is not evidence.

Code reading, DOM assertions alone, unit tests, and "looks right" never satisfy
the bar. Missing rendered evidence leaves the item open.

## Web (browser)

- Capture at **360 / 768 / 1440 px** wide, in **light and dark** theme, for each
  affected screen/state.
- Zero uncaught JS errors (`Runtime.exceptionThrown === 0`); zero unintended
  horizontal overflow; stable streaming layout (`0.0px` height/position jitter,
  `filter: none` on live chat nodes).
- Authenticated routes: an isolated headless Chromium profile plus a dedicated
  QA credential (never echo or commit the password); delete temporary QA chats
  afterward.
- Inspect every captured PNG with `view_image` — not a text dump of the DOM.

## Mobile (iOS / Android)

- Verify on a simulator or emulator: launch → QA sign-in → chat send/stream →
  scroll → theme → Settings.
- Each flow returns real PNG screenshots plus logs; a `view_image` grading pass
  over every shot precedes any mobile certification or EAS OTA.

## Desktop (macOS / Windows)

- Verify in the real app window: native-app screenshots plus logs for vision
  review.
- Existing release and signing gates are preserved unchanged.

## Budgets and device safety

- Routine unattended browser research stays on the bounded unattended budget —
  `BROWSER_TASK_UNATTENDED_MAX_STEPS` (8 steps) in
  `backend/src/modules/digby/browser-agent/browser-budget.ts`.
- Human-attended interactive runs use the attended budget (16 steps default and
  ceiling in the same module). An unattended / machine-triggered run is always
  capped at 8 steps, so an explicit UI QA pass is an attended run.
- A machine-triggered computer run is camera-only while a human is active
  (`OWNER_PRESENCE_IDLE_SEC`), and a read-only worker's computer use is
  camera-only. Unattended device support (auto-login, remote access) is opt-in
  per device and OFF by default (`docs/UNATTENDED_DEVICES.md`); personal devices
  stay observe-only.

## Release sequencing

- Doctrine and docs changes are docs-only: they skip the runtime deploy by design
  and may merge ahead of an implementation wave. Never reorder an implementation
  wave for a doctrine-only change.
- **Image-and-revision ordering (any published runner image):** publish the image
  with its push enabled BEFORE the code that pins its new revision tag lands —
  the code always pulls the tag CI published, so bumping the revision first
  breaks every new session container.

## Leak hygiene

- Never put private repository names, real contact addresses, Tailscale / CGNAT
  IPs, internal hostnames, cloud account IDs, or vendor-shaped test keys in
  docs, code, or screenshots. Use synthetic specimens (RFC 6598 / RFC 2606:
  `100.127.254.254`, `owner@example.test`).
