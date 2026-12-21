# Digby architecture

This guide describes the running system: which processes exist, what each one
owns, how a chat turn flows through them, where data lives, and where the trust
boundaries are. For installation, see [SELF_HOST.md](SELF_HOST.md). For the merge
pipeline that maintains this repository, see
[AUTONOMOUS_MAINTAINER.md](AUTONOMOUS_MAINTAINER.md).

## 1. Services

The self-host stack (`docker-compose.selfhost.yml`) runs ten services by default.
Every port except Caddy's stays on the internal `digby-network`.

| Service | Image / source | Role |
| --- | --- | --- |
| `caddy` | edge proxy | **The only published port** (`:8080`). It routes the Edge tunnel and remote-instance paths to `relay`, `/api/*` to `backend`, and everything else to `frontend` ([deploy/selfhost/Caddyfile](../deploy/selfhost/Caddyfile)). |
| `frontend` | `frontend/` (Next.js) | The web app, built with a relative API base so one image serves any hostname. |
| `backend` | `backend/` (Express + TypeScript) | The HTTP API, SSE chat streams and admin surfaces. It starts chat turns and hands long work to the worker. |
| `worker` | the backend image, `dist/worker.js` | Claims queued agent runs (chat turns, coding sessions, scheduled and machine wakes) and executes them. Drains in ordered budgets on shutdown. |
| `relay` | the backend image, `dist/relay.js` | Holds the Digby Edge WebSocket tunnels and proxies paired-instance traffic. It is deliberately single-process: run exactly one replica. |
| `migrate` | the backend `build` stage | One-shot `prisma migrate deploy`. `backend`, `worker` and `relay` wait for it to complete. |
| `postgres` | PostgreSQL 16 + pgvector | All durable state, plus vector search for RAG and memory. |
| `redis` | Redis | Rate limits, login lockout, stream fan-out, locks and short-lived caches. Persisted with AOF. |
| `stt` | local speech-to-text (Parakeet, CPU) | `POST /v1/audio/transcriptions` for voice notes and the YouTube audio fallback. |
| `docker-socket-proxy` | filtering Docker API proxy | The only path from the backend and worker to the Docker daemon, used for coding sandboxes. Sections Digby does not need are refused. |

Optional profiles: `mcp` (the Google, GitHub, X, Slack, Asana, Discord and Bright
Data connector servers), `mcp-platform` (`digby-mcp`, the platform API as MCP
tools) and `browser` (`browser-service`, a Chromium automation service).

The infrastructure images are being moved to Digby-built images
([docker/images/README.md](../docker/images/README.md)). Every image is built from
a Dockerfile in this repository.

## 2. A chat turn

1. The browser posts a message. `backend` authenticates it, persists the user
   row, and decides the **patience level** for the turn:
   - single model (`single_thinking`);
   - ensemble with a cross-check (`thinking`);
   - research council (`deep_research`).

   The decision comes from a deterministic router (`platform/auto-router.ts`) and,
   where enabled, the decision gate.
2. The turn becomes an **agent run**. The lead seat (`chat_orchestrator`) drives a
   tool loop: web search and scrape, memory and RAG, files, canvases, connectors,
   computer and browser tasks, delegation to helper workers.
3. In ensemble mode the **Double Checker** drafts an independent answer in
   parallel. A reconcile pass on the lead's model merges the two, or the check is
   reported as skipped when it would be the same model.
4. Text, tool calls and progress stream to the browser over SSE. The run is
   durable: a deploy or worker restart resumes it from its checkpoint instead of
   dropping it.
5. After the answer, background work (title, follow-ups, memory extraction)
   runs on the **utility** seat, off the critical path.

## 3. Model seats

Every model call goes through one of **24 seats**, defined in
`backend/src/modules/digby/model-endpoints/model-roles.service.ts`. Examples:
lead, Quick lane, supervisors, the two checkers, coding roles, utility,
embeddings, rerank, ASR, TTS, image reader, PDF OCR, browser agent, computer-use
vision, kids, decision, image generation and video generation.

- A seat runs a **built-in** model (a hosted open-model vendor), or a
  **registry** model `<label>:<modelId>` on any OpenAI-compatible endpoint an
  admin registers. An admin assignment always wins.
