# Digby Documentation

Curated operator, architecture, feature, and contributor documentation for Digby AI. Many user- and operator-facing guides below are mirrored into the in-app `/help` center via `frontend/scripts/sync-help-docs.mjs`.

## Getting Started & Self-Hosting

- [`SELF_HOST.md`](SELF_HOST.md) — Full self-hosting guide (Docker Compose, TLS, sovereign profile, backups, branding, troubleshooting)
- [`DIGBY_LITE.md`](DIGBY_LITE.md) — Single-container Digby Lite edition (`docker run`)
- [`SELFHOST_REQUIRED_VS_OPTIONAL.md`](SELFHOST_REQUIRED_VS_OPTIONAL.md) — Required vs. optional dependencies per model seat and service
- [`SELFHOST_BRIGHTDATA_OPERATOR_GUIDE.md`](SELFHOST_BRIGHTDATA_OPERATOR_GUIDE.md) — Configuring self-hosted web search and Bright Data egress isolation
- [`DIGBY_EDGE_TESTING.md`](DIGBY_EDGE_TESTING.md) · [`DIGBY_EDGE_CONNECTED_FEATURES.md`](DIGBY_EDGE_CONNECTED_FEATURES.md) — Pairing self-hosted Digby Edge instances to a cloud hub

## Architecture & Operations

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — Service map, data stores, repository layout, and trust boundaries
- [`CONFIG_INVENTORY.md`](CONFIG_INVENTORY.md) — Complete environment variable & configuration inventory
- [`RUNTIME_SWITCHES.md`](RUNTIME_SWITCHES.md) · [`PRODUCTIVITY_RUNTIME_SWITCHES.md`](PRODUCTIVITY_RUNTIME_SWITCHES.md) · [`WAVE5_RUNTIME_SWITCHES.md`](WAVE5_RUNTIME_SWITCHES.md) — Runtime feature flags & operational kill switches
- [`OBSERVABILITY.md`](OBSERVABILITY.md) — Telemetry, metrics, and error diagnostics
- [`SUPPORT_RUNBOOK.md`](SUPPORT_RUNBOOK.md) — Operator troubleshooting & recovery runbook

## Chat, Memory & Core Capabilities

- [`CHAT_CAPABILITIES.md`](CHAT_CAPABILITIES.md) — Core chat capabilities, templates, uploads, and Canvas
- [`DEPTH_AND_DIG_DEEPER.md`](DEPTH_AND_DIG_DEEPER.md) — Adaptive routing, autonomous Checker models, and 1-step Deep Research
- [`SHARED_CHATS.md`](SHARED_CHATS.md) · [`NOTES.md`](NOTES.md) · [`GHOST_MODE.md`](GHOST_MODE.md) · [`APPROVALS.md`](APPROVALS.md)
- [`INLINE_CHARTS.md`](INLINE_CHARTS.md) · [`INLINE_STATCARDS.md`](INLINE_STATCARDS.md) · [`I18N.md`](I18N.md) · [`ASKING_BIGGER.md`](ASKING_BIGGER.md)
- [`ASSISTANTS.md`](ASSISTANTS.md) · [`PROJECT_BUNDLES.md`](PROJECT_BUNDLES.md) · [`TRAINING_TRAJECTORIES.md`](TRAINING_TRAJECTORIES.md)

## Digby Code, Supervisors & Automation

- [`DIGBY_CODE.md`](DIGBY_CODE.md) — Autonomous coding sessions, worktrees, sandboxes, and verification loops
- [`DIGBY_CODE_CLI.md`](DIGBY_CODE_CLI.md) — `@digby/cli` terminal client, local checkouts, and editor ACP
- [`WORKSPACES.md`](WORKSPACES.md) · [`CODE_INTERPRETER.md`](CODE_INTERPRETER.md) · [`SUPERVISOR_MAX_EFFORT.md`](SUPERVISOR_MAX_EFFORT.md)
- [`BROWSER_AGENT.md`](BROWSER_AGENT.md) — Hardened Chromium browser service and native macOS sidebar browsing
- [`UNATTENDED_DEVICES.md`](UNATTENDED_DEVICES.md) · [`AUTOMATION_BRIDGE.md`](AUTOMATION_BRIDGE.md) — Paired macOS/Windows unattended automation

## Integrations, MCP & Channels

- [`MCP_GATEWAY.md`](MCP_GATEWAY.md) · [`../mcp/README.md`](../mcp/README.md) — Unified MCP connectors (`mcp/connectors/`) and Bright Data gateway (`mcp/gateway/`)
- [`DIGBY_MCP.md`](DIGBY_MCP.md) — Driving the Digby platform over MCP (`mcp/digby/`)
- [`CONNECTORS.md`](CONNECTORS.md) · [`WORK_SYNC.md`](WORK_SYNC.md) · [`PLUGINS.md`](PLUGINS.md)
- [`MICROSOFT_365.md`](MICROSOFT_365.md) · [`TEAMS_BOT.md`](TEAMS_BOT.md) · [`MEETINGS.md`](MEETINGS.md)
- [`INBOUND_CHANNELS.md`](INBOUND_CHANNELS.md) · [`VOICE.md`](VOICE.md) · [`TELEPHONY.md`](TELEPHONY.md)

## Clients, Companion Agents & Platform API

- [`MOBILE.md`](MOBILE.md) — Expo / React Native mobile app (`apps/mobile/`)
- [`IMESSAGE_AGENT.md`](IMESSAGE_AGENT.md) · [`../agents/README.md`](../agents/README.md) — macOS & Windows companion agents (`agents/`)
- [`../apps/macos/README.md`](../apps/macos/README.md) · [`../apps/windows/README.md`](../apps/windows/README.md) · [`WINDOWS_TRUSTED_SIGNING_SETUP.md`](WINDOWS_TRUSTED_SIGNING_SETUP.md)
- [`DIGBY_PLATFORM_API.md`](DIGBY_PLATFORM_API.md) · [`api-reference.md`](api-reference.md) — External REST API and scoped agent tokens

## Enterprise, Governance & Contributing

- [`LDAP.md`](LDAP.md) · [`iam/`](iam/) — LDAP / Active Directory, SAML 2.0, OIDC, and SCIM 2.0
- [`ENTERPRISE_WHITE_LABEL.md`](ENTERPRISE_WHITE_LABEL.md) · [`ENTERPRISE_LICENSING.md`](ENTERPRISE_LICENSING.md)
- [`AUTONOMOUS_MAINTAINER.md`](AUTONOMOUS_MAINTAINER.md) · [`FORK_AND_CONTRIBUTE.md`](FORK_AND_CONTRIBUTE.md) · [`BENCHMARKS.md`](BENCHMARKS.md)
- [`UI_VERIFICATION_DOCTRINE.md`](UI_VERIFICATION_DOCTRINE.md) — The UI closure bar: rendered screenshots, `view_image` audit, zero console/crash errors
- [`archive/`](archive/) — Historical rollout notes and point-in-time gate reports
