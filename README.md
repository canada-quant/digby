# Digby AI

> Ask once. Get the best of every AI.

**Digby AI** is an open, model-agnostic agentic AI platform where **every model is an admin-assignable seat** — no model or provider is hard-wired. A single chat model works out-of-the-box (guided by an interactive **Setup Wizard** at `/setup`, with zero-embedding PostgreSQL full-text search and hierarchical document navigation), while multi-model setups unlock an autonomous **Checker models** pool, 1-step parallel **Deep Research**, autonomous coding sessions, and fleet supervision across web, desktop, mobile, and CLI.

> **Model-agnostic by design.** Every model call in the product is routed through one of **25 admin-configurable seats** (**Admin → Models & endpoints → Model roles**, or the guided **`/setup` Setup Wizard**). Point any seat at **any OpenAI-compatible server** you run or route through (Ollama, vLLM, LM Studio, LiteLLM, OpenRouter) or configure provider keys in `.env` (see [`selfhost.env.example`](selfhost.env.example)). A single-model setup is a first-class configuration: embeddings and rerankers are 100% optional (uploads and memory run via PostgreSQL GIN full-text search + PageIndex-style section navigation and auto-backfill vectors later if you add an embedding model). With **`MODEL_PROFILE=sovereign`** (the default for new self-host and Digby Lite installs), outbound calls to hosted model APIs are refused outright so every inference stays on servers you control — see [`docs/SELF_HOST.md § Sovereign profile`](docs/SELF_HOST.md#sovereign-profile-the-default-for-new-installs).

Live at: **[digby.ai](https://digby.ai)**

![Digby AI](https://img.shields.io/badge/AI-Multi--Model-7C3AED?style=for-the-badge)
![License](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue?style=for-the-badge)
![Stack](https://img.shields.io/badge/Stack-Next.js_16_+_Express_5_+_Node_24-000?style=for-the-badge)
![Self-host](https://img.shields.io/badge/Self--host-Docker_Compose_+_Helm_+_Lite-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![CI](https://github.com/canada-quant/digby/actions/workflows/ci.yml/badge.svg)

---

## 🖼️ Product Tour

| Unified Chat Workspace | Multi-Model Research & Tool Transparency |
|---|---|
| ![Digby Unified Chat Workspace](docs/assets/screenshots/01-chat-workspace.png) | ![Digby Multi-Model Assistant](docs/assets/screenshots/02-features-assistant.png) |

| 51+ Connectors, MCP OAuth 2.1 & Automation Bridges | Persistent Memory Studio & Management Dashboard |
|---|---|
| ![Digby Integrations & MCP Catalog](docs/assets/screenshots/03-integrations-mcp.png) | ![Digby Memory Studio](docs/assets/screenshots/04-memory-studio.png) |

<details>
<summary><strong>Management Dashboard, Supervisors & Scheduled Workflows</strong></summary>

![Digby Management Dashboard](docs/assets/screenshots/05-management-inbox.png)

</details>

---

## ✨ What Digby Does

### Adaptive Multi-Model Chat
- **🧠 Autonomous Checker Models & 1-Step Dig Deeper** — The lead model answers directly and autonomously invokes your configured **Checker models** pool (`consult_checkers`) when independent verification or second-opinion research helps, with 1-click **Dig deeper** under any answer to launch full parallel **Deep Research** ([`docs/DEPTH_AND_DIG_DEEPER.md`](docs/DEPTH_AND_DIG_DEEPER.md))
- **🔀 Answer-First Streaming & Durable Runs** — Real-time SSE streaming backed by durable worker checkpoints so long runs survive page reloads or restarts, with an instant **Stop** button and queued follow-up messages
- **📊 Transparency Disclosure** — "How Digby answered" under each response shows timing, web search activity, and sources used; administrators also see the per-seat breakdown
- **🌐 Web Search & Live Grounding** — Configurable live web search (self-hosted SearXNG or Bright Data, via `.env` or **Account → Admin → Settings → Web search**), invoked dynamically when a question needs current or verifiable information
- **🎨 Rich Rendering, Interactive React/JSX Canvas & Revisions** — Tables, syntax-highlighted code blocks, LaTeX math (KaTeX), Mermaid diagrams, inline data charts ([`docs/INLINE_CHARTS.md`](docs/INLINE_CHARTS.md)), side-panel **Canvas** artifacts with self-hosted sandboxed HTML and React/JSX live preview, version history & 1-click restore, and non-destructive `< 1 / 2 >` in-chat message branching
- **⚡ Universal Prompt Caching & Lazy MCP Discovery** — Automatic prefix caching (`cache_control: ephemeral` on Anthropic/Bedrock/OpenRouter Claude, `prompt_cache_key` on OpenAI/Moonshot, static/dynamic system-prefix split), BM25 lazy MCP tool discovery (`load_tools` with per-server scoping so 50–200+ connected tools stay lean), and user-configurable `.digby/hooks.json` lifecycle hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `PreCompact`, `Stop`)

### Everything Is a Chat
- **📋 Templates & Team Sharing** — Save any chat's instructions, starter prompts, files, and tool limits as a reusable template, publish to your workspace gallery, or share a live chat with teammates ([`docs/CHAT_CAPABILITIES.md`](docs/CHAT_CAPABILITIES.md), [`docs/SHARED_CHATS.md`](docs/SHARED_CHATS.md))
- **💬 Channels, Meetings & Inbox Watch** — Let a chat answer in Slack or Microsoft Teams channels, join Google Meet / Zoom / Teams meetings to take notes and answer questions ([`docs/MEETINGS.md`](docs/MEETINGS.md)), or periodically scan your connected inbox and calendar to prep briefings and draft follow-ups (never sent without your approval)
- **🧠 Memory, Personalization & Notes** — Persistent user and project memory, optional profile interview for companion voice adaptation, location awareness, standalone **Notes** ([`docs/NOTES.md`](docs/NOTES.md)), **Ghost Mode** for ephemeral privacy-strict chats ([`docs/GHOST_MODE.md`](docs/GHOST_MODE.md)), **Digby Kids** child-safe sub-accounts, and multi-language UI ([`docs/I18N.md`](docs/I18N.md))
- **📁 Projects & Knowledge Bases (Hybrid + Vectorless RAG)** — Organize chats into projects with shared PostgreSQL full-text + optional pgvector RAG documents, hierarchical document outlines with direct section drill-down (`get_document_outline`), project-level instructions, and per-project permissions (`viewer` / `editor` / `admin`)

### Creation, Files & Sandboxed Execution
- **📎 Multi-Format Uploads & OCR** — Drag-and-drop images (including HEIC), PDFs (with configurable OCR), Word (`.docx`), PowerPoint (`.pptx`), spreadsheets, and code/text files
- **📄 Document & Media Generation** — Generate downloadable PDF, DOCX, XLSX, PPTX, and ZIP files, plus image and video generation through dedicated admin-configurable seats (including an optional local video backend)
- **🐍 Sandboxed Code Interpreter** — Run Python in an isolated sandbox for data analysis, charting, and file transformations ([`docs/CODE_INTERPRETER.md`](docs/CODE_INTERPRETER.md))
- **🌍 Browser & Computer Use** — Autonomous browser tasks via a hardened cloud Chromium service (`services/browser/`) or the user's native macOS desktop sidebar browser ([`docs/BROWSER_AGENT.md`](docs/BROWSER_AGENT.md)), plus unattended desktop automation on paired macOS and Windows machines ([`docs/UNATTENDED_DEVICES.md`](docs/UNATTENDED_DEVICES.md))

### Digby Code — Autonomous Engineering
- **🧑‍💻 Isolated Coding Sessions** — Point Digby at a GitHub repository, any git URL, or a blank workspace; each session runs in an isolated per-session git worktree and Docker container with live streaming, diffs, and file browsing ([`docs/DIGBY_CODE.md`](docs/DIGBY_CODE.md), [`docs/WORKSPACES.md`](docs/WORKSPACES.md))
- **💻 Local Checkout, OS Sandboxing, `/rewind` & Editor ACP** — Run sessions directly against a local repo from your terminal with `@digby/cli` (`digby code --local`) with OS-enforced sandboxing (Linux `bwrap` / macOS Seatbelt `sandbox-exec`), turn-level `/rewind` filesystem & transcript checkpoints, `.digby/hooks.json` hooks, and full Agent Client Protocol v1 (`digby acp`, including `session/load` and `session/set_mode`) for Zed and JetBrains ([`docs/DIGBY_CODE_CLI.md`](docs/DIGBY_CODE_CLI.md))
- **🧭 Orchestrator + Customizable Worker Roles** — Delegate parallel read-only exploration, architecture, implementation, verification, and independent review to specialized subagents, extensible per repository via `.digby/roles/`
- **✅ Goals, Verify Loop & Resilient Checkpoints** — Editable plan/todo tracking, cheapest-first `typecheck → lint → test` verification before opening PRs, background process monitoring, 3-tier memory, and automatic context compaction

### Supervisors, Fleet & Async Workflows
- **🛰️ Fleet & Project Supervisors** — A steerable **Fleet Supervisor** watches all your chats and sessions via wildcard event hooks and periodic sweeps, while **Project Supervisors** oversee individual projects — spawning child coding lanes, triaging tickets, and coordinating work in parallel
- **📥 Async Q&A, Approvals & Management Dashboard** — Runs that need human input raise inline question/confirmation cards or park decisions in a persistent **Management** inbox (`/digby/management`) with browser push notifications ([`docs/APPROVALS.md`](docs/APPROVALS.md)); agents can also coordinate directly via agent-to-agent messaging
- **🧮 Typed Decision Gate** — Internal harness judgments (routing depth, wake gating, verification checks) can be backed by a dedicated **Decision gate** seat with readiness checks and automatic fail-open to deterministic rules
- **🔁 Feedback → Shipped Code** — Users and agents file deduplicated bug reports and feature requests into a shared triage queue that supervisors can dispatch to coding sessions

### Integrations, Voice & Extensibility
- **🔗 Work & Productivity Connectors + ACL-Aware Work Sync** — Google Workspace (Gmail, Calendar, Drive, Docs, Sheets), Microsoft 365 (Outlook, Calendar, OneDrive, Teams — [`docs/MICROSOFT_365.md`](docs/MICROSOFT_365.md), [`docs/TEAMS_BOT.md`](docs/TEAMS_BOT.md)), Slack, Asana, GitHub, Discord, X, Xero, Plaid, and permission-aware **Work Sync** across Google Drive, Microsoft 365/SharePoint, **Jira, Confluence, Notion, and Linear** ([`docs/CONNECTORS.md`](docs/CONNECTORS.md), [`docs/WORK_SYNC.md`](docs/WORK_SYNC.md))
- **📱 Messaging, Voice & Telephony** — Telegram, iMessage (`agents/macos/`), inbound Email & WhatsApp channels ([`docs/INBOUND_CHANNELS.md`](docs/INBOUND_CHANNELS.md)), phone calls & SMS ([`docs/TELEPHONY.md`](docs/TELEPHONY.md)), bundled self-hosted speech-to-text (or configurable ASR seat), configurable text-to-speech, and full-duplex realtime voice streaming ([`docs/VOICE.md`](docs/VOICE.md))
- **🔌 MCP 2026 Parity, `ui://` Apps, External A2A & Workflow Bridges** — Consolidated MCP connector suite (`mcp/connectors/` + `mcp/servers/*`, [`mcp/README.md`](mcp/README.md), [`docs/MCP_GATEWAY.md`](docs/MCP_GATEWAY.md)), full MCP client parity (`tools`, `resources`, `prompts`, `elicitation/create`, and sandboxed `ui://` MCP Apps), external **A2A v0.3** discovery & JSON-RPC (`/.well-known/agent-card.json`, `POST /a2a`), native self-hosted **n8n**, **Activepieces**, and **Node-RED** automation bridges, reusable Skills & Plugins ([`docs/PLUGINS.md`](docs/PLUGINS.md)), and outbound/inbound Webhooks
- **🏢 Enterprise OpenAI Gateway, Spend Caps & DLP** — OpenAI-compatible `/v1/chat/completions`, `/v1/responses`, and `/v1/models` gateway endpoints (route Cursor, Cline, Continue, or Python/Node SDKs through Digby's SSO, RBAC, memory, and audit trail), org/team/member daily & monthly USD hard spend caps with CSV/JSON chargeback exports, configurable PII/secret egress DLP, and indirect prompt-injection defense on untrusted MCP/tool outputs
- **🖥️ Configurable Self-Host Desktop Clients** — Native macOS (`apps/macos/`) and Windows (`apps/windows/`) apps support runtime **Change Server URL** switching so self-hosters can point prebuilt binaries at their own Digby instance without rebuilding, plus reproducible benchmark harnesses ([`docs/BENCHMARKS.md`](docs/BENCHMARKS.md))

### Native Clients Everywhere
- **🌐 Web & Installable PWA** — Responsive Next.js app installable on iOS, Android, and desktop with push notifications and offline fallback
- **🍎 macOS Desktop App (`apps/macos/`)** — Native Swift + `WKWebView` app (no Electron) with a built-in sidebar browser for links and agent browsing, on-device voice dictation, Sparkle 2 auto-updates, and bundled Mac agent (`agents/macos/`)
- **🪟 Windows Desktop App & Agent (`apps/windows/`, `agents/windows/`)** — Native desktop wrapper and unattended device automation agent
- **📲 iOS & Android Mobile App (`apps/mobile/`)** — Expo / React Native native client ([`docs/MOBILE.md`](docs/MOBILE.md))
- **⌨️ Terminal CLI (`packages/digby-cli/`)** — Interactive REPL, one-shot automation, local-checkout coding, and editor ACP

---

## 🎛️ Model-Agnostic Architecture (25 Configurable Seats)

Digby never hard-wires a model to a feature. Every inference call in the platform goes through a **named seat** in a single registry (`backend/src/modules/digby/model-endpoints/model-roles.service.ts`), editable live in **Account → Admin → Endpoints → Model roles** without rebuilding or restarting.

| Domain | Seats | Purpose |
|---|---|---|
| **Chat & Research** | `chat_orchestrator`, `chat_quick`, `double_checker`, `triple_checker`, `kids` | Primary lead & synthesizer, fast lookup lane, independent parallel verifier, third deep-research council seat, and child-safe chats |
| **Supervision & Routing** | `supervisor`, `project_supervisor`, `decision` | Fleet-wide and per-project supervisor chats, plus typed harness decision gating (fails open to deterministic rules when unset) |
| **Coding & Workers** | `coding_default`, `coding_helper`, `coding_reviewer`, `coding_architect`, `coding_explorer` | Default coding session seat, fast helper/verifier/digest tier, independent reviewer worker, planner/architect worker, and explorer/researcher worker |
| **Retrieval & Utility** | `utility`, `embeddings`, `rerank` | Background titles, follow-ups, and memory extraction; 1536-dim RAG/memory embeddings; search/memory reranking (RRF fallback) |
| **Vision, Browser & Desktop** | `vision_describe`, `pdf_ocr`, `browser_agent`, `computer_vision`, `grounding` | Image description for text-only peers, layout-preserving PDF OCR, autonomous browser agent, desktop screenshot reasoning, and UI element grounding |
| **Voice & Media** | `asr`, `tts`, `image_generate`, `video_generate` | Speech-to-text (bundled local STT or seat), text-to-speech, image generation, and video generation |

**How seats work in practice:**
- **Sovereign by default (`MODEL_PROFILE=sovereign`)** — New self-host and Digby Lite installs default to `MODEL_PROFILE=sovereign`: hosted-vendor keys are stripped at boot, outbound calls to hosted model APIs are blocked by an egress guard, and unset seats resolve to your own OpenAI-compatible server (`SOVEREIGN_BASE_URL` + `SOVEREIGN_CHAT_MODEL`, with optional per-capability `SOVEREIGN_<KIND>_*` overrides). Switch to `MODEL_PROFILE=hosted` if you prefer hosted provider keys from [`selfhost.env.example`](selfhost.env.example).
- **Bring any OpenAI-compatible server** — Register Ollama, vLLM, LM Studio, LiteLLM, OpenRouter, or any custom OpenAI-compatible gateway in **Account → Admin → Endpoints**, probe capabilities, and assign models to any seat.
- **Seat inheritance & custom fallback chains** — Specialized seats inherit from sensible parent seats (e.g., `project_supervisor` follows `supervisor`, `coding_reviewer` follows `double_checker`, `grounding` follows `computer_vision`) until you override them, and seats support admin-configured custom fallbacks for transient outages.
- **Single-model honesty & zero-embedding fallback** — You only need **one** working chat model to run Digby end-to-end. Embeddings and rerankers are optional (uploads, knowledge search, and memory run cleanly on PostgreSQL GIN full-text search + section outlines, and automatically backfill vectors if you add an embedding model later). Use the guided **`/setup` Interactive Setup Wizard** on first login to pick a preset (Ollama, vLLM/LiteLLM, Hybrid, Cloud, or Custom), probe models, auto-map seats, and live-test your setup.

---

## 📦 Editions — Self-Hosted and Cloud

**Two editions, one core.** The distinction is **who operates it**, not which features are unlocked: both run the same agentic engine, the same 25 admin-assignable model seats, and the same configurable-branding core.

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

### A. Digby Lite (one container, one volume — quickest start)

Runs backend, web UI, embedded PostgreSQL, and an in-process store (no Redis, no `.env`, auto-generated secrets on first boot, ~300 MB idle):

```bash
docker run -d --name digby --restart unless-stopped --stop-timeout 60 \
  -p 127.0.0.1:8080:8080 -v digby-lite:/data \
  ghcr.io/canada-quant/digby-lite:latest
```

Open **http://localhost:8080** and register (the first account on localhost becomes administrator), then register your OpenAI-compatible endpoint in **Account → Admin → Endpoints** and assign it under **Model roles**. See [`docs/DIGBY_LITE.md`](docs/DIGBY_LITE.md) (or run `docker compose -f docker-compose.lite.yml up -d --build` from a clone).

### B. Full Stack from Published Images (no clone)

```bash
curl -fsSLO https://raw.githubusercontent.com/canada-quant/digby/main/scripts/selfhost/install.sh
sh install.sh
```

`install.sh` downloads the compose file and seeds `.env` from [`selfhost.env.example`](selfhost.env.example) without overwriting an existing `.env` or inventing secrets, then pulls and starts the stack on **http://localhost:8080**. Pin a release with `DIGBY_IMAGE_TAG=<version> sh install.sh`.

### C. Full Stack from Source

Prerequisites: Docker with the Compose v2 plugin.

```bash
git clone https://github.com/canada-quant/digby.git
cd digby

cp selfhost.env.example .env    # configure secrets + your model server/keys
docker compose -f docker-compose.selfhost.yml up -d --build
```

Database schema migrations run automatically through the one-shot `migrate` service before `backend`, `worker`, and `relay` start.

### D. Kubernetes & Air-Gapped Deployments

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
| Backend API (loopback debug) | `http://127.0.0.1:4000/api` |
| OpenAPI Spec & Swagger UI | `http://localhost:8080/api/openapi.json` · `http://localhost:8080/api/docs` |
| Edge Relay (loopback debug) | `http://127.0.0.1:4100` |

---

## 🎮 How to Use

1. **Open** Digby AI at `http://localhost:8080` and sign in — open **Account → Admin → Setup** to check readiness and configure endpoints under **Account → Admin → Endpoints → Model roles**
2. **Complete the profile interview** (optional) — Digby learns your background and adapts its companion voice
3. **Depth is automatic** — Digby picks the shape per message (fast direct answer, independently cross-checked, or multi-seat research council); tap **Dig deeper** under an answer to go further
4. **Watch answers stream live** — The lead streams immediately; when cross-checking runs, the independent verdict arrives behind it as **Checked ✓**, **Updated**, or **Checker disagrees**
5. **Inspect "How Digby answered"** under any reply for timing, web-search usage, and sources (admins also see per-seat attribution)
6. **Work with Canvas, Uploads & Templates** — Create side-panel Canvas artifacts, drag-and-drop documents/images, or start specialized workflows from **Templates** and **Projects**
7. **Launch coding & supervisor workflows** — Convert a chat to a coding session or spawn child coding sessions from any chat, and monitor active runs, schedules, questions, and approvals in **Management** (`/management`)
8. **Connect integrations & devices** — Configure Google Workspace, Microsoft 365, GitHub, Slack, Asana, MCP servers, or desktop/mobile clients in **Account → Integrations**
9. **Submit feedback** — Use **Account → Feedback** to file bug reports or feature requests into the triage queue

---

## 🏗️ Architecture & Query Pipeline

> For the full service map, process ownership, data stores, and trust boundaries, see **[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)**.

### Chat & Agent Turn Pipeline

```
User Message (SSE stream)
     │
     ▼
Context Assembly
  ├── User memory, persona, locale & location
  ├── Conversation history & thread summaries
  ├── Project RAG (pgvector retrieval + rerank seat)
  └── Connected workspace context & active tools / MCP servers
     │
     ▼
Compute Policy (Auto Router + optional Decision Gate seat)
  ├── Quick: fast direct answer on the quick/lead seat with live tools
  ├── Ensemble: lead seat streams answer-first; Double Checker (independent seat,
  │     full agentic tool loop) runs in parallel and posts Checked / Updated / Disagrees
  └── Deep Research: lead dispatches Double + Triple Checker seats as autonomous
        researchers and synthesizes one cohesive report
     │  ("Dig deeper" under any answer escalates to the next unspent rung)
     ▼
Durable Worker Execution & Post-Processing
  ├── Checkpointed runs (survive reloads/restarts; Stop & mid-run steering)
  ├── Canvas artifacts, inline charts, generated files, follow-up suggestions
  ├── Confirmation / ask_user / approval cards for consequential actions
  └── Async post-turn jobs on the utility seat (auto-title, memory extraction, summaries)
```

### Feedback → Shipped Code Loop

```
User / Agent files ticket (Account → Feedback or file_feedback tool)
     │  (deduplicated + rate-capped)
     ▼
Shared triage queue → Fleet / Project Supervisor triages
     │
     ▼
Child Digby Code session (isolated git worktree + container)
     │  implements → runs typecheck → lint → test → opens PR
     ▼
CI gates & independent review → merge
```

---

## 🛠️ Tech Stack

- **Backend:** **Node.js 24 LTS**, **Express 5**, **TypeScript**, **Prisma 7**, **PostgreSQL 16** + **pgvector**, **Redis 7** (optional on Digby Lite), **Zod**, **Helmet**, **OpenAPI / Swagger UI**, **SAML 2.0 / OIDC / SCIM 2.0 / LDAP**, **QuickJS / Python sandbox**, **Server-Sent Events (SSE)** & **WebSockets**
- **Frontend:** **Next.js 16** (App Router, standalone output, Turbopack), **React 19**, **TypeScript**, **Tailwind CSS 4**, **shadcn/ui** (Radix UI), **react-markdown** + **remark-gfm** + **KaTeX** + **Mermaid** + **Recharts** + **Shiki**, **Service Worker** (PWA + Web Push)
- **Native Clients & CLI:** **Swift / WKWebView** (`apps/macos/`), **Windows desktop shell & agent** (`apps/windows/`, `agents/windows/`), **macOS companion agent** (`agents/macos/`), **Expo / React Native** (`apps/mobile/`), **Node CLI & ACP** (`packages/digby-cli/`)
- **Infrastructure:** **Docker & Docker Compose**, **Digby-built infrastructure images** (`docker/images/`), **Caddy** (single entrypoint & TLS), **Helm** (`charts/digby/`), **bundled local STT service**, **filtering Docker socket proxy** for coding sandboxes, **consolidated MCP suite** (`mcp/`), and optional **Chromium browser service** (`services/browser/`)

---

## 🔌 API & Platform

The backend serves the full REST and SSE API under **`/api/digby`**.

- **Live OpenAPI spec:** `GET /api/openapi.json` (interactive Swagger UI at `/api/docs`)
- **Typed client package:** [`packages/api/`](packages/api/README.md) (`@digby/api`)
- **Platform & MCP guides:** [`docs/api-reference.md`](docs/api-reference.md), [`docs/DIGBY_PLATFORM_API.md`](docs/DIGBY_PLATFORM_API.md), [`docs/DIGBY_MCP.md`](docs/DIGBY_MCP.md)

### Streaming Example

```bash
# Direct SSE query
GET /api/digby/stream?message=Hello&mode=auto&webSearch=true

# Pre-register large payloads (> 1.5 KB)
POST /api/digby/stream/register   # -> { streamToken }
GET  /api/digby/stream?streamToken=<token>
```

| Parameter | Values / Type | Description |
|---|---|---|
| `message` | string | User prompt |
| `mode` | `auto` \| `single_thinking` \| `thinking` \| `deep_research` | Depth mode (`auto` is default; legacy aliases are accepted) |
| `webSearch` | `true` \| `false` | Allow live web search tools |
| `chatId` | UUID | Continue an existing chat |
| `uploadId` | UUID[] | Attached uploaded file IDs |
| `streamToken` | UUID | Pre-registered token for large prompts |

### Key Endpoint Groups

| Area | Endpoints |
|---|---|
| **Streaming & Runs** | `GET /api/digby/stream`, `POST /api/digby/stream/register`, `GET /api/digby/chats/:id/stream`, `POST /api/digby/agent/stop`, `POST /api/digby/chats/:id/steer` |
| **Chats, Projects & Memory** | `GET/POST /api/digby/chats`, `/api/digby/projects`, `/api/digby/memory`, `/api/digby/canvases`, `/api/digby/notes` |
| **Files & Media** | `POST /api/digby/upload`, `POST /api/digby/transcribe`, `POST /api/digby/tts`, `POST /api/digby/images/generate`, `POST /api/digby/videos/generate` |
| **Approvals & Async Q&A** | `GET /api/digby/confirmations/pending`, `POST /api/digby/chats/:id/approvals/:approvalId`, `POST /api/digby/chats/:chatId/questions/:questionId` |
| **Integrations & MCP** | `/api/digby/connectors`, `/api/digby/mcp-servers`, `/api/digby/google/*`, `/api/digby/microsoft/*`, `/api/digby/github/*`, `/api/digby/slack/*`, `/api/digby/webhooks/*` |
| **Admin & Models** | `/api/digby/instance/setup`, `/api/digby/admin/model-endpoints`, `/api/digby/admin/model-roles`, `/api/digby/admin/feature-requests`, `/api/health` |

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
│   └── digby-cli/                   # @digby/cli terminal client & editor ACP
├── plugins/                         # Built-in plugins & skills
├── charts/digby/                    # Air-gap-ready Kubernetes Helm chart
├── docker/images/                   # Digby-built infrastructure images (Lite, Postgres, Redis, STT, Caddy)
├── deploy/                          # Self-host Caddyfile, systemd units, backup & air-gap configs
├── scripts/                         # Installers, air-gap builder, fork sync, backups & CI helpers
├── docs/                            # Architecture, operator, contributor & feature documentation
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
- **Input & Data Protection:** Zod validation across routes, Prisma ORM parameterized queries, Helmet security headers, Redis-backed O(1) rate limiting & login lockout, and AES-256-GCM encryption at rest for OAuth tokens and stored endpoint credentials
- **Network & Sandbox Isolation:** Caddy terminates TLS as the sole public port; coding containers talk to Docker only through a filtering `docker-socket-proxy`; MCP gateway auth fails closed; `digby-mcp` binds to `127.0.0.1:8206` only with per-caller rate limits
- **Self-Host Isolation Boundary:** `DIGBY_INSTANCE=selfhost` prevents autonomous maintenance loops from targeting external production repositories or infrastructure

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
- **Chat says no model configured (or hosted API refused):** Under the default `MODEL_PROFILE=sovereign`, set `SOVEREIGN_BASE_URL` + `SOVEREIGN_CHAT_MODEL` or register your own OpenAI-compatible server in **Account → Admin → Endpoints**; to use hosted provider keys from `selfhost.env.example`, set `MODEL_PROFILE=hosted`.
- **OAuth callback fails:** Verify the redirect URI registered in your provider console matches `<SELFHOST_PUBLIC_URL>/api/digby/<provider>/callback` and that `--profile mcp` (`digby-mcp-connectors`) is running when using MCP connectors.
- **More diagnostics:** Check **Account → Admin → Setup** and [`docs/SELF_HOST.md`](docs/SELF_HOST.md#troubleshooting).

---

## 📚 Documentation Map

| Topic | Guides |
|---|---|
| **Architecture & Self-Hosting** | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/DIGBY_LITE.md`](docs/DIGBY_LITE.md) · [`docs/SELF_HOST.md`](docs/SELF_HOST.md) · [`docs/SELFHOST_REQUIRED_VS_OPTIONAL.md`](docs/SELFHOST_REQUIRED_VS_OPTIONAL.md) · [`Backups`](docs/SELF_HOST.md#backups) · [`docs/OBSERVABILITY.md`](docs/OBSERVABILITY.md) · [`docs/SUPPORT_RUNBOOK.md`](docs/SUPPORT_RUNBOOK.md) |
| **Chat & Collaboration** | [`docs/DEPTH_AND_DIG_DEEPER.md`](docs/DEPTH_AND_DIG_DEEPER.md) · [`docs/CHAT_CAPABILITIES.md`](docs/CHAT_CAPABILITIES.md) · [`docs/SHARED_CHATS.md`](docs/SHARED_CHATS.md) · [`docs/NOTES.md`](docs/NOTES.md) · [`docs/GHOST_MODE.md`](docs/GHOST_MODE.md) · [`docs/APPROVALS.md`](docs/APPROVALS.md) |
| **Coding & Automation** | [`docs/DIGBY_CODE.md`](docs/DIGBY_CODE.md) · [`docs/WORKSPACES.md`](docs/WORKSPACES.md) · [`docs/DIGBY_CODE_CLI.md`](docs/DIGBY_CODE_CLI.md) · [`docs/CODE_INTERPRETER.md`](docs/CODE_INTERPRETER.md) · [`docs/BROWSER_AGENT.md`](docs/BROWSER_AGENT.md) · [`docs/UNATTENDED_DEVICES.md`](docs/UNATTENDED_DEVICES.md) |
| **Integrations & Channels** | [`mcp/README.md`](mcp/README.md) · [`docs/CONNECTORS.md`](docs/CONNECTORS.md) · [`docs/MCP_GATEWAY.md`](docs/MCP_GATEWAY.md) · [`docs/DIGBY_MCP.md`](docs/DIGBY_MCP.md) · [`docs/MICROSOFT_365.md`](docs/MICROSOFT_365.md) · [`docs/TEAMS_BOT.md`](docs/TEAMS_BOT.md) · [`docs/MEETINGS.md`](docs/MEETINGS.md) · [`docs/INBOUND_CHANNELS.md`](docs/INBOUND_CHANNELS.md) · [`docs/VOICE.md`](docs/VOICE.md) · [`docs/TELEPHONY.md`](docs/TELEPHONY.md) · [`docs/PLUGINS.md`](docs/PLUGINS.md) |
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
| `packages/digby-cli` | `@digby/cli`, the Digby Code CLI & ACP client |
| `apps/mobile` | iOS and Android mobile app |
| `apps/macos`, `apps/windows` | Native macOS and Windows desktop apps |
| `agents/macos`, `agents/windows` | Local device bridge & automation agents |

Everything else — including the server (`backend/`, `frontend/`), MCP servers, and container images — remains AGPL-3.0-or-later or commercial.

Self-hosting Digby for yourself or your own organization normally requires nothing beyond keeping the copyright notices intact; AGPL §13 applies to modifications you distribute or operate as a network service for others.

> **Earlier releases.** Commits published before 2026-11-06 carried an MIT `LICENSE` file. Changing the licence does not revoke rights already granted for those earlier commits — anyone who obtained that code under MIT may continue to use it under MIT. AGPL-3.0-or-later applies from that release forward.

Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md), [`docs/AUTONOMOUS_MAINTAINER.md`](docs/AUTONOMOUS_MAINTAINER.md), [`docs/FORK_AND_CONTRIBUTE.md`](docs/FORK_AND_CONTRIBUTE.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), and [`SECURITY.md`](SECURITY.md).

---

**Built with ❤️ by Digby AI — Ask once. Get the best of every AI.**
