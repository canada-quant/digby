# Digby — Open-Source Agent Guide

> **Keep this guide lean (<8,000 chars above `## Commands`)** — Digby Code injects the top of `AGENTS.md` alongside `.digby/rules/*.md` into every coding run.

## Overview & Architecture

**Digby** (`canada-quant/digby`) is an open-source, self-hosted, model-agnostic multi-model AI assistant and autonomous coding platform (`DIGBY_INSTANCE=selfhost`).

- **Backend (`backend/`):** Node 24 LTS, TypeScript, Express 5, Prisma 7, PostgreSQL 16 (`pgvector`), Redis 7, canonical API prefix `/api/digby`.
  - `src/modules/digby/chat-agent/` — Answer-first chat orchestrator + autonomous `consult_checkers` pool + inline 1-step Deep Research (`Dig deeper`).
  - `src/modules/digby/coding/` — Autonomous coding engine, worktree isolation, scoped verification, context discovery (`context-discovery.ts`), remote execution backends (Docker, SSH, Daytona, Modal).
  - `src/modules/digby/skills/` — Multi-harness `SKILL.md` discovery (`repo-skills.ts`), save-time security scanner (`skill-scan.ts`), user/registry/library skills, declarative blueprints.
  - `src/modules/digby/migration/` — Multi-harness config importers (`agent-importers.service.ts`), portable instance backup/restore, zero-downtime vector re-embed CLI.
  - `src/modules/digby/langgraph/` — **Plain-TypeScript memory pipeline** (LangGraph was removed; never describe this module as LangGraph).
  - `src/modules/digby/platform/` & `model-endpoints/` — Instance setup truth (`instance-setup.ts`), model roles, multi-key provider failover pool, custom-endpoint HTTP 400 self-heal, autonomous MCP (`manage_mcp_server`), custom non-MCP tools (`ctool_*`), and account settings (`manage_account_settings`).
  - `src/lite/` — Lightweight single-container SQLite/local mode (`docker-compose.lite.yml`).
- **Frontend (`frontend/`):** Next.js 16 (React 19), minimal/full view modes, interactive Browser Hub, Ambient Watch, synced help docs (`content/help/`).
- **Clients & Agents:** Native macOS (`apps/macos/`, `agents/macos/`), Windows (`agents/windows/`), pure-native React Native mobile (`apps/mobile/`, `packages/api/`), terminal & ACP CLI (`packages/digby-cli/`), self-hosted gateways (Discord, Signal, Matrix, Home Assistant), MCP servers (`mcp/`), hardened Chromium service (`services/browser/`), Helm chart (`charts/`).

## Multi-Harness Compatibility & Knowledge Sync

- **Repository skills (`repo-skills.ts` + CLI `local/hints.ts`):** Auto-discovered (symlink-refusing, 64 KB cap) in precedence order from `.digby/skills`, `.claude/skills`, `.agents/skills`, `.gemini/skills`, `.cursor/skills`, `.codex/skills`, `.opencode/skills`, `.windsurf/skills`, and `.github/skills`, plus secondary repos mounted under `.repos/<name>/`.
- **Repository guides (`context-discovery.ts` + `agent.ts`):** `AGENTS.override.md` → `AGENTS.md` → `CLAUDE.md` → `GEMINI.md` → `.cursorrules`/`.cursor/rules/*.mdc` → `.windsurfrules`/`.windsurf/rules/*.md` → `.github/copilot-instructions.md` → `.clinerules`/`.roo/rules/*.md` → `.opencode/` → `.agents/rules/*.md`, all scanned via `skill-scan.ts`.
- **Cross-harness import & continuous sync:** Run `digby import [path] --source auto|gemini|antigravity|hermes|claude-code|cursor|codex|openclaw|windsurf|opencode|copilot|cline|aider|generic --apply --update` or `node scripts/ops/sync-harness-knowledge.mjs` (secrets are scrubbed locally before upload).

## Commands

```bash
# Backend verify
cd backend && npx tsc --noEmit
cd backend && npx jest <targeted-test-file> --runInBand
node backend/scripts/config-inventory.mjs --check

# OpenAPI spec (REQUIRED after adding or changing any backend route)
cd backend && npm run openapi:generate
cd backend && npx jest src/modules/openapi/openapi.test.ts src/modules/openapi/openapi-scanner.test.ts --runInBand

# Frontend verify & help docs sync
cd frontend && npm run sync-help-docs
cd frontend && npx tsc --noEmit && npm test

# Terminal CLI verify
cd packages/digby-cli && npm run typecheck && npm test
```

## Engineering & Security Invariants

1. **Isolation Boundary (`DIGBY_INSTANCE=selfhost`):** Self-hosted instances operate strictly on their own repo, DB, and public URL (`SELF_REPO`, `DATABASE_URL`, `SELFHOST_PUBLIC_URL`) — never hardcode external production targets.
2. **Maintainer Gate (`.github/maintainer/policy.json`):** `main` requires strict up-to-date base, CI green, and exact-head attestation. Security-sensitive paths (`*auth*`, `*secret*`, `*crypto*`, `*permission*`, `*tenan*`, `docker-compose*.yml`, `deploy/**`, `.github/workflows/**`, `.github/maintainer/**`, `backend/prisma/**`, `scripts/publish/**`, `scripts/maintainer/**`) additionally require owner identity-bound approval via the `digby-maintainer-approver` App.
3. **Database & Prisma 7 Hygiene:** Filter nullable `Boolean?` columns with `OR: [{ col: null }, { col: false }]` (never bare `false`). Housekeeping writes must use parameterized `$executeRaw` `UPDATE`s so `@updatedAt` idle clocks stay accurate. Never detach Prisma 7 model delegate methods (`this`-binding). Strip `\u0000` NUL bytes and preserve UTF-16 surrogate pairs before Postgres writes.
4. **Memory Isolation & Fail-Closed Security:** Enforce `readsUserMemory: false`, `crossProjectMemory: false`, `ghostMode`, `archivedAt`, and `isUserSpace` across every recall leg. Never weaken `coding/run-command-readonly-allow.ts`, never weaken `scanSkill` save-time gates, and deny `ctool_*` on widened shared chats.
5. **UI, Links & Mobile Hygiene:** Never wrap external links in cross-origin iframes (route through `external-links.ts`). Never use `filter: blur(...)` in live streaming CSS keyframes or lone `overflow-x-hidden` on answer containers (use `.clip-x`). Keep `apps/mobile/` pure native React Native with monochrome `<Folder>` icons (no folder emojis).
6. **Secret & Fixture Hygiene:** Never place vendor-shaped tokens (`sk_live_...`, `ghp_...`) or high-entropy random strings in tests or comments — use low-entropy RFC2606/RFC6598 placeholders (`owner@example.test`, `100.127.254.254`, `'x'.repeat(32)`). Always verify `gitleaks` stays clean on every commit in a PR branch.
7. **UI Verification Closure Bar:** No Web/mobile/desktop UI PR or issue closes as verified without rendered screenshots of every affected screen and state, a `view_image` audit of each, and zero console/crash errors — cite the PNG/log paths (`docs/UI_VERIFICATION_DOCTRINE.md`).