- **`MODEL_PROFILE=sovereign`**, the default for new self-host installs, keeps
  every call on infrastructure the operator runs ([SELF_HOST.md § Sovereign
  profile](SELF_HOST.md#sovereign-profile-the-default-for-new-installs)):
  - hosted-vendor keys are stripped at boot;
  - an in-process egress guard refuses hosted model APIs;
  - unset seats default to the `SOVEREIGN_*` endpoints.

  Network egress control remains the hard boundary.

## 4. Data

| Store | Holds |
| --- | --- |
| Postgres (`digby_postgres_data`) | Users, organisations, chats and messages, agent runs and receipts, projects and documents, memory (`digby_memory`, with pgvector embeddings at 1536 dimensions), model endpoints and seat config (`context_store`), audit and loop metrics. Schema: `backend/prisma/schema.prisma`; migrations under `backend/prisma/migrations/`. |
| Redis (`digby_redis_data`) | Rate-limit windows, the login lockout and cooldown, stream fan-out, locks, short caches. Losing it never loses user data. |
| Volumes | Coding workspaces and session env, feedback images, browser contexts, Caddy certificates. |
| `.env` | JWT secrets, `POSTGRES_PASSWORD` and the non-rotatable `*_TOKEN_ENCRYPTION_KEY` values. A database restore without the matching `.env` leaves every stored OAuth token undecryptable. Back the two up together. |

## 5. Trust boundaries

- **Edge.** Only Caddy is published. Access tokens live 15 minutes; refresh
  tokens rotate on use. Login is throttled per IP and per account.
- **Tenancy.** Every user-scoped query filters by the caller. Instance-wide views
  (the dashboard feed, the admin panels) require an admin. The first admin is
  bootstrapped **once** and fail-closed (`SELFHOST_ADMIN_EMAIL`, or the explicit
  `SELFHOST_ADMIN_FIRST_SIGNUP=1` opt-in).
- **Code execution.** Coding sessions run in per-session containers that the
  backend and worker start through `docker-socket-proxy`. The raw socket is never
  mounted into an app container.
- **Model egress.** Section 3. In-process guards are defence in depth. The
  air-gap compose's internal network, the Helm chart's default-deny
  `NetworkPolicy`, or a host firewall is the enforcing layer.
- **Secrets.** Provider and connector credentials are encrypted at rest. API keys
  registered for model endpoints are never returned by the API.

## 6. Proof that it installs offline

`.github/workflows/airgap-gate.yml` runs nightly:
- It builds the air-gap bundles for the two latest releases and installs one on a
  Docker network with **no gateway**.
- It creates the first admin, sends a first chat, upgrades, then rolls back.
- It asserts **zero image pulls** for the whole run.

[archive/AIRGAP_GATE_FINDINGS_2026-11-07.md](archive/AIRGAP_GATE_FINDINGS_2026-11-07.md) records
how it got green.

## 7. Repository map

| Path | What |
| --- | --- |
| `backend/` | API, worker and relay (one image, three entrypoints). Prisma schema and migrations. |
| `frontend/` | Next.js web app. In-app help is mirrored from `docs/` by `frontend/scripts/sync-help-docs.mjs`. |
| `apps/` | Client apps: mobile (`apps/mobile/`), macOS (`apps/macos/`), and Windows (`apps/windows/`). |
| `agents/` | Local device companion agents: macOS (`agents/macos/`, pkg in `agents/macos/pkg/`) and Windows (`agents/windows/`). |
| `mcp/` | MCP connector host (`mcp/connectors/`), six provider connectors (`mcp/servers/*`), Bright Data gateway (`mcp/gateway/`), and platform MCP server (`mcp/digby/`). |
| `services/browser/` | Hardened Chromium browser & meeting automation service. |
| `docker/images/` | Digby-built infrastructure images. |
| `charts/digby/` | Helm chart, with air-gap values rendered from the image lock. |
| `deploy/`, `scripts/selfhost/`, `scripts/airgap/` | The Caddyfile, installers, bundle builder, verifier and renderers. |
| `.github/maintainer/`, `scripts/maintainer/` | The merge gate and the maintainer lane's scripts. |

## 8. Codebase layout: the large modules

The biggest backend and web modules were split by responsibility (roadmap SEC-10). Every split was a
pure move. **The original file stays the public entry point**: import from it, not from a part file.
Module-level state (caches, timers, memos) lives in exactly one part file.

| Entry (import this) | Part files (siblings) | What stays in the entry |
| --- | --- | --- |
| `backend/src/modules/digby/chat-agent/chat-agent.service.ts` | `chat-turn-helpers` (seat lineup, latency constants, reconcile pass), `chat-doctrine` (chat and council doctrines), `chat-agent-run-args` (`ChatAgentRunArgs`), `chat-queue-drain` (busy-chat queue drain, preemption, drain nudge) | The turn (`runChatAgentTurn`, still one long function) and `startDetachedChatRun` |
| `backend/src/modules/digby/digby.controller.ts` | `digby-controller.<area>.ts`: `chat`, `chat-run`, `stream-query`, `media`, `feedback`, `admin-settings`, `admin-users`, `admin-metrics`, `home`, `shared`, plus the `mixin` helper | `DigbyController`. Each area is a handler-group class whose methods are mixed onto the controller's prototype, so it is still one flat class. Handlers never use `this` (they are wired as bare Express callbacks). |
| `backend/src/modules/digby/coding/schedule.service.ts` | `schedule-core`, `-caps`, `-alarms`, `-renewal`, `-crud`, `-continuation`, `-fire`, `-sweeper` | Nothing: a barrel. The parts form an acyclic graph and never import the entry. |
| `backend/src/modules/digby/coding/run-evidence-guard.ts` | `run-evidence-claims`, `-clock`, `-notes`, `-quotes`, `-verify`, `-citations`, `-verdict`, `-apply`, `-claims-block` | Nothing: a barrel. Every part file counts as the evidence-guard detector for the self-merge gate (`coding/detector-change-guard.ts`). |
| `frontend/app/digby/page.tsx` | `sidebar-tree.tsx`, `chat-list-retention.ts`, `page-helpers.ts` | `DigbyPage`. Next.js allows no extra page exports, so the parts are imported, never re-exported. |
| `frontend/app/digby/components/CodeSessionView.tsx` | `code-session-types.ts`, `code-session-snapshots.ts`, `CodeSessionOverviewPanel.tsx` | `CodeSessionView`, plus re-exports of `OverviewPanel`, `PlainSessionProps` and `purgeSessionSnapshot` |

Source-reading tests ("pins") read the file that now holds the code. A pin over a whole file reads
the entry together with its part files.

**Configuration surface.** [CONFIG_INVENTORY.md](CONFIG_INVENTORY.md) lists every environment
setting the backend reads, where each is documented, and which are switches.
`node backend/scripts/config-inventory.mjs --write` regenerates it. CI runs `--check`, which fails
on a new env read that is documented nowhere: document it in `selfhost.env.example` or a docs
table rather than adding it to `backend/scripts/config-inventory.allowlist.txt`.
