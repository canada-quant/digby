# Digby (`canada-quant/digby`) — Agent & Contributor Guide

> **Canonical Open-Source Upstream.** This repository (`canada-quant/digby`) is the open-source self-hosted Digby AI workspace. Read `docs/ARCHITECTURE.md` for service layout and `docs/AUTONOMOUS_MAINTAINER.md` for the deterministic merge gate.

## Repository Roles & Fork Loop

1. **Upstream (`canada-quant/digby`)**
   - Canonical open-source release line.
   - `main` is protected (`strict: true`, `enforce_admins: true`) with 5 required status checks:
     - `backend · typecheck + lint`
     - `backend · jest`
     - `frontend · typecheck + lint + test + build`
     - `secret scan (gitleaks)`
     - `maintainer · exact-head attestation`
   - **Autonomous Maintainer Gate:** Every PR is triaged by `.github/workflows/maintainer-intake.yml` and evaluated by `.github/workflows/maintainer-gate.yml` against `.github/maintainer/policy.json`:
     - Ordinary PRs merge automatically once required CI is green, base is current with `main`, and an independent distinct-model review posts an exact-head attestation (`digby-maintainer-attestation`).
     - Security-sensitive PRs (`.github/workflows/**`, `.github/maintainer/**`, `.gitleaks.toml`, auth/secrets/crypto/permission/tenancy/credentials paths under `backend/src/`, `backend/prisma/**`, `backend/src/server.ts`, `docker-compose*.yml`, `deploy/**`, `scripts/publish/**`, `scripts/maintainer/**`) additionally require an identity-bound check run from the `digby-maintainer-approver` GitHub App via `.github/workflows/maintainer-approve.yml` (protected environment `maintainer-approval`).
   - Post-merge verification runs in `.github/workflows/maintainer-postmerge.yml`.

2. **Self-Hosted User Forks (e.g. an operator's fork of `canada-quant/digby`)**
   - Self-hosted instances run with `DIGBY_INSTANCE=selfhost` and self-enhance on **their own fork only** (enforced by the isolation boundary in `scripts/selfhost/auto-update.sh`, `scripts/selfhost/sync-upstream.sh`, and `backend/src/modules/crossmodel/platform/instance-targets.ts`).
   - **Pulling upstream & resolving conflicts:** always pass `DIGBY_INSTANCE=selfhost` when invoking from a host shell (it defaults to `prod` like `auto-update.sh`):
     - `DIGBY_INSTANCE=selfhost scripts/selfhost/sync-upstream.sh --check`
     - `DIGBY_INSTANCE=selfhost scripts/selfhost/sync-upstream.sh --sync --apply --verify-cmd "<test cmd>"`
     When conflicts exist (exit 10 with JSON `conflicted_files`), resolve them in a branch, verify tests green, and merge into the fork's `main`.
   - **Contributing improvements back upstream:** nominate clean, generalizable, scrub-safe commits (no local hostnames, IPs, credentials, binaries, or operator-specific state) with:
     - `DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE=/path/to/private-forbid.rules scripts/selfhost/sync-upstream.sh --propose-pr --commits "<sha>" --branch "<name>" --title "<title>"`
     This cherry-picks onto `upstream/main`, runs `--verify-cmd`, runs a fail-closed multi-channel scrub pre-flight (diff lines, file paths, commit author/email/messages, branch, title, body, binary check, and optional `DIGBY_SCRUB_RULES_FILE`), pushes to the fork, and opens a cross-repo PR against `canada-quant/digby`.
   - **Environment variables (`sync-upstream.sh`):** `DIGBY_INSTANCE` (`selfhost` to arm isolation), `DIGBY_BRANCH` (default `main`), `DIGBY_UPSTREAM_REMOTE` (default `upstream`), `DIGBY_UPSTREAM_URL` (default `https://github.com/canada-quant/digby.git`), `DIGBY_UPSTREAM_BRANCH` (default `main`), `DIGBY_UPSTREAM_SLUG` (default `canada-quant/digby`), `DIGBY_SCRUB_RULES_FILE` (optional fail-closed `forbid <label> <regex>` file), `DIGBY_ALLOW_BINARY_PR` (default `0`).

## Non-Negotiable Rules

- **Never commit secrets, credentials, internal hostnames, or private deployment identifiers.** Run `bash scripts/publish/internal-infra-denylist.test.sh` and `gitleaks` when touching infra/deploy/docs.
- **Never force-push `main` or bypass the maintainer gate.**
- **Fail-first tests:** every bug fix or guard change must include a test that fails before the fix and passes after.
- **Config surface ratchet:** any new environment variable read in `backend/` must be documented in `selfhost.env.example` or `docs/` (`node backend/scripts/config-inventory.mjs --check`).
- **Help docs sync:** changes to allowlisted docs in `docs/` must be mirrored via `cd frontend && npm run sync-help-docs`.
