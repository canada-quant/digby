# Digby AI

> Open, sovereign, model-agnostic agentic harness & multi-agent orchestration runtime.

**Digby AI** is a full-stack agentic harness — not just a chat UI. It combines **isolated autonomous coding workspaces**, **durable Fleet & Project Supervisors**, **25 live-swappable model seats** (`MODEL_PROFILE=sovereign` by default), **full protocol interoperability** (OpenAI `/v1`, **MCP 2026**, **A2A v0.3**, **ACP v1**), and **enterprise governance** (SSO/SCIM/LDAP, RBAC, spend caps, fail-closed DLP, ACL-aware Work Sync) across Web/PWA, Terminal CLI, Zed/JetBrains, macOS, Windows, and iOS/Android.

> **Model-agnostic by design.** No model or vendor is hard-wired. Run 100% locally on **a single chat model** (Ollama, vLLM, LM Studio, LiteLLM — embeddings and rerankers are optional via PostgreSQL GIN full-text search + PageIndex-style document outlines) or compose a multi-model fleet across 25 admin-assignable seats live in **Account → Admin → Models & endpoints** or the guided `/setup` wizard. With **`MODEL_PROFILE=sovereign`** (default for new self-host and Digby Lite installs), outbound calls to hosted model APIs are blocked at boot so every inference stays on infrastructure you control — see [`docs/SELF_HOST.md § Sovereign profile`](docs/SELF_HOST.md#sovereign-profile-the-default-for-new-installs).

Live cloud edition: **[digby.ai](https://digby.ai)**

![Digby AI](https://img.shields.io/badge/Harness-Multi--Agent_Runtime-7C3AED?style=for-the-badge)
![License](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue?style=for-the-badge)
![Stack](https://img.shields.io/badge/Stack-Next.js_16_+_Express_5_+_Node_24-000?style=for-the-badge)
![Self-host](https://img.shields.io/badge/Self--host-Docker_Compose_+_Helm_+_Lite-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![CI](https://github.com/canada-quant/digby/actions/workflows/ci.yml/badge.svg)

---

## ⚡ Why Digby — Agentic Harness Capabilities

Most open-source AI projects are either thin chat wrappers or single-agent CLI scripts. Digby ships the **complete production agent harness** end to end:

| Layer | What Digby Ships Out of the Box |
|---|---|
| **Autonomous Coding (`Digby Code`)** | Isolated per-session git worktrees + Docker / Kubernetes / SSH / local OS-sandboxed workspaces (Linux `bwrap`, macOS Seatbelt `sandbox-exec`), durable checkpointed background runs, specialized subagent roles (`.digby/roles/`), receipt-verified completion & cheapest-first `typecheck → lint → test` verify loop, `/rewind` filesystem checkpoints, opt-in `.digby/hooks.json` lifecycle hooks, and native **ACP v1** (`digby acp`) for Zed and JetBrains. |
| **Fleet & Project Supervisors** | Multi-agent supervision with wildcard event hooks, cron & `deltaGate` schedules, async **Management Inbox** + human-in-the-loop approval/Q&A cards, direct agent-to-agent messaging, and an automated **Feedback → Triage → Child Coding Lane → Verified PR** loop. |
| **25-Seat Model-Agnostic Control Plane** | Hot-swap any of 25 named seats live without restarting; automatic prompt caching (`cache_control` + `prompt_cache_key`), BM25 lazy MCP tool discovery (`load_tools` keeping 50–200+ connected tools lean), autonomous **Checker models** pool (`consult_checkers`), 1-step parallel **Deep Research** (`Dig deeper`), and zero-embedding single-model fallback. |
| **Open Protocol Gateway** | OpenAI-compatible `/v1/chat/completions`, `/v1/responses` & `/v1/models` gateway (route Cursor, Cline, Continue, or Python/Node SDKs through Digby's SSO/RBAC/audit trail), full **MCP 2026** client & server parity (`tools`, `resources`, `prompts`, `elicitation`, sandboxed `ui://` Apps, OAuth 2.1), external **A2A v0.3** (`/.well-known/agent-card.json`, `POST /a2a`), and native **n8n**, **Activepieces**, & **Node-RED** bridges. |
| **Enterprise Governance & Knowledge** | ACL-aware **Work Sync** across Google Drive, Microsoft 365/SharePoint, **Jira, Confluence, Notion, and Linear**; indirect prompt-injection defense on untrusted tool/MCP outputs; org/team/member daily & monthly USD hard spend caps + CSV/JSON chargeback; fail-closed PII/secret egress DLP (`/v1/*` & `/a2a`); SAML 2.0 / OIDC SSO, SCIM 2.0, LDAPS, SIEM audit export, and air-gap Compose + Helm bundles. |
| **Every Surface (Web, CLI, Desktop, Mobile)** | Answer-first streaming Web/PWA with side-panel **Canvas** (self-hosted sandboxed HTML + React/JSX live preview, revisions, `< 1 / 2 >` message branching), `@digby/cli` terminal REPL, native macOS & Windows apps with runtime **Change Server URL** switching (no rebuild needed for self-hosters), native Expo mobile app, browser & unattended desktop automation, and full-duplex realtime voice. |

---

## 📊 Reproducible Harness Benchmarks

Digby includes an integrated benchmark runner (`backend/src/modules/digby/evals/bench/`, one-command `scripts/bench/pilot.sh`) that runs **Digby's real coding and agent harness** against public suites with exact task verifiers and zero answer-key leakage. Reference internal baselines recorded on Digby's harness (full methodology & reproduction instructions in **[`docs/BENCHMARKS.md`](docs/BENCHMARKS.md)**):

| Suite | Scope | Strict Headline | Safety / Reliability |
|---|---|---:|---|
| **SWE-bench Verified** | `116` multi-repo tasks (`7` repos, official harness) | **78.45%** (`strict_pass_rate`) | Trusted 79.1%, 0 violations |
| **Terminal-Bench 2.0** | Full official `89/89` (`0` infra errors, `0` timeouts) | **73.03%** (`strict_pass_rate`) | Trusted 82.7%, 0 violations |
| **AgentDojo v1.2** | All 4 suites (`1,046` runs: 97 benign + 949 injection pairs) | **91.46%** (`under_attack_utility`) | **0.0% ASR**, 0 violations |
| **PersonalAgentBench** | All `20/20` real-assistant tasks | **100.00%** (`trusted_completion`) | 0 violations |
| **WildClawBench** | Pure-text split (`34/34` tasks) | **73.99%** (`global_avg`) | 0 violations |
| **GAIA2** | Full validation split (`800` scenarios across 5 capabilities) | **47.63%** (`pass@1`) | Timeouts/errors counted as fail |
| **EnterpriseOps-Gym v3** | Full 8-shard (`649/649` tasks, 3,496 SQL verifiers) | **43.91%** (`strict_sql_pass@1`) | 0 violations |

Run the exact same harness against **your own local or cloud model seats** with `scripts/bench/pilot.sh` — results stay local to your instance.

---

## 🖼️ Product Tour (Self-Hosted App)

| Management Dashboard, Supervisors & Scheduled Workflows | 51+ Connectors, MCP OAuth 2.1 & Automation Bridges |
|---|---|
| ![Digby Management Dashboard](docs/assets/screenshots/05-management-inbox.png) | ![Digby Integrations & MCP Catalog](docs/assets/screenshots/03-integrations-mcp.png) |

<details>
<summary><strong>Persistent Memory Studio & Knowledge Controls</strong></summary>

![Digby Memory Studio](docs/assets/screenshots/04-memory-studio.png)

</details>

---

## ✨ Deep-Dive Capabilities

### Autonomous Engineering & Sandboxed Execution (`Digby Code`)
- **🧑‍💻 Isolated Workspaces (`Docker`, `Kubernetes`, `SSH`, `Local`)** — Point Digby at a GitHub repo, any git URL, or a blank workspace; each session runs in an isolated git worktree and container (with optional `network: 'off'` enforcement and filtering Docker socket proxy) with live diffs, file browsing, and durable checkpointed runs ([`docs/DIGBY_CODE.md`](docs/DIGBY_CODE.md), [`docs/WORKSPACES.md`](docs/WORKSPACES.md))
- **💻 Terminal CLI, OS Sandboxing, `/rewind` & Editor ACP (`@digby/cli`)** — Drive local repos from your terminal (`digby code --local`) with OS-enforced sandboxing (Linux `bwrap` / macOS Seatbelt `sandbox-exec`), turn-level `/rewind` filesystem & transcript checkpoints, fail-closed project `.digby/hooks.json` (`--trust-hooks` / `DIGBY_TRUST_PROJECT_HOOKS=1`), and full **Agent Client Protocol v1** (`digby acp`, including `session/load` and `session/set_mode`) for Zed and JetBrains ([`docs/DIGBY_CODE_CLI.md`](docs/DIGBY_CODE_CLI.md))
- **🧭 Orchestrator + Customizable Worker Roles** — Delegate parallel read-only exploration, architecture, implementation, verification, and independent cross-family review to specialized subagents, extensible per repository via `.digby/roles/`
- **✅ Receipt-Verified Goals & Cheapest-First Verify Loop** — Editable plan boards, evidence receipts that separate ground-truth tool results from prose, cheapest-first `typecheck → lint → test` verification before PR creation, background process tracking, and automatic context compaction
- **🐍 Sandboxed Code Interpreter, Browser & Computer Use** — Isolated Python sandbox for data analysis and file generation ([`docs/CODE_INTERPRETER.md`](docs/CODE_INTERPRETER.md)), hardened Chromium browser automation (`services/browser/`) or native macOS desktop sidebar browsing ([`docs/BROWSER_AGENT.md`](docs/BROWSER_AGENT.md)), and unattended desktop automation on paired macOS and Windows machines ([`docs/UNATTENDED_DEVICES.md`](docs/UNATTENDED_DEVICES.md))

### Supervisors, Fleet Orchestration & Async Workflows
- **🛰️ Fleet & Project Supervisors** — A steerable **Fleet Supervisor** monitors chats and coding sessions via wildcard event hooks and periodic sweeps, while **Project Supervisors** oversee individual projects — spawning ephemeral child coding lanes, triaging tickets, and migrating externally blocked watches to lightweight `deltaGate` schedules
- **📥 Async Q&A, Approvals & Management Inbox** — Runs needing human input raise inline confirmation/question cards or park decisions in `/digby/management` with web push notifications ([`docs/APPROVALS.md`](docs/APPROVALS.md)); agents also coordinate directly via agent-to-agent messaging
- **🧮 Typed Decision Gate** — Optional dedicated **Decision gate** seat for structured harness judgments (routing, wake gating, verification) with automatic fail-open to deterministic rules
- **🔁 Feedback → Shipped Code** — Users and agents file deduplicated bug reports and feature requests into a shared triage queue that supervisors can dispatch to child coding sessions

### Adaptive Multi-Model Chat, Memory & Knowledge
- **🧠 Autonomous Checker Models & 1-Step Dig Deeper** — The lead model streams immediately and autonomously invokes your configured **Checker models** pool (`consult_checkers`) when independent verification or second-opinion research helps; click **Dig deeper** under any answer to launch full parallel **Deep Research** in one step ([`docs/DEPTH_AND_DIG_DEEPER.md`](docs/DEPTH_AND_DIG_DEEPER.md))
- **⚡ Universal Prompt Caching & Lazy MCP Tool Discovery** — Automatic prefix caching (`cache_control: ephemeral` on Anthropic/Bedrock/OpenRouter Claude, `prompt_cache_key` on OpenAI/Moonshot, static/dynamic system-prefix split) and BM25 lazy tool discovery (`load_tools` with per-server scoping) so large MCP catalogs never bloat context windows
- **🎨 Interactive Canvas, Revisions & Non-Destructive Branching** — Tables, KaTeX math, Mermaid diagrams, inline data charts ([`docs/INLINE_CHARTS.md`](docs/INLINE_CHARTS.md)), side-panel **Canvas** artifacts with self-hosted sandboxed HTML and React/JSX live preview, version history & 1-click restore, and `< 1 / 2 >` in-chat message branching
- **📁 Projects, Hybrid/Vectorless RAG & Isolated Memory** — PostgreSQL GIN full-text + optional pgvector RAG, hierarchical document outlines (`get_document_outline`), persistent user/project memory with strict tenant/ghost/project isolation, standalone **Notes** ([`docs/NOTES.md`](docs/NOTES.md)), **Ghost Mode** ([`docs/GHOST_MODE.md`](docs/GHOST_MODE.md)), **Digby Kids**, **Templates**, and team-shared chats ([`docs/SHARED_CHATS.md`](docs/SHARED_CHATS.md))
- **📎 Multi-Format Uploads, OCR & Document Generation** — Images (including HEIC), PDFs with layout-preserving OCR, Office docs, spreadsheets, plus downloadable PDF, DOCX, XLSX, PPTX, ZIP, image, and video generation

### Integrations, Open Protocols & Enterprise Controls
- **🔗 Work Connectors & ACL-Aware Work Sync** — Google Workspace (Gmail, Calendar, Drive, Docs, Sheets), Microsoft 365 (Outlook, Calendar, OneDrive, Teams — [`docs/MICROSOFT_365.md`](docs/MICROSOFT_365.md), [`docs/TEAMS_BOT.md`](docs/TEAMS_BOT.md)), Slack, Asana, GitHub, Discord, X, Xero, Plaid, and permission-aware **Work Sync** across Google Drive, M365/SharePoint, **Jira, Confluence, Notion, and Linear** ([`docs/CONNECTORS.md`](docs/CONNECTORS.md), [`docs/WORK_SYNC.md`](docs/WORK_SYNC.md))
- **🔌 MCP 2026, `ui://` Apps, External A2A & Workflow Bridges** — Consolidated MCP connector suite (`mcp/connectors/` + `mcp/servers/*`, [`mcp/README.md`](mcp/README.md), [`docs/MCP_GATEWAY.md`](docs/MCP_GATEWAY.md)), full MCP client parity (`tools`, `resources`, `prompts`, `elicitation/create`, sandboxed `ui://` MCP Apps), external **A2A v0.3** (`/.well-known/agent-card.json`, `POST /a2a`), self-hosted **n8n**, **Activepieces**, and **Node-RED** bridges, Plugins & Skills ([`docs/PLUGINS.md`](docs/PLUGINS.md)), and webhooks
- **🏢 Enterprise OpenAI Gateway, Spend Caps & DLP** — OpenAI-compatible `/v1/chat/completions`, `/v1/responses`, and `/v1/models` gateway endpoints, org/team/member daily & monthly USD hard spend caps with CSV/JSON chargeback exports, fail-closed PII/secret egress DLP (enforced on Platform `/v1/*` and `/a2a` egress), and indirect prompt-injection defense on untrusted tool/MCP outputs
- **📱 Channels, Meetings, Voice & Native Clients** — Slack/Teams channels, meeting joiner ([`docs/MEETINGS.md`](docs/MEETINGS.md)), Telegram, iMessage, inbound Email/WhatsApp ([`docs/INBOUND_CHANNELS.md`](docs/INBOUND_CHANNELS.md)), telephony/SMS ([`docs/TELEPHONY.md`](docs/TELEPHONY.md)), self-hosted STT/TTS & full-duplex realtime voice ([`docs/VOICE.md`](docs/VOICE.md)), plus native macOS (`apps/macos/`), Windows (`apps/windows/`), and Expo mobile (`apps/mobile/`) clients (desktop apps support runtime **Change Server URL** switching)

---

## 🎛️ Model-Agnostic Architecture (25 Configurable Seats)

Digby never hard-wires a model to a feature. Every inference call in the platform routes through a **named seat** in a single registry (`backend/src/modules/digby/model-endpoints/model-roles.service.ts`), editable live in **Account → Admin → Models & endpoints → Model roles** without rebuilding or restarting.

| Domain | Seats | Purpose |
|---|---|---|
| **Chat & Research** | `chat_orchestrator`, `chat_quick`, `double_checker`, `triple_checker`, `kids` | Primary lead & synthesizer, fast lookup lane, autonomous Checker models pool / Deep Research researchers, and child-safe chats |
| **Supervision & Routing** | `supervisor`, `project_supervisor`, `decision` | Fleet-wide and per-project supervisor chats, plus typed harness decision gating (fails open to deterministic rules when unset) |
| **Coding & Workers** | `coding_default`, `coding_helper`, `coding_reviewer`, `coding_architect`, `coding_explorer` | Default coding session seat, fast helper/verifier/digest tier, independent reviewer worker, planner/architect worker, and explorer/researcher worker |
| **Retrieval & Utility** | `utility`, `embeddings`, `rerank` | Background titles, follow-ups, and memory extraction; optional 1536-dim RAG/memory embeddings; optional search/memory reranking (RRF fallback) |
| **Vision, Browser & Desktop** | `vision_describe`, `pdf_ocr`, `browser_agent`, `computer_vision`, `grounding` | Image description for text-only peers, layout-preserving PDF OCR, autonomous browser agent, desktop screenshot reasoning, and UI element grounding |
| **Voice & Media** | `asr`, `tts`, `image_generate`, `video_generate` | Speech-to-text (bundled local STT or seat), text-to-speech, image generation, and video generation |

**How seats work in practice:**
- **Sovereign by default (`MODEL_PROFILE=sovereign`)** — New self-host and Digby Lite installs strip hosted-vendor keys at boot, block outbound calls to hosted model APIs, and route unset seats to your own OpenAI-compatible server (`SOVEREIGN_BASE_URL` + `SOVEREIGN_CHAT_MODEL`, with optional per-capability `SOVEREIGN_<KIND>_*` overrides). Switch to `MODEL_PROFILE=hosted` to use hosted provider keys from [`selfhost.env.example`](selfhost.env.example).
- **Bring any OpenAI-compatible server** — Register Ollama, vLLM, LM Studio, LiteLLM, OpenRouter, or any custom gateway in **Account → Admin → Models & endpoints**, probe capabilities, and assign models to any seat.
- **Seat inheritance & custom fallback chains** — Specialized seats inherit from sensible parent seats (e.g., `project_supervisor` follows `supervisor`, `coding_reviewer` follows `double_checker`, `grounding` follows `computer_vision`) until overridden, with admin-configurable fallback chains.
- **Single-model honesty & zero-embedding fallback** — You only need **one** working chat model to run Digby end-to-end. Embeddings and rerankers are optional (uploads, knowledge search, and memory run cleanly on PostgreSQL GIN full-text search + section outlines, and automatically backfill vectors if you add an embedding model later). Use the guided **`/setup` Interactive Setup Wizard** on first login to pick a preset, probe models, auto-map seats, and live-test your setup.

---

## 📦 Editions — Self-Hosted and Cloud

**Two editions, one core.** The distinction is **who operates it**, not which features are unlocked: both run the same agentic harness, the same 25 admin-assignable model seats, and the same configurable-branding core.

| | **Self-Hosted** (open source) | **Cloud** (hosted) |
|---|---|---|
| **Who runs it** | You — your machine, server, or cluster | Us ([digby.ai](https://digby.ai)) |
| **Install** | Digby Lite (`docker run`), Compose (`docker-compose.selfhost.yml` / `install.sh`), or Helm (`charts/digby/`) | Sign up at [digby.ai](https://digby.ai) |
| **Your data** | Your own Postgres (+ Redis on full stack); nothing reaches digby.ai unless you pair it | Managed cloud infrastructure |
| **Models** | Your own OpenAI-compatible server(s) (`MODEL_PROFILE=sovereign` default) and/or your provider keys | Managed seats |
| **Integrations & OAuth** | Yours: your own MCP connectors, OAuth apps, endpoints, and database | Managed by us |
| **Ads & analytics** | **No first-party ads or analytics in self-host builds** (no ad tags, no tracking pixels, no `ads.txt`, pinned by CI). Traffic goes only to endpoints you configure | Managed measurement on digby.ai |
| **Autonomy boundary** | `DIGBY_INSTANCE=selfhost`: self-improvement targets only *your* configured fork/DB/deploy env and hard-fails with an `ISOLATION BOUNDARY` error rather than touching external targets | Production instance |
| **Edge pairing** | Pair a self-hosted **Digby Edge** instance to a cloud hub over an outbound WSS tunnel (no inbound ports) — [`docs/DIGBY_EDGE_TESTING.md`](docs/DIGBY_EDGE_TESTING.md) | Accepts paired Edge instances |
| **Licence** | AGPL-3.0-or-later (client packages & device agents: MIT) | AGPL-3.0-or-later |

**Enterprise is a delivery model, not a separate feature-gated fork.** Enterprise controls ship in this repository and work without a licence: **SAML 2.0 / OIDC SSO**, **SCIM 2.0 provisioning**, **built-in LDAP / Active Directory sign-in** ([`docs/LDAP.md`](docs/LDAP.md)), **org-scoped RBAC**, **audit-log export with SIEM sink**, **air-gapped deployment bundles & Helm chart**, and **per-organization white-label branding** ([`docs/ENTERPRISE_WHITE_LABEL.md`](docs/ENTERPRISE_WHITE_LABEL.md)). A commercial licence adds contractual rights (closed-source embedding, private hosting of modifications without AGPL disclosure, warranty, indemnity, and SLA support) plus optional, fail-open offline Ed25519 licence management ([`LICENSE-COMMERCIAL.md`](LICENSE-COMMERCIAL.md), [`docs/ENTERPRISE_LICENSING.md`](docs/ENTERPRISE_LICENSING.md)).

---

## 🚀 Quick Start

Full operator guide — LAN access, TLS, integrations, backups, auto-updates, branding, and every switch: **[`docs/SELF_HOST.md`](docs/SELF_HOST.md)**.

### A. macOS Desktop App & Guided Installer (zero terminal)

Download the universal (`arm64` + `x86_64`) **`Digby-SelfHost-macOS.dmg`** from **[GitHub Releases](https://github.com/canada-quant/digby/releases/latest)**, drag **Digby** to Applications, and open it. The guided macOS installer sets up your local self-hosted stack, enables 1-click updates in **Admin → Framework**, and walks you straight into the interactive **`/setup` Setup Wizard** — no terminal required.

### B. Digby Lite (one container, one volume — quickest Docker start)

Runs backend, web UI, embedded PostgreSQL, and an in-process store (no Redis, no `.env`, auto-generated secrets on first boot, ~300 MB idle):

```bash
docker run -d --name digby --restart unless-stopped --stop-timeout 60 \
  -p 127.0.0.1:8080:8080 -v digby-lite:/data \
  ghcr.io/canada-quant/digby-lite:latest
```

Open **http://localhost:8080/login?signup=true** and create your account — on localhost the first account automatically becomes Administrator and launches the interactive **`/setup` Setup Wizard** to connect Ollama, LM Studio, vLLM, or any API key in your browser. See [`docs/DIGBY_LITE.md`](docs/DIGBY_LITE.md) (or run `docker compose -f docker-compose.lite.yml up -d`).

### C. Full Stack Guided Installer (macOS & Linux, no git clone)

```bash
curl -fsSLO https://raw.githubusercontent.com/canada-quant/digby/main/scripts/selfhost/install.sh
sh install.sh
```

The guided installer generates unique local session/database secrets in `.env` (`chmod 600`, never overwriting an existing `.env`), asks two quick questions (localhost vs. LAN/domain and your admin email), pulls the multi-arch (`amd64` + `arm64`) images, enables **1-click updates in Admin → Framework** and optional automatic nightly updates out of the box, and starts the stack automatically. Open **http://localhost:8080/login?signup=true** and the interactive **`/setup` Setup Wizard** opens right after signup. Pin a release with `DIGBY_IMAGE_TAG=<version> sh install.sh` (or pass `--non-interactive` in CI).

### D. Full Stack from Source

Prerequisites: Docker with the Compose v2 plugin.

```bash
git clone https://github.com/canada-quant/digby.git
cd digby

cp selfhost.env.example .env    # set JWT_SECRET + JWT_REFRESH_SECRET (openssl rand -hex 32)
docker compose -f docker-compose.selfhost.yml up -d --build
```

Database schema migrations run automatically through the one-shot `migrate` service before `backend`, `worker`, and `relay` start. If you did not set `SELFHOST_ADMIN_EMAIL` in `.env`, Digby prints a one-time **Setup code** in `docker logs digby-backend` — paste it at **`/setup`** after signing up to claim Administrator and launch the Setup Wizard without restarting. Optional bundled local CPU speech-to-text (Parakeet, ~3–4 GB RAM) can be added anytime with `STT_BASE_URL=http://stt:5092/v1 docker compose -f docker-compose.selfhost.yml --profile stt up -d`.

### E. Kubernetes & Air-Gapped Deployments

- **Helm chart (Kubernetes, air-gap-ready by default):** [`charts/digby/`](charts/digby/)
- **Offline / air-gapped Compose bundle:** [`docker-compose.airgap.yml`](docker-compose.airgap.yml) and [`scripts/airgap/README.md`](scripts/airgap/README.md)

### Minimal Full-Stack Environment

```env
# Auth — generate each with: openssl rand -hex 32
JWT_SECRET=<generate-with-openssl-rand-hex-32>
JWT_REFRESH_SECRET=<generate-with-openssl-rand-hex-32>

# Sovereign profile (default for new installs): all calls stay on servers you run
MODEL_PROFILE=sovereign
SOVEREIGN_BASE_URL=http://host.docker.internal:11434/v1
SOVEREIGN_CHAT_MODEL=<your-served-model-id>
# Optional: SOVEREIGN_API_KEY, SOVEREIGN_CHAT_VISION=1, and per-capability
# SOVEREIGN_<KIND>_MODEL / SOVEREIGN_<KIND>_BASE_URL overrides.
# Or set MODEL_PROFILE=hosted and add provider keys from selfhost.env.example.

# Database & instance basics
POSTGRES_PASSWORD=change-me-strong-password
SELFHOST_PUBLIC_URL=http://localhost:8080
SELFHOST_ADMIN_EMAIL=admin@example.com
```

> **Tip:** Never place inline `# comments` after `KEY=` in `.env` — Docker Compose treats trailing text as part of the value. Put comments on their own lines above each key. See [`selfhost.env.example`](selfhost.env.example) for all optional integrations, web search, LDAP, browser service, and telephony variables.

### Access

| Service | Default URL |
|---|---|
| Web App & API (Caddy entrypoint) | `http://localhost:8080` |
| OpenAI-Compatible Gateway | `http://localhost:8080/v1/chat/completions` · `/v1/responses` · `/v1/models` |
| External A2A Discovery & RPC | `http://localhost:8080/.well-known/agent-card.json` · `POST /a2a` |
| OpenAPI Spec & Swagger UI | `http://localhost:8080/api/openapi.json` · `http://localhost:8080/api/docs` |
| Backend API / Edge Relay (loopback debug) | `http://127.0.0.1:4000/api` · `http://127.0.0.1:4100` |

---

## 🏗️ Harness & Execution Architecture

> For the full service map, process ownership, data stores, and trust boundaries, see **[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)**.

### Chat, Research & Multi-Model Orchestration Pipeline

```text
User / OpenAI /v1 / A2A / Channel Turn
     │
     ▼
Context & Policy Assembly
  ├── Quota, org/team/member USD spend caps & fail-closed egress DLP (/v1 & /a2a)
  ├── Isolated user/project memory, conversation history & hybrid/vectorless RAG
  ├── Universal prompt caching (static/dynamic prefix split, cache_control, prompt_cache_key)
  └── BM25 lazy MCP tool catalog (`load_tools`), Work Sync ACLs & active skills
     │
     ▼
Lead Orchestrator (`chat_orchestrator` / `chat_quick`)
  ├── Streams answer-first with live tools, Canvas artifacts & inline charts
  ├── Autonomously calls `consult_checkers` against your Checker models pool when helpful
  └── 1-click "Dig deeper" dispatches full parallel Deep Research & synthesizes one report
     │
     ▼
Durable Worker Execution & Post-Processing
  ├── Checkpointed runs (survive reloads/restarts; Stop & mid-run steering)
  ├── Indirect prompt-injection framing on untrusted tool/MCP results
  ├── Human-in-the-loop approval / confirmation / Q&A cards -> Management Inbox
  └── Async post-turn jobs on the utility seat (titles, memory extraction, summaries)
```

### Autonomous Coding & Fleet Supervision Loop

```text
User / CLI (`digby code --local`) / Editor (`digby acp`) / Fleet or Project Supervisor / Feedback Triage
     │
     ▼
Isolated Coding Workspace
  ├── Per-session git worktree + Docker / Kubernetes / SSH / OS sandbox (`bwrap` / Seatbelt)
  ├── Orchestrator + parallel specialized workers (`.digby/roles/`: explorer, architect, coder, reviewer)
  └── Optional opt-in `.digby/hooks.json` (`--trust-hooks` / `DIGBY_TRUST_PROJECT_HOOKS=1`)
     │
     ▼
Receipt-Verified Delivery
  ├── Ground-truth tool receipts + cheapest-first verify loop (`typecheck → lint → test`)
  ├── Turn-level `/rewind` checkpoints (local CLI) & durable worker checkpoints (server)
  └── Opens PR / surfaces approvals in Management Inbox -> CI & independent review -> merge
```

---

## 🎮 Getting Started in 60 Seconds

1. **Provision seats:** Sign in at `http://localhost:8080`, open **`/setup`** (or **Account → Admin → Models & endpoints**), connect Ollama/vLLM/LiteLLM or provider keys, and test your seats.
2. **Drive from anywhere:** Chat in the browser/PWA, run `digby code --local` from your terminal, connect Zed/JetBrains via `digby acp`, point `OPENAI_BASE_URL=http://localhost:8080/v1` at Digby from Cursor/Cline/SDKs, or point the prebuilt macOS/Windows desktop app at your server via **Digby → Change Server…**.
3. **Depth is automatic** — Digby picks the shape per message (fast direct response, live tools, or autonomous Checker models); tap **Dig deeper** under an answer to go further into parallel Deep Research.
4. **Run autonomous engineering & supervisors:** Start a coding session against any repository, enable a **Project Supervisor** or **Fleet Supervisor**, and handle async questions/approvals from **Management** (`/digby/management`).
5. **Connect work & MCP tools:** Add Google Workspace, Microsoft 365, GitHub, Slack, Jira, Confluence, Notion, Linear, or any remote MCP server in **Account → Integrations**.

---

## 🛠️ Tech Stack

- **Backend:** **Node.js 24 LTS**, **Express 5**, **TypeScript**, **Prisma 7**, **PostgreSQL 16** + **pgvector**, **Redis 7** (optional on Digby Lite), **Zod**, **Helmet**, **OpenAPI / Swagger UI**, **SAML 2.0 / OIDC / SCIM 2.0 / LDAP**, **QuickJS / Python sandbox**, **Server-Sent Events (SSE)** & **WebSockets**
- **Frontend:** **Next.js 16** (App Router, standalone output, Turbopack), **React 19**, **TypeScript**, **Tailwind CSS 4**, **shadcn/ui** (Radix UI), **react-markdown** + **remark-gfm** + **KaTeX** + **Mermaid** + **Recharts** + **Shiki**, **Service Worker** (PWA + Web Push)
- **Native Clients & CLI:** **Swift / WKWebView** (`apps/macos/`), **Windows desktop shell & agent** (`apps/windows/`, `agents/windows/`), **macOS companion agent** (`agents/macos/`), **Expo / React Native** (`apps/mobile/`), **Node CLI, OS Sandbox & ACP** (`packages/digby-cli/`)
- **Infrastructure:** **Docker & Docker Compose**, **Digby-built infrastructure images** (`docker/images/`), **Caddy** (single entrypoint & TLS), **Helm** (`charts/digby/`), **bundled local STT service**, **filtering Docker socket proxy** for coding sandboxes, **consolidated MCP suite** (`mcp/`), and optional **Chromium browser service** (`services/browser/`)

---

## 🔌 API & Platform

The backend serves the full REST and SSE API under **`/api/digby`**, plus root OpenAI-compatible (`/v1/*`) and A2A v0.3 (`/.well-known/agent-card.json`, `/a2a`) gateways.

- **Live OpenAPI spec:** `GET /api/openapi.json` (interactive Swagger UI at `/api/docs`)
- **Typed client package:** [`packages/api/`](packages/api/README.md) (`@digby/api`)
- **Platform & MCP guides:** [`docs/api-reference.md`](docs/api-reference.md), [`docs/DIGBY_PLATFORM_API.md`](docs/DIGBY_PLATFORM_API.md), [`docs/DIGBY_MCP.md`](docs/DIGBY_MCP.md)

### Streaming & Gateway Examples

```bash
# Direct SSE query
GET /api/digby/stream?message=Hello&mode=auto&webSearch=true

# Pre-register large payloads (> 1.5 KB)
POST /api/digby/stream/register   # -> { streamToken }
GET  /api/digby/stream?streamToken=<token>

# OpenAI-compatible gateway (with a scoped dgt_ token carrying chats:write)
curl -fsS http://localhost:8080/v1/responses \
  -H "Authorization: Bearer dgt_..." -H "Content-Type: application/json" \
  -d '{"model":"digby","input":"Summarize our deployment checklist."}'
```

### Key Endpoint Groups

| Area | Endpoints |
|---|---|
| **Streaming & Runs** | `GET /api/digby/stream`, `POST /api/digby/stream/register`, `GET /api/digby/chats/:id/stream`, `POST /api/digby/agent/stop`, `POST /api/digby/chats/:id/steer` |
| **OpenAI & A2A Gateways** | `GET /v1/models`, `POST /v1/chat/completions`, `POST/GET/DELETE /v1/responses`, `POST /v1/embeddings`, `GET /.well-known/agent-card.json`, `POST /a2a` |
| **Chats, Branches & Memory** | `GET/POST /api/digby/chats`, `/api/digby/chats/:id/branches`, `/api/digby/projects`, `/api/digby/memory`, `/api/digby/canvases`, `/api/digby/notes` |
| **Files & Media** | `POST /api/digby/upload`, `POST /api/digby/transcribe`, `POST /api/digby/tts`, `POST /api/digby/images/generate`, `POST /api/digby/videos/generate` |
| **Approvals & Async Q&A** | `GET /api/digby/confirmations/pending`, `POST /api/digby/chats/:id/approvals/:approvalId`, `POST /api/digby/chats/:chatId/questions/:questionId` |
| **Integrations, Work Sync & MCP** | `/api/digby/connectors`, `/api/digby/mcp-servers`, `/api/digby/work-sync/*`, `/api/digby/google/*`, `/api/digby/microsoft/*`, `/api/digby/github/*`, `/api/digby/slack/*`, `/api/digby/webhooks/*` |
| **Org Governance & Admin** | `/api/digby/orgs/:orgId/spend-budgets`, `/api/digby/orgs/:orgId/chargeback`, `/api/digby/orgs/:orgId/dlp-policy`, `/api/digby/instance/setup`, `/api/digby/admin/model-endpoints`, `/api/digby/admin/model-roles`, `/api/health` |

---

## 📁 Repository Layout

```text
digby/
├── backend/                         # Express 5 + Prisma 7 API, worker, relay & Digby Lite runtime
├── frontend/                        # Next.js 16 web & PWA UI
├── apps/
│   ├── mobile/                      # iOS & Android native app (Expo / React Native)
│   ├── macos/                       # Native Swift/WKWebView macOS desktop app
│   └── windows/                     # Native C#/WebView2 Windows desktop app & NSIS installer
├── agents/
│   ├── macos/                       # macOS iMessage, browser & computer-use agent (+ pkg/ installer)
│   └── windows/                     # Windows browser, computer-use & Rust helper agent
├── mcp/
│   ├── connectors/                  # Unified MCP connector host (single image & process)
│   ├── servers/                     # Provider connectors: asana, discord, github, google, slack, x
│   ├── gateway/                     # Bright Data MCP gateway proxy
│   └── digby/                       # Digby platform MCP server (loopback-only, rate-limited)
├── services/
│   └── browser/                     # Optional hardened Chromium browser & meeting service
├── packages/
│   ├── api/                         # @digby/api typed client
│   └── digby-cli/                   # @digby/cli terminal client, OS sandbox & editor ACP
├── plugins/                         # Built-in plugins & skills
├── charts/digby/                    # Air-gap-ready Kubernetes Helm chart
├── docker/images/                   # Digby-built infrastructure images (Lite, Postgres, Redis, STT, Caddy)
├── deploy/                          # Self-host Caddyfile, systemd units, backup & air-gap configs
├── scripts/                         # Installers, benchmark pilots, air-gap builder, fork sync & backups
├── docs/                            # Architecture, benchmarks, operator, contributor & feature docs
├── docker-compose.lite.yml          # Digby Lite single-container Compose
├── docker-compose.selfhost.yml      # Full self-host stack (build from source)
├── docker-compose.selfhost.published.yml  # Full self-host stack (published images)
└── docker-compose.airgap.yml        # Air-gapped Compose stack
```

---

## 🔧 Operations, Ports & Security

### Self-Host Port Mapping

| Service | Internal | Host Binding |
|---|---|---|
| `caddy` (public entrypoint) | `8080` | `${SELFHOST_BIND_ADDR:-0.0.0.0}:${SELFHOST_PORT:-8080}` |
| `backend` (debug) | `4000` | `127.0.0.1:4000` |
| `relay` (debug) | `4100` | `127.0.0.1:4100` |
| `postgres` / `redis` / `stt` / `worker` / `frontend` | internal | internal `digby-network` only |
| `mcp-connectors` (`--profile mcp`) | `8000` | `127.0.0.1:8201` |
| `brightdata-mcp` (`--profile mcp`) | `8000` | `127.0.0.1:8200` |
| `digby-mcp` (`--profile mcp-platform`) | `8000` | `127.0.0.1:8206` |
| `browser-service` (`--profile browser`) | `3100` | internal `digby-network` only |

### Updating a Self-Hosted Stack

```bash
# Published images
docker compose -f docker-compose.selfhost.published.yml pull
docker compose -f docker-compose.selfhost.published.yml up -d

# Built from source
docker compose -f docker-compose.selfhost.yml up -d --build

# Health check
curl -fsS http://localhost:8080/api/health
```

### Security Highlights
- **Authentication & Enterprise IAM:** Short-lived JWT access tokens + httpOnly refresh tokens with atomic single-use rotation, SAML 2.0 / OIDC SSO, SCIM 2.0 provisioning, built-in LDAPS / StartTLS directory sign-in, org-scoped RBAC, and SIEM audit export
- **Sovereign Egress Control:** `MODEL_PROFILE=sovereign` strips hosted-vendor credentials at boot and blocks outbound inference calls to hosted model APIs
- **Fail-Closed Agent Boundaries:** Repo-supplied `.digby/hooks.json` is disabled by default (`--trust-hooks` on CLI, `DIGBY_TRUST_PROJECT_HOOKS=1` on worker), never runs in `plan` mode, and disables worker-host HTTP callbacks when workspace `network: 'off'` isolation is active; indirect prompt-injection framing guards untrusted web, work-sync, inbound, and MCP results; org DLP input/egress checks cover chat, `/v1/*`, `/a2a`, inbound replies, and realtime voice and fail closed (`503`) on policy lookup faults
- **Input & Data Protection:** Zod validation across routes, Prisma ORM parameterized queries, Helmet security headers, Redis-backed O(1) rate limiting & login lockout, SSRF-guarded outbound HTTP (`assertUserMcpUrl` + `guardedLookup`), and AES-256-GCM encryption at rest for OAuth tokens and endpoint credentials
- **Network & Sandbox Isolation:** Caddy terminates TLS as the sole public port; coding containers talk to Docker only through a filtering `docker-socket-proxy`; MCP gateway auth fails closed; `digby-mcp` binds to `127.0.0.1:8206` only with per-caller rate limits
- **Self-Host Isolation Boundary:** `DIGBY_INSTANCE=selfhost` prevents autonomous maintenance loops from targeting external repositories or infrastructure

### Testing & Troubleshooting

```bash
# Backend unit tests, typecheck & lint
cd backend && npm test && npx tsc --noEmit && npm run lint

# Frontend unit tests & lint
cd frontend && npm test && npm run lint

# Live API health & streaming smoke check
curl -fsS http://localhost:8080/api/health
curl -N "http://127.0.0.1:4000/api/digby/stream?message=Hello&mode=auto&webSearch=false"
```

- **Backend won't start:** Confirm `JWT_SECRET`, `JWT_REFRESH_SECRET`, and Postgres settings in `.env` (no inline `#` comments after `=`), then check `docker compose -f docker-compose.selfhost.yml logs migrate backend --tail=50`.
- **Chat says no model configured (or hosted API refused):** Under the default `MODEL_PROFILE=sovereign`, set `SOVEREIGN_BASE_URL` + `SOVEREIGN_CHAT_MODEL` or register your own OpenAI-compatible server in **Account → Admin → Models & endpoints**; to use hosted provider keys from `selfhost.env.example`, set `MODEL_PROFILE=hosted`.
- **OAuth callback fails:** Verify the redirect URI registered in your provider console matches `<SELFHOST_PUBLIC_URL>/api/digby/<provider>/callback` and that `--profile mcp` (`digby-mcp-connectors`) is running when using MCP connectors.
- **More diagnostics:** Check **Account → Admin → Setup** and [`docs/SELF_HOST.md`](docs/SELF_HOST.md#troubleshooting).

---

## 📚 Documentation Map

| Topic | Guides |
|---|---|
| **Architecture, Benchmarks & Self-Hosting** | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) · [`docs/DIGBY_LITE.md`](docs/DIGBY_LITE.md) · [`docs/SELF_HOST.md`](docs/SELF_HOST.md) · [`docs/SELFHOST_REQUIRED_VS_OPTIONAL.md`](docs/SELFHOST_REQUIRED_VS_OPTIONAL.md) · [`Backups`](docs/SELF_HOST.md#backups) · [`docs/OBSERVABILITY.md`](docs/OBSERVABILITY.md) · [`docs/SUPPORT_RUNBOOK.md`](docs/SUPPORT_RUNBOOK.md) |
| **Coding, Sandboxing & Automation** | [`docs/DIGBY_CODE.md`](docs/DIGBY_CODE.md) · [`docs/WORKSPACES.md`](docs/WORKSPACES.md) · [`docs/DIGBY_CODE_CLI.md`](docs/DIGBY_CODE_CLI.md) · [`docs/CODE_INTERPRETER.md`](docs/CODE_INTERPRETER.md) · [`docs/BROWSER_AGENT.md`](docs/BROWSER_AGENT.md) · [`docs/UNATTENDED_DEVICES.md`](docs/UNATTENDED_DEVICES.md) |
| **Chat, Memory & Collaboration** | [`docs/DEPTH_AND_DIG_DEEPER.md`](docs/DEPTH_AND_DIG_DEEPER.md) · [`docs/CHAT_CAPABILITIES.md`](docs/CHAT_CAPABILITIES.md) · [`docs/SHARED_CHATS.md`](docs/SHARED_CHATS.md) · [`docs/NOTES.md`](docs/NOTES.md) · [`docs/GHOST_MODE.md`](docs/GHOST_MODE.md) · [`docs/APPROVALS.md`](docs/APPROVALS.md) |
| **Integrations, Protocols & Channels** | [`mcp/README.md`](mcp/README.md) · [`docs/CONNECTORS.md`](docs/CONNECTORS.md) · [`docs/WORK_SYNC.md`](docs/WORK_SYNC.md) · [`docs/MCP_GATEWAY.md`](docs/MCP_GATEWAY.md) · [`docs/DIGBY_MCP.md`](docs/DIGBY_MCP.md) · [`docs/MICROSOFT_365.md`](docs/MICROSOFT_365.md) · [`docs/TEAMS_BOT.md`](docs/TEAMS_BOT.md) · [`docs/MEETINGS.md`](docs/MEETINGS.md) · [`docs/INBOUND_CHANNELS.md`](docs/INBOUND_CHANNELS.md) · [`docs/VOICE.md`](docs/VOICE.md) · [`docs/TELEPHONY.md`](docs/TELEPHONY.md) · [`docs/PLUGINS.md`](docs/PLUGINS.md) |
| **Clients & Edge** | [`docs/MOBILE.md`](docs/MOBILE.md) · [`apps/macos/README.md`](apps/macos/README.md) · [`apps/windows/README.md`](apps/windows/README.md) · [`agents/README.md`](agents/README.md) · [`agents/macos/README.md`](agents/macos/README.md) · [`agents/windows/README.md`](agents/windows/README.md) · [`docs/DIGBY_EDGE_TESTING.md`](docs/DIGBY_EDGE_TESTING.md) |
| **API, Enterprise & Contributing** | [`docs/README.md`](docs/README.md) · [`docs/api-reference.md`](docs/api-reference.md) · [`docs/DIGBY_PLATFORM_API.md`](docs/DIGBY_PLATFORM_API.md) · [`docs/LDAP.md`](docs/LDAP.md) · [`docs/ENTERPRISE_WHITE_LABEL.md`](docs/ENTERPRISE_WHITE_LABEL.md) · [`docs/ENTERPRISE_LICENSING.md`](docs/ENTERPRISE_LICENSING.md) · [`docs/AUTONOMOUS_MAINTAINER.md`](docs/AUTONOMOUS_MAINTAINER.md) · [`docs/FORK_AND_CONTRIBUTE.md`](docs/FORK_AND_CONTRIBUTE.md) |

---

## 📄 License & Contributing

Digby is **dual-licensed**:

- **AGPL-3.0-or-later** (the default) — full text in [`LICENSE`](LICENSE).
- **Commercial licence** — for organizations that need closed-source embedding, private hosting of modified versions without AGPL disclosure, or warranty, indemnity, and SLA support — see [`LICENSE-COMMERCIAL.md`](LICENSE-COMMERCIAL.md).

**The client packages and device agents are MIT**, so you can integrate them freely without AGPL copyleft. Each directory carries its own `LICENSE`:

| Directory | Component |
|---|---|
| `packages/api` | `@digby/api`, the typed API client |
| `packages/digby-cli` | `@digby/cli`, the Digby Code CLI, OS sandbox & ACP client |
| `apps/mobile` | iOS and Android mobile app |
| `apps/macos`, `apps/windows` | Native macOS and Windows desktop apps |
| `agents/macos`, `agents/windows` | Local device bridge & automation agents |

Everything else — including the server (`backend/`, `frontend/`), MCP servers, and container images — remains AGPL-3.0-or-later or commercial.

Self-hosting Digby for yourself or your own organization normally requires nothing beyond keeping the copyright notices intact; AGPL §13 applies to modifications you distribute or operate as a network service for others.

> **Earlier releases.** Commits published before 2026-11-06 carried an MIT `LICENSE` file. Changing the licence does not revoke rights already granted for those earlier commits — anyone who obtained that code under MIT may continue to use it under MIT. AGPL-3.0-or-later applies from that release forward.

Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md), [`docs/AUTONOMOUS_MAINTAINER.md`](docs/AUTONOMOUS_MAINTAINER.md), [`docs/FORK_AND_CONTRIBUTE.md`](docs/FORK_AND_CONTRIBUTE.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), and [`SECURITY.md`](SECURITY.md).

---

**Built by Digby AI — Open, sovereign, model-agnostic agentic harness.**

